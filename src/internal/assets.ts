import { diffCachedAssets } from "./cache-diff";
import { hasServiceWorkerController, waitWhenControllerReady } from "./environment";

/**
 * Asks the service worker which assets are already cached and maintains
 * `notCached` as the source of truth for what still needs loading. An empty
 * list is trivially loaded.
 *
 * Two ways to ask, same answer. A worker that understands `offline:cache-diff`
 * checks the whole list in one message; otherwise every asset gets an
 * `X-Cache-Only` request, which the generated worker answers from the cache or
 * fails without touching the network. The bulk path reads Cache Storage
 * directly and so never goes through `modifyRequestHeaders` — no auth is
 * involved in reading a cache; `fetchFn` still carries the headers on the
 * per-asset path.
 *
 * Both paths need a worker controlling the page — uncontrolled, an
 * `X-Cache-Only` request is a plain network GET the server answers with 200,
 * so every asset would read as cached. Rather than trust the caller, a
 * missing controller is waited out here: on a first visit `clients.claim()`
 * is milliseconds away, and until it lands the honest answer is that nothing
 * is cached.
 */
export const checkAssets = async (
  assets: string[],
  notCached: Set<string>,
  fetchFn: typeof fetch,
): Promise<boolean> => {
  if (assets.length === 0) return true;

  // Only pay for the wait when there is something to wait for — with a
  // controller already in place this stays synchronous.
  if (!hasServiceWorkerController() && !(await waitWhenControllerReady())) {
    for (const asset of assets) notCached.add(asset);
    return false;
  }

  const missing = await diffCachedAssets(assets);
  if (missing !== null) {
    const missingSet = new Set(missing);
    for (const asset of assets) {
      if (missingSet.has(asset)) notCached.add(asset);
      else notCached.delete(asset);
    }
    return missingSet.size === 0;
  }

  const results = await Promise.all(
    assets.map((asset) =>
      fetchFn(asset, { headers: { "X-Cache-Only": "true" } })
        .then((response) => response.ok)
        .catch(() => false)
        .then((isCached) => {
          if (isCached) notCached.delete(asset);
          else notCached.add(asset);
          return isCached;
        }),
    ),
  );
  return results.every(Boolean);
};

/**
 * One load attempt per asset — a plain fetch the service worker intercepts
 * and caches. Failures are fine: the caller's check/retry loop is the
 * authority on what is cached and drives the next attempt.
 */
export const loadAssets = async (assets: string[], fetchFn: typeof fetch): Promise<void> => {
  await Promise.all(assets.map((asset) => fetchFn(asset).catch(() => null)));
};
