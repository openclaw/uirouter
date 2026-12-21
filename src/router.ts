import { createRouteLoading } from "./loading";
import {
  compileRoutes,
  createMatchStore,
  createRouteMatch,
  locationForPath,
  matchIdForLocation,
  normalizeLocation,
} from "./matches";
import {
  isRouteNotFound,
  isRouteRedirect,
  type RouteHookOptions,
  type RouteLocation,
  type RouteLoadCause,
  type RouteMatch,
  type Router,
  type RouterHistory,
  type RouterNavigationOptions,
  type RouterOptions,
} from "./types";

const DEFAULT_STALE_TIME = 0;
const DEFAULT_STALE_RELOAD_MODE = "background" as const;
const DEFAULT_PRELOAD_STALE_TIME = 30_000;
const DEFAULT_GC_TIME = 30 * 60_000;
const MAX_REDIRECT_HOPS = 10;

type RedirectFollowState = {
  hops: number;
  seen: Set<string>;
};

function locationKey(location: RouteLocation): string {
  const normalized = normalizeLocation(location);
  return `${normalized.pathname}${normalized.search}${normalized.hash}`;
}

function beginRedirectFollow(
  from: RouteLocation,
  to: RouteLocation,
  previous?: RedirectFollowState,
): RedirectFollowState {
  const hops = (previous?.hops ?? 0) + 1;
  const seen = previous?.seen ?? new Set<string>();
  const fromKey = locationKey(from);
  const toKey = locationKey(to);
  seen.add(fromKey);
  if (hops > MAX_REDIRECT_HOPS) {
    throw new Error(
      `Redirect hop limit of ${MAX_REDIRECT_HOPS} exceeded while following ${fromKey} -> ${toKey}.`,
    );
  }
  if (seen.has(toKey)) {
    throw new Error(`Redirect cycle detected: ${[...seen, toKey].join(" -> ")}.`);
  }
  return { hops, seen };
}

export function createRouter<
  TRouteId extends string,
  TLoadContext = unknown,
  TModule = unknown,
  TData = unknown,
