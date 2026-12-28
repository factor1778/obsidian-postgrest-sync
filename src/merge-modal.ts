// "Merge conflicts" resolution Modal (Phase 8.5).
//
// Shown for conflicts that could NOT be auto-merged (no verifiable base or
// overlapping/adjacent hunks). Each conflict renders a TWO-PANE DIFF (left =
// the vault note, right = the conflict copy) with changed lines highlighted,
// plus per-side origin + timestamp, and Keep left / Keep right / Skip.
//
// Mobile-friendly: panes stack under 600px. Styling is injected as a scoped
// <style> in the modal content (no styles.css — keeps the release asset list
// unchanged).

import { Modal, Notice, moment, type App } from "obsidian";
import {
  resolveConflict,
  type ConflictScan,
  type MergeDeps,
  type Resolution,
} from "./merge-conflicts";
import { buildDiffRows, type DiffRow } from "./diff-rows";

const DIFF_STYLE = `
.pgs-merge-diff { margin: 8px 0; border: 1px solid var(--background-modifier-border); border-radius: 8px; overflow: hidden; }
.pgs-merge-diff-heads { display: flex; gap: 1px; background: var(--background-secondary); }
.pgs-merge-pane { margin: 8px 0; border: 1px solid var(--background-modifier-border); border-radius: 8px; overflow: hidden; }
.pgs-merge-pane-head { padding: 4px 8px; font-size: 0.8em; font-weight: 600; background: var(--background-secondary); }
.pgs-merge-diff-heads .pgs-merge-pane-head { flex: 1 1 0; min-width: 0; }
.pgs-merge-diff-body { max-height: 40vh; overflow-y: auto; }
.pgs-merge-diff-line { display: flex; gap: 1px; }
.pgs-merge-cell { flex: 1 1 0; min-width: 0; padding: 1px 8px; font-family: var(--font-monospace); font-size: 0.8em; white-space: pre-wrap; word-break: break-word; min-height: 1.4em; }
.pgs-merge-changed-left { background: rgba(255, 80, 80, 0.16); }
.pgs-merge-changed-right { background: rgba(80, 200, 120, 0.15); }
.pgs-merge-elided { padding: 2px 8px; font-size: 0.75em; color: var(--text-muted); text-align: center; background: var(--background-secondary); }
.pgs-merge-meta { margin: 0.2em 0; font-size: 0.85em; color: var(--text-muted); }
`;

/** Below this viewport width the two panes stack (full left pane, then full
 * right pane) instead of side-by-side paired rows — per-row pairing is
 * unreadable on a phone. Decided in JS (window.innerWidth), not a media
 * query: iOS WebView media-query application proved unreliable. */
const STACK_WIDTH = 700;

/** Per-side line-count cap beyond which we skip the inline diff. */
const MAX_DIFF_LINES = 1200;
/** Unchanged runs longer than this are collapsed (keep ELIDE_KEEP each end). */
const ELIDE_AFTER = 8;
const ELIDE_KEEP = 2;

function fmtTs(iso: string | null | undefined): string {
  return iso ? moment(iso).format("YYYY-MM-DD HH:mm") : "unknown time";
}

function sideLabel(
  side: { origin: "local" | "remote"; device?: string } | null,
  fallback: string,
): string {
  if (!side) return fallback;
  if (side.origin === "local") return "this device";
  return side.device ? `device ${side.device.slice(0, 8)}` : "other device";
}

export class MergeConflictsModal extends Modal {
  private remaining: number;
  private changed = 0;
  private doneCalled = false;

  constructor(
    app: App,
    private scans: ConflictScan[],
    private deps: MergeDeps,
    /** Called when the modal closes; `changed` = any resolution was applied. */
    private onDone: (changed: boolean) => void,
  ) {
    super(app);
    this.remaining = scans.length;
  }

  onOpen(): void {
    const { contentEl, titleEl } = this;
    titleEl.setText("Merge conflicts");
    const style = contentEl.createEl("style");
    style.textContent = DIFF_STYLE;
    contentEl.createEl("p", {
      text: "These conflicts could not be merged automatically. The diff shows both versions — changed lines are highlighted. Choose which side to keep, or skip and resolve later (the copies stay in your vault).",
    });
    for (const scan of this.scans) void this.renderBlock(scan);
  }

