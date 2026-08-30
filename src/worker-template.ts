/** The shape data groups take inside the generated worker. */
interface WorkerDataGroup {
  name: string;
  /** Pathname prefixes, already prefixed with `deploymentPath`. */
  urls: string[];
  /**
   * RegExp sources, compiled at build time (by the same `compilePattern` as
   * `criticalAssets`) from the config's glob patterns — the worker only
   * instantiates them.
   */
  patterns: string[];
  maxSize?: number;
}

/**
 * The service worker source, with `__OFFLINE_*__` tokens standing in for the
 * config values. Kept as plain JS (no template literals) so it can live
 * inside this template string untouched and needs no transpilation — esbuild
 * only minifies it.
 *
 * Deliberate deviations from the original hand-written worker:
 * - the auth header key honors the `authHeaderPath` config instead of a
 *   hardcoded `Authorization`;
 * - `dataGroups[].urls` arrive already prefixed with `deploymentPath` (done
 *   at generation time), otherwise they could never match under a non-root
 *   deployment;
 * - `dataGroups[].patterns` arrive as build-time-compiled RegExp sources;
 *   a request belongs to a group when its pathname starts with any of the
 *   group's `urls` OR matches any of its `patterns`;
 * - a `message` handler answers `offline:cache-diff` with the assets that are
 *   not cached, so the tracker can check a whole list in one round-trip
 *   instead of one `X-Cache-Only` request per asset.
 */
const WORKER_TEMPLATE = `"use strict";

var indexPath = __OFFLINE_INDEX_PATH__;
var spaRoutesPaths = __OFFLINE_SPA_ROUTES_PATHS__;
var deploymentPath = __OFFLINE_DEPLOYMENT_PATH__;
var authHeader = __OFFLINE_AUTH_HEADER__;
var dataGroups = __OFFLINE_DATA_GROUPS__;
var criticalAssets = __OFFLINE_CRITICAL_ASSETS__;
var lazyLoadAssets = __OFFLINE_LAZY_LOAD_ASSETS__;

var INDEX_CACHE_NAME = "custom-index-cache";
var ASSETS_CACHE_NAME = "assets-cache";

var allAssets = criticalAssets.concat(lazyLoadAssets);

dataGroups.forEach(function (group) {
  group.compiledPatterns = group.patterns.map(function (source) {
    return new RegExp(source);
  });
});

function joinPaths() {
  var parts = [];
  for (var i = 0; i < arguments.length; i++) {
    var part = String(arguments[i] == null ? "" : arguments[i]).replace(/^\\/|\\/$/g, "");
    if (part) parts.push(part);
  }
  return parts.join("/");
}

function fetchFromServer(resource, token) {
  var headers = { "Cache-Control": "no-cache" };
  if (token) headers[authHeader] = token;
  return fetch(resource, { method: "GET", headers: headers, cache: "no-store" });
}

function enforceMaxSize(cacheName, maxSize) {
  if (!maxSize || maxSize === Infinity) return Promise.resolve();
  return caches.open(cacheName).then(function (cache) {
    return cache.keys().then(function (keys) {
      if (keys.length <= maxSize) return undefined;
      return cache.delete(keys[0]).then(function () {
        return enforceMaxSize(cacheName, maxSize);
      });
    });
  });
}

function matchDataGroup(pathname) {
  return dataGroups.find(function (group) {
    return (
      group.urls.some(function (prefix) {
        return pathname.startsWith(prefix);
      }) ||
      group.compiledPatterns.some(function (regexp) {
        return regexp.test(pathname);
      })
    );
  });
}

function isSpaRoutePath(pathname) {
  return Boolean(
    spaRoutesPaths.some(function (spaRoutesPath) {
      return pathname.startsWith("/" + joinPaths(deploymentPath, spaRoutesPath));
    }) ||
      pathname === "/" + joinPaths(deploymentPath, "") + "/" ||
      pathname === "/" + joinPaths(deploymentPath, "") ||
      pathname === "/" + joinPaths(deploymentPath, indexPath)
  );
}

// Where a pathname is cached and under which key — the single answer both the
// cache-only branch of the fetch handler and the bulk diff below rely on. A
// null cacheName means the pathname is not something this worker caches.
function resolveCacheTarget(pathname) {
  if (isSpaRoutePath(pathname)) {
    return { cacheName: INDEX_CACHE_NAME, key: "/" + joinPaths(deploymentPath, indexPath) };
  }
  if (allAssets.indexOf(pathname) !== -1) {
    return { cacheName: ASSETS_CACHE_NAME, key: pathname };
  }
  var matchedGroup = matchDataGroup(pathname);
  if (matchedGroup) {
    return { cacheName: "data-group-" + matchedGroup.name, key: pathname };
  }
  return { cacheName: null, key: null };
}

// One cache.keys() per involved cache instead of one request per asset. The
// client asks for this in a single message; the per-asset X-Cache-Only probes
// remain as the fallback for workers generated before this handler existed.
function diffCachedAssets(assets) {
  var missing = [];
  var byCache = {};
  assets.forEach(function (asset) {
    var pathname;
    try {
      pathname = new URL(asset, self.location.origin).pathname;
    } catch (error) {
      missing.push(asset);
      return;
    }
    var target = resolveCacheTarget(pathname);
    if (!target.cacheName) {
      missing.push(asset);
      return;
    }
    if (!byCache[target.cacheName]) byCache[target.cacheName] = [];
    byCache[target.cacheName].push({ asset: asset, key: target.key });
  });
  return Promise.all(
    Object.keys(byCache).map(function (cacheName) {
      return caches
        .open(cacheName)
        .then(function (cache) {
          return cache.keys();
        })
        .then(function (requests) {
          // Entries are stored under a bare pathname (cache.put(pathname, ...)),
          // so comparing pathnames reproduces what cache.match() would answer.
          var stored = {};
          requests.forEach(function (request) {
            stored[new URL(request.url).pathname] = true;
          });
          byCache[cacheName].forEach(function (entry) {
            if (!stored[entry.key]) missing.push(entry.asset);
          });
        });
    })
  ).then(function () {
    return missing;
  });
}

function getRequestOnlyFromCache(cacheName, pathname) {
  if (!cacheName || !pathname) {
    return Response.error();
  }
  return caches.open(cacheName).then(function (cache) {
    return cache.match(pathname).then(function (cachedResp) {
      if (cachedResp) {
        return cachedResp.clone();
      }
      return Response.error();
    });
  });
}

function networkFirst(pathname, cacheName, token) {
  return fetchFromServer(pathname, token)
    .then(function (resp) {
      if (resp && resp.ok && resp.status < 400) {
        return caches.open(cacheName).then(function (cache) {
          return cache.put(pathname, resp.clone()).then(function () {
            return resp;
          });
        });
      }
      throw new Error("Bad response!");
    })
    .catch(function () {
      return getRequestOnlyFromCache(cacheName, pathname);
    });
}

function cacheFirst(pathname, cacheName, token, maxCacheSize) {
  return caches.open(cacheName).then(function (cache) {
    return cache.match(pathname).then(function (cachedResp) {
      if (cachedResp) {
        return cachedResp.clone();
      }
      return fetchFromServer(pathname, token)
        .then(function (resp) {
          if (resp && resp.ok && resp.status < 400) {
            return cache
              .put(pathname, resp.clone())
              .then(function () {
                return enforceMaxSize(cacheName, maxCacheSize || null);
              })
              .then(function () {
                return resp;
              });
          }
          return resp;
        })
        .catch(function () {
          return cachedResp || Response.error();
        });
    });
  });
}

self.addEventListener("install", function () {
  self.skipWaiting();
});

self.addEventListener("activate", function (event) {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("message", function (event) {
  var data = event.data;
  if (!data || data.type !== "offline:cache-diff" || !Array.isArray(data.assets)) return;
  var port = event.ports && event.ports[0];
  if (!port) return;
  diffCachedAssets(data.assets)
    .then(function (missing) {
      port.postMessage({ type: "offline:cache-diff:result", missing: missing });
    })
    .catch(function () {
      // Staying silent lets the client time out and fall back to per-asset
      // probes — a wrong diff would be worse than a slow one.
    });
});

self.addEventListener("fetch", function (event) {
  var url = new URL(event.request.url);
  var token = event.request.headers.get(authHeader);
  var cacheOnly = event.request.headers.get("X-Cache-Only") === "true";

  if (cacheOnly) {
    var target = resolveCacheTarget(url.pathname);
    event.respondWith(getRequestOnlyFromCache(target.cacheName, target.key));
    return;
  }

  if (isSpaRoutePath(url.pathname)) {
    event.respondWith(
      networkFirst("/" + joinPaths(deploymentPath, indexPath), INDEX_CACHE_NAME, token),
    );
    return;
  }

  if (allAssets.indexOf(url.pathname) !== -1) {
    event.respondWith(cacheFirst(url.pathname, ASSETS_CACHE_NAME, token));
    return;
  }

  var matchedGroup = matchDataGroup(url.pathname);
  if (matchedGroup) {
    event.respondWith(
      cacheFirst(url.pathname, "data-group-" + matchedGroup.name, token, matchedGroup.maxSize),
    );
  }
});
`;

