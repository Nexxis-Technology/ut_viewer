// The page: one dataset, one view of it (map, painting, value mode, policy) and one cursor, shown
// in six linked panes. All data comes through the host's backend calls (api/types.ts).

import type { DatasetDescription, FrameData, HitAtCell, HostCommand, LevelSize, LiveSummary, MapCells,
  ProbePosition, View, ViewerHost, VolumeBlock, VolumeInfo } from "../api/types.ts";
import { CROSSED, isMissed } from "../core/coverage.ts";
import { HAS_POSITION, NO_WAVEFORMS, POLICY_NAMES, STATE_NAMES, TRIGGER_MODE_NAMES, VALID }
  from "../core/layout.ts";
import type { SampleAxis } from "../core/layout.ts";
import { rectify } from "../core/volume.ts";
import { AScanPane } from "./ascanPane.ts";
import { el, fmt, stampText, ticks } from "./dom.ts";
import { AxisLink, DEPTH_COLOUR, ImagePane, INDEX_COLOUR, SCAN_COLOUR } from "./imagePane.ts";
import { Layout, Maximiser } from "./layout.ts";
import { MaterialPane } from "./materialPane.ts";
import { MiniMap } from "./miniMap.ts";
import { offMapText } from "./probeMarker.ts";
import type { Axis, Legend } from "./imagePane.ts";
import { amplitudeRaster, mapRaster, transposed } from "./raster.ts";
import { bandColour, bandCount, bandOf, loadScales, rampColour, saveScales, VALUE_UNITS, waveformColours }
  from "./scales.ts";
import { Sidebar } from "./sidebar.ts";
import { VolumePane } from "./volumePane.ts";
import type { VolumeFrame, VolumeOptions } from "./volumePane.ts";

declare global {
  interface Window {
    utViewer: ViewerHost;
  }
}

/** The most the volume on the graphics card may take; a larger one is shown at a coarser detail level. */
const TEXTURE_BUDGET_BYTES = 256 * 1024 ** 2;
/** About how much of a volume is asked for in one block. */
const BLOCK_BYTES = 2 * 1024 ** 2;
const NO_VALUE: [number, number, number] = [96, 100, 110];
/** A cell the probe passed and left no measurement in: a colour the value ramp does not have. */
const MISSED: [number, number, number] = [255, 43, 214];
const PROBE_COLOUR = "#ffffff";
/** A probe not heard of for this long is marked as such, and a "too fast" stays on screen this long. */
const PROBE_QUIET_MS = 2000;
/** A level this small is drawn first, for a quick picture, while the level wanted is fetched. */
const QUICK_BYTES = 4 * 1024 ** 2;
/** A dataset followed live that has had no new frame for this long is marked as gone quiet. */
const QUIET_MS = 5000;
const RETRY_MS = 3000;
const ADDRESS_KEY = "ut-viewer.address.v1";
const DEFAULT_ADDRESS = "ws://localhost:8765";

interface Cursor {
  i: number;
  j: number;
  /** On the volume's sample axis, in its unit; null while there is no such axis. */
  depth: number | null;
}

class Viewer {
  private readonly host = window.utViewer;
  private readonly root = document.getElementById("app")!;
  private readonly status = el("div", { class: "status" });
  private readonly layout: Layout;
  private readonly welcome = el("div", { class: "welcome" },
    el("h1", {}, "UT Viewer"),
    el("p", {}, "Open a UT dataset: a final file (.nde, .final.h5) or a working file (.work.h5)."),
    el("p", {}, "File > Open, Ctrl+O, or drop a file on this window."));
  private readonly planMode = el("select", { title: "What the plan view shows" },
    el("option", { value: "map" }, "Map values"), el("option", { value: "depth" }, "Amplitude at the cursor depth"));
  private readonly proportions = el("input", { type: "checkbox" });
  // The scan workspace: the C-scan, the two B-scans through the cursor and the cursor's A-scan. The
  // B-scan beside the C-scan is drawn on its side, its index axis down the screen like the C-scan's.
  private readonly planPane = new ImagePane("C-scan", SCAN_COLOUR, INDEX_COLOUR);
  private readonly indexPane = new ImagePane("B-scan: index x depth", DEPTH_COLOUR, INDEX_COLOUR);
  private readonly scanPane = new ImagePane("B-scan: scan x depth", SCAN_COLOUR, DEPTH_COLOUR);
  private readonly ascanPane = new AScanPane();
  private readonly miniMap = new MiniMap();
  private maximiser!: Maximiser;
  // The axes those four share, so that a feature lines up from one to the next.
  private readonly linkScan = new AxisLink();
  private readonly linkIndex = new AxisLink();
  private readonly linkDepth = new AxisLink();
  // The 3D workspace: the material as a solid (shown first), or the amplitude volume.
  private readonly volumePane = new VolumePane();
  private readonly materialPane = new MaterialPane();
  private readonly threeButtons = {
    volume: el("button", { title: "Every cell's A-scan, drawn as a volume of amplitudes" }, "Amplitude volume"),
    material: el("button", { title: "The material as a solid built from the map, which can be cut open" }, "Material"),
  };
  private threeMode: "volume" | "material" = "material";
  private volumeLoading = false;
  // The frames workspace: any frame of the dataset, and one of its beams.
  private readonly framePane = new ImagePane("Frame B-scan", INDEX_COLOUR, DEPTH_COLOUR);
  private readonly frameAscanPane = new AScanPane();
  private readonly sidebar: Sidebar;

  private description: DatasetDescription | null = null;
  private view: View | null = null;
  private cells: MapCells | null = null;
  private info: VolumeInfo | null = null;
  private cursor: Cursor | null = null;
  private hits: HitAtCell[] | null = null;
  private selectedHit: number | null = null;
  private frame: FrameData | null = null;
  private beam = 0;
  private indexSlice: VolumeBlock | null = null;
  private scanSlice: VolumeBlock | null = null;
  private volumeLevel = 0;
  private volumeLoaded = false;
  private scales = loadScales();
  private volumeOptions: VolumeOptions = { mode: "composite", opacity: 0.5, thresholdPercent: 10, depthScale: 1 };

  // Following a UT node: where, what it last said is open, and since when things have been quiet.
  private live: { url: string; announced: LiveSummary | null; changed: number; lost: number | null; why: string }
    | null = null;
  /** The frames the cells on screen reflect. */
  private revision = 0;
  private following = false;
  private followAgain = false;
  /** Whether the camera of the amplitude volume is to be put back when the volume is next fetched. */
  private cameraReset = true;
  /** Where each stream's probe was last said to be, when that was heard, and when it last moved too fast. */
  /** The check placed a probe (probe=...): shown though no node is followed. */
  private probeFromCheck = false;
  private readonly probes = new Map<string, { position: ProbePosition; heard: number; tooFast: number;
    peak: number }>();
  private describing = false;

  /** Counts the views shown: an answer for an earlier view is dropped. */
  private generation = 0;
  private fetched = { cell: "", i: "", j: "" };
  /** Counts the frames asked for: an answer for an earlier one is dropped. */
  private frameRequest = 0;
  private readonly frameNumber = el("input", { type: "number", min: "0", step: "1", title: "Show any frame of the dataset" });
  private readonly frameTotal = el("span", { class: "note" });
  private cursorBusy = false;
  private cursorAgain = false;
  /** Settles when the view being loaded is on screen. */
  private loading: Promise<void> = Promise.resolve();
  private readonly problems: string[] = [];

