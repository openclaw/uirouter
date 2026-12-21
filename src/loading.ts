import type { MatchStore } from "./matches";
import {
  isRouteNotFound,
  isRouteRedirect,
  type PageDefinition,
  type RouteHookOptions,
  type RouteMatch,
  type RouteStaleReloadMode,
} from "./types";

type RouteDataResult<TData> = {
  data: TData | undefined;
  updatedAt: number;
};

type RouteLoadingOptions = {
  staleTime: number;
  staleReloadMode: RouteStaleReloadMode;
  preloadStaleTime: number;
  preloadGcTime: number;
  gcTime: number;
};

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export function createRouteLoading<TRouteId extends string, TLoadContext, TModule, TData>(
  options: RouteLoadingOptions,
  matchStore: MatchStore<TRouteId, TModule, TData>,
) {
  type Route = PageDefinition<TRouteId, TLoadContext, TModule, TData>;
  type Match = RouteMatch<TRouteId, TModule, TData>;
  const moduleCache = new Map<TRouteId, Promise<TModule>>();
  const inFlight = new Map<
    string,
    {
      signal: AbortSignal;
      module: Promise<TModule>;
      promise: Promise<void>;
    }
  >();
  const gcTimers = new Map<string, ReturnType<typeof globalThis.setTimeout>>();
  const freshTimeFor = (match: Match, route: Route, cause: RouteHookOptions["cause"]) =>
    match.preload || cause === "preload"
      ? (route.preloadStaleTime ?? options.preloadStaleTime)
      : (route.staleTime ?? options.staleTime);

  const isFresh = (match: Match, route: Route, cause: RouteHookOptions["cause"]) =>
    match.status === "success" &&
    !match.invalid &&
    (!route.loader || Date.now() - match.updatedAt < freshTimeFor(match, route, cause));

  const scheduleGc = (match: Match, route: Route) => {
    const previousTimer = gcTimers.get(match.id);
    if (previousTimer !== undefined) {
      globalThis.clearTimeout(previousTimer);
      gcTimers.delete(match.id);
    }
    if (match.isFetching || !matchStore.getCachedMatch(match.id)) {
      return;
    }
    const gcTime = match.preload
      ? (route.preloadGcTime ?? options.preloadGcTime)
      : (route.gcTime ?? options.gcTime);
    if (gcTime === Infinity) {
      return;
    }
    const remaining = gcTime - (Date.now() - match.updatedAt);
    if (remaining <= 0) {
      matchStore.removeCached(match.id);
      return;
    }
    const delay = Math.min(remaining, MAX_TIMEOUT_MS);
    const timer = globalThis.setTimeout(() => {
      if (gcTimers.get(match.id) !== timer) {
        return;
      }
      gcTimers.delete(match.id);
      const current = matchStore.getCachedMatch(match.id);
      if (!current || current.isFetching) {
        return;
      }
      if (Date.now() - current.updatedAt < gcTime) {
        scheduleGc(current, route);
      } else {
        matchStore.removeCached(match.id);
      }
    }, delay);
    gcTimers.set(match.id, timer);
    (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
  };

  const loadModule = async (route: Route, match: Match, signal: AbortSignal): Promise<TModule> => {
    signal.throwIfAborted();
    if (match.module !== undefined) {
      return match.module;
    }
    const cached = moduleCache.get(route.id);
    if (cached) {
      return cached;
    }
    const loaded = Promise.resolve(route.component());
    if (signal.aborted) {
      return loaded;
    }
    moduleCache.set(route.id, loaded);
    void loaded.catch(() => {
      if (moduleCache.get(route.id) === loaded) {
        moduleCache.delete(route.id);
      }
    });
    return loaded;
  };

  const loadData = async (
    match: Match,
    route: Route,
    context: TLoadContext,
    hookOptions: RouteHookOptions,
    force: boolean,
  ): Promise<RouteDataResult<TData>> => {
    const current = matchStore.getMatch(match.id) ?? match;
    if (!force && isFresh(current, route, hookOptions.cause)) {
      matchStore.updateMatch(current.id, (next) => ({
        ...next,
        preload: hookOptions.cause === "preload",
      }));
      return { data: current.data, updatedAt: current.updatedAt };
    }
    const data = await route.loader?.(context, { ...hookOptions, deps: current.deps });
    if (isRouteNotFound(data) || isRouteRedirect(data)) {
      throw data;
    }
    return { data, updatedAt: Date.now() };
  };

  const loadRoute = async (
    match: Match,
    route: Route,
    context: TLoadContext,
    hookOptions: RouteHookOptions,
    force: boolean,
    onComponentLoaded?: (module: TModule) => void,
  ): Promise<void> => {
    const existing = inFlight.get(match.id);
    if (existing && !existing.signal.aborted && !force) {
      if (onComponentLoaded) {
        await Promise.all([existing.promise, existing.module.then(onComponentLoaded)]);
      } else {
        await existing.promise;
      }
      return;
    }
    const current = matchStore.getMatch(match.id) ?? match;
    const fetchCount = current.fetchCount + 1;
    const invalidationCount = matchStore.invalidationCount(current.id);
    matchStore.updateMatch(match.id, (next) => ({
      ...next,
      isFetching: "loader",
      fetchCount,
    }));
    hookOptions.signal.throwIfAborted();
    const isCurrentFetch = () => {
      const stored = matchStore.getMatch(match.id);
      return (
        stored !== undefined &&
        stored.fetchCount === fetchCount &&
        stored.abortController.signal === hookOptions.signal &&
        !hookOptions.signal.aborted
      );
    };
    const dataPromise = loadData(current, route, context, hookOptions, force);
    const modulePromise = loadModule(route, current, hookOptions.signal);
    const visibleModulePromise = modulePromise.then((module) => {
      if (isCurrentFetch()) {
        matchStore.updateMatch(current.id, (next) => ({ ...next, module }));
        onComponentLoaded?.(module);
      }
      return module;
    });
    const promise = Promise.all([dataPromise, visibleModulePromise]).then(
      ([dataResult, module]) => {
        if (!isCurrentFetch()) {
          return;
        }
        const invalidatedDuringFetch =
          matchStore.invalidationCount(current.id) !== invalidationCount;
        matchStore.updateMatch(current.id, (next) => ({
          ...next,
          data: dataResult.data,
          module,
          status: "success",
          isFetching: false,
          error: undefined,
          invalid: invalidatedDuringFetch,
          preload: hookOptions.cause === "preload",
          updatedAt: dataResult.updatedAt,
        }));
        const resolved = matchStore.getMatch(current.id);
        if (resolved) {
          scheduleGc(resolved, route);
        }
      },
    );
    if (isCurrentFetch()) {
      inFlight.set(match.id, { signal: hookOptions.signal, module: visibleModulePromise, promise });
    }
    try {
      await promise;
    } catch (error) {
      if (isCurrentFetch()) {
        matchStore.updateMatch(match.id, (next) => ({
          ...next,
          status: "error",
          isFetching: false,
          error,
          updatedAt: Date.now(),
        }));
      }
      throw error;
    } finally {
      if (inFlight.get(match.id)?.promise === promise) {
        inFlight.delete(match.id);
      }
    }
  };

  return {
    loadRoute,
    scheduleGc,
    isFresh,
    shouldReloadInBackground: (route: Route) =>
      (route.staleReloadMode ?? options.staleReloadMode) === "background",
    clear() {
      const state = matchStore.getState();
      for (const match of [...state.matches, ...state.pendingMatches, ...state.cachedMatches]) {
        if (match.isFetching || match.status === "pending") {
          match.abortController.abort();
        }
      }
      for (const timer of gcTimers.values()) {
        globalThis.clearTimeout(timer);
      }
      gcTimers.clear();
      inFlight.clear();
      moduleCache.clear();
    },
  };
}
