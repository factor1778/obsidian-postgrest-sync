import { describe, it, expect } from "vitest";
import type { DataAdapter } from "obsidian";
import {
  deriveBasePath,
  collectConflicts,
  autoMergeConflict,
  resolveConflict,
  type MergeDeps,
} from "./merge-conflicts";
import { ConflictIndex, type ConflictEntry } from "./conflicts";
import { StateStore, type StateStorage } from "./state";
import { sha256Hex } from "./crypto";
import type { VaultLike } from "./sync";

const COPY = "Note (conflict-ab12cd34).md";
const BASE = "Note.md";
const UUID = "uuid-1";

class MemoryVault implements VaultLike {
  files = new Map<string, string>();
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
  }
  async exists(file: string) {
    return this.files.has(file);
  }
}

class MemoryDataAdapter {
  files = new Map<string, string>();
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
}

class MemoryStorage implements StateStorage {
  data: string | null = null;
  async read() {
    return this.data;
  }
  async write(data: string) {
    this.data = data;
  }
  async readBackup() {
    return null;
  }
  async writeBackup() {}
}

/** Path-2 entry (both changed): left = our file, right = the copy (their version). */
function entry(overrides: Partial<ConflictEntry> = {}): ConflictEntry {
  return {
    note_uuid: UUID,
    base_path: BASE,
    copy_path: COPY,
    created_at: "2026-08-21T12:00:00.000Z",
    left: { origin: "local", updated_at: "2026-08-21T11:00:00.000Z" },
    right: { origin: "remote", device: "device-bbbbbbbb", updated_at: "2026-08-21T11:30:00.000Z" },
    row_version_id: "row-v",
    row_updated_at: "2026-08-21T11:30:00.000Z",
    row_rev: 3,
    base_version_id: "base-v",
    base_content: "l1\nl2\nl3",
    ...overrides,
  };
}

function seedState(state: StateStore): void {
  state.setNote(UUID, {
    path: BASE,
    contentHash: "old-hash",
    lastSyncedUpdatedAt: "2026-08-20T00:00:00.000Z",
    rev: 2,
    versionId: "our-v",
  });
}

function setup(files: Record<string, string>, state = new StateStore(new MemoryStorage())) {
  const vault = new MemoryVault();
  for (const [p, c] of Object.entries(files)) vault.files.set(p, c);
  const mem = new MemoryDataAdapter();
  const conflicts = new ConflictIndex(mem as unknown as DataAdapter, "p.json");
  const deps: MergeDeps = { vault, state, conflicts };
  return { vault, conflicts, state, deps };
}

describe("deriveBasePath", () => {
  it("strips the conflict suffix", () => {
    expect(deriveBasePath("Note (conflict-ab12cd34).md")).toBe("Note.md");
    expect(deriveBasePath("sub/dir/Note (conflict-ab12cd34).md")).toBe("sub/dir/Note.md");
  });
});

describe("collectConflicts", () => {
  it("pairs copies with their base via the index and flags existence", async () => {
    const { vault, conflicts } = setup({
      [BASE]: "ours",
      [COPY]: "theirs",
      "Other.md": "x",
    });
    await conflicts.set(COPY, entry());
    const scans = await collectConflicts(vault, conflicts);
    expect(scans).toHaveLength(1);
    expect(scans[0]).toMatchObject({ copyPath: COPY, basePath: BASE, baseExists: true });
    expect(scans[0].entry?.note_uuid).toBe(UUID);
  });

  it("legacy copies (no index entry) get entry=null and a derived base", async () => {
    const { vault, conflicts } = setup({ [BASE]: "ours", [COPY]: "theirs" });
    const scans = await collectConflicts(vault, conflicts);
    expect(scans[0].entry).toBeNull();
    expect(scans[0].basePath).toBe(BASE);
  });

  it("prunes index entries whose copy file vanished", async () => {
    const { vault, conflicts } = setup({ [BASE]: "ours", [COPY]: "theirs" });
    await conflicts.set(COPY, entry());
    await conflicts.set("Gone (conflict-ab12cd34).md", entry({ copy_path: "Gone (conflict-ab12cd34).md" }));
    await collectConflicts(vault, conflicts);
    const index = await conflicts.all();
    expect(Object.keys(index)).toEqual([COPY]);
  });

  it("flags a missing base", async () => {
    const { vault, conflicts } = setup({ [COPY]: "theirs" });
    const scans = await collectConflicts(vault, conflicts);
    expect(scans[0].baseExists).toBe(false);
  });
});

