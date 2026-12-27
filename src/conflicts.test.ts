import { describe, it, expect } from "vitest";
import type { DataAdapter } from "obsidian";
import { ConflictIndex, type ConflictEntry } from "./conflicts";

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

const asAdapter = (a: MemoryDataAdapter) => a as unknown as DataAdapter;

function entry(copyPath: string): ConflictEntry {
  return {
    note_uuid: "uuid-1",
    base_path: "Note.md",
    copy_path: copyPath,
    created_at: "2026-08-21T12:00:00.000Z",
    left: { origin: "local", updated_at: "2026-08-21T11:00:00.000Z" },
    right: { origin: "remote", device: "ab12cd34", updated_at: "2026-08-21T11:30:00.000Z" },
    row_version_id: "row-v",
    row_updated_at: "2026-08-21T11:30:00.000Z",
    row_rev: 3,
    base_version_id: "base-v",
    base_content: "base content",
  };
}

describe("ConflictIndex", () => {
  it("round-trips set/all", async () => {
    const index = new ConflictIndex(asAdapter(new MemoryDataAdapter()), "plugin/merge-conflicts.json");
    await index.set("Note (conflict-ab12cd34).md", entry("Note (conflict-ab12cd34).md"));
    const data = await index.all();
    expect(data["Note (conflict-ab12cd34).md"].note_uuid).toBe("uuid-1");
  });

  it("overwrites an entry for the same copy path", async () => {
    const index = new ConflictIndex(asAdapter(new MemoryDataAdapter()), "p.json");
    await index.set("c.md", { ...entry("c.md"), row_rev: 1 });
    await index.set("c.md", { ...entry("c.md"), row_rev: 2 });
    const data = await index.all();
    expect(Object.keys(data)).toHaveLength(1);
    expect(data["c.md"].row_rev).toBe(2);
  });

  it("delete removes the entry; deleting a missing one is silent", async () => {
    const index = new ConflictIndex(asAdapter(new MemoryDataAdapter()), "p.json");
    await index.set("c.md", entry("c.md"));
    await index.delete("c.md");
    expect(await index.all()).toEqual({});
    await expect(index.delete("c.md")).resolves.toBeUndefined();
  });

  it("all() returns {} when missing or corrupt", async () => {
    const index = new ConflictIndex(asAdapter(new MemoryDataAdapter()), "p.json");
    expect(await index.all()).toEqual({});
    const mem = new MemoryDataAdapter();
    await mem.write("p.json", "corrupt{");
    const index2 = new ConflictIndex(asAdapter(mem), "p.json");
    expect(await index2.all()).toEqual({});
  });

  it("prune drops entries whose copy file is gone", async () => {
    const index = new ConflictIndex(asAdapter(new MemoryDataAdapter()), "p.json");
    await index.set("kept.md", entry("kept.md"));
    await index.set("gone.md", entry("gone.md"));
    const data = await index.prune(async (p) => p === "kept.md");
    expect(Object.keys(data)).toEqual(["kept.md"]);
    // persisted pruned
    expect(Object.keys(await index.all())).toEqual(["kept.md"]);
  });
});