// Sync engine: scan-based pull/push with LWW merge, rename detection and tombstones.
//
// Order per sync():
//   1. load state, scan vault
//   2. PULL first (so remote deletes remove files before we would re-push them)
//   3. detect local renames/deletes, then PUSH new + modified notes
//   4. advance watermark, save state
//
// Paths: each row carries an encrypted path blob (path_enc) — the server only
// ever sees ciphertext. Notes arriving with no local mapping are restored to
// their original path when path_enc decrypts cleanly (true restore on a fresh
// install); legacy rows without path_enc, or paths colliding with untracked
// local files, fall back to `synced/<uuid>.md`. Renames propagate on push.

import {
  decryptNote,
  decryptPath,
  encryptNote,
  encryptPath,
  sha256Hex,
  type EncryptedBlob,
} from "./crypto";
import { StateStore } from "./state";
import type { NoteState } from "./state";
import { BaseStore } from "./merge-bases";
import { ConflictIndex, type ConflictSide, type ConflictEntry } from "./conflicts";

export interface NoteRow {
  id: string;
  content: string; // base64 ciphertext
  iv: string; // base64 nonce
  /** Encrypted vault path (JSON blob); null/undefined on legacy rows. */
  path_enc?: string | null;
  device_id: string;
  rev: number;
  updated_at: string;
  deleted_at: string | null;
  /** Random per-version id (lineage token; never a content hash). Legacy rows: null. */
  version_id?: string | null;
  /** version_id this edit was based on; null on legacy rows / first pushes. */
  parent_version_id?: string | null;
}

/** Subset of PostgrestClient the engine needs. */
export interface SyncApiClient {
  listSince(watermarkIso: string): Promise<NoteRow[]>;
  upsert(row: NoteRow): Promise<void>;
  softDelete(id: string): Promise<void>;
  /** Row count (for the mass-push guard); optional. */
  count?(): Promise<number>;
}

/** Minimal vault surface the engine needs (Obsidian vault wrapped by an adapter). */
export interface VaultLike {
  listFiles(): Promise<string[]>;
  read(file: string): Promise<string>;
  write(file: string, content: string): Promise<void>;
  delete(file: string): Promise<void>;
  exists(file: string): Promise<boolean>;
  /** Last-modified time (epoch ms) — conflict timestamps; optional. */
  statMtime?(file: string): Promise<number | null>;
}

export interface SyncEngineDeps {
  client: SyncApiClient;
  vault: VaultLike;
  state: StateStore;
  /** Merge-base sidecars (Phase 8.5); optional for tests. */
  bases?: BaseStore;
  /** Conflict index (Phase 8.5); optional for tests. */
  conflicts?: ConflictIndex;
  key: CryptoKey;
  deviceId: string;
  excludePrefixes: string[];
  /** Injectable clock for tests. */
  now?: () => Date;
  /**
   * Mass-push guard: called before uploading many new files from a stateless
   * device when the server already holds rows. Return false to cancel.
   */
  confirmMassPush?: (info: { files: number; serverRows: number }) => Promise<boolean>;
}

export interface SyncReport {
  pushed: number;
  pulled: number;
  conflicts: number;
  deletedLocal: number; // local files removed due to remote delete
  softDeleted: number; // rows tombstoned due to local delete
  renames: number;
  rebound: number; // untracked local files re-bound to existing rows (restore)
  errors: string[];
  /** Stale conflict copies cleared because the server version moved past the
   *  conflict (resolved/superseded on another device) or the note was
   *  tombstoned. Resolutions therefore propagate to every device. */
  staleConflictsRemoved?: number;
  /** Set when the mass-push guard cancelled the push phase. */
  cancelled?: string;
}

const EPOCH = "1970-01-01T00:00:00Z";
const NEW_NOTE_FOLDER = "synced";
/** Pushing at least this many "new" files from a stateless device triggers the guard. */
export const MASS_PUSH_THRESHOLD = 25;

/**
 * Conflict copies (`X (conflict-<id8>).md`) are LOCAL merge artifacts, not
 * syncable notes: they are never pushed (that would re-upload the losing
 * version as a duplicate note on the next sync), never rename-matched, and
 * never tombstoned. Renaming one to a normal name promotes it to a synced note.
 */
