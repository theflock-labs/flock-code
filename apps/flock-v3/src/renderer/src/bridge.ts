import type { Api } from "../../shared/types";

// The main process, as the page sees it. In the app this is what the preload
// script exposes; in the harness it is a scripted stand-in with the same shape.

declare global {
  interface Window {
    flock: Api;
  }
}

export const api: Api = new Proxy({} as Api, {
  get: (_t, key: string) => (window.flock as unknown as Record<string, unknown>)[key],
});
