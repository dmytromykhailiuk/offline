import { afterEach, describe, expect, it } from "vitest";
import { OfflineTracker } from "../src/index";
import {
  cleanup,
  initTracker,
  installServiceWorkerMock,
  setupEnv,
  waitFor,
  waitForReady,
} from "./helpers";

afterEach(cleanup);

/** Comfortably past the bulk threshold, so the diff path is taken. */
const manyAssets = (count = 30): string[] =>
  Array.from({ length: count }, (_, index) => `/chunk-${index}.js`);

const cacheOnlyRequests = (requests: Array<{ cacheOnly: boolean }>): number =>
  requests.filter((request) => request.cacheOnly).length;

describe("bulk cache diff", () => {
  it("checks a whole list in one message instead of one request per asset", async () => {
    const env = await setupEnv();
    const swMock = installServiceWorkerMock(env);
    swMock.cacheDiffMode = "respond";
    const assets = manyAssets();
    env.criticalList = assets;
    for (const asset of assets) env.cached.add(asset);

    initTracker();
    await waitForReady();

    expect(swMock.diffRequests).toHaveLength(1);
    expect(swMock.diffRequests[0]).toEqual(assets);
    expect(cacheOnlyRequests(env.requests)).toBe(0);
  });

  it("reports the missing assets, loads them and confirms with a second diff", async () => {
    const env = await setupEnv();
    const swMock = installServiceWorkerMock(env);
    swMock.cacheDiffMode = "respond";
    const assets = manyAssets();
    env.criticalList = assets;
    // Reachable but not cached: the diff has to say so, not report success.
    for (const asset of assets) env.available.add(asset);

    initTracker();
    await waitForReady();

    // The first diff found everything missing, the loads filled the cache and
    // a later diff confirmed it — all without a single cache-only probe.
    expect(swMock.diffRequests.length).toBeGreaterThanOrEqual(2);
    expect(swMock.diffRequests[0]).toEqual(assets);
    expect(cacheOnlyRequests(env.requests)).toBe(0);
    for (const asset of assets) expect(env.cached.has(asset)).toBe(true);
  });

  it("falls back to per-asset probes when the worker never answers", async () => {
    const env = await setupEnv();
    const swMock = installServiceWorkerMock(env);
    // "silent" is a worker generated before the message handler existed.
    swMock.cacheDiffMode = "silent";
    const assets = manyAssets();
    env.criticalList = assets;
    for (const asset of assets) env.cached.add(asset);

    initTracker();
    await waitForReady();

    expect(swMock.diffRequests).toHaveLength(1);
    expect(cacheOnlyRequests(env.requests)).toBe(assets.length);
  });

  it("stops asking a worker that timed out once", async () => {
    const env = await setupEnv();
    const swMock = installServiceWorkerMock(env);
    swMock.cacheDiffMode = "silent";
    const assets = manyAssets();
    env.criticalList = assets;
    // Nothing cached and nothing reachable — the check/retry loop spins.
    initTracker();
    await waitFor(() => cacheOnlyRequests(env.requests) >= assets.length * 3);

    // Many rounds, but the timeout was paid exactly once.
    expect(swMock.diffRequests).toHaveLength(1);
  });

  it("falls back when postMessage throws", async () => {
    const env = await setupEnv();
    const swMock = installServiceWorkerMock(env);
    swMock.cacheDiffMode = "throw";
    const assets = manyAssets();
    env.criticalList = assets;
    for (const asset of assets) env.cached.add(asset);

    initTracker();
    await waitForReady();

    expect(cacheOnlyRequests(env.requests)).toBe(assets.length);
  });

  it("falls back when the reply has the wrong shape", async () => {
    const env = await setupEnv();
    const swMock = installServiceWorkerMock(env);
    swMock.cacheDiffMode = "malformed";
    const assets = manyAssets();
    env.criticalList = assets;
    for (const asset of assets) env.cached.add(asset);

    initTracker();
    await waitForReady();

    expect(swMock.diffRequests).toHaveLength(1);
    expect(cacheOnlyRequests(env.requests)).toBe(assets.length);
  });

  it("does not message the worker for a short list", async () => {
    const env = await setupEnv();
    const swMock = installServiceWorkerMock(env);
    swMock.cacheDiffMode = "respond";
    env.criticalList = ["/a.js", "/b.js"];
    env.cached.add("/a.js");
    env.cached.add("/b.js");

    initTracker();
    await waitForReady();

    expect(swMock.diffRequests).toHaveLength(0);
    expect(cacheOnlyRequests(env.requests)).toBe(2);
  });

  it("keeps lazy assets on their own diff and gates readiness on both", async () => {
    const env = await setupEnv();
    const swMock = installServiceWorkerMock(env);
    swMock.cacheDiffMode = "respond";
    const critical = manyAssets();
    const lazy = Array.from({ length: 30 }, (_, index) => `/lazy-${index}.js`);
    env.criticalList = critical;
    for (const asset of critical) env.cached.add(asset);
    for (const asset of lazy) env.available.add(asset);

    initTracker({ additionalLazyLoadAssets: lazy });
    // Critical is cached from the start, lazy has to be fetched first.
    await waitFor(() => OfflineTracker.status.criticalAssetsLoaded);
    expect(OfflineTracker.isOfflineReady).toBe(false);

    await waitForReady();
    expect(cacheOnlyRequests(env.requests)).toBe(0);
    // Critical and lazy were asked separately, never as one merged list.
    expect(swMock.diffRequests.some((list) => list.length === critical.length)).toBe(true);
    expect(swMock.diffRequests.some((list) => list.length === lazy.length)).toBe(true);
  });
});
