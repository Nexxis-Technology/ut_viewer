// The end-to-end check: starts the built application on each reference dataset, has it draw the
// dataset as a user would see it, and reads back what the page reports. It needs no display (the
// 3D view is then drawn by a software renderer). The pictures are left in the directory given, or
// in a temporary one, for a person to look at.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const reference = path.join(root, "test", "reference");
const pictures = process.argv[2] ? path.resolve(process.argv[2]) : fs.mkdtempSync(path.join(os.tmpdir(), "ut-viewer-check-"));
fs.mkdirSync(pictures, { recursive: true });

// What to open, the settings to apply, the view of expected.json the result must agree with, and
// what else the page must report (`also` returns the problems it finds).
const CASES = [
  { name: "plate", file: "plate/plate.nde", settings: "", map: "plate", view: "thickness/minimum", also: fourPanels },
  { name: "plate-latest", file: "plate/plate.work.h5", settings: "policy=1,cursor=20:6,plan=depth",
    map: "plate", view: "thickness/latest", also: (report) => [...fourPanels(report), ...volumeLoaded(report)] },
  { name: "plate-proportions", file: "plate/plate.nde", settings: "proportions=true,zoom=1", map: "plate",
    view: "thickness/minimum", also: fourPanels },
  { name: "two-streams", file: "two_streams/two_streams.nde", settings: "map=mixed,cursor=12:4", map: "mixed",
    view: "thickness/latest", also: fourPanels },
  { name: "line", file: "two_streams/two_streams.nde", settings: "map=line", map: "line", view: "amplitude/maximum" },
  { name: "changes", file: "changes/changes.nde", settings: "", map: "wall", view: "thickness/maximum" },
  { name: "gaps", file: "gaps/gaps.nde", settings: "cursor=9:1", map: "fast", view: "thickness/minimum" },
  { name: "crashed", file: "crashed/crashed.work.h5", settings: "valueMode=1,policy=3", map: "plate",
    view: "amplitude/maximum" },
  // A B-scan or the A-scan filling the area keeps a small C-scan; the C-scan itself does not.
  { name: "max-scan", file: "plate/plate.nde", settings: "max=scan,cursor=20:6", map: "plate", view: "thickness/minimum",
    also: (report) => alone(report, "B-scan: scan x depth", true) },
  { name: "max-index", file: "plate/plate.nde", settings: "max=index,cursor=20:6", map: "plate",
    view: "thickness/minimum", also: (report) => alone(report, "B-scan: index x depth", true) },
  { name: "max-ascan", file: "plate/plate.nde", settings: "max=ascan,cursor=20:6", map: "plate",
    view: "thickness/minimum", also: (report) => alone(report, "A-scan", true) },
  { name: "max-plan", file: "plate/plate.nde", settings: "max=plan", map: "plate", view: "thickness/minimum",
    also: (report) => alone(report, "C-scan", false) },
  // The 3D tab: the material first (whole, then cut open), and the amplitude volume.
  { name: "material", file: "plate/plate.nde", settings: "tab=three", map: "plate",
    view: "thickness/minimum", also: material },
  { name: "volume", file: "plate/plate.nde", settings: "tab=three,three=volume,mode=maximum", map: "plate",
    view: "thickness/minimum", also: volumeLoaded },
  { name: "material-cut", file: "plate/plate.nde", settings: "tab=three,three=material,crop=0:20::,surface=false",
    map: "plate", view: "thickness/minimum", also: material },
  { name: "material-gaps", file: "gaps/gaps.nde", settings: "tab=three,three=material", map: "fast",
    view: "thickness/minimum", also: material },
  { name: "frames", file: "plate/plate.nde", settings: "tab=frames,cursor=20:6", map: "plate", view: "thickness/minimum",
    also: (report) => (report.layout.panes.length === 2 && report.frame?.waveforms ? [] :
      [`the frames tab shows ${JSON.stringify(report.layout.panes.map((pane) => pane.title))}`]) },
  // The probe (placed as a node would say where it is): over the map a line, past its edge an arrow saying
  // how far, on the C-scan, the scan B-scan, the material and the volume, and said on the probe line.
  { name: "probe-on", file: "plate/plate.nde", settings: "tab=three,probe=30:5:12", map: "plate",
    view: "thickness/minimum", also: (report) => probe(report, false) },
  { name: "probe-off", file: "plate/plate.nde", settings: "probe=99:5:12", map: "plate", view: "thickness/minimum",
    also: (report) => probe(report, true) },
  { name: "probe-off-material", file: "plate/plate.nde", settings: "tab=three,probe=99:5:12", map: "plate",
    view: "thickness/minimum", also: (report) => probe(report, true, "36 mm") },
  { name: "probe-off-corner", file: "plate/plate.nde", settings: "tab=three,probe=-19.5:130.5:136", map: "plate",
    view: "thickness/minimum", also: (report) => probe(report, true, "scan 19 mm, index 15 mm") },
  { name: "probe-off-volume", file: "plate/plate.nde", settings: "tab=three,three=volume,probe=99:5:12",
    map: "plate", view: "thickness/minimum", also: volumeLoaded },
  // A small window: the four panels keep a usable size and the area scrolls.
  { name: "small", file: "plate/plate.nde", settings: "panels=none", size: "700x480", map: "plate",
    view: "thickness/minimum", also: (report) => (report.layout.scrolls ? [] : ["a small window does not scroll"]) },
];