  private async renderBlock(scan: ConflictScan): Promise<void> {
    const block = this.contentEl.createDiv({
      attr: {
        style:
          "margin-bottom:1.25em; padding-bottom:1em; border-bottom:1px solid var(--background-modifier-border);",
      },
    });
    block.createEl("strong", { text: scan.basePath });
    block.createEl("br");

    const entry = scan.entry;
    const leftLabel = entry ? sideLabel(entry.left, "vault version") : "vault version";
    const rightLabel = entry ? sideLabel(entry.right, "conflict copy") : "conflict copy";
    const leftTs = entry ? fmtTs(entry.left.updated_at) : "unknown time";
    const rightTs = entry ? fmtTs(entry.right.updated_at) : "unknown time";
    block.createEl("div", { cls: "pgs-merge-meta", text: `Left — ${leftLabel} · ${leftTs}` });
    block.createEl("div", { cls: "pgs-merge-meta", text: `Right — ${rightLabel} · ${rightTs}` });

    if (!scan.baseExists) {
      block.createEl("p", {
        text: "Base note is missing — the conflict copy is all that remains.",
      });
      const btns = block.createDiv();
      const del = btns.createEl("button", { text: "Delete copy" });
      const keep = btns.createEl("button", { text: "Keep copy" });
      del.onclick = () => void this.apply(scan, "delete-copy", block);
      keep.onclick = () => void this.apply(scan, "keep-copy", block);
      return;
    }

    // Two-pane diff (left = vault note, right = conflict copy).
    try {
      const [leftText, rightText] = await Promise.all([
        this.deps.vault.read(scan.basePath),
        this.deps.vault.read(scan.copyPath),
      ]);
      this.renderDiff(block, leftText, rightText);
    } catch {
      block.createEl("p", { text: "(could not read the files for the diff)" });
    }

    const btns = block.createDiv({ attr: { style: "margin-top:0.5em;" } });
    const left = btns.createEl("button", { text: "Keep left" });
    const right = btns.createEl("button", { text: "Keep right" });
    const skip = btns.createEl("button", { text: "Skip" });
    left.onclick = () => void this.apply(scan, "keep-left", block);
    right.onclick = () => void this.apply(scan, "keep-right", block);
    skip.onclick = () => void this.apply(scan, "skip", block);
  }

  private renderDiff(block: HTMLElement, leftText: string, rightText: string): void {
    const leftLines = leftText.split("\n");
    const rightLines = rightText.split("\n");
    if (leftLines.length > MAX_DIFF_LINES || rightLines.length > MAX_DIFF_LINES) {
      block.createEl("p", {
        text: "Note too large for an inline diff — choose a side below.",
      });
      return;
    }
    const rows = buildDiffRows(leftLines, rightLines);
    if (window.innerWidth < STACK_WIDTH) {
      this.renderStackedPanes(block, rows);
    } else {
      this.renderSideBySide(block, rows);
    }
  }

  /** Narrow screens: two independent full panes (left, then right) — each
   * side's complete version with its own highlights. Per-row pairing is
   * unreadable when the panes are this narrow. */
  private renderStackedPanes(block: HTMLElement, rows: DiffRow[]): void {
    const sides: Array<{ side: "left" | "right"; title: string }> = [
      { side: "left", title: "Left (vault)" },
      { side: "right", title: "Right (conflict copy)" },
    ];
    for (const { side, title } of sides) {
      const pane = block.createDiv({ cls: "pgs-merge-pane" });
      pane.createDiv({ cls: "pgs-merge-pane-head", text: title });
      const body = pane.createDiv({ cls: "pgs-merge-diff-body" });
      this.renderSideLines(body, rows, side);
    }
  }

