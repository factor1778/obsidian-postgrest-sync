// Conflict index (Phase 8.5): metadata recorded at conflict-creation time so
// resolution can be informed and lineage-correct — long after the sync that
// produced the conflict.
//
// One JSON file in the plugin folder (`<plugin>/merge-conflicts.json`), keyed
// by conflict-copy path (the copy path is the source of truth for pairing;
// entries carry everything else). Never synced, never leaves the device.
//
// What each entry captures:
// - left/right sides: origin (this device vs remote device id) + best-known
//   timestamp — what the "Merge conflicts" modal shows the user.
// - row identity at conflict time (version_id / updated_at / rev): used to
//   re-parent state after resolution, so the resolved note pushes as a
//   fast-forward for other devices (no spurious sibling conflicts there).
// - base_version_id: the exact common ancestor version IF both sides
//   verifiably branched from it (path-2 conflicts where the incoming edit's
//   parent == our version). null = no verifiable base → pick-a-side only.

import type { DataAdapter } from "obsidian";

export interface ConflictSide {
  origin: "local" | "remote";
  /** Remote side's device id (short form, for display). */
  device?: string;
  /** Best-known timestamp of this version (ISO), or null when unknown. */
  updated_at: string | null;
}

export interface ConflictEntry {
  note_uuid: string;
  /** Base note path (X.md), vault-relative. */
  base_path: string;
  /** Conflict-copy path (X (conflict-xxxxxxxx).md), vault-relative. */
  copy_path: string;
  /** When the conflict was recorded (ISO). */
  created_at: string;
  /** left = the base note as it sits in the vault; right = the conflict copy. */
  left: ConflictSide;
  right: ConflictSide;
  /** DB row identity at conflict time — lineage re-parenting on resolution. */
  row_version_id: string | null;
  row_updated_at: string | null;
  row_rev: number | null;
  /** Exact common ancestor version, or null (pick-a-side only). */
  base_version_id: string | null;
  /**
   * Snapshot of the base content, captured at conflict time (validated then:
   * it is the content of base_version_id). Non-null ⟺ auto-merge possible —
   * the continuous sidecar store can move on (our own push overwrites it) by
   * the time resolution happens, so the base must travel with the entry.
   */
  base_content: string | null;
}

export type ConflictIndexData = Record<string, ConflictEntry>;

export class ConflictIndex {
  constructor(
    private adapter: DataAdapter,
    private path: string,
  ) {}

  async all(): Promise<ConflictIndexData> {
    try {
      const raw = await this.adapter.read(this.path);
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === "object"
        ? (parsed as ConflictIndexData)
        : {};
    } catch {
      return {};
    }
  }

  async set(copyPath: string, entry: ConflictEntry): Promise<void> {
    const data = await this.all();
    data[copyPath] = entry;
    await this.adapter.write(this.path, JSON.stringify(data, null, 2));
  }

  async delete(copyPath: string): Promise<void> {
    const data = await this.all();
    if (!(copyPath in data)) return;
    delete data[copyPath];
    await this.adapter.write(this.path, JSON.stringify(data, null, 2));
  }

  /**
   * Drop entries whose copy file no longer exists (manually resolved,
   * deleted, or renamed away). Returns the pruned data.
   */
  async prune(copyExists: (copyPath: string) => Promise<boolean>): Promise<ConflictIndexData> {
    const data = await this.all();
    let changed = false;
    for (const key of Object.keys(data)) {
      if (!(await copyExists(key))) {
        delete data[key];
        changed = true;
      }
    }
    if (changed) {
      await this.adapter.write(this.path, JSON.stringify(data, null, 2));
    }
    return data;
  }
}