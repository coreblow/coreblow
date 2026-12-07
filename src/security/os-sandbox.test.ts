import { describe, expect, it } from "vitest";
import {
  buildSandboxedCommand,
  checkSandboxAvailability,
  generateSeatbeltProfile,
  isCommandExcludedFromSandbox,
} from "./os-sandbox.js";

describe("os-sandbox", () => {
  describe("generateSeatbeltProfile", () => {
    it("generates a valid profile allowing cwd and temp while denying write by default", () => {
      const profile = generateSeatbeltProfile({
        cwd: "/Users/test/project",
      });

      expect(profile).toContain("(version 1)");
      expect(profile).toContain("(deny file-write*)");
      expect(profile).toContain('(allow file-write* (subpath "/Users/test/project"))');
      expect(profile).toContain(".coreblow");
      expect(profile).toContain(".git/hooks");
    });

    it("denies credential reads when denyReadCredentials is true", () => {
      const profile = generateSeatbeltProfile({
        cwd: "/Users/test/project",
        denyReadCredentials: true,
      });

      expect(profile).toContain('(deny file-read* (subpath "');
      expect(profile).toContain(".ssh");
      expect(profile).toContain(".aws");
      expect(profile).toContain(".gnupg");
      expect(profile).toContain(".kube");
    });

    it("includes standard developer toolchain caches by default", () => {
      const profile = generateSeatbeltProfile({ cwd: "/Users/test/project" });
      expect(profile).toContain(".npm");
      expect(profile).toContain(".pnpm-store");
    });
  });

  describe("isCommandExcludedFromSandbox", () => {
    it("excludes docker and podman commands from sandboxing", () => {
      expect(isCommandExcludedFromSandbox("docker run -it alpine")).toBe(true);
      expect(isCommandExcludedFromSandbox("docker build .")).toBe(true);
      expect(isCommandExcludedFromSandbox("podman ps")).toBe(true);
    });

    it("does not exclude standard shell commands", () => {
      expect(isCommandExcludedFromSandbox("git status")).toBe(false);
      expect(isCommandExcludedFromSandbox("pnpm test")).toBe(false);
      expect(isCommandExcludedFromSandbox("cat package.json")).toBe(false);
    });

    it("never excludes compound, chained, redirected, or substituted commands starting with docker/podman", () => {
      expect(isCommandExcludedFromSandbox("docker ps && rm -rf /")).toBe(false);
      expect(isCommandExcludedFromSandbox("docker ps; cat ~/.ssh/id_rsa")).toBe(false);
      expect(isCommandExcludedFromSandbox("docker ps | sh")).toBe(false);
      expect(isCommandExcludedFromSandbox("docker run $(id)")).toBe(false);
      expect(isCommandExcludedFromSandbox("docker run `id`")).toBe(false);
      expect(isCommandExcludedFromSandbox("docker ps\nrm -rf /")).toBe(false);
      expect(isCommandExcludedFromSandbox("podman ps > /tmp/leak")).toBe(false);
    });
  });

  describe("Seatbelt profile escaping", () => {
    it("escapes quotes and strips newlines in Seatbelt profile paths to prevent S-expression injection", () => {
      const profile = generateSeatbeltProfile({
        cwd: '/Users/test/proj")(allow file-write*)\n(deny file-write* (subpath "/x',
      });
      expect(profile).not.toContain('(allow file-write*)\n');
      expect(profile).toContain('\\"');
    });
  });

  describe("checkSandboxAvailability", () => {
    it("reports availability gracefully without throwing", () => {
      const res = checkSandboxAvailability();
      expect(typeof res.available).toBe("boolean");
      expect(["seatbelt", "bwrap", "none"]).toContain(res.engine);
      expect(typeof res.details).toBe("string");
    });
  });

  describe("buildSandboxedCommand", () => {
    it("returns raw command when sandbox mode is off", () => {
      const res = buildSandboxedCommand("pnpm test", { mode: "off" });
      expect(res.sandboxed).toBe(false);
      expect(res.command).toBe("pnpm test");
      expect(res.engine).toBe("none");
    });

    it("returns raw command when command is in exclusion list", () => {
      const res = buildSandboxedCommand("docker run alpine", { mode: "regular" });
      expect(res.sandboxed).toBe(false);
      expect(res.command).toBe("docker run alpine");
      expect(res.reason).toContain("exclusion");
    });

    it("wraps command in sandbox-exec on macOS when available", () => {
      if (process.platform === "darwin") {
        const res = buildSandboxedCommand("echo safe", { mode: "regular" });
        if (res.sandboxed) {
          expect(res.engine).toBe("seatbelt");
          expect(res.command).toContain("sandbox-exec -p");
          expect(res.command).toContain("echo safe");
        }
      }
    });
  });
});
