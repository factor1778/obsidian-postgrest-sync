// Conflict resolution core (Phase 8.5): scan/pairing, automatic 3-way merge,
// and pick-a-side resolution with lineage re-parenting.
//
// No Obsidian runtime imports (types only) — fully testable with fakes; the
// Modal UI lives in merge-modal.ts.
//
// Resolution model:
// - Auto-merge runs ONLY when the conflict entry carries an exact base
//   (base_content snapshot, validated at conflict-record time). Overlapping
//   hunks never merge — "never guessed" — they fall through to pick-a-side.
// - Every resolution re-parents state lineage to the server version recorded
//   at conflict time (row_version_id) and records THAT version's content hash,
//   so the next sync pushes the kept/merged content iff it differs from the
//   server, and other devices see a fast-forward (no spurious conflict copies
//   on their side).

import { CONFLICT_COPY_RE, type VaultLike } from "./sync";
import type { StateStore } from "./state";
import type { ConflictIndex, ConflictEntry } from "./conflicts";
import { tryLineMerge } from "./merge";
import { sha256Hex } from "./crypto";

export interface ConflictScan {
  copyPath: string;
  /** Base note the copy is paired with (vault-relative). */
  basePath: string;
  /** Index entry, or null for legacy copies predating the conflict index. */
  entry: ConflictEntry | null;
  baseExists: boolean;
}

export type Resolution =
  | "keep-left" // keep the base note's content, delete the copy
  | "keep-right" // copy content becomes the base note, copy deleted
  | "skip" // leave everything untouched
  | "delete-copy" // base missing: discard the copy
  | "keep-copy"; // base missing: keep the copy as-is

export interface MergeDeps {
  vault: VaultLike;
  state: StateStore;
  conflicts: ConflictIndex;
}

/** Base-note path for a conflict copy (`X (conflict-abc123).md` -> `X.md`). */
export function deriveBasePath(copyPath: string): string {
  return copyPath.replace(/ \(conflict-[^)]+\)\.md$/, ".md");
}

/**
 * Scan the vault for conflict copies and pair each with its base note.
 * Prunes index entries whose copy file vanished. Copies without an index
 * entry (created before this feature) get entry=null: best-effort labels and
 * pick-a-side only (no verifiable base).
 */
export async function collectConflicts(
  vault: VaultLike,
  conflicts: ConflictIndex,
): Promise<ConflictScan[]> {
  const files = (await vault.listFiles()).filter((f) => CONFLICT_COPY_RE.test(f));
  const index = await conflicts.prune(async (p) => await vault.exists(p));
  const scans: ConflictScan[] = [];
  for (const copyPath of files) {
    const entry = index[copyPath] ?? null;
    const basePath = entry?.base_path ?? deriveBasePath(copyPath);
    scans.push({
      copyPath,
      basePath,
      entry,
      baseExists: await vault.exists(basePath),
    });
  }
  return scans;
}

/**
 * Re-parent state lineage to the server version recorded at conflict time and
 * record that version's content hash. The next push then uploads the kept /
 * merged content iff it differs from the server, parented off the server
 * version — a fast-forward for every other device.
 */
async function reparent(
  deps: MergeDeps,
  entry: ConflictEntry,
  rowContent: string,
): Promise<void> {
  if (!entry.row_version_id) return;
  const note = deps.state.getNote(entry.note_uuid);
  if (!note) return;
  deps.state.setNote(entry.note_uuid, {
    ...note,
    contentHash: await sha256Hex(rowContent),
    lastSyncedUpdatedAt: entry.row_updated_at ?? note.lastSyncedUpdatedAt,
    rev: entry.row_rev ?? note.rev,
    versionId: entry.row_version_id,
  });
}

/**
 * Attempt an automatic 3-way merge for one conflict. Returns true when the
 * conflict was merged (base note written, copy + index entry removed, state
 * re-parented). Returns false — leaving all files untouched — when there is
 * no verifiable base or the merge hits overlapping hunks.
 */
export async function autoMergeConflict(
  deps: MergeDeps,
  scan: ConflictScan,
): Promise<boolean> {
  const entry = scan.entry;
  if (!entry || entry.base_content === null || !scan.baseExists) return false;
  const ours = await deps.vault.read(scan.basePath);
  const theirs = await deps.vault.read(scan.copyPath);
  const result = tryLineMerge(entry.base_content, ours, theirs);
  if (result.status !== "merged") return false;
  await deps.vault.write(scan.basePath, result.content);
  await deps.vault.delete(scan.copyPath);
  await deps.conflicts.delete(scan.copyPath);
  // Path-2 conflict: the server version's content at conflict time was the
  // copy (theirs). Record its hash so the merged content pushes cleanly.
  await reparent(deps, entry, theirs);
  return true;
}

/**
 * Apply a pick-a-side (or copy-only) resolution. Files and state are updated;
 * the index entry is removed. `skip`/`keep-copy` change nothing.
 */
export async function resolveConflict(
  deps: MergeDeps,
  scan: ConflictScan,
  choice: Resolution,
): Promise<void> {
  const entry = scan.entry;
  if (choice === "skip" || choice === "keep-copy") return;
  if (choice === "keep-left" && !scan.baseExists) return; // nothing to keep

  if (choice === "delete-copy") {
    await deps.vault.delete(scan.copyPath);
    if (entry) await deps.conflicts.delete(scan.copyPath);
    return;
  }

  const baseContent = scan.baseExists ? await deps.vault.read(scan.basePath) : null;
  const copyContent = await deps.vault.read(scan.copyPath);

  if (choice === "keep-right") {
    // The copy becomes the base note (recreated if the base is missing).
    await deps.vault.write(scan.basePath, copyContent);
  }
  await deps.vault.delete(scan.copyPath);
  if (entry) await deps.conflicts.delete(scan.copyPath);

  if (!entry) return; // legacy copy: no lineage info — the next sync reconciles
  // The row's content at conflict time: path 2 (left=local, our file kept,
  // copy = their version) -> the copy; path 1 (left=remote, adopted base =
  // the row, copy = our old version) -> the base file.
  const rowContent =
    entry.left.origin === "local" ? copyContent : (baseContent ?? copyContent);
  await reparent(deps, entry, rowContent);
}