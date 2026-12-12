import type {
  PageDefinition,
  RouteLocation,
  RouteMatch,
  RouterOptions,
  RouterState,
  RouterStateSelector,
} from "./types";

export type MatchStore<TRouteId extends string, TModule, TData> = {
  batch: (operation: () => void) => void;
  getState: () => RouterState<TRouteId, TModule, TData>;
  getMatch: (matchId: string) => RouteMatch<TRouteId, TModule, TData> | undefined;
  getCachedMatch: (matchId: string) => RouteMatch<TRouteId, TModule, TData> | undefined;
  getActiveMatch: () => RouteMatch<TRouteId, TModule, TData> | undefined;
  setLocation: (location: RouteLocation, resolvedLocation?: RouteLocation | null) => void;
  setStatus: (status: RouterState<TRouteId, TModule, TData>["status"]) => void;
  setActive: (match?: RouteMatch<TRouteId, TModule, TData>) => void;
  setPending: (match?: RouteMatch<TRouteId, TModule, TData>) => void;
  cacheMatch: (match: RouteMatch<TRouteId, TModule, TData>) => void;
  removeCached: (matchId: string) => void;
  updateMatch: (
    matchId: string,
    update: (match: RouteMatch<TRouteId, TModule, TData>) => RouteMatch<TRouteId, TModule, TData>,
  ) => boolean;
  invalidate: (routeId?: TRouteId) => void;
  clear: () => void;
  subscribe: (listener: (state: RouterState<TRouteId, TModule, TData>) => void) => () => boolean;
  subscribeSelector: <TSelected>(
    selector: RouterStateSelector<RouterState<TRouteId, TModule, TData>, TSelected>,
    listener: (next: TSelected) => void,
    equal?: (previous: TSelected, next: TSelected) => boolean,
  ) => () => boolean;
  subscribeMatch: (
    matchId: string,
    listener: (match: RouteMatch<TRouteId, TModule, TData> | undefined) => void,
  ) => () => boolean;
  invalidationCount: (matchId: string) => number;
};

export function matchIdForLocation(routeId: string, deps: string): string {
  // JSON escapes null characters, so this form cannot overlap a delimited id.
  if (routeId.includes("\u0000")) {
    return JSON.stringify([routeId, deps]);
  }
  return `${routeId}\u0000${deps}`;
}

export function createRouteMatch<TRouteId extends string, TModule, TData>(
  routeId: TRouteId,
  location: RouteLocation,
  deps: string,
  cause: RouteMatch<TRouteId, TModule, TData>["cause"],
  abortController: AbortController,
  preload = false,
): RouteMatch<TRouteId, TModule, TData> {
  return {
    id: matchIdForLocation(routeId, deps),
    routeId,
    location,
    deps,
    status: "pending",
    isFetching: false,
    updatedAt: 0,
    fetchCount: 0,
    abortController,
    cause,
    preload,
    invalid: false,
  };
}

export function createMatchStore<TRouteId extends string, TModule, TData>(): MatchStore<
  TRouteId,
  TModule,
  TData
