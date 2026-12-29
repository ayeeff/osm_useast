#!/usr/bin/env node
// scripts/artstyle/build-rainforest-pmtiles.mjs
// Full 100%-cell builder for <slug>-rainforest.pmtiles (first-time build or style-structure change).
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
execFileSync(process.execPath, [path.join(DIR, "build-artstyle-pmtiles.mjs"), "--style", "rainforest", ...process.argv.slice(2)], { stdio: "inherit" });
