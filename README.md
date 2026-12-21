# @openclaw/uirouter

Small, framework-agnostic router for OpenClaw UI surfaces. It handles route
matching, lazy component loading, data loading with caching and revalidation,
and reactive navigation state.

- ESM-only, TypeScript-first, zero runtime dependencies
- Bring-your-own history (browser, memory, or otherwise)
- Per-route loaders with preload, invalidation, and stale reload
- `notFound` / `redirect` loader control flow
- Fine-grained subscriptions (whole state, selector, or single match)

## Install

```sh
pnpm add @openclaw/uirouter
# or
npm install @openclaw/uirouter
# or
yarn add @openclaw/uirouter
```

Requires Node `^22.18.0 || >=24.11.0`. The package ships ESM and TypeScript
declarations only — there is no CommonJS build.

## Quick start

```ts
import { createRouter, definePage } from "@openclaw/uirouter";

const home = definePage({
  id: "home",
  path: "/",
  component: () => import("./pages/home.js"),
});

const chat = definePage({
  id: "chat",
  path: "/chat",
  component: () => import("./pages/chat.js"),
  loaderDeps: (context: { userId: string }) => context.userId,
  loader: async (context: { userId: string }, { signal }) => {
    const response = await fetch(`/api/threads/${context.userId}`, { signal });
    return response.json();
  },
});

const router = createRouter<"home" | "chat", { userId: string }>({
  routes: [home, chat],
});

await router.navigate("chat", { userId: "u_1" });
const { matches } = router.getState();
```

The first generic is the union of route ids; the second is the loader
**context** type — an arbitrary value you pass into every navigation so loaders
and hooks can read from session, auth, or DI without reaching for globals.

## History integration

The router does not bind to `window.history` directly. Provide a `RouterHistory`
adapter and call `router.start(history, basePath, context)`:

```ts
import type { RouterHistory, RouteLocation } from "@openclaw/uirouter";

const browserHistory: RouterHistory = {
  location: () => ({
    pathname: window.location.pathname,
    search: window.location.search,
    hash: window.location.hash,
  }),
  push: (loc) => window.history.pushState(null, "", serialize(loc)),
  replace: (loc) => window.history.replaceState(null, "", serialize(loc)),
  listen: (listener) => {
    const onPop = () => listener(browserHistory.location());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  },
};

function serialize(loc: RouteLocation): string {
  return `${loc.pathname}${loc.search}${loc.hash}`;
}

await router.start(browserHistory, "/app", { userId: "u_1" });
```

`start` matches the current location, runs its loader, and subscribes to
history changes. Call `router.stop()` to detach, clear caches, and release subscriptions. Subscribe again after restarting the router.
Late errors and redirects from cancelled preloads are ignored, including after
the router starts loading again.

Each `start` establishes its supplied context before subscribing, including
adapters that replay the location synchronously. Later history changes use the
latest context stored by navigation or preloading. Cache identity still depends
on `loaderDeps`; include session-dependent values there when data varies by session.
Location-based calls store their context even when no route matches the URL.

For programmatic navigation, use `navigate(routeId, context, options)` or
`navigateLocation(location, context)`. Pass `{ history: "push" | "replace" }`
to have the router update the underlying history.

## Loaders, deps, and caching

A `loader` returns the route data; `loaderDeps` derives a string key from
context and location. Two navigations that produce the same `(routeId, deps)`
share a match, so dependency-driven re-fetching is just a matter of returning
a different deps string. Pass the opaque `match.id` from router state to
`getMatch` and `subscribeMatch`.

Components and data load in parallel. Synchronous throws and rejected promises
both follow the router's error path; a failure in one task does not leave the
other task's rejection unhandled. Revalidation can retry a failed route.

```ts
definePage({
  id: "thread",
  path: "/thread",
  component: () => import("./pages/thread.js"),
  loaderDeps: (_, location) => new URLSearchParams(location.search).get("id") ?? "",
  loader: async (context, { signal, deps }) => {
    const response = await fetch(`/api/threads/${deps}`, { signal });
    return response.json();
  },
  staleTime: 30_000,
  gcTime: 5 * 60_000,
});
```

Per-route cache knobs (all optional, all in milliseconds):