> {
  type Match = RouteMatch<TRouteId, TModule, TData>;
  type State = RouterState<TRouteId, TModule, TData>;
  type Pool = Map<string, Match>;
  const active = new Map<string, Match>();
  const pending = new Map<string, Match>();
  const cached = new Map<string, Match>();
  const pools = [active, pending, cached];
  let listeners = new Set<(state: State) => void>();
  const matchListeners = new Map<string, Set<(match: Match | undefined) => void>>();
  let location = locationForPath("/");
  let resolvedLocation: RouteLocation | null = null;
  let status: State["status"] = "idle";
  const snapshots = new Map<Pool, readonly Match[]>();
  let transactionDepth = 0;
  let dirty = false;
  const changedMatchIds = new Set<string>();
  const invalidationCounts = new Map<string, number>();

  const snapshot = (pool: Pool) => {
    const previous = snapshots.get(pool);
    if (previous) {
      return previous;
    }
    const next = [...pool.values()];
    snapshots.set(pool, next);
    return next;
  };

  const readState = (): State => ({
    location,
    resolvedLocation,
    status,
    matches: snapshot(active),
    pendingMatches: snapshot(pending),
    cachedMatches: snapshot(cached),
  });

  const getMatch = (matchId: string) =>
    active.get(matchId) ?? pending.get(matchId) ?? cached.get(matchId);

  const subscribe = (listener: (state: State) => void) => {
    const current = listeners;
    current.add(listener);
    return () => current.delete(listener);
  };

  const notify = (matchId?: string) => {
    dirty = true;
    if (matchId) {
      changedMatchIds.add(matchId);
    }
    if (transactionDepth > 0) {
      return;
    }
    const ids = [...changedMatchIds];
    changedMatchIds.clear();
    dirty = false;
    if (listeners.size > 0) {
      const next = readState();
      for (const listener of listeners) {
        listener(next);
      }
    }
    for (const id of ids) {
      const match = getMatch(id);
      for (const listener of matchListeners.get(id) ?? []) {
        listener(match);
      }
    }
  };

  const batch = (operation: () => void) => {
    transactionDepth += 1;
    try {
      operation();
    } finally {
      transactionDepth -= 1;
      if (transactionDepth === 0 && dirty) {
        notify();
      }
    }
  };

  const forgetInvalidationCount = (matchId: string | undefined) => {
    if (matchId !== undefined && !pools.some((pool) => pool.has(matchId))) {
      invalidationCounts.delete(matchId);
    }
  };

  const replaceMatch = (pool: Pool, previousId: string | undefined, next?: Match) => {
    if (previousId !== undefined && previousId !== next?.id && pool.delete(previousId)) {
      changedMatchIds.add(previousId);
    } else if (!next || pool.get(next.id) === next) {
      return;
    }
    if (next) {
      for (const other of pools) {
        if (other !== pool && other.delete(next.id)) {
          snapshots.delete(other);
        }
      }
      pool.set(next.id, next);
    }
    snapshots.delete(pool);
    notify(next?.id);
    forgetInvalidationCount(previousId);
  };

  return {
    batch,
    getState: readState,
    getMatch,
    getCachedMatch: (matchId) => cached.get(matchId),
    getActiveMatch: () => active.values().next().value,
    setLocation(nextLocation, nextResolvedLocation = resolvedLocation) {
      if (
        location.pathname === nextLocation.pathname &&
        location.search === nextLocation.search &&
        location.hash === nextLocation.hash &&
        resolvedLocation?.pathname === nextResolvedLocation?.pathname &&
        resolvedLocation?.search === nextResolvedLocation?.search &&
        resolvedLocation?.hash === nextResolvedLocation?.hash
      ) {
        return;
      }
      location = nextLocation;
      resolvedLocation = nextResolvedLocation;
      notify();
    },
    setStatus(nextStatus) {
      if (status === nextStatus) {
        return;
      }
      status = nextStatus;
      notify();
    },
    setActive: (match) => replaceMatch(active, active.keys().next().value, match),
    setPending: (match) => replaceMatch(pending, pending.keys().next().value, match),
    cacheMatch: (match) => replaceMatch(cached, match.id, match),
    removeCached: (matchId) => replaceMatch(cached, matchId),
    updateMatch(matchId, update) {
      const pool = pools.find((candidate) => candidate.has(matchId));
      const current = pool?.get(matchId);
      if (!pool || !current) {
        return false;
      }
      const next = update(current);
      if (next !== current) {
        pool.set(matchId, next);
        snapshots.delete(pool);
        notify(matchId);
      }
      return true;
    },
    invalidate(routeId) {
      batch(() => {
        for (const pool of pools) {
          for (const [id, match] of pool) {
            if (routeId === undefined || match.routeId === routeId) {
              invalidationCounts.set(id, (invalidationCounts.get(id) ?? 0) + 1);
              pool.set(id, {
                ...match,
                invalid: true,
                ...(match.status === "error" || match.status === "notFound"
                  ? { status: "pending" as const, error: undefined }
                  : {}),
              });
              snapshots.delete(pool);
              notify(id);
            }
          }
        }
      });
    },
    clear() {
      try {
        batch(() => {
          invalidationCounts.clear();
          for (const pool of pools) {
            for (const id of pool.keys()) {
              changedMatchIds.add(id);
            }
            if (pool.size > 0) {
              pool.clear();
              snapshots.delete(pool);
            }
          }
          location = locationForPath("/");
          resolvedLocation = null;
          status = "idle";
          notify();
        });
      } finally {
        listeners.clear();
        listeners = new Set();
        for (const group of matchListeners.values()) {
          group.clear();
        }
        matchListeners.clear();
      }
    },
    subscribe,
    subscribeSelector(selector, listener, equal = Object.is) {
      let previous = selector(readState());
      return subscribe((state) => {
        const next = selector(state);
        if (equal(previous, next)) {
          return;
        }
        previous = next;
        listener(next);
      });
    },
    invalidationCount: (matchId) => invalidationCounts.get(matchId) ?? 0,
    subscribeMatch(matchId, listener) {
      const current = matchListeners.get(matchId) ?? new Set();
      current.add(listener);
      matchListeners.set(matchId, current);
      return () => {
        if (matchListeners.get(matchId) !== current || !current.delete(listener)) {
          return false;
        }
        if (current.size === 0) {
          matchListeners.delete(matchId);
        }
        return true;
      };
    },
  };
}

