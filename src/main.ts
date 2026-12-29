import {
  App,
  ButtonComponent,
  Modal,
  Notice,
  Platform,
  Plugin,
  PluginSettingTab,
  SecretComponent,
  Setting,
  type TAbstractFile,
  TextComponent,
  requestUrl,
  setIcon,
} from "obsidian";
import { PostgrestSyncSettings, DEFAULT_SETTINGS, SECRET_IDS } from "./settings";
import {
  deriveKey,
  encryptNote,
  decryptNote,
  generateSalt,
  makeVerifier,
  verifyPassphrase,
} from "./crypto";
import { PostgrestClient, type RequestFn } from "./api";
import { SyncEngine, pruneUnknownRows, type SyncReport } from "./sync";
import { StateStore } from "./state";
import { BaseStore } from "./merge-bases";
import { ConflictIndex } from "./conflicts";
import { collectConflicts, autoMergeConflict, type ConflictScan } from "./merge-conflicts";
import { MergeConflictsModal } from "./merge-modal";
import { ObsidianVaultAdapter, PluginFileStorage } from "./vault-adapter";
import { buildSetupSql } from "./setup-sql";

const STATE_FILE = "sync-state.json";
const LEGACY_STATE_FILE = "sync-state.json"; // old builds wrote this to the vault root
// Trailing debounce for event-driven syncs: vault events (including Obsidian's
// frequent autosave writes) coalesce into one sync after activity settles.
const SYNC_DEBOUNCE_MS = 10_000;

/** requestUrl adapter (avoids CORS issues in the Obsidian renderer). */
const requestUrlFn: RequestFn = async (url, init) => {
  const res = await requestUrl({
    url,
    method: init.method ?? "GET",
    headers: init.headers as Record<string, string>,
    body: init.body as string | undefined,
    throw: false,
  });
  // Forward response headers — count() needs Content-Range.
  return { status: res.status, body: res.text, headers: res.headers };
};

export default class PostgrestSyncPlugin extends Plugin {
  declare settings: PostgrestSyncSettings;

  async onload(): Promise<void> {
    await this.loadSettings();
    if (!this.settings.deviceId) {
      this.settings.deviceId = crypto.randomUUID();
      await this.saveSettings();
    }
    await this.migrateStateFile();
    this.addSettingTab(new PostgrestSyncSettingTab(this.app, this));

    this.addCommand({
      id: "sync-now",
      name: "Sync now",
      callback: () => this.syncNow(),
    });

    this.addCommand({
      id: "re-encrypt-all",
      name: "Re-encrypt all notes (after passphrase change)",
      callback: () => {
        new OldPassphraseModal(this.app, (old) => void this.reEncryptAll(old)).open();
      },
    });

    this.addCommand({
      id: "force-push-all",
      name: "Force push all notes (re-encrypt & re-upload with current key)",
      callback: () => void this.runForcePush(),
    });

    this.addCommand({
      id: "prune-orphan-rows",
      name: "Prune unknown server rows (orphan cleanup)",
      callback: () => void this.runPruneOrphans(),
    });

    this.addCommand({
      id: "merge-conflicts",
      name: "Merge conflicts",
      callback: () => void this.mergeConflicts(),
    });

    // Left-ribbon (mobile toolbar) shortcut — manual sync, always reported.
    // The icon reflects state: spins while syncing, alert on error.
    this.ribbonEl = this.addRibbonIcon(
      "cloud-sync",
      "PostgREST Sync — sync now",
      () => this.syncNow(),
    );

    this.registerTriggers();
    this.registerForegroundSync();
    // Cold-start catch-up: sync immediately on load. requestSync(0) runs on
    // the leading edge; the startup vault-event burst coalesces into at most
    // one trailing sync (runSync's finally), so it never stalls or storms.
    if (this.settings.liveSync) this.requestSync(0);
  }

  /** State file lives in the plugin folder: <vault>/.obsidian/plugins/<id>/ */
  /** Plugin folder (always set at runtime for installed plugins). */
  private pluginDir(): string {
    return this.manifest.dir ?? "";
  }

  /** Prefix match against the user's exclude globs — same semantics as the
   * sync engine's isExcluded. Keeps the plugin's own writes (state file,
   * merge sidecars/index in the config folder) from self-triggering syncs. */
  private isExcludedPath(path: string): boolean {
    return this.settings.excludeGlobs.some((p) => path.startsWith(p));
  }

  private statePath(): string {
    return `${this.pluginDir()}/${STATE_FILE}`;
  }

  /** One-time move of the state file from the vault root (old builds). */
  private async migrateStateFile(): Promise<void> {
    try {
      const adapter = this.app.vault.adapter;
      if (
        LEGACY_STATE_FILE !== this.statePath() &&
        (await adapter.exists(LEGACY_STATE_FILE)) &&
        !(await adapter.exists(this.statePath()))
      ) {
        const data = await adapter.read(LEGACY_STATE_FILE);
        await adapter.write(this.statePath(), data);
        await adapter.remove(LEGACY_STATE_FILE);
      }
    } catch (e) {
      console.error("PostgREST Sync: state file migration failed:", e);
    }
  }

  // --- Secrets (Obsidian SecretStorage / keychain, encrypted at rest) ---
  // Settings store the secret NAMES; values are fetched by name from the keychain.

  getPassphrase(): string {
    return this.app.secretStorage?.getSecret(this.settings.passphraseSecretName) ?? "";
  }

  getJwtSecret(): string {
    return this.app.secretStorage?.getSecret(this.settings.jwtSecretName) ?? "";
  }

  getCustomHeaders(): Record<string, string> {
    try {
      const parsed: unknown = JSON.parse(
        this.app.secretStorage?.getSecret(this.settings.headersSecretName) ?? "{}",
      );
      return parsed && typeof parsed === "object"
        ? (parsed as Record<string, string>)
        : {};
    } catch {
      return {};
    }
  }

