/**
 * Plausibility bounds for tonnage typed by hand on stock entry screens.
 *
 * The ton clerk reads the scale in kilograms. A rebar bundle weighs about 2 t,
 * so a kilogram reading typed into the ton field lands near 2,000 t per bundle.
 * These bounds reject that before it reaches the ledger.
 *
 * Shared by the service (authoritative) and the entry forms (early feedback).
 * Failures return messageKey + params under `errors.*` — never localized prose.
 */

import type { MessageKeyError } from "@/lib/services/errors";
import { formatDecimal } from "@/lib/number-format";

export const MIN_TONS_PER_BUNDLE = 0.5;
export const MAX_TONS_PER_BUNDLE = 3.5;

/** One production-in ton entry. A full shift is about 300–550 t. */
export const MAX_TONS_PER_PRODUCTION_ENTRY = 1000;

export interface TonEntryInput {
  tons: number;
  bundleCount: number | null | undefined;
  /** Rebar sites: the tonnage must say how many bundles it covers. */
  requiresBundleCount: boolean;
  /** Production-in only — an opening balance may hold a whole bay. */
  enforceEntryMax: boolean;
}

export interface TonEntryIssue extends MessageKeyError {
  params?: Record<string, string>;
}

export function validateTonEntry(input: TonEntryInput): TonEntryIssue | null {
  const { tons, bundleCount, requiresBundleCount, enforceEntryMax } = input;

  if (requiresBundleCount) {
    if (bundleCount == null || !Number.isInteger(bundleCount) || bundleCount <= 0) {
      return { messageKey: "tonEntryBundleCountRequired" };
    }
    const perBundle = tons / bundleCount;
    if (perBundle < MIN_TONS_PER_BUNDLE || perBundle > MAX_TONS_PER_BUNDLE) {
      return {
        messageKey:
          perBundle > MAX_TONS_PER_BUNDLE
            ? "tonEntryPerBundleTooHeavy"
            : "tonEntryPerBundleTooLight",
        params: {
          perBundle: formatDecimal(perBundle, 3),
          min: formatDecimal(MIN_TONS_PER_BUNDLE, 1),
          max: formatDecimal(MAX_TONS_PER_BUNDLE, 1),
        },
      };
    }
  }

  if (enforceEntryMax && tons > MAX_TONS_PER_PRODUCTION_ENTRY) {
    return {
      messageKey: "tonEntryAboveMax",
      params: {
        tons: formatDecimal(tons, 3),
        maxTons: formatDecimal(MAX_TONS_PER_PRODUCTION_ENTRY, 0),
      },
    };
  }

  return null;
}

/** Tons per bundle for a live form preview; null until both values are usable. */
export function tonsPerBundle(tons: number, bundleCount: number): number | null {
  if (!Number.isFinite(tons) || tons <= 0) return null;
  if (!Number.isInteger(bundleCount) || bundleCount <= 0) return null;
  return tons / bundleCount;
}

export function isTonsPerBundlePlausible(perBundle: number): boolean {
  return perBundle >= MIN_TONS_PER_BUNDLE && perBundle <= MAX_TONS_PER_BUNDLE;
}
