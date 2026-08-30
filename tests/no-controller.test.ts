import { afterEach, describe, expect, it } from "vitest";
import { OfflineTracker } from "../src/index";
import {
  cleanup,
  flushAsync,
  initTracker,
  installServiceWorkerMock,
  setupEnv,
  waitFor,
  waitForReady,
} from "./helpers";

afterEach(cleanup);

/**
 * Nothing can be reported as cached while no worker controls the page: the
 * `X-Cache-Only` header only means something to the worker's fetch handler,
 * so uncontrolled it is a plain network GET that any server answers with 200.
 * Trusting it would report a full cache over an empty one.
 */
describe("no controlling service worker", () => {
  it("stays all-false while a worker is registered but not yet controlling", async () => {
    const env = await setupEnv();
    const swMock = installServiceWorkerMock(env);
    swMock.controller = null;
    // Everything is reachable over the network and nothing is cached — the
    // exact shape of a first visit.
    env.criticalList = ["/main.js", "/vendor.js"];
    env.available.add("/main.js");
    env.available.add("/vendor.js");

    initTracker();
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(OfflineTracker.isOfflineReady).toBe(false);
    expect(OfflineTracker.status).toEqual({
      criticalAssetsLoaded: false,
      lazyAssetsLoaded: false,
      allAssetsLoaded: false,
    });
    // Not a single cache question was asked.
    expect(env.requests.some((request) => request.cacheOnly)).toBe(false);
    expect(swMock.diffRequests).toHaveLength(0);
  });

  it("does not resolve whenOfflineReady() before a controller arrives", async () => {
    const env = await setupEnv();
    const swMock = installServiceWorkerMock(env);
    swMock.controller = null;
    env.criticalList = ["/main.js"];
    env.available.add("/main.js");

    initTracker();
    let resolved = false;
    void OfflineTracker.whenOfflineReady()
      .then(() => {
        resolved = true;
      })
      .catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(resolved).toBe(false);

    // The worker activates, claims the page and fires controllerchange.
    swMock.controller = { postMessage: () => undefined };
    env.cached.add("/main.js");
    swMock.emitControllerChange();

    await waitForReady();
    await flushAsync();
    expect(resolved).toBe(true);
  });

  it("an empty critical list is still not offline-ready without a controller", async () => {
    const env = await setupEnv();
    const swMock = installServiceWorkerMock(env);
    swMock.controller = null;
    // Nothing to verify — but with no worker there is no offline layer at all,
    // so "trivially cached" must not read as "ready to work offline".
    env.criticalList = [];

    initTracker();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(OfflineTracker.isOfflineReady).toBe(false);
  });

  it("stays all-false in a browser without service worker support", async () => {
    const env = await setupEnv();
    // No installServiceWorkerMock(): navigator.serviceWorker is absent.
    env.criticalList = ["/main.js"];
    env.available.add("/main.js");

    initTracker();
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(OfflineTracker.isOfflineReady).toBe(false);
    expect(env.requests.some((request) => request.cacheOnly)).toBe(false);
  });

  it("recovers on controllerchange and reports the real cache state", async () => {
    const env = await setupEnv();
    const swMock = installServiceWorkerMock(env);
    swMock.controller = null;
    env.criticalList = ["/main.js"];
    env.available.add("/main.js");

    initTracker();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(OfflineTracker.isOfflineReady).toBe(false);

    swMock.controller = { postMessage: () => undefined };
    swMock.emitControllerChange();

    // Now the probes reach the worker: the asset is loaded and confirmed.
    await waitForReady();
    await waitFor(() => env.cached.has("/main.js"));
  });
});