  setSecret(id: string, value: string): void {
    this.app.secretStorage?.setSecret(id, value);
  }

  // --- Phase 5: live sync triggers ---

  private syncTimer: number | null = null; // pending delayed sync (resume)
  private syncTrailing = false; // changes arrived during a running sync
  private syncing = false;
  private syncManualPending = false; // a manual sync is queued → always report its result
  private reconcileHandle: number | null = null;

  private isConfigured(): boolean {
    const s = this.settings;
    return Boolean(
      s.baseUrl && this.getJwtSecret() && s.jwtRole && this.getPassphrase(),
    );
  }

  // --- Phase 6: failure backoff ---

  private consecutiveFailures = 0;
  private lastFailureAt = 0;

  /** Exponential backoff after failed syncs, capped at 30 minutes. */
  private backoffMs(): number {
    if (this.consecutiveFailures === 0) return 0;
    return Math.min(30 * 60_000, 30_000 * 2 ** (this.consecutiveFailures - 1));
  }

  private noteFailure(): void {
    this.consecutiveFailures++;
    this.lastFailureAt = Date.now();
  }

  private noteSuccess(): void {
    this.consecutiveFailures = 0;
    this.lastFailureAt = 0;
  }

  /**
   * Request a sync.
   *
   * - `delayMs = 0` (vault edits, cold start): runs immediately on the
   *   leading edge. If a sync is already running, the request is recorded and
   *   one trailing sync fires as soon as it finishes — so no change is ever
   *   missed and syncs never overlap.
   * - `delayMs > 0` (foreground resume): waits, then runs; coalesces rapid
   *   app-switching so we don't sync on every single switch.
   *
   * Failure backoff delays whatever is scheduled (don't hammer a failing
   * server). Nothing is scheduled when the plugin isn't configured.
   */
  private requestSync(delayMs: number, manual = false): void {
    if (!this.isConfigured()) return;
    if (manual) this.syncManualPending = true;
    if (this.syncing) {
      this.syncTrailing = true; // coalesce into one trailing sync
      return;
    }
    if (this.syncTimer !== null) {
      window.clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    const backoffWait = Math.max(0, this.lastFailureAt + this.backoffMs() - Date.now());
    const delay = Math.max(delayMs, backoffWait);
    const fire = (): void => {
      this.syncTimer = null;
      void this.runSync();
    };
    if (delay <= 0) fire();
    else this.syncTimer = window.setTimeout(fire, delay);
  }

  /**
   * Mobile lifecycle: iOS/Android suspend backgrounded apps — timers and
   * vault events don't fire while suspended, and Obsidian exposes no
   * official foreground event. `visibilitychange` is the established signal:
   * on resume, schedule a catch-up sync (changes made elsewhere while we
   * were suspended). A short 10s window coalesces rapid app-switching so we
   * don't sync on every single switch. Desktop is excluded — window switches
   * fire the event too, and desktop cold start is covered by the load sync.
   */
  private registerForegroundSync(): void {
    if (!Platform.isMobile) return;
    const onVisibilityChange = (): void => {
      if (document.visibilityState !== "visible") return;
      if (!this.settings.liveSync) return; // manual-only mode
      this.requestSync(10_000);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    this.register(() =>
      document.removeEventListener("visibilitychange", onVisibilityChange),
    );
  }

  private registerTriggers(): void {
    // Event-driven: vault changes schedule a debounced sync (SYNC_DEBOUNCE_MS
    // trailing — bursts coalesce into one sync after activity settles).
    // Excluded paths (notably the plugin's own config-folder writes) are
    // ignored. registerEvent auto-cleans on plugin unload.
    const handler = (file: TAbstractFile, oldPath?: string): void => {
      if (!this.settings.liveSync) return; // manual-only mode
      const oldExcluded = oldPath !== undefined && this.isExcludedPath(oldPath);
      if (oldExcluded && this.isExcludedPath(file.path)) return;
      this.requestSync(SYNC_DEBOUNCE_MS);
    };
    this.registerEvent(this.app.vault.on("create", handler));
    this.registerEvent(this.app.vault.on("modify", handler));
    this.registerEvent(this.app.vault.on("delete", handler));
    this.registerEvent(this.app.vault.on("rename", handler));
    this.resetReconcileTimer();
  }

  /** (Re)start the periodic reconciliation interval from settings. */
  resetReconcileTimer(): void {
    if (this.reconcileHandle !== null) {
      window.clearInterval(this.reconcileHandle);
      this.reconcileHandle = null;
    }
    if (!this.settings.liveSync) return; // manual-only mode: no periodic sync
    const minutes = Math.max(1, this.settings.syncIntervalMinutes);
    this.reconcileHandle = window.setInterval(() => void this.runSync(), minutes * 60_000);
    this.register(() => {
      if (this.reconcileHandle !== null) window.clearInterval(this.reconcileHandle);
    });
  }

  private statusBarText: HTMLElement | null = null;
  private ribbonEl: HTMLElement | null = null;

  private setStatus(text: string): void {
    if (!this.statusBarText) {
      this.statusBarText = this.addStatusBarItem();
    }
    this.statusBarText.setText(text);
  }

  /** Ribbon icon reflects sync state: spin while syncing, alert on error.
   * Icon names verified against Obsidian's bundled icon registry. */
  private setRibbonState(state: "idle" | "syncing" | "error"): void {
    if (!this.ribbonEl) return;
    setIcon(
      this.ribbonEl,
      state === "syncing"
        ? "loader-2"
        : state === "error"
          ? "cloud-alert"
          : "cloud-sync",
    );
    this.ribbonEl.toggleClass("pgs-ribbon-spinning", state === "syncing");
  }

  /**
   * Repair: clear the local KDF salt so the next sync adopts the server's
   * salt from sync_meta. Sync state (note IDs + plaintext content hashes) is
   * key-independent and kept — nothing is deleted.
   */
  resetEncryptionState(): void {
    this.settings.kdfSalt = "";
    this.settings.kdfVerifier = "";
    void this.saveSettings();
  }

  /** Trigger an immediate (leading-edge) sync — used from the settings UI and
   * the command palette. Manual syncs always report their result, even a
   * no-op one. */
  syncNow(): void {
    this.requestSync(0, true);
  }

  /** Run one full sync cycle. Returns the report, or null if not configured. */
  async runSync(): Promise<SyncReport | null> {
    if (this.syncing) return null; // already running; requests coalesce via requestSync
    const manual = this.syncManualPending;
    this.syncManualPending = false;
    const s = this.settings;
    if (!s.baseUrl || !this.getJwtSecret() || !s.jwtRole) {
      new Notice("PostgREST Sync: configure base URL, JWT secret and role first.");
      return null;
    }
    if (!this.getPassphrase()) {
      new Notice("PostgREST Sync: set an encryption passphrase first.");
      return null;
    }
    this.setStatus("PostgREST Sync: syncing…");
    this.setRibbonState("syncing");
    this.syncing = true; // suppress event-triggered syncs during a cycle
    try {
      const client = this.buildClient();
      const state = new StateStore(
        new PluginFileStorage(this.app.vault.adapter, this.statePath()),
      );
      await state.load();

      // The KDF salt must be identical on every device (same passphrase + salt
      // = same key). It is not secret, so the server's sync_meta table is the
      // shared source of truth: first device publishes, fresh devices adopt.
      let saltChanged = false;
      let serverSalt: string | null = null;
      try {
        serverSalt = await client.getMeta("kdf_salt");
      } catch (e) {
        console.error("PostgREST Sync: could not read kdf_salt from server:", e);
        new Notice(
          "PostgREST Sync: sync_meta table not reachable — run migration 003 so devices can agree on the encryption salt. Continuing with the local salt.",
        );
      }
      if (serverSalt !== null) {
        const hasLocalNotes = state.allNotes().length > 0;
        if ((!hasLocalNotes || !s.kdfSalt) && serverSalt !== s.kdfSalt) {
          // Fresh device (nothing synced yet) adopts the server salt.
          s.kdfSalt = serverSalt;
          saltChanged = true;
          await this.saveSettings();
        } else if (s.kdfSalt && serverSalt !== s.kdfSalt) {
          console.error(
            "PostgREST Sync: local KDF salt differs from server salt — keeping local. Existing notes stay decryptable only with the local salt.",
          );
          new Notice(
            "PostgREST Sync: ⚠ encryption salt mismatch with server — this device keeps its local salt. Notes synced by other devices may not decrypt here.",
          );
        }
      } else if (!s.kdfSalt) {
        s.kdfSalt = generateSalt();
        saltChanged = true;
        await this.saveSettings();
      }
      if (s.kdfSalt && serverSalt === null) {
        try {
          await client.setMeta("kdf_salt", s.kdfSalt); // publish for other devices
        } catch (e) {
          console.error("PostgREST Sync: could not publish kdf_salt:", e);
        }
      }

      const key = await deriveKey(this.getPassphrase(), s.kdfSalt);
      if (saltChanged || !s.kdfVerifier) {
        // Keep the passphrase verifier in sync with the resolved salt.
        s.kdfVerifier = await makeVerifier(key);
        await this.saveSettings();
      }
      const engine = new SyncEngine({
        client,
        vault: new ObsidianVaultAdapter(this.app.vault, this.app.fileManager),
        state,
        key,
        deviceId: s.deviceId,
        excludePrefixes: s.excludeGlobs,
        bases: new BaseStore(this.app.vault.adapter, this.pluginDir()),
        conflicts: new ConflictIndex(this.app.vault.adapter, `${this.pluginDir()}/merge-conflicts.json`),
        confirmMassPush: (info) =>
          new Promise((resolve) => {
            new MassPushModal(this.app, info, resolve).open();
          }),
      });
      const report = await engine.sync();
      if (report.cancelled) {
        new Notice(
          `PostgREST Sync: cancelled — ${report.cancelled}. The server already holds rows; check your sync state before retrying.`,
        );
        this.setStatus("PostgREST Sync: cancelled (mass-push guard)");
        this.setRibbonState("idle");
        return report;
      }
      const reboundPart = report.rebound ? ` ⟲${report.rebound}` : "";
      const stalePart = report.staleConflictsRemoved ? ` 🧹${report.staleConflictsRemoved}` : "";
      const summary = `↑${report.pushed} ↓${report.pulled} ⚠${report.conflicts} 🗑${report.softDeleted + report.deletedLocal}${reboundPart}${stalePart}`;
      // Quiet by default: background (event/periodic) syncs only notify when
      // something actually changed or failed — a no-op reconcile stays a
      // status-bar update. Manual syncs always report.
      const meaningful =
        report.pushed +
          report.pulled +
          report.conflicts +
          report.softDeleted +
          report.deletedLocal +
          report.renames +
          report.rebound +
          (report.staleConflictsRemoved ?? 0) >
        0;
      if (report.errors.length) {
        // Log only paths/messages, never note content or keys.
        console.error("PostgREST Sync errors:", report.errors);
        this.noteFailure();
        new Notice(`PostgREST Sync done with ${report.errors.length} error(s): ${summary}`);
        this.setStatus(`PostgREST Sync: ⚠ ${report.errors.length} errors`);
        this.setRibbonState("error");
      } else {
        this.noteSuccess();
        if (meaningful || manual) new Notice(`PostgREST Sync: ${summary}`);
        this.setStatus(`PostgREST Sync: ✓ ${new Date().toLocaleTimeString()}`);
        this.setRibbonState("idle");
      }
      return report;
    } catch (e) {
      console.error("PostgREST Sync failed:", e);
      this.noteFailure();
      new Notice(`PostgREST Sync failed: ${String(e)}`);
      this.setStatus("PostgREST Sync: ✗ error");
      this.setRibbonState("error");
      return null;
    } finally {
      this.syncing = false;
      // If changes arrived during this cycle, fire exactly one trailing sync
      // so the last edit is never left unsynced. (Coalesces bursts into one.)
      if (this.syncTrailing) {
        this.syncTrailing = false;
        this.requestSync(SYNC_DEBOUNCE_MS);
      }
    }
  }

  /**
   * Hard-delete server rows this device's sync state doesn't know about
   * (orphans left by state resets / failed syncs). Confirms first — destructive.
   */
  async runPruneOrphans(): Promise<void> {
    const s = this.settings;
    if (!s.baseUrl || !this.getJwtSecret() || !s.jwtRole) {
      new Notice("PostgREST Sync: configure connection first.");
      return;
    }
    const client = this.buildClient();
    const state = new StateStore(
      new PluginFileStorage(this.app.vault.adapter, this.statePath()),
    );
    await state.load();
    const knownIds = state.allNotes().map(([id]) => id);
    let preview: number;
    let total: number;
    try {
      const rows = await client.fetchAll();
      total = rows.length;
      const known = new Set(knownIds);
      preview = rows.filter((r) => !known.has(r.id)).length;
    } catch (e) {
      console.error("PostgREST Sync prune preview failed:", e);
      new Notice(`PostgREST Sync: could not read server rows: ${String(e)}`);
      return;
    }
    if (preview === 0) {
      new Notice(`PostgREST Sync: nothing to prune (${total} row(s), all known).`);
      return;
    }
    new PruneModal(
      this.app,
      { known: knownIds.length, total, unknown: preview },
      (ok) => void this.runPrune(ok ? client : null, knownIds),
    ).open();
  }

  private async runPrune(
    client: PostgrestClient | null,
    knownIds: string[],
  ): Promise<void> {
    if (!client) return; // cancelled
    this.setStatus("PostgREST Sync: pruning orphan rows…");
    try {
      const result = await pruneUnknownRows(client, knownIds);
      new Notice(
        `PostgREST Sync: pruned ${result.pruned} orphan row(s)` +
          (result.skipped ? `, skipped ${result.skipped} recent` : "") +
          (result.errors.length ? `, ${result.errors.length} error(s) — see console` : "") +
          ".",
      );
      if (result.errors.length) {
        console.error("PostgREST Sync prune errors:", result.errors);
      }
      this.setStatus(`PostgREST Sync: ✓ pruned ${result.pruned}`);
    } catch (e) {
      console.error("PostgREST Sync prune failed:", e);
      new Notice(`PostgREST Sync prune failed: ${String(e)}`);
      this.setStatus("PostgREST Sync: ✗ error");
    }
  }

  /** Re-encrypt + re-upload every known note with the current key. */
  /**
   * "Merge conflicts": pair conflict copies with their base notes, auto-merge
   * where a verifiable exact base exists (clean 3-way merge), and ask
   * (per conflict, keep-left/keep-right/skip) for the rest. Resolved notes
   * push as normal new revisions on the next sync (lineage re-parented at
   * resolution time — other devices see a fast-forward).
   */
  async mergeConflicts(): Promise<void> {
    if (this.syncing) {
      new Notice("PostgREST Sync: a sync is running — try merging again in a moment.");
      return;
    }
    // Hold the syncing flag for the whole operation (including while the modal
    // is open): event-driven requestSync calls coalesce into the trailing
    // flag instead of racing our state load/save. Released after the final
    // state save, then a sync flushes everything.
    this.syncing = true;
    const release = (): void => {
      this.syncing = false;
      // Flush after a conflict resolution: the user acted, so always report.
      this.requestSync(0, true);
    };
    try {
      const vault = new ObsidianVaultAdapter(this.app.vault, this.app.fileManager);
      const state = new StateStore(
        new PluginFileStorage(this.app.vault.adapter, this.statePath()),
      );
      await state.load();
      const conflicts = new ConflictIndex(
        this.app.vault.adapter,
        `${this.pluginDir()}/merge-conflicts.json`,
      );
      const scans = await collectConflicts(vault, conflicts);
      if (scans.length === 0) {
        this.syncing = false; // nothing to flush
        new Notice("PostgREST Sync: no conflict copies found.");
        return;
      }
      const deps = { vault, state, conflicts };
      let merged = 0;
      const unresolved: ConflictScan[] = [];
      for (const scan of scans) {
        if (await autoMergeConflict(deps, scan)) merged++;
        else unresolved.push(scan);
      }
      if (merged > 0) await state.save();
      if (unresolved.length === 0) {
        release();
        new Notice(
          `PostgREST Sync: merged ${merged} conflict${merged === 1 ? "" : "s"} automatically — syncing.`,
        );
        return;
      }
      new MergeConflictsModal(this.app, unresolved, deps, (changed) => {
        const flush = (): void => release();
        if (changed) void state.save().then(flush);
        else flush();
      }).open();
    } catch (e) {
      release();
      console.error("PostgREST Sync: merge failed:", e);
      new Notice("PostgREST Sync: merge failed — see console for details.");
    }
  }

  async runForcePush(): Promise<void> {
    const s = this.settings;
    if (!s.baseUrl || !this.getJwtSecret() || !s.jwtRole) {
      new Notice("PostgREST Sync: configure connection first.");
      return;
    }
    if (!this.getPassphrase() || !s.kdfSalt) {
      new Notice("PostgREST Sync: passphrase/salt not configured — run a normal sync first.");
      return;
    }
    this.setStatus("PostgREST Sync: force pushing…");
    this.syncing = true;
    try {
      const client = this.buildClient();
      const state = new StateStore(
        new PluginFileStorage(this.app.vault.adapter, this.statePath()),
      );
      // Shared KDF salt agreement (same rule as a normal sync): if sync_meta
      // is empty (e.g. truncated), publish this device's salt so other devices
      // agree on the key. Warn on mismatch but proceed — force push is an
      // explicit repair action.
      try {
        const serverSalt = await client.getMeta("kdf_salt");
        if (serverSalt === null) {
          await client.setMeta("kdf_salt", s.kdfSalt);
        } else if (serverSalt !== s.kdfSalt) {
          new Notice(
            "PostgREST Sync: WARNING — local KDF salt differs from the server's; force-pushed notes may be undecryptable on other devices.",
          );
          console.error("PostgREST Sync: KDF salt mismatch (local vs sync_meta)");
        }
      } catch {
        // sync_meta unreachable — proceed with the local salt
      }
      const key = await deriveKey(this.getPassphrase(), s.kdfSalt);
      const engine = new SyncEngine({
        client,
        vault: new ObsidianVaultAdapter(this.app.vault, this.app.fileManager),
        state,
        key,
        deviceId: s.deviceId,
        excludePrefixes: s.excludeGlobs,
        bases: new BaseStore(this.app.vault.adapter, this.pluginDir()),
        conflicts: new ConflictIndex(this.app.vault.adapter, `${this.pluginDir()}/merge-conflicts.json`),
      });
      const report = await engine.forcePush();
      new Notice(`PostgREST Sync: force pushed ${report.pushed} note(s)${report.errors.length ? `, ${report.errors.length} error(s) — see console` : ""}.`);
      if (report.errors.length) console.error("PostgREST Sync force-push errors:", report.errors);
      this.setStatus(`PostgREST Sync: ✓ force pushed ${report.pushed}`);
    } catch (e) {
      console.error("PostgREST Sync force push failed:", e);
      new Notice(`PostgREST Sync force push failed: ${String(e)}`);
      this.setStatus("PostgREST Sync: ✗ error");
    } finally {
      this.syncing = false;
    }
  }

  /**
   * Re-encrypt every note in the database with the new passphrase (from keychain),
   * decrypting with the old one. Tombstones are skipped (never decrypted).
   */
  async reEncryptAll(oldPassphrase: string): Promise<void> {
    const s = this.settings;
    if (!s.baseUrl || !this.getJwtSecret() || !s.jwtRole) {
      new Notice("PostgREST Sync: configure connection first.");
      return;
    }
    if (!this.getPassphrase()) {
      new Notice("PostgREST Sync: set the NEW passphrase in settings first.");
      return;
    }
    if (!s.kdfSalt) {
      new Notice("PostgREST Sync: no KDF salt found — nothing to re-encrypt.");
      return;
    }
    this.setStatus("PostgREST Sync: re-encrypting…");
    try {
      const oldKey = await deriveKey(oldPassphrase, s.kdfSalt);
      const newKey = await deriveKey(this.getPassphrase(), s.kdfSalt);
      const client = this.buildClient();
      const rows = await client.fetchAll();
      let done = 0;
      let failed = 0;
      for (const row of rows) {
        if (row.deleted_at) continue; // tombstones hold no decryptable content
        try {
          const plaintext = await decryptNote(oldKey, { content: row.content, iv: row.iv });
          const blob = await encryptNote(newKey, plaintext);
          await client.upsert({
            ...row,
            content: blob.content,
            iv: blob.iv,
            rev: row.rev + 1,
            updated_at: new Date().toISOString(),
            device_id: s.deviceId,
          });
          done++;
        } catch {
          failed++;
        }
      }
      if (done === 0 && failed > 0) {
        new Notice("Re-encrypt failed: could not decrypt any notes — is the old passphrase correct?");
        this.setStatus("PostgREST Sync: ✗ re-encrypt failed");
        return;
      }
      new Notice(`Re-encrypted ${done} note(s)${failed ? `, ${failed} failed` : ""}.`);
      this.setStatus("PostgREST Sync: ✓ re-encrypted");
    } catch (e) {
      console.error("PostgREST Sync re-encrypt failed:", e);
      new Notice(`Re-encrypt failed: ${String(e)}`);
      this.setStatus("PostgREST Sync: ✗ re-encrypt failed");
    }
  }

  buildClient(): PostgrestClient {
    const s = this.settings;
    return new PostgrestClient({
      baseUrl: s.baseUrl,
      schema: s.schema,
      jwtSecret: this.getJwtSecret(),
      jwtRole: s.jwtRole,
      customHeaders: this.getCustomHeaders(),
      deviceId: s.deviceId,
      fetchFn: requestUrlFn,
    });
  }

  onunload(): void {
    // registerEvent / register clean up listeners and timers automatically.
  }

  async loadSettings(): Promise<void> {
    // One-time migration: move legacy plaintext secrets out of data.json
    // into Obsidian's keychain (SecretStorage).
    const raw = (await this.loadData()) as Record<string, unknown> | null;
    if (raw && this.app.secretStorage) {
      const ss = this.app.secretStorage;
      let dirty = false;
      if (typeof raw.passphrase === "string" && raw.passphrase) {
        if (!ss.getSecret(SECRET_IDS.passphrase)) {
          ss.setSecret(SECRET_IDS.passphrase, raw.passphrase);
        }
        delete raw.passphrase;
        dirty = true;
      }
      if (typeof raw.jwtSecret === "string" && raw.jwtSecret) {
        if (!ss.getSecret(SECRET_IDS.jwtSecret)) {
          ss.setSecret(SECRET_IDS.jwtSecret, raw.jwtSecret);
        }
        delete raw.jwtSecret;
        dirty = true;
      }
      if (raw.customHeaders && typeof raw.customHeaders === "object") {
        if (!ss.getSecret(SECRET_IDS.headers)) {
          ss.setSecret(SECRET_IDS.headers, JSON.stringify(raw.customHeaders));
        }
        delete raw.customHeaders;
        dirty = true;
      }
      if (dirty) {
        await this.saveData(raw);
      }
    }
    const loaded: unknown = await this.loadData();
    this.settings = Object.assign(
      {},
      DEFAULT_SETTINGS,
      loaded && typeof loaded === "object" ? loaded : {},
    );
    // The config folder is not necessarily ".obsidian" (Vault#configDir):
    // make sure it is excluded so plugin internals never sync.
    const cfgDir = `${this.app.vault.configDir}/`;
    if (!this.settings.excludeGlobs.includes(cfgDir)) {
      this.settings.excludeGlobs = [cfgDir, ...this.settings.excludeGlobs];
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}

/** Shows the generated setup SQL with a copy button. */
class SetupSqlModal extends Modal {
  constructor(
    app: App,
    private sql: string,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl("h2", { text: "PostgREST Sync — setup SQL" });
    contentEl.createEl("p", {
      text: "Run this once as a database admin (psql), adjusting the role name in the grants. Then reload the PostgREST schema cache (NOTIFY pgrst, 'reload schema';).",
    });
    const area = contentEl.createEl("textarea", {
      cls: "postgrest-sync-sql",
      attr: { readonly: "true", rows: "22", spellcheck: "false" },
    });
    area.value = this.sql;
    new ButtonComponent(contentEl)
      .setButtonText("Copy to clipboard")
      .setCta()
      .onClick(async () => {
        try {
          await navigator.clipboard.writeText(this.sql);
          new Notice("Setup SQL copied.");
        } catch {
          area.select();
          new Notice("Clipboard unavailable — text selected, press Cmd+C.");
        }
      });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** Asks for the old passphrase before a re-encrypt run. */
class PruneModal extends Modal {
  constructor(
    app: App,
    private info: { known: number; total: number; unknown: number },
    private resolve: (ok: boolean) => void,
  ) {
    super(app);
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "Prune orphan server rows?" });
    contentEl.createEl("p", {
      text: `This device's sync state knows ${this.info.known} note(s); the server holds ${this.info.total} row(s). ${this.info.unknown} row(s) are unknown to this device.`,
    });
    contentEl.createEl("p", {
      text: "Unknown rows will be PERMANENTLY deleted (not tombstoned). Only proceed if you are certain no other device holds unsynced copies of them — e.g. right after a restore incident. Rows updated in the last minute are skipped automatically.",
    });
    const btns = contentEl.createDiv("modal-button-container");
    btns.createEl("button", { text: "Cancel" }).onclick = () => {
      this.resolve(false);
      this.close();
    };
    btns.createEl("button", { text: "Prune" }).onclick = () => {
      this.resolve(true);
      this.close();
    };
  }

  onClose() {
    this.contentEl.empty();
  }
}

class MassPushModal extends Modal {
  constructor(
    app: App,
    private info: { files: number; serverRows: number },
    private resolve: (ok: boolean) => void,
  ) {
    super(app);
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "Confirm mass push" });
    contentEl.createEl("p", {
      text: `This device is about to upload ${this.info.files} file(s) as NEW notes, but it has no sync state and the server already holds ${
        this.info.serverRows === -1 ? "an unknown number of" : this.info.serverRows
      } row(s).`,
    });
    contentEl.createEl("p", {
      text: "This usually means the sync state was reset while the vault still contains files — continuing will create duplicate notes on the server. Cancel and investigate instead, unless this really is a first-time setup.",
    });
    const btns = contentEl.createDiv("modal-button-container");
    btns.createEl("button", { text: "Cancel" }).onclick = () => {
      this.resolve(false);
      this.close();
    };
    btns.createEl("button", { text: "Push anyway" }).onclick = () => {
      this.resolve(true);
      this.close();
    };
  }

  onClose() {
    this.contentEl.empty();
  }
}

/** Confirmation for the salt-reset repair action. */
class ResetSaltModal extends Modal {
  constructor(app: App, private onConfirm: () => void) {
    super(app);
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "Reset encryption salt?" });
    contentEl.createEl("p", {
      text: "This clears the local KDF salt so the next sync adopts the server's salt from sync_meta. Use it when a salt mismatch was reported but this device's notes came from the server.",
    });
    contentEl.createEl("p", {
      text: "Note IDs and sync state are kept; nothing is deleted. After the reset, notes decrypt with the server's salt on the next sync.",
    });
    const btns = contentEl.createDiv("modal-button-container");
    btns.createEl("button", { text: "Cancel" }).onclick = () => {
      this.close();
    };
    btns.createEl("button", { text: "Reset salt" }).onclick = () => {
      this.onConfirm();
      this.close();
    };
  }

