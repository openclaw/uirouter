import { describe, expect, it } from "vitest";
import { createRouter } from "../src/index";
import { createMatchStore, createRouteMatch } from "../src/matches";
import { deferred, location } from "./fixtures";

describe("invalidate during an in-flight load", () => {
  it.each(["revalidate", "invalidate"] as const)(
    "%s during a background reload fetches again",
    async (method) => {
      const gate = deferred<string>();
      let loads = 0;
      const router = createRouter({
        routes: [
          {
            id: "page",
            path: "/page",
            component: () => "page",
            loader: () => {
              loads += 1;
              if (loads === 1) {
                return "first";
              }
              if (loads === 2) {
                return gate.promise;
              }
              return "fresh";
            },
          },
          { id: "other", path: "/other", component: () => "other" },
        ],
      });
      await router.navigate("page", undefined);
      await router.navigate("other", undefined);
      await router.navigate("page", undefined);
      const refresh = method === "revalidate" ? router.revalidate(undefined) : router.invalidate();
      gate.resolve("stale");
      await refresh;
      expect(loads).toBe(3);
      expect(router.getState().matches[0]).toMatchObject({
        routeId: "page",
        status: "success",
        data: "fresh",
        invalid: false,
      });
      router.stop();
    },
  );

  it("refetches a named route while its navigation is still pending", async () => {
    const gate = deferred<string>();
    let loads = 0;
    const router = createRouter({
      routes: [
        { id: "home", path: "/home", component: () => "home", loader: () => "home" },
        {
          id: "other",
          path: "/other",
          component: () => "other",
          staleTime: Infinity,
          loader: () => {
            loads += 1;
            return loads === 1 ? gate.promise : "fresh";
          },
        },
      ],
    });
    await router.navigate("home", undefined);
    const navigation = router.navigate("other", undefined);
    const refresh = router.invalidate("other");
    gate.resolve("old");
    await Promise.all([navigation, refresh]);
    expect(loads).toBe(2);
    expect(router.getState().matches[0]).toMatchObject({
      routeId: "other",
      status: "success",
      data: "fresh",
      invalid: false,
    });
    router.stop();
  });

  it("does not adopt a preload that started before invalidate", async () => {
    const gate = deferred<string>();
    let loads = 0;
    const router = createRouter({
      routes: [
        { id: "home", path: "/home", component: () => "home", loader: () => "home" },
        {
          id: "other",
          path: "/other",
          component: () => "other",
          loader: () => {
            loads += 1;
            return loads === 1 ? gate.promise : "fresh";
          },
        },
      ],
    });
    await router.navigate("home", undefined);
    const preload = router.preloadRoute("other", undefined);
    await router.invalidate("other");
    gate.resolve("old");
    await preload;
    await router.navigate("other", undefined);
    expect(loads).toBe(2);
    expect(router.getState().matches[0]).toMatchObject({
      routeId: "other",
      data: "fresh",
      invalid: false,
    });
    router.stop();
  });

  it.each(["revalidate", "invalidate"] as const)(
    "runs leave and enter when %s replaces a published transition",
    async (method) => {
      const gate = deferred<string>();
      const events: string[] = [];
      let loads = 0;
      const router = createRouter({
        routes: [
          {
            id: "home",
            path: "/home",
            component: () => "home",
            loader: () => "home",
            onLeave: () => {
              events.push("leave");
            },
          },
          {
            id: "other",
            path: "/other",
            component: () => "other",
            loader: () => {
              loads += 1;
              return loads === 1 ? gate.promise : "fresh";
            },
            onEnter: () => {
              events.push("enter");
            },
          },
        ],
      });
      await router.navigate("home", undefined);
      const navigation = router.navigate("other", undefined);
      await expect.poll(() => router.getState().matches[0]?.routeId).toBe("other");
      const refresh =
        method === "revalidate" ? router.revalidate(undefined) : router.invalidate("other");
      gate.resolve("old");
      await Promise.all([navigation, refresh]);
      expect(events).toEqual(["leave", "enter"]);
      expect(router.getState().matches[0]).toMatchObject({
        routeId: "other",
        data: "fresh",
      });
      router.stop();
    },
  );

  it("runs enter when refresh replaces the first navigation", async () => {
    const gate = deferred<string>();
    const events: string[] = [];
    let loads = 0;
    const router = createRouter({
      routes: [
        {
          id: "page",
          path: "/page",
          component: () => "page",
          loader: () => {
            loads += 1;
            return loads === 1 ? gate.promise : "fresh";
          },
          onLeave: () => {
            events.push("leave");
          },
          onEnter: () => {
            events.push("enter");
          },
        },
      ],
    });
    const navigation = router.navigate("page", undefined);
    await expect.poll(() => router.getState().matches[0]?.routeId).toBe("page");
    const refresh = router.revalidate(undefined);
    gate.resolve("old");
    await Promise.all([navigation, refresh]);
    expect(events).toEqual(["enter"]);
    expect(router.getState().matches[0]).toMatchObject({ data: "fresh" });
    router.stop();
  });

  it.each(["revalidate", "invalidate"] as const)(
    "does not leave the page that is still active when %s targets it",
    async (method) => {
      const componentGate = deferred<string>();
      const loaderGate = deferred<string>();
      const events: string[] = [];
      let loads = 0;
      const router = createRouter({
        routes: [
          {
            id: "home",
            path: "/home",
            component: () => "home",
            loader: () => {
              loads += 1;
              return loads === 1 ? "settled" : "fresh";
            },
            onLeave: () => {
              events.push("leave");
            },
            onEnter: () => {
              events.push("enter");
            },
          },
          {
            id: "other",
            path: "/other",
            component: () => componentGate.promise,
            loader: () => loaderGate.promise,
            onEnter: () => {
              events.push("enter-other");
            },
          },
        ],
      });
      await router.navigate("home", undefined);
      const navigation = router.navigate("other", undefined);
      await expect.poll(() => router.getState().pendingMatches[0]?.routeId).toBe("other");
      expect(router.getState().matches[0]?.routeId).toBe("home");
      const refresh =
        method === "revalidate" ? router.revalidate(undefined, "home") : router.invalidate("home");
      componentGate.resolve("other");
      loaderGate.resolve("old");
      await Promise.all([navigation, refresh]);
      expect(events).toEqual(["enter"]);
      expect(router.getState().matches[0]).toMatchObject({
        routeId: "home",
        data: "fresh",
      });
      router.stop();
    },
  );

  it("runs enter when refresh starts during leave", async () => {
    const leaveGate = deferred<void>();
    const events: string[] = [];
    let loads = 0;
    const router = createRouter({
      routes: [
        {
          id: "home",
          path: "/home",
          component: () => "home",
          loader: () => "home",
          onLeave: () => {
            events.push("leave");
            return leaveGate.promise;
          },
        },
        {
          id: "other",
          path: "/other",
          component: () => "other",
          loader: () => {
            loads += 1;
            return loads === 1 ? "old" : "fresh";
          },
          onEnter: (_context, data) => {
            events.push(`enter:${String(data)}`);
          },
        },
      ],
    });
    await router.navigate("home", undefined);
    const navigation = router.navigate("other", undefined);
    await expect.poll(() => events).toEqual(["leave"]);
    expect(router.getState().matches[0]?.routeId).toBe("other");
    const refresh = router.revalidate(undefined);
    leaveGate.resolve();
    await Promise.all([navigation, refresh]);
    expect(events).toEqual(["leave", "enter:fresh"]);
    expect(router.getState().matches[0]).toMatchObject({ data: "fresh" });
    router.stop();
  });

  it("runs leave after the previous match has already been discarded", async () => {
    const gate = deferred<string>();
    const events: string[] = [];
    let loads = 0;
    const router = createRouter({
      gcTime: 0,
      routes: [
        {
          id: "home",
          path: "/home",
          component: () => "home",
          loader: () => "home-data",
          onLeave: (_context, data) => {
            events.push(`leave:${String(data)}`);
          },
        },
        {
          id: "other",
          path: "/other",
          component: () => "other",
          loader: () => {
            loads += 1;
            return loads === 1 ? gate.promise : "fresh";
          },
          onEnter: (_context, data) => {
            events.push(`enter:${String(data)}`);
          },
        },
      ],
    });
    await router.navigate("home", undefined);
    const navigation = router.navigate("other", undefined);
    await expect.poll(() => router.getState().matches[0]?.routeId).toBe("other");
    expect(router.getState().cachedMatches).toEqual([]);
    const refresh = router.revalidate(undefined);
    gate.resolve("old");
    await Promise.all([navigation, refresh]);
    expect(events).toEqual(["leave:home-data", "enter:fresh"]);
    router.stop();
  });

  it("drops an invalidation count when the match leaves the store", () => {
    const store = createMatchStore<"page", string, string>();
    const match = createRouteMatch<"page", string, string>(
      "page",
      location("/page"),
      "one",
      "preload",
      new AbortController(),
      true,
    );
    store.cacheMatch(match);
    store.invalidate("page");
    expect(store.invalidationCount(match.id)).toBe(1);
    store.removeCached(match.id);
    expect(store.invalidationCount(match.id)).toBe(0);
  });
});
