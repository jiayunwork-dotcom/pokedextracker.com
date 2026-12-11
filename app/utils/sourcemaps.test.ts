import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sentryVitePlugin } from "@sentry/vite-plugin";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { debugIdFromScript, relocateSourceMaps } from "./relocate-source-maps";
import { originalPositionFor } from "./source-map";
import { sourcemapsDir } from "./sourcemaps-dir";

// These tests run the real production build to pin down how source maps are
// handled: the embedded site contains no maps and references none, while the
// maps staged for Sentry pair with the exact bytes that are served. The build
// writes into a throwaway directory so the checkout's embedded build is left
// alone.

interface BuildResult {
  root: string;
  dist: string;
  // Only the fields the assertions need; the build's own output types carry
  // rolldown-specific bookkeeping these tests don't care about.
  scripts: { fileName: string; code: string }[];
  maps: { fileName: string; source: string }[];
  css: { fileName: string; source: string }[];
}

const asText = (source: string | Uint8Array): string =>
  typeof source === "string" ? source : new TextDecoder().decode(source);

const hasOutputs = (
  result: unknown,
): result is {
  output: {
    type: string;
    fileName: string;
    code?: string;
    source?: string | Uint8Array;
  }[];
} =>
  typeof result === "object" &&
  result !== null &&
  Array.isArray((result as { output?: unknown }).output);

async function runBuild(
  label: string,
  options: { namespace?: string; root?: string } = {},
): Promise<BuildResult> {
  const root =
    options.root ?? (await mkdtemp(join(tmpdir(), `webapp-build-${label}-`)));
  const dist = join(root, "dist");
  const result = await build({
    configFile: false,
    // The same plugins and build settings as the production config in
    // vite.config.mts, only the output location changes.
    plugins: [
      react(),
      relocateSourceMaps(),
      sentryVitePlugin({
        release: { name: "", inject: false },
        sourcemaps: { disable: "disable-upload" },
        telemetry: false,
      }),
    ],
    // A changed define changes the bundled code, standing in for editing a
    // home page string before republishing.
    define: { __TOKEN_NAMESPACE__: JSON.stringify(options.namespace ?? "") },
    root: "app",
    publicDir: false,
    build: {
      outDir: dist,
      emptyOutDir: true,
      sourcemap: "hidden",
      chunkSizeWarningLimit: 1000,
      write: true,
    },
  });
  const entries = Array.isArray(result) ? result : [result];
  const outputs = entries.flatMap((entry) =>
    hasOutputs(entry) ? entry.output : [],
  );
  const scripts = outputs
    .filter(
      (output) => output.type === "chunk" && output.fileName.endsWith(".js"),
    )
    .map((output) => ({ fileName: output.fileName, code: output.code ?? "" }));
  const maps = outputs
    .filter(
      (output) =>
        output.type === "asset" && output.fileName.endsWith(".js.map"),
    )
    .map((output) => ({
      fileName: output.fileName,
      source: asText(output.source ?? ""),
    }));
  const css = outputs
    .filter(
      (output) => output.type === "asset" && output.fileName.endsWith(".css"),
    )
    .map((output) => ({
      fileName: output.fileName,
      source: asText(output.source ?? ""),
    }));
  return { root, dist, scripts, maps, css };
}

