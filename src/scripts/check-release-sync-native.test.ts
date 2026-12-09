import { describe, expect, it } from "vitest";

const { CANONICAL_NATIVE_PACKAGES } = (await import(
  new URL("../../scripts/stage-native-npm-packages.mjs", import.meta.url).href
)) as unknown as {
  CANONICAL_NATIVE_PACKAGES: readonly string[];
};

const { validateNativeReleaseSync } = (await import(
  new URL("../../scripts/check-release-sync.mjs", import.meta.url).href
)) as unknown as {
  validateNativeReleaseSync: (input: {
    rootPkg: Record<string, unknown>;
    nativePkg: Record<string, unknown>;
    cargoTomlContent: string;
    tauriCargoTomlContent?: string;
    tauriConf?: Record<string, unknown>;
    targetVersion: string;
  }) => string[];
};

function baseFixtures(overrides?: {
  rootOptionalDeps?: Record<string, string>;
  rootDeps?: Record<string, string>;
  nativePkgOverrides?: Record<string, unknown>;
  cargoVersion?: string;
  tauriCargoVersion?: string;
  tauriConfVersion?: string;
}) {
  const cargoVersion = overrides?.cargoVersion ?? "0.1.0";
  const targetVersion = "2.6.1-beta.3";
  return {
    targetVersion,
    cargoTomlContent: `[workspace]\nmembers = ["crates/coreblow-native"]\n\n[workspace.package]\nversion = "${cargoVersion}"\nedition = "2021"\n`,
    tauriCargoTomlContent: `[workspace]\n\n[package]\nname = "coreblow-desktop"\nversion = "${overrides?.tauriCargoVersion ?? targetVersion}"\n`,
    tauriConf: { productName: "CoreBlow", version: overrides?.tauriConfVersion ?? targetVersion },
    rootPkg: {
      name: "coreblow",
      version: targetVersion,
      dependencies: overrides?.rootDeps ?? {},
      optionalDependencies: overrides?.rootOptionalDeps ?? {},
    },
    nativePkg: {
      name: "@coreblow/native",
      version: "0.1.0",
      files: ["index.ts"],
      ...overrides?.nativePkgOverrides,
    },
  };
}

describe("validateNativeReleaseSync", () => {
  it("passes cleanly in pre-publish state (no optionalDependencies yet)", () => {
    const errs = validateNativeReleaseSync(baseFixtures());
    expect(errs).toEqual([]);
  });

  it("passes when all 8 canonical @coreblow/native-<triple> packages are pinned to Cargo/native version", () => {
    const pinnedAll8 = Object.fromEntries(CANONICAL_NATIVE_PACKAGES.map((pkg) => [pkg, "0.1.0"]));
    const errs = validateNativeReleaseSync(baseFixtures({ rootOptionalDeps: pinnedAll8 }));
    expect(errs).toEqual([]);
  });

  it("fails when only a subset of the 8 platform packages is listed in root optionalDependencies", () => {
    const partial = Object.fromEntries(
      CANONICAL_NATIVE_PACKAGES.slice(0, 6).map((pkg) => [pkg, "0.1.0"]),
    );
    const errs = validateNativeReleaseSync(baseFixtures({ rootOptionalDeps: partial }));
    expect(errs.some((e) => e.includes("missing canonical native packages"))).toBe(true);
  });

  it("fails when any platform optionalDependency uses ^/~ range or drifts from Cargo.toml version", () => {
    const caretDeps = Object.fromEntries(CANONICAL_NATIVE_PACKAGES.map((pkg) => [pkg, "^0.1.0"]));
    const caretErrs = validateNativeReleaseSync(baseFixtures({ rootOptionalDeps: caretDeps }));
    expect(caretErrs.some((e) => e.includes("exact pinned SemVer"))).toBe(true);

    const driftedDeps = Object.fromEntries(CANONICAL_NATIVE_PACKAGES.map((pkg) => [pkg, "0.2.0"]));
    const driftErrs = validateNativeReleaseSync(baseFixtures({ rootOptionalDeps: driftedDeps }));
    expect(driftErrs.some((e) => e.includes("does not match native crate version"))).toBe(true);
  });

  it("fails if native packages are placed in dependencies, .node is in root files, or Tauri version drifts", () => {
    const errs = validateNativeReleaseSync(
      baseFixtures({
        rootDeps: { "@coreblow/native-linux-x64-gnu": "0.1.0" },
        nativePkgOverrides: { files: ["index.ts", "coreblow-native.*.node"] },
        tauriConfVersion: "2.0.0",
      }),
    );
    expect(errs.some((e) => e.includes("must not include prebuilt .node"))).toBe(true);
    expect(errs.some((e) => e.includes("must not list @coreblow/native-linux-x64-gnu"))).toBe(true);
    expect(errs.some((e) => e.includes("tauri.conf.json version"))).toBe(true);
  });
});
