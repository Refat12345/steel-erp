import { describe, it, expect } from "vitest";
import {
  MAX_TONS_PER_PRODUCTION_ENTRY,
  isTonsPerBundlePlausible,
  tonsPerBundle,
  validateTonEntry,
} from "./stock-entry-limits";

const rebarProduction = { requiresBundleCount: true, enforceEntryMax: true };

describe("validateTonEntry", () => {
  it("accepts a normal shift entry (~2 t per bundle)", () => {
    expect(validateTonEntry({ tons: 302.655, bundleCount: 152, ...rebarProduction })).toBeNull();
  });

  it("rejects a kilogram reading typed into the ton field", () => {
    // Real production case: 24 bundles recorded as 46,725 «tons».
    expect(validateTonEntry({ tons: 46725, bundleCount: 24, ...rebarProduction })).toEqual({
      messageKey: "tonEntryPerBundleTooHeavy",
      params: { perBundle: "1,946.875", min: "0.5", max: "3.5" },
    });
  });

  it("rejects a one-bundle kilogram reading even below the entry ceiling", () => {
    expect(validateTonEntry({ tons: 1000, bundleCount: 1, ...rebarProduction })?.messageKey).toBe(
      "tonEntryPerBundleTooHeavy",
    );
  });

  it("rejects implausibly light bundles without blaming kilograms", () => {
    expect(validateTonEntry({ tons: 10, bundleCount: 100, ...rebarProduction })).toEqual({
      messageKey: "tonEntryPerBundleTooLight",
      params: { perBundle: "0.100", min: "0.5", max: "3.5" },
    });
  });

  it("accepts the exact bounds", () => {
    expect(validateTonEntry({ tons: 5, bundleCount: 10, ...rebarProduction })).toBeNull();
    expect(validateTonEntry({ tons: 35, bundleCount: 10, ...rebarProduction })).toBeNull();
  });

  it("requires a bundle count on rebar tonnage", () => {
    for (const bundleCount of [null, undefined, 0, -3, 2.5]) {
      expect(validateTonEntry({ tons: 20, bundleCount, ...rebarProduction })).toEqual({
        messageKey: "tonEntryBundleCountRequired",
      });
    }
  });

  it("caps a single production entry even when the ratio looks plausible", () => {
    expect(validateTonEntry({ tons: 46725, bundleCount: 24000, ...rebarProduction })).toEqual({
      messageKey: "tonEntryAboveMax",
      params: { tons: "46,725.000", maxTons: "1,000" },
    });
  });

  it("lets an opening balance hold a whole bay", () => {
    expect(
      validateTonEntry({
        tons: 1676.54,
        bundleCount: 840,
        requiresBundleCount: true,
        enforceEntryMax: false,
      }),
    ).toBeNull();
  });

  it("checks only the ceiling on short-bar (no bundles)", () => {
    const shortbar = { bundleCount: null, requiresBundleCount: false, enforceEntryMax: true };
    expect(validateTonEntry({ tons: 2.5, ...shortbar })).toBeNull();
    expect(validateTonEntry({ tons: MAX_TONS_PER_PRODUCTION_ENTRY + 1, ...shortbar })?.messageKey).toBe(
      "tonEntryAboveMax",
    );
  });
});

describe("tonsPerBundle preview", () => {
  it("returns null until both values are usable", () => {
    expect(tonsPerBundle(0, 10)).toBeNull();
    expect(tonsPerBundle(20, 0)).toBeNull();
    expect(tonsPerBundle(20, 2.5)).toBeNull();
    expect(tonsPerBundle(Number.NaN, 10)).toBeNull();
  });

  it("computes the ratio and flags implausible values", () => {
    expect(tonsPerBundle(43.68, 22)).toBeCloseTo(1.985, 3);
    expect(isTonsPerBundlePlausible(1.985)).toBe(true);
    expect(isTonsPerBundlePlausible(1985)).toBe(false);
  });
});