function pane(report, start) {
  return report.layout.panes.find((candidate) => candidate.title.startsWith(start));
}

/** The four panels of the scan tab, where the layout puts them, with their shared axes in step. */
function fourPanels(report) {
  const problems = [];
  const [index, plan, ascan, scan] = ["B-scan: index", "C-scan", "A-scan", "B-scan: scan"].map((title) => pane(report, title));
  if (!index || !plan || !ascan || !scan || report.layout.panes.length !== 4) {
    return [`the scan tab shows ${JSON.stringify(report.layout.panes.map((shown) => shown.title))}`];
  }
  const must = (what, holds) => {
    if (!holds) {
      problems.push(`${what}: ${JSON.stringify({ index, plan, ascan, scan })}`);
    }
  };
  must("the index B-scan is not level with the C-scan", index.y === plan.y && index.height === plan.height);
  must("the index B-scan is not left of the C-scan", index.x + index.width === plan.x);
  must("the scan B-scan is not under the C-scan", scan.x === plan.x && scan.width === plan.width &&
    scan.y === plan.y + plan.height);
  must("the A-scan is not under the index B-scan", ascan.x === index.x && ascan.width === index.width &&
    ascan.y === scan.y);
  must("the C-scan is not the largest", plan.width > index.width && plan.height > scan.height);
  if (report.layout.miniMap) {
    problems.push("the small C-scan is shown beside the C-scan itself");
  }
  return problems;
}

function alone(report, title, miniMap) {
  const problems = [];
  if (report.layout.panes.length !== 1 || !report.layout.panes[0].title.startsWith(title)) {
    problems.push(`the area shows ${JSON.stringify(report.layout.panes.map((shown) => shown.title))}, expected ${title} alone`);
  } else if (report.layout.panes[0].width < report.layout.width - 2) {
    problems.push(`${title} does not fill the width`);
  }
  if (report.layout.miniMap !== miniMap) {
    problems.push(`the small C-scan is ${report.layout.miniMap ? "" : "not "}shown`);
  }
  return problems;
}

function volumeLoaded(report) {
  return report.volume?.loaded === true ? [] : ["the amplitude volume was not loaded"];
}

/** The material solid is drawn, from the map alone. */
function material(report) {
  const problems = [];
  if (report.layout.three !== "material" || !report.material?.visible || !(report.material.triangles > 0)) {
    problems.push(`the material is not drawn: ${JSON.stringify(report.material)}`);
  }
  if (report.volume?.loaded) {
    problems.push("the amplitude volume was fetched though nothing shows it");
  }
  return problems;
}

