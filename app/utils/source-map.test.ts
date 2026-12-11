import { describe, expect, it } from "vitest";

import { originalPositionFor, type SourceMap } from "./source-map";

// A hand-built map: one generated line with two segments. Both point into the
// same original file, at positions chosen so the VLQ offsets are easy to
// reason about. The first segment sits at generated column 4, the second at
// column 8 (a relative offset of 4).
const map: SourceMap = {
  names: ["firstName"],
  sources: ["app/example.ts"],
  // Segments:
  //   IAAG   -> gen col 4, source 0, original line 0, original col 3
  //   IAAEA  -> gen col 8 (+4), same source, same line, original col 5
  //            (+2), name index 0
  mappings: "IAAG,IAAEA",
};

describe("originalPositionFor", () => {
  it("resolves a generated column to its original position", () => {
    expect(originalPositionFor(map, 0, 4)).toEqual({
      source: "app/example.ts",
      line: 0,
      column: 3,
      name: null,
    });
  });

  it("returns the segment's name when the mapping names one", () => {
    expect(originalPositionFor(map, 0, 8)).toEqual({
      source: "app/example.ts",
      line: 0,
      column: 5,
      name: "firstName",
    });
  });

  it("keeps the previous segment for a column before the next one", () => {
    expect(originalPositionFor(map, 0, 7)?.column).toBe(3);
  });

  it("returns null before the first mapping on the line", () => {
    expect(originalPositionFor(map, 0, 0)).toBeNull();
    expect(originalPositionFor(map, 0, 3)).toBeNull();
  });

  it("returns null on an empty generated line", () => {
    // Line 0 mapped, line 1 empty, line 2 mapped again. The new segment's
    // original position is relative to the previous segment's, so it lands
    // at original line 0, column 8 rather than resetting to column 3.
    const emptyLine: SourceMap = { ...map, mappings: `${map.mappings};;IAAG` };
    expect(originalPositionFor(emptyLine, 1, 0)).toBeNull();
    expect(originalPositionFor(emptyLine, 2, 4)).toEqual({
      source: "app/example.ts",
      line: 0,
      column: 8,
      name: null,
    });
  });

  it("accumulates VLQ offsets across generated lines", () => {
    // Line 1 starts with a segment whose source offsets continue from line 0.
    const acrossLines: SourceMap = {
      names: [],
      sources: ["app/example.ts"],
      // Line 0: gen col 4 -> source line 0 col 3. Line 1: gen col 0 ->
      // source line 2 (+2), col 4 (+1).
      mappings: "IAAG;AAEC",
    };
    expect(originalPositionFor(acrossLines, 1, 0)).toEqual({
      source: "app/example.ts",
      line: 2,
      column: 4,
      name: null,
    });
  });
});