  constructor() {
    this.sidebar = new Sidebar({
      open: () => void this.openDialog(),
      connect: (url) => void this.connect(url),
      reload: () => void this.reload(),
      view: (view) => this.setView(view, view.mapId !== this.view?.mapId),
      mapScale: (valueMode, scale) => {
        this.scales.map[valueMode] = scale;
        saveScales(this.scales);
        this.paintPlan();
      },
      waveformScale: (scale) => {
        this.scales.waveform = scale;
        saveScales(this.scales);
        this.applyWaveformScale();
      },
      volumeOptions: (options) => {
        this.volumeOptions = options;
        this.volumePane.setOptions(options);
        this.materialPane.setDepthScale(options.depthScale);
      },
      resetCamera: () => (this.threeMode === "volume" ? this.volumePane.resetCamera() : this.materialPane.look("scan")),
      selectHit: (hit) => {
        this.selectedHit = hit;
        this.sidebar.showRepeats(this.hits, hit, this.description?.firstStampNs ?? null);
        void this.loadFrame().catch((error) => this.fail(error));
      },
    });
    this.planPane.headerTools.append(this.planMode,
      el("label", { class: "check", title: "Draw a millimetre along the scan as long as one along the index" },
        this.proportions, "True proportions"));
    this.proportions.addEventListener("change", () => {
      this.planPane.proportional = this.proportions.checked;
      this.planPane.draw();
    });
    this.planMode.addEventListener("change", () => {
      this.paintPlan();
      this.ensureVolume();
    });
    // Depth runs away from the C-scan in both B-scans: down in the one under it, and to the left in
    // the one beside it, which the cursor's A-scan below follows.
    this.indexPane.reversedX = true;
    this.ascanPane.reversed = true;
    this.planPane.link(this.linkScan, this.linkIndex, true);
    this.indexPane.link(this.linkDepth, this.linkIndex);
    this.scanPane.link(this.linkScan, this.linkDepth);
    this.linkDepth.watch(() => this.alignAscan());
    // Any frame of the dataset can be shown, whether or not it landed in the map.
    const earlier = el("button", { title: "The frame before" }, "<");
    const later = el("button", { title: "The frame after" }, ">");
    earlier.addEventListener("click", () => this.browse((this.frame?.frame ?? 1) - 1));
    later.addEventListener("click", () => this.browse((this.frame?.frame ?? -1) + 1));
    this.frameNumber.addEventListener("change", () => this.browse(this.frameNumber.valueAsNumber));
    this.framePane.headerTools.append(earlier, this.frameNumber, later, this.frameTotal);
    const scan = el("div", { class: "scan" }, this.indexPane.element, this.planPane.element, this.ascanPane.element,
      this.scanPane.element, this.miniMap.element);
    this.maximiser = new Maximiser(scan, [
      { id: "index", element: this.indexPane.element }, { id: "plan", element: this.planPane.element },
      { id: "ascan", element: this.ascanPane.element }, { id: "scan", element: this.scanPane.element }]);
    // A B-scan or the A-scan that fills the area keeps a small C-scan in its corner, to place it on the map.
    this.maximiser.onChange = (id) => {
      this.miniMap.setShown(id !== null && id !== "plan");
      // Where the chart filling the area has least to hide: past the far wall.
      this.miniMap.element.classList.toggle("low", id === "scan");
      // A B-scan shown alone takes the room it has; beside the C-scan its axes sit where the C-scan's do.
      this.indexPane.aligned = this.scanPane.aligned = id === null;
      this.indexPane.draw();
      this.scanPane.draw();
    };
    this.miniMap.onPick = (column, row) => this.moveCursor({ i: column, j: row });
    for (const mode of ["volume", "material"] as const) {
      this.threeButtons[mode].addEventListener("click", () => this.setThreeMode(mode));
    }
    const three = el("div", { class: "three" },
      el("div", { class: "modes" }, this.threeButtons.material, this.threeButtons.volume),
      this.materialPane.element, this.volumePane.element);
    const frames = el("div", { class: "frames" }, this.framePane.element, this.frameAscanPane.element);
    this.layout = new Layout(this.root, {
      settings: this.sidebar.element,
      cursor: this.sidebar.cursorPanel,
      status: this.sidebar.status,
      welcome: this.welcome,
      problems: this.status,
      workspaces: [
        // Each says which groups of settings its charts use: the settings panel shows those.
        { id: "scan", name: "Scan", element: scan, settings: () => ["view", "mapScale", "amplitudeScale"] },
        { id: "three", name: "3D", element: three, settings: () => (this.threeMode === "material" ?
          ["view", "mapScale", "scene"] : ["view", "amplitudeScale", "volumeDrawing", "scene"]) },
        { id: "frames", name: "Frames", element: frames, settings: () => ["view", "amplitudeScale"] },
      ],
    });
    this.layout.onTab = () => this.screenChanged();
    this.materialPane.onPick = (i, j) => this.moveCursor({ i, j });

    this.planPane.onPick = (column, row) => {
      const step = this.planMode.value === "depth" ? 2 ** this.volumeLevel : 1;
      this.moveCursor({ i: column * step, j: row * step });
    };
    this.indexPane.onPick = (column, row) => this.moveCursor({ j: row, depth: this.depthOfSample(column) });
    this.scanPane.onPick = (column, row) => this.moveCursor({ i: column, depth: this.depthOfSample(row) });
    this.framePane.onPick = (column, row) => {
      this.beam = column;
      this.paintFrame();
      const axis = this.frame?.config.sample_axis;
      if (axis) {
        this.moveCursor({ depth: axis.origin + row * axis.spacing });
      }
    };
    this.ascanPane.onPick = this.frameAscanPane.onPick = (sample) => {
      const axis = this.frame?.config.sample_axis;
      if (axis) {
        this.moveCursor({ depth: axis.origin + sample * axis.spacing });
      }
    };
    this.planPane.onHover = (column, row) => this.planReadout(column, row);
    this.indexPane.onHover = (column, row) => this.sliceReadout(this.indexSlice, row, column, "index");
    this.scanPane.onHover = (column, row) => this.sliceReadout(this.scanSlice, column, row, "scan");

    this.sidebar.showDataset(null);
    this.sidebar.showAddress(stored(ADDRESS_KEY) ?? DEFAULT_ADDRESS);
    setInterval(() => this.paintLive(), 1000);
    this.sidebar.showView(null, null);
    this.sidebar.showVolumeOptions(this.volumeOptions);
    this.sidebar.showWaveformScale(this.scales.waveform);
    this.sidebar.showCursor([]);
    this.volumePane.setOptions(this.volumeOptions);
    this.materialPane.setDepthScale(this.volumeOptions.depthScale);
    this.setThreeMode("material");
    this.applyWaveformScale();

    window.addEventListener("keydown", (event) => this.key(event));
    window.addEventListener("dragover", (event) => event.preventDefault());
    window.addEventListener("drop", (event) => {
      event.preventDefault();
      const file = event.dataTransfer?.files[0];
      if (file) {
        void this.openPath(this.host.pathOfFile(file));
      }
    });
    window.addEventListener("error", (event) => {
      // The browser reports a resize it put off to the next frame this way; nothing went wrong.
      if (!String(event.message).startsWith("ResizeObserver loop")) {
        this.fail(event.error ?? event.message);
      }
    });
    window.addEventListener("unhandledrejection", (event) => this.fail(event.reason));
    this.host.onCommand((command) => this.command(command));
    this.host.ready();
  }

  // -- opening -----------------------------------------------------------------------------------
  private command(command: HostCommand): void {
    switch (command.kind) {
      case "opened":
        this.live = null;
        this.show(command.description);
        break;
      case "connected":
        this.sidebar.showAddress(command.url);
        this.followNode(command.url, command.description);
        break;
      case "current":
        this.announced(command.summary);
        break;
      case "position":
        this.placed(command.position);
        break;
      case "disconnected":
        this.lost(command.why);
        break;
      case "failed":
        this.fail(command.message);
        break;
      case "open":
        void this.openDialog();
        break;
      case "reload":
        void this.reload();
        break;
      case "progress":
        this.volumePane.setMessage(`Putting the volume together: ${Math.round(command.fraction * 100)} %`);
        break;
      case "check":
        void this.check(command.picture, command.settings);
        break;
    }
  }

  private async openDialog(): Promise<void> {
    try {
      const description = await this.host.openDialog();
      if (description !== null) {
        this.live = null;
        this.show(description);
      }
    } catch (error) {
      this.fail(error);
    }
  }

  private async openPath(path: string): Promise<void> {
    try {
      const description = await this.host.openPath(path);
      this.live = null;
      this.show(description);
    } catch (error) {
      this.fail(error);
    }
  }

  // -- following a UT node -----------------------------------------------------------------------
  private async connect(url: string): Promise<void> {
    try {
      const description = await this.host.connect(url);
      try {
        localStorage.setItem(ADDRESS_KEY, url);
      } catch {
        // Not remembered for the next session; the connection stands.
      }
      this.followNode(url, description);
    } catch (error) {
      this.fail(error);
    }
  }

  /** A connection was made: show the dataset the node is writing, or wait for it to open one. */
  private followNode(url: string, description: DatasetDescription | null): void {
    const again = this.live?.url === url && this.live.lost !== null;
    this.live = { url, announced: null, changed: Date.now(), lost: null, why: "" };
    this.clearProblems();
    if (description !== null) {
      // After a lost connection the same dataset comes back as it was being looked at.
      const same = again && description.datasetId === this.description?.datasetId;
      this.show(description, same ? this.view : null, same ? this.cursor : null);
    }
    this.paintLive();
  }

  /** The node said what it is writing now. */
  private announced(summary: LiveSummary | null): void {
    const live = this.live;
    if (live === null) {
      return;
    }
    const before = live.announced;
    if (summary?.id !== before?.id || summary?.revision !== before?.revision) {
      live.changed = Date.now();
    }
    live.announced = summary;
    this.paintLive();
    if (summary === null) {
      return;  // what is on screen stays, marked as no longer being written
    }
    const shown = this.description?.live ? this.description : null;
    if (shown === null || summary.id !== shown.datasetId || summary.structureRevision !== shown.structureRevision) {
      void this.describeAgain();
    } else if (summary.revision > this.revision) {
      void this.follow();
    }
  }

  /** Another dataset, or the same with another structure: describe it again and show it. */
  private async describeAgain(): Promise<void> {
    if (this.describing) {
      return;
    }
    this.describing = true;
    try {
      await this.loading;
      const before = this.description;
      const description = await this.host.call("describe");
      let view = this.view;
      const map = view && description.maps.find((candidate) => candidate.id === view!.mapId);
      if (view && map) {
        const paintings = before?.maps.find((candidate) => candidate.id === view!.mapId)?.paintings.length ?? 0;
        const another = description.datasetId !== before?.datasetId;
        // A view of the map's current painting moves on to its new one (the map was reset).
        if (another || view.painting === paintings - 1) {
          view = { ...view, painting: map.paintings.length - 1 };
        }
        const unchanged = !another && view.painting === this.view!.painting;
        this.description = description;
        if (unchanged) {
          // Only labels, sources or the like: nothing drawn changes.
          this.sidebar.showDataset(description);
          this.sidebar.showView(description, view);
          void this.follow();
        } else {
          this.show(description, view, another ? null : this.cursor);
        }
      } else {
        this.show(description);
      }
    } catch (error) {
      this.fail(error);
    } finally {
      this.describing = false;
    }
    // What was announced meanwhile may already be newer.
    const announced = this.live?.announced;
    if (announced && this.description?.live && (announced.id !== this.description.datasetId ||
      announced.structureRevision !== this.description.structureRevision)) {
      void this.describeAgain();
    }
  }

