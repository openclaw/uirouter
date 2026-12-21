import { describe, expect, it, vi } from "vitest";
import { createRouter, notFound, redirect, type RouteLoaderResult } from "../src/index";
import { location } from "./fixtures";

describe("preload of a settled active match", () => {
  it.each([
    ["error", false],
    ["notFound", false],
    ["error", true],
    ["notFound", true],
  ] as const)("leaves an active %s unchanged (retry: %s)", async (status, retry) => {
    const failure = status === "error" ? new Error("boom") : notFound({ code: "missing" });
    const loader = vi.fn((): RouteLoaderResult<string> => {
      if (failure instanceof Error) {
        throw failure;
      }
      return failure;
    });
    const router = createRouter({
      routes: [{ id: "page", path: "/page", component: () => "page", loader }],
    });
    await expect(router.navigate("page", undefined)).rejects.toBe(failure);
    if (retry) {
      await expect(router.revalidate(undefined)).rejects.toBe(failure);
      expect(router.getState().matches[0].invalid).toBe(true);
    }
    const before = router.getState();
    expect(before).toMatchObject({ status, matches: [{ status, error: failure }] });
    loader.mockReturnValue("fresh");
    await router.preloadRoute("page", undefined);
    expect(loader).toHaveBeenCalledTimes(retry ? 2 : 1);
    expect(router.getState()).toEqual(before);
    router.stop();
  });

  it.each(["navigate", "revalidate"] as const)(
    "retries an active error through %s",
    async (method) => {
      const failure = new Error("boom");
      const loader = vi
        .fn(() => "fresh")
        .mockImplementationOnce(() => {
          throw failure;
        });
      const router = createRouter({
        routes: [{ id: "page", path: "/page", component: () => "page", loader }],
      });
      await expect(router.navigate("page", undefined)).rejects.toBe(failure);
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

  it("does not apply a redirect from a preload of a failed active match", async () => {
    const failure = new Error("boom");
    const loader = vi
      .fn(() => redirect(location("/other")))
      .mockImplementationOnce(() => {
        throw failure;
      });
    const router = createRouter({
      routes: [
        { id: "page", path: "/page", component: () => "page", loader },
        { id: "other", path: "/other", component: () => "other" },
      ],
    });
    await expect(router.navigate("page", undefined)).rejects.toBe(failure);
    await router.preloadRoute("page", undefined);
    expect(loader).toHaveBeenCalledOnce();
    expect(router.getState()).toMatchObject({
      status: "error",
      location: location("/page"),
      matches: [{ error: failure }],
    });
    router.stop();
  });

  it("does not replace a successful page after revalidation fails", async () => {
    const failure = new Error("boom");
    const loader = vi
      .fn(() => "fresh")
      .mockReturnValueOnce("ready")
      .mockImplementationOnce(() => {
        throw failure;
      });
    const router = createRouter({
      routes: [{ id: "page", path: "/page", component: () => "page", loader }],
    });
    await router.navigate("page", undefined);
    await expect(router.revalidate(undefined)).rejects.toBe(failure);
    await router.preloadRoute("page", undefined);
    expect(loader).toHaveBeenCalledTimes(2);
    expect(router.getState()).toMatchObject({
      status: "error",
      matches: [{ data: "ready", invalid: true, error: failure }],
    });
    router.stop();
  });
});
