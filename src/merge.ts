// Line-based 3-way merge (diff3) — the auto-merge engine for conflict
// resolution (Phase 8.5).
//
// Pure functions, no Obsidian dependencies, unit-tested. Design rule:
// NEVER GUESS — any overlapping hunk reports { status: "conflict" } and the
// caller falls back to pick-a-side; a merge is never partially applied.
//
// The common ancestor (base) must be supplied by the caller and must be
// verifiably exact (see merge-bases.ts + conflicts.ts): this module only
// does the merge math.

import { diff3Merge } from "node-diff3";

export type MergeOutcome =
  | { status: "merged"; content: string }
  | { status: "conflict" };

/**
 * 3-way merge of `ours` and `theirs` against `base`, line-based.
 *
 * Identical changes on both sides count as merged (diff3's
 * excludeFalseConflicts default), so the common case "both devices made the
 * same edit" resolves cleanly. If any hunk overlaps with a differing change,
 * the whole merge is reported as a conflict.
 *
 * Conservative by design: edits separated by at least one unchanged line
 * merge independently; ADJACENT edits (no unchanged line between them) form
 * one region and conflict when they differ — we never guess independence
 * (pick-a-side handles those; the deferred interactive UI is where they'd
 * improve).
 *
 * Line splitting is on "\n" and join restores it exactly, so trailing
 * newlines survive; CRLF files merge as lines that keep their "\r" (mixed
 * EOL styles between versions will surface as a conflict → pick-a-side,
 * which is the safe outcome).
 */
export function tryLineMerge(
  base: string,
  ours: string,
  theirs: string,
): MergeOutcome {
  const regions = diff3Merge(
    ours.split("\n"),
    base.split("\n"),
    theirs.split("\n"),
  );
  const out: string[] = [];
  for (const region of regions) {
    if (region.ok) {
      out.push(...region.ok);
    } else {
      return { status: "conflict" };
    }
  }
  return { status: "merged", content: out.join("\n") };
}