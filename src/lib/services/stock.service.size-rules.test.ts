/**
 * One-size / expectedSize rules for finished-goods stock.
 *
 * Pins:
 *  - Empty GENERAL/GOVERNORATES bay: inbound, adjust(+), and transfer-in
 *    must match location.expectedSize when configured.
 *  - Occupying positive BUNDLE balance wins over expectedSize.
 *  - ISOLATION is multi-size and skips the rule.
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
  recordTransfer,
  recordAdjustment,
  correctProductionIn,
} from "./stock.service";
import { ServiceError } from "./errors";

const USER_ID = 9;
const SIZE_10 = { id: 10, displayName: "10 مم" };
const SIZE_12 = { id: 12, displayName: "12 مم" };
const CLASS_B500B = {
  id: 7,
  code: "B500B",
  displayName: "B500B",
  grade: "FIRST" as const,
  isActive: true,
};

function generalLocation(overrides: Record<string, unknown> = {}) {
  return {
    id: 22,
    code: "A1",
    nameAr: "A1 أمامية",
    segment: "GENERAL" as const,
    unit: "BUNDLE" as const,
    isActive: true,
    isVirtual: false,
    allowedGrade: "FIRST" as const,
    expectedSizeId: SIZE_10.id,
    expectedSize: SIZE_10,
    expectedClassificationId: null,
    expectedClassification: null,
    ...overrides,
  };
}

function isolationLocation(overrides: Record<string, unknown> = {}) {
  return {
    id: 40,
    code: "I1",
    nameAr: "عزل 1",
    segment: "ISOLATION" as const,
    unit: "BUNDLE" as const,
    isActive: true,
    isVirtual: false,
    allowedGrade: "SECOND" as const,
    expectedSizeId: SIZE_10.id,
    expectedSize: SIZE_10,
    expectedClassificationId: null,
    expectedClassification: null,
    ...overrides,
  };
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
  mockPrisma.auditLog.create.mockResolvedValue({});
  mockPrisma.sizeLookup.findUnique.mockImplementation(
    async ({ where }: { where: { id: number } }) => {
      if (where.id === SIZE_10.id) return SIZE_10;
      if (where.id === SIZE_12.id) return SIZE_12;
      return null;
    },
  );
});

// ── Production-in ───────────────────────────────────────────────────────────

describe("recordProductionIn — expectedSize / one-size", () => {
  it("rejects a wrong size on an empty bay with expectedSize set", async () => {
    const loc = generalLocation();
    mockPrisma.stockLocation.findUnique.mockResolvedValue(loc);
    // Empty of positive bundles
    mockPrisma.stockMovement.groupBy.mockResolvedValue([]);

    await expect(
      recordProductionIn(
        {
          locationId: loc.id,
          unit: "BUNDLE",
          sizeId: SIZE_12.id,
          quantity: 2,
          reason: "wrong-size",
        },
        USER_ID,
      ),
    ).rejects.toMatchObject({
      messageKey: "locationSizeMustMatchExpected",
      params: { locationName: loc.nameAr, sizeName: SIZE_10.displayName },
    } satisfies Partial<ServiceError>);

    expect(mockPrisma.stockMovement.create).not.toHaveBeenCalled();
  });

  it("accepts the expected size on an empty bay", async () => {
    const loc = generalLocation();
    mockPrisma.stockLocation.findUnique.mockResolvedValue(loc);
    mockPrisma.stockMovement.groupBy
      // one-size check
      .mockResolvedValueOnce([])
      // imbalance check after create (bundles only → warn tons missing)
      .mockResolvedValueOnce([
        { unit: "BUNDLE", _sum: { quantity: 2 } },
      ]);

    const result = await recordProductionIn(
      {
        locationId: loc.id,
        unit: "BUNDLE",
        sizeId: SIZE_10.id,
        quantity: 2,
        reason: "ok",
      },
      USER_ID,
    );

    expect(result.movementId).toBe(100);
    expect(mockPrisma.stockMovement.create).toHaveBeenCalledTimes(1);
  });

  it("lets the occupying bundle size win over a stale expectedSize", async () => {
    const loc = generalLocation({
      // Config still says 10mm, but ground stock is 12mm
      expectedSizeId: SIZE_10.id,
      expectedSize: SIZE_10,
    });
    mockPrisma.stockLocation.findUnique.mockResolvedValue(loc);
    mockPrisma.stockMovement.groupBy
      .mockResolvedValueOnce([
        { sizeId: SIZE_12.id, _sum: { quantity: 5 } },
      ])
      .mockResolvedValueOnce([
        { unit: "BUNDLE", _sum: { quantity: 7 } },
        { unit: "TON", _sum: { quantity: 12 } },
      ]);

    const result = await recordProductionIn(
      {
        locationId: loc.id,
        unit: "BUNDLE",
        sizeId: SIZE_12.id,
        quantity: 2,
        reason: "continue-occupying",
      },
      USER_ID,
    );

    expect(result.movementId).toBe(100);
  });

  it("blocks a different size while the bay holds another positive bundle balance", async () => {
    const loc = generalLocation();
    mockPrisma.stockLocation.findUnique.mockResolvedValue(loc);
    mockPrisma.stockMovement.groupBy.mockResolvedValue([
      { sizeId: SIZE_10.id, _sum: { quantity: 4 } },
    ]);

    await expect(
      recordProductionIn(
        {
          locationId: loc.id,
          unit: "BUNDLE",
          sizeId: SIZE_12.id,
          quantity: 1,
          reason: "mix",
        },
        USER_ID,
      ),
    ).rejects.toMatchObject({
      messageKey: "locationHasOtherSizeEmptyFirst",
      params: { locationName: loc.nameAr, sizeName: SIZE_10.displayName },
    });
  });

  it("skips expectedSize enforcement in the ISOLATION multi-size zone", async () => {
    const loc = isolationLocation();
    mockPrisma.stockLocation.findUnique.mockResolvedValue(loc);
    // ISOLATION never runs the one-size/expectedSize branch — only imbalance groupBy
    mockPrisma.stockMovement.groupBy.mockResolvedValueOnce([
      { unit: "BUNDLE", _sum: { quantity: 1 } },
      { unit: "TON", _sum: { quantity: 2 } },
    ]);

    const result = await recordProductionIn(
      {
        locationId: loc.id,
        unit: "BUNDLE",
        sizeId: SIZE_12.id, // differs from expectedSize 10
        quantity: 1,
        reason: "isolation-ok",
      },
      USER_ID,
    );

    expect(result.movementId).toBe(100);
  });
});

// ── Transfer ────────────────────────────────────────────────────────────────

describe("recordTransfer — destination expectedSize / one-size", () => {
  const from = generalLocation({
    id: 1,
    code: "S1",
    nameAr: "مصدر",
    expectedSizeId: null,
    expectedSize: null,
  });

  function mockLocations(
    to: ReturnType<typeof generalLocation> | ReturnType<typeof isolationLocation>,
  ) {
    mockPrisma.stockLocation.findUnique.mockImplementation(
      async ({ where }: { where: { id: number } }) => {
        if (where.id === from.id) return from;
        if (where.id === to.id) return to;
        return null;
      },
    );
  }

  function mockHealthySourceBalances() {
    mockPrisma.stockMovement.aggregate
      // source bundles
      .mockResolvedValueOnce({ _sum: { quantity: 10 } })
      // source tons
      .mockResolvedValueOnce({ _sum: { quantity: 20 } });
  }

  it("rejects transfer into an empty bay reserved for another size", async () => {
    const to = generalLocation({
      id: 2,
      code: "D1",
      nameAr: "وجهة",
      expectedSizeId: SIZE_10.id,
      expectedSize: SIZE_10,
    });
    mockLocations(to);
    mockPrisma.stockMovement.groupBy.mockResolvedValue([]); // empty dest

    await expect(
      recordTransfer(
        {
          fromLocationId: from.id,
          toLocationId: to.id,
          sizeId: SIZE_12.id,
          quantity: 1,
          quantityTons: 1.5,
          reason: "mismatch",
        },
        USER_ID,
      ),
    ).rejects.toMatchObject({
      messageKey: "locationSizeMustMatchExpected",
      params: { locationName: to.nameAr, sizeName: SIZE_10.displayName },
    });

    expect(mockPrisma.stockMovement.create).not.toHaveBeenCalled();
  });

  it("accepts transfer into an empty bay when size matches expectedSize", async () => {
    const to = generalLocation({
      id: 2,
      code: "D1",
      nameAr: "وجهة",
      expectedSizeId: SIZE_10.id,
      expectedSize: SIZE_10,
    });
    mockLocations(to);
    mockPrisma.stockMovement.groupBy.mockResolvedValue([]); // empty dest
    mockHealthySourceBalances();

    const result = await recordTransfer(
      {
        fromLocationId: from.id,
        toLocationId: to.id,
        sizeId: SIZE_10.id,
        quantity: 1,
        quantityTons: 1.5,
        reason: "ok",
      },
      USER_ID,
    );

    expect(result.outMovementId).toBeDefined();
    expect(result.inMovementId).toBeDefined();
    // BUNDLE out/in + TON out/in
    expect(mockPrisma.stockMovement.create).toHaveBeenCalledTimes(4);
  });

  it("rejects transfer into a bay occupied by a different size", async () => {
    const to = generalLocation({
      id: 2,
      code: "D1",
      nameAr: "وجهة",
      expectedSizeId: SIZE_12.id,
      expectedSize: SIZE_12,
    });
    mockLocations(to);
    mockPrisma.stockMovement.groupBy.mockResolvedValue([
      { sizeId: SIZE_12.id, _sum: { quantity: 3 } },
    ]);

    await expect(
      recordTransfer(
        {
          fromLocationId: from.id,
          toLocationId: to.id,
          sizeId: SIZE_10.id,
          quantity: 1,
          quantityTons: 1.2,
          reason: "occupied",
        },
        USER_ID,
      ),
    ).rejects.toMatchObject({
      messageKey: "destLocationHasOtherSizeEmptyFirst",
      params: { locationName: to.nameAr, sizeName: SIZE_12.displayName },
    });
  });

  it("allows transfer into ISOLATION even when expectedSize differs", async () => {
    const to = isolationLocation({ id: 2, code: "I2", nameAr: "عزل وجهة" });
    mockLocations(to);
    // No dest one-size groupBy for ISOLATION — only aggregates for source
    mockHealthySourceBalances();

    const result = await recordTransfer(
      {
        fromLocationId: from.id,
        toLocationId: to.id,
        sizeId: SIZE_12.id,
        quantity: 1,
        quantityTons: 1.1,
        reason: "isolation",
      },
      USER_ID,
    );

    expect(result.outMovementId).toBeDefined();
    expect(mockPrisma.stockMovement.groupBy).not.toHaveBeenCalled();
  });
});

// ── Adjustment ──────────────────────────────────────────────────────────────

describe("recordAdjustment — expectedSize on empty bay", () => {
  it("rejects introducing a new positive line that mismatches expectedSize", async () => {
    const loc = generalLocation({ expectedSize: undefined });
    mockPrisma.stockLocation.findUnique.mockResolvedValue(loc);
    // Current balance for (loc, size 12, BUNDLE) is 0
    mockPrisma.stockMovement.aggregate.mockResolvedValue({
      _sum: { quantity: 0 },
    });
    // Empty of positive bundles
    mockPrisma.stockMovement.groupBy.mockResolvedValue([]);

    await expect(
      recordAdjustment(
        {
          locationId: loc.id,
          unit: "BUNDLE",
          sizeId: SIZE_12.id,
          actualQuantity: 3,
          reason: "count-wrong-size",
        },
        USER_ID,
      ),
    ).rejects.toMatchObject({
      messageKey: "locationSizeMustMatchExpected",
      params: { locationName: loc.nameAr, sizeName: SIZE_10.displayName },
    });
  });

  it("still allows counting down a legacy wrong-size line that is already positive", async () => {
    const loc = generalLocation({ expectedSize: undefined });
    mockPrisma.stockLocation.findUnique.mockResolvedValue(loc);
    // Already holds 5 of size 12 — correction down to 2 (delta negative)
    mockPrisma.stockMovement.aggregate.mockResolvedValue({
      _sum: { quantity: 5 },
    });

    const result = await recordAdjustment(
      {
        locationId: loc.id,
        unit: "BUNDLE",
        sizeId: SIZE_12.id,
        actualQuantity: 2,
        reason: "drain-legacy",
      },
      USER_ID,
    );

    expect(result.delta).toBe(-3);
    expect(result.movementId).toBe(100);
    // one-size branch only runs when current ≤ 0
    expect(mockPrisma.stockMovement.groupBy).not.toHaveBeenCalled();
  });

  it("zeroes a negative leftover line of another size on an occupied bay", async () => {
    const loc = generalLocation();
    mockPrisma.stockLocation.findUnique.mockResolvedValue(loc);
    // Tons of 12mm left negative after its bundles were loaded out; the bay
    // now holds 10mm bundles.
    mockPrisma.stockMovement.aggregate.mockResolvedValue({
      _sum: { quantity: -66.385 },
    });
    mockPrisma.stockMovement.groupBy.mockResolvedValue([
      { sizeId: SIZE_10.id, _sum: { quantity: 5 } },
    ]);

    const result = await recordAdjustment(
      {
        locationId: loc.id,
        unit: "TON",
        sizeId: SIZE_12.id,
        actualQuantity: 0,
        reason: "تصفير رصيد متبقٍ",
      },
      USER_ID,
    );

    expect(result.delta).toBe(66.385);
    expect(mockPrisma.stockMovement.create.mock.calls[0][0].data).toMatchObject({
      type: "ADJUSTMENT",
      sizeId: SIZE_12.id,
      unit: "TON",
      quantity: "66.385",
    });
  });

  it("still blocks a non-zero count for another size on an occupied bay", async () => {
    const loc = generalLocation();
    mockPrisma.stockLocation.findUnique.mockResolvedValue(loc);
    mockPrisma.stockMovement.aggregate.mockResolvedValue({
      _sum: { quantity: -66.385 },
    });
    mockPrisma.stockMovement.groupBy.mockResolvedValue([
      { sizeId: SIZE_10.id, _sum: { quantity: 5 } },
    ]);

    await expect(
      recordAdjustment(
        {
          locationId: loc.id,
          unit: "TON",
          sizeId: SIZE_12.id,
          actualQuantity: 4,
          reason: "count-wrong-size",
        },
        USER_ID,
      ),
    ).rejects.toMatchObject({
      messageKey: "locationHasOtherSizeCorrectFirst",
      params: { locationName: loc.nameAr, sizeName: SIZE_10.displayName },
    });
    expect(mockPrisma.stockMovement.create).not.toHaveBeenCalled();
  });

  it("zeroes a negative leftover on an empty bay reserved for another size", async () => {
    const loc = generalLocation();
    mockPrisma.stockLocation.findUnique.mockResolvedValue(loc);
    mockPrisma.stockMovement.aggregate.mockResolvedValue({
      _sum: { quantity: -20 },
    });
    mockPrisma.stockMovement.groupBy.mockResolvedValue([]);

    const result = await recordAdjustment(
      {
        locationId: loc.id,
        unit: "TON",
        sizeId: SIZE_12.id,
        actualQuantity: 0,
        reason: "تصفير رصيد متبقٍ",
      },
      USER_ID,
    );

    expect(result.delta).toBe(20);
  });
});

// ── Production-in correct ───────────────────────────────────────────────────

describe("correctProductionIn — destination one-size", () => {
  const original = {
    id: 55,
    type: "PRODUCTION_IN" as const,
    locationId: 22,
    sizeId: SIZE_10.id,
    grade: "FIRST" as const,
    classificationId: null,
    quantity: 4,
    unit: "BUNDLE" as const,
    shift: "MORNING" as const,
    supersededById: null,
    location: {
      id: 22,
      code: "A1",
      nameAr: "A1 أمامية",
      isVirtual: false,
      allowedGrade: "FIRST" as const,
      expectedClassificationId: null as number | null,
    },
  };

  it("rejects moving to a bay that holds a different size", async () => {
    const dest = generalLocation({
      id: 33,
      code: "B3",
      nameAr: "B3",
      expectedSizeId: SIZE_12.id,
      expectedSize: SIZE_12,
    });
    mockPrisma.stockMovement.findUnique.mockResolvedValue(original);
    mockPrisma.stockMovement.aggregate.mockResolvedValue({
      _sum: { quantity: 4 },
    });
    mockPrisma.stockLocation.findUnique.mockResolvedValue(dest);
    mockPrisma.stockMovement.groupBy.mockResolvedValue([
      { sizeId: SIZE_12.id, _sum: { quantity: 8 } },
    ]);

    await expect(
      correctProductionIn(
        {
          movementId: original.id,
          locationId: dest.id,
          quantity: 4,
          reason: "wrong-bay-size",
        },
        USER_ID,
      ),
    ).rejects.toMatchObject({
      messageKey: "locationHasOtherSizeEmptyFirst",
      params: { locationName: dest.nameAr, sizeName: SIZE_12.displayName },
    });

    expect(mockPrisma.stockMovement.create).not.toHaveBeenCalled();
  });

  it("accepts a qty-only correction on the same bay", async () => {
    const loc = generalLocation();
    mockPrisma.stockMovement.findUnique.mockResolvedValue(original);
    mockPrisma.stockMovement.aggregate.mockResolvedValue({
      _sum: { quantity: 4 },
    });
    mockPrisma.stockLocation.findUnique.mockResolvedValue(loc);
    // After reverse simulation the bay is empty of positive bundles
    mockPrisma.stockMovement.groupBy.mockResolvedValue([
      { sizeId: SIZE_10.id, _sum: { quantity: 4 } },
    ]);
    mockPrisma.stockMovement.update.mockResolvedValue({});

    const result = await correctProductionIn(
      {
        movementId: original.id,
        locationId: loc.id,
        quantity: 3,
        reason: "count-fix",
      },
      USER_ID,
    );

    expect(result.originalMovementId).toBe(55);
    expect(result.reverseMovementId).toBe(100);
    expect(result.newMovementId).toBe(101);
    expect(mockPrisma.stockMovement.create).toHaveBeenCalledTimes(2);
    expect(mockPrisma.stockMovement.update).toHaveBeenCalledWith({
      where: { id: 55 },
      data: { supersededById: 101 },
    });
  });

  it("reverses the whole entry when part of it was already loaded out", async () => {
    // 10 entered, a truck took 4, 6 left. The entry should have been 8, so
    // the bay must end at 8 − 4 = 4 — not 8.
    const loc = generalLocation();
    mockPrisma.stockMovement.findUnique.mockResolvedValue({ ...original, quantity: 10 });
    mockPrisma.stockMovement.aggregate.mockResolvedValue({
      _sum: { quantity: 6 },
    });
    mockPrisma.stockLocation.findUnique.mockResolvedValue(loc);
    mockPrisma.stockMovement.groupBy.mockResolvedValue([
      { sizeId: SIZE_10.id, _sum: { quantity: 6 } },
    ]);
    mockPrisma.stockMovement.update.mockResolvedValue({});

    const result = await correctProductionIn(
      {
        movementId: original.id,
        locationId: loc.id,
        quantity: 8,
        reason: "already-loaded",
      },
      USER_ID,
    );

    expect(result.reversedQuantity).toBe(10);
    expect(result.sourceBalance).toBe(4);
    expect(result.warningKey).toBeNull();
    expect(mockPrisma.stockMovement.create).toHaveBeenCalledTimes(2);
    expect(mockPrisma.stockMovement.create.mock.calls[0][0].data.quantity).toBe("-10.000");
    expect(mockPrisma.stockMovement.create.mock.calls[1][0].data.quantity).toBe("8.000");
  });

  it("warns when more left the bay than the corrected quantity", async () => {
    // 4 entered, trucks took 3, then the entry is corrected down to 2.
    const loc = generalLocation();
    mockPrisma.stockMovement.findUnique.mockResolvedValue(original);
    mockPrisma.stockMovement.aggregate.mockResolvedValue({
      _sum: { quantity: 1 },
    });
    mockPrisma.stockLocation.findUnique.mockResolvedValue(loc);
    mockPrisma.stockMovement.groupBy.mockResolvedValue([
      { sizeId: SIZE_10.id, _sum: { quantity: 1 } },
    ]);
    mockPrisma.stockMovement.update.mockResolvedValue({});

    const result = await correctProductionIn(
      {
        movementId: original.id,
        locationId: loc.id,
        quantity: 2,
        reason: "over-loaded",
      },
      USER_ID,
    );

    expect(result.sourceBalance).toBe(-1);
    expect(result.warningKey).toBe("productionCorrectSourceNegative");
    expect(result.warningParams).toEqual({ locationName: "A1 أمامية", balance: "-1" });
    expect(mockPrisma.stockMovement.create.mock.calls[0][0].data.quantity).toBe("-4.000");
  });

  it("warns on the old bay when moving an entry whose stock already left", async () => {
    const dest = generalLocation({ id: 33, code: "B3", nameAr: "B3" });
    mockPrisma.stockMovement.findUnique.mockResolvedValue(original);
    mockPrisma.stockMovement.aggregate.mockResolvedValue({
      _sum: { quantity: 1 },
    });
    mockPrisma.stockLocation.findUnique.mockResolvedValue(dest);
    mockPrisma.stockMovement.groupBy.mockResolvedValue([]);
    mockPrisma.stockMovement.update.mockResolvedValue({});

    const result = await correctProductionIn(
      {
        movementId: original.id,
        locationId: dest.id,
        quantity: 4,
        reason: "wrong-bay",
      },
      USER_ID,
    );

    expect(result.sourceBalance).toBe(-3);
    expect(result.warningParams).toEqual({ locationName: "A1 أمامية", balance: "-3" });
    expect(mockPrisma.stockMovement.create.mock.calls[0][0].data).toMatchObject({
      locationId: 22,
      quantity: "-4.000",
    });
    expect(mockPrisma.stockMovement.create.mock.calls[1][0].data).toMatchObject({
      locationId: 33,
      quantity: "4.000",
    });
  });
});

describe("correctProductionIn — bay classification changed after the entry", () => {
  const ordinaryEntry = {
    id: 56,
    type: "PRODUCTION_IN" as const,
    locationId: 22,
    sizeId: SIZE_10.id,
    grade: "FIRST" as const,
    classificationId: null as number | null,
    quantity: 10,
    unit: "BUNDLE" as const,
    shift: "MORNING" as const,
    supersededById: null,
    location: {
      id: 22,
      code: "A1",
      nameAr: "A1 أمامية",
      isVirtual: false,
      allowedGrade: "FIRST" as const,
      expectedClassificationId: null as number | null,
    },
  };

  it("reverses from the B500B line after the bay was dedicated", async () => {
    // Entered as ordinary; dedicating A1 moved the 10 bundles to B500B.
    const entry = {
      ...ordinaryEntry,
      location: { ...ordinaryEntry.location, expectedClassificationId: CLASS_B500B.id },
    };
    const loc = generalLocation({
      expectedClassificationId: CLASS_B500B.id,
      expectedClassification: CLASS_B500B,
    });
    mockPrisma.stockMovement.findUnique.mockResolvedValue(entry);
    mockPrisma.stockMovement.aggregate.mockResolvedValue({
      _sum: { quantity: 10 },
    });
    mockPrisma.stockLocation.findUnique.mockResolvedValue(loc);
    mockPrisma.stockMovement.groupBy.mockResolvedValue([
      { sizeId: SIZE_10.id, _sum: { quantity: 10 } },
    ]);
    mockPrisma.stockMovement.update.mockResolvedValue({});

    const result = await correctProductionIn(
      { movementId: entry.id, locationId: loc.id, quantity: 8, reason: "count-fix" },
      USER_ID,
    );

    expect(mockPrisma.stockMovement.aggregate.mock.calls[0][0].where).toMatchObject({
      locationId: 22,
      classificationId: CLASS_B500B.id,
    });
    expect(mockPrisma.stockMovement.create.mock.calls[0][0].data).toMatchObject({
      type: "ADJUSTMENT",
      classificationId: CLASS_B500B.id,
      quantity: "-10.000",
    });
    expect(mockPrisma.stockMovement.create.mock.calls[1][0].data).toMatchObject({
      type: "PRODUCTION_IN",
      classificationId: CLASS_B500B.id,
      quantity: "8.000",
    });
    expect(result.sourceBalance).toBe(8);
    expect(result.warningKey).toBeNull();
  });

  it("reverses from the ordinary line after the bay's B500B dedication was removed", async () => {
    const entry = { ...ordinaryEntry, classificationId: CLASS_B500B.id };
    const loc = generalLocation();
    mockPrisma.stockMovement.findUnique.mockResolvedValue(entry);
    mockPrisma.stockMovement.aggregate.mockResolvedValue({
      _sum: { quantity: 10 },
    });
    mockPrisma.stockLocation.findUnique.mockResolvedValue(loc);
    mockPrisma.stockMovement.groupBy.mockResolvedValue([
      { sizeId: SIZE_10.id, _sum: { quantity: 10 } },
    ]);
    mockPrisma.stockMovement.update.mockResolvedValue({});

    const result = await correctProductionIn(
      { movementId: entry.id, locationId: loc.id, quantity: 8, reason: "count-fix" },
      USER_ID,
    );

    expect(mockPrisma.stockMovement.aggregate.mock.calls[0][0].where).toMatchObject({
      classificationId: null,
    });
    expect(mockPrisma.stockMovement.create.mock.calls[0][0].data.classificationId).toBeNull();
    expect(mockPrisma.stockMovement.create.mock.calls[1][0].data.classificationId).toBeNull();
    expect(result.sourceBalance).toBe(8);
  });

  it("keeps rejecting B500B stock moved onto an ordinary bay", async () => {
    const entry = {
      ...ordinaryEntry,
      classificationId: CLASS_B500B.id,
      location: { ...ordinaryEntry.location, expectedClassificationId: CLASS_B500B.id },
    };
    const dest = generalLocation({ id: 33, code: "B3", nameAr: "B3" });
    mockPrisma.stockMovement.findUnique.mockResolvedValue(entry);
    mockPrisma.stockMovement.aggregate.mockResolvedValue({
      _sum: { quantity: 10 },
    });
    mockPrisma.stockLocation.findUnique.mockResolvedValue(dest);
    mockPrisma.stockMovement.groupBy.mockResolvedValue([]);

    await expect(
      correctProductionIn(
        { movementId: entry.id, locationId: dest.id, quantity: 10, reason: "wrong-bay" },
        USER_ID,
      ),
    ).rejects.toMatchObject({ messageKey: "locationMustStayUnclassified" });
  });
});

// ── Location B500B dedication ───────────────────────────────────────────────

describe("recordProductionIn — location classification dedication", () => {
  beforeEach(() => {
    mockPrisma.steelClassification.findUnique.mockImplementation(
      async ({ where }: { where: { id: number } }) =>
        where.id === CLASS_B500B.id ? CLASS_B500B : null,
    );
  });

  it("inherits B500B on a dedicated bay when inbound omits classification", async () => {
    const loc = generalLocation({
      expectedClassificationId: CLASS_B500B.id,
      expectedClassification: CLASS_B500B,
    });
    mockPrisma.stockLocation.findUnique.mockResolvedValue(loc);
    mockPrisma.stockMovement.groupBy
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ unit: "BUNDLE", _sum: { quantity: 2 } }]);

    await recordProductionIn(
      {
        locationId: loc.id,
        unit: "BUNDLE",
        sizeId: SIZE_10.id,
        quantity: 2,
        reason: "b500b-bay",
      },
      USER_ID,
    );

    expect(mockPrisma.stockMovement.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ classificationId: CLASS_B500B.id }),
      }),
    );
  });

  it("marks an ordinary bay as B500B when inbound sends B500B", async () => {
    const loc = generalLocation();
    const dedicated = {
      ...loc,
      expectedClassificationId: CLASS_B500B.id,
      expectedClassification: CLASS_B500B,
    };
    mockPrisma.stockLocation.findUnique.mockResolvedValue(loc);
    mockPrisma.stockLocation.update.mockResolvedValue(dedicated);
    mockPrisma.stockMovement.groupBy
      .mockResolvedValueOnce([]) // one-size
      .mockResolvedValueOnce([]) // retag unclassified
      .mockResolvedValueOnce([{ unit: "BUNDLE", _sum: { quantity: 2 } }]);

    await recordProductionIn(
      {
        locationId: loc.id,
        unit: "BUNDLE",
        sizeId: SIZE_10.id,
        classificationId: CLASS_B500B.id,
        quantity: 2,
        reason: "now-known-b500b",
      },
      USER_ID,
    );

    expect(mockPrisma.stockLocation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { expectedClassificationId: CLASS_B500B.id },
      }),
    );
    expect(mockPrisma.stockMovement.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ classificationId: CLASS_B500B.id }),
      }),
    );
  });

  it("retags existing unclassified bundles when the bay is marked B500B", async () => {
    const loc = generalLocation();
    const dedicated = {
      ...loc,
      expectedClassificationId: CLASS_B500B.id,
      expectedClassification: CLASS_B500B,
    };
    mockPrisma.stockLocation.findUnique.mockResolvedValue(loc);
    mockPrisma.stockLocation.update.mockResolvedValue(dedicated);
    mockPrisma.stockMovement.groupBy
      .mockResolvedValueOnce([{ sizeId: SIZE_10.id, _sum: { quantity: 8 } }]) // one-size occupied
      .mockResolvedValueOnce([
        {
          sizeId: SIZE_10.id,
          grade: "FIRST",
          unit: "BUNDLE",
          _sum: { quantity: 8 },
        },
      ]) // retag
      .mockResolvedValueOnce([{ unit: "BUNDLE", _sum: { quantity: 10 } }]);

    await recordProductionIn(
      {
        locationId: loc.id,
        unit: "BUNDLE",
        sizeId: SIZE_10.id,
        classificationId: CLASS_B500B.id,
        quantity: 2,
        reason: "retag-occupied",
      },
      USER_ID,
    );

    const created = mockPrisma.stockMovement.create.mock.calls.map(
      (c: Array<{ data: { type: string; classificationId: number | null; quantity: string } }>) =>
        c[0].data,
    );
    expect(created).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "ADJUSTMENT",
          classificationId: null,
          quantity: "-8.000",
        }),
        expect.objectContaining({
          type: "ADJUSTMENT",
          classificationId: CLASS_B500B.id,
          quantity: "8.000",
        }),
        expect.objectContaining({
          type: "PRODUCTION_IN",
          classificationId: CLASS_B500B.id,
          quantity: "2.000",
        }),
      ]),
    );
  });
});

describe("recordTransfer — destination classification dedication", () => {
  const from = generalLocation({
    id: 1,
    code: "S1",
    nameAr: "مصدر",
    expectedSizeId: null,
    expectedSize: null,
  });

  function mockLocations(
    to: ReturnType<typeof generalLocation> | ReturnType<typeof isolationLocation>,
  ) {
    mockPrisma.stockLocation.findUnique.mockImplementation(
      async ({ where }: { where: { id: number } }) => {
        if (where.id === from.id) return from;
        if (where.id === to.id) return to;
        return null;
      },
    );
  }

  beforeEach(() => {
    mockPrisma.steelClassification.findUnique.mockImplementation(
      async ({ where }: { where: { id: number } }) =>
        where.id === CLASS_B500B.id ? CLASS_B500B : null,
    );
  });

  it("rejects transferring B500B into an ordinary first-grade bay", async () => {
    const to = generalLocation({
      id: 2,
      code: "D1",
      nameAr: "وجهة",
      expectedSizeId: null,
      expectedSize: null,
    });
    mockLocations(to);

    await expect(
      recordTransfer(
        {
          fromLocationId: from.id,
          toLocationId: to.id,
          sizeId: SIZE_10.id,
          classificationId: CLASS_B500B.id,
          quantity: 1,
          quantityTons: 1.2,
          reason: "class-mismatch",
        },
        USER_ID,
      ),
    ).rejects.toMatchObject({
      messageKey: "locationMustStayUnclassified",
      params: { locationName: to.nameAr },
    });

    expect(mockPrisma.stockMovement.create).not.toHaveBeenCalled();
  });

  it("rejects transferring ordinary rebar into a B500B bay", async () => {
    const to = generalLocation({
      id: 2,
      code: "D1",
      nameAr: "وجهة B500B",
      expectedSizeId: null,
      expectedSize: null,
      expectedClassificationId: CLASS_B500B.id,
      expectedClassification: CLASS_B500B,
    });
    mockLocations(to);

    await expect(
      recordTransfer(
        {
          fromLocationId: from.id,
          toLocationId: to.id,
          sizeId: SIZE_10.id,
          quantity: 1,
          quantityTons: 1.2,
          reason: "ordinary-to-b500b",
        },
        USER_ID,
      ),
    ).rejects.toMatchObject({
      messageKey: "locationMustMatchExpectedClassification",
      params: { locationName: to.nameAr, classification: CLASS_B500B.displayName },
    });

    expect(mockPrisma.stockMovement.create).not.toHaveBeenCalled();
  });
});