| Option             | Default      | Meaning                                                             |
| ------------------ | ------------ | ------------------------------------------------------------------- |
| `staleTime`        | `0`          | How long a successful match is considered fresh.                    |
| `staleReloadMode`  | `background` | `background`: show cached data and refetch; `blocking`: wait.       |
| `preloadStaleTime` | `30_000`     | Freshness for matches produced by `preloadRoute`/`preloadLocation`. |
| `gcTime`           | `30 min`     | How long an unused cached match is kept.                            |
| `preloadGcTime`    | `30 min`     | GC for preloaded matches.                                           |

The same defaults can be set router-wide via `createRouter({ staleTime, defaultStaleReloadMode, preloadStaleTime, preloadGcTime, gcTime })`. Set `gcTime` or `preloadGcTime` to `Infinity` to disable expiry for the corresponding cache. Longer finite retention periods use timer intervals of at most `2^31-1` ms and still expire after the configured duration. `stop()` clears both caches.

## Redirects and not-found

Loaders signal control flow by **throwing** the result of `redirect()` or
`notFound()`. Returning them works too; the router treats both equivalently. A returned object with
`type: "redirect"` is a control result when its `location` contains string
`pathname`, `search`, and `hash` fields. Other redirect-shaped records are loader data.

```ts
import { definePage, notFound, redirect } from "@openclaw/uirouter";

definePage({
  id: "thread",
  path: "/thread",
  component: () => import("./pages/thread.js"),
  loader: async (context: { session: boolean }, { signal }) => {
    if (!context.session) {
      throw redirect({ pathname: "/login", search: "", hash: "" });
    }
    const response = await fetch(`/api/thread`, { signal });
    if (response.status === 404) throw notFound({ reason: "thread-missing" });
    return response.json();
  },
});
```

When a redirect is thrown during a real navigation (not a preload), the router
chases it with `history: "replace"`. Preload follows the same redirects in the
cache only. Both paths allow at most 10 redirects per call and reject repeated
normalized locations (including search and hash) with a `Redirect hop limit`
or `Redirect cycle detected` error. Even a terminating chain longer than 10
redirects rejects. Navigation publishes `"error"`; preload rejects without
changing the active route or router status. A new call starts a fresh budget. A `notFound`
sets the router status to `"notFound"` and exposes the payload on the match's
`error`.

Unmatched locations also produce `notFound` router state. Applications decide
how to present or redirect that state; the router does not choose a default
route.

## Subscriptions

`getState()` returns the current `RouterState`. To react to changes:

```ts
const unsubscribe = router.subscribe((state) => {
  render(state.matches[0]);
});

// Only fire when status changes
router.subscribeSelector(
  (state) => state.status,
  (status) => console.log(status),
);

// Watch a single match by id (e.g. for a preloaded route)
router.subscribeMatch(matchId, (match) => {
  if (match?.status === "success") prefetchAssets(match.module);
});
```

Selector subscriptions use `Object.is` by default; pass a custom `equal`
comparator for structural checks. Each of `matches`, `pendingMatches`, and
`cachedMatches` keeps its array reference while its entries stay the same.

When navigation joins an in-flight load, the requested location and the match's
location change in the same notification.

## Preloading, invalidation, and revalidation

```ts
await router.preloadRoute("chat", context);
await router.preloadLocation({ pathname: "/chat", search: "?t=1", hash: "" }, context);

await router.invalidate(); // mark all matches stale
await router.invalidate("chat"); // single route
await router.revalidate(context); // force refetch of the active match
```

An explicit refresh replaces a running load for the same match. Callers
waiting for the old load receive the replacement's result. A named
refresh keeps the pending destination's query and hash. Calling `invalidate()`
without an id marks every match stale and lets a navigation to another match
finish. A preload invalidated before it settles stays stale on completion.

Refreshing a transition runs each outstanding lifecycle hook once, even when
the previous match has already expired from the cache. A refresh during
`onLeave` can finish loading before that hook returns, so the hook can await
the new data. The navigation waits for leave to finish before entering the
refreshed page and reports any hook failure other than cancellation.

During `onEnter`, same-match refreshes share a follow-up load with the latest
joined URL and context. Schedule these after the hook returns. Awaiting one
from inside the hook would wait on the hook itself. Changing the dependency
key starts a new load immediately.

