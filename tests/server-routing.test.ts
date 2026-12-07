import { describe, expect, it } from "vitest";
import { spaFallbackPath } from "../server/routing.js";

describe("Express 5 SPA fallback", () => {
  it("uses a named wildcard accepted by path-to-regexp", () => {
    expect(spaFallbackPath()).toBe("/{*splat}");
  });
});
