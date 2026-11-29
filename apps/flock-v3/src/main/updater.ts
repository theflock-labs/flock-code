import { app } from "electron";
import electronUpdater from "electron-updater";
import type { UpdateState } from "../shared/types";
import { log } from "./paths";

// Updates: downloaded in the background, applied when you say so (or on the
// next quit). Only a packaged build updates itself; a development run has
// nothing to replace. The feed is the `publish` entry of electron-builder.yml.

const { autoUpdater } = electronUpdater;

/** How often a running app looks for a new version. */
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;

export class Updater {
  state: UpdateState = { state: "idle" };
  private listeners = new Set<(s: UpdateState) => void>();

  onState(cb: (s: UpdateState) => void): void {
    this.listeners.add(cb);
  }

  private set(state: UpdateState): void {
    this.state = state;
    for (const cb of this.listeners) cb(state);
  }

  start(): void {
    if (!app.isPackaged) return;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.logger = null;
    autoUpdater.on("checking-for-update", () => this.set({ state: "checking" }));
    autoUpdater.on("update-not-available", () => this.set({ state: "none", checkedAt: Date.now() }));
    autoUpdater.on("update-available", (info) => this.set({ state: "downloading", version: info.version, percent: 0 }));
    autoUpdater.on("download-progress", (p) => {
      if (this.state.state === "downloading") this.set({ ...this.state, percent: Math.round(p.percent) });
    });
    autoUpdater.on("update-downloaded", (info) => this.set({ state: "ready", version: info.version }));
    autoUpdater.on("error", (e) => {
      log("update error", e.message);
      this.set({ state: "error", message: e.message.split("\n")[0] ?? "Update failed." });
    });
    setTimeout(() => void this.check(), 8000);
    setInterval(() => void this.check(), CHECK_EVERY_MS);
  }

  async check(): Promise<void> {
    if (!app.isPackaged) {
      this.set({ state: "none", checkedAt: Date.now() });
      return;
    }
    if (this.state.state === "downloading" || this.state.state === "ready") return;
    try {
      await autoUpdater.checkForUpdates();
    } catch (e) {
      this.set({ state: "error", message: e instanceof Error ? (e.message.split("\n")[0] ?? "") : String(e) });
    }
  }

  install(): void {
    if (this.state.state === "ready") autoUpdater.quitAndInstall(false, true);
  }
}
