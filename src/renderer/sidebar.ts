// The panels beside the charts. Settings: what the dataset is, and the groups of settings that what
// is on screen uses (settings.ts). Cursor: the cursor and the repeats at its cell.

import type { DatasetDescription, HitAtCell, View } from "../api/types.ts";
import { POLICY_NAMES, STATE_NAMES, VALID } from "../core/layout.ts";
import type { MapDefinition } from "../core/layout.ts";
import { append, clear, el, fmt, secondsBetween, stampText } from "./dom.ts";
import { checkScale, VALUE_UNITS } from "./scales.ts";
import type { ColourScale } from "./scales.ts";
import { SETTINGS_GROUPS } from "./settings.ts";
import type { SettingsGroup } from "./settings.ts";
import type { VolumeOptions } from "./volumePane.ts";

/** How many repeats the table lists; a cell with more says so. */
const REPEATS_LISTED = 200;

export interface SidebarEvents {
  open(): void;
  connect(url: string): void;
  reload(): void;
  view(view: View): void;
  mapScale(valueMode: number, scale: ColourScale): void;
  waveformScale(scale: ColourScale): void;
  volumeOptions(options: VolumeOptions): void;
  resetCamera(): void;
  selectHit(hit: number): void;
}

export class Sidebar {
  readonly element = el("aside", { class: "sidebar" });
  /** The cursor and the repeats at its cell: shown beside the frame they pick. */
  readonly cursorPanel = el("aside", { class: "cursor-panel" });
  /** The lines that say how a dataset followed live stands, for the bar across the top. */
  readonly status: HTMLElement[];
  private readonly dataset = el("div", { class: "rows" });
  private readonly address = el("input", { type: "text", spellcheck: "false",
    title: "The viewer bridge of a UT node started with viewer_bridge:=true" });
  private readonly live = el("p", { class: "live" });
  private readonly probe = el("p", { class: "live probe" });
  private readonly viewControls = el("div", { class: "rows" });
  private readonly viewNote = el("p", { class: "hint" });
  private readonly mapScale = el("div");
  private readonly waveformScale = el("div");
  private readonly volume = el("div", { class: "rows" });
  private readonly scene = el("div", { class: "rows" });
  /** The section of each group of settings: on screen only while something uses the group. */
  private readonly groups: Record<SettingsGroup, HTMLElement>;
  private readonly cursor = el("div", { class: "rows" });
  private readonly repeats = el("div");
  private readonly events: SidebarEvents;

