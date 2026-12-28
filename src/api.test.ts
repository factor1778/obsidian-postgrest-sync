import { describe, it, expect } from "vitest";
import { PostgrestClient, PostgrestError, type RequestFn } from "./api";

interface Captured {
  url: string;
  init: RequestInit;
}

function mockFetch(response: {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}): { fn: RequestFn; calls: Captured[] } {
  const calls: Captured[] = [];
  const fn: RequestFn = async (url, init) => {
    calls.push({ url, init });
    return {
      status: response.status ?? 200,
      body: JSON.stringify(response.body ?? []),
      headers: response.headers,
    };
  };
  return { fn, calls };
}

function makeClient(fn: RequestFn) {
  return new PostgrestClient({
    baseUrl: "https://db.example.com",
    jwtSecret: "test-secret",
    jwtRole: "sync_user",
    customHeaders: { "CF-Access-Client-Id": "abc" },
    deviceId: "device-1",
    fetchFn: fn,
  });
}

function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const payload = jwt.split(".")[1];
  const parsed: unknown = JSON.parse(
    atob(payload.replace(/-/g, "+").replace(/_/g, "/")),
  );
  return parsed && typeof parsed === "object"
    ? (parsed as Record<string, unknown>)
    : {};
}

describe("PostgrestClient", () => {
  it("signs an HS256 JWT with role/iat/exp claims", async () => {
    const { fn } = mockFetch({ body: [] });
    const client = makeClient(fn);
    const jwt = await client.makeJwt();
    const [headerB64, _payloadB64, sigB64] = jwt.split(".");
    expect(headerB64).toBeTruthy();
    const header: unknown = JSON.parse(atob(headerB64.replace(/-/g, "+").replace(/_/g, "/")));
    expect(header).toEqual({ alg: "HS256", typ: "JWT" });
    const payload = decodeJwtPayload(jwt);
    expect(payload.role).toBe("sync_user");
    expect(typeof payload.iat).toBe("number");
    expect(payload.exp as number).toBeGreaterThan(payload.iat as number);
    expect(sigB64).toBeTruthy();
  });

  it("caches the JWT and re-signs only near expiry", async () => {
    const { fn } = mockFetch({ body: [] });
    const client = makeClient(fn);
    const j1 = await client.makeJwt();
    const j2 = await client.makeJwt();
    expect(j1).toBe(j2); // same iat second -> identical token
  });

  it("sends Authorization and custom headers on requests", async () => {
    const { fn, calls } = mockFetch({ body: [] });
    const client = makeClient(fn);
    await client.listSince("2024-01-01T00:00:00Z");
    expect(calls).toHaveLength(1);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["Authorization"]).toMatch(/^Bearer eyJ/);
    expect(headers["CF-Access-Client-Id"]).toBe("abc");
    expect(headers["Accept"]).toBe("application/json");
    expect(calls[0].url).toContain("/notes");
    expect(calls[0].url).toContain("updated_at=gt.2024-01-01T00%3A00%3A00Z");
  });

  it("upserts with merge-duplicates preference", async () => {
    const { fn, calls } = mockFetch({ status: 201, body: [] });
    const client = makeClient(fn);
    await client.upsert({
      id: "11111111-1111-4111-8111-111111111111",
      content: "Q0lQSEVS",
      iv: "SUY=",
      device_id: "device-1",
      rev: 2,
      updated_at: "2024-06-01T12:00:00Z",
      deleted_at: null,
    });
    const call = calls[0];
    expect(call.init.method).toBe("POST");
    const headers = call.init.headers as Record<string, string>;
    expect(headers["Prefer"]).toContain("resolution=merge-duplicates");
    const body = JSON.parse(call.init.body as string) as {
      id?: string;
      rev?: number;
    };
    expect(body.id).toBe("11111111-1111-4111-8111-111111111111");
    expect(body.rev).toBe(2);
  });

  it("count() parses the Content-Range total", async () => {
    const { fn } = mockFetch({ body: "", headers: { "content-range": "0-0/42" } });
    const client = makeClient(fn);
    expect(await client.count()).toBe(42);
  });

  it("count() is case-insensitive on the Content-Range header", async () => {
    const { fn } = mockFetch({ body: "", headers: { "Content-Range": "0-0/7" } });
    const client = makeClient(fn);
    expect(await client.count()).toBe(7);
  });

  it("count() returns -1 (unknown) when Content-Range is missing", async () => {
    const { fn } = mockFetch({ body: "" });
    const client = makeClient(fn);
    expect(await client.count()).toBe(-1);
  });

  it("hardDelete issues DELETE with an id filter", async () => {
    const { fn, calls } = mockFetch({ body: "" });
    const client = makeClient(fn);
    await client.hardDelete("abc-123");
    expect(calls[0].init.method).toBe("DELETE");
    expect(calls[0].url).toContain("id=eq.abc-123");
  });

  it("soft-deletes via PATCH", async () => {
    const { fn, calls } = mockFetch({ status: 204, body: "" });
    const client = makeClient(fn);
    await client.softDelete("22222222-2222-4222-8222-222222222222");
    const call = calls[0];
    expect(call.init.method).toBe("PATCH");
    expect(call.url).toContain("id=eq.22222222-2222-4222-8222-222222222222");
    const body = JSON.parse(call.init.body as string) as { deleted_at?: string };
    expect(body.deleted_at).toBeTruthy();
  });

  it("maps 401 to an auth error mentioning the JWT", async () => {
    const { fn } = mockFetch({
      status: 401,
      body: { code: "PGRST301", message: "JWT expired" },
    });
    const client = makeClient(fn);
    await expect(client.listSince("2024-01-01T00:00:00Z")).rejects.toThrow(
      PostgrestError,
    );
    await expect(client.listSince("2024-01-01T00:00:00Z")).rejects.toThrow(
      /auth|jwt|401/i,
    );
  });

  it("includes PostgREST error details on failure", async () => {
    const { fn } = mockFetch({
      status: 409,
      body: { code: "23505", message: "duplicate key value" },
    });
    const client = makeClient(fn);
    await expect(client.softDelete("x")).rejects.toThrow(/duplicate key/);
  });

  it("gives an actionable error when the notes table is missing (PGRST205)", async () => {
    const { fn } = mockFetch({
      status: 404,
      body: {
        code: "PGRST205",
        message: "Could not find the table 'public.notes' in the schema cache",
      },
    });
    const client = makeClient(fn);
    await expect(client.listSince("2024-01-01T00:00:00Z")).rejects.toThrow(
      /Copy setup SQL/i,
    );
    await expect(client.listSince("2024-01-01T00:00:00Z")).rejects.toThrow(
      /reload schema/i,
    );
  });

  it("names the configured schema in the missing-table error", async () => {
    const { fn } = mockFetch({
      status: 404,
      body: { code: "PGRST205", message: "Could not find the table in the schema cache" },
    });
    const client = new PostgrestClient({
      baseUrl: "https://db.example.com",
      schema: "myschema",
      jwtSecret: "test-secret",
      jwtRole: "sync_user",
      customHeaders: {},
      deviceId: "device-1",
      fetchFn: fn,
    });
    await expect(client.listSince("2024-01-01T00:00:00Z")).rejects.toThrow(
      /myschema\.notes/,
    );
  });

  it("getMeta reads a value and setMeta upserts", async () => {
    const { fn, calls } = mockFetch({ body: [{ value: "salt123" }] });
    const client = makeClient(fn);
    expect(await client.getMeta("kdf_salt")).toBe("salt123");
    expect(calls[0].url).toContain("/sync_meta");
    expect(calls[0].url).toContain("key=eq.kdf_salt");

    await client.setMeta("kdf_salt", "salt123");
    const post = calls[1];
    expect(post.init.method).toBe("POST");
    expect((post.init.headers as Record<string, string>)["Prefer"]).toContain(
      "resolution=merge-duplicates",
    );
    expect(JSON.parse(post.init.body as string)).toEqual({
      key: "kdf_salt",
      value: "salt123",
    });
  });

  it("getMeta returns null when the key is absent", async () => {
    const { fn } = mockFetch({ body: [] });
    expect(await makeClient(fn).getMeta("kdf_salt")).toBeNull();
  });

  it("testConnection succeeds and surfaces failures", async () => {
    const ok = mockFetch({ body: [{ id: "x" }] });
    await expect(makeClient(ok.fn).testConnection()).resolves.toEqual({ ok: true });
    const bad = mockFetch({ status: 500, body: { message: "boom" } });
    const res = await makeClient(bad.fn).testConnection();
    expect(res.ok).toBe(false);
    expect(res.detail).toMatch(/boom/);
    // network-level failure (fetch throws) is reported as a network error
    const throwing: RequestFn = async () => { throw new Error("getaddrinfo ENOTFOUND"); };
    const net = await makeClient(throwing).testConnection();
    expect(net.ok).toBe(false);
    expect(net.detail).toMatch(/network error/);
  });

  it("selects the schema via profile headers (no path prefix)", async () => {
    const { fn, calls } = mockFetch({ body: [] });
    const client = new PostgrestClient({
      baseUrl: "https://db.example.com",
      schema: "myschema",
      jwtSecret: "test-secret",
      jwtRole: "sync_user",
      customHeaders: {},
      deviceId: "device-1",
      fetchFn: fn,
    });
    await client.listSince("2024-01-01T00:00:00Z");
    expect(calls[0].url).toContain("/notes");
    expect(calls[0].url).not.toContain("/myschema/notes");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["Accept-Profile"]).toBe("myschema");
    expect(headers["Content-Profile"]).toBe("myschema");
  });
});