>(
  options: RouterOptions<TRouteId, TLoadContext, TModule, TData>,
): Router<TRouteId, TLoadContext, TModule, TData> {
  const compiled = compileRoutes(options.routes);
  const matches = createMatchStore<TRouteId, TModule, TData>();
  const loading = createRouteLoading<TRouteId, TLoadContext, TModule, TData>(
    {
      staleTime: options.staleTime ?? DEFAULT_STALE_TIME,
      staleReloadMode: options.defaultStaleReloadMode ?? DEFAULT_STALE_RELOAD_MODE,
      preloadStaleTime: options.preloadStaleTime ?? DEFAULT_PRELOAD_STALE_TIME,
      preloadGcTime: options.preloadGcTime ?? DEFAULT_GC_TIME,
      gcTime: options.gcTime ?? DEFAULT_GC_TIME,
    },
    matches,
  );
  type Match = RouteMatch<TRouteId, TModule, TData>;
  type Transition = {
    from?: Match;
    leaving?: { controller: AbortController; owner: NavigationRun };
    failure?: { error: unknown };
  };
  type NavigationRun = {
    controller: AbortController;
    routeId: TRouteId;
    matchId: string;
    location: RouteLocation;
    promise?: Promise<void>;
    follow?: (replacement: Promise<void>) => void;
    transition?: Transition;
    finishAfterLeave?: () => Promise<void>;
    entering?: boolean;
    refreshAfterEnter?: { context: TLoadContext };
  };

  let history: RouterHistory | undefined;
  let basePath = "";
  let stopHistory: (() => void) | undefined;
  let currentRun: NavigationRun | null = null;
  let lastContext: { value: TLoadContext } | undefined;

  const locationForRoute = (routeId: TRouteId) =>
    locationForPath(compiled.pathForRoute(routeId, basePath));

  const writeHistory = (location: RouteLocation, mode: RouterNavigationOptions["history"]) => {
    if (mode && mode !== "none") {
      history?.[mode](location);
    }
  };

  const cancelCurrentRun = (continuing?: Transition) => {
    const cancelled = currentRun;
    currentRun = null;
    if (cancelled?.transition !== continuing) {
      cancelled?.transition?.leaving?.controller.abort();
    }
    cancelled?.controller.abort();
  };

  const trackCompletion = (run: NavigationRun, execute: () => Promise<void>) => {
    const completion = new Promise<void>((resolve, reject) => {
      run.follow = resolve;
      execute().then(resolve, reject);
    });
    run.promise = completion;
    return completion;
  };

  const runHook = async (
    match: Match | undefined,
    hook: "onEnter" | "onLeave",
    context: TLoadContext,
    hookOptions: RouteHookOptions,
  ): Promise<void> => {
    if (!match || !hookOptions.shouldRun()) {
      return;
    }
    const route = compiled.byId.get(match.routeId);
    await route?.[hook]?.(context, match.data, {
      ...hookOptions,
      location: match.location,
      deps: match.deps,
    });
  };

  const cacheStoredMatch = (candidate: Match | undefined): void => {
    if (!candidate) {
      return;
    }
    const current = matches.getMatch(candidate.id);
    if (current?.status !== "success") {
      return;
    }
    const cached = current.abortController.signal.aborted
      ? { ...current, abortController: new AbortController(), isFetching: false as const }
      : current;
    matches.cacheMatch(cached);
    const route = compiled.byId.get(current.routeId);
    if (route) {
      loading.scheduleGc(cached, route);
    }
  };

  const navigate = async (
    routeId: TRouteId,
    context: TLoadContext,
    navigationOptions: RouterNavigationOptions = {},
    requestedLocation = locationForRoute(routeId),
    redirectFollow?: RedirectFollowState,
  ): Promise<void> => {
    const route = compiled.byId.get(routeId);
    if (!route) {
      throw new Error(`Unknown route id "${routeId}".`);
    }

    lastContext = { value: context };
    const revalidating = navigationOptions.revalidate === true;
    const location = normalizeLocation(requestedLocation);
    const previous = matches.getActiveMatch();
    const deps = route.loaderDeps?.(context, location) ?? "";
    const sameRoute = previous?.routeId === routeId;
    const matchId = matchIdForLocation(routeId, deps);
    const sameMatch = previous?.id === matchId;
    const cached = matches.getCachedMatch(matchId);
    const cachedReady =
      !sameMatch && cached?.status === "success" && cached.module !== undefined && !cached.invalid;
    const cachedFresh =
      !revalidating && cachedReady && loading.isFresh(cached, route, "navigation");
    const backgroundReload =
      (sameMatch &&
        revalidating &&
        previous.status === "success" &&
        previous.module !== undefined) ||
      (cachedReady && !cachedFresh && loading.shouldReloadInBackground(route));

    writeHistory(location, navigationOptions.history);

    const ongoing = currentRun;
    if (
      !redirectFollow &&
      ongoing?.matchId === matchId &&
      (!revalidating || ongoing.entering) &&
      ongoing.promise &&
      !ongoing.controller.signal.aborted
    ) {
      if (revalidating || ongoing.refreshAfterEnter) {
        ongoing.refreshAfterEnter = { context };
      }
      ongoing.location = location;
      matches.batch(() => {
        matches.updateMatch(matchId, (current) => ({ ...current, location }));
        matches.setLocation(location);
      });
      await (ongoing.transition?.leaving?.owner.promise ?? ongoing.promise);
      return;
    }

    if (sameMatch && previous.status === "success" && !previous.invalid && !revalidating) {
      cancelCurrentRun();
      matches.batch(() => {
        matches.updateMatch(previous.id, (current) => ({ ...current, location }));
        matches.setPending();
        matches.setLocation(location, location);
        matches.setStatus("success");
      });
      return;
    }

    let transition: Transition | undefined;
    if (redirectFollow && ongoing?.transition) {
      if (ongoing.transition.from?.routeId !== routeId) {
        transition = ongoing.transition;
      }
    } else if (revalidating && ongoing?.routeId === routeId) {
      transition = ongoing.transition;
    } else if (!sameRoute) {
      transition = { from: previous };
    }
    cancelCurrentRun(transition);
    const reusable = sameMatch ? previous : cached;
    const forceLoad = revalidating || Boolean(cached?.invalid);
    if (forceLoad && reusable?.isFetching) {
      reusable.abortController.abort();
    }
    const sharedController =
      reusable?.isFetching && !reusable.abortController.signal.aborted
        ? reusable.abortController
        : undefined;
    const controller = sharedController ?? new AbortController();
    const cause: RouteLoadCause = revalidating ? "revalidate" : "navigation";
    const match: Match = reusable
      ? {
          ...reusable,
          location,
          abortController: controller,
          cause,
          error: undefined,
          invalid: sameMatch || reusable.invalid,
          isFetching: sameMatch || sharedController ? "loader" : false,
        }
      : createRouteMatch(routeId, location, deps, cause, controller);
    const activatedCachedMatch =
      cachedReady && (cachedFresh || backgroundReload)
        ? {
            ...match,
            isFetching: backgroundReload ? ("loader" as const) : (false as const),
          }
        : undefined;
    let targetPublished = Boolean(activatedCachedMatch);
    const run: NavigationRun = {
      controller,
      routeId,
      matchId,
      location,
      transition,
    };
    currentRun = run;
    const hookOptions: RouteHookOptions = {
      signal: controller.signal,
      shouldRun: () => currentRun === run && !controller.signal.aborted,
      revalidating,
      location,
      deps,
      cause,
    };

    const execute = async () => {
      if (activatedCachedMatch) {
        matches.batch(() => {
          cacheStoredMatch(previous);
          matches.setActive(activatedCachedMatch);
          matches.setPending();
          matches.setLocation(location, location);
          matches.setStatus("success");
        });
      } else {
        matches.batch(() => {
          if (sameMatch) {
            matches.updateMatch(match.id, () => match);
          } else {
            matches.setPending(match);
          }
          matches.setLocation(location);
          matches.setStatus(backgroundReload ? "success" : "loading");
        });
      }
      if (!hookOptions.shouldRun()) {
        return;
      }

      try {
        await loading.loadRoute(match, route, context, hookOptions, forceLoad, (module) => {
          if (!hookOptions.shouldRun() || matches.getActiveMatch()?.id === match.id) {
            return;
          }
          const loadedMatch = matches.getMatch(match.id);
          if (!loadedMatch) {
            return;
          }
          targetPublished = true;
          matches.batch(() => {
            cacheStoredMatch(previous);
            matches.setActive({ ...loadedMatch, module });
            matches.setPending();
            matches.setLocation(run.location, run.location);
          });
        });
      } catch (error) {
        if (!hookOptions.shouldRun()) {
          return;
        }
        let failure = error;
        if (isRouteRedirect(error)) {
          let follow: RedirectFollowState | undefined;
          try {
            follow = beginRedirectFollow(location, error.location, redirectFollow);
          } catch (redirectError) {
            failure = redirectError;
          }
          if (follow) {
            matches.batch(() => {
              matches.updateMatch(match.id, (current) => ({
                ...current,
                status: "redirected",
                isFetching: false,
                error,
                updatedAt: Date.now(),
              }));
              matches.setStatus("redirected");
            });
            if (!hookOptions.shouldRun()) {
              return;
            }
            await handleLocation(error.location, context, false, "replace", follow);
            return;
          }
        }
        const status = isRouteNotFound(failure) ? "notFound" : "error";
        const failedMatch = matches.getMatch(match.id);
        if (failedMatch) {
          matches.batch(() => {
            if (!targetPublished && !sameMatch) {
              cacheStoredMatch(previous);
            }
            matches.updateMatch(match.id, (current) => ({
              ...current,
              status,
              isFetching: false,
              error: failure,
              updatedAt: Date.now(),
            }));
            if (!targetPublished) {
              matches.setActive(matches.getMatch(match.id) ?? failedMatch);
            }
            matches.setPending();
            matches.setLocation(run.location, run.location);
            matches.setStatus(status);
          });
        } else {
          matches.setStatus(status);
        }
        if (hookOptions.shouldRun()) {
          currentRun = null;
          const leave = transition?.leaving;
          if (leave && run.promise) {
            leave.owner.follow?.(run.promise);
            leave.controller.abort();
          }
        }
        throw failure;
      }
      if (!hookOptions.shouldRun()) {
        return;
      }

      const loaded = matches.getMatch(match.id);
      if (!loaded) {
        return;
      }
      const resolvedMatch = { ...loaded, preload: false };
      matches.batch(() => {
        if (!targetPublished && !sameMatch) {
          cacheStoredMatch(previous);
        }
        matches.setActive(resolvedMatch);
        matches.setPending();
        matches.setLocation(run.location, run.location);
        matches.setStatus("success");
      });

      if (!hookOptions.shouldRun()) {
        return;
      }
      const finish = async () => {
        if (transition) {
          run.transition = undefined;
          run.entering = true;
          try {
            await runHook(resolvedMatch, "onEnter", context, hookOptions);
          } catch (error) {
            transition.failure ??= { error };
          }
        }
        if (!hookOptions.shouldRun()) {
          return;
        }
        if (transition?.failure) {
          const { error } = transition.failure;
          matches.batch(() => {
            matches.updateMatch(resolvedMatch.id, (current) => ({
              ...current,
              status: "error",
              error,
            }));
            matches.setStatus("error");
          });
          if (hookOptions.shouldRun()) {
            currentRun = null;
          }
          throw error;
        }
        currentRun = null;
        if (run.refreshAfterEnter) {
          await navigate(
            routeId,
            run.refreshAfterEnter.context,
            { revalidate: true },
            run.location,
          );
        }
      };

      if (transition?.leaving) {
        run.finishAfterLeave = finish;
        return;
      }
      if (transition?.from) {
        const from = transition.from;
        transition.from = undefined;
        const leave = new AbortController();
        transition.leaving = { controller: leave, owner: run };
        try {
          await runHook(from, "onLeave", context, {
            ...hookOptions,
            revalidating: false,
            signal: leave.signal,
            shouldRun: () => currentRun?.transition === transition && !leave.signal.aborted,
          });
        } catch (error) {
          if (!leave.signal.aborted) {
            transition.failure = { error };
          }
        }
        transition.leaving = undefined;
        if (currentRun !== run) {
          if (currentRun?.transition === transition) {
            const replacement = currentRun;
            await (replacement.finishAfterLeave
              ? trackCompletion(replacement, replacement.finishAfterLeave)
              : replacement.promise);
          }
          return;
        }
      }
      await finish();
    };
    const navigation = trackCompletion(run, execute);
    if (revalidating && ongoing?.routeId === routeId && ongoing !== transition?.leaving?.owner) {
      ongoing.follow?.(navigation);
    }
    if (backgroundReload && !revalidating) {
      void navigation.catch(() => undefined);
      return;
    }
    await navigation;
  };

  const handleLocation = async (
    location: RouteLocation,
    context: TLoadContext,
    revalidate = false,
    historyMode: RouterNavigationOptions["history"] = "none",
    redirectFollow?: RedirectFollowState,
  ): Promise<void> => {
    lastContext = { value: context };
    const normalized = normalizeLocation(location);
    const matched = compiled.routeIdFromPath(normalized.pathname, basePath);
    if (matched === null) {
      writeHistory(normalized, historyMode);
      cancelCurrentRun();
      matches.batch(() => {
        matches.setActive();
        matches.setPending();
        matches.setLocation(normalized, null);
        matches.setStatus("notFound");
      });
      return;
    }
    const refreshActive = revalidate && matches.getActiveMatch()?.routeId === matched;
    await navigate(
      matched,
      context,
      { history: historyMode, revalidate: refreshActive },
      normalized,
      redirectFollow,
    );
  };

  const preloadAtLocation = (
    routeId: TRouteId,
    context: TLoadContext,
    location: RouteLocation,
    redirectFollow?: RedirectFollowState,
  ): Promise<void> => {
    const route = compiled.byId.get(routeId);
    if (!route) {
      return Promise.reject(new Error(`Unknown route id "${routeId}".`));
    }
    lastContext = { value: context };
    const deps = route.loaderDeps?.(context, location) ?? "";
    const matchId = matchIdForLocation(routeId, deps);
    const existing = matches.getMatch(matchId);
    const active = matches.getActiveMatch();
    if (
      active?.id === matchId &&
      active.status !== "pending" &&
      !(active.status === "success" && active.invalid)
    ) {
      return Promise.resolve();
    }
    const match =
      existing ??
      createRouteMatch<TRouteId, TModule, TData>(
        routeId,
        location,
        deps,
        "preload",
        new AbortController(),
        true,
      );
    if (!existing) {
      matches.cacheMatch(match);
    }
    const controller = match.abortController;
    const cause = existing && !matches.getCachedMatch(matchId) ? match.cause : "preload";
    const hookOptions: RouteHookOptions = {
      signal: controller.signal,
      shouldRun: () => !controller.signal.aborted,
      revalidating: false,
      location,
      deps,
      cause,
    };
    return loading.loadRoute(match, route, context, hookOptions, false).catch((error: unknown) => {
      if (!hookOptions.shouldRun()) {
        return undefined;
      }
      matches.removeCached(match.id);
      if (isRouteRedirect(error)) {
        const follow = beginRedirectFollow(location, error.location, redirectFollow);
        return preloadLocation(error.location, context, follow);
      }
      return undefined;
    });
  };

  const preloadRoute = (routeId: TRouteId, context: TLoadContext): Promise<void> =>
    preloadAtLocation(routeId, context, locationForRoute(routeId));

  const preloadLocation = (
    location: RouteLocation,
    context: TLoadContext,
    redirectFollow?: RedirectFollowState,
  ): Promise<void> => {
    lastContext = { value: context };
    const normalized = normalizeLocation(location);
    const routeId = compiled.routeIdFromPath(normalized.pathname, basePath);
    return routeId === null
      ? Promise.resolve()
      : preloadAtLocation(routeId, context, normalized, redirectFollow);
  };

  const refreshTarget = (routeId?: TRouteId) => {
    const active = matches.getActiveMatch();
    const run = currentRun;
    if (run && !run.controller.signal.aborted) {
      if (routeId === undefined && run.matchId !== active?.id) {
        return undefined;
      }
      if (run.routeId === routeId) {
        return matches.getMatch(run.matchId);
      }
    }
    return routeId === undefined || active?.routeId === routeId ? active : undefined;
  };

  return {
    routes: [...compiled.byId.values()],
    getRoute: (routeId: TRouteId) => compiled.byId.get(routeId) ?? null,
    getMatch: matches.getMatch,
    preloadRoute,
    preloadLocation,
    invalidate(routeId) {
      matches.invalidate(routeId);
      const target = refreshTarget(routeId);
      return target && lastContext
        ? navigate(target.routeId, lastContext.value, { revalidate: true }, target.location)
        : Promise.resolve();
    },
    getState: matches.getState,
    subscribe: matches.subscribe,
    subscribeSelector: matches.subscribeSelector,
    subscribeMatch: matches.subscribeMatch,
    pathForRoute: compiled.pathForRoute,
    routeIdFromPath: compiled.routeIdFromPath,
    start(nextHistory: RouterHistory, nextBasePath: string, context: TLoadContext): Promise<void> {
      const previous = stopHistory;
      let unsubscribe: (() => void) | undefined;
      const detach = () => unsubscribe?.();
      stopHistory = detach;
      history = nextHistory;
      basePath = nextBasePath;
      lastContext = { value: context };
      previous?.();
      unsubscribe = nextHistory.listen((location) => {
        if (stopHistory === detach && lastContext) {
          void handleLocation(location, lastContext.value).catch(() => undefined);
        }
      });
      if (stopHistory !== detach) {
        unsubscribe();
        return Promise.resolve();
      }
      return handleLocation(nextHistory.location(), context, true);
    },
    navigate,
    navigateLocation(location: RouteLocation, context: TLoadContext): Promise<void> {
      return handleLocation(location, context);
    },
    revalidate(context: TLoadContext, routeId?: TRouteId): Promise<void> {
      const target = refreshTarget(routeId);
      const id = routeId ?? target?.routeId;
      return id === undefined
        ? Promise.resolve()
        : navigate(id, context, { revalidate: true }, target?.location);
    },
    stop() {
      const detach = stopHistory;
      stopHistory = undefined;
      detach?.();
      cancelCurrentRun();
      history = undefined;
      lastContext = undefined;
      loading.clear();
      matches.clear();
    },
  };
}
