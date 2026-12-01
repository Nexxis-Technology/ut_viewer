// The application: one window, the menu, and the thread that reads the dataset. The page asks for
// data through the preload script (preload.ts); nothing here is ROS.

import { app, BrowserWindow, dialog, ipcMain, Menu, screen } from "electron";
import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";

import type { DatasetDescription, HostCommand } from "../api/types.ts";
import type { Reply, Request } from "../backend/worker.ts";

type Outcome<T> = { ok: true; value: T } | { ok: false; message: string };

const here = import.meta.dirname;

// `ut-viewer [FILE | --connect=ws://HOST:PORT] [--check PICTURE [--set KEY=VALUE,...]]`: a dataset
// file to open at once, or a UT node's viewer bridge to follow; with
// --check, open it, apply the settings as a user would (renderer/main.ts `check`), write a picture
// of the window (and PICTURE.json, what the page reports) and leave.
const args = process.argv.slice(app.isPackaged ? 1 : 2);
let checkPicture: string | undefined;
let initialPath: string | undefined;
const checkSettings: Record<string, string> = {};
let checkSize = { width: 1600, height: 1000 };
for (let position = 0; position < args.length; position++) {
  if (args[position] === "--check") {
    checkPicture = args[++position];
  } else if (args[position] === "--set") {
    for (const setting of (args[++position] ?? "").split(",")) {
      const [key, value] = setting.split("=");
      if (key && value !== undefined) {
        checkSettings[key] = value;
      }
    }
  } else if (args[position].startsWith("--size=")) {
    // The check's window, WIDTHxHEIGHT.
    const [width, height] = args[position].slice("--size=".length).split("x").map(Number);
    if (width > 0 && height > 0) {
      checkSize = { width, height };
    }
  } else if (args[position].startsWith("--connect=")) {
    // The address of a UT node's viewer bridge to follow. It is given as one switch because
    // Chromium takes a bare ws:// argument for a page to open.
    initialPath ??= args[position].slice("--connect=".length);
  } else if (!args[position].startsWith("--")) {
    initialPath ??= args[position];
  }
}

let window: BrowserWindow | null = null;

// -- the backend thread ---------------------------------------------------------------------------
const worker = new Worker(path.join(here, "worker.js"));
const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
let nextId = 1;

worker.on("message", (reply: Reply) => {
  if ("progress" in reply) {
    send({ kind: "progress", fraction: reply.progress });
    return;
  }
  if ("current" in reply) {
    send({ kind: "current", summary: reply.current });
    return;
  }
  if ("position" in reply) {
    send({ kind: "position", position: reply.position });
    return;
  }
  if ("disconnected" in reply) {
    send({ kind: "disconnected", why: reply.disconnected });
    return;
  }
  const request = waiting.get(reply.id);
  waiting.delete(reply.id);
  if ("error" in reply) {
    request?.reject(new Error(reply.error));
  } else {
    request?.resolve(reply.result);
  }
});
worker.on("error", (error: unknown) => {
  for (const request of waiting.values()) {
    request.reject(new Error(`The dataset reader stopped: ${error instanceof Error ? error.message : String(error)}`));
  }
  waiting.clear();
});

function ask(method: string, args: unknown[]): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { resolve, reject });
    worker.postMessage({ id, method, args } satisfies Request);
  });
}

async function outcome<T>(work: Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await work };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

async function open(file: string): Promise<DatasetDescription> {
  const description = await ask("open", [path.resolve(file)]) as DatasetDescription;
  window?.setTitle(`${path.basename(description.path)} - UT Viewer`);
  return description;
}

async function connect(url: string): Promise<DatasetDescription | null> {
  const description = await ask("connect", [url]) as DatasetDescription | null;
  window?.setTitle(`${url} - UT Viewer`);
  return description;
}

function send(command: HostCommand): void {
  if (window !== null && !window.isDestroyed()) {
    window.webContents.send("command", command);
  }
}

