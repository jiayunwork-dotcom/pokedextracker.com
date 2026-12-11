import { rmSync } from "node:fs";
import { basename, join } from "node:path";
import { type Plugin } from "vite";

import { sourcemapsDir } from "./sourcemaps-dir";

// relocateSourceMaps moves every source map out of the build the binary
// embeds into the separate sourcemaps directory. "hidden" maps (see the
// build config) pair with the scripts through Sentry's debug ID, so no map is
// embedded in the image and nothing the site serves references one.
//
// Rolldown finalizes a chunk's map after the Sentry plugin's early hook, so
// the plugin's later hook is what stamps the map. Moving the map first would
// hide it from that hook, so this plugin re-applies the stamp itself when it
// relocates the map, matching the debug ID already on the script. Plugin
// hooks with the same order run in plugin-array order, and this plugin sits
// after the Sentry one, so its hook runs last.
//
// Vite only empties the build directory, so the map directory is emptied in
// configResolved too: otherwise an old build's maps would linger and the
// deploy could pair a new script with a stale map.
export function relocateSourceMaps(): Plugin {
  return {
    name: "relocate-source-maps",
    apply: "build",
    configResolved(resolved) {
      rmSync(join(resolved.build.outDir, sourcemapsDir), {
        recursive: true,
        force: true,
      });
    },
    generateBundle: {
      // Runs after the Sentry plugin's post hook for the same order, by
      // plugin-array position.
      order: "post",
      handler(_options, bundle) {
        for (const [fileName, output] of Object.entries(bundle)) {
          if (!fileName.endsWith(".map") || output.type !== "asset") {
            continue;
          }
          const source =
            typeof output.source === "string"
              ? output.source
              : new TextDecoder().decode(output.source);
          const script = bundle[fileName.slice(0, -".map".length)];
          const debugId =
            script?.type === "chunk"
              ? debugIdFromScript(script.code)
              : undefined;
          let stamped = source;
          if (debugId) {
            const map = JSON.parse(source) as Record<string, unknown>;
            // Both spellings, mirroring the Sentry plugin's own stamping.
            map.debugId = debugId;
            map.debug_id = debugId;
            stamped = JSON.stringify(map);
          }
          // Re-emit under the sourcemaps directory with the same file name,
          // then drop the copy from the embedded build. Rolldown doesn't
          // allow assigning to the bundle, so emitFile + delete is the
          // supported way to move an output.
          this.emitFile({
            type: "asset",
            fileName: join(sourcemapsDir, basename(fileName)),
            source: stamped,
          });
          delete bundle[fileName];
        }
      },
    },
  };
}

// debugIdComment matches the Sentry plugin's spec comment at the end of a
// script, like "//# debugId=1a65a278-5c87-4ed6-99a2-4ad8bc870597".
const debugIdComment = /\/\/# debugId=([0-9a-f-]+)\s*$/;

// debugIdFromScript reads the debug ID the Sentry plugin stamped onto a
// built script. The IDs are deterministic (a hash of the script's code), so
// the script and its map always carry the same one for the same build.
export function debugIdFromScript(code: string): string | undefined {
  return code.match(debugIdComment)?.[1];
}
