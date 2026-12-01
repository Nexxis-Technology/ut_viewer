# UT Viewer

A desktop viewer for UT datasets: the files the UT node (`ncros2_ut_node`) writes while scanning. It
shows a dataset's C-scan with the two B-scans and the A-scan through the cursor, the material and
the amplitude volume in 3D, and any frame of the dataset.

It is an Electron application and **not a ROS node**. It shows a dataset in one of two ways:

- **From a file**, opened directly. This needs no ROS installation, no running UT node and no server.
- **Live**, following the dataset a UT node is writing, through the WebSocket bridge that node's
  launch file starts. The viewer still needs no ROS installation, on any machine that can reach
  the bridge.

The file format is defined by `ncros2_ut_dataset`'s `docs/dataset_format.md`, and the words used
here (dataset, frame, map, cell, hit, owner, policy, value mode, volume, block, detail level) by the
UT glossary, `ncros2_ut_node/docs/glossary.md`. Both are in the `ncros2` repository.

## Running it

It needs Node.js 22.18 or later and npm.

```
npm install        # once
npm start          # build and start
npm start -- FILE  # start with a dataset open
```

Open a dataset with **File > Open** (Ctrl+O), the **Open...** button, or by dropping a file on the
window. Any kind of dataset file opens:

| File | What it is |
|---|---|
| `.nde` | A final file. Also a valid NDE 4.4 file; the viewer reads only its private part. |
| `.final.h5` | A final file with nothing NDE can describe. |
| `.work.h5` | A working file, including one the UT node is still writing and one left by a crash. |

The UT node keeps the dataset it is writing in `~/.ncros2/ut_datasets/scratch/` and saved ones in
`~/.ncros2/ut_datasets/`.

A working file that was not closed is shown as it was committed when it was opened, with a note
saying so. **Reload** (Ctrl+R) reads the file again and keeps the view, the cursor and the camera.

## Following a scan

Start the UT node with its viewer bridge:

```
ros2 launch ncros2_ut_node ut_node.launch.py viewer_bridge:=true ...
```

Then type the bridge's address in the viewer (`ws://HOST:8765`) and press **Connect**, or start the
viewer with it: `npm start -- --connect=ws://HOST:8765`. The address is remembered.

The viewer shows the dataset the node is writing and keeps it up to date as frames are committed,
about twice a second. When the node starts another dataset the viewer moves to it. The line under
the address says how things stand:

- **Following ...: N frames** while frames arrive.
- In red, **none new for N s** when the dataset is open and nothing has arrived for five seconds.
- In red, **no dataset open** when the node closed its dataset. What is on screen is the last one.
- In red, **connection lost N s ago** when the bridge cannot be reached. The viewer keeps trying.

In every case what was on screen stays on screen; only the line changes.

