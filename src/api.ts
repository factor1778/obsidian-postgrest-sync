// PostgREST API client. Single place for base URL, JWT signing, custom headers, CRUD.

export interface NoteRow {
  id: string;
  content: string; // base64 ciphertext
  iv: string; // base64 nonce
  /** Encrypted vault path (JSON blob); null on rows created before path hiding was lifted. */
  path_enc?: string | null;
  device_id: string;
  rev: number;
  updated_at: string; // ISO timestamp
  deleted_at: string | null;
}

export interface ClientOptions {
  baseUrl: string;
  /** Postgres schema exposing the notes table (empty = default). */
  schema?: string;
  jwtSecret: string;
  jwtRole: string;
  customHeaders: Record<string, string>;
  deviceId: string;
  /** Injectable fetch-like function (defaults to global fetch; tests mock this). */
  fetchFn?: RequestFn;
  /** Token lifetime in seconds (default 3600). */
  tokenTtlSeconds?: number;
}

export interface RawResponse {
  status: number;
  body: string;
  /** Response headers (lowercased keys), when available. */
  headers?: Record<string, string>;
}

export type RequestFn = (url: string, init: RequestInit) => Promise<RawResponse>;

export class PostgrestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "PostgrestError";
  }
}

function b64url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlFromString(s: string): string {
  return b64url(new TextEncoder().encode(s));
}

const defaultFetch: RequestFn = async (url, init) => {
  const res = await fetch(url, init);
  const headers: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  return { status: res.status, body: await res.text(), headers };
};

export class PostgrestClient {
  private opts: Required<Pick<ClientOptions, "baseUrl" | "jwtSecret" | "jwtRole" | "customHeaders" | "deviceId">> & {
    fetchFn: RequestFn;
    tokenTtlSeconds: number;
    schema: string;
  };
  private cachedJwt: string | null = null;
  private jwtExpirySec = 0; // unix seconds when the cached token expires

  constructor(opts: ClientOptions) {
    this.opts = {
      baseUrl: opts.baseUrl.replace(/\/+$/, ""),
      schema: (opts.schema ?? "").trim(),
      jwtSecret: opts.jwtSecret,
      jwtRole: opts.jwtRole,
      customHeaders: opts.customHeaders,
      deviceId: opts.deviceId,
      fetchFn: opts.fetchFn ?? defaultFetch,
      tokenTtlSeconds: opts.tokenTtlSeconds ?? 3600,
    };
  }

