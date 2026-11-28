import { describe, expect, it } from "vitest";
import { DockerRuntime } from "./sandbox/docker-runtime.js";

describe("DockerRuntime", () => {
  it("creates with defaults", () => {
    const runtime = new DockerRuntime();
    expect(runtime.isRunning()).toBe(false);
    expect(runtime.getContainerId()).toBeUndefined();
  });

  it("creates with custom image and name", () => {
    const runtime = new DockerRuntime("alpine:3.18", "test-sandbox");
    expect(runtime.isRunning()).toBe(false);
  });

  it("exec returns error when not running", async () => {
    const runtime = new DockerRuntime();
    const result = await runtime.exec("echo hello");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("not running");
  });

  it("stop is safe when not running", async () => {
    const runtime = new DockerRuntime();
    await runtime.stop();
    expect(runtime.isRunning()).toBe(false);
  });
});
