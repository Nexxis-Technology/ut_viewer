// Builds the application into dist/: the main process, its preload script, the backend thread and
// the page.
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist);

const common = { bundle: true, sourcemap: true, logLevel: "info", absWorkingDir: root };
const node = { ...common, platform: "node", target: "node22", external: ["electron", "h5wasm"] };

await Promise.all([
  build({ ...node, entryPoints: ["src/main/main.ts"], format: "esm", outfile: "dist/main.js" }),
  build({ ...node, entryPoints: ["src/backend/worker.ts"], format: "esm", outfile: "dist/worker.js" }),
  build({ ...node, entryPoints: ["src/main/preload.ts"], format: "cjs", outfile: "dist/preload.cjs" }),
  build({ ...common, entryPoints: ["src/renderer/main.ts"], platform: "browser", target: "chrome130", format: "iife",
    outfile: "dist/renderer.js" }),
]);
for (const file of ["index.html", "style.css"]) {
  fs.copyFileSync(path.join(root, "src", "renderer", file), path.join(dist, file));
}