  /** Sign an HS256 JWT with role/iat/exp claims. Cached until near expiry. */
  async makeJwt(): Promise<string> {
    const nowSec = Math.floor(Date.now() / 1000);
    if (this.cachedJwt && nowSec < this.jwtExpirySec - 60) {
      return this.cachedJwt;
    }
    const header = b64urlFromString(JSON.stringify({ alg: "HS256", typ: "JWT" }));
    const payload = b64urlFromString(
      JSON.stringify({
        role: this.opts.jwtRole,
        iat: nowSec,
        exp: nowSec + this.opts.tokenTtlSeconds,
      }),
    );
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(this.opts.jwtSecret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`${header}.${payload}`),
    );
    this.cachedJwt = `${header}.${payload}.${b64url(new Uint8Array(sig))}`;
    this.jwtExpirySec = nowSec + this.opts.tokenTtlSeconds;
    return this.cachedJwt;
  }

  /** Resource path for the notes table. Schema selection is done purely via
   *  Accept-Profile/Content-Profile headers (matches the documented PostgREST
   *  mechanism and avoids path-prefix quirks with dashed schema names). */
  private notesPath(): string {
    return "/notes";
  }

  private async request(
    method: string,
    path: string,
    options: { query?: string; body?: unknown; prefer?: string } = {},
  ): Promise<RawResponse> {
    const jwt = await this.makeJwt();
    const url = `${this.opts.baseUrl}${path}${options.query ? `?${options.query}` : ""}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${jwt}`,
      Accept: "application/json",
      ...this.opts.customHeaders,
    };
    if (this.opts.schema) {
      // Tell PostgREST which schema to expose for this request.
      headers["Accept-Profile"] = this.opts.schema;
      headers["Content-Profile"] = this.opts.schema;
    }
    if (options.prefer) headers["Prefer"] = options.prefer;
    let body: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    const res = await this.opts.fetchFn(url, { method, headers, body });
    if (res.status >= 400) {
      let code: string | undefined;
      let message = res.body;
      try {
        const parsed = JSON.parse(res.body);
        code = parsed.code;
        message = parsed.message ?? res.body;
      } catch {
        /* non-JSON error body */
      }
      if (res.status === 401 || res.status === 403) {
        throw new PostgrestError(
          `PostgREST auth failed (HTTP ${res.status}): ${message}. Check your JWT secret, role claim and token expiry.`,
          res.status,
          code,
        );
      }
      // Missing column (e.g. path_enc before migration 002 was applied).
      if (
        code === "PGRST204" ||
        /column[^.]*does not exist|could not find[^.]*column/i.test(message)
      ) {
        const hint = /path_enc/i.test(res.body)
          ? "Run sql/002_add_path_enc.sql (adds the path_enc column), then: NOTIFY pgrst, 'reload schema';"
          : "The database schema does not match this plugin version.";
        throw new PostgrestError(
          `Schema error (HTTP ${res.status}): ${message}. ${hint}`,
          res.status,
          code,
        );
      }
      // Missing table/relation (PostgREST PGRST205 or a plain 404 from the schema cache).
      const missingRelation =
        code === "PGRST205" ||
        /could not find the (table|relation|view)/i.test(message) ||
        /schema cache/i.test(message);
      if (res.status === 404 && missingRelation) {
        const table = path.replace(/^\//, "").replace(/\//g, ".");
        throw new PostgrestError(
          `Table "${this.opts.schema || "public"}.${table}" not found. Run the setup SQL for this schema (Settings → PostgREST Sync → "Copy setup SQL"), then reload PostgREST's schema cache: NOTIFY pgrst, 'reload schema';  Server said: ${message}`,
          res.status,
          code,
        );
      }
      throw new PostgrestError(
        `PostgREST ${method} ${path} failed (HTTP ${res.status}): ${message}`,
        res.status,
        code,
      );
    }
    return res;
  }

  /** List rows updated after the given ISO watermark (includes tombstones). */
  async listSince(watermarkIso: string): Promise<NoteRow[]> {
    const query = `select=*&updated_at=gt.${encodeURIComponent(watermarkIso)}&order=updated_at.asc`;
    const res = await this.request("GET", this.notesPath(), { query });
    return JSON.parse(res.body) as NoteRow[];
  }

  /** Upsert a note row (merge on conflict by primary key). */
  async upsert(row: NoteRow): Promise<void> {
    await this.request("POST", this.notesPath(), {
      body: row,
      prefer: "resolution=merge-duplicates,return=minimal",
    });
  }

  /** Soft-delete: set deleted_at to now. */
  async softDelete(id: string): Promise<void> {
    await this.request("PATCH", this.notesPath(), {
      query: `id=eq.${encodeURIComponent(id)}`,
      body: { deleted_at: new Date().toISOString() },
      prefer: "return=minimal",
    });
  }

  /** Read a value from the shared sync_meta table (null if absent). */
  async getMeta(key: string): Promise<string | null> {
    const res = await this.request("GET", "/sync_meta", {
      query: `select=value&key=eq.${encodeURIComponent(key)}`,
    });
    const rows = JSON.parse(res.body) as Array<{ value: string }>;
    return rows[0]?.value ?? null;
  }

  /** Write a value to sync_meta (upsert by key). */
  async setMeta(key: string, value: string): Promise<void> {
    await this.request("POST", "/sync_meta", {
      body: { key, value },
      prefer: "resolution=merge-duplicates,return=minimal",
    });
  }

  /** Fetch every row regardless of watermark (used by re-encrypt). */
  /**
   * Total row count of the notes table (HEAD + Prefer: count=exact).
   * Returns -1 when the Content-Range header is missing — callers treat that
   * as "unknown" and must err on the side of caution.
   */
  async count(): Promise<number> {
    const res = await this.request("HEAD", this.notesPath(), {
      query: "select=id&limit=1",
      prefer: "count=exact",
    });
    const headers = res.headers ?? {};
    const rangeKey = Object.keys(headers).find(
      (k) => k.toLowerCase() === "content-range",
    );
    const range = rangeKey ? headers[rangeKey] : "";
    const total = /\/(\d+|\*)\s*$/.exec(range)?.[1];
    if (total === "*") return Number.POSITIVE_INFINITY;
    if (total) return parseInt(total, 10);
    return -1; // no Content-Range -> unknown
  }

  /** Hard-delete a row (no tombstone). Admin cleanup of orphan rows only. */
  async hardDelete(id: string): Promise<void> {
    await this.request("DELETE", this.notesPath(), {
      query: `id=eq.${encodeURIComponent(id)}`,
    });
  }

  async fetchAll(): Promise<NoteRow[]> {
    return this.listSince("1970-01-01T00:00:00Z");
  }

  /** Connectivity + auth check. Returns ok plus a human-readable detail on failure. */
  async testConnection(): Promise<{ ok: boolean; detail?: string }> {
    try {
      await this.request("GET", this.notesPath(), { query: "select=id&limit=1" });
      return { ok: true };
    } catch (e) {
      if (e instanceof PostgrestError) {
        return { ok: false, detail: `${e.message} [HTTP ${e.status}${e.code ? `, code ${e.code}` : ""}]` };
      }
      // Network-level failure (DNS, TLS, connection refused…) — request never got an HTTP response.
      return { ok: false, detail: `network error: ${String(e)}` };
    }
  }
}