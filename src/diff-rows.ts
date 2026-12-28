// Line-diff alignment for the merge-resolution diff view (Phase 8.5).
//
// Builds paired rows (left cell / right cell) from an LCS alignment:
// unchanged lines share a row; changed runs are paired line-by-line
// (a missing side is null). Pure functions, unit-tested — the Modal in
// merge-modal.ts is only presentation.

import { LCS, type ILCSResult } from "node-diff3";

export interface DiffRow {
  left: string | null;
  right: string | null;
  changed: boolean;
}

/**
 * Align two line arrays into paired diff rows via their LCS. Rows are in
 * document order; `changed: true` marks a paired change (either side may be
 * null when the run lengths differ). Concatenating the non-null `left`
 * values in order reproduces `left` exactly (same for `right`).
 */
export function buildDiffRows(left: string[], right: string[]): DiffRow[] {
  const matches: Array<[number, number]> = [];
  let node: ILCSResult | null = LCS(left, right);
  while (node) {
    if (node.buffer1index >= 0 && node.buffer2index >= 0) {
      matches.push([node.buffer1index, node.buffer2index]);
    }
    node = node.chain;
  }
  matches.reverse(); // the chain yields last match first

  const rows: DiffRow[] = [];
  let li = 0;
  let ri = 0;
  for (const [mi, mj] of matches) {
    // Gap runs between matches: left[li..mi-1] vs right[ri..mj-1], paired.
    const gap = Math.max(mi - li, mj - ri);
    for (let k = 0; k < gap; k++) {
      rows.push({
        left: li + k < mi ? left[li + k] : null,
        right: ri + k < mj ? right[ri + k] : null,
        changed: true,
      });
    }
    rows.push({ left: left[mi], right: right[mj], changed: false });
    li = mi + 1;
    ri = mj + 1;
  }
  // Trailing gap after the last match.
  const gap = Math.max(left.length - li, right.length - ri);
  for (let k = 0; k < gap; k++) {
    rows.push({
      left: li + k < left.length ? left[li + k] : null,
      right: ri + k < right.length ? right[ri + k] : null,
      changed: true,
    });
  }
  return rows;
}

/** Convenience: diff two texts (line-split on "\n"). */
export function diffText(left: string, right: string): DiffRow[] {
  return buildDiffRows(left.split("\n"), right.split("\n"));
}