describe("production source maps", () => {
  let first: BuildResult;
  let second: BuildResult;

  beforeAll(async () => {
    first = await runBuild("first");
    second = await runBuild("second");
  }, 120_000);

  afterAll(() => {
    for (const result of [first, second]) {
      if (result) {
        rmSync(result.root, { recursive: true, force: true });
      }
    }
  });

  it("builds one entry script and its map", () => {
    expect(first.scripts).toHaveLength(1);
    expect(first.maps).toHaveLength(1);
  });

  it("puts no map in the embedded build", () => {
    const walk = (directory: string): string[] =>
      readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = join(directory, entry.name);
        return entry.isDirectory() ? walk(path) : [path];
      });
    const files = walk(first.dist);
    const maps = files.filter((file) => file.endsWith(".map"));
    // Every map the build writes is in the sourcemaps directory; the site's
    // own files contain none.
    expect(
      maps.every((file) =>
        file.startsWith(`${join(first.dist, sourcemapsDir)}/`),
      ),
    ).toBe(true);
    expect(
      walk(join(first.dist, "assets")).some((file) => file.endsWith(".map")),
    ).toBe(false);
  });

  it("writes the maps only in the separate sourcemaps directory", () => {
    const mapDir = join(first.dist, sourcemapsDir);
    const onDisk = readdirSync(mapDir);
    expect(onDisk).toHaveLength(1);
    expect(onDisk[0].endsWith(".js.map")).toBe(true);
  });

  it("neither embeds nor references a map in the public scripts or styles", () => {
    for (const script of first.scripts) {
      expect(script.code).not.toContain("sourceMappingURL");
      expect(script.code).not.toContain("data:application/json");
    }
    for (const sheet of first.css) {
      expect(sheet.source).not.toContain("sourceMappingURL");
    }
    const html = readFileSync(join(first.dist, "index.html"), "utf8");
    expect(html).not.toContain("sourceMappingURL");
  });

  it("stamps matching debug IDs on each script and its map", () => {
    for (const script of first.scripts) {
      const debugId = debugIdFromScript(script.code);
      expect(debugId, "the script carries a Sentry debug ID").toBeTruthy();
      const mapName = `${script.fileName.split("/").pop()}.map`;
      const map = first.maps.find(
        (output) => output.fileName.split("/").pop() === mapName,
      );
      expect(map, `${mapName} was emitted`).toBeTruthy();
      const parsed = JSON.parse(map!.source) as {
        debugId?: string;
        debug_id?: string;
        file?: string;
      };
      expect(parsed.debugId).toBe(debugId);
      expect(parsed.debug_id).toBe(debugId);
      expect(parsed.file).toBe(script.fileName.split("/").pop());
    }
  });

  it("resolves a generated position in the entry script back to a source", () => {
    const script = first.scripts[0];
    const map = JSON.parse(first.maps[0].source) as Parameters<
      typeof originalPositionFor
    >[0] & { sourcesContent?: (string | null)[] };
    // The first generated line holds the whole minified bundle, and its first
    // mappings start after the module prelude, so pick a column well inside
    // the mapped range rather than the line's first character.
    const generatedLine = 0;
    const generatedColumn = Math.min(5_000, script.code.length - 1);
    const position = originalPositionFor(map, generatedLine, generatedColumn);
    expect(
      position,
      "the generated position resolves to a source",
    ).not.toBeNull();
    expect(position!.source).toBeTruthy();
    expect(map.sources).toContain(position!.source);
    expect(position!.line).toBeGreaterThanOrEqual(0);
    const sourceIndex = map.sources.indexOf(position!.source);
    const content = map.sourcesContent?.[sourceIndex];
    expect(content, "the map carries the source content").toBeTruthy();
    const sourceLines = content!.split("\n");
    expect(sourceLines[position!.line]).toBeTruthy();
  });

  it("rebuilds the public scripts byte-for-byte identically", () => {
    expect(first.scripts.map((script) => script.fileName).sort()).toEqual(
      second.scripts.map((script) => script.fileName).sort(),
    );
    for (const firstScript of first.scripts) {
      const secondScript = second.scripts.find(
        (script) => script.fileName === firstScript.fileName,
      );
      expect(secondScript, "the rebuild emits the same script").toBeTruthy();
      expect(secondScript!.code).toBe(firstScript.code);
      // The file written into the second embedded build is the same bytes too.
      const onDisk = readFileSync(
        join(second.dist, firstScript.fileName),
        "utf8",
      );
      expect(onDisk).toBe(firstScript.code);
    }
    // The maps are deterministic for the same code as well.
    expect(first.maps.map((map) => map.source)).toEqual(
      second.maps.map((map) => map.source),
    );
  });

  it("clears the source map directory on each build, so no stale map lingers", () => {
    expect(readdirSync(join(second.dist, sourcemapsDir))).toHaveLength(
      second.maps.length,
    );
  });
});

// Republishing after a source change: even when the previous build's files
// are still on disk, the maps handed to Sentry have to describe this build's
// public script, not the last one's.
describe("republishing after a source change", () => {
  let root: string;
  let previous: BuildResult;
  let republished: BuildResult;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "webapp-republish-"));
    previous = await runBuild("previous", { root, namespace: "" });

    // Simulate a previous build leaving a map behind under an old script name,
    // the exact situation the deploy has to refuse to upload.
    const mapDir = join(root, "dist", sourcemapsDir);
    mkdirSync(mapDir, { recursive: true });
    writeFileSync(join(mapDir, "index-OLDHASH.js.map"), "{}");

    republished = await runBuild("republished", {
      root,
      namespace: "changed-namespace",
    });
  }, 120_000);

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("gives the changed code a new entry script name and bytes", () => {
    expect(republished.scripts).toHaveLength(1);
    expect(republished.scripts[0].fileName).not.toBe(
      previous.scripts[0].fileName,
    );
    expect(republished.scripts[0].code).not.toBe(previous.scripts[0].code);
  });

  it("deletes the previous build's map instead of uploading it for the new script", () => {
    const onDisk = readdirSync(join(republished.dist, sourcemapsDir));
    expect(onDisk).not.toContain("index-OLDHASH.js.map");
    expect(onDisk).toEqual(
      republished.maps.map((map) => map.fileName.split("/").pop()),
    );
  });

  it("pairs the republished map only with the republished script", () => {
    const script = republished.scripts[0];
    const mapName = `${script.fileName.split("/").pop()}.map`;
    const map = republished.maps.find(
      (output) => output.fileName.split("/").pop() === mapName,
    );
    expect(map).toBeTruthy();
    const parsed = JSON.parse(map!.source) as {
      debugId?: string;
      debug_id?: string;
      file?: string;
    };
    expect(parsed.debugId).toBe(debugIdFromScript(script.code));
    expect(parsed.file).toBe(script.fileName.split("/").pop());
  });

  it("keeps the embedded build map-free across both builds", () => {
    expect(
      existsSync(join(republished.dist, "assets", "index-OLDHASH.js.map")),
    ).toBe(false);
    expect(
      readdirSync(join(republished.dist, "assets")).some((file) =>
        file.endsWith(".map"),
      ),
    ).toBe(false);
  });
});
