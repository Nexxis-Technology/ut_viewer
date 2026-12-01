// Starts the built application. Editors built on Electron (VS Code among them) set
// ELECTRON_RUN_AS_NODE in the terminals and tasks they start, which would make Electron run as
// plain Node; it is removed here.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

// The Electron installed must be the one package.json asks for: another release line has window
// bugs this application is held back to avoid (README, "Electron 45"). A copy of this directory
// brought up to date without `npm install` still runs the old one.
const wanted = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).devDependencies.electron
  .replace(/^[~^]/, "");
const installed = require("electron/package.json").version;
const line = (version) => version.split(".").slice(0, 2).join(".");
if (line(installed) !== line(wanted)) {
  console.error(`Electron ${installed} is installed, but this application needs ${line(wanted)}.x.\n` +
    "Run `npm install` in this directory, then start again.");
  process.exit(1);
}
console.log(`UT Viewer on Electron ${installed}`);

const electron = require("electron");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const args = process.argv.slice(2);
if (args.includes("--check") && process.platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
  // The automated check also runs where there is no display, drawing with a software renderer.
  args.push("--ozone-platform=headless", "--use-angle=swiftshader", "--enable-unsafe-swiftshader");
}
const child = spawn(electron, [root, ...args], { stdio: "inherit", env });
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
