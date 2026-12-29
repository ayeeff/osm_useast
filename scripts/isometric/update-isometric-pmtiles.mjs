#!/usr/bin/env node
// scripts/isometric/update-isometric-pmtiles.mjs
// Incremental updater for <slug>-isometric.pmtiles (diffs whitebox-topdown vs prev snapshot).
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const updater = path.join(DIR, "..", "update-style-pmtiles.mjs");
execFileSync(process.execPath, [updater, "--style", "isometric", "--styles", "isometric", ...process.argv.slice(2)], { stdio: "inherit" });
