import { describe, it, expect, beforeAll } from "vitest";
import {
  SyncEngine,
  MASS_PUSH_THRESHOLD,
  pruneUnknownRows,
  type SyncApiClient,
  type VaultLike,
  type NoteRow,
} from "./sync";
import { StateStore, type StateStorage } from "./state";
import { BaseStore } from "./merge-bases";
import { ConflictIndex } from "./conflicts";
import { collectConflicts, resolveConflict } from "./merge-conflicts";
import type { DataAdapter } from "obsidian";
import { deriveKey, encryptNote, decryptNote, encryptPath, decryptPath, generateSalt, sha256Hex } from "./crypto";

let key: CryptoKey;
beforeAll(async () => {
  key = await deriveKey("test-passphrase", generateSalt());
});

class MemoryVault implements VaultLike {
  files = new Map<string, string>();
  deleted: string[] = [];
  mtimes = new Map<string, number>();
  async listFiles() {
    return [...this.files.keys()];
  }
  async read(file: string) {
    if (!this.files.has(file)) throw new Error(`missing ${file}`);
    return this.files.get(file)!;
  }
  async write(file: string, content: string) {
    this.files.set(file, content);
  }
  async delete(file: string) {
    this.files.delete(file);
    this.deleted.push(file);
  }
  async exists(file: string) {
    return this.files.has(file);
  }
  async statMtime(file: string): Promise<number | null> {
    return this.mtimes.get(file) ?? null;
  }
}

/** Minimal in-memory DataAdapter for BaseStore/ConflictIndex in tests. */
class MemoryDataAdapter {
  files = new Map<string, string>();
  dirs = new Set<string>();
  async read(p: string): Promise<string> {
    if (!this.files.has(p)) throw new Error(`missing ${p}`);
    return this.files.get(p)!;
  }
  async write(p: string, c: string): Promise<void> {
    this.files.set(p, c);
  }
  async remove(p: string): Promise<void> {
    if (!this.files.delete(p)) throw new Error(`missing ${p}`);
  }
  async exists(p: string): Promise<boolean> {
    return this.files.has(p) || this.dirs.has(p);
  }
  async mkdir(p: string): Promise<void> {
    this.dirs.add(p);
  }
}

class MemoryApi implements SyncApiClient {
  rows = new Map<string, NoteRow>();
  async listSince(watermarkIso: string) {
    return [...this.rows.values()]
      .filter((r) => r.updated_at > watermarkIso)
      .sort((a, b) => a.updated_at.localeCompare(b.updated_at));
  }
  async upsert(row: NoteRow) {
    this.rows.set(row.id, { ...row });
  }
  async softDelete(id: string) {
    const row = this.rows.get(id);
    if (row) row.deleted_at = new Date().toISOString();
  }
  async count() {
    return this.rows.size;
  }
  async fetchAll() {
    return [...this.rows.values()];
  }
  async hardDelete(id: string) {
    this.rows.delete(id);
  }
}

class MemoryStorage implements StateStorage {
  data: string | null = null;
  backup: string | null = null;
  async read() {
    return this.data;
  }
  async write(data: string) {
    this.data = data;
  }
  async readBackup() {
    return this.backup;
  }
  async writeBackup(data: string) {
    this.backup = data;
  }
}

function makeEngine(vault: MemoryVault, api: MemoryApi, storage: MemoryStorage, opts: { exclude?: string[]; deviceId?: string; now?: () => Date; bases?: BaseStore; conflicts?: ConflictIndex } = {}) {
  const state = new StateStore(storage);
  const engine = new SyncEngine({
    client: api,
    vault,
    state,
    key,
    deviceId: opts.deviceId ?? "device-a",
    excludePrefixes: opts.exclude ?? [".obsidian/", ".trash/"],
    now: opts.now ?? (() => new Date("2024-06-01T12:00:00Z")),
    bases: opts.bases,
    conflicts: opts.conflicts,
  });
  return { engine, state };
}

async function seedRemoteNote(api: MemoryApi, content: string, overrides: Partial<NoteRow> = {}): Promise<NoteRow> {
  const blob = await encryptNote(key, content);
  const row: NoteRow = {
    id: crypto.randomUUID(),
    content: blob.content,
    iv: blob.iv,
    device_id: "device-b",
    rev: 1,
    updated_at: "2024-05-01T00:00:00Z",
    deleted_at: null,
    ...overrides,
  };
  api.rows.set(row.id, row);
  return row;
}