export const CONFLICT_COPY_RE = / \(conflict-.+\)\.md$/;

export interface PruneClient {
  fetchAll(): Promise<NoteRow[]>;
  hardDelete(id: string): Promise<void>;
}

/**
 * Hard-delete rows this device's state doesn't know about (orphan cleanup).
 * Rows updated within `graceMs` are skipped (may be in flight on another
 * device). Destructive: rows are deleted, not tombstoned — only run when you
 * know no other device holds unsynced copies of them.
 */
export async function pruneUnknownRows(
  client: PruneClient,
  knownIds: Iterable<string>,
  graceMs = 60_000,
  nowMs = Date.now(),
): Promise<{ pruned: number; skipped: number; errors: string[] }> {
  const known = new Set(knownIds);
  const rows = await client.fetchAll();
  let pruned = 0;
  let skipped = 0;
  const errors: string[] = [];
  for (const row of rows) {
    if (known.has(row.id)) continue;
    if (nowMs - Date.parse(row.updated_at) < graceMs) {
      skipped++; // too recent — another device may still be working on it
      continue;
    }
    try {
      await client.hardDelete(row.id);
      pruned++;
    } catch (e) {
      errors.push(`hardDelete ${row.id}: ${String(e)}`);
    }
  }
  return { pruned, skipped, errors };
}

export class SyncEngine {
  private deps: SyncEngineDeps;

  constructor(deps: SyncEngineDeps) {
    this.deps = deps;
  }

  private nowIso(): string {
    return (this.deps.now ? this.deps.now() : new Date()).toISOString();
  }

  /**
   * Record a conflict in the index (no-op when the index isn't wired).
   * Best-effort: resolution still works pick-a-side without the index —
   * the merge command falls back to file-based pairing + timestamps.
   */
  private async recordConflict(opts: {
    row: NoteRow;
    entry: NoteState;
    copyPath: string;
    left: ConflictSide;
    right: ConflictSide;
    baseVersionId: string | null;
    baseContent: string | null;
  }): Promise<void> {
    if (!this.deps.conflicts) return;
    try {
      await this.deps.conflicts.set(opts.copyPath, {
        note_uuid: opts.row.id,
        base_path: opts.entry.path,
        copy_path: opts.copyPath,
        created_at: this.nowIso(),
        left: opts.left,
        right: opts.right,
        row_version_id: opts.row.version_id ?? null,
        row_updated_at: opts.row.updated_at,
        row_rev: opts.row.rev,
        base_version_id: opts.baseVersionId,
        base_content: opts.baseContent,
      });
    } catch {
      /* best-effort */
    }
  }

  private isExcluded(path: string): boolean {
    return this.deps.excludePrefixes.some((p) => path.startsWith(p));
  }

  private async decryptRow(row: NoteRow): Promise<string> {
    return decryptNote(this.deps.key, { content: row.content, iv: row.iv } satisfies EncryptedBlob);
  }

