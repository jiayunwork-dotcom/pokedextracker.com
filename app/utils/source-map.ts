// Minimal source-map position lookup, just enough to verify that a map a
// build ships can resolve a generated position back to its source. Using a
// hand-rolled decoder keeps this test off a new dependency: pnpm's strict
// node_modules doesn't expose the transitive map libraries to the app. The
// behavior matches @jridgewell/trace-mapping for the positions these tests
// query, including null when a generated position has no mapping.

export interface OriginalPosition {
  source: string;
  line: number;
  column: number;
  name: string | null;
}

const vlqChars =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const vlqShift = 5;
const vlqMask = (1 << vlqShift) - 1;
const vlqContinuation = 1 << vlqShift;

function decodeVlqSegment(segment: string): number[] {
  const values: number[] = [];
  let value = 0;
  let shift = 0;
  for (const char of segment) {
    const digit = vlqChars.indexOf(char);
    if (digit < 0) {
      throw new Error(`bad VLQ character ${char} in ${segment}`);
    }
    value |= (digit & vlqMask) << shift;
    if ((digit & vlqContinuation) === 0) {
      const negative = (value & 1) === 1;
      value >>= 1;
      values.push(negative ? -value : value);
      value = 0;
      shift = 0;
    } else {
      shift += vlqShift;
    }
  }
  return values;
}

export interface SourceMap {
  sources: string[];
  names: string[];
  mappings: string;
}

// originalPositionFor maps a zero-based generated line and column to the
// original source. It walks the generated lines in order tracking the running
// segment offsets, the same way a browser resolves a stack frame. It returns
// null when nothing maps to the position, mirroring the source-map spec:
// VLQ offsets accumulate across lines, but only the target line's own
// segments can answer the query.
export function originalPositionFor(
  map: SourceMap,
  generatedLine: number,
  generatedColumn: number,
): OriginalPosition | null {
  const lines = map.mappings.split(";");
  let sourceIndex = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let nameIndex = 0;
  let match: OriginalPosition | null = null;

  for (let line = 0; line <= generatedLine && line < lines.length; line += 1) {
    let generatedColumnCursor = 0;
    for (const segment of lines[line].split(",")) {
      if (segment === "") {
        continue;
      }
      const fields = decodeVlqSegment(segment);
      generatedColumnCursor += fields[0];
      if (line === generatedLine && generatedColumnCursor > generatedColumn) {
        break;
      }
      if (fields.length >= 4) {
        sourceIndex += fields[1];
        originalLine += fields[2];
        originalColumn += fields[3];
        if (fields.length >= 5) {
          nameIndex += fields[4];
        }
        if (line === generatedLine) {
          match = {
            source: map.sources[sourceIndex],
            line: originalLine,
            column: originalColumn,
            name: fields.length >= 5 ? map.names[nameIndex] : null,
          };
        }
      }
    }
  }
  return match;
}
