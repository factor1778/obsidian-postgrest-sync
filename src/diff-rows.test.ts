import { describe, it, expect } from "vitest";
import { buildDiffRows, diffText } from "./diff-rows";

describe("buildDiffRows", () => {
  it("identical inputs -> all rows unchanged, both sides equal", () => {
    const lines = ["a", "b", "c"];
    const rows = buildDiffRows(lines, lines);
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => !r.changed && r.left === r.right)).toBe(true);
  });

  it("changed middle line pairs left/right on one row", () => {
    const rows = buildDiffRows(["a", "b", "c"], ["a", "x", "c"]);
    expect(rows).toEqual([
      { left: "a", right: "a", changed: false },
      { left: "b", right: "x", changed: true },
      { left: "c", right: "c", changed: false },
    ]);
  });

  it("right-only insertion -> null left cell", () => {
    const rows = buildDiffRows(["a", "c"], ["a", "b", "c"]);
    expect(rows).toEqual([
      { left: "a", right: "a", changed: false },
      { left: null, right: "b", changed: true },
      { left: "c", right: "c", changed: false },
    ]);
  });

  it("left-only deletion -> null right cell", () => {
    const rows = buildDiffRows(["a", "b", "c"], ["a", "c"]);
    expect(rows).toEqual([
      { left: "a", right: "a", changed: false },
      { left: "b", right: null, changed: true },
      { left: "c", right: "c", changed: false },
    ]);
  });

  it("unequal changed runs pair what they can", () => {
    // left replaces 1 line with 2; right replaces the same line with 1
    const rows = buildDiffRows(["a", "x1", "x2", "c"], ["a", "y", "c"]);
    const changed = rows.filter((r) => r.changed);
    expect(changed).toEqual([
      { left: "x1", right: "y", changed: true },
      { left: "x2", right: null, changed: true },
    ]);
    expect(rows.filter((r) => !r.changed).map((r) => r.left)).toEqual(["a", "c"]);
  });

  it("completely different -> all changed", () => {
    const rows = buildDiffRows(["a", "b"], ["x", "y"]);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.changed)).toBe(true);
  });

  it("empty vs non-empty", () => {
    expect(buildDiffRows([], [])).toEqual([]);
    expect(buildDiffRows([], ["a"])).toEqual([{ left: null, right: "a", changed: true }]);
    expect(buildDiffRows(["a"], [])).toEqual([{ left: "a", right: null, changed: true }]);
  });

  it("trailing and leading additions", () => {
    const rows = buildDiffRows(["b"], ["a", "b", "c"]);
    expect(rows).toEqual([
      { left: null, right: "a", changed: true },
      { left: "b", right: "b", changed: false },
      { left: null, right: "c", changed: true },
    ]);
  });

  it("preserves order and content on both sides", () => {
    const left = ["a", "b", "c", "d", "e"];
    const right = ["a", "x", "c", "d", "y", "z"];
    const rows = buildDiffRows(left, right);
    expect(rows.map((r) => r.left).filter((v): v is string => v !== null)).toEqual(left);
    expect(rows.map((r) => r.right).filter((v): v is string => v !== null)).toEqual(right);
  });

  it("diffText splits on newlines", () => {
    expect(diffText("a\nb", "a\nc")).toEqual([
      { left: "a", right: "a", changed: false },
      { left: "b", right: "c", changed: true },
    ]);
  });
});