The amplitude volume is fetched only while something shows it (the 3D tab set to the amplitude volume, or
the C-scan set to the amplitude at the cursor's depth). A large one is drawn coarse first and
replaced by the finer level once that has arrived, and its pane says so meanwhile. While following,
only the parts a new frame touched are fetched again.

**The probe.** A white line on the C-scan, the scan x depth B-scan, the material and the volume
marks where the probe is, across its footprint. It moves with every frame the instrument sends,
without waiting for the data. The line under the address gives its position and speed, and the
speed up to which every column of the map still gets a shot (the cell size along the scan times
the frame rate). It turns red, with **Too fast**, when the probe exceeds that.

The probe never just disappears. Past the edge of a chart (off the map, or out of the part zoomed
into) it is a white arrow on that edge, pointing the way it went, with how far past the edge it is
(`36 mm`; both distances at a corner). On the material and the volume the arrow leaves the map's
edge on the scan surface. Off the map, the line under the address says so in red, with the
distance and the edge, as nothing it measures there is painted.

## Gaps

A cell the probe has been over that holds no measurement is **missed**, and is drawn pink: either
the probe passed it between two shots, or a shot there measured nothing. The C-scan's header counts
them, and the cursor says which of the two a cell is. A missed cell turns into a value when the
probe goes back and measures it. A cell the probe has never been near stays clear.

Where the picture has fewer pixels than cells, a pixel that covers a missed cell is pink, so a gap
one cell wide shows however far out the picture is zoomed.

Passing is worked out from the frames stored, so a saved file shows its gaps too. Two frames count
as one movement when they are of the same probe, no more than a second apart, and neither was taken
on a command trigger.

## What it shows

The charts are on three tabs.

**Scan** has four panels, laid out so that their axes line up:

```
+---------------------+----------------------------------+
| B-scan              | C-scan                           |
| index x depth       |                                  |
| (index down,        | (index down, scan across)        |
|  depth <-- 0)       |                                  |
+---------------------+----------------------------------+
| A-scan              | B-scan                           |
| (depth <-- 0)       | scan x depth                     |
|                     | (scan across, depth down from 0) |
+---------------------+----------------------------------+
```

| Panel | Contents |
|---|---|
| C-scan | The map from above: each cell's value under the view. It can show the amplitude at the cursor's depth instead. It fills its panel; **True proportions** draws a millimetre the same length along both axes. |
| B-scan: index x depth | The volume cut across the scan axis at the cursor: each cell's owner's A-scan. Drawn on its side, so that its index axis is the C-scan's beside it. |
| B-scan: scan x depth | The volume cut along the scan axis at the cursor. Its scan axis is the C-scan's above it. |
| A-scan | The beam that owns the cursor's cell (or the repeat clicked), with the gates as they were on that beam and where each detected. Its depth axis is that of the B-scan above it. |

Depth 0 is on the side nearest the C-scan in both B-scans: at the top of the one under it, and
at the right of the one beside it, so depth there runs from right to left. The A-scan under that
B-scan runs the same way. (The A-scan on the Frames tab runs from left to right.)

Zooming or moving one of them moves the others with it along the axes they share: the scan axis
(C-scan and the B-scan under it), the index axis (C-scan and the B-scan beside it) and the depth
axis (both B-scans and the A-scan).

The button at a panel's top right makes it fill the area; pressed again, or Esc, shows all four
again. A B-scan or the A-scan that fills the area keeps a small C-scan over it, showing where the
cursor is on the map. Click in it to move the cursor; drag it by its title to move it out of the
way.

**3D** has two views, chosen at its top:

| View | Contents |
|---|---|
| Material | The material as a solid built from the map: flat on the scan surface and as deep under each cell as the cell's thickness, coloured as the C-scan is. Shown first. |
| Amplitude volume | The view's volume: one A-scan per cell, from the cell's owner, drawn as amplitudes. |

Drag to turn either, right-drag to move it. The material can be cut open: the two **Scan** and two
**Index** sliders keep only the part of the map between them, and the cut faces show the wall in
cross-section. **Scan surface** takes the top off, so that the far surface is seen from inside;
**Scan side** and **Far side** look at the solid from above and from underneath. A click on the
scan surface moves the cursor. Every cell is a square column of its own thickness: nothing is
smoothed between cells. A cell with only unusable echoes is a grey mark on the scan surface and a
missed cell a pink one; neither is drawn as material. The material is built from thickness
whatever the view's value mode, and takes its colours from the view.

**Frames** has the frame B-scan (every beam of one frame: the owner's frame, the frame of the
repeat clicked, or any frame of the dataset by its number, with the box and arrows in the pane's
header) and under it the A-scan of one of its beams.

Beside the charts are two panels, each opened and closed with its button in the bar across the top:
**Settings** on the left (the dataset, the view, the colour scales, the 3D views' drawing) and
**Cursor** on the right (the cell under the cursor, its value, and its repeats: every hit in that
cell). The bar also carries the lines that say how a dataset followed live stands, so they stay in
view whichever panels are open. On a window narrower than 1000 px the panels slide over the charts
and take no room from them. The four panels keep a least size, and the area scrolls when the
window is too small for them. Which panels are open and which tab is shown is remembered.

**The settings shown follow the charts shown.** Every setting is in a group named for what it
sets, each tab says which groups its charts use, and the Settings panel shows only those:

| Group | Scan | 3D, material | 3D, amplitude volume | Frames |
|---|---|---|---|---|
| Dataset (in no group) | yes | yes | yes | yes |
| View | yes | yes | yes | yes |
| Map colour scale | yes | yes | | |
| Amplitude colour scale | yes | | yes | yes |
| Amplitude volume (drawing, opacity, hide below) | | | yes | |
| 3D view (depth stretch, camera) | | yes | yes | |

A group that is not shown keeps its values. Before a dataset is open only Dataset is shown.

**The view** is a map, one of its paintings, a value mode and a policy. A dataset opens as its map
was painted. Choosing another value mode or policy finds the owners again from every stored hit, so
the C-scan, the B-scans, the material and the volume all change together.

**The cursor** is one cell and one depth. Click or drag in the C-scan or a B-scan to move it. The
arrow keys move it by a cell, and Page Up and Page Down by a sample. Its lines have the same colour
in every pane: orange marks the scan position, teal the index position and magenta the depth.

**A frame without a position** is stored in the dataset and painted into no map, so it is in no
C-scan, B-scan through the cursor or volume. A dataset recorded with no position source has an
empty map for that reason, and the panes say so; its frames can still be stepped through on the
Frames tab.

**Zoom and pan** in the C-scan, the B-scans and the 3D views: the wheel zooms about
the pointer while Shift, Ctrl or Cmd is held (a pinch on a trackpad zooms too); without one of
them it scrolls the charts, as it does anywhere on the page. Each of these charts has three buttons
in its header: zoom out, zoom in, and between them the zoom it is at, which goes back to 100 % (the
whole picture) when pressed. A right-drag moves a zoomed picture, and a double click also shows all
of it again.

## How data is drawn

These rules are deliberate. Change them only on purpose.

- **Colour scales are absolute and set by the user.** A value keeps its colour whatever else is on
  screen; nothing is ever scaled to fit the data. The map scale (minimum, maximum, step) is the
  device TUI's, with the same defaults and colour ramp, so a C-scan here looks like the TUI's. The
  amplitude scale is shared by the B-scans and the volume. Scales are kept between
  sessions.
- **A scale that makes no sense is refused** with the reason, and the previous scale stays.
- **Empty is not zero.** A cell nothing measured is left clear; a cell with only unusable echoes is
  grey; a cell without an A-scan is clear in the B-scans and in the volume.
- **A pixel that covers several cells shows the worst of them**: the strongest amplitude, or the
  thinnest wall (the highest value for the other value modes). Zooming in shows each cell as one
  flat colour.
- **Nothing is reduced silently.** A volume too large for the graphics card is drawn at a coarser
  detail level and the pane says which. A list that is cut short says how many entries it left out.
- **A problem stays on screen** until it is dismissed or another dataset is opened.

## How it is built

```
src/core/      The format's view logic in TypeScript: reading the file (h5wasm), the painting rule,
               volumes, detail levels and blocks. No Electron. Held to the Python reference
               implementation by the conformance tests.
src/api/       The one data interface everything on screen is drawn from. Its calls mirror the UT
               node's query API (describe, get_map, get_changes, get_volume_info, get_volume_block,
               get_b_scan, get_frames_at), so a live backend can take the file backend's place.
src/backend/   The backends, on a thread of their own. The file backend answers that interface
               from a file. The live backend passes each call to the UT node's query of the same
               name, through the bridge (bridge.ts speaks its protocol).
src/main/      The Electron application: window, menu, and the bridge between page and backend.
src/renderer/  The page: the panes, the colour scales and the controller that links them.
               settings.ts names the groups of settings; a workspace of the layout declares the
               groups its charts use, and the settings panel shows a group only while one does.
```

The page has no access to Node or to the file system: it asks for everything through the preload
script (`src/main/preload.ts`). HDF5 is read with h5wasm straight from disk, a part at a time, so a
file of several gigabytes opens without being loaded into memory. A view's volume is held in memory
once it is asked for (one byte per sample), up to 2 GB.

## Distributable builds

```
npm run dist              # on a Mac: the macOS disk images and the Windows zip
npm run dist:mac          # UT Viewer-<version>-arm64.dmg and UT Viewer-<version>.dmg (Intel)
npm run dist:win          # UT Viewer-<version>-win.zip: unzip anywhere and run UT Viewer.exe
npm run dist:win-installer   # UT Viewer Setup <version>.exe; needs Windows, or Wine on macOS or Linux
npm run dist:linux        # an AppImage
```

The results are written to `release/`. The settings are the `build` section of `package.json`
(electron-builder).

- **macOS images can only be built on a Mac.** The Windows zip and the Linux AppImage build on any
  of the three.
- **Nothing is signed with a certificate.** The macOS build is signed ad hoc, which Apple Silicon
  needs to run it at all. On another Mac it is stopped the first time it is opened, because it
  was downloaded and Apple has not checked it: allow it under System Settings > Privacy &
  Security > Open Anyway, or run `xattr -dr com.apple.quarantine "/Applications/UT Viewer.app"`.
  Windows shows a SmartScreen warning with "More info > Run anyway". Removing both needs a
  Developer ID certificate with notarization, and a Windows code-signing certificate.
- The packaged application holds `dist/` and `h5wasm`, unpacked (no asar archive), with the
  default Electron icon.

## Tests

```
npm test            # the view logic, the backend and the pictures' reduction
npm run check       # the application itself on every reference dataset (builds first)
npm run typecheck
npm run reference   # rewrite test/reference; needs the ROS workspace with ncros2_ut_dataset sourced
```

`test/reference` holds the reference datasets of `ncros2_ut_dataset`, each with an `expected.json`
written by the format's Python reference implementation: digests of the cells, of the volume at
three detail levels and of one block, for every value mode and policy. `npm test` requires the
TypeScript here to reproduce every one of them, bit for bit. Rewrite them only when the format
changes.

`npm run check` starts the built application on each reference dataset, applies settings as a user
would, and compares what the page reports with `expected.json`. It needs no display: without one the
3D view is drawn by a software renderer. It leaves a picture of each case in a temporary directory
(or in the directory given: `npm run check -- DIRECTORY`) for a person to look at.

Editors built on Electron, VS Code among them, set `ELECTRON_RUN_AS_NODE` in the terminals they
start, which makes Electron run as plain Node. `npm start` and `npm run check` remove it; start
Electron another way and you must too.

## Not built yet

- **Saved datasets through the node.** Live mode follows the dataset being written. A saved
  dataset is opened as a file; the node's `list` query is not used yet.
- **An automated test of live mode.** `npm run check` covers file mode. Live mode was checked by
  hand against a UT node with a simulated instrument: `--check PICTURE --set follow=SECONDS` on a
  live connection compares what was built up from the node's announcements with a whole fetch.
- **Picking in the amplitude volume.** The cursor is moved in the 2D panes or on the material.
- **Smoothing of the material.** The solid is one column per cell; no surface is fitted through them.
- **A cut at an angle**: the material is cut along the scan and index axes only.
- **A time range in the view.** The view has no time filter.
- **Sector scans.** Beams are drawn as parallel; a beam's angle is not applied.
- **Electron 45.** The application is held at Electron 44.10: on macOS, version 45 loses track of a
  window dragged to another display (it cannot be resized or zoomed there, lists open on the first
  display, and hover effects lag). Electron issue 55518; move on once that is fixed. `npm start`
  refuses to run on another release line and says to run `npm install`; the Help menu shows the
  version in use. **View > Fill This Display** (Ctrl/Cmd+Shift+M) sizes the window to the display
  the pointer is on without using the operating system's zoom.
- **The public NDE part** of a `.nde` file is not read or shown.
