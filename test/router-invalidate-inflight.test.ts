import { describe, expect, it, vi } from "vitest";
import { createRouter, redirect, type RouteRedirect } from "../src/index";
import { createMemoryHistory, deferred, location } from "./fixtures";

describe("invalidation during a load", () => {
  it.each(["success", "failure"])(
    "reports replacement %s to every caller even if the old loader never settles",
    async (outcome) => {
      const stale = deferred<string>();
      const fresh = deferred<string>();
      const router = createRouter({
        routes: [
          {
            id: "page",
            path: "/",
            component: () => "page",
            loader: (_, { cause }) => (cause === "revalidate" ? fresh.promise : stale.promise),
          },
        ],
      });
      const initial = router.start(createMemoryHistory(location("/")), "", undefined);
      const joined = router.navigate("page", undefined);
      const refresh = router.invalidate("page");
      const settled = Promise.allSettled([initial, joined, refresh]);
      const reason = new Error("refresh failed");
      if (outcome === "success") {
        fresh.resolve("new");
      } else {
        fresh.reject(reason);
      }
      for (const result of await settled) {
        expect(result).toEqual(
          outcome === "success"
            ? { status: "fulfilled", value: undefined }
            : { status: "rejected", reason },
        );
      }
      router.stop();
    },
  );

  it.each(["revalidate", "invalidate"] as const)(
    "%s replaces a background reload and ignores the old result",
    async (method) => {
      const gate = deferred<string>();
      const loader = vi
        .fn((): string | Promise<string> => "fresh")
        .mockReturnValueOnce("first")
        .mockReturnValueOnce(gate.promise);
      const router = createRouter({
        routes: [
          { id: "page", path: "/page", component: () => "page", loader },
          { id: "other", path: "/other", component: () => "other" },
        ],
      });
      await router.navigate("page", undefined);
      await router.navigate("other", undefined);
      await router.navigate("page", undefined);
      const stale = router.getState().matches[0];
      expect(stale).toMatchObject({ data: "first", isFetching: "loader" });
      const refresh = router[method](undefined);
      expect(stale.abortController.signal.aborted).toBe(true);
      gate.resolve("stale");
      await refresh;
      expect(loader).toHaveBeenCalledTimes(3);
      expect(router.getState().matches[0]).toMatchObject({
        routeId: "page",
        status: "success",
        data: "fresh",
        invalid: false,
      });
      router.stop();
    },
  );

  it.each(["invalidate", "revalidate"] as const)(
    "keeps the pending URL, dependency key and history entry on named %s",
    async (method) => {
      const requested = location("/chat", "?room=blue", "#new");
      const history = createMemoryHistory(location("/"));
      const gate = deferred<string>();
      const deps: string[] = [];
      const router = createRouter({
        routes: [
          { id: "home", path: "/", component: () => "home" },
          {
            id: "chat",
            path: "/chat",
            component: () => "chat",
            loaderDeps: (_, target) => target.search,
            loader: (_, options) => {
              deps.push(options.deps);
              return deps.length === 1 ? gate.promise : "fresh";
            },
          },
        ],
      });
      await router.start(history, "", undefined);
      const navigation = router.navigate("chat", undefined, { history: "push" }, requested);
      const refresh =
        method === "invalidate" ? router.invalidate("chat") : router.revalidate(undefined, "chat");
      gate.resolve("old");
      await Promise.all([navigation, refresh]);
      expect(deps).toEqual([requested.search, requested.search]);
      expect(history.operations).toEqual([{ type: "push", location: requested }]);
      expect(router.getState()).toMatchObject({
        resolvedLocation: requested,
        matches: [{ data: "fresh", location: requested, invalid: false }],
      });
      router.stop();
    },
  );

  it("keeps a completed preload stale if invalidated during its fetch", async () => {
    const gate = deferred<string>();
    const loader = vi.fn((): string | Promise<string> => "fresh").mockReturnValueOnce(gate.promise);
    const router = createRouter({
      routes: [{ id: "page", path: "/page", component: () => "page", loader }],
    });
    const preload = router.preloadRoute("page", undefined);
    await router.invalidate("page");
    gate.resolve("old");
    await preload;
    expect(router.getState().cachedMatches[0].invalid).toBe(true);
    await router.navigate("page", undefined);
    expect(loader).toHaveBeenCalledTimes(2);
    expect(router.getState().matches[0]).toMatchObject({ data: "fresh", invalid: false });
    router.stop();
  });

  it("ignores a late redirect from the superseded navigation", async () => {
    const gate = deferred<RouteRedirect>();
    const history = createMemoryHistory(location("/page"));
    const router = createRouter({
      routes: [
        {
          id: "page",
          path: "/page",
          component: () => "page",
          loader: (_, { cause }) => (cause === "revalidate" ? "fresh" : gate.promise),
        },
      ],
    });
    const initial = router.start(history, "", undefined);
    const refresh = router.invalidate("page");
    gate.resolve(redirect(location("/obsolete")));
    await Promise.all([initial, refresh]);
    expect(history.operations).toEqual([]);
    expect(router.getState().matches[0]).toMatchObject({ routeId: "page", data: "fresh" });
    router.stop();
  });
});