export interface WorkerTemplateVariables {
  indexPath: string;
  spaRoutesPaths: string[];
  deploymentPath: string;
  authHeader: string;
  dataGroups: WorkerDataGroup[];
  criticalAssets: string[];
  lazyLoadAssets: string[];
}

// split/join instead of String#replaceAll — the lib target is ES2020, and a
// JSON-stringified value must not be re-scanned for `$`-patterns anyway.
const substitute = (source: string, token: string, value: unknown): string =>
  source.split(token).join(JSON.stringify(value));

/**
 * Substitute every `__OFFLINE_*__` token with its JSON-serialized value —
 * injection-safe for strings, arrays and objects alike.
 */
export const buildServiceWorkerSource = (variables: WorkerTemplateVariables): string => {
  let source = WORKER_TEMPLATE;
  source = substitute(source, "__OFFLINE_INDEX_PATH__", variables.indexPath);
  source = substitute(source, "__OFFLINE_SPA_ROUTES_PATHS__", variables.spaRoutesPaths);
  source = substitute(source, "__OFFLINE_DEPLOYMENT_PATH__", variables.deploymentPath);
  source = substitute(source, "__OFFLINE_AUTH_HEADER__", variables.authHeader);
  source = substitute(source, "__OFFLINE_DATA_GROUPS__", variables.dataGroups);
  source = substitute(source, "__OFFLINE_CRITICAL_ASSETS__", variables.criticalAssets);
  source = substitute(source, "__OFFLINE_LAZY_LOAD_ASSETS__", variables.lazyLoadAssets);
  return source;
};
