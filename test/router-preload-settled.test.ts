import { describe, expect, it, vi } from "vitest";
import {
  createRouter,
  notFound,
  redirect,
  type RouteNotFound,
  type RouteRedirect,
} from "../src/index";
import { location } from "./fixtures";

describe("preload of a settled active match", () => {
  it("does not replace an active error with a later successful preload", async () => {
    const boom = new Error("boom");
    const loader = vi.fn((): string => {
      throw boom;
    });
    const router = createRouter({
      routes: [{ id: "page", path: "/page", component: () => "page", loader }],
    });
    await expect(router.navigate("page", undefined)).rejects.toBe(boom);
    expect(router.getState().status).toBe("error");
    loader.mockImplementation(() => "fresh");
    await router.preloadRoute("page", undefined);
    expect(router.getState().status).toBe("error");
    expect(router.getState().matches[0]).toMatchObject({ status: "error", error: boom });
    expect(router.getState().matches[0].data).not.toBe("fresh");
    router.stop();
  });

  it.each(["navigate", "revalidate"] as const)(
    "retries an active error through %s",
    async (method) => {
      const boom = new Error("boom");
      const loader = vi.fn((): string => {
        throw boom;
      });
      const router = createRouter({
        routes: [{ id: "page", path: "/page", component: () => "page", loader }],
      });
      await expect(router.navigate("page", undefined)).rejects.toBe(boom);
      loader.mockImplementation(() => "fresh");
      await router.preloadRoute("page", undefined);
      expect(loader).toHaveBeenCalledTimes(1);
      if (method === "navigate") {
        await router.navigate("page", undefined);
      } else {
        await router.revalidate(undefined);
      }
      expect(router.getState()).toMatchObject({
        status: "success",
        matches: [{ status: "success", data: "fresh" }],
      });
      router.stop();
    },
  );

  it("does not replace an active notFound match", async () => {
    const missing = notFound({ code: "missing" });
    const loader = vi.fn((): string | RouteNotFound => missing);
    const router = createRouter({
      routes: [{ id: "page", path: "/page", component: () => "page", loader }],
    });
    await expect(router.navigate("page", undefined)).rejects.toBe(missing);
    expect(router.getState().status).toBe("notFound");
    loader.mockImplementation(() => "fresh");
    await router.preloadRoute("page", undefined);
    expect(router.getState().status).toBe("notFound");
    expect(router.getState().matches[0].status).toBe("notFound");
    expect(router.getState().matches[0].data).not.toBe("fresh");
    router.stop();
  });

  it("does not apply a redirect from a preload of a failed active match", async () => {
    const boom = new Error("boom");
    const loader = vi.fn((): string | RouteRedirect => {
      throw boom;
    });
    const router = createRouter({
      routes: [
        { id: "page", path: "/page", component: () => "page", loader },
        { id: "other", path: "/other", component: () => "other" },
      ],
    });
    await expect(router.navigate("page", undefined)).rejects.toBe(boom);
    loader.mockImplementation(() => redirect(location("/other")));
    await router.preloadRoute("page", undefined);
    expect(router.getState().status).toBe("error");
    expect(router.getState().location.pathname).toBe("/page");
    expect(router.getState().matches[0].error).toBe(boom);
    router.stop();
  });

  it("does not replace an error after a failed retry marks the match invalid", async () => {
    const boom = new Error("boom");
    const loader = vi.fn((): string => {
      throw boom;
    });
    const router = createRouter({
      routes: [{ id: "page", path: "/page", component: () => "page", loader }],
    });
    await expect(router.navigate("page", undefined)).rejects.toBe(boom);
    await expect(router.revalidate(undefined)).rejects.toBe(boom);
    expect(router.getState().matches[0].invalid).toBe(true);
    loader.mockImplementation(() => "fresh");
    await router.preloadRoute("page", undefined);
    expect(router.getState().status).toBe("error");
    expect(router.getState().matches[0]).toMatchObject({ status: "error", error: boom });
    expect(router.getState().matches[0].data).not.toBe("fresh");
    router.stop();
  });

  it("does not replace a successful page after revalidation fails", async () => {
    const boom = new Error("boom");
    const loader = vi.fn((): string => "ready");
    const router = createRouter({
      routes: [{ id: "page", path: "/page", component: () => "page", loader }],
    });
    await router.navigate("page", undefined);
    loader.mockImplementation(() => {
      throw boom;
    });
    await expect(router.revalidate(undefined)).rejects.toBe(boom);
    expect(router.getState().matches[0].invalid).toBe(true);
    loader.mockImplementation(() => "fresh");
    await router.preloadRoute("page", undefined);
    expect(router.getState().status).toBe("error");
    expect(router.getState().matches[0].data).not.toBe("fresh");
    router.stop();
  });

  it("does not replace a notFound match after a failed retry", async () => {
    const missing = notFound({ code: "missing" });
    const loader = vi.fn((): string | RouteNotFound => missing);
    const router = createRouter({
      routes: [{ id: "page", path: "/page", component: () => "page", loader }],
    });
    await expect(router.navigate("page", undefined)).rejects.toBe(missing);
    await expect(router.revalidate(undefined)).rejects.toBe(missing);
    expect(router.getState().matches[0].invalid).toBe(true);
    loader.mockImplementation(() => "fresh");
    await router.preloadRoute("page", undefined);
    expect(router.getState().status).toBe("notFound");
    expect(router.getState().matches[0].data).not.toBe("fresh");
    router.stop();
  });
});
