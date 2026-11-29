import { contextBridge, ipcRenderer } from "electron";
import type { Api, Id, Patch, UpdateState } from "../shared/types";

// The only thing the page can reach: named calls into the main process and
// three streams out of it. No Node, no ipcRenderer, no file system.

const call =
  (method: string) =>
  (...args: unknown[]): Promise<unknown> =>
    ipcRenderer.invoke("flock:call", method, args);

function stream<A extends unknown[]>(channel: string) {
  return (cb: (...args: A) => void): (() => void) => {
    const listener = (_e: unknown, ...args: unknown[]): void => cb(...(args as A));
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  };
}

const methods = [
  "snapshot",
  "info",
  "say",
  "answer",
  "stageImage",
  "createTeam",
  "updateTeam",
  "archiveTeam",
  "pickFolder",
  "setTaskStatus",
  "wake",
  "rotate",
  "stopAgent",
  "wakeAgent",
  "nudge",
  "attach",
  "detach",
  "write",
  "resize",
  "setSettings",
  "openPath",
  "openExternal",
  "updateState",
  "checkForUpdates",
  "installUpdate",
] as const satisfies readonly (keyof Api)[];

const api: Record<string, unknown> = {};
for (const m of methods) api[m] = call(m);
api.onPatch = stream<[Patch[]]>("flock:patch");
api.onTerm = stream<[Id, string]>("flock:term");
api.onUpdate = stream<[UpdateState]>("flock:update");

contextBridge.exposeInMainWorld("flock", api);
