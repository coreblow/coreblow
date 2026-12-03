import { describe, it, expect } from "vitest";
import {
  deriveDefaultBridgePort,
  deriveDefaultBrowserControlPort,
  deriveDefaultCanvasHostPort,
  deriveDefaultBrowserCdpPortRange,
  DEFAULT_BRIDGE_PORT,
  DEFAULT_BROWSER_CONTROL_PORT,
  DEFAULT_CANVAS_HOST_PORT,
  DEFAULT_BROWSER_CDP_PORT_RANGE_START,
  DEFAULT_BROWSER_CDP_PORT_RANGE_END,
} from "./port-defaults.js";

describe("port-defaults", () => {
  describe("deriveDefaultBridgePort", () => {
    it("derives bridge port from gateway port + 1", () => {
      expect(deriveDefaultBridgePort(19496)).toBe(19497);
      expect(deriveDefaultBridgePort(8080)).toBe(8081);
    });

    it("falls back to default when result is invalid", () => {
      expect(deriveDefaultBridgePort(65535)).toBe(DEFAULT_BRIDGE_PORT);
      expect(deriveDefaultBridgePort(-1)).toBe(DEFAULT_BRIDGE_PORT);
      expect(deriveDefaultBridgePort(NaN)).toBe(DEFAULT_BRIDGE_PORT);
    });
  });

  describe("deriveDefaultBrowserControlPort", () => {
    it("derives browser control port from gateway port + 2", () => {
      expect(deriveDefaultBrowserControlPort(19496)).toBe(19498);
      expect(deriveDefaultBrowserControlPort(9000)).toBe(9002);
    });

    it("falls back to default when result is invalid", () => {
      expect(deriveDefaultBrowserControlPort(65534)).toBe(DEFAULT_BROWSER_CONTROL_PORT);
    });
  });

  describe("deriveDefaultCanvasHostPort", () => {
    it("derives canvas host port from gateway port + 4", () => {
      expect(deriveDefaultCanvasHostPort(19496)).toBe(19500);
    });

    it("falls back to default for invalid port", () => {
      expect(deriveDefaultCanvasHostPort(65535)).toBe(DEFAULT_CANVAS_HOST_PORT);
    });
  });

  describe("deriveDefaultBrowserCdpPortRange", () => {
    it("derives CDP port range from browser control port + 9", () => {
      const range = deriveDefaultBrowserCdpPortRange(19498);
      expect(range.start).toBe(19507);
      expect(range.end).toBe(19606);
      expect(range.end).toBeGreaterThanOrEqual(range.start);
    });

    it("ensures end >= start even for edge cases", () => {
      const range = deriveDefaultBrowserCdpPortRange(65500);
      expect(range.end).toBeGreaterThanOrEqual(range.start);
    });

    it("uses default range constants", () => {
      expect(DEFAULT_BRIDGE_PORT).toBe(19497);
      expect(DEFAULT_BROWSER_CONTROL_PORT).toBe(19498);
      expect(DEFAULT_CANVAS_HOST_PORT).toBe(19500);
      expect(DEFAULT_BROWSER_CDP_PORT_RANGE_START).toBe(19507);
      expect(DEFAULT_BROWSER_CDP_PORT_RANGE_END).toBe(19606);
    });
  });
});