  /** Brings what is on screen up to the revision announced; announcements made meanwhile are taken together. */
  private async follow(): Promise<void> {
    if (this.following) {
      this.followAgain = true;
      return;
    }
    this.following = true;
    try {
      do {
        this.followAgain = false;
        await this.loading;  // a view being loaded finishes first
        await this.catchUp();
      } while (this.followAgain);
    } catch (error) {
      this.fail(error);
    } finally {
      this.following = false;
    }
  }

  /** Asks which cells were hit since the revision on screen, and fetches again only what holds them. */
  private async catchUp(): Promise<void> {
    const generation = this.generation;
    const { view, cells, description } = this;
    if (view === null || cells === null || !description?.live) {
      return;
    }
    const changes = await this.host.call("getChanges", view, this.revision);
    if (generation !== this.generation || changes.revision <= this.revision) {
      return;
    }
    for (let n = 0; n < changes.cells.length; n++) {
      const cell = changes.cells[n];
      cells.thicknessMm[cell] = changes.thicknessMm[n];
      cells.amplitude[cell] = changes.amplitude[n];
      cells.tofS[cell] = changes.tofS[n];
      cells.state[cell] = changes.state[n];
      cells.count[cell] = changes.count[n];
      cells.coverage[cell] = changes.coverage[n];
      cells.ownerHit[cell] = changes.ownerHit[n];
      cells.ownerFrame[cell] = changes.ownerFrame[n];
      cells.ownerBeam[cell] = changes.ownerBeam[n];
    }
    this.revision = changes.revision;
    description.frames = Math.max(description.frames, changes.revision);
    this.paintLive();
    this.paintFrame();  // the frame browser's range grew
    if (changes.cells.length === 0) {
      return;  // frames that landed in no cell of this map
    }
    this.paintPlan();

    const before = this.info;
    const info = await this.host.call("getVolumeInfo", view);
    if (generation !== this.generation) {
      return;
    }
    this.info = info;
    const ySize = cells.definition.y_size;
    const columns = new Set<number>();
    const rows = new Set<number>();
    for (const cell of changes.cells) {
      columns.add(Math.floor(cell / ySize));
      rows.add(cell % ySize);
    }
    const reshaped = before === null || before.available !== info.available ||
      before.depthStream !== info.depthStream || before.depthSegment !== info.depthSegment ||
      before.levels.length !== info.levels.length;
    if (reshaped) {
      // The volume appeared, or lies on another sample axis now: it is loaded afresh.
      if (info.axis !== null && this.cursor !== null && this.cursor.depth === null) {
        this.cursor.depth = info.axis.origin + Math.floor(info.axis.size / 2) * info.axis.spacing;
      }
      this.fetched = { cell: "", i: "", j: "" };
      await this.refreshCursor();
      this.cameraReset = this.cameraReset || before === null || !before.available;
      this.volumeLoaded = false;
      if (this.wantsVolume()) {
        await this.loadVolume(generation);
      }
      return;
    }
    if (info.available && this.volumeLoaded && !await this.fetchColumns(generation, columns)) {
      return;
    }
    // The slices through the cursor and the repeats at it, where they were hit.
    const cursor = this.cursor;
    if (cursor !== null) {
      if (columns.has(cursor.i)) {
        this.fetched.i = "";
      }
      if (rows.has(cursor.j)) {
        this.fetched.j = "";
      }
      if (columns.has(cursor.i) && rows.has(cursor.j)) {
        this.fetched.cell = "";
      }
      await this.refreshCursor();
    }
    if (this.planMode.value === "depth") {
      this.paintPlan();
    }
  }

  /** The node said where a probe is. It is drawn on the map and the volume, and its speed is judged. */
  private placed(position: ProbePosition): void {
    const stream = `${position.deviceNode}:${position.probeId}`;
    const known = this.probes.get(stream);
    const entry = { position, heard: Date.now(), tooFast: known?.tooFast ?? 0, peak: known?.peak ?? 0 };
    // Full coverage of the map on screen needs a shot in every column: one cell per frame at most.
    const limit = this.speedLimit(position);
    if (limit !== null && Math.abs(position.speedMmS) > limit) {
      entry.tooFast = Date.now();
      entry.peak = Math.abs(position.speedMmS);
    }
    this.probes.set(stream, entry);
    this.paintProbe();
  }

  /** The fastest a probe may move for every column of the map on screen to get a shot; null when not known. */
  private speedLimit(position: ProbePosition): number | null {
    const definition = this.cells?.definition;
    return definition && position.frameRateHz > 0 ? definition.x_spacing_mm * position.frameRateHz : null;
  }

  /** The probe of the map on screen: the one heard of last among the streams painted into it. */
  private probeShown(): { position: ProbePosition; heard: number; tooFast: number; peak: number } | null {
    const sources = this.cells?.definition.sources ?? [];
    let shown = null;
    for (const [stream, entry] of this.probes) {
      if ((sources.includes(stream) || sources.includes(entry.position.deviceNode)) &&
        (shown === null || entry.heard > shown.heard)) {
        shown = entry;
      }
    }
    return shown;
  }

  private paintProbe(): void {
    const shown = this.live === null && !this.probeFromCheck ? null : this.probeShown();
    const definition = this.cells?.definition;
    if (shown === null || !definition) {
      this.planPane.setMarks([]);
      this.scanPane.setMarks([]);
      this.volumePane.setProbe(null);
      this.materialPane.setProbe(null);
      this.sidebar.showProbe("");
      return;
    }
    const { position } = shown;
    if (position.hasPosition) {
      // Across the probe's footprint, to the edges of its first and last beam's cells.
      const low = position.indexLowMm - definition.y_spacing_mm / 2;
      const high = position.indexHighMm + definition.y_spacing_mm / 2;
      // Never just gone: past the edge of what is on screen it is an arrow pointing to it.
      this.planPane.setMarks([{ x0: position.scanMm, y0: low, x1: position.scanMm, y1: high, colour: PROBE_COLOUR,
        pointer: true }]);
      const axis = this.info?.axis;
      this.scanPane.setMarks(axis ? [{ x0: position.scanMm, y0: axis.origin, x1: position.scanMm,
        y1: axis.origin + Math.min(axis.size - 1, axis.size * 0.06) * axis.spacing, colour: PROBE_COLOUR,
        pointer: true }] : []);
      const span = { scanMm: position.scanMm, indexLowMm: low, indexHighMm: high };
      this.volumePane.setProbe(span);
      this.materialPane.setProbe(span);
    }
    const quiet = Date.now() - shown.heard;
    const limit = this.speedLimit(position);
    const allowed = limit === null ? "" : `; every column gets a shot up to ${fmt(limit, 0)} mm/s`;
    if (!position.hasPosition) {
      this.sidebar.showProbe("The probe has no position: its frames are stored and painted into no map.", true);
    } else if (quiet > PROBE_QUIET_MS) {
      this.sidebar.showProbe(`Probe last heard of ${Math.round(quiet / 1000)} s ago, at scan ` +
        `${fmt(position.scanMm, 1)} mm.`, true);
    } else if (offMap(position, definition)) {
      this.sidebar.showProbe(`Probe at scan ${fmt(position.scanMm, 1)} mm, ${offMap(position, definition)}: ` +
        "nothing is painted.", true);
    } else if (Date.now() - shown.tooFast < PROBE_QUIET_MS) {
      this.sidebar.showProbe(`Too fast: ${fmt(shown.peak, 0)} mm/s. Columns are passed without a shot above ` +
        `${fmt(limit ?? 0, 0)} mm/s.`, true);
    } else {
      this.sidebar.showProbe(`Probe at scan ${fmt(position.scanMm, 1)} mm, ${fmt(Math.abs(position.speedMmS), 0)} mm/s` +
        allowed + ".");
    }
  }

  private lost(why: string): void {
    const live = this.live;
    if (live === null || live.lost !== null) {
      return;
    }
    live.lost = Date.now();
    live.why = why;
    this.paintLive();
    // What is on screen stays. The node is asked again until it answers.
    const retry = async () => {
      if (this.live !== live) {
        return;  // the user opened something else meanwhile
      }
      try {
        this.followNode(live.url, await this.host.connect(live.url));
      } catch {
        setTimeout(() => void retry(), RETRY_MS);
      }
    };
    setTimeout(() => void retry(), RETRY_MS);
  }

  /** Says how what is on screen stands with the node. What has gone quiet is marked, with its age. */
  private paintLive(): void {
    const live = this.live;
    this.paintProbe();  // its age moves on with the clock too
    if (live === null) {
      this.sidebar.showLive("");
      return;
    }
    const age = (since: number) => {
      const seconds = Math.round((Date.now() - since) / 1000);
      return seconds < 120 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
    };
    if (live.lost !== null) {
      this.sidebar.showLive(`Connection to ${live.url} lost ${age(live.lost)} ago (${live.why}). ` +
        "What is shown is as it was then; trying again.", true);
    } else if (live.announced === null) {
      this.sidebar.showLive(this.description?.live ?
        `The UT node at ${live.url} has no dataset open. What is shown was closed ${age(live.changed)} ago.` :
        `Connected to ${live.url}. The UT node has no dataset open: waiting for its first accepted frame.`,
      this.description?.live === true);
    } else if (Date.now() - live.changed > QUIET_MS) {
      this.sidebar.showLive(`Following ${live.url}: ${live.announced.revision} frames, none new for ` +
        `${age(live.changed)}.`, true);
    } else {
      this.sidebar.showLive(`Following ${live.url}: ${live.announced.revision} frames.`);
    }
  }

