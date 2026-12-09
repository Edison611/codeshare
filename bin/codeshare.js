#!/usr/bin/env node
// Global entry point (`npm link` makes this the `codeshare` command):
// builds the browser UI if it's missing, then starts the host.
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const pkgDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
if (!fs.existsSync(path.join(pkgDir, "public", "build", "main.js"))) {
  console.log("Building the codeshare UI (first run only)...");
  execSync("npm run build", { cwd: pkgDir, stdio: "inherit" });
}
await import("../src/host.ts");
