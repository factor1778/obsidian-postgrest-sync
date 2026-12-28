import { describe, it, expect } from "vitest";
import type { DataAdapter } from "obsidian";
import { BaseStore } from "./merge-bases";

/** Minimal in-memory DataAdapter (the stores only use read/write/remove). */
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

const asAdapter = (a: MemoryDataAdapter) => a as unknown as DataAdapter;

describe("BaseStore", () => {
  it("round-trips set/get", async () => {
    const store = new BaseStore(asAdapter(new MemoryDataAdapter()), "plugin");
    await store.set("uuid-1", "v1", "content here");
    expect(await store.get("uuid-1")).toEqual({
      version_id: "v1",
      content: "content here",
    });
  });

  it("keys files per note uuid under merge-bases/", async () => {
    const mem = new MemoryDataAdapter();
    const store = new BaseStore(asAdapter(mem), "plugin");
    await store.set("uuid-1", "v1", "x");
    expect([...mem.files.keys()]).toEqual(["plugin/merge-bases/uuid-1.json"]);
  });

  it("returns null for a missing base", async () => {
    const store = new BaseStore(asAdapter(new MemoryDataAdapter()), "plugin");
    expect(await store.get("nope")).toBeNull();
  });

  it("returns null for corrupt JSON", async () => {
    const mem = new MemoryDataAdapter();
    const store = new BaseStore(asAdapter(mem), "plugin");
    await mem.write("plugin/merge-bases/u.json", "{not json");
    expect(await store.get("u")).toBeNull();
  });

  it("returns null for a wrong-shaped payload", async () => {
    const mem = new MemoryDataAdapter();
    const store = new BaseStore(asAdapter(mem), "plugin");
    await mem.write(
      "plugin/merge-bases/u.json",
      JSON.stringify({ version_id: 42, content: 42 }),
    );
    expect(await store.get("u")).toBeNull();
  });

  it("setIfChanged skips when the version is unchanged", async () => {
    const mem = new MemoryDataAdapter();
    const store = new BaseStore(asAdapter(mem), "plugin");
    await store.set("u", "v1", "first");
    await store.setIfChanged("u", "v1", "second");
    expect(await store.get("u")).toEqual({ version_id: "v1", content: "first" });
  });

  it("setIfChanged writes when the version changed", async () => {
    const store = new BaseStore(asAdapter(new MemoryDataAdapter()), "plugin");
    await store.setIfChanged("u", "v2", "new content");
    expect(await store.get("u")).toEqual({ version_id: "v2", content: "new content" });
  });

  it("setIfChanged no-ops on a null/undefined version (legacy rows)", async () => {
    const mem = new MemoryDataAdapter();
    const store = new BaseStore(asAdapter(mem), "plugin");
    await store.setIfChanged("u", null, "x");
    await store.setIfChanged("u", undefined, "x");
    expect(mem.files.size).toBe(0);
  });

  it("delete removes the base; deleting a missing one is silent", async () => {
    const store = new BaseStore(asAdapter(new MemoryDataAdapter()), "plugin");
    await store.set("u", "v1", "x");
    await store.delete("u");
    expect(await store.get("u")).toBeNull();
    await expect(store.delete("u")).resolves.toBeUndefined();
  });
});