describe("autoMergeConflict", () => {
  it("merges clean non-overlapping edits, removes the copy, re-parents state", async () => {
    const { vault, conflicts, state, deps } = setup({
      [BASE]: "A1\nl2\nl3", // ours: changed l1
      [COPY]: "l1\nl2\nB3", // theirs: changed l3
    });
    seedState(state);
    await conflicts.set(COPY, entry());
    const [scan] = await collectConflicts(vault, conflicts);

    expect(await autoMergeConflict(deps, scan)).toBe(true);

    expect(vault.files.get(BASE)).toBe("A1\nl2\nB3");
    expect(vault.files.has(COPY)).toBe(false);
    expect(await conflicts.all()).toEqual({});
    const note = state.getNote(UUID)!;
    expect(note.versionId).toBe("row-v");
    expect(note.contentHash).toBe(await sha256Hex("l1\nl2\nB3")); // row content hash
    expect(note.rev).toBe(3);
    expect(note.lastSyncedUpdatedAt).toBe("2026-08-21T11:30:00.000Z");
  });

  it("refuses (untouched) when there is no verifiable base", async () => {
    const { vault, conflicts, deps } = setup({ [BASE]: "ours", [COPY]: "theirs" });
    await conflicts.set(COPY, entry({ base_content: null, base_version_id: null }));
    const [scan] = await collectConflicts(vault, conflicts);
    expect(await autoMergeConflict(deps, scan)).toBe(false);
    expect(vault.files.get(BASE)).toBe("ours");
    expect(vault.files.get(COPY)).toBe("theirs");
  });

  it("refuses (untouched) on overlapping hunks — never guessed", async () => {
    const { vault, conflicts, deps } = setup({
      [BASE]: "l1\nA2\nl3",
      [COPY]: "l1\nB2\nl3",
    });
    await conflicts.set(COPY, entry());
    const [scan] = await collectConflicts(vault, conflicts);
    expect(await autoMergeConflict(deps, scan)).toBe(false);
    expect(vault.files.get(BASE)).toBe("l1\nA2\nl3");
    expect(vault.files.has(COPY)).toBe(true);
  });

  it("refuses when the base note is missing", async () => {
    const { vault, conflicts, deps } = setup({ [COPY]: "theirs" });
    await conflicts.set(COPY, entry());
    const [scan] = await collectConflicts(vault, conflicts);
    expect(await autoMergeConflict(deps, scan)).toBe(false);
  });
});