`preload*` populates the cache without making the route active. A settled active
error or not-found match stays unchanged during preload; use navigation or
`revalidate` to retry it and update the router status with the match. Navigating to
an in-flight preload shares its component and data loads. The router exposes
the ready component on the active match while data is still pending. If a cached
match is fresh on the next navigation, it's promoted instantly; otherwise the
router refetches in the background or blocks per `staleReloadMode`.

## Lifecycle hooks

`onEnter` runs after a successful navigation; `onLeave` runs when the previous
match is being replaced by a different route. Both receive the load context,
the resolved data, and the standard `RouteHookOptions` (signal, location,
deps, cause, `shouldRun`).

```ts
definePage({
  id: "chat",
  path: "/chat",
  component: () => import("./pages/chat.js"),
  onEnter: (context, data) => analytics.pageview("chat", data),
  onLeave: () => analytics.flush(),
});
```

If a hook throws while its navigation is current, subscribers see the match
and router transition to `"error"` together. The originating `navigate` call
rejects with the hook error.
Errors from hooks that finish after another navigation or `stop()` are ignored,
just like obsolete loader results.

## API reference

### `createRouter(options)`

Returns a `Router`. Options:

- `routes: PageDefinition[]` — required.
- `staleTime`, `defaultStaleReloadMode`, `preloadStaleTime`,
  `preloadGcTime`, `gcTime` — router-wide defaults.

### `Router`

| Member                                            | Purpose                                              |
| ------------------------------------------------- | ---------------------------------------------------- |
| `routes`                                          | Compiled, normalized route definitions.              |
| `getRoute(id)`                                    | Lookup a `PageDefinition` by id.                     |
| `getMatch(matchId)`                               | Lookup a match across active/pending/cached pools.   |
| `getState()`                                      | Current `RouterState`.                               |
| `subscribe(listener)`                             | Subscribe to state changes.                          |
| `subscribeSelector(selector, listener, equal?)`   | Subscribe to a derived slice.                        |
| `subscribeMatch(matchId, listener)`               | Subscribe to a single match.                         |
| `pathForRoute(id, basePath?)`                     | Build a URL pathname for a route.                    |
| `routeIdFromPath(pathname, basePath?)`            | Resolve a path to a route id, or `null`.             |
| `start(history, basePath, context)`               | Attach to history and load the current location.     |
| `navigate(routeId, context, options?, location?)` | Navigate to a route.                                 |
| `navigateLocation(location, context)`             | Navigate to an arbitrary location.                   |
| `preloadRoute(routeId, context)`                  | Warm the cache for a route.                          |
| `preloadLocation(location, context)`              | Warm the cache for a location.                       |
| `revalidate(context, routeId?)`                   | Force refetch of the active or named route.          |
| `invalidate(routeId?)`                            | Mark all (or one) match(es) stale.                   |
| `stop()`                                          | Detach history, abort in-flight loads, clear caches. |

### `definePage(page)`

Identity helper that returns its argument while inferring the strongest
generic types. Use it instead of plain object literals so route ids stay
narrowed.

### `notFound(data?)` / `redirect(location)`

Construct control-flow values for loaders. Throw them (or return them) from a
`loader` to short-circuit a navigation.

### Types

The package exports types for every shape it consumes or produces:

`PageDefinition`, `Router`, `RouterOptions`, `RouterState`, `RouterHistory`,
`RouterNavigationOptions`, `RouterStateSelector`, `RouteMatch`,
`RouteMatchStatus`, `RouteMatchFetching`, `RouteLocation`, `RouteLoadCause`,
`RouteLoaderOptions`, `RouteLoaderResult`, `RouteHookOptions`, `RouteNotFound`,
`RouteRedirect`, `MaybePromise`.

Path helpers: `normalizeRoutePath`, `normalizeRouteBasePath`.

## Scripts

Development uses patched Node 22.23.4+, 24.22.1+, or 26.15.1+. CI qualifies
Node 26.15.1 on Ubuntu and Node 22.24.0/24.24.0 across Ubuntu, macOS, and
Windows. Node 25 development qualification is retired because that release
line has no supported incident-key rejection update. The published JavaScript
engine range above is unchanged and does not establish runtime security.

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run typecheck
pnpm run lint
pnpm run test
pnpm run check
```

## License

[MIT](LICENSE) © OpenClaw