// -- what the page may ask ------------------------------------------------------------------------
ipcMain.handle("open-dialog", async () => {
  const chosen = await dialog.showOpenDialog(window!, {
    title: "Open a UT dataset",
    properties: ["openFile"],
    filters: [
      { name: "UT datasets", extensions: ["nde", "h5"] },
      { name: "All files", extensions: ["*"] },
    ],
  });
  if (chosen.canceled || chosen.filePaths.length === 0) {
    return { ok: true, value: null } satisfies Outcome<null>;
  }
  return outcome(open(chosen.filePaths[0]));
});
ipcMain.handle("open-path", (_event, file: string) => outcome(open(file)));
ipcMain.handle("connect", (_event, url: string) => outcome(connect(url)));
ipcMain.handle("call", (_event, method: string, args: unknown[]) => outcome(ask(method, args)));
ipcMain.handle("capture", async (_event, picture: string, report: unknown, press?: { x: number; y: number }) => {
  // The check's window renders off screen: its picture is the next frame it paints.
  const contents = window!.webContents;
  if (press !== undefined) {
    // A click as a user makes it, so that the picture shows what the click opens.
    contents.sendInputEvent({ type: "mouseDown", x: press.x, y: press.y, button: "left", clickCount: 1 });
    contents.sendInputEvent({ type: "mouseUp", x: press.x, y: press.y, button: "left", clickCount: 1 });
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  // Frames may still be on their way (a software renderer is slow): the picture is the last one
  // painted once painting has been quiet for a while. A page that follows a live scan never goes
  // quiet, so the wait also ends a few seconds after the first frame.
  const image = await new Promise<Electron.NativeImage>((resolve) => {
    let latest: Electron.NativeImage | null = null;
    let quiet: NodeJS.Timeout | undefined;
    let longest: NodeJS.Timeout | undefined;
    const finish = () => {
      clearTimeout(quiet);
      clearTimeout(longest);
      contents.off("paint", painted);
      resolve(latest!);
    };
    const settle = () => {
      clearTimeout(quiet);
      quiet = setTimeout(() => {
        if (latest !== null) {
          finish();
        } else {
          contents.invalidate();
          settle();
        }
      }, 1500);
    };
    const painted = (_paintEvent: unknown, _dirty: unknown, frame: Electron.NativeImage) => {
      latest = frame;
      longest ??= setTimeout(finish, 4000);
      settle();
    };
    contents.on("paint", painted);
    contents.invalidate();
    settle();
  });
  fs.writeFileSync(picture, image.toPNG());
  fs.writeFileSync(`${picture}.json`, JSON.stringify(report, null, 1));
  app.quit();
});
ipcMain.on("ready", () => {
  if (initialPath === undefined) {
    return;
  }
  // A ws:// address is a UT node's viewer bridge to follow; anything else is a file.
  const live = /^wss?:\/\//.test(initialPath);
  (live ? connect(initialPath) : open(initialPath))
    .then((description) => send(live ? { kind: "connected", url: initialPath!, description } :
      { kind: "opened", description: description! }),
      (error: Error) => send({ kind: "failed", message: error.message }))
    .then(() => {
      if (checkPicture !== undefined) {
        send({ kind: "check", picture: path.resolve(checkPicture), settings: checkSettings });
      }
    });
});

// -- the window -----------------------------------------------------------------------------------
function createWindow(): void {
  window = new BrowserWindow({
    width: 1600,
    height: 1000,
    // The check renders off screen, so that it also runs where there is no display.
    show: checkPicture === undefined,
    backgroundColor: "#14171c",
    title: "UT Viewer",
    webPreferences: { preload: path.join(here, "preload.cjs"), offscreen: checkPicture !== undefined },
  });
  if (checkPicture !== undefined) {
    window.setBounds({ x: 0, y: 0, ...checkSize });
    // What the page logs is part of what the check shows.
    window.webContents.on("console-message", (event) => console.error(`[page] ${event.message}`));
  }
  window.on("closed", () => { window = null; });
  void window.loadFile(path.join(here, "index.html"));
}

/**
 * Makes the window fill the display the pointer is on. It does not go through the operating
 * system's own zoom, so it also works where that puts a window on the wrong display.
 */
function fillDisplay(): void {
  if (window === null) {
    return;
  }
  if (window.isFullScreen()) {
    window.setFullScreen(false);
  }
  window.setBounds(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea);
}

Menu.setApplicationMenu(Menu.buildFromTemplate([
  // macOS gives the first menu to the application itself.
  ...(process.platform === "darwin" ? [{ role: "appMenu" as const }] : []),
  {
    label: "File",
    submenu: [
      { label: "Open...", accelerator: "CmdOrCtrl+O", click: () => send({ kind: "open" }) },
      { label: "Reload the file", accelerator: "CmdOrCtrl+R", click: () => send({ kind: "reload" }) },
      { type: "separator" },
      { role: "quit" },
    ],
  },
  {
    label: "View",
    submenu: [
      { label: "Fill This Display", accelerator: "CmdOrCtrl+Shift+M", click: fillDisplay },
      { role: "togglefullscreen" },
      { type: "separator" },
      { role: "toggleDevTools" },
    ],
  },
  {
    label: "Help",
    submenu: [{ label: `Electron ${process.versions.electron}, Chromium ${process.versions.chrome}`, enabled: false }],
  },
]));

app.on("window-all-closed", () => app.quit());
app.on("quit", () => void worker.terminate());
void app.whenReady().then(createWindow);