/** The probe line says whether the probe is off the map; on the 3D tab the material shows it, as an arrow when off. */
function probe(report, off, arrowText) {
  const problems = [];
  if (off !== report.probe.text.includes("off the map") || off !== report.probe.warning) {
    problems.push(`the probe line is ${JSON.stringify(report.probe)}`);
  }
  if (report.layout.three === "material" && report.layout.panes.some((shown) => shown.title.startsWith("Material"))) {
    const shown = report.material.probe;
    if (shown === null || shown.pointing !== off || (arrowText !== undefined && shown.text !== arrowText)) {
      problems.push(`the material shows the probe as ${JSON.stringify(shown)}`);
    }
  }
  return problems;
}

let failures = 0;
for (const check of CASES) {
  const picture = path.join(pictures, `${check.name}.png`);
  fs.rmSync(`${picture}.json`, { force: true });
  const args = [path.join(root, "scripts", "start.mjs"), path.join(reference, check.file), "--check", picture];
  if (check.settings) {
    args.push("--set", check.settings);
  }
  if (check.size) {
    args.push(`--size=${check.size}`);
  }
  const run = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 180_000 });
  const problems = [];
  let report = null;
  try {
    report = JSON.parse(fs.readFileSync(`${picture}.json`, "utf8"));
  } catch {
    problems.push(`the application wrote no report (exit ${run.status}${run.error ? `, ${run.error.message}` : ""})`);
  }
  if (report !== null) {
    const expected = JSON.parse(fs.readFileSync(path.join(reference, path.dirname(check.file), "expected.json"), "utf8"));
    const view = expected.maps[check.map].views[check.view];
    const is = (what, got, wanted) => {
      if (got !== wanted) {
        problems.push(`${what} is ${JSON.stringify(got)}, expected ${JSON.stringify(wanted)}`);
      }
    };
    problems.push(...report.problems.map((problem) => `the page reported: ${problem}`));
    is("the map", report.view?.mapId, check.map);
    is("the frame count", report.frames, expected.frames);
    is("the cells with an owner", report.cells?.owned, view.owned);
    is("the valid cells", report.cells?.valid, view.valid);
    is("the cells with an A-scan", report.volume?.filledCells, view.filled);
    is("the 3D view", report.graphics, "available");
    is("the index x depth slice", report.slices?.index > 0, true);
    is("the scan x depth slice", report.slices?.scan > 0, true);
    // The settings on screen are those the charts on screen use, and no others.
    const used = report.layout.tab === "scan" ? ["View", "Map colour scale", "Amplitude colour scale"] :
      report.layout.tab === "frames" ? ["View", "Amplitude colour scale"] :
        report.layout.three === "material" ? ["View", "Map colour scale", "3D view"] :
          ["View", "Amplitude colour scale", "Amplitude volume", "3D view"];
    is("the settings shown", JSON.stringify(report.settings), JSON.stringify(["Dataset", ...used]));
    if (check.also) {
      const columns = report.material?.note?.match(/^(\d+) columns/);
      problems.push(...check.also(report));
      if (check.name === "material" || check.name === "material-gaps") {
        is("the columns of material", columns ? Number(columns[1]) : 0, view.valid);
      }
    }
    if (fs.statSync(picture).size < 20_000) {
      problems.push("the picture is nearly empty");
    }
  }
  // Shader and other errors the page logged are part of the result.
  const logged = (run.stderr ?? "").split("\n").filter((line) => line.startsWith("[page]") && /error|invalid/i.test(line));
  problems.push(...logged.map((line) => `the page logged: ${line.slice(7)}`));
  console.log(`${problems.length === 0 ? "ok  " : "FAIL"} ${check.name}`);
  for (const problem of problems) {
    console.log(`       ${problem}`);
  }
  failures += problems.length === 0 ? 0 : 1;
}
console.log(`${CASES.length - failures} of ${CASES.length} checks passed; pictures in ${pictures}`);
process.exit(failures === 0 ? 0 : 1);