  constructor(events: SidebarEvents) {
    this.events = events;
    const open = el("button", {}, "Open...");
    open.addEventListener("click", () => events.open());
    const reload = el("button", { title: "Read the file again (Ctrl+R)" }, "Reload");
    reload.addEventListener("click", () => events.reload());
    const connect = el("button", { title: "Follow the dataset a UT node is writing" }, "Connect");
    const submit = () => events.connect(this.address.value.trim());
    connect.addEventListener("click", submit);
    this.address.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        submit();
      }
    });
    this.groups = {
      view: section(SETTINGS_GROUPS.view, this.viewControls, this.viewNote),
      mapScale: section(SETTINGS_GROUPS.mapScale, this.mapScale),
      amplitudeScale: section(SETTINGS_GROUPS.amplitudeScale, this.waveformScale,
        el("p", { class: "hint" }, "For the B-scans and the volume.")),
      volumeDrawing: section(SETTINGS_GROUPS.volumeDrawing, this.volume),
      scene: section(SETTINGS_GROUPS.scene, this.scene),
    };
    append(this.element,
      section("Dataset", el("div", { class: "buttons" }, open, reload),
        el("div", { class: "buttons" }, this.address, connect), this.dataset),
      ...Object.values(this.groups));
    this.showSettings([]);
    append(this.cursorPanel, el("h2", {}, "Cursor"), this.cursor, el("h2", {}, "Repeats at the cursor"), this.repeats);
    this.status = [this.live, this.probe];
  }

  // -- which settings ----------------------------------------------------------------------------
  /**
   * Shows the groups of settings in use and hides the others. A hidden group keeps its controls
   * and what was typed in them.
   */
  showSettings(inUse: readonly SettingsGroup[]): void {
    for (const [group, element] of Object.entries(this.groups)) {
      element.classList.toggle("unused", !inUse.includes(group as SettingsGroup));
    }
  }

  /** For the check: the headings of the sections on screen. */
  describe(): string[] {
    return [...this.element.querySelectorAll<HTMLElement>("section:not(.unused) > h2")]
      .map((heading) => heading.textContent ?? "");
  }

  // -- dataset -----------------------------------------------------------------------------------
  showAddress(url: string): void {
    this.address.value = url;
  }

  /**
   * How a dataset followed live stands; empty for a file. What has gone quiet stays on screen and is
   * marked `stale`, with its age in the text.
   */
  showLive(text: string, stale = false): void {
    this.live.textContent = text;
    this.live.className = stale ? "live stale" : "live";
  }

  /** Where the probe is and how fast it moves; `warning` when it moves too fast or has not been heard of. */
  showProbe(text: string, warning = false): void {
    this.probe.textContent = text;
    this.probe.className = warning ? "live probe stale" : "live probe";
  }

  /** For the check: the probe line as shown, and whether it is a warning. */
  probeLine(): { text: string; warning: boolean } {
    return { text: this.probe.textContent ?? "", warning: this.probe.classList.contains("stale") };
  }

  showDataset(description: DatasetDescription | null): void {
    clear(this.dataset);
    if (description === null) {
      append(this.dataset, el("p", { class: "hint" }, "No dataset is open."));
      return;
    }
    const info = description.info;
    const kind = description.form === "working" ? "Working file" :
      description.hasPublic ? "Final file (NDE)" : "Final file (no NDE part)";
    row(this.dataset, "File", description.path.split(/[\\/]/).pop() ?? description.path, description.path);
    row(this.dataset, "Kind", description.live ? "Being written by the UT node" : kind);
    row(this.dataset, "Label", info.label || "(scratch, no label)");
    // A dataset followed live grows: its frame count is in the line above, kept up to date.
    if (!description.live) {
      const unplaced = description.frames - description.positionedFrames;
      row(this.dataset, "Frames", String(description.frames) + (unplaced === 0 ? "" :
        unplaced === description.frames ? ", none with a position" : `, ${unplaced} without a position`));
      if (description.firstStampNs !== null && description.lastStampNs !== null) {
        row(this.dataset, "First frame", stampText(description.firstStampNs));
        row(this.dataset, "Duration", `${fmt(secondsBetween(description.firstStampNs, description.lastStampNs), 1)} s`);
      }
    }
    if (!description.live && (info.state !== "closed" || description.swmr)) {
      append(this.dataset, el("p", { class: "warning" },
        "This working file was not closed: it is still being written, or its writer was stopped without " +
        "closing it. Shown is what had been committed when it was opened; Reload reads it again."));
    }
    const more = el("div", { class: "rows" });
    append(this.dataset, el("details", {}, el("summary", {}, "Details"), more));
    row(more, "Opened", description.created);
    row(more, "Closed", info.closed ?? "-");
    row(more, "Format", description.formatVersion);
    row(more, "Dataset id", description.datasetId);
    if (info.software?.name) {
      row(more, "Written by", `${info.software.name} ${info.software.version ?? ""}`.trim());
    }
    if (info.surface_frame) {
      row(more, "Surface frame", info.surface_frame);
    }
    for (const device of info.devices ?? []) {
      row(more, "Device", [device.display_name, device.manufacturer, device.model, device.serial_number &&
        `serial ${device.serial_number}`, device.node].filter(Boolean).join(", "));
    }
    description.streams.forEach((stream, number) => {
      const last = stream.segments[stream.segments.length - 1]?.config;
      const frames = stream.segments.reduce((sum, segment) => sum + segment.rows, 0);
      const shape = last === undefined ? "" :
        `${last.beams.length} beam${last.beams.length === 1 ? "" : "s"}` +
        (last.sample_axis ? ` x ${last.sample_axis.size} samples` : ", no waveforms");
      row(more, `Stream ${number}`,
        `${stream.deviceNode}:${stream.probeId}, ${frames} frames, ${shape}` +
        (stream.segments.length > 1 ? `, ${stream.segments.length} segments` : ""));
    });
  }

  // -- view --------------------------------------------------------------------------------------
  showView(description: DatasetDescription | null, view: View | null): void {
    clear(this.viewControls);
    this.viewNote.textContent = "";
    if (description === null || view === null) {
      append(this.viewControls, el("p", { class: "hint" },
        description === null ? "" : "This dataset has no maps, so there is nothing to draw."));
      return;
    }
    const map = description.maps.find((candidate) => candidate.id === view.mapId)!;
    const definition = map.paintings[view.painting].definition;
    const change = (changes: Partial<View>) => this.events.view({ ...view, ...changes });

    append(this.viewControls,
      labelled("Map", select(description.maps.map((candidate) => {
        const current = candidate.paintings[candidate.paintings.length - 1].definition;
        return [candidate.id, current.label ? `${current.label} (${candidate.id})` : candidate.id];
      }), view.mapId, (mapId) => {
        const chosen = description.maps.find((candidate) => candidate.id === mapId)!;
        const current = chosen.paintings[chosen.paintings.length - 1].definition;
        this.events.view({ mapId, painting: chosen.paintings.length - 1, valueMode: current.value_mode,
          policy: current.policy });
      })),
      map.paintings.length > 1 && labelled("Painting", select(map.paintings.map((painting, number) =>
        [String(number), `${number}${number === map.paintings.length - 1 ? " (current)" : ""}, ` +
          `${painting.hits} hits`]), String(view.painting), (painting) => change({ painting: Number(painting) }))),
      labelled("Value mode", select([0, 1, 2].map((mode) =>
        [String(mode), VALUE_UNITS[mode].label + (mode === definition.value_mode ? " (the map's)" : "")]),
      String(view.valueMode), (mode) => change({ valueMode: Number(mode) }))),
      labelled("Policy", select(POLICY_NAMES.map((name, policy) =>
        [String(policy), name[0].toUpperCase() + name.slice(1) + (policy === definition.policy ? " (the map's)" : "")]),
      String(view.policy), (policy) => change({ policy: Number(policy) }))));
    row(this.viewControls, "Grid", gridText(definition));
    this.viewNote.textContent = view.valueMode === definition.value_mode && view.policy === definition.policy ? "" :
      "Shown under another value mode or policy than the map was painted with: the owners are found again " +
      "from every hit stored.";
  }

  // -- scales ------------------------------------------------------------------------------------
  showMapScale(valueMode: number, scale: ColourScale): void {
    scaleEditor(this.mapScale, scale, VALUE_UNITS[valueMode].unit, true,
      (edited) => this.events.mapScale(valueMode, edited));
  }

  showWaveformScale(scale: ColourScale): void {
    scaleEditor(this.waveformScale, scale, "%", false, (edited) => this.events.waveformScale(edited));
  }

  /** The 3D options: how the amplitude volume is drawn, and the scene both 3D views share. */
  showVolumeOptions(options: VolumeOptions): void {
    clear(this.volume);
    clear(this.scene);
    const change = (changes: Partial<VolumeOptions>) => {
      options = { ...options, ...changes };
      this.events.volumeOptions(options);
    };
    const reset = el("button", {}, "Reset the camera");
    reset.addEventListener("click", () => this.events.resetCamera());
    append(this.volume,
      labelled("Drawing", select([["composite", "Blended"], ["maximum", "Strongest amplitude"]], options.mode,
        (mode) => change({ mode: mode as VolumeOptions["mode"] }))),
      labelled("Opacity", slider(0.02, 1, 0.02, options.opacity, (opacity) => change({ opacity }),
        (value) => fmt(value, 2))),
      labelled("Hide below", slider(0, 100, 1, options.thresholdPercent,
        (thresholdPercent) => change({ thresholdPercent }), (value) => `${fmt(value, 0)} %`)));
    append(this.scene,
      labelled("Depth stretch", slider(-2, 4, 0.25, Math.log2(options.depthScale),
        (power) => change({ depthScale: 2 ** power }), (power) => `x ${fmt(2 ** power, 2)}`)),
      reset);
  }

  // -- cursor ------------------------------------------------------------------------------------
  showCursor(rows: Array<[string, string]>): void {
    clear(this.cursor);
    if (rows.length === 0) {
      append(this.cursor, el("p", { class: "hint" }, "Click in the C-scan to place the cursor."));
    }
    for (const [name, value] of rows) {
      row(this.cursor, name, value);
    }
  }

  showRepeats(hits: HitAtCell[] | null, selected: number | null, firstStampNs: string | null): void {
    clear(this.repeats);
    if (hits === null) {
      return;
    }
    if (hits.length === 0) {
      append(this.repeats, el("p", { class: "hint" }, "No beam has landed in this cell."));
      return;
    }
    const table = el("table", { class: "repeats" }, el("thead", {}, el("tr", {},
      ...["", "Frame", "Beam", "Time, s", "State", "mm", "%", "µs"].map((heading) => el("th", {}, heading)))));
    const body = el("tbody");
    for (const hit of hits.slice(0, REPEATS_LISTED)) {
      const valid = hit.state === VALID;
      const line = el("tr", { class: hit.hit === selected ? "selected" : "" },
        el("td", { title: hit.owner ? "The owner of the cell under this view" : "" }, hit.owner ? "●" : ""),
        el("td", {}, String(hit.frame)),
        el("td", {}, String(hit.beam)),
        el("td", {}, firstStampNs === null ? "-" : fmt(secondsBetween(firstStampNs, hit.stampNs), 2)),
        el("td", {}, STATE_NAMES[hit.state] ?? String(hit.state)),
        el("td", {}, valid ? fmt(hit.thicknessMm, 2) : "-"),
        el("td", {}, valid ? fmt(hit.amplitude, 1) : "-"),
        el("td", {}, valid ? fmt(hit.tofS * 1e6, 3) : "-"));
      line.addEventListener("click", () => this.events.selectHit(hit.hit));
      body.append(line);
    }
    table.append(body);
    append(this.repeats,
      el("p", { class: "hint" }, `${hits.length} hit${hits.length === 1 ? "" : "s"} in this cell; ● owns it. ` +
        "Click one to see its frame."),
      table,
      hits.length > REPEATS_LISTED && el("p", { class: "warning" },
        `Only the first ${REPEATS_LISTED} of the ${hits.length} hits are listed.`));
  }
}

