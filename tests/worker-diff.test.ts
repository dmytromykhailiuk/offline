import { describe, expect, it } from "vitest";
import { buildServiceWorkerSource } from "../src/worker-template";

/**
 * Runs the *generated* worker source, so the cache mapping and the diff are
 * exercised as shipped rather than through a stand-in. Only what the message
 * handler touches is stubbed: `caches`, `self` and `location`.
 */
interface WorkerHarness {
  postMessage: (message: unknown) => Promise<unknown>;
  cacheContents: Map<string, Set<string>>;
}

const ORIGIN = "https://app.example";

const buildWorker = (
  overrides: Partial<Parameters<typeof buildServiceWorkerSource>[0]> = {},
): WorkerHarness => {
  const source = buildServiceWorkerSource({
    indexPath: "index.html",
    spaRoutesPaths: ["/dashboard"],
    deploymentPath: "",
    authHeader: "Authorization",
    dataGroups: [{ name: "api", urls: ["/api"], patterns: [] }],
    criticalAssets: ["/main.js", "/vendor.js"],
    lazyLoadAssets: ["/lazy.js"],
    ...overrides,
  });

  const cacheContents = new Map<string, Set<string>>();
  const openCache = (name: string) => {
    if (!cacheContents.has(name)) cacheContents.set(name, new Set());
    const entries = cacheContents.get(name) as Set<string>;
    return {
      keys: async () => [...entries].map((pathname) => ({ url: `${ORIGIN}${pathname}` })),
    };
  };

  const listeners = new Map<string, (event: unknown) => void>();
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners.set(type, listener);
    },
    skipWaiting: () => undefined,
    clients: { claim: () => undefined },
  };

  // The template is plain ES5 that expects worker globals.
  new Function("self", "caches", "fetch", "Response", "URL", source)(
    self,
    { open: async (name: string) => openCache(name) },
    () => Promise.reject(new Error("no network in this harness")),
    { error: () => ({ ok: false }) },
    URL,
  );

  const postMessage = (message: unknown): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const listener = listeners.get("message");
      if (!listener) {
        reject(new Error("the generated worker registered no message listener"));
        return;
      }
      const timer = setTimeout(() => resolve(undefined), 50);
      const port = {
        postMessage: (reply: unknown) => {
          clearTimeout(timer);
          resolve(reply);
        },
      };
      listener({ data: message, ports: [port] });
    });

  return { postMessage, cacheContents };
};

const diff = async (worker: WorkerHarness, assets: string[]): Promise<string[] | undefined> => {
  const reply = (await worker.postMessage({ type: "offline:cache-diff", assets })) as
    | { type: string; missing: string[] }
    | undefined;
  if (reply === undefined) return undefined;
  expect(reply.type).toBe("offline:cache-diff:result");
  return reply.missing;
};

describe("the generated worker's cache diff", () => {
  it("reports exactly the assets missing from the assets cache", async () => {
    const worker = buildWorker();
    worker.cacheContents.set("assets-cache", new Set(["/main.js"]));

    expect(await diff(worker, ["/main.js", "/vendor.js", "/lazy.js"])).toEqual([
      "/vendor.js",
      "/lazy.js",
    ]);
  });

  it("answers an entirely cached list with an empty array", async () => {
    const worker = buildWorker();
    worker.cacheContents.set("assets-cache", new Set(["/main.js", "/vendor.js"]));

    expect(await diff(worker, ["/main.js", "/vendor.js"])).toEqual([]);
  });

  it("resolves SPA routes to the index entry of the index cache", async () => {
    const worker = buildWorker();
    worker.cacheContents.set("custom-index-cache", new Set(["/index.html"]));

    // Every SPA route is backed by the one cached index document.
    expect(await diff(worker, ["/dashboard", "/dashboard/reports", "/"])).toEqual([]);
  });

  it("reports SPA routes as missing when the index is not cached", async () => {
    const worker = buildWorker();
    expect(await diff(worker, ["/dashboard"])).toEqual(["/dashboard"]);
  });

  it("looks data-group URLs up in their own cache", async () => {
    const worker = buildWorker();
    worker.cacheContents.set("data-group-api", new Set(["/api/users"]));

    expect(await diff(worker, ["/api/users", "/api/orders"])).toEqual(["/api/orders"]);
  });

  it("matches data groups by compiled glob pattern too", async () => {
    const worker = buildWorker({
      dataGroups: [{ name: "images", urls: [], patterns: ["^/images/.*\\.png$"] }],
    });
    worker.cacheContents.set("data-group-images", new Set(["/images/logo.png"]));

    expect(await diff(worker, ["/images/logo.png", "/images/hero.png"])).toEqual([
      "/images/hero.png",
    ]);
  });

  it("reports anything this worker does not cache as missing", async () => {
    const worker = buildWorker();
    // Not an asset, not a SPA route, not in a data group — the worker has
    // nowhere to have cached it, exactly like the cache-only branch failing.
    expect(await diff(worker, ["/somewhere-else.js"])).toEqual(["/somewhere-else.js"]);
  });

  it("compares by pathname, so a query string does not hide a cached asset", async () => {
    const worker = buildWorker();
    worker.cacheContents.set("assets-cache", new Set(["/main.js"]));

    // The worker caches under a bare pathname, so this must not read as missing.
    expect(await diff(worker, [`${ORIGIN}/main.js?v=2`])).toEqual([]);
  });

  it("honors the deployment path", async () => {
    const worker = buildWorker({
      deploymentPath: "/client",
      criticalAssets: ["/client/main.js"],
      lazyLoadAssets: [],
      dataGroups: [],
    });
    worker.cacheContents.set("assets-cache", new Set(["/client/main.js"]));
    worker.cacheContents.set("custom-index-cache", new Set(["/client/index.html"]));

    expect(await diff(worker, ["/client/main.js", "/client/dashboard"])).toEqual([]);
  });

  it("ignores messages that are not a cache diff", async () => {
    const worker = buildWorker();
    expect(await worker.postMessage({ type: "something-else" })).toBeUndefined();
    expect(await worker.postMessage({ type: "offline:cache-diff" })).toBeUndefined();
    expect(await worker.postMessage(null)).toBeUndefined();
  });
});