  private async reload(): Promise<void> {
    if (this.description === null || this.live !== null) {
      return;  // a dataset followed live keeps itself up to date
    }
    try {
      // The same view and cursor, when the file read again still has them.
      this.show(await this.host.openPath(this.description.path), this.view, this.cursor);
    } catch (error) {
      this.fail(error);
    }
  }

  /** Shows a dataset just opened: its first map, as that map was painted, unless a view is given. */
  private show(description: DatasetDescription, keepView: View | null = null, keepCursor: Cursor | null = null): void {
    this.description = description;
    this.clearProblems();
    this.layout.showCharts();
    this.layout.setName(description.live && this.live ? this.live.url :
      description.path.split(/[\\/]/).pop() ?? description.path);
    this.sidebar.showDataset(description);
    const kept = keepView && description.maps.find((map) => map.id === keepView.mapId &&
      keepView.painting < map.paintings.length) ? keepView : null;
    const map = description.maps[0];
    if (kept === null && map === undefined) {
      this.generation++;
      this.view = null;
      this.cells = null;
      this.info = null;
      this.cursor = null;
      this.sidebar.showView(description, null);
      this.sidebar.showCursor([]);
      this.sidebar.showRepeats(null, null, null);
      for (const pane of [this.planPane, this.indexPane, this.scanPane, this.framePane]) {
        pane.setImage(null, null, null, "This dataset has no maps.");
      }
      this.setAscans(null, 0, "");
      this.miniMap.setMap(null);
      this.materialPane.setMap(null, null, NO_VALUE, MISSED);
      this.materialPane.setMessage("This dataset has no maps.");
      this.volumePane.clear();
      this.volumePane.setMessage("This dataset has no maps.");
      return;
    }
    this.cursor = kept ? keepCursor : null;
    if (kept !== null) {
      this.setView(kept, false);  // the file read again: the camera stays where the user put it
      return;
    }
    const painting = map.paintings.length - 1;
    const definition = map.paintings[painting].definition;
    this.setView({ mapId: map.id, painting, valueMode: definition.value_mode, policy: definition.policy }, true);
  }

  // -- the view ----------------------------------------------------------------------------------
  private setView(view: View, resetCamera: boolean): void {
    this.loading = this.loadView(view, resetCamera).catch((error) => this.fail(error));
  }

  private async loadView(view: View, resetCamera: boolean): Promise<void> {
    const generation = ++this.generation;
    const newGrid = view.mapId !== this.view?.mapId || view.painting !== this.view?.painting;
    this.view = view;
    this.cells = null;
    this.info = null;
    this.hits = null;
    this.frame = null;
    this.frameRequest++;
    this.indexSlice = null;
    this.scanSlice = null;
    this.volumeLoaded = false;
    this.fetched = { cell: "", i: "", j: "" };
    this.sidebar.showView(this.description, view);
    this.sidebar.showMapScale(view.valueMode, this.scales.map[view.valueMode]);

    const cells = await this.host.call("getMap", view);
    if (generation !== this.generation) {
      return;
    }
    const info = await this.host.call("getVolumeInfo", view);
    if (generation !== this.generation) {
      return;
    }
    this.cells = cells;
    this.info = info;
    this.revision = cells.revision;
    const definition = cells.definition;
    if (this.cursor === null || newGrid || this.cursor.i >= definition.x_size || this.cursor.j >= definition.y_size) {
      this.cursor = { i: Math.floor(definition.x_size / 2), j: Math.floor(definition.y_size / 2), depth: null };
    }
    if (info.axis === null) {
      this.cursor.depth = null;
    } else if (this.cursor.depth === null) {
      this.cursor.depth = info.axis.origin + Math.floor(info.axis.size / 2) * info.axis.spacing;
    }
    this.paintPlan();
    if (!info.available) {
      const none = this.emptyMap() ?? "This view has no volume: none of its cells has a waveform.";
      this.volumePane.clear();
      this.volumePane.setNote("");
      this.volumePane.setMessage(this.volumePane.unavailable || none);
      this.indexPane.setImage(null, null, null, none);
      this.scanPane.setImage(null, null, null, none);
    } else {
      this.indexPane.setImage(null, null, null, "Putting the volume together...");
      this.scanPane.setImage(null, null, null, "Putting the volume together...");
    }
    await this.refreshCursor();
    this.cameraReset = this.cameraReset || resetCamera;
    if (this.wantsVolume()) {
      await this.loadVolume(generation);
    } else if (info.available) {
      // Nothing shows the volume: the last view's is not left to be taken for this one's.
      this.volumePane.clear();
    }
    if (this.description?.live) {
      // Frames committed while this was loading are caught up with from the revision the map had.
      setTimeout(() => void this.follow(), 0);
    }
  }

  /** Fetches again the scan positions given of the volume on screen, as runs. False when the view has changed. */
  private async fetchColumns(generation: number, columns: Set<number>): Promise<boolean> {
    const { info, view } = this;
    if (info === null || view === null) {
      return false;
    }
    const level = this.volumeLevel;
    const size = info.levels[level];
    const coarse = [...new Set([...columns].map((column) => column >> level))].sort((a, b) => a - b);
    for (let n = 0; n < coarse.length;) {
      let end = n + 1;
      while (end < coarse.length && coarse[end] === coarse[end - 1] + 1) {
        end++;
      }
      const block = await this.host.call("getVolumeBlock", view, level, [coarse[n], coarse[end - 1] + 1],
        [0, size.ySize]);
      if (generation !== this.generation) {
        return false;
      }
      this.volumePane.write(block);
      n = end;
    }
    this.volumePane.upload();
    return true;
  }

  /** Whether anything on screen shows the amplitude volume: it is fetched only then. */
  private wantsVolume(): boolean {
    return (this.layout.tab === "three" && this.threeMode === "volume") || this.planMode.value === "depth";
  }

  /** Fetches the amplitude volume when something has come to show it and it is not there yet. */
  private ensureVolume(): void {
    if (this.wantsVolume() && !this.volumeLoaded && !this.volumeLoading && this.info?.available) {
      void this.loadVolume(this.generation).catch((error) => this.fail(error));
    }
  }

  /** Shows one of the two 3D views. */
  private setThreeMode(mode: "volume" | "material"): void {
    this.threeMode = mode;
    for (const [name, button] of Object.entries(this.threeButtons)) {
      button.setAttribute("aria-pressed", String(name === mode));
    }
    this.volumePane.element.classList.toggle("hidden", mode !== "volume");
    this.materialPane.element.classList.toggle("hidden", mode !== "material");
    this.screenChanged();
  }

  /** Other charts are on screen: another tab, or the other 3D view. */
  private screenChanged(): void {
    this.materialPane.setShown(this.layout.tab === "three" && this.threeMode === "material");
    this.volumePane.draw();
    this.ensureVolume();
    this.sidebar.showSettings(this.layout.settingsInUse());
  }

  /** Both A-scan panes show the same frame and beam. */
  private setAscans(frame: FrameData | null, beam: number, message = ""): void {
    this.ascanPane.setFrame(frame, beam, message);
    this.frameAscanPane.setFrame(frame, beam, message);
  }

  /** Keeps the cursor's A-scan on the depths the B-scan above it shows, so that the two line up. */
  private alignAscan(): void {
    const axis = this.info?.axis;
    this.ascanPane.setDepthWindow(axis ? {
      low: axis.origin + (this.linkDepth.low * axis.size - 0.5) * axis.spacing,
      high: axis.origin + (this.linkDepth.high * axis.size - 0.5) * axis.spacing,
    } : null);
  }

  /** Fills the 3D view block by block, at the finest detail level the graphics card takes. */
  private async loadVolume(generation: number): Promise<void> {
    const { info, view, cells } = this;
    if (info === null || view === null || cells === null || !info.available || info.axis === null) {
      return;
    }
    const resetCamera = this.cameraReset;
    this.cameraReset = false;
    const since = this.revision;
    this.volumeLoading = true;
    try {
      await this.fetchVolume(generation, resetCamera);
      // What frames hit while it was coming is fetched again, as it would have been had it been there.
      if (this.volumeLoaded && this.description?.live && generation === this.generation && this.revision > since) {
        const changes = await this.host.call("getChanges", view, since);
        const ySize = cells.definition.y_size;
        await this.fetchColumns(generation, new Set([...changes.cells].map((cell) => Math.floor(cell / ySize))));
      }
    } finally {
      this.volumeLoading = false;
    }
  }

