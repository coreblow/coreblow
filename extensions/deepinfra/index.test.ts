import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import plugin from "./index.js";

describe("extensions/deepinfra plugin contract", () => {
  it("matches coreblow.plugin.json manifest id and exposes register()", () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, "coreblow.plugin.json"), "utf8"),
    ) as { id?: string };
    expect(plugin.id).toBe("deepinfra");
    expect(manifest.id).toBe(plugin.id);
    expect(typeof plugin.register).toBe("function");
    expect(() => plugin.register()).not.toThrow();
  });
});