  /** Render one side's lines (with that side's change highlights), collapsing
   * long unchanged runs. */
  private renderSideLines(body: HTMLElement, rows: DiffRow[], side: "left" | "right"): void {
    const changedCls =
      side === "left" ? " pgs-merge-changed-left" : " pgs-merge-changed-right";
    let i = 0;
    while (i < rows.length) {
      if (rows[i].changed) {
        this.renderSideLine(body, rows[i], side, changedCls);
        i++;
        continue;
      }
      let j = i;
      while (j < rows.length && !rows[j].changed) j++;
      const run = rows.slice(i, j);
      if (run.length > ELIDE_AFTER) {
        for (const r of run.slice(0, ELIDE_KEEP)) this.renderSideLine(body, r, side, changedCls);
        this.renderElided(body, run.length - ELIDE_KEEP * 2);
        for (const r of run.slice(run.length - ELIDE_KEEP)) this.renderSideLine(body, r, side, changedCls);
      } else {
        for (const r of run) this.renderSideLine(body, r, side, changedCls);
      }
      i = j;
    }
  }

  private renderSideLine(
    body: HTMLElement,
    row: DiffRow,
    side: "left" | "right",
    changedCls: string,
  ): void {
    const line = body.createDiv({ cls: "pgs-merge-diff-line" });
    line
      .createDiv({ cls: "pgs-merge-cell" + (row.changed ? changedCls : "") })
      .setText(row[side] ?? "");
  }

  /** Wide screens: paired rows, left and right cells side by side. */
  private renderSideBySide(block: HTMLElement, rows: DiffRow[]): void {
    const diff = block.createDiv({ cls: "pgs-merge-diff" });
    const heads = diff.createDiv({ cls: "pgs-merge-diff-heads" });
    heads.createDiv({ cls: "pgs-merge-pane-head", text: "Left (vault)" });
    heads.createDiv({ cls: "pgs-merge-pane-head", text: "Right (conflict copy)" });
    const body = diff.createDiv({ cls: "pgs-merge-diff-body" });

    let i = 0;
    while (i < rows.length) {
      if (rows[i].changed) {
        this.renderLine(body, rows[i]);
        i++;
        continue;
      }
      // Measure the unchanged run and collapse long ones.
      let j = i;
      while (j < rows.length && !rows[j].changed) j++;
      const run = rows.slice(i, j);
      if (run.length > ELIDE_AFTER) {
        for (const r of run.slice(0, ELIDE_KEEP)) this.renderLine(body, r);
        this.renderElided(body, run.length - ELIDE_KEEP * 2);
        for (const r of run.slice(run.length - ELIDE_KEEP)) this.renderLine(body, r);
      } else {
        for (const r of run) this.renderLine(body, r);
      }
      i = j;
    }
  }

  private renderLine(body: HTMLElement, row: DiffRow): void {
    const line = body.createDiv({ cls: "pgs-merge-diff-line" });
    line
      .createDiv({
        cls: "pgs-merge-cell" + (row.changed ? " pgs-merge-changed-left" : ""),
      })
      .setText(row.left ?? "");
    line
      .createDiv({
        cls: "pgs-merge-cell" + (row.changed ? " pgs-merge-changed-right" : ""),
      })
      .setText(row.right ?? "");
  }

  private renderElided(body: HTMLElement, count: number): void {
    body.createDiv({
      cls: "pgs-merge-elided",
      text: `⋯ ${count} unchanged line${count === 1 ? "" : "s"} ⋯`,
    });
  }

  private async apply(
    scan: ConflictScan,
    choice: Resolution,
    block: HTMLElement,
  ): Promise<void> {
    try {
      await resolveConflict(this.deps, scan, choice);
      if (choice !== "skip") this.changed++;
      block.querySelectorAll("button").forEach((b) => (b.onclick = null));
      const label =
        choice === "skip"
          ? "skipped"
          : choice === "delete-copy"
            ? "copy deleted"
            : choice === "keep-copy"
              ? "copy kept"
              : choice === "keep-left"
                ? "kept left"
                : "kept right";
      block.createEl("em", { text: ` — ${label}` });
      this.remaining--;
      if (this.remaining <= 0) this.close();
    } catch (e) {
      new Notice(`PostgREST Sync: could not resolve conflict: ${String(e)}`);
    }
  }

  onClose(): void {
    if (this.doneCalled) return;
    this.doneCalled = true;
    this.onDone(this.changed > 0);
  }
}