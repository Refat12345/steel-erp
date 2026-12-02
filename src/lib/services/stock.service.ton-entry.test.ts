/**
 * Hand-typed tonnage guards on production-in, opening balance and the
 * production-in correction.
 *
 * Pins:
 *  - Rebar tonnage must carry the bundle count it covers, and tons per bundle
 *    must be plausible — a kilogram reading typed as tons is rejected.
 *  - A single production entry is capped; an opening balance is not.
 *  - Short-bar (no bundles) checks only the cap and never stores a count.
 *  - A correction keeps the original's bundle count unless a new one is sent.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  $transaction: vi.fn(),
  stockLocation: { findUnique: vi.fn(), update: vi.fn() },
  sizeLookup: { findUnique: vi.fn() },
  steelClassification: { findUnique: vi.fn() },
  stockMovement: {
    groupBy: vi.fn(),
    aggregate: vi.fn(),
    create: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
  },
  auditLog: { create: vi.fn() },
}));

vi.mock("@/lib/db", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("./tx-retry", () => ({
  withRetry: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock("./audit.service", () => ({
  logAudit: vi.fn(async () => undefined),
}));
vi.mock("@/config/feature-flags", () => ({
  isStockModuleEnabled: () => true,
}));
vi.mock("./settings.service", () => ({
  clampEventWindow: vi.fn(async (from?: Date, to?: Date) => ({
    from,
    to,
    clamped: false,
    analyticsStartDate: null,
  })),
}));

import {
  recordProductionIn,
  recordOpeningBalance,
  correctProductionIn,
} from "./stock.service";

const USER_ID = 9;
const SIZE_14 = { id: 14, displayName: "14 مم" };

function rebarBay(overrides: Record<string, unknown> = {}) {
  return {
    id: 23,
    code: "A3",
    nameAr: "A3 أمامية",
    segment: "GENERAL" as const,
    unit: "BUNDLE" as const,
    isActive: true,
    isVirtual: false,
    allowedGrade: "FIRST" as const,
    expectedSizeId: SIZE_14.id,
    expectedSize: SIZE_14,
    expectedClassificationId: null,
    expectedClassification: null,
    ...overrides,
  };
}

function shortbarBay() {
  return {
    id: 60,
    code: "S1",
    nameAr: "قصير 1",
    segment: "SHORTBAR" as const,
    unit: "TON" as const,
    isActive: true,
    isVirtual: false,
    allowedGrade: null,
    expectedSizeId: null,
    expectedSize: null,
    expectedClassificationId: null,
    expectedClassification: null,
  };
}

function createdData(callIndex = 0): Record<string, unknown> {
  const call = mockPrisma.stockMovement.create.mock.calls[callIndex]?.[0] as {
    data: Record<string, unknown>;
  };
  return call.data;
}

let nextMovementId = 100;

beforeEach(() => {
  vi.clearAllMocks();
  nextMovementId = 100;
  mockPrisma.$transaction.mockImplementation(async (fn: unknown) =>
    typeof fn === "function" ? fn(mockPrisma) : fn,
  );
  mockPrisma.stockMovement.create.mockImplementation(async () => ({
    id: nextMovementId++,
  }));
  mockPrisma.stockMovement.groupBy.mockResolvedValue([]);
  mockPrisma.stockMovement.update.mockResolvedValue({});
  mockPrisma.auditLog.create.mockResolvedValue({});
  mockPrisma.sizeLookup.findUnique.mockResolvedValue(SIZE_14);
});

const rebarTon = (quantity: number, bundleCount?: number | null) => ({
  locationId: 23,
  unit: "TON" as const,
  sizeId: SIZE_14.id,
  quantity,
  bundleCount,
  reason: "",
});

describe("recordProductionIn — ton entry guards", () => {
  beforeEach(() => {
    mockPrisma.stockLocation.findUnique.mockResolvedValue(rebarBay());
  });

  it("rejects a kilogram reading typed as tons on a rebar bay", async () => {
    await expect(recordProductionIn(rebarTon(43680, 22), USER_ID)).rejects.toMatchObject({
      messageKey: "tonEntryPerBundleTooHeavy",
      params: { perBundle: "1,985.455", min: "0.5", max: "3.5" },
    });
    expect(mockPrisma.stockMovement.create).not.toHaveBeenCalled();
  });

  it("rejects rebar tonnage without a bundle count", async () => {
    await expect(recordProductionIn(rebarTon(43.68), USER_ID)).rejects.toMatchObject({
      messageKey: "tonEntryBundleCountRequired",
    });
    expect(mockPrisma.stockMovement.create).not.toHaveBeenCalled();
  });

  it("stores the bundle count with a plausible entry", async () => {
    await recordProductionIn(rebarTon(43.68, 22), USER_ID);

    expect(createdData()).toMatchObject({
      unit: "TON",
      quantity: "43.680",
      bundleCount: 22,
    });
  });

  it("never stores a bundle count on bundle rows", async () => {
    await recordProductionIn(
      { locationId: 23, unit: "BUNDLE", sizeId: SIZE_14.id, quantity: 22, bundleCount: 5 },
      USER_ID,
    );

    expect(createdData()).toMatchObject({ unit: "BUNDLE", bundleCount: null });
  });
});

describe("recordProductionIn — short-bar tonnage", () => {
  beforeEach(() => {
    mockPrisma.stockLocation.findUnique.mockResolvedValue(shortbarBay());
  });

  it("caps a single entry", async () => {
    await expect(
      recordProductionIn({ locationId: 60, unit: "TON", sizeId: null, quantity: 1500 }, USER_ID),
    ).rejects.toMatchObject({ messageKey: "tonEntryAboveMax" });
  });

  it("needs no bundle count and stores none", async () => {
    await recordProductionIn(
      { locationId: 60, unit: "TON", sizeId: null, quantity: 2.5, bundleCount: 7 },
      USER_ID,
    );

    expect(createdData()).toMatchObject({ quantity: "2.500", bundleCount: null });
  });
});

describe("recordOpeningBalance — ton entry guards", () => {
  beforeEach(() => {
    mockPrisma.stockLocation.findUnique.mockResolvedValue(rebarBay());
  });

  it("accepts a whole bay above the production-entry cap", async () => {
    await recordOpeningBalance(rebarTon(1676.54, 840), USER_ID);

    expect(createdData()).toMatchObject({
      type: "OPENING_BALANCE",
      quantity: "1676.540",
      bundleCount: 840,
    });
  });

  it("still rejects kilograms typed as tons", async () => {
    await expect(recordOpeningBalance(rebarTon(1676540, 840), USER_ID)).rejects.toMatchObject({
      messageKey: "tonEntryPerBundleTooHeavy",
    });
  });
});

describe("correctProductionIn — ton entry guards", () => {
  const original = (overrides: Record<string, unknown> = {}) => ({
    id: 26261,
    type: "PRODUCTION_IN" as const,
    locationId: 23,
    sizeId: SIZE_14.id,
    grade: "FIRST" as const,
    classificationId: null,
    quantity: 43680,
    unit: "TON" as const,
    bundleCount: 22,
    shift: "EVENING" as const,
    supersededById: null,
    location: { id: 23, code: "A3", nameAr: "A3 أمامية", isVirtual: false },
    ...overrides,
  });

  beforeEach(() => {
    mockPrisma.stockLocation.findUnique.mockResolvedValue(rebarBay());
    mockPrisma.stockMovement.aggregate.mockResolvedValue({ _sum: { quantity: 43680 } });
  });

  it("fixes a kilogram entry and keeps the original bundle count", async () => {
    mockPrisma.stockMovement.findUnique.mockResolvedValue(original());

    await correctProductionIn(
      { movementId: 26261, locationId: 23, quantity: 43.68, reason: "كغ بدل طن" },
      USER_ID,
    );

    expect(createdData(0)).toMatchObject({ type: "ADJUSTMENT", quantity: "-43680.000" });
    expect(createdData(1)).toMatchObject({
      type: "PRODUCTION_IN",
      quantity: "43.680",
      bundleCount: 22,
    });
  });

  it("rejects correcting to a kilogram value", async () => {
    mockPrisma.stockMovement.findUnique.mockResolvedValue(
      original({ quantity: 43.68 }),
    );

    await expect(
      correctProductionIn(
        { movementId: 26261, locationId: 23, quantity: 43680, reason: "خطأ تصحيح" },
        USER_ID,
      ),
    ).rejects.toMatchObject({ messageKey: "tonEntryPerBundleTooHeavy" });
    expect(mockPrisma.stockMovement.create).not.toHaveBeenCalled();
  });

  it("asks for a bundle count when the original entry has none", async () => {
    mockPrisma.stockMovement.findUnique.mockResolvedValue(original({ bundleCount: null }));

    await expect(
      correctProductionIn(
        { movementId: 26261, locationId: 23, quantity: 43.68, reason: "كغ بدل طن" },
        USER_ID,
      ),
    ).rejects.toMatchObject({ messageKey: "tonEntryBundleCountRequired" });

    await correctProductionIn(
      { movementId: 26261, locationId: 23, quantity: 43.68, bundleCount: 22, reason: "كغ بدل طن" },
      USER_ID,
    );
    expect(createdData(1)).toMatchObject({ quantity: "43.680", bundleCount: 22 });
  });
});
