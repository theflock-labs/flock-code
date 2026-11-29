import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell } from "electron";
import type { Api, AppInfo, Id, Settings, TaskStatus, TeamDraft, UpdateState } from "../shared/types";
import { agentEnv, resolveShellPath } from "./env";
import { isRepo, setGitEnv } from "./git";
import { Orchestrator } from "./orchestrator";
import { log, resolvePaths, setLogPath } from "./paths";
import { PtyManager } from "./pty";
import { AgentServer } from "./server";
import { Store } from "./store";
import { Updater } from "./updater";

const here = path.dirname(fileURLToPath(import.meta.url));

const paths = resolvePaths();
setLogPath(paths.log);

// Electron's own files (caches, the single-instance lock) live beside the
// ledger, so an instance started on another FLOCK_HOME is a separate app and
// nothing is shared with v2's folders.
app.setPath("userData", path.join(paths.root, "app"));

// A second copy on the same ledger would start a second set of agents on it.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const store = new Store(paths.ledger);
store.load();
const pty = new PtyManager();
const orchestrator = new Orchestrator(store, pty, paths);
const server = new AgentServer(orchestrator, app.getVersion());
const updater = new Updater();

let win: BrowserWindow | null = null;
/** Agents whose terminal the window is showing: only their output is sent. */
const attached = new Set<Id>();
const termBuffer = new Map<Id, string[]>();
let termTimer: NodeJS.Timeout | null = null;

function send(channel: string, ...args: unknown[]): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

pty.on("data", (id, chunk) => {
  if (!attached.has(id)) return;
  const buf = termBuffer.get(id);
  if (buf) buf.push(chunk);
  else termBuffer.set(id, [chunk]);
  // A busy agent writes hundreds of small chunks a second; send them a frame at a time.
  termTimer ??= setTimeout(() => {
    termTimer = null;
    for (const [agentId, chunks] of termBuffer) send("flock:term", agentId, chunks.join(""));
    termBuffer.clear();
  }, 12);
});

store.onPatches((patches) => send("flock:patch", patches));
updater.onState((state) => send("flock:update", state));

// ─── The window's API ────────────────────────────────────────────────────────

type Handlers = { [K in keyof Api as Api[K] extends (cb: never) => () => void ? never : K]: Api[K] };

const api: Handlers = {
  async snapshot() {
    return store.snapshot();
  },
  async info(): Promise<AppInfo> {
    return {
      version: app.getVersion(),
      platform: process.platform,
      dataDir: paths.root,
      claude: await orchestrator.claude(),
    };
  },
  async say(teamId: Id | null, text: string, attachments?: string[]) {
    orchestrator.say(teamId, String(text ?? ""), safeAttachments(attachments));
  },
  async answer(questionId: Id, answer: string) {
    orchestrator.answer(questionId, String(answer ?? ""));
  },
  async stageImage(bytes: Uint8Array, ext: string) {
    const safeExt = /^(png|jpe?g|gif|webp)$/i.test(ext) ? ext.toLowerCase() : "png";
    if (bytes.byteLength > 20 * 1024 * 1024) throw new Error("That image is larger than 20 MB.");
    const file = path.join(paths.attachments, `${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}.${safeExt}`);
    fs.writeFileSync(file, Buffer.from(bytes));
    return file;
  },
  async createTeam(draft: TeamDraft) {
    return orchestrator.createTeam(draft);
  },
  async updateTeam(id: Id, draft: TeamDraft) {
    orchestrator.updateTeam(id, draft);
  },
  async archiveTeam(id: Id) {
    orchestrator.archiveTeam(id);
  },
  async pickFolder() {
    if (!win) return null;
    const r = await dialog.showOpenDialog(win, {
      title: "Add a repository",
      buttonLabel: "Add",
      properties: ["openDirectory", "createDirectory"],
    });
    const dir = r.filePaths[0];
    if (r.canceled || !dir) return null;
    return { name: path.basename(dir), path: dir, isRepo: await isRepo(dir) };
  },
  async setTaskStatus(taskId: Id, status: TaskStatus) {
    orchestrator.setTaskStatus(taskId, status);
  },
  async wake(teamId: Id | null) {
    orchestrator.wake(teamId);
  },
  async rotate(agentId: Id) {
    orchestrator.rotate(agentId);
  },
  async stopAgent(agentId: Id) {
    orchestrator.stopAgent(agentId, false);
  },
  async wakeAgent(agentId: Id) {
    orchestrator.wakeAgent(agentId);
  },
  async nudge(agentId: Id) {
    orchestrator.nudge(agentId);
  },
  async attach(agentId: Id, cols: number, rows: number) {
    attached.add(agentId);
    orchestrator.setWatched(agentId, true);
    const replay = pty.replay(agentId);
    pty.resize(agentId, cols, rows);
    // Whatever the replay left half-drawn, the program's own repaint corrects.
    setTimeout(() => pty.repaint(agentId), 80);
    return replay;
  },
  async detach(agentId: Id) {
    attached.delete(agentId);
    termBuffer.delete(agentId);
    orchestrator.setWatched(agentId, false);
  },
  async write(agentId: Id, data: string) {
    pty.write(agentId, String(data));
  },
  async resize(agentId: Id, cols: number, rows: number) {
    pty.resize(agentId, cols, rows);
  },
  async setSettings(patch: Partial<Settings>) {
    store.setSettings(patch);
    if (patch.theme) applyTheme();
    if (patch.claudePath !== undefined) await orchestrator.claude(true);
  },
  async openPath(target: string) {
    // Only folders and files flock itself knows about: a task's checkout, a
    // repository in a team's scope, an attachment, the data folder.
    if (!isKnownPath(String(target))) return;
    await shell.openPath(String(target));
  },
  async openExternal(url: string) {
    if (/^https?:\/\//i.test(String(url))) await shell.openExternal(String(url));
  },
  async updateState(): Promise<UpdateState> {
    return updater.state;
  },
  async checkForUpdates() {
    await updater.check();
  },
  async installUpdate() {
    orchestrator.shutdown();
    updater.install();
  },
};

function safeAttachments(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list.filter((p): p is string => typeof p === "string" && path.resolve(p).startsWith(paths.attachments + path.sep)).slice(0, 8);
}

function isKnownPath(target: string): boolean {
  const p = path.resolve(target);
  if (p === paths.root || p.startsWith(paths.root + path.sep)) return true;
  for (const t of store.all("teams")) if (t.repos.some((r) => r.path === p)) return true;
  for (const t of store.all("tasks")) if (t.checkouts.some((c) => c.path === p)) return true;
  return false;
}

ipcMain.handle("flock:call", async (event, method: string, args: unknown[]) => {
  // Only the app's own page may call in.
  if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
    throw new Error("not allowed");
  }
  const fn = (api as Record<string, (...a: never[]) => Promise<unknown>>)[method];
  if (typeof fn !== "function" || !Object.hasOwn(api, method)) throw new Error(`unknown call: ${method}`);
  const result = await fn(...((Array.isArray(args) ? args : []) as never[]));
  // What the call changed reaches the window before its answer does, so the
  // page never acts on a result (a new team's id) it has not been told about.
  store.flush();
  return result;
});