  async sync(): Promise<SyncReport> {
    const { client, vault, state } = this.deps;
    const report: SyncReport = {
      pushed: 0, pulled: 0, conflicts: 0, deletedLocal: 0, softDeleted: 0, renames: 0, rebound: 0, errors: [],
    };
    // Capture BEFORE pull/push mutate the state — the mass-push guard needs to
    // know whether this device started stateless (state-reset footgun detection).
    const stateEmptyAtStart = state.allNotes().length === 0;
    await state.load();

    // Drop conflict-index entries whose copy file no longer exists (resolved,
    // deleted, or renamed away by the user). Best-effort: a stale entry is
    // harmless because the merge command re-checks files anyway.
    if (this.deps.conflicts) {
      try {
        await this.deps.conflicts.prune(async (p) => await vault.exists(p));
      } catch {
        /* ignore */
      }
    }

    // Conflict reconciliation map: note id -> local conflict copy (if any).
    // A copy is stale (and removed during pull) once the server version moves
    // past the version recorded in its entry — i.e. the conflict was resolved
    // or superseded on another device — or the note is tombstoned.
    const conflictByNote = new Map<string, string>();
    let conflictIndex: Record<string, ConflictEntry> = {};
    if (this.deps.conflicts) {
      try {
        conflictIndex = await this.deps.conflicts.all();
        for (const [copyPath, entry] of Object.entries(conflictIndex)) {
          conflictByNote.set(entry.note_uuid, copyPath);
        }
      } catch {
        // Reconciliation is best-effort; never block the sync.
      }
    }

    // --- scan vault ---
    const allFiles = (await vault.listFiles()).filter(
      (f) => f.endsWith(".md") && !this.isExcluded(f),
    );
    const local = new Map<string, { content: string; hash: string }>();
    for (const file of allFiles) {
      try {
        const content = await vault.read(file);
        local.set(file, { content, hash: await sha256Hex(content) });
      } catch (e) {
        report.errors.push(`read ${file}: ${String(e)}`);
      }
    }

    // --- PULL ---
    const watermark = state.watermark ?? EPOCH;
    const pullStart = this.nowIso(); // rows created during the pull get picked up next round
    let rows: NoteRow[] = [];
    try {
      rows = await client.listSince(watermark);
    } catch (e) {
      report.errors.push(`pull: ${String(e)}`);
      return report;
    }

    const writtenDuringSync = new Set<string>(); // conflict copies etc. — never pushed
    const deletedDuringSync = new Set<string>(); // files removed by pull — never re-pushed
    let pullFailed = false; // any row failed -> keep old watermark so it retries
    let maxSeen = watermark;
    for (const row of rows) {
      try {
        if (row.updated_at > maxSeen) maxSeen = row.updated_at;

        // Stale-conflict reconciliation: clear a conflict copy once the
        // server version has moved past the conflict (resolved/superseded on
        // another device) or the note is tombstoned.
        const staleCopy = conflictByNote.get(row.id);
        if (staleCopy) {
          const cEntry = conflictIndex[staleCopy];
          const superseded =
            !!cEntry &&
            (row.deleted_at !== null ||
              (row.version_id != null &&
                cEntry.row_version_id != null &&
                row.version_id !== cEntry.row_version_id));
          if (superseded) {
            await vault.delete(staleCopy);
            await this.deps.conflicts!.delete(staleCopy);
            report.staleConflictsRemoved = (report.staleConflictsRemoved ?? 0) + 1;
            conflictByNote.delete(row.id);
            delete conflictIndex[staleCopy];
          }
        }

        const entry = state.getNote(row.id);

        if (row.deleted_at) {
          // Remote delete wins: remove local file + state.
          if (entry && (await vault.exists(entry.path))) {
            await vault.delete(entry.path);
            deletedDuringSync.add(entry.path);
            report.deletedLocal++;
          }
          state.removeNote(row.id);
          await this.deps.bases?.delete(row.id);
          continue;
        }

        const content = await this.decryptRow(row);
        const contentHash = await sha256Hex(content);

        if (!entry) {
          // New note from another device: recover its original path from the
          // encrypted path blob when present (true restore), else fall back to
          // synced/<uuid>.md (legacy rows, or a path that collides locally).
          let remotePath: string | null = null;
          if (row.path_enc) {
            try {
              remotePath = await decryptPath(this.deps.key, row.path_enc);
            } catch {
              // undecryptable path blob (e.g. created under a different key) — fallback
            }
          }
          if (remotePath && !(await vault.exists(remotePath))) {
            // No local collision: restore at the original path.
            await vault.write(remotePath, content);
            writtenDuringSync.add(remotePath);
            state.setNote(row.id, {
              path: remotePath,
              contentHash,
              lastSyncedUpdatedAt: row.updated_at,
              rev: row.rev,
              serverPath: remotePath,
              versionId: row.version_id ?? null,
            });
            await this.deps.bases?.setIfChanged(row.id, row.version_id ?? null, content);
            report.pulled++;
            continue;
          }
          if (remotePath) {
            // Path collides with an existing local file. If the local content
            // is byte-identical, bind directly to it — the same note, no temp
            // copy, no duplicate push (stateless-device restore).
            const localInfo = local.get(remotePath);
            if (localInfo && localInfo.hash === contentHash) {
              state.setNote(row.id, {
                path: remotePath,
                contentHash,
                lastSyncedUpdatedAt: row.updated_at,
                rev: row.rev,
                serverPath: remotePath,
                versionId: row.version_id ?? null,
              });
              await this.deps.bases?.setIfChanged(row.id, row.version_id ?? null, content);
              report.pulled++;
              report.rebound++;
              continue;
            }
            // Different content: keep the remote version at the synced/ fallback
            // (local file stays; push phase decides what happens to it).
          }
          const path = `${NEW_NOTE_FOLDER}/${row.id}.md`;
          await vault.write(path, content);
          writtenDuringSync.add(path); // protect from the delete/rename phase below
          state.setNote(row.id, {
            path,
            contentHash,
            lastSyncedUpdatedAt: row.updated_at,
            rev: row.rev,
            serverPath: path,
            versionId: row.version_id ?? null,
          });
          await this.deps.bases?.setIfChanged(row.id, row.version_id ?? null, content);
          report.pulled++;
          continue;
        }

        const localInfo = local.get(entry.path);
        if (!localInfo) {
          // Local file missing — handled by the delete/rename phase below; skip.
          continue;
        }
        if (localInfo.hash === entry.contentHash) {
          // Unmodified locally: last-writer-wins, take remote.
          // Already synced this exact version? Skip — keeps idle re-pulls
          // cheap and avoids rewriting the state file.
          if (row.updated_at === entry.lastSyncedUpdatedAt) continue;
          if (localInfo.content !== content) {
            // Sibling-overwrite detection (version lineage): if the incoming
            // edit was NOT based on our current version, our version is being
            // REPLACED (not extended) — keep it as a conflict copy on THIS
            // device before adopting. Fast-forwards (parent == our version)
            // and legacy rows (no lineage) adopt silently.
            const parentId = row.parent_version_id ?? null;
            if (parentId && entry.versionId && parentId !== entry.versionId) {
              const siblingPath = entry.path.replace(
                /\.md$/,
                ` (conflict-${this.deps.deviceId.slice(0, 8)}).md`,
              );
              await vault.write(siblingPath, localInfo.content);
              writtenDuringSync.add(siblingPath);
              report.conflicts++;
              // Sibling overwrite: our version is being replaced by an edit
              // based on a diverged ancestor. The common ancestor is gone
              // (row overwritten, no local history) → no merge base.
              await this.recordConflict({
                row,
                entry,
                copyPath: siblingPath,
                left: { origin: "remote", device: row.device_id, updated_at: row.updated_at },
                right: { origin: "local", updated_at: entry.lastSyncedUpdatedAt ?? null },
                baseVersionId: null,
                baseContent: null,
              });
            }
            await vault.write(entry.path, content);
            local.set(entry.path, { content, hash: contentHash }); // keep scan fresh so push phase doesn't re-push stale content
          }
          state.setNote(row.id, {
            ...entry, contentHash, lastSyncedUpdatedAt: row.updated_at, rev: row.rev,
            versionId: row.version_id ?? entry.versionId ?? null,
          });
          await this.deps.bases?.setIfChanged(row.id, row.version_id ?? null, content);
          report.pulled++;
        } else if (row.version_id && row.version_id === entry.versionId) {
          // The row IS the version our state tracks — e.g. a re-pull after a
          // merge resolution re-parented state to it (watermark freezes can
          // re-pull already-processed rows when ANY row fails). The local
          // file is simply newer than the tracked version: not a conflict;
          // the push phase uploads it. Without this guard, re-pulling a
          // resolved row would recreate the conflict copy every sync.
          continue;
        } else if (row.device_id === this.deps.deviceId) {
          // Row pushed by THIS device: the local file is simply newer than our
          // last push (e.g. edited again right after — create-then-edit). Not a
          // conflict: keep local untouched; the push phase uploads the newer
          // content (rev+1). Only foreign-device rows can conflict.
          continue;
        } else {
          // Both sides changed: conflict. Keep local, save remote as conflict copy.
          // versionId is deliberately NOT updated: our content lineage is
          // unchanged, so our next push parents off OUR version — which is
          // what lets the OTHER device detect this as a sibling overwrite.
          const conflictPath = entry.path.replace(
            /\.md$/,
            ` (conflict-${this.deps.deviceId.slice(0, 8)}).md`,
          );
          await vault.write(conflictPath, content);
          writtenDuringSync.add(conflictPath);
          state.setNote(row.id, {
            ...entry, lastSyncedUpdatedAt: row.updated_at, rev: row.rev,
          });
          report.conflicts++;
          // Both changed: the merge base is exact only when the incoming edit
          // was based on OUR current version (both sides verifiably branched
          // from the version stored in the base sidecar). Snapshot the base
          // content NOW — our own push later in this same sync overwrites the
          // sidecar, and resolution happens after that.
          const parentAtConflict = row.parent_version_id ?? null;
          let baseVersionId: string | null = null;
          let baseContent: string | null = null;
          if (parentAtConflict && parentAtConflict === entry.versionId && this.deps.bases) {
            const stored = await this.deps.bases.get(row.id);
            if (stored && stored.version_id === parentAtConflict) {
              baseVersionId = parentAtConflict;
              baseContent = stored.content;
            }
          }
          const mtime = await vault.statMtime?.(entry.path);
          await this.recordConflict({
            row,
            entry,
            copyPath: conflictPath,
            left: {
              origin: "local",
              updated_at:
                mtime !== null && mtime !== undefined
                  ? new Date(mtime).toISOString()
                  : (entry.lastSyncedUpdatedAt ?? null),
            },
            right: { origin: "remote", device: row.device_id, updated_at: row.updated_at },
            baseVersionId,
            baseContent,
          });
        }
      } catch (e) {
        report.errors.push(`pull ${row.id}: ${String(e)}`);
        pullFailed = true;
      }
    }
    // --- local renames / deletes ---
    // A state note whose file vanished: either renamed (a new untracked file has
    // the same hash) or deleted (tombstone the row).
    const trackedPaths = new Set(state.allNotes().map(([, n]) => n.path));
    const untracked = allFiles.filter(
      (f) =>
        !trackedPaths.has(f) &&
        !writtenDuringSync.has(f) &&
        !deletedDuringSync.has(f) &&
        !CONFLICT_COPY_RE.test(f), // conflict copies are local artifacts — never synced
    );
    const consumedRenames = new Set<string>();

    for (const [id, entry] of state.allNotes()) {
      if (local.has(entry.path) || writtenDuringSync.has(entry.path)) continue; // still there (or just created/updated by pull)
      const match = untracked.find(
        (f) =>
          !consumedRenames.has(f) &&
          local.get(f)!.hash === entry.contentHash,
      );
      if (match) {
        state.setNote(id, { ...entry, path: match });
        consumedRenames.add(match);
        report.renames++;
      } else {
        try {
          await client.softDelete(id);
          report.softDeleted++;
        } catch (e) {
          report.errors.push(`softDelete ${id}: ${String(e)}`);
        }
        state.removeNote(id);
        await this.deps.bases?.delete(id);
      }
    }

    // --- Mass-push guard (production safety) ---
    // A device with no state but local files looks like "everything is new".
    // If the server already holds rows, this is usually a state-reset footgun
    // that would duplicate every note — confirm before uploading.
    const newFiles = untracked.filter((f) => !consumedRenames.has(f));
    if (
      newFiles.length >= MASS_PUSH_THRESHOLD &&
      stateEmptyAtStart &&
      this.deps.confirmMassPush
    ) {
      let serverRows = -1; // -1 = unknown
      if (client.count) {
        try {
          serverRows = await client.count();
        } catch {
          /* unknown — still confirm */
        }
      }
      if (serverRows !== 0) {
        const ok = await this.deps.confirmMassPush({
          files: newFiles.length,
          serverRows,
        });
        if (!ok) {
          // Deliberately NOT saving state here: the device stays stateless so
          // the guard keeps firing on subsequent syncs until the situation is
          // resolved (pull the rows, or confirm the push).
          report.cancelled = `mass push of ${newFiles.length} new file(s)`;
          return report;
        }
      }
    }

    // --- PUSH new + modified ---
    for (const file of untracked) {
      if (consumedRenames.has(file)) continue;
      const info = local.get(file)!;
      try {
        const blob = await encryptNote(this.deps.key, info.content);
        const pathEnc = await encryptPath(this.deps.key, file);
        const id = crypto.randomUUID();
        const ts = this.nowIso(); // one timestamp for row + state (idle re-pulls skip cleanly)
        const versionId = crypto.randomUUID(); // lineage: random, never a content hash
        await client.upsert({
          id,
          content: blob.content,
          iv: blob.iv,
          path_enc: pathEnc,
          device_id: this.deps.deviceId,
          rev: 1,
          updated_at: ts,
          deleted_at: null,
          version_id: versionId,
          parent_version_id: null,
        });
        state.setNote(id, {
          path: file,
          contentHash: info.hash,
          lastSyncedUpdatedAt: ts,
          rev: 1,
          serverPath: file,
          versionId,
        });
        await this.deps.bases?.setIfChanged(id, versionId, info.content);
        report.pushed++;
      } catch (e) {
        report.errors.push(`push ${file}: ${String(e)}`);
      }
    }

    for (const [id, entry] of state.allNotes()) {
      const info = local.get(entry.path);
      if (!info) continue;
      const contentChanged = info.hash !== entry.contentHash;
      // Push when the path was never sent (legacy backfill), or when the local
      // path diverged from the last-synced one (rename propagation).
      const pathChanged =
        entry.serverPath === undefined || entry.serverPath !== entry.path;
      if (!contentChanged && !pathChanged) continue;
      try {
        const blob = await encryptNote(this.deps.key, info.content);
        const pathEnc = await encryptPath(this.deps.key, entry.path);
        const ts = this.nowIso(); // one timestamp for row + state
        const versionId = crypto.randomUUID();
        await client.upsert({
          id,
          content: blob.content,
          iv: blob.iv,
          path_enc: pathEnc,
          device_id: this.deps.deviceId,
          rev: entry.rev + 1,
          updated_at: ts,
          deleted_at: null,
          version_id: versionId,
          parent_version_id: entry.versionId ?? null,
        });
        state.setNote(id, {
          ...entry,
          contentHash: info.hash,
          lastSyncedUpdatedAt: ts,
          rev: entry.rev + 1,
          serverPath: entry.path,
          versionId,
        });
        await this.deps.bases?.setIfChanged(id, versionId, info.content);
        report.pushed++;
      } catch (e) {
        report.errors.push(`push ${entry.path}: ${String(e)}`);
      }
    }

    // Advance the watermark only when this sync actually did work AND every
    // pulled row processed cleanly (failed rows retry next sync). An idle poll
    // must not rewrite the state file — that would resurrect a deliberately
    // deleted state and defeat the mass-push guard.
    const didWork =
      rows.length > 0 ||
      report.pushed > 0 ||
      report.softDeleted > 0 ||
      report.renames > 0 ||
      report.conflicts > 0;
    if (!pullFailed && didWork) {
      await state.setWatermark(maxSeen > pullStart ? maxSeen : pullStart);
    }

    await state.save();
    return report;
  }