function gridText(definition: MapDefinition): string {
  return `${definition.x_size} x ${definition.y_size} cells of ${fmt(definition.x_spacing_mm, 3)} x ` +
    `${fmt(definition.y_spacing_mm, 3)} mm`;
}

function section(title: string, ...content: Array<Node | null | false>): HTMLElement {
  return el("section", {}, el("h2", {}, title), ...content);
}

function row(parent: HTMLElement, name: string, value: string, title = ""): void {
  append(parent, el("div", { class: "row" }, el("span", { class: "name" }, name),
    el("span", { class: "value", title: title || value }, value)));
}

function labelled(name: string, control: HTMLElement): HTMLElement {
  return el("label", { class: "row" }, el("span", { class: "name" }, name), control);
}

function select(options: string[][], value: string, changed: (value: string) => void): HTMLSelectElement {
  const control = el("select", {}, ...options.map(([key, text]) => el("option", { value: key }, text)));
  control.value = value;
  control.addEventListener("change", () => changed(control.value));
  return control;
}

function slider(low: number, high: number, step: number, value: number, changed: (value: number) => void,
  text: (value: number) => string): HTMLElement {
  const control = el("input", { type: "range", min: String(low), max: String(high), step: String(step) });
  control.value = String(value);
  const shown = el("span", { class: "shown" }, text(value));
  control.addEventListener("input", () => {
    shown.textContent = text(Number(control.value));
    changed(Number(control.value));
  });
  return el("span", { class: "slider" }, control, shown);
}