describe("SyncEngine", () => {
  it("initial push: uploads all vault files and records state", async () => {
    const vault = new MemoryVault();
    vault.files.set("note1.md", "# One");
    vault.files.set("folder/note2.md", "# Two");
    const api = new MemoryApi();
    const { engine, state } = makeEngine(vault, api, new MemoryStorage());

    const report = await engine.sync();

    expect(report.pushed).toBe(2);
    expect(report.errors).toEqual([]);
    expect(api.rows.size).toBe(2);
    await state.load();
    expect(state.allNotes().length).toBe(2);
    expect(state.watermark).toBe("2024-06-01T12:00:00.000Z");
  });

  it("excludes .obsidian/ and .trash/ and non-md files", async () => {
    const vault = new MemoryVault();
    vault.files.set(".obsidian/app.json", "{}");
    vault.files.set(".trash/old.md", "gone");
    vault.files.set("image.png", "binary");
    vault.files.set("keep.md", "stay");
    const api = new MemoryApi();
    const { engine } = makeEngine(vault, api, new MemoryStorage());

    const report = await engine.sync();

    expect(report.pushed).toBe(1);
    expect(api.rows.size).toBe(1);
  });

  it("pulls a new remote note into synced/<uuid>.md", async () => {
    const vault = new MemoryVault();
    const api = new MemoryApi();
    const row = await seedRemoteNote(api, "from device B");
    const { engine, state } = makeEngine(vault, api, new MemoryStorage());

    const report = await engine.sync();

    expect(report.pulled).toBe(1);
    expect(vault.files.get(`synced/${row.id}.md`)).toBe("from device B");
    await state.load();
    expect(state.getNote(row.id)?.path).toBe(`synced/${row.id}.md`);
  });

  it("pull overwrites an unmodified local file (LWW)", async () => {
    const vault = new MemoryVault();
    vault.files.set("shared.md", "original");
    const api = new MemoryApi();
    const storage = new MemoryStorage();
    const { engine, state } = makeEngine(vault, api, storage);
    await engine.sync(); // push "original"

    // Remote device updates the note after our push.
    const [id, entry] = state.allNotes()[0];
    const newer = await encryptNote(key, "remote newer version");
    api.rows.get(id)!.content = newer.content;
    api.rows.get(id)!.iv = newer.iv;
    api.rows.get(id)!.updated_at = "2024-06-02T00:00:00Z";
    api.rows.get(id)!.rev = 2;
    void entry;

    const report = await engine.sync();

    expect(report.pulled).toBe(1);
    expect(report.pushed).toBe(0); // must NOT re-push stale content
    expect(vault.files.get("shared.md")).toBe("remote newer version");
  });

  it("detects conflicts: local modified + remote newer -> conflict copy", async () => {
    const vault = new MemoryVault();
    vault.files.set("shared.md", "original");
    const api = new MemoryApi();
    const storage = new MemoryStorage();
    const { engine, state } = makeEngine(vault, api, storage, { deviceId: "device-aaaaaaaaaaaa" });
    await engine.sync();

    const [id] = state.allNotes()[0];
    const newer = await encryptNote(key, "remote version");
    api.rows.get(id)!.content = newer.content;
    api.rows.get(id)!.iv = newer.iv;
    api.rows.get(id)!.updated_at = "2024-06-02T00:00:00Z";
    api.rows.get(id)!.device_id = "device-b"; // a FOREIGN device pushed this version
    api.rows.get(id)!.version_id = "remote-v1"; // a foreign push always mints a new version id

    vault.files.set("shared.md", "MY LOCAL EDIT"); // diverged locally

    const report = await engine.sync();

    expect(report.conflicts).toBe(1);
    expect(vault.files.get("shared.md")).toBe("MY LOCAL EDIT"); // local kept
    const conflictFile = [...vault.files.keys()].find((f) => f.includes("conflict"));
    expect(conflictFile).toBeTruthy();
    expect(vault.files.get(conflictFile!)).toBe("remote version");
    // LWW: local edit gets pushed afterwards
    expect(report.pushed).toBe(1);
  });

  it("own-device row + newer local edit -> NO conflict copy; local push wins", async () => {
    // Regression: create-then-edit on one device produced a spurious conflict
    // copy, because the device's own earlier row looked like a "remote change".
    let t = Date.parse("2024-06-01T12:00:00Z");
    const now = (): Date => new Date((t += 1000)); // advance 1s per call
    const vault = new MemoryVault();
    vault.files.set("note.md", "v1");
    const api = new MemoryApi();
    const { engine, state } = makeEngine(vault, api, new MemoryStorage(), { now });

    await engine.sync(); // push v1 (row device_id = device-a)

    vault.files.set("note.md", "v2"); // edited again right after the push
    const report = await engine.sync();

    expect(report.conflicts).toBe(0);
    expect([...vault.files.keys()].some((f) => f.includes("conflict"))).toBe(false);
    expect(report.pushed).toBe(1);
    const [id, entry] = state.allNotes()[0];
    const row = api.rows.get(id)!;
    expect(row.device_id).toBe("device-a");
    expect(row.rev).toBe(2);
    expect(await decryptNote(key, { content: row.content, iv: row.iv })).toBe("v2");
    expect(entry.contentHash).toBe(await sha256Hex("v2"));
    // idle re-pull of the own row must skip cleanly (row.updated_at === lastSyncedUpdatedAt)
    const report2 = await engine.sync();
    expect(report2.pulled).toBe(0);
    expect(report2.pushed).toBe(0);
  });

  it("conflict copies are never pushed; renaming one promotes it", async () => {
    const vault = new MemoryVault();
    vault.files.set("shared.md", "original");
    const api = new MemoryApi();
    const { engine, state } = makeEngine(vault, api, new MemoryStorage(), { deviceId: "device-aaaaaaaaaaaa" });
    await engine.sync(); // push original

    const [id] = state.allNotes()[0];
    const newer = await encryptNote(key, "remote version");
    api.rows.get(id)!.content = newer.content;
    api.rows.get(id)!.iv = newer.iv;
    api.rows.get(id)!.updated_at = "2024-06-02T00:00:00Z";
    api.rows.get(id)!.device_id = "device-b"; // foreign device pushed this version
    api.rows.get(id)!.version_id = "remote-v1"; // a foreign push always mints a new version id

    vault.files.set("shared.md", "MY LOCAL EDIT"); // diverged locally
    await engine.sync(); // conflict copy created (local kept + pushed)
    const conflictFile = [...vault.files.keys()].find((f) => f.includes("conflict"));
    expect(conflictFile).toBeTruthy();

    // Next sync: the conflict copy must NOT be uploaded as a new note.
    const report = await engine.sync();
    expect(report.pushed).toBe(0);
    expect(api.rows.size).toBe(1);
    expect(vault.files.has(conflictFile!)).toBe(true); // kept locally as an artifact

    // Renaming it to a normal name promotes it to a synced note.
    vault.files.set("kept.md", vault.files.get(conflictFile!)!);
    vault.files.delete(conflictFile!);
    const report2 = await engine.sync();
    expect(report2.pushed).toBe(1);
    expect(api.rows.size).toBe(2);
  });

  it("sibling overwrite -> conflict copy on the adopting device (version lineage)", async () => {
    // Shared server, two devices, separate states. Base is synced everywhere;
    // A edits to "a version" and syncs; B edits from the BASE (never pulled
    // A's version) and syncs; A then syncs: the incoming edit is NOT based on
    // A's version -> A keeps its version as a conflict copy instead of losing it.
    let t = Date.parse("2024-06-01T12:00:00Z");
    const now = (): Date => new Date((t += 1000));
    const api = new MemoryApi();

    const vaultA = new MemoryVault();
    vaultA.files.set("note.md", "base");
    const { engine: engineA } = makeEngine(vaultA, api, new MemoryStorage(), { deviceId: "device-a", now });
    await engineA.sync(); // push base

    const vaultB = new MemoryVault();
    vaultB.files.set("note.md", "base");
    const { engine: engineB } = makeEngine(vaultB, api, new MemoryStorage(), { deviceId: "device-b", now });
    await engineB.sync(); // B adopts base (rebound — identical content)

    vaultA.files.set("note.md", "a version");
    await engineA.sync(); // A pushes "a version" (parent = base's version)

    vaultB.files.set("note.md", "b version"); // B edits from the BASE, unaware of A
    await engineB.sync(); // B: conflict copy of A's version + pushes "b version" (parent = base's version)

    const report = await engineA.sync(); // A pulls B's version: sibling overwrite

    expect(report.conflicts).toBe(1);
    expect(vaultA.files.get("note.md")).toBe("b version"); // winner adopted
    const conflictFile = [...vaultA.files.keys()].find((f) => f.includes("conflict"));
    expect(conflictFile).toBeTruthy();
    expect(vaultA.files.get(conflictFile!)).toBe("a version"); // A's version preserved
  });

  it("fast-forward (remote built on my version) -> silent adopt, no conflict copy", async () => {
    let t = Date.parse("2024-06-01T12:00:00Z");
    const now = (): Date => new Date((t += 1000));
    const api = new MemoryApi();

    const vaultA = new MemoryVault();
    vaultA.files.set("note.md", "base");
    const { engine: engineA } = makeEngine(vaultA, api, new MemoryStorage(), { deviceId: "device-a", now });
    await engineA.sync(); // push base

    const vaultB = new MemoryVault();
    vaultB.files.set("note.md", "base");
    const { engine: engineB } = makeEngine(vaultB, api, new MemoryStorage(), { deviceId: "device-b", now });
    await engineB.sync(); // B adopts base

    vaultA.files.set("note.md", "a version");
    await engineA.sync(); // A pushes "a version" (parent = base)

    await engineB.sync(); // B pulls "a version": parent == B's version -> fast-forward
    expect(vaultB.files.get("note.md")).toBe("a version");
    expect([...vaultB.files.keys()].some((f) => f.includes("conflict"))).toBe(false);

    vaultB.files.set("note.md", "b version"); // B edits ON TOP of A's version
    await engineB.sync(); // B pushes (parent = A's version)

    const report = await engineA.sync(); // A pulls: parent == A's version -> silent adopt
    expect(report.conflicts).toBe(0);
    expect(vaultA.files.get("note.md")).toBe("b version");
    expect([...vaultA.files.keys()].some((f) => f.includes("conflict"))).toBe(false);
  });

  it("legacy row without lineage -> silent adopt (no false conflict)", async () => {
    let t = Date.parse("2024-06-01T12:00:00Z");
    const now = (): Date => new Date((t += 1000));
    const vault = new MemoryVault();
    vault.files.set("note.md", "base");
    const api = new MemoryApi();
    const { engine } = makeEngine(vault, api, new MemoryStorage(), { now });
    await engine.sync(); // push base

    const [id] = [...api.rows.keys()];
    const row = api.rows.get(id)!;
    // Simulate a pre-migration row: no lineage, content changed server-side.
    const remote = await encryptNote(key, "remote legacy edit");
    row.content = remote.content;
    row.iv = remote.iv;
    row.version_id = null;
    row.parent_version_id = null;
    row.updated_at = "2024-06-02T00:00:00Z";
    row.device_id = "device-b";

    const report = await engine.sync(); // local unmodified -> adopt
    expect(report.conflicts).toBe(0);
    expect(vault.files.get("note.md")).toBe("remote legacy edit");
    expect([...vault.files.keys()].some((f) => f.includes("conflict"))).toBe(false);
  });

  it("pushes local modifications with incremented rev", async () => {
    const vault = new MemoryVault();
    vault.files.set("note.md", "v1");
    const api = new MemoryApi();
    const { engine } = makeEngine(vault, api, new MemoryStorage());
    await engine.sync();

    vault.files.set("note.md", "v2");
    const report = await engine.sync();

    expect(report.pushed).toBe(1);
    const row = [...api.rows.values()][0];
    expect(row.rev).toBe(2);
  });

  it("local delete -> tombstone row and clean state", async () => {
    const vault = new MemoryVault();
    vault.files.set("doomed.md", "bye");
    const api = new MemoryApi();
    const storage = new MemoryStorage();
    const { engine, state } = makeEngine(vault, api, storage);
    await engine.sync();

    vault.files.delete("doomed.md");
    const report = await engine.sync();

    expect(report.softDeleted).toBe(1);
    const row = [...api.rows.values()][0];
    expect(row.deleted_at).toBeTruthy();
    await state.load();
    expect(state.allNotes().length).toBe(0);
  });

  it("remote delete -> removes local file and state", async () => {
    const vault = new MemoryVault();
    vault.files.set("note.md", "v1");
    const api = new MemoryApi();
    const storage = new MemoryStorage();
    const { engine, state } = makeEngine(vault, api, storage);
    await engine.sync();
    const [id] = state.allNotes()[0];

    api.rows.get(id)!.deleted_at = "2024-06-02T00:00:00Z";
    api.rows.get(id)!.updated_at = "2024-06-02T00:00:00Z";

    const report = await engine.sync();

    expect(report.deletedLocal).toBe(1);
    expect(vault.files.has("note.md")).toBe(false);
    await state.load();
    expect(state.allNotes().length).toBe(0);
  });

  it("rename detection: moved file keeps its UUID, no duplicate row", async () => {
    const vault = new MemoryVault();
    vault.files.set("old-name.md", "same content");
    const api = new MemoryApi();
    const { engine, state } = makeEngine(vault, api, new MemoryStorage());
    await engine.sync();
    const before = [...api.rows.keys()];

    vault.files.delete("old-name.md");
    vault.files.set("new-name.md", "same content");

    const report = await engine.sync();

    expect(report.renames).toBe(1);
    expect(report.softDeleted).toBe(0);
    expect(report.pushed).toBe(1); // rename propagates path_enc on the server
    expect([...api.rows.keys()]).toEqual(before); // same single row
    await state.load();
    expect(state.allNotes()[0][1].path).toBe("new-name.md");
  });

  it("push includes an encrypted path that round-trips", async () => {
    const vault = new MemoryVault();
    vault.files.set("folder/note.md", "hello");
    const api = new MemoryApi();
    const { engine } = makeEngine(vault, api, new MemoryStorage());
    await engine.sync();

    const row = [...api.rows.values()][0];
    expect(row.path_enc).toBeTruthy();
    expect(await decryptPath(key, row.path_enc!)).toBe("folder/note.md");
  });

  it("a fresh device restores the original path from path_enc", async () => {
    const vault = new MemoryVault(); // empty vault = brand-new install
    const api = new MemoryApi();
    // Simulate a row pushed by another device, path encrypted with our key.
    const content = await encryptNote(key, "restored content");
    const row: NoteRow = {
      id: crypto.randomUUID(),
      content: content.content,
      iv: content.iv,
      path_enc: await encryptPath(key, "projects/2024/idea.md"),
      device_id: "device-b",
      rev: 1,
      updated_at: "2024-05-01T00:00:00Z",
      deleted_at: null,
    };
    api.rows.set(row.id, row);

    const { engine } = makeEngine(vault, api, new MemoryStorage());
    const report = await engine.sync();

    expect(report.pulled).toBe(1);
    expect(vault.files.get("projects/2024/idea.md")).toBe("restored content");
    expect([...vault.files.keys()]).not.toContain(`synced/${row.id}.md`);
  });

  it("falls back to synced/<uuid>.md when path_enc is missing (legacy row)", async () => {
    const vault = new MemoryVault();
    const api = new MemoryApi();
    const row = await seedRemoteNote(api, "legacy row"); // no path_enc
    const { engine } = makeEngine(vault, api, new MemoryStorage());
    await engine.sync();
    expect(vault.files.get(`synced/${row.id}.md`)).toBe("legacy row");
  });

  it("falls back to synced/<uuid>.md when the decrypted path collides locally", async () => {
    const vault = new MemoryVault();
    vault.files.set("taken.md", "untracked local file"); // exists, not in state
    const api = new MemoryApi();
    const content = await encryptNote(key, "remote");
    const row: NoteRow = {
      id: crypto.randomUUID(),
      content: content.content,
      iv: content.iv,
      path_enc: await encryptPath(key, "taken.md"),
      device_id: "device-b",
      rev: 1,
      updated_at: "2024-05-01T00:00:00Z",
      deleted_at: null,
    };
    api.rows.set(row.id, row);
    const { engine } = makeEngine(vault, api, new MemoryStorage());
    await engine.sync();
    // local untracked file untouched; remote landed under the uuid fallback
    expect(vault.files.get("taken.md")).toBe("untracked local file");
    expect(vault.files.get(`synced/${row.id}.md`)).toBe("remote");
  });

  it("propagates renames: path_enc updates on the next sync after a move", async () => {
    const vault = new MemoryVault();
    vault.files.set("old.md", "same content");
    const api = new MemoryApi();
    const { engine } = makeEngine(vault, api, new MemoryStorage());
    await engine.sync();

    vault.files.delete("old.md");
    vault.files.set("new.md", "same content");
    await engine.sync(); // rename detection (local)

    const row = [...api.rows.values()][0];
    expect(await decryptPath(key, row.path_enc!)).toBe("new.md");
  });

  it("forcePush re-encrypts rows encrypted under a foreign key", async () => {
    const vault = new MemoryVault();
    vault.files.set("note.md", "content");
    const api = new MemoryApi();
    const { engine } = makeEngine(vault, api, new MemoryStorage());
    await engine.sync();

    // Simulate a row encrypted under a different key (garbage ciphertext).
    const [id] = [...api.rows.keys()];
    api.rows.get(id)!.content = "!!!foreign-key-ciphertext!!!";
    api.rows.get(id)!.iv = "!!!";

    const report = await engine.forcePush();
    expect(report.pushed).toBe(1);
    expect(report.errors).toEqual([]);

    // The row is decryptable again with our key.
    const row = api.rows.get(id)!;
    const plain = await decryptNote(key, { content: row.content, iv: row.iv });
    expect(plain).toBe("content");
    expect(row.rev).toBe(2);
  });

  it("keeps the old watermark when a pull row fails, so it retries next sync", async () => {
    const vault = new MemoryVault();
    vault.files.set("a.md", "x");
    const api = new MemoryApi();
    const storage = new MemoryStorage();
    const { engine, state } = makeEngine(vault, api, storage);
    await engine.sync(); // establishes watermark
    await state.load();
    const wm = state.watermark;

    // A row with garbage ciphertext: decryption must fail.
    const badId = crypto.randomUUID();
    api.rows.set(badId, {
      id: badId,
      content: "!!!not-valid-ciphertext!!!",
      iv: "!!!",
      device_id: "device-b",
      rev: 1,
      updated_at: "2024-06-02T00:00:00Z",
      deleted_at: null,
    });

    const report = await engine.sync();
    expect(report.errors.some((e) => e.includes(badId))).toBe(true);
    await state.load();
    expect(state.watermark).toBe(wm); // NOT advanced — the bad row stays retryable

    // Fix the row; next sync picks it up.
    const blob = await encryptNote(key, "now decryptable");
    api.rows.set(badId, {
      ...api.rows.get(badId)!,
      content: blob.content,
      iv: blob.iv,
    });
    const report2 = await engine.sync();
    expect(report2.pulled).toBe(1);
    expect(report2.errors).toEqual([]);
    await state.load();
    expect(state.watermark).not.toBe(wm);
  });

  it("watermark advances and old rows are not re-pulled", async () => {
    const vault = new MemoryVault();
    const api = new MemoryApi();
    const { engine, state } = makeEngine(vault, api, new MemoryStorage());
    await seedRemoteNote(api, "old note", { updated_at: "2024-05-01T00:00:00Z" });

    await engine.sync(); // pulls the old note
    await state.load();
    // watermark advances to the pull start time (never goes backwards)
    expect(state.watermark).toBe("2024-06-01T12:00:00.000Z");

    const report = await engine.sync(); // nothing newer
    expect(report.pulled).toBe(0);
    expect(vault.files.size).toBe(1); // not duplicated
  });

  it("mass-push guard: cancels when a stateless device would push many files onto a server that has rows", async () => {
    const vault = new MemoryVault();
    for (let i = 0; i < MASS_PUSH_THRESHOLD + 1; i++) vault.files.set(`n${i}.md`, `c${i}`);
    const api = new MemoryApi();
    await seedRemoteNote(api, "already on server");
    const asked: Array<{ files: number; serverRows: number }> = [];

    const engine = new SyncEngine({
      client: api,
      vault,
      state: new StateStore(new MemoryStorage()),
      key,
      deviceId: "device-a",
      excludePrefixes: [".obsidian/", ".trash/"],
      now: () => new Date("2024-06-01T12:00:00Z"),
      confirmMassPush: async (info) => {
        asked.push(info);
        return false;
      },
    });
    const report = await engine.sync();
    expect(asked).toEqual([{ files: MASS_PUSH_THRESHOLD + 1, serverRows: 1 }]);
    expect(report.cancelled).toContain("mass push");
    expect(report.pushed).toBe(0);
    expect(api.rows.size).toBe(1); // nothing pushed
  });

  it("mass-push guard: proceeds when the user confirms", async () => {
    const vault = new MemoryVault();
    for (let i = 0; i < MASS_PUSH_THRESHOLD + 1; i++) vault.files.set(`n${i}.md`, `c${i}`);
    const api = new MemoryApi();
    await seedRemoteNote(api, "already on server");

    const engine = new SyncEngine({
      client: api,
      vault,
      state: new StateStore(new MemoryStorage()),
      key,
      deviceId: "device-a",
      excludePrefixes: [".obsidian/", ".trash/"],
      now: () => new Date("2024-06-01T12:00:00Z"),
      confirmMassPush: async () => true,
    });
    const report = await engine.sync();
    expect(report.cancelled).toBeUndefined();
    expect(report.pushed).toBe(MASS_PUSH_THRESHOLD + 1);
    expect(api.rows.size).toBe(MASS_PUSH_THRESHOLD + 2);
  });

  it("mass-push guard: does not fire on a genuinely empty server (first-time setup)", async () => {
    const vault = new MemoryVault();
    for (let i = 0; i < MASS_PUSH_THRESHOLD + 1; i++) vault.files.set(`n${i}.md`, `c${i}`);
    const api = new MemoryApi();

    const engine = new SyncEngine({
      client: api,
      vault,
      state: new StateStore(new MemoryStorage()),
      key,
      deviceId: "device-a",
      excludePrefixes: [".obsidian/", ".trash/"],
      now: () => new Date("2024-06-01T12:00:00Z"),
      confirmMassPush: async () => {
        throw new Error("guard must not fire when the server is empty");
      },
    });
    const report = await engine.sync();
    expect(report.pushed).toBe(MASS_PUSH_THRESHOLD + 1);
    expect(report.cancelled).toBeUndefined();
  });

  it("state: save rotates the previous version into the backup slot", async () => {
    const storage = new MemoryStorage();
    const s = new StateStore(storage);
    await s.load();
    s.setNote("a", { path: "a.md", contentHash: "h1", lastSyncedUpdatedAt: "2024-01-01T00:00:00Z", rev: 1 });
    await s.save();
    expect(storage.backup).toBeNull(); // nothing to rotate yet
    s.setNote("b", { path: "b.md", contentHash: "h2", lastSyncedUpdatedAt: "2024-01-02T00:00:00Z", rev: 1 });
    await s.save();
    const backup = JSON.parse(storage.backup!) as {
      notes?: Record<string, unknown>;
    };
    expect(backup.notes?.a).toBeTruthy();
    expect(backup.notes?.b).toBeUndefined();
  });

  it("state: load falls back to the backup when the main file is missing", async () => {
    const storage = new MemoryStorage();
    storage.backup = JSON.stringify({
      watermark: "2024-05-01T00:00:00Z",
      notes: { x: { path: "x.md", contentHash: "hx", lastSyncedUpdatedAt: "2024-05-01T00:00:00Z", rev: 1 } },
    });
    const s = new StateStore(storage);
    await s.load();
    expect(s.getNote("x")?.path).toBe("x.md");
    expect(s.watermark).toBe("2024-05-01T00:00:00Z");
  });

  it("restore binding: a stateless device re-binds identical local files instead of duplicating", async () => {
    const vault = new MemoryVault();
    vault.files.set("folder/note.md", "hello world");
    const api = new MemoryApi();
    const blob = await encryptNote(key, "hello world");
    const pathEnc = await encryptPath(key, "folder/note.md");
    const id = crypto.randomUUID();
    api.rows.set(id, {
      id,
      content: blob.content,
      iv: blob.iv,
      path_enc: pathEnc,
      device_id: "device-b",
      rev: 3,
      updated_at: "2024-05-01T00:00:00Z",
      deleted_at: null,
    });

    const state = new StateStore(new MemoryStorage());
    const engine = new SyncEngine({
      client: api,
      vault,
      state,
      key,
      deviceId: "device-a",
      excludePrefixes: [".obsidian/", ".trash/"],
      now: () => new Date("2024-06-01T12:00:00Z"),
      confirmMassPush: async () => {
        throw new Error("guard must not be needed after binding");
      },
    });
    const report = await engine.sync();
    expect(report.rebound).toBe(1);
    expect(report.pushed).toBe(0); // no duplicate row created
    expect(report.pulled).toBe(1);
    expect(api.rows.size).toBe(1);
    // The local file keeps its path; the redundant synced/ copy is gone.
    expect(vault.files.has("folder/note.md")).toBe(true);
    expect(vault.files.size).toBe(1);
    // State now points the row at the original path.
    expect(state.getNote(id)?.path).toBe("folder/note.md");
    expect(state.getNote(id)?.serverPath).toBe("folder/note.md");
  });

  it("restore binding: differing local content is NOT bound (falls through to push)", async () => {
    const vault = new MemoryVault();
    vault.files.set("note.md", "local version");
    const api = new MemoryApi();
    const blob = await encryptNote(key, "remote version");
    const pathEnc = await encryptPath(key, "note.md");
    const id = crypto.randomUUID();
    api.rows.set(id, {
      id,
      content: blob.content,
      iv: blob.iv,
      path_enc: pathEnc,
      device_id: "device-b",
      rev: 1,
      updated_at: "2024-05-01T00:00:00Z",
      deleted_at: null,
    });

    const engine = new SyncEngine({
      client: api,
      vault,
      state: new StateStore(new MemoryStorage()),
      key,
      deviceId: "device-a",
      excludePrefixes: [".obsidian/", ".trash/"],
      now: () => new Date("2024-06-01T12:00:00Z"),
    });
    const report = await engine.sync();
    expect(report.rebound).toBe(0);
    expect(report.pushed).toBe(1); // local file pushed as its own row
    expect(api.rows.size).toBe(2);
    // Remote version preserved at the synced/ fallback path.
    expect(vault.files.has(`synced/${id}.md`)).toBe(true);
    expect(vault.files.get("note.md")).toBe("local version");
  });

  it("pruneUnknownRows deletes only unknown rows past the grace window", async () => {
    const api = new MemoryApi();
    const mk = (id: string, updated: string): NoteRow => ({
      id,
      content: "c",
      iv: "i",
      device_id: "d",
      rev: 1,
      updated_at: updated,
      deleted_at: null,
    });
    const now = Date.parse("2024-06-01T12:00:00Z");
    const known = mk("known", "2020-01-01T00:00:00Z");
    const stale = mk("stale", "2020-01-01T00:00:00Z");
    const recent = mk("recent", "2024-06-01T11:59:30Z"); // 30s old < 60s grace
    api.rows.set(known.id, known);
    api.rows.set(stale.id, stale);
    api.rows.set(recent.id, recent);

    const result = await pruneUnknownRows(api, [known.id], 60_000, now);
    expect(result.pruned).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.errors).toEqual([]);
    expect(api.rows.has(known.id)).toBe(true); // known row untouched
    expect(api.rows.has(recent.id)).toBe(true); // too recent, skipped
    expect(api.rows.has(stale.id)).toBe(false); // orphan pruned
  });

  it("idle sync writes no state file (a deleted state stays deleted)", async () => {
    const vault = new MemoryVault();
    const api = new MemoryApi();
    const storage = new MemoryStorage();
    const engine = new SyncEngine({
      client: api,
      vault,
      state: new StateStore(storage),
      key,
      deviceId: "device-a",
      excludePrefixes: [".obsidian/", ".trash/"],
      now: () => new Date("2024-06-01T12:00:00Z"),
    });
    const report = await engine.sync();
    expect(report.pushed).toBe(0);
    expect(storage.data).toBeNull(); // nothing changed -> file untouched
  });

  it("re-pulling an already-synced row is a no-op", async () => {
    const vault = new MemoryVault();
    vault.files.set("a.md", "x");
    const api = new MemoryApi();
    const state = new StateStore(new MemoryStorage());
    const engine = new SyncEngine({
      client: api,
      vault,
      state,
      key,
      deviceId: "device-a",
      excludePrefixes: [".obsidian/", ".trash/"],
      now: () => new Date("2024-06-01T12:00:00Z"),
    });
    await engine.sync(); // pushes a.md
    // Force a full re-pull of everything.
    await state.setWatermark("1970-01-01T00:00:00Z");
    const report = await engine.sync();
    expect(report.pulled).toBe(0); // row already synced at this rev -> skipped
    expect(report.pushed).toBe(0);
    expect(vault.files.size).toBe(1);
  });

  // --- Phase 8.5: merge-base sidecars + conflict index wiring ---

  it("push writes the merge-base sidecar (version + content)", async () => {
    const vault = new MemoryVault();
    vault.files.set("note.md", "v1");
    const api = new MemoryApi();
    const mem = new MemoryDataAdapter();
    const bases = new BaseStore(mem as unknown as DataAdapter, "plugin");
    const { engine, state } = makeEngine(vault, api, new MemoryStorage(), { bases });
    await engine.sync();
    const [id] = state.allNotes()[0];
    const versionId = state.allNotes()[0][1].versionId!;
    expect(await bases.get(id)).toEqual({ version_id: versionId, content: "v1" });
  });

  it("pull-adopt updates the sidecar to the new version", async () => {
    const vault = new MemoryVault();
    vault.files.set("note.md", "v1");
    const api = new MemoryApi();
    const mem = new MemoryDataAdapter();
    const bases = new BaseStore(mem as unknown as DataAdapter, "plugin");
    const { engine, state } = makeEngine(vault, api, new MemoryStorage(), { bases });
    await engine.sync();
    const [id] = state.allNotes()[0];

    // Foreign device pushes a fast-forward version (parent == our version)
    const row = api.rows.get(id)!;
    const ours = row.version_id!;
    const remote = await encryptNote(key, "remote v2");
    row.content = remote.content;
    row.iv = remote.iv;
    row.device_id = "device-b";
    row.version_id = "v2-uuid";
    row.parent_version_id = ours;
    row.updated_at = "2024-06-02T00:00:00Z";
    row.rev = 2;

    const report = await engine.sync();
    expect(report.conflicts).toBe(0); // fast-forward, silent adopt
    expect(await bases.get(id)).toEqual({ version_id: "v2-uuid", content: "remote v2" });
  });

  it("local delete (tombstone) removes the sidecar", async () => {
    const vault = new MemoryVault();
    vault.files.set("note.md", "v1");
    const api = new MemoryApi();
    const mem = new MemoryDataAdapter();
    const bases = new BaseStore(mem as unknown as DataAdapter, "plugin");
    const { engine, state } = makeEngine(vault, api, new MemoryStorage(), { bases });
    await engine.sync();
    const [id] = state.allNotes()[0];
    expect(await bases.get(id)).toBeTruthy();

    vault.files.delete("note.md");
    await engine.sync();
    expect(api.rows.get(id)!.deleted_at).toBeTruthy();
    expect(await bases.get(id)).toBeNull();
  });

  it("remote delete removes the sidecar", async () => {
    const vault = new MemoryVault();
    vault.files.set("note.md", "v1");
    const api = new MemoryApi();
    const mem = new MemoryDataAdapter();
    const bases = new BaseStore(mem as unknown as DataAdapter, "plugin");
    const { engine, state } = makeEngine(vault, api, new MemoryStorage(), { bases });
    await engine.sync();
    const [id] = state.allNotes()[0];
    expect(await bases.get(id)).toBeTruthy();

    api.rows.get(id)!.deleted_at = "2024-06-02T00:00:00Z";
    api.rows.get(id)!.updated_at = "2024-06-02T00:00:00Z";
    const report = await engine.sync();
    expect(report.deletedLocal).toBe(1);
    expect(await bases.get(id)).toBeNull();
  });

  it("conflict index: both-changed with matching parent snapshots the exact merge base", async () => {
    const vault = new MemoryVault();
    vault.files.set("note.md", "v1");
    const api = new MemoryApi();
    const mem = new MemoryDataAdapter();
    const bases = new BaseStore(mem as unknown as DataAdapter, "plugin");
    const conflicts = new ConflictIndex(mem as unknown as DataAdapter, "plugin/merge-conflicts.json");
    const { engine, state } = makeEngine(vault, api, new MemoryStorage(), { bases, conflicts, deviceId: "device-aaaaaaaaaaaa" });
    await engine.sync(); // push v1
    const [id] = state.allNotes()[0];
    const ourVersion = state.allNotes()[0][1].versionId!;

    // Foreign device pushes a version based on our current version
    const row = api.rows.get(id)!;
    const remote = await encryptNote(key, "remote version");
    row.content = remote.content;
    row.iv = remote.iv;
    row.device_id = "device-b";
    row.version_id = "v2-uuid";
    row.parent_version_id = ourVersion;
    row.updated_at = "2024-06-02T00:00:00Z";
    row.rev = 2;

    vault.files.set("note.md", "MY LOCAL EDIT");
    vault.mtimes.set("note.md", Date.parse("2024-06-01T13:00:00Z"));
    const report = await engine.sync();
    expect(report.conflicts).toBe(1);

    const index = await conflicts.all();
    const copyPath = [...vault.files.keys()].find((f) => f.includes("conflict"))!;
    const entry = index[copyPath];
    expect(entry).toBeTruthy();
    expect(entry.note_uuid).toBe(id);
    expect(entry.base_path).toBe("note.md");
    expect(entry.left).toEqual({ origin: "local", updated_at: "2024-06-01T13:00:00.000Z" });
    expect(entry.right).toEqual({ origin: "remote", device: "device-b", updated_at: "2024-06-02T00:00:00Z" });
    expect(entry.base_version_id).toBe(ourVersion);
    // The base snapshot survives our own push later in this same sync
    // (which overwrites the sidecar) — resolution uses the snapshot.
    expect(entry.base_content).toBe("v1");
    expect(entry.row_version_id).toBe("v2-uuid");
    expect(entry.row_rev).toBe(2);
    const sidecar = await bases.get(id);
    expect(sidecar?.content).toBe("MY LOCAL EDIT");
  });

  it("conflict index: diverged parent -> no merge base (pick-a-side)", async () => {
    const vault = new MemoryVault();
    vault.files.set("note.md", "v1");
    const api = new MemoryApi();
    const mem = new MemoryDataAdapter();
    const bases = new BaseStore(mem as unknown as DataAdapter, "plugin");
    const conflicts = new ConflictIndex(mem as unknown as DataAdapter, "plugin/merge-conflicts.json");
    const { engine, state } = makeEngine(vault, api, new MemoryStorage(), { bases, conflicts, deviceId: "device-aaaaaaaaaaaa" });
    await engine.sync();
    const [id] = state.allNotes()[0];

    const row = api.rows.get(id)!;
    const remote = await encryptNote(key, "remote version");
    row.content = remote.content;
    row.iv = remote.iv;
    row.device_id = "device-b";
    row.version_id = "v2-uuid";
    row.parent_version_id = "some-other-version"; // ≠ our version
    row.updated_at = "2024-06-02T00:00:00Z";
    row.rev = 2;

    vault.files.set("note.md", "MY LOCAL EDIT");
    const report = await engine.sync();
    expect(report.conflicts).toBe(1);

    const index = await conflicts.all();
    const copyPath = [...vault.files.keys()].find((f) => f.includes("conflict"))!;
    expect(index[copyPath].base_version_id).toBeNull();
    expect(index[copyPath].base_content).toBeNull();
  });

  it("conflict index: sibling overwrite records no merge base", async () => {
    const vault = new MemoryVault();
    vault.files.set("note.md", "v1");
    const api = new MemoryApi();
    const mem = new MemoryDataAdapter();
    const bases = new BaseStore(mem as unknown as DataAdapter, "plugin");
    const conflicts = new ConflictIndex(mem as unknown as DataAdapter, "plugin/merge-conflicts.json");
    const { engine, state } = makeEngine(vault, api, new MemoryStorage(), { bases, conflicts, deviceId: "device-aaaaaaaaaaaa" });
    await engine.sync(); // push v1 (our version)
    const [id] = state.allNotes()[0];

    // Foreign device pushes based on a DIVERGED ancestor; local unchanged
    const row = api.rows.get(id)!;
    const remote = await encryptNote(key, "remote version");
    row.content = remote.content;
    row.iv = remote.iv;
    row.device_id = "device-b";
    row.version_id = "v2-uuid";
    row.parent_version_id = "diverged-ancestor";
    row.updated_at = "2024-06-02T00:00:00Z";
    row.rev = 2;

    const report = await engine.sync();
    expect(report.conflicts).toBe(1);
    expect(vault.files.get("note.md")).toBe("remote version"); // adopted

    const index = await conflicts.all();
    const copyPath = [...vault.files.keys()].find((f) => f.includes("conflict"))!;
    const entry = index[copyPath];
    expect(entry.base_version_id).toBeNull(); // ancestor unrecoverable
    expect(entry.base_content).toBeNull();
    expect(entry.left).toEqual({ origin: "remote", device: "device-b", updated_at: "2024-06-02T00:00:00Z" });
    expect(entry.right.origin).toBe("local");
    // Sidecar tracks the adopted version
    expect(await bases.get(id)).toEqual({ version_id: "v2-uuid", content: "remote version" });
  });

  it("resolution sticks: re-pulling a resolved row does NOT recreate the conflict (version guard)", async () => {
    const vault = new MemoryVault();
    vault.files.set("note.md", "v1");
    const api = new MemoryApi();
    const mem = new MemoryDataAdapter();
    const bases = new BaseStore(mem as unknown as DataAdapter, "plugin");
    const conflicts = new ConflictIndex(mem as unknown as DataAdapter, "plugin/merge-conflicts.json");
    const { engine, state } = makeEngine(vault, api, new MemoryStorage(), { bases, conflicts, deviceId: "device-aaaaaaaaaaaa" });
    await engine.sync(); // push v1
    const [id] = state.allNotes()[0];
    const ourVersion = state.allNotes()[0][1].versionId!;

    // Foreign device pushes a version based on ours
    const row = api.rows.get(id)!;
    const remote = await encryptNote(key, "REMOTE VERSION");
    row.content = remote.content;
    row.iv = remote.iv;
    row.device_id = "device-b";
    row.version_id = "v2-uuid";
    row.parent_version_id = ourVersion;
    row.updated_at = "2024-06-02T00:00:00Z";
    row.rev = 2;

    vault.files.set("note.md", "MY RESOLVED VERSION");
    const report1 = await engine.sync();
    expect(report1.conflicts).toBe(1);
    const copyPath = [...vault.files.keys()].find((f) => f.includes("conflict"))!;
    expect(vault.files.has(copyPath)).toBe(true);

    // Resolve: keep left (my version)
    const scans = await collectConflicts(vault, conflicts);
    expect(scans).toHaveLength(1);
    await resolveConflict({ vault, state, conflicts }, scans[0], "keep-left");
    expect(vault.files.has(copyPath)).toBe(false);
    expect(state.getNote(id)!.versionId).toBe("v2-uuid"); // re-parented to the row

    // Simulate a watermark freeze: force a full re-pull of the row
    await state.setWatermark("1970-01-01T00:00:00Z");
    const report2 = await engine.sync();

    expect(report2.conflicts).toBe(0); // version guard: no re-conflict
    expect(vault.files.has(copyPath)).toBe(false); // and no new copy
    expect(vault.files.get("note.md")).toBe("MY RESOLVED VERSION"); // local kept
    expect(report2.pushed).toBe(1); // resolved content pushes back to the server
    const rowAfter = api.rows.get(id)!;
    expect(await decryptNote(key, { content: rowAfter.content, iv: rowAfter.iv })).toBe("MY RESOLVED VERSION");
    expect(rowAfter.parent_version_id).toBe("v2-uuid"); // fast-forward lineage for other devices
  });

  it("stale conflict copy is cleared when the server version moves past the conflict (resolution propagates)", async () => {
    const vault = new MemoryVault();
    vault.files.set("shared.md", "v1");
    const api = new MemoryApi();
    const mem = new MemoryDataAdapter();
    const bases = new BaseStore(mem as unknown as DataAdapter, "plugin");
    const conflicts = new ConflictIndex(mem as unknown as DataAdapter, "plugin/merge-conflicts.json");
    const { engine, state } = makeEngine(vault, api, new MemoryStorage(), { bases, conflicts, deviceId: "device-aaaaaaaaaaaa" });
    await engine.sync(); // push v1 (version V1)
    const [id] = state.allNotes()[0];

    // Another device pushes a version based on V1; we ALSO edited locally.
    const row = api.rows.get(id)!;
    const remote = await encryptNote(key, "REMOTE VERSION");
    row.content = remote.content;
    row.iv = remote.iv;
    row.device_id = "device-x";
    row.version_id = "vA";
    row.parent_version_id = state.allNotes()[0][1].versionId!;
    row.updated_at = "2024-06-02T00:00:00Z";
    row.rev = 2;
    vault.files.set("shared.md", "MY EDIT");

    const report1 = await engine.sync();
    expect(report1.conflicts).toBe(1); // path 2: both modified
    const copyPath = [...vault.files.keys()].find((f) => f.includes("conflict"))!;
    expect(vault.files.get(copyPath)).toBe("REMOTE VERSION"); // remote saved as copy; local kept
    expect(vault.files.get("shared.md")).toBe("MY EDIT");
    const ourPushed = api.rows.get(id)!.version_id!; // our push overwrote the row (LWW)

    // The other device resolves and pushes a resolved version parented off ours.
    // (Fresh reference — the push replaced the row object in the store.)
    const row2 = api.rows.get(id)!;
    const resolved = await encryptNote(key, "RESOLVED VERSION");
    row2.content = resolved.content;
    row2.iv = resolved.iv;
    row2.device_id = "device-x";
    row2.version_id = "vRes";
    row2.parent_version_id = ourPushed;
    row2.updated_at = "2024-06-03T00:00:00Z";
    row2.rev = 4;
    const report2 = await engine.sync();

    // The stale conflict copy is cleared automatically (the entry tracked vA;
    // the server moved past it)...
    expect(report2.staleConflictsRemoved).toBe(1);
    expect(report2.conflicts).toBe(0);
    expect(vault.files.has(copyPath)).toBe(false);
    expect(Object.keys(await conflicts.all())).toHaveLength(0);
    // ...and the resolved content propagates: our local matches our pushed
    // version (unmodified) and vRes parents off it -> fast-forward adopt.
    expect(vault.files.get("shared.md")).toBe("RESOLVED VERSION");
    expect(state.getNote(id)!.versionId).toBe("vRes");
  });

  it("an open conflict copy survives re-pulls while the server version is unchanged", async () => {
    const vault = new MemoryVault();
    vault.files.set("shared.md", "v1");
    const api = new MemoryApi();
    const mem = new MemoryDataAdapter();
    const bases = new BaseStore(mem as unknown as DataAdapter, "plugin");
    const conflicts = new ConflictIndex(mem as unknown as DataAdapter, "plugin/merge-conflicts.json");
    const { engine, state } = makeEngine(vault, api, new MemoryStorage(), { bases, conflicts, deviceId: "device-aaaaaaaaaaaa" });
    await engine.sync(); // push v1 (V1)

    // A foreign device pushes an edit based on a STALE ancestor (sibling overwrite).
    const [id] = state.allNotes()[0];
    const row = api.rows.get(id)!;
    const foreign = await encryptNote(key, "FOREIGN VERSION");
    row.content = foreign.content;
    row.iv = foreign.iv;
    row.device_id = "device-x";
    row.version_id = "vX";
    row.parent_version_id = "stale-base"; // NOT our tracked version
    row.updated_at = "2024-06-02T00:00:00Z";
    row.rev = 2;

    const report1 = await engine.sync();
    expect(report1.conflicts).toBe(1); // path 1: sibling overwrite
    const copyPath = [...vault.files.keys()].find((f) => f.includes("conflict"))!;
    expect(vault.files.get(copyPath)).toBe("v1"); // our version preserved in the copy
    expect(vault.files.get("shared.md")).toBe("FOREIGN VERSION"); // adopted

    // Re-pull the SAME version (watermark reset): the conflict is still open.
    await state.setWatermark("1970-01-01T00:00:00Z");
    const report2 = await engine.sync();
    expect(report2.staleConflictsRemoved).toBeUndefined();
    expect(vault.files.has(copyPath)).toBe(true);
    expect(Object.keys(await conflicts.all())).toHaveLength(1);
  });

  it("a tombstoned note clears its conflict copy", async () => {
    const vault = new MemoryVault();
    vault.files.set("shared.md", "v1");
    const api = new MemoryApi();
    const mem = new MemoryDataAdapter();
    const bases = new BaseStore(mem as unknown as DataAdapter, "plugin");
    const conflicts = new ConflictIndex(mem as unknown as DataAdapter, "plugin/merge-conflicts.json");
    const { engine, state } = makeEngine(vault, api, new MemoryStorage(), { bases, conflicts, deviceId: "device-aaaaaaaaaaaa" });
    await engine.sync();

    const [id] = state.allNotes()[0];
    const row = api.rows.get(id)!;
    const foreign = await encryptNote(key, "FOREIGN VERSION");
    row.content = foreign.content;
    row.iv = foreign.iv;
    row.device_id = "device-x";
    row.version_id = "vX";
    row.parent_version_id = "stale-base";
    row.updated_at = "2024-06-02T00:00:00Z";
    row.rev = 2;
    await engine.sync(); // sibling conflict copy created
    const copyPath = [...vault.files.keys()].find((f) => f.includes("conflict"))!;
    expect(vault.files.has(copyPath)).toBe(true);

    // Remote device tombstones the note.
    row.deleted_at = "2024-06-03T00:00:00Z";
    row.updated_at = "2024-06-03T00:00:00Z";
    const report2 = await engine.sync();

    expect(report2.staleConflictsRemoved).toBe(1);
    expect(vault.files.has(copyPath)).toBe(false);
    expect(Object.keys(await conflicts.all())).toHaveLength(0);
    expect(vault.files.has("shared.md")).toBe(false); // remote delete still wins
  });
});