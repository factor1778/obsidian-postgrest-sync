// "Merge conflicts" resolution Modal (Phase 8.5).
//
// Shown only for conflicts that could NOT be auto-merged (no verifiable base
// or overlapping hunks). Each conflict lists both sides with origin +
// timestamp so the keep-left/keep-right choice is informed. Mobile-friendly:
// plain stacked rows + buttons, no custom CSS (keeps the release asset list
// unchanged — no styles.css needed).

import { Modal, Notice, moment, type App } from "obsidian";
import {
  resolveConflict,
  type ConflictScan,
  type MergeDeps,
  type Resolution,
} from "./merge-conflicts";

function fmtTs(iso: string | null | undefined): string {
  return iso ? moment(iso).format("YYYY-MM-DD HH:mm") : "unknown time";
}

function sideLabel(side: { origin: "local" | "remote"; device?: string } | null, fallback: string): string {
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
    contentEl.createEl("p", {
      text: "These conflicts could not be merged automatically. Choose which side to keep — or skip and resolve later (the copies stay in your vault).",
    });
    for (const scan of this.scans) this.renderBlock(scan);
  }

  private renderBlock(scan: ConflictScan): void {
    const block = this.contentEl.createDiv({
      attr: {
        style:
          "margin-bottom:1.25em; padding-bottom:1em; border-bottom:1px solid var(--background-modifier-border);",
      },
    });
    block.createEl("strong", { text: scan.basePath });
    block.createEl("br");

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

    const entry = scan.entry;
    const leftLabel = entry ? sideLabel(entry.left, "vault version") : "vault version";
    const rightLabel = entry ? sideLabel(entry.right, "conflict copy") : "conflict copy";
    const leftTs = entry ? fmtTs(entry.left.updated_at) : "unknown time";
    const rightTs = entry ? fmtTs(entry.right.updated_at) : "unknown time";

    const row = (text: string) =>
      block.createEl("div", { text, attr: { style: "margin:0.2em 0;" } });
    row(`Left  — ${leftLabel} · ${leftTs}`);
    row(`Right — ${rightLabel} · ${rightTs}`);

    const btns = block.createDiv({ attr: { style: "margin-top:0.5em;" } });
    const left = btns.createEl("button", { text: "Keep left" });
    const right = btns.createEl("button", { text: "Keep right" });
    const skip = btns.createEl("button", { text: "Skip" });
    left.onclick = () => void this.apply(scan, "keep-left", block);
    right.onclick = () => void this.apply(scan, "keep-right", block);
    skip.onclick = () => void this.apply(scan, "skip", block);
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