  private async fetchVolume(generation: number, resetCamera: boolean): Promise<void> {
    const { info, view, cells } = this;
    if (info === null || view === null || cells === null || !info.available || info.axis === null) {
      return;
    }
    if (this.volumePane.unavailable) {
      this.volumePane.setMessage(this.volumePane.unavailable);
      return;
    }
    const limit = this.volumePane.maximumSize;
    const level = info.levels.findIndex((size) => size.xSize <= limit && size.ySize <= limit && size.samples <= limit &&
      size.xSize * size.ySize * size.samples <= TEXTURE_BUDGET_BYTES);
    if (level < 0) {
      this.volumePane.clear();
      this.volumePane.setMessage("This volume is too large for this computer's graphics at every detail level.");
      return;
    }
    const size = info.levels[level];
    const full = info.levels[0];
    const bytes = (of: LevelSize) => of.xSize * of.ySize * of.samples;
    const note = (shown: number, refining: boolean) => {
      const at = info.levels[shown];
      this.volumePane.setNote(`${at.xSize} x ${at.ySize} x ${at.samples}` +
        (shown === 0 ? "" : `, detail level ${shown} of ${full.xSize} x ${full.ySize} x ${full.samples}`) +
        (refining ? ", finer detail on its way" : shown === 0 ? "" : ": too large to draw in full"));
    };
    /** Fetches a whole level in blocks, drawing them as they come unless the level is loaded behind another. */
    const fetch = async (of: number, behind: boolean): Promise<boolean> => {
      const at = info.levels[of];
      const step = Math.max(1, Math.floor(BLOCK_BYTES / (at.ySize * at.samples)));
      let uploaded = performance.now();
      for (let x = 0; x < at.xSize; x += step) {
        const block = await this.host.call("getVolumeBlock", view, of, [x, Math.min(at.xSize, x + step)], [0, at.ySize]);
        if (generation !== this.generation) {
          return false;
        }
        this.volumePane.write(block);
        if (!behind) {
          this.volumePane.setMessage(x + step < at.xSize ?
            `Loading the volume: ${Math.round((x + step) / at.xSize * 100)} %` : "");
          if (performance.now() - uploaded > 250) {
            this.volumePane.upload();
            uploaded = performance.now();
          }
        }
      }
      return true;
    };

    // A large level takes a while to come: a small coarse one is drawn first, and stays on screen
    // until the level wanted is complete.
    const quick = bytes(size) <= QUICK_BYTES ? level :
      info.levels.findIndex((of, number) => number > level && bytes(of) <= QUICK_BYTES);
    this.volumeLoaded = false;
    this.volumeLevel = quick;
    this.volumePane.begin(info.levels[quick], this.volumeFrame(), resetCamera);
    note(quick, quick !== level);
    this.paintCursor();
    if (!await fetch(quick, false)) {
      return;
    }
    this.volumePane.upload();
    this.volumePane.setMessage("");
    if (quick !== level) {
      this.volumePane.prepare(size);
      if (!await fetch(level, true)) {
        return;
      }
      this.volumePane.present();
      this.volumeLevel = level;
      note(level, false);
      this.paintCursor();
    }
    this.volumeLoaded = true;
    if (this.planMode.value === "depth") {
      this.paintPlan();
    }
  }

  /** Where the volume sits in millimetres. A depth axis in time is turned into distance with the sound velocity. */
  private volumeFrame(): VolumeFrame {
    const definition = this.cells!.definition;
    const axis = this.info!.axis!;
    const toMm = depthFactor(axis.unit, this.info!.velocityMS);
    return {
      scanLow: definition.x_origin_mm - definition.x_spacing_mm / 2,
      scanHigh: definition.x_origin_mm + (definition.x_size - 0.5) * definition.x_spacing_mm,
      indexLow: definition.y_origin_mm - definition.y_spacing_mm / 2,
      indexHigh: definition.y_origin_mm + (definition.y_size - 0.5) * definition.y_spacing_mm,
      depthLow: (axis.origin - axis.spacing / 2) * toMm,
      depthHigh: (axis.origin + (axis.size - 0.5) * axis.spacing) * toMm,
    };
  }

  // -- the cursor --------------------------------------------------------------------------------
  private moveCursor(changes: Partial<Cursor>): void {
    if (this.cursor === null || this.cells === null) {
      return;
    }
    const definition = this.cells.definition;
    const next = { ...this.cursor, ...changes };
    next.i = Math.max(0, Math.min(definition.x_size - 1, next.i));
    next.j = Math.max(0, Math.min(definition.y_size - 1, next.j));
    const axis = this.depthSamples();
    if (axis && next.depth !== null) {
      next.depth = axis.origin + sampleOn(axis, next.depth) * axis.spacing;
    }
    const moved = next.i !== this.cursor.i || next.j !== this.cursor.j;
    this.cursor = next;
    if (moved) {
      void this.refreshCursor().catch((error) => this.fail(error));
    } else {
      this.paintCursor();
      if (this.planMode.value === "depth") {
        this.paintPlan();
      }
    }
  }

  /** Brings everything that depends on the cursor's cell up to date; moves made meanwhile are taken together. */
  private async refreshCursor(): Promise<void> {
    if (this.cursorBusy) {
      this.cursorAgain = true;
      return;
    }
    this.cursorBusy = true;
    try {
      do {
        this.cursorAgain = false;
        await this.loadCursor();
      } while (this.cursorAgain);
    } finally {
      this.cursorBusy = false;
    }
  }

  private async loadCursor(): Promise<void> {
    const generation = this.generation;
    const { view, cells, cursor, info } = this;
    if (view === null || cells === null || cursor === null) {
      return;
    }
    const { i, j } = cursor;
    const definition = cells.definition;
    this.paintCursor();

    if (this.fetched.cell !== `${generation}/${i}/${j}`) {
      const hits = await this.host.call("getFramesAt", view, i * definition.y_size + j);
      if (generation !== this.generation) {
        return;
      }
      this.fetched.cell = `${generation}/${i}/${j}`;
      this.hits = hits;
      this.selectedHit = (hits.find((hit) => hit.owner) ?? hits[0])?.hit ?? null;
      this.sidebar.showRepeats(hits, this.selectedHit, this.description?.firstStampNs ?? null);
      if (hits.length === 0 && this.emptyMap() !== null && (this.description?.frames ?? 0) > 0) {
        // Nothing landed anywhere in this map: the frames are still there to be looked at.
        await this.showFrame(this.frame?.frame ?? 0, null);
      } else {
        await this.loadFrame();
      }
    }
    if (info?.available) {
      if (this.fetched.i !== `${generation}/${i}`) {
        const block = await this.host.call("getVolumeBlock", view, 0, [i, i + 1], [0, definition.y_size]);
        if (generation !== this.generation) {
          return;
        }
        this.fetched.i = `${generation}/${i}`;
        this.indexSlice = block;
        this.paintIndexSlice();
      }
      if (this.fetched.j !== `${generation}/${j}`) {
        const block = await this.host.call("getVolumeBlock", view, 0, [0, definition.x_size], [j, j + 1]);
        if (generation !== this.generation) {
          return;
        }
        this.fetched.j = `${generation}/${j}`;
        this.scanSlice = block;
        this.paintScanSlice();
      }
      // The slices needed the whole volume put together; that is done now.
      this.volumePane.setMessage(this.volumePane.unavailable);
    }
    this.paintCursor();
  }

  /** The frame of the selected repeat. */
  private async loadFrame(): Promise<void> {
    const hit = this.hits?.find((candidate) => candidate.hit === this.selectedHit);
    await this.showFrame(hit?.frame ?? null, hit?.beam ?? null);
  }

  /** Shows one frame of the dataset, with the beam given or the one already chosen; null for none. */
  private async showFrame(number: number | null, beam: number | null): Promise<void> {
    const request = ++this.frameRequest;
    if (number === null) {
      this.frame = null;
      this.paintFrame();
      return;
    }
    const frame = await this.host.call("getBScan", number);
    if (request !== this.frameRequest) {
      return;
    }
    this.frame = frame;
    this.beam = beam ?? this.beam;
    this.paintFrame();
  }

  /** The user asked for a frame by its number. It is marked among the repeats when it is one of them. */
  private browse(number: number): void {
    const frames = this.description?.frames ?? 0;
    if (frames === 0 || !Number.isFinite(number)) {
      this.paintFrame();  // puts the number shown back to the frame on screen
      return;
    }
    const frame = Math.max(0, Math.min(frames - 1, Math.round(number)));
    this.selectedHit = this.hits?.find((hit) => hit.frame === frame)?.hit ?? null;
    this.sidebar.showRepeats(this.hits, this.selectedHit, this.description?.firstStampNs ?? null);
    void this.showFrame(frame, null).catch((error) => this.fail(error));
  }

  /** Why the map has nothing in it, when no beam has landed in any of its cells; null when some have. */
  private emptyMap(): string | null {
    const { cells, description } = this;
    if (cells === null || description === null || cells.count.some((count) => count > 0) ||
      cells.ownerHit.some((hit) => hit >= 0) || cells.coverage.some((flags) => flags !== 0)) {
      return null;  // also a map with nothing but missed cells is drawn: they are what there is to see
    }
    const map = description.maps.find((candidate) => candidate.id === cells.definition.id);
    if ((map?.paintings[this.view?.painting ?? 0]?.hits ?? 0) > 0) {
      return "Nothing in this map has a measurement: every beam that landed in it was without coupling.";
    }
    const frames = description.frames;
    return frames === 0 ? "This dataset has no frames." :
      description.positionedFrames === 0 ?
        `This map is empty: none of the dataset's ${frames} frames has a position, so none was painted into a map. ` +
        "The frames are stored; step through them in the Frame B-scan pane." :
        `This map is empty: none of the dataset's ${frames} frames landed in it.`;
  }

  /** The sample axis the cursor's depth is on: the volume's, or without a volume the frame's on screen. */
  private depthSamples(): SampleAxis | null {
    return this.info?.axis ?? this.frame?.config.sample_axis ?? null;
  }

