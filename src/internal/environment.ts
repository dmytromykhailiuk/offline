import type { OfflineGlobalConfig } from "../types";

export const hasWindow = (): boolean => typeof window !== "undefined";

export const hasServiceWorker = (): boolean =>
  typeof navigator !== "undefined" && "serviceWorker" in navigator;

/**
 * Whether a service worker currently *controls* the page — the precondition
 * for asking anything about the cache. Without a controller the worker's
 * fetch handler is not in the loop: an `X-Cache-Only` probe becomes a plain
 * network GET that the server answers with 200, which would read as "cached".
 */
export const hasServiceWorkerController = (): boolean =>
  hasServiceWorker() && Boolean(navigator.serviceWorker.controller);

/**
 * How long {@link waitWhenControllerReady} gives `clients.claim()` to land
 * before reporting the page uncontrolled. Generous next to the milliseconds
 * an activation actually takes, because the cost of waiting is one delayed
 * cache check while the cost of giving up early is a cache question asked
 * with no worker to answer it.
 */
const CONTROLLER_WAIT_TIMEOUT = 2000;

/**
 * Resolves `true` once a worker controls the page, `false` when none does
 * within {@link CONTROLLER_WAIT_TIMEOUT}.
 *
 * `serviceWorker.ready` is not this: it resolves as soon as the worker
 * reaches `activating` — `registration.active` is set at that point — while
 * `clients.claim()` reaching *this* client is a separate task announced by
 * `controllerchange`. On a first visit the two are milliseconds apart and the
 * page is uncontrolled in between, which is exactly the window in which a
 * cache probe lies.
 *
 * The current value is checked before subscribing: on every visit after the
 * first the controller is already in place and `controllerchange` never
 * fires, so a listener-only wait would sit there until the timeout.
 */
export const waitWhenControllerReady = async (): Promise<boolean> => {
  if (!hasServiceWorker()) return false;
  if (hasServiceWorkerController()) return true;
  return new Promise<boolean>((resolve) => {
    const settle = (value: boolean): void => {
      clearTimeout(timer);
      navigator.serviceWorker.removeEventListener("controllerchange", onChange);
      resolve(value);
    };
    // `controllerchange` also fires when one worker replaces another, so the
    // answer is the controller itself, not the event.
    const onChange = (): void => settle(hasServiceWorkerController());
    const timer = setTimeout(() => settle(false), CONTROLLER_WAIT_TIMEOUT);
    navigator.serviceWorker.addEventListener("controllerchange", onChange);
  });
};

/** The global injected into `index.html` by `offline-postbuild`. */
export const readOfflineGlobalConfig = (): OfflineGlobalConfig | undefined =>
  hasWindow() ? window.__OFFLINE_CONFIG__ : undefined;

/**
 * `"client"` / `"/client/"` / `"/client"` all mean
 * the same prefix; `""` and `"/"` mean none. Normalized to either `""` or
 * `"/<path>"` so it can be glued between the origin and a pathname.
 */
export const normalizeDeploymentPath = (value: string): string => {
  const trimmed = value.replace(/^\/+|\/+$/g, "");
  return trimmed.length === 0 ? "" : `/${trimmed}`;
};

export const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The readiness of the *previous* session, remembered across reloads so the
 * UI has something to show before the first real cache check lands. Kept in
 * `localStorage` rather than in the tracker because its whole point is to
 * outlive the page.
 *
 * Every access is guarded: reading `localStorage` throws outright in Safari's
 * private mode and in blocked-storage contexts, and a missing hint is never
 * worth failing over.
 */
export const READY_HINT_KEY = "__OFFLINE_READY_HINT__";

export const readReadyHint = (): boolean => {
  try {
    return hasWindow() && window.localStorage.getItem(READY_HINT_KEY) === "1";
  } catch {
    return false;
  }
};

export const writeReadyHint = (value: boolean): void => {
  try {
    if (!hasWindow()) return;
    window.localStorage.setItem(READY_HINT_KEY, value ? "1" : "0");
  } catch {
    // Quota, private mode, blocked storage — the hint is optional by design.
  }
};