  /**
   * Re-encrypt and re-upload every known note with the CURRENT key, regardless
   * of hashes. Repairs rows encrypted under a stale/foreign key (e.g. a device
   * that pushed during a broken salt window).
   */
  async forcePush(): Promise<SyncReport> {
    const { client, vault, state } = this.deps;
    const report: SyncReport = {
      pushed: 0, pulled: 0, conflicts: 0, deletedLocal: 0, softDeleted: 0, renames: 0, rebound: 0, errors: [],
    };
    await state.load();
    for (const [id, entry] of state.allNotes()) {
      try {
        const content = await vault.read(entry.path);
        const blob = await encryptNote(this.deps.key, content);
        const pathEnc = await encryptPath(this.deps.key, entry.path);
        const ts = this.nowIso(); // one timestamp for row + state
        const versionId = crypto.randomUUID();
        await client.upsert({
          id,
          content: blob.content,
          iv: blob.iv,
          path_enc: pathEnc,
          device_id: this.deps.deviceId,
          rev: entry.rev + 1,
          updated_at: ts,
          deleted_at: null,
          version_id: versionId,
          parent_version_id: entry.versionId ?? null,
        });
        state.setNote(id, {
          ...entry,
          contentHash: await sha256Hex(content),
          lastSyncedUpdatedAt: ts,
          rev: entry.rev + 1,
          serverPath: entry.path,
          versionId,
        });
        await this.deps.bases?.setIfChanged(id, versionId, content);
        report.pushed++;
      } catch (e) {
        report.errors.push(`forcePush ${entry.path}: ${String(e)}`);
      }
    }
    await state.save();
    return report;
  }
}