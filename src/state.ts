// Local sync state: UUID -> path mapping, hashes, watermarks.
// Stored client-side only; paths never go to the server.

export interface NoteState {
  /** vault-relative path (local only) */
  path: string;
  /** sha256 hex of the plaintext content at last sync */
  contentHash: string;
  /** updated_at of the row as last synced/pushed */
  lastSyncedUpdatedAt: string;
  /** last known row revision */
  rev: number;
  /** The path as last pushed/pulled to/from the server (drives path_enc sync + backfill). */
  serverPath?: string;
  /**
   * Random version id of our current content version (lineage token, never a
   * content hash — zero-knowledge safe). On pull, a row whose
   * parent_version_id differs from this means the remote edit REPLACED our
   * version (sibling overwrite) instead of building on it.
   */
  versionId?: string | null;
}

export interface SyncStateData {
  /** ISO watermark for pulls; null = pull everything */
  watermark: string | null;
  notes: Record<string, NoteState>;
}

export interface StateStorage {
  read(): Promise<string | null>;
  write(data: string): Promise<void>;
  /** Optional backup slot (e.g. sync-state.json.bak) guarding against state loss. */
  readBackup?(): Promise<string | null>;
  writeBackup?(data: string): Promise<void>;
}

export function emptyState(): SyncStateData {
  return { watermark: null, notes: {} };
}

export class StateStore {
  private data: SyncStateData = emptyState();
  private loaded = false;
  private dirty = false;

  constructor(private storage: StateStorage) {}

  async load(): Promise<void> {
    if (this.loaded) return;
    let raw = await this.storage.read();
    if (raw === null && this.storage.readBackup) {
      // Main state file missing/corrupt — fall back to the rotated backup
      // instead of cold-starting (which would re-push every file as new).
      raw = await this.storage.readBackup();
    }
    if (raw) {
      try {
        this.data = JSON.parse(raw) as SyncStateData;
      } catch {
        this.data = emptyState();
      }
    }
    this.loaded = true;
  }

  async save(): Promise<void> {
    if (!this.dirty) return; // nothing changed — leave the file untouched
    // Rotate the previous state into the backup slot before overwriting.
    if (this.storage.writeBackup) {
      try {
        const prev = await this.storage.read();
        if (prev !== null) await this.storage.writeBackup(prev);
      } catch {
        /* backup is best-effort */
      }
    }
    await this.storage.write(JSON.stringify(this.data));
    this.dirty = false;
  }

  get watermark(): string | null {
    return this.data.watermark;
  }

  async setWatermark(iso: string): Promise<void> {
    this.data.watermark = iso;
    this.dirty = true;
  }

  getNote(id: string): NoteState | undefined {
    return this.data.notes[id];
  }

  setNote(id: string, note: NoteState): void {
    this.data.notes[id] = note;
    this.dirty = true;
  }

  removeNote(id: string): void {
    delete this.data.notes[id];
    this.dirty = true;
  }

  allNotes(): Array<[string, NoteState]> {
    return Object.entries(this.data.notes);
  }
}