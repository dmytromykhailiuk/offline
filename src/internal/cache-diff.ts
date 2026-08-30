import { hasServiceWorkerController } from "./environment";

/**
 * How long to wait for the worker's answer before giving up on it. Only ever
 * paid once per session: a worker that misses the deadline is remembered as
 * incapable and never asked again.
 */
const CACHE_DIFF_TIMEOUT = 1000;

/**
 * Below this many assets the message round-trip costs more than the probes it
 * would replace, so the bulk path is not worth taking.
 */
const BULK_THRESHOLD = 25;

/** Sentinel for the timeout branch — distinguishable from any worker reply. */
const TIMED_OUT = Symbol("timed-out");

const REQUEST_TYPE = "offline:cache-diff";
const RESPONSE_TYPE = "offline:cache-diff:result";

/**
 * Flipped to `false` the first time a worker misses the deadline — a worker
 * generated before the `message` handler existed still controls the page
 * after an upgrade, and without this every check round would pay the full
 * timeout again.
 */
let workerSupportsDiff = true;

/** Undo the session-wide "this worker cannot diff" memory. For `destroy()`. */
export const resetCacheDiffSupport = (): void => {
  workerSupportsDiff = true;
};

const isDiffResponse = (data: unknown): data is { missing: string[] } => {
  if (typeof data !== "object" || data === null) return false;
  const message = data as { type?: unknown; missing?: unknown };
  if (message.type !== RESPONSE_TYPE) return false;
  return (
    Array.isArray(message.missing) && message.missing.every((item) => typeof item === "string")
  );
};

/**
 * Ask the service worker which of `assets` are missing from its caches, in a
 * single message.
 *
 * Resolves to `null` whenever the answer cannot be trusted — too few assets to
 * be worth it, no `MessageChannel`, a worker that does not answer in time, or
 * a malformed reply — and the caller falls back to per-asset `X-Cache-Only`
 * probes. A `null` never means "nothing is cached".
 *
 * The reply travels over a private `MessageChannel` port rather than the
 * global `navigator.serviceWorker` message event: no request ids to correlate
 * and no cross-talk between tabs or between concurrent critical/lazy diffs.
 */
export const diffCachedAssets = async (assets: string[]): Promise<string[] | null> => {
  if (!workerSupportsDiff) return null;
  if (assets.length < BULK_THRESHOLD) return null;
  // The controller is the only worker whose answer means anything: a worker
  // that does not control the page is not the one whose fetch handler serves
  // and caches its loads either.
  if (!hasServiceWorkerController()) return null;
  if (typeof MessageChannel === "undefined") return null;

  const controller = navigator.serviceWorker.controller;
  if (!controller) return null;

  const channel = new MessageChannel();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const reply = new Promise<unknown>((resolve) => {
      channel.port1.onmessage = (event: MessageEvent) => resolve(event.data);
    });
    const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), CACHE_DIFF_TIMEOUT);
    });

    controller.postMessage({ type: REQUEST_TYPE, assets }, [channel.port2]);
    const answer = await Promise.race([reply, timeout]);

    if (answer === TIMED_OUT) {
      // Almost certainly a worker from a build that predates the handler.
      workerSupportsDiff = false;
      return null;
    }
    if (!isDiffResponse(answer)) return null;
    return answer.missing;
  } catch {
    // postMessage can throw on a worker that is being replaced.
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    channel.port1.onmessage = null;
    channel.port1.close();
  }
};