  // -- painting ----------------------------------------------------------------------------------
  private paintPlan(): void {
    const { cells, view, info } = this;
    if (cells === null || view === null) {
      return;
    }
    const definition = cells.definition;
    const xAxis: Axis = { label: "scan (x)", unit: "mm", origin: definition.x_origin_mm,
      spacing: definition.x_spacing_mm, size: definition.x_size };
    const yAxis: Axis = { label: "index (y)", unit: "mm", origin: definition.y_origin_mm,
      spacing: definition.y_spacing_mm, size: definition.y_size };
    const name = definition.label || definition.id;

    const scale = this.scales.map[view.valueMode];
    const units = VALUE_UNITS[view.valueMode];
    const values = view.valueMode === 0 ? cells.thicknessMm : view.valueMode === 1 ? cells.amplitude : cells.tofS;
    const bands = bandCount(scale);
    const palette = [...Array(bands).keys()].map((band) => bandColour(band, bands));
    // The cells the probe has been over that hold no measurement, and the columns they are in.
    const missed = new Uint8Array(cells.state.length);
    const columns = new Set<number>();
    let missedCells = 0;
    for (let cell = 0; cell < missed.length; cell++) {
      if (isMissed(cells.coverage[cell], cells.state[cell])) {
        missed[cell] = 1;
        missedCells++;
        columns.add(Math.floor(cell / definition.y_size));
      }
    }
    // A cell nothing measured stays clear; one with only unusable echoes is grey; a missed one stands out.
    const image = mapRaster(values, cells.state, definition.x_size, definition.y_size, view.valueMode,
      (value) => palette[bandOf(scale, value * units.factor)], NO_VALUE, missed, MISSED);
    // The small C-scan and the material show the map's values, whatever the C-scan pane is set to.
    this.miniMap.setMap(image, (definition.y_size * definition.y_spacing_mm) / (definition.x_size * definition.x_spacing_mm));
    this.materialPane.setMap(cells, (cell) => palette[bandOf(scale, values[cell] * units.factor)], NO_VALUE, MISSED);

    if (this.planMode.value === "depth") {
      const axis = info?.axis ?? null;
      const sample = axis && this.cursor?.depth !== null && this.cursor ? sampleOn(axis, this.cursor.depth!) : -1;
      const slice = this.volumeLoaded ? this.volumePane.depthSlice(sample >> this.volumeLevel) : null;
      this.planPane.setLegend(this.waveformLegend());
      if (slice === null || axis === null) {
        this.planPane.setTitle(`C-scan: ${name}, amplitude at the cursor depth`);
        this.planPane.setNote("");
        this.planPane.setImage(null, null, null, info?.available ? "Loading the volume..." :
          this.emptyMap() ?? "This view has no volume: none of its cells has a waveform.");
        return;
      }
      const factor = 2 ** this.volumeLevel;
      const image = amplitudeRaster(slice.values, slice.level.xSize, slice.level.ySize, slice.filled, true,
        waveformColours(this.scales.waveform));
      this.planPane.setTitle(`C-scan: ${name}, amplitude at ${fmt(this.cursor!.depth!, 2)} ${axis.unit}`);
      this.planPane.setNote(this.volumeLevel === 0 ? "" : `detail level ${this.volumeLevel}`);
      this.planPane.setImage(image,
        { ...xAxis, origin: xAxis.origin + (factor - 1) / 2 * xAxis.spacing, spacing: xAxis.spacing * factor,
          size: slice.level.xSize },
        { ...yAxis, origin: yAxis.origin + (factor - 1) / 2 * yAxis.spacing, spacing: yAxis.spacing * factor,
          size: slice.level.ySize });
      this.paintCursor();
      return;
    }

    this.planPane.setTitle(`C-scan: ${name}`);
    this.planPane.setNote(`${units.label.toLowerCase()}, ${POLICY_NAMES[view.policy]}`, missedCells === 0 ? "" :
      `${missedCells} missed at ${columns.size} position${columns.size === 1 ? "" : "s"} (pink)`);
    this.planPane.setLegend({
      unit: units.unit, low: scale.low, high: scale.high,
      colourAt: (fraction) => palette[bandOf(scale, scale.low + fraction * (scale.high - scale.low))],
      marks: [...Array(bands + 1).keys()].map((band) => Math.min(scale.high, scale.low + band * scale.step)),
    });
    // An empty map says why it is empty, where a blank grid would only look broken.
    const empty = this.emptyMap();
    this.planPane.setImage(empty === null ? image : null, xAxis, yAxis, empty ?? "");
    this.paintCursor();
  }

  private waveformLegend(): Legend {
    const scale = this.scales.waveform;
    return { unit: "%", low: scale.low, high: scale.high, colourAt: (fraction) => rampColour(fraction),
      marks: ticks(scale.low, scale.high, 5) };
  }

  private depthAxis(): Axis {
    const axis = this.info!.axis!;
    return { label: "depth", unit: axis.unit, origin: axis.origin, spacing: axis.spacing, size: axis.size };
  }

  private paintIndexSlice(): void {
    const { indexSlice: slice, cells, cursor } = this;
    if (slice === null || cells === null || cursor === null) {
      return;
    }
    const definition = cells.definition;
    this.indexPane.setTitle("B-scan: index x depth");
    this.indexPane.setNote(`at scan ${fmt(definition.x_origin_mm + slice.xRange[0] * definition.x_spacing_mm, 2)} mm`);
    // Drawn on its side: depth across, and the index axis down the screen beside the C-scan's.
    this.indexPane.setImage(transposed(amplitudeRaster(slice.values, slice.filled.length, slice.samples, slice.filled,
      false, waveformColours(this.scales.waveform))), this.depthAxis(),
      { label: "index (y)", unit: "mm", origin: definition.y_origin_mm, spacing: definition.y_spacing_mm,
        size: definition.y_size });
  }

  private paintScanSlice(): void {
    const { scanSlice: slice, cells, cursor } = this;
    if (slice === null || cells === null || cursor === null) {
      return;
    }
    const definition = cells.definition;
    this.scanPane.setTitle("B-scan: scan x depth");
    this.scanPane.setNote(`at index ${fmt(definition.y_origin_mm + slice.yRange[0] * definition.y_spacing_mm, 2)} mm, ` +
      "each cell's owner");
    this.scanPane.setLegend(this.waveformLegend());
    this.scanPane.setImage(amplitudeRaster(slice.values, slice.filled.length, slice.samples, slice.filled, false,
      waveformColours(this.scales.waveform)),
      { label: "scan (x)", unit: "mm", origin: definition.x_origin_mm, spacing: definition.x_spacing_mm,
        size: definition.x_size }, this.depthAxis());
  }

  private paintFrame(): void {
    const frame = this.frame;
    const frames = this.description?.frames ?? 0;
    this.frameNumber.max = String(Math.max(0, frames - 1));
    this.frameNumber.value = frame === null ? "" : String(frame.frame);
    this.frameTotal.textContent = frames === 0 ? "" : `of 0 to ${frames - 1}`;
    if (frame === null) {
      this.framePane.setTitle("Frame B-scan");
      this.framePane.setNote("");
      this.framePane.setImage(null, null, null, this.hits?.length === 0 ?
        "No beam has landed in this cell. Any frame can be shown by its number, above." : "");
      this.setAscans(null, 0, "");
      return;
    }
    this.framePane.setTitle("Frame B-scan");
    this.framePane.setNote(((frame.flags & HAS_POSITION) !== 0 ?
      `at scan ${fmt(frame.scanMm, 2)}, index ${fmt(frame.indexMm, 2)} mm` : "no position") +
      `, ${frame.deviceNode}:${frame.probeId}, ${stampText(frame.stampNs)}, ` +
      `${TRIGGER_MODE_NAMES[frame.triggerMode] ?? "unknown"} trigger` + (frame.label ? `, "${frame.label}"` : ""));
    const axis = frame.config.sample_axis;
    if (frame.waveforms === null || axis === undefined) {
      const why = (frame.flags & NO_WAVEFORMS) !== 0 ? `Frame ${frame.frame} has no waveforms: its B-scan did not arrive.` :
        `Frame ${frame.frame} has no waveforms: its stream stores gate results only.`;
      this.framePane.setImage(null, null, null, why);
      this.setAscans(null, 0, why);
      return;
    }
    const beams = frame.config.beams.length;
    this.beam = Math.min(this.beam, beams - 1);
    const rectified = new Uint8Array(frame.waveforms.length);
    for (let n = 0; n < rectified.length; n++) {
      rectified[n] = rectify(frame.waveforms[n]);
    }
    this.framePane.setLegend(this.waveformLegend());
    this.framePane.setImage(amplitudeRaster(rectified, beams, axis.size, null, false,
      waveformColours(this.scales.waveform)), beamAxis(frame),
      { label: "depth", unit: axis.unit, origin: axis.origin, spacing: axis.spacing, size: axis.size });
    this.setAscans(frame, this.beam);
    this.paintCursor();
  }