describe("resolveConflict", () => {
  it("keep-left (path 2): keeps our file, records the row's hash so it pushes", async () => {
    const { vault, conflicts, state, deps } = setup({
      [BASE]: "MY VERSION",
      [COPY]: "THEIR VERSION",
    });
    seedState(state);
    await conflicts.set(COPY, entry());
    const [scan] = await collectConflicts(vault, conflicts);

    await resolveConflict(deps, scan, "keep-left");

    expect(vault.files.get(BASE)).toBe("MY VERSION");
    expect(vault.files.has(COPY)).toBe(false);
    expect(await conflicts.all()).toEqual({});
    const note = state.getNote(UUID)!;
    expect(note.versionId).toBe("row-v");
    expect(note.contentHash).toBe(await sha256Hex("THEIR VERSION")); // row content -> our content differs -> pushes
  });

  it("keep-right (path 2): copy becomes the note; hash matches -> no push needed", async () => {
    const { vault, conflicts, state, deps } = setup({
      [BASE]: "MY VERSION",
      [COPY]: "THEIR VERSION",
    });
    seedState(state);
    await conflicts.set(COPY, entry());
    const [scan] = await collectConflicts(vault, conflicts);

    await resolveConflict(deps, scan, "keep-right");

    expect(vault.files.get(BASE)).toBe("THEIR VERSION");
    expect(vault.files.has(COPY)).toBe(false);
    const note = state.getNote(UUID)!;
    expect(note.contentHash).toBe(await sha256Hex("THEIR VERSION")); // == local -> no push
  });

  it("keep-left (path 1): adopted remote stays; copy removed; no push", async () => {
    const { vault, conflicts, state, deps } = setup({
      [BASE]: "REMOTE ADOPTED", // path 1: base = the row
      [COPY]: "OUR OLD VERSION",
    });
    seedState(state);
    await conflicts.set(
      COPY,
      entry({
        left: { origin: "remote", device: "device-bbbbbbbb", updated_at: "2026-08-21T11:30:00.000Z" },
        right: { origin: "local", updated_at: "2026-08-21T11:00:00.000Z" },
        base_content: null,
        base_version_id: null,
      }),
    );
    const [scan] = await collectConflicts(vault, conflicts);

    await resolveConflict(deps, scan, "keep-left");

    expect(vault.files.get(BASE)).toBe("REMOTE ADOPTED");
    expect(vault.files.has(COPY)).toBe(false);
    const note = state.getNote(UUID)!;
    expect(note.contentHash).toBe(await sha256Hex("REMOTE ADOPTED")); // == local -> no push
  });

  it("keep-right (path 1): our old version returns; pushes parented off the row", async () => {
    const { vault, conflicts, state, deps } = setup({
      [BASE]: "REMOTE ADOPTED",
      [COPY]: "OUR OLD VERSION",
    });
    seedState(state);
    await conflicts.set(
      COPY,
      entry({
        left: { origin: "remote", device: "device-bbbbbbbb", updated_at: "2026-08-21T11:30:00.000Z" },
        right: { origin: "local", updated_at: "2026-08-21T11:00:00.000Z" },
        base_content: null,
        base_version_id: null,
      }),
    );
    const [scan] = await collectConflicts(vault, conflicts);

    await resolveConflict(deps, scan, "keep-right");

    expect(vault.files.get(BASE)).toBe("OUR OLD VERSION");
    expect(vault.files.has(COPY)).toBe(false);
    const note = state.getNote(UUID)!;
    expect(note.versionId).toBe("row-v");
    expect(note.contentHash).toBe(await sha256Hex("REMOTE ADOPTED")); // != local -> pushes our version back
  });

  it("delete-copy (base missing): removes the copy and its entry", async () => {
    const { vault, conflicts, deps } = setup({ [COPY]: "orphan copy" });
    await conflicts.set(COPY, entry());
    const [scan] = await collectConflicts(vault, conflicts);
    expect(scan.baseExists).toBe(false);

    await resolveConflict(deps, scan, "delete-copy");

    expect(vault.files.has(COPY)).toBe(false);
    expect(await conflicts.all()).toEqual({});
  });

  it("skip changes nothing", async () => {
    const { vault, conflicts, deps } = setup({ [BASE]: "ours", [COPY]: "theirs" });
    await conflicts.set(COPY, entry());
    const [scan] = await collectConflicts(vault, conflicts);

    await resolveConflict(deps, scan, "skip");

    expect(vault.files.get(BASE)).toBe("ours");
    expect(vault.files.get(COPY)).toBe("theirs");
    expect(Object.keys(await conflicts.all())).toEqual([COPY]);
  });

  it("legacy copy (no entry): file ops only, state untouched", async () => {
    const { vault, conflicts, state, deps } = setup({ [BASE]: "ours", [COPY]: "theirs" });
    seedState(state);
    const [scan] = await collectConflicts(vault, conflicts); // no index entry

    await resolveConflict(deps, scan, "keep-right");

    expect(vault.files.get(BASE)).toBe("theirs");
    expect(vault.files.has(COPY)).toBe(false);
    expect(state.getNote(UUID)!.versionId).toBe("our-v"); // untouched
  });
});