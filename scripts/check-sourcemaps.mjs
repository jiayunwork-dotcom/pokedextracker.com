#!/usr/bin/env node
// Verifies that the scripts in an embedded frontend build and the source
// maps staged for Sentry pair up before the deploy uploads anything. It exits
// nonzero when a script is missing its map (or vice versa), so a stale map
// from an earlier build can never be uploaded for a new script: the maps live
// outside the image and are regenerated and cleared on every build, and this
// check refuses anything that doesn't match the scripts being deployed.
//
// Usage: check-sourcemaps.mjs <web-dist-dir> <sourcemaps-dir>
//
// The scripts pair with their maps through Sentry's debug ID: the same ID
// stamped into the script's //# debugId comment and the map's debugId field.
// The map also has to carry the script's file name, since the upload sends
// the two side by side.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [, , webDir, mapDir] = process.argv;
if (!webDir || !mapDir) {
  console.error("usage: check-sourcemaps.mjs <web-dist-dir> <sourcemaps-dir>");
  process.exit(2);
}

const debugIdFromScript = (code) => {
  const match = code.match(/\/\/# debugId=([0-9a-f-]+)\s*$/m);
  return match?.[1];
};

const fail = (message) => {
  console.error(`Source map pairing failed: ${message}`);
  process.exit(1);
};

const assetsDir = join(webDir, "assets");
const scripts = readdirSync(assetsDir).filter((name) => name.endsWith(".js"));
if (scripts.length === 0) {
  fail(`no scripts found in ${assetsDir}`);
}

const maps = new Set(
  readdirSync(mapDir).filter((name) => name.endsWith(".js.map")),
);

for (const script of scripts) {
  const mapName = `${script}.map`;
  if (!maps.has(mapName)) {
    fail(`${script} has no matching ${mapName} from this build`);
  }

  const scriptId = debugIdFromScript(
    readFileSync(join(assetsDir, script), "utf8"),
  );
  if (!scriptId) {
    fail(`${script} has no Sentry debug ID`);
  }

  const map = JSON.parse(readFileSync(join(mapDir, mapName), "utf8"));
  if (map.debugId !== scriptId && map.debug_id !== scriptId) {
    fail(`${mapName}'s debug ID doesn't match ${script}'s`);
  }
  if (map.file !== script) {
    fail(`${mapName} is for "${map.file}", not ${script}`);
  }

  // Every map has to point back at real source content for Sentry to resolve
  // a stack frame to a file and position.
  if (!Array.isArray(map.sources) || map.sources.length === 0) {
    fail(`${mapName} has no sources`);
  }
  if (typeof map.mappings !== "string" || map.mappings.length === 0) {
    fail(`${mapName} has no mappings`);
  }

  maps.delete(mapName);
}

if (maps.size > 0) {
  fail(`maps without a matching script: ${[...maps].join(", ")}`);
}

console.log(
  `All ${scripts.length} script(s) pair with this build's source maps.`,
);