export function normalizeRouteBasePath(basePath: string): string {
  const value = basePath.trim();
  if (!value || value === "/") {
    return "";
  }
  const withSlash = value.startsWith("/") ? value : `/${value}`;
  return withSlash.endsWith("/") ? withSlash.slice(0, -1) : withSlash;
}

export function normalizeRoutePath(path: string): string {
  return normalizeRouteBasePath(path) || "/";
}

function withoutTrailingSlashes(path: string): string {
  let end = path.length;
  while (path[end - 1] === "/") {
    end--;
  }
  return path.slice(0, end);
}

function pathKey(path: string): string {
  const normalized = withoutTrailingSlashes(normalizeRoutePath(path).toLowerCase());
  const key = normalized.endsWith("/index.html")
    ? withoutTrailingSlashes(normalized.slice(0, -"/index.html".length))
    : normalized;
  return key || "/";
}

export function normalizeLocation(location: RouteLocation): RouteLocation {
  return {
    pathname: normalizeRoutePath(location.pathname),
    search: location.search,
    hash: location.hash,
  };
}

function pathnameWithoutBase(pathname: string, basePath: string): string {
  const base = normalizeRouteBasePath(basePath);
  const path = normalizeRoutePath(pathname);
  if (path === base) {
    return "/";
  }
  return base && path.startsWith(`${base}/`) ? path.slice(base.length) : path;
}

export function compileRoutes<TRouteId extends string, TLoadContext, TModule, TData>(
  routes: RouterOptions<TRouteId, TLoadContext, TModule, TData>["routes"],
) {
  const byId = new Map<TRouteId, PageDefinition<TRouteId, TLoadContext, TModule, TData>>();
  const byPath = new Map<string, TRouteId>();

  for (const route of routes) {
    if (byId.has(route.id)) {
      throw new Error(`Duplicate route id "${route.id}".`);
    }
    const normalizedRoute = { ...route, path: normalizeRoutePath(route.path) };
    byId.set(route.id, normalizedRoute);
    for (const candidate of [normalizedRoute.path, ...(route.aliases ?? [])]) {
      const key = pathKey(candidate);
      const existing = byPath.get(key);
      if (existing !== undefined && existing !== route.id) {
        throw new Error(`Duplicate route path "${candidate}".`);
      }
      byPath.set(key, route.id);
    }
  }

  return {
    byId,
    pathForRoute(this: void, routeId: TRouteId, basePath = "") {
      const route = byId.get(routeId);
      if (!route) {
        throw new Error(`Unknown route id "${routeId}".`);
      }
      return `${normalizeRouteBasePath(basePath)}${route.path}`;
    },
    routeIdFromPath(this: void, pathname: string, basePath = "") {
      const key = pathKey(pathnameWithoutBase(pathname, basePath));
      return byPath.get(key) ?? null;
    },
  };
}

export function locationForPath(path: string): RouteLocation {
  const hashIndex = path.indexOf("#");
  const beforeHash = hashIndex < 0 ? path : path.slice(0, hashIndex);
  const searchIndex = beforeHash.indexOf("?");
  return {
    pathname: normalizeRoutePath(searchIndex < 0 ? beforeHash : beforeHash.slice(0, searchIndex)),
    search: searchIndex < 0 ? "" : beforeHash.slice(searchIndex),
    hash: hashIndex < 0 ? "" : path.slice(hashIndex),
  };
}