  onClose() {
    this.contentEl.empty();
  }
}

class OldPassphraseModal extends Modal {
  constructor(
    app: App,
    private submit: (oldPassphrase: string) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl("h2", { text: "Re-encrypt vault" });
    contentEl.createEl("p", {
      text: "Enter the OLD passphrase — the one used to encrypt the notes currently in the database. The NEW passphrase is the one stored in the keychain (settings).",
    });
    const input = new TextComponent(contentEl);
    input.inputEl.type = "password";
    input.setPlaceholder("old passphrase");
    new ButtonComponent(contentEl)
      .setButtonText("Re-encrypt")
      .setCta()
      .onClick(() => {
        const value = input.getValue();
        this.close();
        if (value) this.submit(value);
      });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class PostgrestSyncSettingTab extends PluginSettingTab {
  plugin: PostgrestSyncPlugin;

  constructor(app: App, plugin: PostgrestSyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.plugin.settings;
    const save = () => this.plugin.saveSettings();

    // No tab heading here: the settings tab is already titled "PostgREST Sync"
    // (and headings must not repeat the plugin name).
    containerEl.createEl("p", {
      text: "🔐 Secrets (passphrase, JWT secret, custom headers) are stored in Obsidian's keychain (Settings → Keychain), encrypted at rest. They never appear in data.json.",
    });

    new Setting(containerEl)
      .setName("PostgREST base URL")
      .setDesc("e.g. https://db.example.com")
      .addText((t) =>
        t
          .setPlaceholder("https://db.example.com")
          .setValue(s.baseUrl)
          .onChange((v) => {
            s.baseUrl = v.trim().replace(/\/+$/, "");
            void save();
          }),
      );

    new Setting(containerEl)
      .setName("Schema")
      .setDesc("Postgres schema exposing the notes table (e.g. myschema). Leave empty for the default schema.")
      .addText((t) =>
        t
          .setPlaceholder("public (default)")
          .setValue(s.schema)
          .onChange((v) => {
            s.schema = v.trim();
            void save();
          }),
      );

    new Setting(containerEl)
      .setName("Setup SQL")
      .setDesc("Generate the CREATE TABLE / grants SQL for your schema (run it once as a database admin — PostgREST cannot execute DDL through the API).")
      .addButton((b) =>
        b.setButtonText("Copy setup SQL").onClick(() => {
          new SetupSqlModal(this.app, buildSetupSql(s.schema, s.jwtRole)).open();
        }),
      );

    new Setting(containerEl)
      .setName("Test connection")
      .setDesc("Checks that the API is reachable and the JWT is accepted.")
      .addButton((b) =>
        b.setButtonText("Test").onClick(async () => {
          if (!s.baseUrl || !this.plugin.getJwtSecret() || !s.jwtRole) {
            new Notice("Fill in base URL, JWT secret and role first.");
            return;
          }
          const result = await this.plugin.buildClient().testConnection();
          if (result.ok) {
            new Notice("✅ Connection OK");
          } else {
            console.error("PostgREST Sync connection test failed:", result.detail);
            new Notice(`❌ Connection failed: ${result.detail ?? "unknown error"} (details in console)`);
          }
        }),
      );

    // JWT secret — SecretComponent is a secret SELECTOR: settings store the
    // secret's NAME; the value itself lives in the keychain.
    new Setting(containerEl)
      .setName("JWT secret")
      .setDesc("Select an existing keychain secret, or create one whose VALUE is your PostgREST jwt-secret. The plugin signs HS256 tokens from it and the role below.")
      .addComponent((el) =>
        new SecretComponent(this.app, el)
          .setValue(s.jwtSecretName)
          .onChange((value) => {
            s.jwtSecretName = value?.trim() || SECRET_IDS.jwtSecret;
            void save();
          }),
      )
      .addButton((b) =>
        b.setButtonText("Clear").onClick(() => {
          this.plugin.setSecret(s.jwtSecretName, "");
          new Notice("JWT secret value cleared (secret entry kept).");
          this.display();
        }),
      );

    new Setting(containerEl)
      .setName("JWT secret fingerprint")
      .setDesc("Compare with your server: `printf '%s' \"$JWT_SECRET\" | shasum -a 256 | cut -c1-16` (and length via `printf '%s' \"$JWT_SECRET\" | wc -c`). If they differ, the stored secret is wrong.")
      .addButton((b) =>
        b.setButtonText("Show").onClick(async () => {
          const secret = this.plugin.getJwtSecret();
          if (!secret) {
            new Notice("No JWT secret stored.");
            return;
          }
          const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
          const hex = Array.from(new Uint8Array(digest)).map((x) => x.toString(16).padStart(2, "0")).join("");
          new Notice(`Stored secret: length ${secret.length}, sha256 ${hex.slice(0, 16)}…`);
        }),
      );

    new Setting(containerEl)
      .setName("JWT role")
      .setDesc('Database role for the generated token ("role" claim). Must exist and be granted to the authenticator role.')
      .addText((t) =>
        t
          .setPlaceholder("sync_user")
          .setValue(s.jwtRole)
          .onChange((v) => {
            s.jwtRole = v.trim();
            void save();
          }),
      );

    // Custom HTTP headers: key/value rows, values kept in the keychain.
    new Setting(containerEl)
      .setName("Custom HTTP headers")
      .setDesc("Sent with every request. Values are stored in the keychain.")
      .addButton((b) =>
        b.setButtonText("+ Add header").onClick(() => {
          headerList.push({ k: "", v: "" });
          renderHeaders();
        }),
      );
    const headerRowsEl = containerEl.createDiv();
    let headerList: Array<{ k: string; v: string }> = Object.entries(
      this.plugin.getCustomHeaders(),
    ).map(([k, v]) => ({ k, v }));
    const syncHeaders = (): void => {
      const record = Object.fromEntries(
        headerList.filter((h) => h.k.trim()).map((h) => [h.k.trim(), h.v]),
      );
      this.plugin.setSecret(s.headersSecretName, JSON.stringify(record));
    };
    const renderHeaders = (): void => {
      headerRowsEl.empty();
      headerList.forEach((h, i) => {
        new Setting(headerRowsEl.createDiv())
          .addText((t) =>
            t
              .setPlaceholder("Header name")
              .setValue(h.k)
              .onChange((v) => {
                h.k = v;
                syncHeaders();
              }),
          )
          .addText((t) =>
            t
              .setPlaceholder("Value")
              .setValue(h.v)
              .onChange((v) => {
                h.v = v;
                syncHeaders();
              }),
          )
          .addButton((b) =>
            b
              .setButtonText("✕")
              // setWarning, not setDestructive: the latter requires Obsidian 1.13+;
              // minAppVersion is 1.11.5. (The deprecation warning is accepted.)
              .setWarning()
              .onClick(() => {
                headerList.splice(i, 1);
                syncHeaders();
                renderHeaders();
              }),
          );
      });
    };
    renderHeaders();

    new Setting(containerEl)
      .setName("Live sync")
      .setDesc(
        "Event-driven and periodic sync. Turn off to sync only manually " +
          "(useful for testing or controlled restores).",
      )
      .addToggle((t) =>
        t.setValue(s.liveSync).onChange((v) => {
          s.liveSync = v;
          void save();
          this.plugin.resetReconcileTimer();
        }),
      );

    new Setting(containerEl)
      .setName("Reconciliation interval (minutes)")
      .setDesc("How often to reconcile with the server (event-driven sync runs separately).")
      .addText((t) =>
        t
          .setValue(String(s.syncIntervalMinutes))
          .onChange((v) => {
            const n = parseInt(v, 10);
            if (!Number.isNaN(n) && n >= 1) {
              s.syncIntervalMinutes = n;
              void save();
              this.plugin.resetReconcileTimer();
            }
          }),
      );

    new Setting(containerEl)
      .setName("Excluded paths")
      .setDesc("Vault-relative prefixes, one per line.")
      .addTextArea((t) =>
        t
          .setValue(s.excludeGlobs.join("\n"))
          .onChange((v) => {
            s.excludeGlobs = v
              .split("\n")
              .map((l) => l.trim())
              .filter(Boolean);
            void save();
          }),
      );

    new Setting(containerEl).setName("Encryption").setHeading();

    // Passphrase — SecretComponent is a secret SELECTOR (settings store the NAME).
    new Setting(containerEl)
      .setName("Passphrase")
      .setDesc("Select an existing keychain secret, or create one whose VALUE is your encryption passphrase. After changing it, run “Re-encrypt all notes” to re-key existing database rows.")
      .addComponent((el) => {
        const comp = new SecretComponent(this.app, el)
          .setValue(s.passphraseSecretName)
          .onChange((value) => {
            s.passphraseSecretName = value?.trim() || SECRET_IDS.passphrase;
            void save();
            // Refresh salt + verifier after the selection settles (debounced).
            window.clearTimeout(passTimer);
            passTimer = window.setTimeout(() => void this.refreshVerifier(), 800);
          });
        return comp;
      })
      .addButton((b) =>
        b.setButtonText("Clear").onClick(() => {
          this.plugin.setSecret(s.passphraseSecretName, "");
          const st = this.plugin.settings;
          // The KDF salt is shared across devices via sync_meta and every
          // ciphertext depends on it — NEVER wipe it here. Only the verifier
          // (derived from the passphrase) is invalidated; a missing salt is
          // re-adopted from the server on the next sync.
          st.kdfVerifier = "";
          void this.plugin.saveSettings();
          this.display();
        }),
      );
    let passTimer: number | undefined;

    new Setting(containerEl)
      .setName("Passphrase status")
      .setDesc("Validates the stored passphrase against the encrypted verifier.")
      .addButton((b) =>
        b.setButtonText("Check").onClick(async () => {
          const status = await this.checkPassphrase();
          new Notice(status);
        }),
      );

    new Setting(containerEl)
      .setName("Reset encryption salt")
      .setDesc(
        "Repair action: clears the local KDF salt so the next sync adopts the server's salt from sync_meta. Use only when a salt mismatch was reported but this device's notes came from the server. Note IDs and sync state are kept — nothing is deleted.",
      )
      .addButton((b) =>
        b.setButtonText("Reset salt")
          // setWarning, not setDestructive: the latter requires Obsidian 1.13+;
          // minAppVersion is 1.11.5. (The deprecation warning is accepted.)
          .setWarning()
          .onClick(() => {
            new ResetSaltModal(this.app, () => {
              this.plugin.resetEncryptionState();
              this.display();
              new Notice("PostgREST Sync: salt reset — syncing to adopt the server salt…");
              this.plugin.syncNow();
            }).open();
          }),
      );
  }

  /**
   * Regenerate the passphrase verifier after a passphrase change.
   *
   * Never generates or modifies the KDF salt: it is shared across devices
   * via sync_meta and every existing ciphertext depends on it. When the salt
   * is missing (fresh device / after a reset) the verifier is simply left
   * empty — runSync adopts the server salt and rebuilds the verifier.
   */
  private async refreshVerifier(): Promise<void> {
    const s = this.plugin.settings;
    const passphrase = this.plugin.getPassphrase();
    if (!passphrase || !s.kdfSalt) {
      s.kdfVerifier = "";
      await this.plugin.saveSettings();
      return;
    }
    const key = await deriveKey(passphrase, s.kdfSalt);
    s.kdfVerifier = await makeVerifier(key);
    await this.plugin.saveSettings();
  }

  private async checkPassphrase(): Promise<string> {
    const s = this.plugin.settings;
    const passphrase = this.plugin.getPassphrase();
    if (!passphrase) return "No passphrase set.";
    if (!s.kdfSalt) {
      return "No encryption salt yet — run a sync first (a fresh device adopts the server salt).";
    }
    if (!s.kdfVerifier) {
      await this.refreshVerifier();
    }
    const ok = await verifyPassphrase(passphrase, s.kdfSalt, s.kdfVerifier);
    return ok ? "✅ Passphrase OK" : "❌ Passphrase does not match verifier";
  }
}