/** Three numbers (or two, without a step) and an Apply button; a scale that makes no sense is refused with the reason. */
function scaleEditor(parent: HTMLElement, scale: ColourScale, unit: string, withStep: boolean,
  apply: (scale: ColourScale) => void): void {
  clear(parent);
  const field = (value: number) => {
    const input = el("input", { type: "number", step: "any" });
    input.value = String(Number(value.toPrecision(8)));
    return input;
  };
  const low = field(scale.low);
  const high = field(scale.high);
  const step = field(scale.step);
  const problem = el("p", { class: "warning" });
  const button = el("button", {}, "Apply");
  const submit = () => {
    const edited = { low: low.valueAsNumber, high: high.valueAsNumber, step: withStep ? step.valueAsNumber : scale.step };
    const reason = checkScale(edited.low, edited.high, withStep ? edited.step : (edited.high - edited.low) / 10);
    problem.textContent = reason ?? "";
    if (reason === null) {
      apply(withStep ? edited : { ...edited, step: (edited.high - edited.low) / 10 });
    }
  };
  button.addEventListener("click", submit);
  for (const input of [low, high, step]) {
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        submit();
      }
    });
  }
  append(parent,
    el("div", { class: "scale" },
      el("label", {}, "Min", low), el("label", {}, "Max", high), withStep && el("label", {}, "Step", step),
      el("span", { class: "unit" }, unit), button),
    problem);
}