// ─── The window ──────────────────────────────────────────────────────────────

function applyTheme(): void {
  const t = store.settings.theme;
  nativeTheme.themeSource = t === "system" ? "system" : t;
  orchestrator.setAppearance(nativeTheme.shouldUseDarkColors);
}

nativeTheme.on("updated", () => orchestrator.setAppearance(nativeTheme.shouldUseDarkColors));

function frameColor(): string {
  return nativeTheme.shouldUseDarkColors ? "#0b0c0f" : "#e8eaed";
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 900,
    minHeight: 560,
    show: false,
    backgroundColor: frameColor(),
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: { x: 22, y: 24 },
    icon: path.join(here, "../../resources/icon.png"),
    webPreferences: {
      preload: path.join(here, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      spellcheck: true,
    },
  });
  win.once("ready-to-show", () => win?.show());
  win.on("closed", () => {
    win = null;
    attached.clear();
  });

  // The page is the app's own bundle and nothing else, ever.
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.session.setPermissionRequestHandler((_wc, _permission, cb) => cb(false));

  const hash = process.env.FLOCK_VIEW ? `#${process.env.FLOCK_VIEW}` : "";
  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(`${process.env.ELECTRON_RENDERER_URL}/index.html${hash}`);
  else void win.loadFile(path.join(here, "../renderer/index.html"), { hash: hash.slice(1) });

  // Development aid: write a picture of the window to a file and optionally
  // quit. This is how the interface is checked without screen recording rights.
  const capture = process.env.FLOCK_CAPTURE;
  if (capture) {
    win.webContents.once("did-finish-load", () => {
      setTimeout(async () => {
        try {
          const image = await win!.webContents.capturePage();
          fs.writeFileSync(capture, image.toPNG());
        } catch (e) {
          log("capture failed", e);
        }
        if (process.env.FLOCK_CAPTURE_QUIT) app.quit();
      }, Number(process.env.FLOCK_CAPTURE_DELAY ?? 1800));
    });
  }
}

// ─── Life cycle ──────────────────────────────────────────────────────────────

app.on("second-instance", () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});

void app.whenReady().then(async () => {
  applyTheme();
  const shellPath = await resolveShellPath();
  orchestrator.setShellPath(shellPath);
  setGitEnv(agentEnv(shellPath, {}));
  orchestrator.setPort(await server.listen());
  orchestrator.boot();
  log("flock", app.getVersion(), "data", paths.root);
  createWindow();
  updater.start();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  // On macOS the agents keep working with the window closed; elsewhere closing
  // the window is quitting.
  if (process.platform !== "darwin") app.quit();
});

let quitting = false;
app.on("before-quit", () => {
  if (quitting) return;
  quitting = true;
  orchestrator.shutdown();
  server.close();
});
