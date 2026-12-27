// Per-note sidecar store of the content of the version each note last synced
// to — the 3-way merge BASE for conflict resolution (Phase 8.5).
//
// Written whenever state.versionId changes (pull-adopt or push), read at
// conflict-resolution time, and validated by version_id: a merge only proceeds
// when the stored base version is verifiably the common ancestor recorded in
// the conflict index (see conflicts.ts). If the sidecar is missing, corrupt,
// or version-mismatched, the base is unavailable → pick-a-side fallback.
//
// Storage: one small JSON file per note in the plugin folder
// (`<plugin>/merge-bases/<note-uuid>.json`). Per-note atomic writes, no index
// file to keep consistent, rename-stable (keyed by note UUID, which survives
// renames), trivial cleanup. The plugin folder is never synced and never
// leaves the device; content is plaintext but stays inside the vault's own
// trust domain (the vault already holds the plaintext).

import type { DataAdapter } from "obsidian";

export interface MergeBase {
  version_id: string;
  content: string;
}

export class BaseStore {
  constructor(
    private adapter: DataAdapter,
    /** Plugin folder path (manifest.dir). */
    private dir: string,
  ) {}

  private path(uuid: string): string {
    return `${this.dir}/merge-bases/${uuid}.json`;
  }

  /** The stored base, or null when missing/corrupt (base unavailable). */
  async get(uuid: string): Promise<MergeBase | null> {
    try {
      const raw = await this.adapter.read(this.path(uuid));
      const parsed = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed.version_id === "string" &&
        typeof parsed.content === "string"
      ) {
        return { version_id: parsed.version_id, content: parsed.content };
      }
      return null;
    } catch {
      return null;
    }
  }

  async set(uuid: string, versionId: string, content: string): Promise<void> {
    await this.adapter.write(
      this.path(uuid),
      JSON.stringify({ version_id: versionId, content }),
    );
  }

  /** Write only when the stored version differs (idle syncs skip the write). */
  async setIfChanged(
    uuid: string,
    versionId: string | null | undefined,
    content: string,
  ): Promise<void> {
    if (!versionId) return; // legacy row without lineage — no base to store
    const existing = await this.get(uuid);
    if (existing?.version_id === versionId) return;
    await this.set(uuid, versionId, content);
  }

  async delete(uuid: string): Promise<void> {
    try {
      await this.adapter.remove(this.path(uuid));
    } catch {
      // already gone — nothing to clean
    }
  }
}