  /** Puts the cursor's lines in every pane, and its values in the sidebar. */
  private paintCursor(): void {
    const { cursor, cells, info } = this;
    if (cursor === null || cells === null) {
      return;
    }
    const definition = cells.definition;
    const axis = info?.axis ?? null;
    const sample = axis !== null && cursor.depth !== null ? sampleOn(axis, cursor.depth) : null;
    const coarse = this.planMode.value === "depth" ? 2 ** this.volumeLevel : 1;
    this.planPane.setCursor(Math.floor(cursor.i / coarse), Math.floor(cursor.j / coarse));
    this.indexPane.setCursor(sample, cursor.j);
    this.scanPane.setCursor(cursor.i, sample);
    const frameAxis = this.frame?.config.sample_axis;
    const frameSample = frameAxis && cursor.depth !== null ? sampleOn(frameAxis, cursor.depth) : null;
    this.framePane.setCursor(this.frame ? this.beam : null, frameSample);
    this.ascanPane.setCursor(frameSample);
    this.frameAscanPane.setCursor(frameSample);
    this.alignAscan();
    this.miniMap.setCursor(cursor.i, cursor.j);
    this.materialPane.setCursor({ i: cursor.i, j: cursor.j });
    this.volumePane.setCursor(axis === null || sample === null ? null : {
      scan: (cursor.i + 0.5) / definition.x_size,
      index: (cursor.j + 0.5) / definition.y_size,
      depth: (sample + 0.5) / axis.size,
    });

    const cell = cursor.i * definition.y_size + cursor.j;
    const state = cells.state[cell];
    const known = this.hits !== null && this.fetched.cell === `${this.generation}/${cursor.i}/${cursor.j}`;
    const rows: Array<[string, string]> = [
      ["Cell", `scan ${cursor.i}, index ${cursor.j} (${fmt(definition.x_origin_mm + cursor.i * definition.x_spacing_mm, 2)}, ` +
        `${fmt(definition.y_origin_mm + cursor.j * definition.y_spacing_mm, 2)} mm)`],
      ["Value", state === VALID ? `${fmt(cells.thicknessMm[cell], 3)} mm, ${fmt(cells.amplitude[cell], 1)} %, ` +
        `${fmt(cells.tofS[cell] * 1e6, 3)} µs` : unmeasured(cells.coverage[cell], state)],
      ["Hits", (known ? `${this.hits!.length}, ` : "") + `${cells.count[cell]} with a measurement`],
      ["Owner", cells.ownerFrame[cell] >= 0 ? `frame ${cells.ownerFrame[cell]}, beam ${cells.ownerBeam[cell]}` : "none"],
    ];
    if (axis !== null && cursor.depth !== null && sample !== null) {
      const slice = this.indexSlice;
      const here = slice !== null && slice.xRange[0] === cursor.i && slice.filled[cursor.j] ?
        `, ${fmt(slice.values[cursor.j * slice.samples + sample] * 100 / 255, 1)} %` : "";
      rows.push(["Depth", `${fmt(cursor.depth, 2)} ${axis.unit}${here}`]);
    } else if (frameAxis && cursor.depth !== null) {
      rows.push(["Depth", `${fmt(cursor.depth, 2)} ${frameAxis.unit}`]);
    }
    this.sidebar.showCursor(rows);
  }

  private applyWaveformScale(): void {
    this.volumePane.setScale(this.scales.waveform.low, this.scales.waveform.high);
    this.sidebar.showWaveformScale(this.scales.waveform);
    this.paintIndexSlice();
    this.paintScanSlice();
    if (this.frame !== null) {
      this.paintFrame();
    }
    if (this.planMode.value === "depth") {
      this.paintPlan();
    }
  }

  // -- readouts ----------------------------------------------------------------------------------
  private depthOfSample(sample: number): number | null {
    const axis = this.info?.axis;
    return axis ? axis.origin + sample * axis.spacing : null;
  }

  private planReadout(column: number, row: number): string {
    const { cells, view } = this;
    if (cells === null || view === null || this.planMode.value === "depth") {
      return "";
    }
    const definition = cells.definition;
    const cell = column * definition.y_size + row;
    const units = VALUE_UNITS[view.valueMode];
    const values = view.valueMode === 0 ? cells.thicknessMm : view.valueMode === 1 ? cells.amplitude : cells.tofS;
    const place = `scan ${fmt(definition.x_origin_mm + column * definition.x_spacing_mm, 2)}, ` +
      `index ${fmt(definition.y_origin_mm + row * definition.y_spacing_mm, 2)} mm`;
    const state = cells.state[cell];
    return state === VALID ? `${place}: ${fmt(values[cell] * units.factor, 3)} ${units.unit}` :
      `${place}: ${unmeasured(cells.coverage[cell], state)}`;
  }

  private sliceReadout(slice: VolumeBlock | null, column: number, row: number, across: "index" | "scan"): string {
    const axis = this.info?.axis;
    const definition = this.cells?.definition;
    if (slice === null || !axis || !definition) {
      return "";
    }
    const position = across === "index" ? definition.y_origin_mm + column * definition.y_spacing_mm :
      definition.x_origin_mm + column * definition.x_spacing_mm;
    const place = `${across} ${fmt(position, 2)} mm, depth ${fmt(axis.origin + row * axis.spacing, 2)} ${axis.unit}`;
    return slice.filled[column] ? `${place}: ${fmt(slice.values[column * slice.samples + row] * 100 / 255, 1)} %` :
      `${place}: no A-scan`;
  }