describe("refresh during a route transition", () => {
  it.each(["target", "home"])(
    "leaves only the entered page on a refresh redirect to %s",
    async (destination) => {
      const events: string[] = [];
      const pending = deferred<string>();
      const router = createRouter({
        routes: [
          {
            id: "home",
            path: "/home",
            component: () => "home",
            onLeave: () => {
              events.push("leave home");
            },
          },
          {
            id: "page",
            path: "/page",
            component: () => "page",
            loader: (_, { cause }) =>
              cause === "revalidate" ? redirect(location(`/${destination}`)) : pending.promise,
            onLeave: () => {
              events.push("leave page");
            },
          },
          {
            id: "target",
            path: "/target",
            component: () => "target",
            onEnter: () => {
              events.push("enter target");
            },
          },
        ],
      });
      await router.navigate("home", undefined);
      const navigation = router.navigate("page", undefined);
      await expect.poll(() => router.getState().matches[0]?.routeId).toBe("page");
      await Promise.all([navigation, router.invalidate("page")]);
      expect(router.getState().matches[0]?.routeId).toBe(destination);
      expect(events).toEqual(destination === "target" ? ["leave home", "enter target"] : []);
      router.stop();
    },
  );

  it.each(["success", "failure"])(
    "lets leave await a replacement with a new key (%s)",
    async (outcome) => {
      const events: string[] = [];
      const failure = new Error("replacement failed");
      const router = createRouter({
        routes: [
          {
            id: "home",
            path: "/",
            component: () => "home",
            onLeave: async () => {
              events.push("leaving");
              await router.revalidate("new");
              events.push("left");
            },
          },
          {
            id: "detail",
            path: "/detail",
            component: () => "detail",
            loaderDeps: (key: string) => key,
            loader: (key) => {
              if (key === "new" && outcome === "failure") {
                throw failure;
              }
              return key;
            },
            onEnter: (_, data) => {
              events.push(`enter:${String(data)}`);
            },
          },
        ],
      });
      await router.navigate("home", "old");
      const navigation = router.navigate("detail", "old");
      if (outcome === "failure") {
        await expect(navigation).rejects.toBe(failure);
        expect(events).toEqual(["leaving"]);
        expect(router.getState().status).toBe("error");
      } else {
        await navigation;
        expect(events).toEqual(["leaving", "left", "enter:new"]);
      }
      router.stop();
    },
  );

  it("lets onEnter await a new dependency key without joining its own navigation", async () => {
    const enter = vi.fn(async () => {
      await router.revalidate("new");
    });
    const router = createRouter({
      routes: [
        {
          id: "page",
          path: "/",
          component: () => "page",
          loaderDeps: (key: string) => key,
          loader: (key) => key,
          onEnter: enter,
        },
      ],
    });
    await router.navigate("page", "old");
    expect(enter).toHaveBeenCalledOnce();
    expect(router.getState().matches[0]).toMatchObject({ deps: "new", data: "new" });
    router.stop();
  });

  it("forwards queued refreshes to a changed key even if entry ignores cancellation", async () => {
    const started = deferred<void>();
    const entering = deferred<void>();
    const failure = new Error("new key failed");
    const router = createRouter({
      routes: [
        {
          id: "page",
          path: "/",
          component: () => "page",
          loaderDeps: (key: string) => key,
          loader: (key) => {
            if (key === "new") {
              throw failure;
            }
            return key;
          },
          onEnter: () => {
            started.resolve();
            return entering.promise;
          },
        },
      ],
    });
    const navigation = router.navigate("page", "old");
    await started.promise;
    const queued = router.invalidate("page");
    const replacement = router.revalidate("new");
    await Promise.all(
      [navigation, queued, replacement].map((call) => expect(call).rejects.toBe(failure)),
    );
    entering.resolve();
    router.stop();
  });

  it("uses the latest joined URL and context for refreshes during entry", async () => {
    const entering = deferred<void>();
    const started = deferred<void>();
    const history = createMemoryHistory(location("/"));
    const router = createRouter({
      routes: [
        {
          id: "page",
          path: "/",
          component: () => "page",
          loader: (context: string) => context,
          onEnter: () => {
            started.resolve();
            return entering.promise;
          },
        },
      ],
    });
    const navigation = router.start(history, "", "initial");
    await started.promise;
    const first = router.revalidate("first");
    const second = router.revalidate("latest");
    const target = location("/", "?tab=two", "#item");
    const joined = router.navigate("page", "latest", { history: "push" }, target);
    entering.resolve();
    await Promise.all([navigation, first, second, joined]);
    expect(history.location()).toEqual(target);
    expect(router.getState()).toMatchObject({
      location: target,
      resolvedLocation: target,
      matches: [{ data: "latest", location: target }],
    });
    router.stop();
  });

  it.each(["success", "failure", "stop"])(
    "waits for a running entry before refreshing (%s)",
    async (outcome) => {
      const entering = deferred<void>();
      const started = deferred<AbortSignal>();
      const loader = vi.fn(() => "fresh").mockReturnValueOnce("initial");
      const router = createRouter({
        routes: [
          {
            id: "page",
            path: "/",
            component: () => "page",
            loader,
            onEnter: (_, _data, { signal }) => {
              started.resolve(signal);
              return entering.promise;
            },
          },
        ],
      });
      const navigation = router.navigate("page", undefined);
      const signal = await started.promise;
      const refresh = router.invalidate("page");
      expect(signal.aborted).toBe(false);
      expect(loader).toHaveBeenCalledOnce();
      if (outcome === "failure") {
        const error = new Error("entry failed");
        entering.reject(error);
        await expect(refresh).rejects.toBe(error);
        await expect(navigation).rejects.toBe(error);
        expect(router.getState().status).toBe("error");
      } else {
        if (outcome === "stop") {
          router.stop();
        }
        entering.resolve();
        await Promise.all([navigation, refresh]);
        if (outcome === "stop") {
          expect(router.getState().status).toBe("idle");
          expect(loader).toHaveBeenCalledOnce();
        } else {
          expect(router.getState().matches[0].data).toBe("fresh");
        }
      }
      router.stop();
    },
  );

  it.each(["revalidate", "invalidate"] as const)(
    "runs leave and enter once across %s even after immediate cache expiry",
    async (method) => {
      const gate = deferred<string>();
      const events: string[] = [];
      const router = createRouter({
        gcTime: 0,
        routes: [
          {
            id: "home",
            path: "/",
            component: () => "home",
            loader: () => "home-data",
            onLeave: (_, data) => {
              events.push(`leave:${String(data)}`);
            },
          },
          {
            id: "other",
            path: "/other",
            component: () => "other",
            loader: (_, { cause }) => (cause === "revalidate" ? "fresh" : gate.promise),
            onEnter: (_, data) => {
              events.push(`enter:${String(data)}`);
            },
          },
        ],
      });
      await router.navigate("home", undefined);
      const navigation = router.navigate("other", undefined);
      await expect.poll(() => router.getState().matches[0]?.routeId).toBe("other");
      expect(router.getState().cachedMatches).toEqual([]);
      const refresh =
        method === "revalidate" ? router.revalidate(undefined) : router.invalidate("other");
      gate.resolve("old");
      await Promise.all([navigation, refresh]);
      expect(events).toEqual(["leave:home-data", "enter:fresh"]);
      router.stop();
    },
  );

  it("enters the first page once without leaving it", async () => {
    const gate = deferred<string>();
    const events: string[] = [];
    const router = createRouter({
      routes: [
        {
          id: "page",
          path: "/page",
          component: () => "page",
          loader: (_, { cause }) => (cause === "revalidate" ? "fresh" : gate.promise),
          onEnter: (_, data) => {
            events.push(`enter:${String(data)}`);
          },
          onLeave: () => {
            events.push("leave");
          },
        },
      ],
    });
    const navigation = router.navigate("page", undefined);
    await expect.poll(() => router.getState().matches[0]?.routeId).toBe("page");
    const refresh = router.revalidate(undefined);
    gate.resolve("old");
    await Promise.all([navigation, refresh]);
    expect(events).toEqual(["enter:fresh"]);
    router.stop();
  });

  it.each(["revalidate", "invalidate"] as const)(
    "does not replay hooks when %s targets the still-visible page",
    async (method) => {
      const component = deferred<string>();
      const events: string[] = [];
      const router = createRouter({
        routes: [
          {
            id: "home",
            path: "/",
            component: () => "home",
            loader: (_, { cause }) => cause,
            onEnter: () => {
              events.push("enter");
            },
            onLeave: () => {
              events.push("leave");
            },
          },
          {
            id: "other",
            path: "/other",
            component: () => component.promise,
            onEnter: () => {
              events.push("other");
            },
          },
        ],
      });
      await router.navigate("home", undefined);
      const navigation = router.navigate("other", undefined);
      const refresh =
        method === "revalidate" ? router.revalidate(undefined, "home") : router.invalidate("home");
      component.resolve("other");
      await Promise.all([navigation, refresh]);
      expect(events).toEqual(["enter"]);
      expect(router.getState().matches[0]).toMatchObject({ routeId: "home", data: "revalidate" });
      router.stop();
    },
  );

  it("preserves outstanding hooks when revalidation changes loader dependencies", async () => {
    const gate = deferred<string>();
    const events: string[] = [];
    const router = createRouter({
      routes: [
        {
          id: "home",
          path: "/",
          component: () => "home",
          onLeave: () => {
            events.push("leave");
          },
        },
        {
          id: "chat",
          path: "/chat",
          component: () => "chat",
          loaderDeps: (session: string) => session,
          loader: (session) => (session === "old" ? gate.promise : session),
          onEnter: (_, data) => {
            events.push(`enter:${String(data)}`);
          },
        },
      ],
    });
    await router.navigate("home", "old");
    const navigation = router.navigate("chat", "old");
    await expect.poll(() => router.getState().matches[0]?.routeId).toBe("chat");
    const refresh = router.revalidate("new");
    gate.resolve("stale");
    await Promise.all([navigation, refresh]);
    expect(events).toEqual(["leave", "enter:new"]);
    router.stop();
  });

  it.each([
    ["success", "leave"],
    ["failure", "leave"],
    ["failure", "earlier refresh"],
    ["success", "load"],
    ["failure", "load"],
    ["stop", "load"],
    ["redirect", "load"],
  ])("finishes a refresh after both load and leave (%s, %s first)", async (outcome, first) => {
    const leave = deferred<void>();
    const leaveStarted = deferred<AbortSignal>();
    const load = deferred<string | RouteRedirect>();
    const target = deferred<string>();
    const events: string[] = [];
    const router = createRouter({
      routes: [
        {
          id: "home",
          path: "/",
          component: () => "home",
          onLeave: (_, _data, { signal }) => {
            events.push("leave");
            leaveStarted.resolve(signal);
            signal.addEventListener("abort", () => leave.reject(signal.reason), { once: true });
            return leave.promise;
          },
        },
        { id: "target", path: "/target", component: () => "target", loader: () => target.promise },
        {
          id: "other",
          path: "/other",
          component: () => "other",
          loader: (earlier, { cause }) =>
            cause === "revalidate" && earlier !== true ? load.promise : cause,
          onLeave: () => {
            events.push("leave other");
          },
          onEnter: (_, data) => {
            events.push(`enter:${String(data)}`);
          },
        },
      ],
    });
    await router.navigate("home", undefined);
    const completed = vi.fn();
    const navigation = router.navigate("other", undefined).finally(completed);
    const signal = await leaveStarted.promise;
    if (first === "earlier refresh") {
      await router.revalidate(true);
    }
    const refresh = router.revalidate(undefined);
    expect(signal.aborted).toBe(false);
    const joined = router.navigate("other", undefined);
    if (outcome === "redirect") {
      load.resolve(redirect(location("/target")));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(completed).not.toHaveBeenCalled();
      expect(signal.aborted).toBe(false);
      expect(events).toEqual(["leave"]);
      const failure = new Error("redirect failed");
      target.reject(failure);
      await Promise.all(
        [navigation, joined, refresh].map((call) => expect(call).rejects.toBe(failure)),
      );
      router.stop();
      return;
    }
    if (first === "load") {
      load.resolve("revalidate");
      await refresh;
      expect(router.getState().matches[0]?.data).toBe("revalidate");
      expect(events).toEqual(["leave"]);
      if (outcome === "stop") {
        router.stop();
        expect(signal.aborted).toBe(true);
        await Promise.all([navigation, joined]);
        expect(events).toEqual(["leave"]);
        return;
      }
    }
    const failure = new Error("leave failed");
    if (outcome === "failure") {
      leave.reject(failure);
    } else {
      leave.resolve();
    }
    if (first !== "load") {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(completed).not.toHaveBeenCalled();
      load.resolve("revalidate");
    }
    if (outcome === "failure") {
      if (first !== "load") {
        await expect(refresh).rejects.toBe(failure);
      }
      await expect(navigation).rejects.toBe(failure);
      await expect(joined).rejects.toBe(failure);
      expect(router.getState()).toMatchObject({
        status: "error",
        matches: [{ status: "error", error: failure }],
      });
    } else {
      await Promise.all([navigation, joined, refresh]);
      expect(router.getState().status).toBe("success");
    }
    expect(events).toEqual(["leave", "enter:revalidate"]);
    router.stop();
  });

  it.each(["loader", "entry"])(
    "reports the latest %s failure even when the first loader ignores cancellation",
    async (source) => {
      const leave = deferred<void>();
      const started = deferred<void>();
      const stale = deferred<string>();
      const failure = new Error(`${source} failed`);
      const router = createRouter({
        routes: [
          {
            id: "home",
            path: "/",
            component: () => "home",
            onLeave: () => {
              started.resolve();
              return leave.promise;
            },
          },
          {
            id: "other",
            path: "/other",
            component: () => "other",
            loader: (context) => {
              if (source === "loader" && context === "last") {
                throw failure;
              }
              return context === "first" ? stale.promise : "loaded";
            },
            onEnter: () => {
              throw failure;
            },
          },
        ],
      });
      await router.navigate("home", undefined);
      const navigation = router.navigate("other", undefined);
      await started.promise;
      const first = router.revalidate("first");
      leave.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      const last = router.revalidate("last");
      await expect(last).rejects.toBe(failure);
      await expect(navigation).rejects.toBe(failure);
      await expect(first).rejects.toBe(failure);
      stale.resolve("ignored");
      router.stop();
    },
  );
});
