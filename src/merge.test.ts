import { describe, it, expect } from "vitest";
import { tryLineMerge } from "./merge";

describe("tryLineMerge", () => {
  it("merges non-overlapping edits from both sides", () => {
    const base = "l1\nl2\nl3";
    const ours = "A1\nl2\nl3";
    const theirs = "l1\nl2\nB3";
    expect(tryLineMerge(base, ours, theirs)).toEqual({
      status: "merged",
      content: "A1\nl2\nB3",
    });
  });

  it("treats identical edits on both sides as merged (no false conflict)", () => {
    const base = "l1\nl2";
    const both = "l1\nSAME";
    expect(tryLineMerge(base, both, both)).toEqual({
      status: "merged",
      content: "l1\nSAME",
    });
  });

  it("reports conflict when both sides change the same line differently", () => {
    expect(
      tryLineMerge("l1\nl2\nl3", "l1\nA2\nl3", "l1\nB2\nl3"),
    ).toEqual({ status: "conflict" });
  });

  it("applies a deletion on one side when the other side didn't touch it", () => {
    const base = "l1\nl2\nl3";
    const ours = "l1\nl3"; // deleted l2
    const theirs = "l1\nl2\nl3\nl4"; // appended
    expect(tryLineMerge(base, ours, theirs)).toEqual({
      status: "merged",
      content: "l1\nl3\nl4",
    });
  });

  it("conflicts when one side deletes and the other edits the same line", () => {
    const base = "l1\nl2";
    const ours = "l1"; // deleted l2
    const theirs = "l1\nl2-changed";
    expect(tryLineMerge(base, ours, theirs)).toEqual({ status: "conflict" });
  });

  it("identical files merge to themselves", () => {
    const c = "# Title\n\nbody\n";
    expect(tryLineMerge(c, c, c)).toEqual({ status: "merged", content: c });
  });

  it("empty base with identical additions merges", () => {
    expect(tryLineMerge("", "new\ncontent", "new\ncontent")).toEqual({
      status: "merged",
      content: "new\ncontent",
    });
  });

  it("empty base with different additions conflicts", () => {
    expect(tryLineMerge("", "ours", "theirs")).toEqual({ status: "conflict" });
  });

  it("one side deleted with the other unchanged results in the deletion", () => {
    const base = "keep\nme";
    expect(tryLineMerge(base, "", base)).toEqual({ status: "merged", content: "" });
    expect(tryLineMerge(base, base, "")).toEqual({ status: "merged", content: "" });
  });

  it("merges multi-line hunks at different places", () => {
    const base = "a\nb\nc\nd\ne\nf";
    const ours = "A\nb\nc\nd\ne\nf"; // changed a
    const theirs = "a\nb\nc\nd\ne\nF\nextra"; // changed f + appended
    expect(tryLineMerge(base, ours, theirs)).toEqual({
      status: "merged",
      content: "A\nb\nc\nd\ne\nF\nextra",
    });
  });

  it("handles unicode and emoji", () => {
    const base = "héllo 🌍\nmid\nline3";
    const ours = "héllo 🌍🎉\nmid\nline3";
    const theirs = "héllo 🌍\nmid\nline3 ✨";
    expect(tryLineMerge(base, ours, theirs)).toEqual({
      status: "merged",
      content: "héllo 🌍🎉\nmid\nline3 ✨",
    });
  });

  it("conflicts on adjacent-line edits (conservative: never guesses independence)", () => {
    // No unchanged line between the two edits → one region → pick-a-side.
    expect(tryLineMerge("a\nb", "A\nb", "a\nB")).toEqual({ status: "conflict" });
    // With an unchanged separator line the edits merge independently.
    expect(tryLineMerge("a\nmid\nb", "A\nmid\nb", "a\nmid\nB")).toEqual({
      status: "merged",
      content: "A\nmid\nB",
    });
  });

  it("preserves trailing newlines", () => {
    const base = "a\nb\n";
    const ours = "a\nb\nc\n";
    const theirs = "a\nb\n";
    expect(tryLineMerge(base, ours, theirs)).toEqual({
      status: "merged",
      content: "a\nb\nc\n",
    });
  });

  it("merges a typical note with frontmatter edits on one side, body on the other", () => {
    const base = "---\ntitle: Note\ntags: [a]\n---\n\nBody text here.";
    const ours = "---\ntitle: Note\ntags: [a, b]\n---\n\nBody text here.";
    const theirs = "---\ntitle: Note\ntags: [a]\n---\n\nBody text changed.";
    expect(tryLineMerge(base, ours, theirs)).toEqual({
      status: "merged",
      content: "---\ntitle: Note\ntags: [a, b]\n---\n\nBody text changed.",
    });
  });

  it("conflicts when both sides edit the same frontmatter key differently", () => {
    const base = "---\ntitle: Note\n---\nbody";
    const ours = "---\ntitle: Mine\n---\nbody";
    const theirs = "---\ntitle: Theirs\n---\nbody";
    expect(tryLineMerge(base, ours, theirs)).toEqual({ status: "conflict" });
  });
});