  // -- keys --------------------------------------------------------------------------------------
  private key(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null;
    if (this.cursor === null || (target && ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName))) {
      return;
    }
    const axis = this.depthSamples();
    const depthStep = axis && this.cursor.depth !== null ? axis.spacing : 0;
    const moves: Record<string, Partial<Cursor>> = {
      ArrowLeft: { i: this.cursor.i - 1 },
      ArrowRight: { i: this.cursor.i + 1 },
      ArrowUp: { j: this.cursor.j - 1 },
      ArrowDown: { j: this.cursor.j + 1 },
      PageUp: { depth: (this.cursor.depth ?? 0) - depthStep },
      PageDown: { depth: (this.cursor.depth ?? 0) + depthStep },
    };
    const move = moves[event.key];
    if (move !== undefined && (!("depth" in move) || depthStep !== 0)) {
      event.preventDefault();
      this.moveCursor(move);
    }
  }

  // -- problems ----------------------------------------------------------------------------------
  /** Says what went wrong, and keeps saying it until the user dismisses it or opens a dataset. */
  private fail(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.problems.push(message);
    const dismiss = el("button", {}, "Dismiss");
    dismiss.addEventListener("click", () => this.clearProblems());
    this.status.replaceChildren(el("span", {}, this.problems.length === 1 ? message :
      `${message} (and ${this.problems.length - 1} earlier)`), dismiss);
  }

  private clearProblems(): void {
    this.problems.length = 0;
    this.status.replaceChildren();
  }

  /**
   * For the check: once the node has gone quiet, the map and the volume kept up to date from its
   * announcements must be exactly what a whole fetch gives.
   */
  private async verifyFollowed(): Promise<unknown> {
    // Wait for the revision announced to stand still, and for what is on screen to have reached it.
    for (let quiet = 0, last = -1; quiet < 10;) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const announced = this.live?.announced?.revision ?? -1;
      const settled = announced === last && announced === this.revision && !this.following && !this.cursorBusy;
      quiet = settled ? quiet + 1 : 0;
      last = announced;
    }
    await this.loading;
    const { view, cells } = this;
    if (view === null || cells === null) {
      return { failed: "no view is shown" };
    }
    const whole = await this.host.call("getMap", view);
    const result: Record<string, unknown> = {
      dataset: this.description?.datasetId,
      revision: this.revision,
      fetchedAt: whole.revision,
      owned: whole.ownerHit.filter((hit) => hit >= 0).length,
      cells: same(cells.thicknessMm, whole.thicknessMm) && same(cells.amplitude, whole.amplitude) &&
        same(cells.tofS, whole.tofS) && same(cells.state, whole.state) && same(cells.count, whole.count) &&
        same(cells.coverage, whole.coverage) &&
        same(cells.ownerHit, whole.ownerHit) && same(cells.ownerFrame, whole.ownerFrame) &&
        same(cells.ownerBeam, whole.ownerBeam),
    };
    const held = this.volumePane.contents();
    if (held !== null && this.info?.available) {
      const block = await this.host.call("getVolumeBlock", view, this.volumeLevel, [0, held.level.xSize],
        [0, held.level.ySize]);
      result.level = this.volumeLevel;
      result.filled = block.filled.reduce((sum, flag) => sum + flag, 0);
      result.volume = same(held.values, block.values) && same(held.filled, block.filled);
    }
    const cursor = this.cursor;
    if (cursor !== null && this.indexSlice !== null && this.info?.available) {
      const slice = await this.host.call("getVolumeBlock", view, 0, [cursor.i, cursor.i + 1],
        [0, cells.definition.y_size]);
      result.slice = same(this.indexSlice.values, slice.values) && same(this.indexSlice.filled, slice.filled);
    }
    return result;
  }

  // -- the automated check -----------------------------------------------------------------------
  /** Applies settings as a user would, waits for the result and has a picture taken of it. */
  private async check(picture: string, settings: Record<string, string>): Promise<void> {
    try {
      this.layout.reset();
      await this.loading;
      if (this.view !== null && this.description !== null) {
        const view = { ...this.view };
        const map = this.description.maps.find((candidate) => candidate.id === settings.map);
        if (map !== undefined) {
          // As choosing the map in the sidebar does: its current painting, as it was painted.
          const definition = map.paintings[map.paintings.length - 1].definition;
          Object.assign(view, { mapId: map.id, painting: map.paintings.length - 1, valueMode: definition.value_mode,
            policy: definition.policy });
        }
        for (const key of ["painting", "valueMode", "policy"] as const) {
          if (settings[key] !== undefined) {
            view[key] = Number(settings[key]);
          }
        }
        if (JSON.stringify(view) !== JSON.stringify(this.view)) {
          this.setView(view, view.mapId !== this.view.mapId);
          await this.loading;
        }
      }
      // The layout, as its buttons set it: panels=none|settings|cursor|both, tab=scan|three|frames,
      // three=material|volume (material when not given), max=index|plan|ascan|scan, proportions=true.
      this.maximiser.fill(null);
      this.setThreeMode(settings.three === "volume" ? "volume" : "material");
      if (settings.panels !== undefined) {
        this.layout.open({ settings: ["settings", "both"].includes(settings.panels),
          cursor: ["cursor", "both"].includes(settings.panels) });
      }
      if (settings.tab !== undefined) {
        this.layout.show(settings.tab);
      }
      if (settings.max !== undefined) {
        this.maximiser.fill(settings.max);
      }
      if (settings.proportions !== undefined) {
        this.proportions.checked = settings.proportions === "true";
        this.proportions.dispatchEvent(new Event("change"));
      }
      // The material cut as its sliders would: crop=X0:X1:Y0:Y1 in cells (empty for no change), surface=false.
      if (settings.crop !== undefined || settings.surface !== undefined) {
        const [x0, x1, y0, y1] = (settings.crop ?? ":::").split(":");
        const crop: Record<string, number> = {};
        for (const [name, value] of Object.entries({ x0, x1, y0, y1 })) {
          if (value !== undefined && value !== "") {
            crop[name] = Number(value);
          }
        }
        this.materialPane.cut(crop, settings.surface === undefined ? undefined : settings.surface === "true");
      }
      // `zoom=N` presses each chart's zoom-in button N times.
      for (let press = 0; press < Number(settings.zoom ?? 0); press++) {
        for (const pane of [this.planPane, this.indexPane, this.scanPane, this.framePane]) {
          pane.zoomBy(1 / 1.5);
        }
        this.volumePane.zoomBy(1 / 1.25);
        this.materialPane.zoomBy(1 / 1.25);
      }
      if (settings.plan !== undefined) {
        this.planMode.value = settings.plan;
        this.paintPlan();
        this.ensureVolume();
      }
      if (settings.mode !== undefined || settings.threshold !== undefined || settings.opacity !== undefined) {
        this.volumeOptions = { ...this.volumeOptions,
          mode: (settings.mode ?? this.volumeOptions.mode) as VolumeOptions["mode"],
          thresholdPercent: Number(settings.threshold ?? this.volumeOptions.thresholdPercent),
          opacity: Number(settings.opacity ?? this.volumeOptions.opacity) };
        this.volumePane.setOptions(this.volumeOptions);
        this.sidebar.showVolumeOptions(this.volumeOptions);
      }
      // A probe of the map's first source, as a node would say where it is: probe=SCAN:INDEXLOW:INDEXHIGH (mm).
      const source = this.cells?.definition.sources[0];
      if (settings.probe !== undefined && source !== undefined) {
        const [scanMm, indexLowMm, indexHighMm] = settings.probe.split(":").map(Number);
        const [deviceNode, probeId = ""] = source.split(":");
        this.probeFromCheck = true;
        this.placed({ deviceNode, probeId, stampNs: "0", hasPosition: true, scanMm, indexMm: indexLowMm,
          indexLowMm, indexHighMm, speedMmS: 0, frameRateHz: 0, accepted: true });
        // Heard of for as long as the check runs: what is pictured is where it is, not that it went quiet.
        this.probes.forEach((entry) => { entry.heard = Number.POSITIVE_INFINITY; });
        this.paintProbe();
      }
      if (settings.cursor !== undefined) {
        const [i, j] = settings.cursor.split(":").map(Number);
        this.moveCursor({ i, j });
      }
      if (settings.depth !== undefined) {
        this.moveCursor({ depth: Number(settings.depth) });
      }
      await this.refreshCursor();
      while (this.cursorBusy || this.volumeLoading) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (settings.plan === "depth") {
        this.paintPlan();
      }
      if (settings.hit !== undefined && this.hits !== null) {
        this.selectedHit = this.hits[Number(settings.hit)]?.hit ?? this.selectedHit;
        this.sidebar.showRepeats(this.hits, this.selectedHit, this.description?.firstStampNs ?? null);
        await this.loadFrame();
      }
    } catch (error) {
      this.fail(error);
    }
    // Following a node: stay for a while as a user would, then compare what was built up from the
    // changes announced with the same things fetched whole.
    let followed: unknown = null;
    if (settings.follow !== undefined && this.live !== null) {
      await new Promise((resolve) => setTimeout(resolve, Number(settings.follow) * 1000));
      followed = await this.verifyFollowed().catch((error) => ({ failed: String(error) }));
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
    const cells = this.cells;
    // `press=N` clicks the Nth drop-down before the picture is taken, to show its list.
    const pressed = settings.press === undefined ? undefined : document.querySelectorAll("select")[Number(settings.press)];
    const box = pressed?.getBoundingClientRect();
    await this.host.capture(picture, {
      dropdowns: [...document.querySelectorAll("select")].map((select) => getComputedStyle(select).appearance),
      path: this.description?.path ?? null,
      frames: this.description?.frames ?? null,
      view: this.view,
      cells: cells === null ? null : {
        total: cells.state.length,
        owned: cells.ownerHit.filter((hit) => hit >= 0).length,
        valid: cells.state.filter((state) => state === VALID).length,
      },
      volume: this.info === null ? null : {
        available: this.info.available, filledCells: this.info.filledCells, level: this.volumeLevel,
        loaded: this.volumeLoaded, levels: this.info.levels.length,
      },
      graphics: this.volumePane.unavailable || "available",
      layout: { ...this.layout.describe(), maximised: this.maximiser.current, three: this.threeMode,
        miniMap: this.miniMap.element.classList.contains("shown") },
      settings: this.sidebar.describe(),
      material: this.materialPane.describe(),
      probe: this.sidebar.probeLine(),
      axes: { scan: [this.linkScan.low, this.linkScan.high], index: [this.linkIndex.low, this.linkIndex.high],
        depth: [this.linkDepth.low, this.linkDepth.high], ascan: this.ascanPane.depths() },
      followed,
      live: this.live === null ? null : { url: this.live.url, announced: this.live.announced, lost: this.live.lost,
        revision: this.revision, described: this.description?.live ?? false },
      cursor: this.cursor,
      hits: this.hits?.length ?? null,
      selectedHit: this.selectedHit,
      frame: this.frame === null ? null : { frame: this.frame.frame, beams: this.frame.config.beams.length,
        waveforms: this.frame.waveforms !== null },
      slices: { index: this.indexSlice?.values.length ?? null, scan: this.scanSlice?.values.length ?? null },
      problems: this.problems,
    }, box && { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) });
  }
}

/** What to say of a cell that holds no value. */
/**
 * Where a probe is relative to the map, in words ('off the map: 35 mm past the end of its scan axis'); empty
 * while over it. The footprint reaches to the edges of its first and last beam's cells, as it is drawn.
 */
function offMap(position: ProbePosition, definition: { x_origin_mm: number; x_spacing_mm: number; x_size: number;
  y_origin_mm: number; y_spacing_mm: number; y_size: number }): string {
  const scanLow = definition.x_origin_mm - definition.x_spacing_mm / 2;
  const indexLow = definition.y_origin_mm - definition.y_spacing_mm / 2;
  return offMapText({ scanMm: position.scanMm, indexLowMm: position.indexLowMm - definition.y_spacing_mm / 2,
    indexHighMm: position.indexHighMm + definition.y_spacing_mm / 2 },
  { scanLow, scanHigh: scanLow + definition.x_size * definition.x_spacing_mm, indexLow,
    indexHigh: indexLow + definition.y_size * definition.y_spacing_mm });
}

function unmeasured(flags: number, state: number): string {
  if (state !== 0) {
    return STATE_NAMES[state] ?? String(state);
  }
  return flags === 0 ? "nothing measured: the probe has not been here" :
    flags === CROSSED ? "missed: the probe passed without a shot" : "missed: shot here, nothing measured";
}

function same(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let n = 0; n < a.length; n++) {
    if (a[n] !== b[n] && !(Number.isNaN(a[n]) && Number.isNaN(b[n]))) {
      return false;
    }
  }
  return true;
}

/** What was stored under a key in an earlier session; null when nothing was, or it cannot be read. */
function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** The nearest sample of an axis to a coordinate, kept on the axis. */
function sampleOn(axis: SampleAxis, coordinate: number): number {
  return Math.max(0, Math.min(axis.size - 1, Math.round((coordinate - axis.origin) / axis.spacing)));
}

/** What one unit of a depth axis is in millimetres; an axis in time needs the sound velocity (there and back). */
function depthFactor(unit: string, velocityMS: number | null): number {
  const seconds: Record<string, number> = { s: 1, ms: 1e-3, us: 1e-6, "µs": 1e-6, ns: 1e-9 };
  if (unit in seconds && velocityMS) {
    return seconds[unit] * velocityMS / 2 * 1000;
  }
  return unit === "m" ? 1000 : 1;
}

/** A frame's beams as an axis: where they landed on the index axis when they are evenly spaced, else their numbers. */
function beamAxis(frame: FrameData): Axis {
  const beams = frame.config.beams;
  const step = beams.length > 1 ? beams[1].apex_x_mm - beams[0].apex_x_mm : 0;
  const even = step > 0 && beams.every((beam, number) =>
    Math.abs(beam.apex_x_mm - (beams[0].apex_x_mm + number * step)) < 1e-6 * Math.max(1, Math.abs(step)));
  if ((frame.flags & HAS_POSITION) !== 0 && even) {
    return { label: "index (y)", unit: "mm", origin: frame.indexMm + beams[0].apex_x_mm, spacing: step,
      size: beams.length };
  }
  return { label: "beam", unit: "", origin: 0, spacing: 1, size: beams.length };
}

new Viewer();
