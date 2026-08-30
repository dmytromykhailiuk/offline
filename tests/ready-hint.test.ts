import { afterEach, describe, expect, it, vi } from "vitest";
import { OfflineTracker } from "../src/index";
import {
  cleanup,
  flushAsync,
  initTracker,
  installServiceWorkerMock,
  setupEnv,
  waitForReady,
} from "./helpers";

afterEach(cleanup);

const HINT_KEY = "__OFFLINE_READY_HINT__";

describe("wasOfflineReadyLastSession", () => {
  it("throws before init(), like every other member", () => {
    expect(() => OfflineTracker.wasOfflineReadyLastSession).toThrow(
      "[offline] OfflineTracker.init() must be called before using wasOfflineReadyLastSession",
    );
  });

  it("is false on a first-ever visit", async () => {
    const env = await setupEnv();
    installServiceWorkerMock(env);
    env.criticalList = [];
    initTracker();
    expect(OfflineTracker.wasOfflineReadyLastSession).toBe(false);
  });

  it("remembers readiness for the next session", async () => {
    const env = await setupEnv();
    installServiceWorkerMock(env);
    env.criticalList = ["/main.js"];
    env.cached.add("/main.js");

    initTracker();
    await waitForReady();
    expect(localStorage.getItem(HINT_KEY)).toBe("1");

    // A reload: same storage, fresh tracker.
    OfflineTracker.destroy();
    initTracker();
    expect(OfflineTracker.wasOfflineReadyLastSession).toBe(true);
  });

  it("records the drop back to not-ready", async () => {
    const env = await setupEnv();
    const swMock = installServiceWorkerMock(env);
    env.criticalList = ["/main.js"];
    env.cached.add("/main.js");

    initTracker();
    await waitForReady();
    expect(localStorage.getItem(HINT_KEY)).toBe("1");

    // A new worker means a new, empty cache — readiness is withdrawn.
    env.cached.delete("/main.js");
    swMock.emitControllerChange();
    await flushAsync();
    expect(OfflineTracker.isOfflineReady).toBe(false);
    expect(localStorage.getItem(HINT_KEY)).toBe("0");
  });

  it("is only a hint — it never stands in for the real cache state", async () => {
    const env = await setupEnv();
    installServiceWorkerMock(env);
    env.criticalList = ["/main.js"];
    env.cached.add("/main.js");
    initTracker();
    await waitForReady();
    OfflineTracker.destroy();

    // The browser evicted Cache Storage but left localStorage alone, and the
    // app comes back offline — nothing can refill the cache.
    env.cached.clear();
    env.networkUp = false;

    const listener = vi.fn();
    initTracker();
    const unsubscribe = OfflineTracker.subscribe(listener);
    let resolved = false;
    void OfflineTracker.whenOfflineReady()
      .then(() => {
        resolved = true;
      })
      // cleanup()'s destroy() rejects it; the test only cares that it never
      // resolved.
      .catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(OfflineTracker.wasOfflineReadyLastSession).toBe(true);
    expect(OfflineTracker.isOfflineReady).toBe(false);
    expect(OfflineTracker.status).toEqual({
      criticalAssetsLoaded: false,
      lazyAssetsLoaded: false,
      allAssetsLoaded: false,
    });
    expect(listener).not.toHaveBeenCalled();
    expect(resolved).toBe(false);
    unsubscribe();
  });

  it("neither reads nor writes the hint when disabled", async () => {
    localStorage.setItem(HINT_KEY, "1");
    OfflineTracker.init({ disabled: true });
    expect(OfflineTracker.wasOfflineReadyLastSession).toBe(false);
    expect(localStorage.getItem(HINT_KEY)).toBe("1");
  });

  it("survives storage that throws on read and on write", async () => {
    const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage is blocked");
    });
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("storage is blocked");
    });
    try {
      const env = await setupEnv();
      installServiceWorkerMock(env);
      env.criticalList = ["/main.js"];
      env.cached.add("/main.js");

      initTracker();
      expect(OfflineTracker.wasOfflineReadyLastSession).toBe(false);
      await waitForReady();
      expect(getItem).toHaveBeenCalled();
      expect(setItem).toHaveBeenCalled();
    } finally {
      getItem.mockRestore();
      setItem.mockRestore();
    }
  });
});
