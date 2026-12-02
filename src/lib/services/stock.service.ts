import { randomUUID } from "crypto";
import { prisma } from "@/lib/db";
import {
  Prisma,
  type StockLocationSegment,
  type StockMovementType,
  type SalesOrderGrade,
} from "@prisma/client";
import Decimal from "decimal.js";
import type {
  ProductionInInput,
  TransferInput,
  AdjustmentInput,
  CorrectProductionInInput,
} from "@/lib/validators/stock-movement";
import type { PaginationParams, PaginatedResult } from "@/lib/api-utils";
import { validateTonEntry } from "@/lib/stock-entry-limits";
import { ServiceError, toServiceError } from "./errors";
import { logAudit } from "./audit.service";
import { withRetry } from "./tx-retry";
import { logger } from "@/lib/logger";
import { isStockModuleEnabled } from "@/config/feature-flags";
import { clampEventWindow } from "./settings.service";
import { dedicateLocationToClassificationInTx } from "./stock-classification-retag";

// ── Unit model (segment → tracked counting units) ───────────────────────────

export type StockUnit = "BUNDLE" | "TON";

/**
 * Which counting units a location tracks, derived from its segment:
 *  - Rebar (GENERAL / GOVERNORATES / ISOLATION) = المبروم → BOTH bundles
 *    (primary) AND tons. The two are parallel balances of the SAME physical
 *    stock: production-in adds each unit separately (two roles), load-out
 *    deducts both, and the map shows «40 ربطة / 82 طن».
 *  - Short-bar (SHORTBAR) = القصائر → tons only.
 * The location's `unit` column stays the PRIMARY unit (BUNDLE for rebar,
 * TON for short-bar) so all existing single-unit consumers keep working.
 */
export function trackedUnits(segment: StockLocationSegment): StockUnit[] {
  return segment === "SHORTBAR" ? ["TON"] : ["BUNDLE", "TON"];
}

/** Rebar sites track two units in parallel; short-bar tracks one. */
export function isDualUnit(segment: StockLocationSegment): boolean {
  return segment !== "SHORTBAR";
}

/**
 * For a TON movement, is a size required? Yes for rebar (the tonnage mirrors
 * the same size as the bundles), no for short-bar (the site is the material).
 */
function tonNeedsSize(segment: StockLocationSegment): boolean {
  return isDualUnit(segment);
}

/**
 * Whether a location enforces the one-size-per-location rule. First-grade sites
 * (GENERAL / GOVERNORATES) are physically single-size zones, so mixing sizes is
 * blocked. The second-grade ISOLATION area is a multi-row zone that physically
 * holds many sizes at once, so the rule is lifted (the ledger already tracks a
 * separate per-size balance within the location). SHORTBAR has no size concept.
 */
function enforcesOneSize(segment: StockLocationSegment): boolean {
  return segment === "GENERAL" || segment === "GOVERNORATES";
}

// ── Operational day & work shifts (08:00 → 08:00 next day) ──────────────────

export type ShiftValue = "MORNING" | "EVENING";

/** The operational day starts at 08:00, not midnight. */
export const DAY_START_HOUR = 8;
/** MORNING = 08:00–20:00, EVENING = 20:00–08:00. */
export const SHIFT_BOUNDARY_HOURS = [8, 20] as const;
/**
 * Minutes after a shift boundary during which a clerk may assign the entry to
 * the shift that just ended (late recording of the previous shift's output).
 */
export const SHIFT_GRACE_MINUTES = 60;

/** Shift a timestamp naturally falls in, by wall-clock (server) time. */
export function naturalShift(d: Date): ShiftValue {
  const h = d.getHours();
  return h >= 8 && h < 20 ? "MORNING" : "EVENING";
}

/** Is `d` inside the grace window right after a boundary (08:00 / 20:00)? */
export function inShiftGraceWindow(d: Date): boolean {
  const minutesIntoDay = d.getHours() * 60 + d.getMinutes();
  return SHIFT_BOUNDARY_HOURS.some((boundary) => {
    const elapsed = minutesIntoDay - boundary * 60;
    return elapsed >= 0 && elapsed < SHIFT_GRACE_MINUTES;
  });
}

/** Start of the operational day (the most recent 08:00) containing `d`. */
export function operationalDayStart(d: Date): Date {
  const start = new Date(d);
  start.setHours(DAY_START_HOUR, 0, 0, 0);
  if (d < start) start.setDate(start.getDate() - 1);
  return start;
}

/**
 * Does a movement recorded at `createdAt` with (possibly overridden) `shift`
 * belong to the operational day BEFORE the one its timestamp falls in?
 * Only one override case crosses the day boundary: an entry recorded in the
 * morning grace window (08:00–08:30) assigned to EVENING — that evening is
 * the previous operational day's. The 20:00 override (EVENING slot assigned
 * to MORNING) stays within the same operational day.
 */
export function belongsToPreviousOperationalDay(
  createdAt: Date,
  shift: ShiftValue | null,
): boolean {
  return shift === "EVENING" && naturalShift(createdAt) === "MORNING";
}

// ── Balances (always computed from movements, never stored) ─────────────────

export interface BalanceLine {
  sizeId: number | null;
  sizeName: string | null;
  grade: SalesOrderGrade | null;
  /** Technical classification (B500B / B400DWR); null = unclassified stock. */
  classificationId: number | null;
  classificationName: string | null;
  unit: StockUnit;
  quantity: number;
}

export interface LocationBalance {
  locationId: number;
  code: string;
  nameAr: string;
  yardId: number;
  yardNameAr: string;
  segment: StockLocationSegment;
  unit: "BUNDLE" | "TON";
  /** True for rebar sites that carry a parallel tonnage balance. */
  isDualUnit: boolean;
  /** Commercial grade of everything stored here (null for short-bar). */
  allowedGrade: SalesOrderGrade | null;
  expectedSize: { id: number; displayName: string } | null;
  /** Hard B500B dedication; null = ordinary (unclassified) first-grade bay. */
  expectedClassification: { id: number; code: string; displayName: string } | null;
  isActive: boolean;
  gridRow: number;
  gridCol: number;
  gridSpan: number;
  lines: BalanceLine[];
  /** Total in the PRIMARY unit (bundles for rebar, tons for short-bar). */
  totalQuantity: number;
  /** Parallel tonnage total for dual (rebar) sites; null for short-bar. */
  totalTons: number | null;
}

export interface BalanceFilters {
  yardId?: number;
  segment?: StockLocationSegment;
  sizeId?: number;
  grade?: SalesOrderGrade;
  classificationId?: number;
  includeInactive?: boolean;
}

/**
 * Per-location current balances, derived as SUM(quantity) grouped by
 * (location, size, grade, classification). Locations with no movements come
 * back with an empty `lines` array and a zero total, so the map/report can
 * still show every configured site.
 */
export async function getLocationBalances(
  filters: BalanceFilters = {},
): Promise<LocationBalance[]> {
  // The virtual cross-dock location is a ledger-only pass-through — never a real
  // yard site — so it must not appear on the map or in the scale source picker.
  const locationWhere: Prisma.StockLocationWhereInput = { isVirtual: false };
  if (!filters.includeInactive) locationWhere.isActive = true;
  if (filters.yardId) locationWhere.yardId = filters.yardId;
  if (filters.segment) locationWhere.segment = filters.segment;

  const locations = await prisma.stockLocation.findMany({
    where: locationWhere,
    orderBy: [{ yardId: "asc" }, { sortOrder: "asc" }, { code: "asc" }],
    include: {
      yard: { select: { nameAr: true } },
      expectedSize: { select: { id: true, displayName: true } },
      expectedClassification: { select: { id: true, code: true, displayName: true } },
    },
  });
  if (locations.length === 0) return [];

  const locationIds = locations.map((l) => l.id);

  const movementWhere: Prisma.StockMovementWhereInput = {
    locationId: { in: locationIds },
  };
  if (filters.sizeId) movementWhere.sizeId = filters.sizeId;
  if (filters.grade) movementWhere.grade = filters.grade;
  if (filters.classificationId) movementWhere.classificationId = filters.classificationId;

  // Group by unit as well: a rebar site holds parallel BUNDLE and TON balances
  // (often for the same size), so summing across units would be meaningless.
  const grouped = await prisma.stockMovement.groupBy({
    by: ["locationId", "sizeId", "grade", "classificationId", "unit"],
    where: movementWhere,
    _sum: { quantity: true },
  });

  // Size / classification display names for the grouped lines.
  const sizeIds = [...new Set(grouped.map((g) => g.sizeId).filter((s): s is number => s != null))];
  const sizes = sizeIds.length
    ? await prisma.sizeLookup.findMany({
        where: { id: { in: sizeIds } },
        select: { id: true, displayName: true },
      })
    : [];
  const sizeNameById = new Map(sizes.map((s) => [s.id, s.displayName]));
  const classificationIds = [
    ...new Set(
      grouped
        .map((g) => g.classificationId)
        .filter((c): c is number => c != null),
    ),
  ];
  const classificationsById = classificationIds.length
    ? new Map(
        (
          await prisma.steelClassification.findMany({
            where: { id: { in: classificationIds } },
            select: { id: true, displayName: true },
          })
        ).map((c) => [c.id, c.displayName]),
      )
    : new Map<number, string>();

  const linesByLocation = new Map<number, BalanceLine[]>();
  // Per-location totals split by unit so we can expose the primary total and
  // the parallel tonnage independently.
  const primaryTotalByLocation = new Map<number, Decimal>();
  const tonTotalByLocation = new Map<number, Decimal>();
  const primaryUnitByLocation = new Map(locations.map((l) => [l.id, l.unit]));
  for (const row of grouped) {
    const qty = new Decimal(row._sum.quantity ?? 0);
    if (qty.isZero()) continue;
    const line: BalanceLine = {
      sizeId: row.sizeId,
      sizeName: row.sizeId != null ? sizeNameById.get(row.sizeId) ?? null : null,
      grade: row.grade,
      classificationId: row.classificationId,
      classificationName:
        row.classificationId != null
          ? classificationsById.get(row.classificationId) ?? null
          : null,
      unit: row.unit,
      quantity: qty.toNumber(),
    };
    const arr = linesByLocation.get(row.locationId) ?? [];
    arr.push(line);
    linesByLocation.set(row.locationId, arr);
    if (row.unit === primaryUnitByLocation.get(row.locationId)) {
      primaryTotalByLocation.set(
        row.locationId,
        (primaryTotalByLocation.get(row.locationId) ?? new Decimal(0)).plus(qty),
      );
    }
    if (row.unit === "TON") {
      tonTotalByLocation.set(
        row.locationId,
        (tonTotalByLocation.get(row.locationId) ?? new Decimal(0)).plus(qty),
      );
    }
  }

  return locations.map((l) => {
    const dual = isDualUnit(l.segment);
    return {
      locationId: l.id,
      code: l.code,
      nameAr: l.nameAr,
      yardId: l.yardId,
      yardNameAr: l.yard.nameAr,
      segment: l.segment,
      unit: l.unit,
      isDualUnit: dual,
      allowedGrade: l.allowedGrade,
      expectedSize: l.expectedSize
        ? { id: l.expectedSize.id, displayName: l.expectedSize.displayName }
        : null,
      expectedClassification: l.expectedClassification
        ? {
            id: l.expectedClassification.id,
            code: l.expectedClassification.code,
            displayName: l.expectedClassification.displayName,
          }
        : null,
      isActive: l.isActive,
      gridRow: l.gridRow,
      gridCol: l.gridCol,
      gridSpan: l.gridSpan,
      lines: (linesByLocation.get(l.id) ?? []).sort(
        (a, b) =>
          (a.sizeName ?? "").localeCompare(b.sizeName ?? "") ||
          (a.classificationName ?? "").localeCompare(b.classificationName ?? ""),
      ),
      totalQuantity: (primaryTotalByLocation.get(l.id) ?? new Decimal(0)).toNumber(),
      totalTons: dual ? (tonTotalByLocation.get(l.id) ?? new Decimal(0)).toNumber() : null,
    };
  });
}

// ── Production-in (manual inbound from the line) ────────────────────────────

export interface RecordProductionResult {
  movementId: number;
  warning: string | null;
}

/**
 * Resolve an optional technical classification for a movement. The
 * classification must exist and match the movement's grade — which, like
 * the grade itself, is derived from the location. Retired catalog codes
 * stay valid on existing rows. Movements without a grade (short-bar /
 * ton-only paths) cannot carry one.
 */
async function resolveClassificationForGrade(
  tx: Prisma.TransactionClient,
  classificationId: number | null | undefined,
  grade: SalesOrderGrade | null,
): Promise<number | null> {
  if (classificationId == null) return null;
  const classification = await tx.steelClassification.findUnique({
    where: { id: classificationId },
    select: { id: true, grade: true },
  });
  if (!classification) {
    throw new ServiceError("classificationInvalidOrInactive");
  }
  if (grade == null || classification.grade !== grade) {
    throw new ServiceError("classificationGradeMismatch");
  }
  return classification.id;
}

type LocationClassDedication = {
  nameAr: string;
  allowedGrade: SalesOrderGrade | null;
  expectedClassificationId: number | null;
  expectedClassification?: { code: string; displayName: string } | null;
};

const LOCATION_CLASS_INCLUDE = {
  expectedSize: { select: { id: true, displayName: true } },
  expectedClassification: { select: { id: true, code: true, displayName: true } },
} as const;

/** Omit/null on a dedicated B500B bay inherits the bay's class. */
function inheritClassificationFromLocation(
  requested: number | null | undefined,
  location: {
    expectedClassificationId: number | null;
    allowedGrade: SalesOrderGrade | null;
  },
): number | null {
  if (location.allowedGrade !== "FIRST") return requested ?? null;
  return requested ?? location.expectedClassificationId ?? null;
}

/**
 * First-grade bays are physically split: ordinary vs B500B. The movement
 * class must equal the bay dedication (both null, or both B500B).
 */
function assertMovementMatchesLocationClassification(
  location: LocationClassDedication,
  classificationId: number | null,
): void {
  if (location.allowedGrade !== "FIRST") return;
  const expected = location.expectedClassificationId ?? null;
  const actual = classificationId ?? null;
  if (expected === actual) return;
  if (expected != null) {
    throw new ServiceError("locationMustMatchExpectedClassification", "BAD_REQUEST", {
      locationName: location.nameAr,
      classification:
        location.expectedClassification?.displayName ??
        location.expectedClassification?.code ??
        "B500B",
    });
  }
  throw new ServiceError("locationMustStayUnclassified", "BAD_REQUEST", {
    locationName: location.nameAr,
  });
}

/**
 * Shared logic for a positive inbound movement (PRODUCTION_IN or
 * OPENING_BALANCE). Both validate the same way and differ only in the
 * movement type and audit event label. Kept private so the two public
 * entry points stay thin and permission-gated at the API layer.
 */
async function recordInbound(
  type: Extract<StockMovementType, "PRODUCTION_IN" | "OPENING_BALANCE">,
  data: ProductionInInput,
  userId: number,
): Promise<RecordProductionResult> {
  const quantity = new Decimal(data.quantity);
  const unit: StockUnit = data.unit;
  const auditEvent = type === "OPENING_BALANCE" ? "opening_balance" : "production_in";

  // Resolve the work shift for production entries. Defaults to the natural
  // shift of the server clock; the clerk may assign the PREVIOUS shift, but
  // only within the grace window right after a boundary. An 08:0x entry
  // assigned EVENING lands on the previous operational day by definition
  // (see belongsToPreviousOperationalDay).
  let shift: ShiftValue | null = null;
  if (type === "PRODUCTION_IN") {
    const now = new Date();
    const natural = naturalShift(now);
    if (data.shift != null && data.shift !== natural) {
      if (!inShiftGraceWindow(now)) {
        throw new ServiceError("previousShiftAttributionWindowExpired", "BAD_REQUEST", {
          graceMinutes: SHIFT_GRACE_MINUTES,
        });
      }
    }
    shift = data.shift ?? natural;
  }

  const result = await withRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const location = await tx.stockLocation.findUnique({
          where: { id: data.locationId },
          include: LOCATION_CLASS_INCLUDE,
        });
        if (!location) throw new ServiceError("locationNotFound", "NOT_FOUND");
        if (!location.isActive) throw new ServiceError("locationDisabled");
        if (!trackedUnits(location.segment).includes(unit)) {
          throw new ServiceError("inputUnitNotAllowedForLocation");
        }

        // A size is needed for bundle movements, and for tonnage on rebar sites
        // (where the ton balance mirrors the same size as the bundles).
        const needsSize = unit === "BUNDLE" || tonNeedsSize(location.segment);

        let sizeId: number | null = null;
        let grade: SalesOrderGrade | null = null;

        if (unit === "BUNDLE" && !quantity.isInteger()) {
          throw new ServiceError("bundleCountMustBeInteger");
        }

        let bundleCount: number | null = null;
        if (unit === "TON") {
          const requiresBundleCount = isDualUnit(location.segment);
          const tonIssue = validateTonEntry({
            tons: quantity.toNumber(),
            bundleCount: data.bundleCount,
            requiresBundleCount,
            enforceEntryMax: type === "PRODUCTION_IN",
          });
          if (tonIssue) throw toServiceError(tonIssue);
          if (requiresBundleCount) bundleCount = data.bundleCount ?? null;
        }

        if (needsSize) {
          if (data.sizeId == null) {
            throw new ServiceError("sizeRequiredForLocation");
          }
          const size = await tx.sizeLookup.findUnique({
            where: { id: data.sizeId },
            select: { id: true, displayName: true },
          });
          if (!size) throw new ServiceError("sizeNotFound", "BAD_REQUEST");
          sizeId = size.id;
          grade = location.allowedGrade;
          if (!grade) {
            throw new ServiceError("locationGradeUnset");
          }

          // Single-size zones (GENERAL / GOVERNORATES):
          //  1) If the bay already holds a positive BUNDLE balance, that size
          //     wins (physical stock on the ground) — expectedSize is only a
          //     hint for empty bays and can lag behind reassignments.
          //  2) If the bay is empty and expectedSize is configured, inbound
          //     must match it so the clerk cannot park the wrong diameter.
          if (enforcesOneSize(location.segment)) {
            const bundleBalances = await tx.stockMovement.groupBy({
              by: ["sizeId"],
              where: {
                locationId: location.id,
                unit: "BUNDLE",
                sizeId: { not: null },
              },
              _sum: { quantity: true },
            });
            const positive = bundleBalances.filter((row) =>
              new Decimal(row._sum.quantity ?? 0).greaterThan(0),
            );
            const occupyingSizeId = positive.find((row) => row.sizeId === sizeId)
              ? sizeId
              : positive[0]?.sizeId ?? null;

            if (occupyingSizeId != null && sizeId !== occupyingSizeId) {
              const existing = await tx.sizeLookup.findUnique({
                where: { id: occupyingSizeId },
                select: { displayName: true },
              });
              throw new ServiceError("locationHasOtherSizeEmptyFirst", "BAD_REQUEST", {
                locationName: location.nameAr,
                sizeName: existing?.displayName ?? "آخر",
              });
            }

            if (
              occupyingSizeId == null &&
              location.expectedSizeId != null &&
              sizeId !== location.expectedSizeId
            ) {
              throw new ServiceError("locationSizeMustMatchExpected", "BAD_REQUEST", {
                locationName: location.nameAr,
                sizeName: location.expectedSize?.displayName ?? "—",
              });
            }
          }
        }
        // For short-bar TON sites the location itself identifies the material;
        // movements carry no size or grade.

        // Classification refines the graded (rebar) path only; it can never be
        // attached to grade-less short-bar stock. A dedicated B500B bay
        // inherits its class when the clerk omits one. Picking B500B on an
        // ordinary occupied bay marks that pile — dedicate + retag first.
        const classificationId = await resolveClassificationForGrade(
          tx,
          inheritClassificationFromLocation(data.classificationId, location),
          grade,
        );
        let dedicatedLocation = location;
        if (
          classificationId != null &&
          (location.expectedClassificationId ?? null) !== classificationId
        ) {
          const marked = await dedicateLocationToClassificationInTx(
            tx,
            location.id,
            classificationId,
            userId,
          );
          dedicatedLocation = marked.location;
        }
        assertMovementMatchesLocationClassification(dedicatedLocation, classificationId);

        const movement = await tx.stockMovement.create({
          data: {
            locationId: location.id,
            type,
            sizeId,
            grade,
            classificationId,
            quantity: quantity.toFixed(3),
            unit,
            bundleCount,
            shift,
            reason: data.reason?.trim() || null,
            createdById: userId,
          },
        });

        await logAudit(tx, {
          userId,
          action: "create",
          entityType: "StockMovement",
          entityId: String(movement.id),
          details: {
            event: auditEvent,
            locationId: location.id,
            locationCode: location.code,
            sizeId,
            grade,
            classificationId,
            quantity: quantity.toNumber(),
            unit,
            bundleCount,
            shift,
          },
        });

        // Imbalance guard: on a rebar site the two parallel balances (bundles
        // and tons) should both be present. If one is positive while the other
        // is still zero, the paired role likely forgot to record their unit or
        // used the wrong location — warn (do NOT block).
        let warning: string | null = null;
        if (isDualUnit(location.segment) && sizeId != null) {
          const byUnit = await tx.stockMovement.groupBy({
            by: ["unit"],
            where: { locationId: location.id, sizeId },
            _sum: { quantity: true },
          });
          const bundleSum = new Decimal(
            byUnit.find((u) => u.unit === "BUNDLE")?._sum.quantity ?? 0,
          );
          const tonSum = new Decimal(byUnit.find((u) => u.unit === "TON")?._sum.quantity ?? 0);
          if (bundleSum.greaterThan(0) && tonSum.lessThanOrEqualTo(0)) {
            warning =
              "تنبيه: هذا الموقع فيه ربطات بدون طن مسجّل — تأكد أن مسؤول الطن سجّل الوزن.";
          } else if (tonSum.greaterThan(0) && bundleSum.lessThanOrEqualTo(0)) {
            warning =
              "تنبيه: هذا الموقع فيه طن بدون ربطات مسجّلة — تأكد أن مسؤول الربطات سجّل العدد.";
          }
        }

        return { movementId: movement.id, warning };
      },
      { isolationLevel: "Serializable" },
    ),
  );

  logger.info(
    { locationId: data.locationId, movementId: result.movementId, type, unit },
    "stock inbound movement recorded",
  );
  return result;
}

export function recordProductionIn(
  data: ProductionInInput,
  userId: number,
): Promise<RecordProductionResult> {
  return recordInbound("PRODUCTION_IN", data, userId);
}

export function recordOpeningBalance(
  data: ProductionInInput,
  userId: number,
): Promise<RecordProductionResult> {
  return recordInbound("OPENING_BALANCE", data, userId);
}

// ── Correct production-in (qty and/or bay) ───────────────────────────────────

export interface CorrectProductionResult {
  originalMovementId: number;
  reverseMovementId: number;
  newMovementId: number;
  /** Always the full original quantity. */
  reversedQuantity: number;
  /** Old bay's ledger line (size × class × unit) after the correction. */
  sourceBalance: number;
  /** i18n key under `errors` when that line ends below zero; null otherwise. */
  warningKey: "productionCorrectSourceNegative" | null;
  warningParams: {
    locationName: string;
    balance: string;
  } | null;
}

/**
 * Ledger line holding a production entry's stock today. Dedicating or
 * un-dedicating a first-grade bay retags every line on it, so the row's own
 * classification can be stale.
 */
function classificationHoldingEntry(
  entry: { grade: SalesOrderGrade | null; classificationId: number | null },
  location: { allowedGrade: SalesOrderGrade | null; expectedClassificationId: number | null },
): number | null {
  if (entry.grade !== "FIRST" || location.allowedGrade !== "FIRST") {
    return entry.classificationId;
  }
  return location.expectedClassificationId ?? null;
}

/**
 * Correct a PRODUCTION_IN without rewriting history:
 *  1) ADJUSTMENT (−original) on the old bay
 *  2) new PRODUCTION_IN with the corrected qty/location
 *  3) mark the original as superseded (excluded from today's feed)
 *
 * The full original is reversed even when part of it already left the bay:
 * clamping to the remaining balance would keep the shipped quantity on the
 * books twice. The old bay may go negative — same signal as a load-out past
 * zero — and the caller gets a warning.
 * Destination one-size rules match production-in / transfer.
 */
export async function correctProductionIn(
  data: CorrectProductionInInput,
  userId: number,
): Promise<CorrectProductionResult> {
  const newQuantity = new Decimal(data.quantity);
  const reason = data.reason.trim();

  const result = await withRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const original = await tx.stockMovement.findUnique({
          where: { id: data.movementId },
          include: {
            location: {
              select: {
                id: true,
                code: true,
                nameAr: true,
                isVirtual: true,
                allowedGrade: true,
                expectedClassificationId: true,
              },
            },
          },
        });
        if (!original || original.location.isVirtual) {
          throw new ServiceError("productionEntryNotFound", "NOT_FOUND");
        }
        if (original.type !== "PRODUCTION_IN") {
          throw new ServiceError("productionEntryNotCorrectable", "BAD_REQUEST");
        }
        if (original.supersededById != null) {
          throw new ServiceError("productionEntryAlreadyCorrected", "BAD_REQUEST");
        }

        const unit = original.unit as StockUnit;
        const sizeId = original.sizeId;
        const grade = original.grade;
        const shift = original.shift;
        const oldQty = new Decimal(original.quantity);
        if (oldQty.lessThanOrEqualTo(0)) {
          throw new ServiceError("productionEntryNotCorrectable", "BAD_REQUEST");
        }

        if (unit === "BUNDLE" && !newQuantity.isInteger()) {
          throw new ServiceError("bundleCountMustBeInteger");
        }

        const sameLocation = data.locationId === original.locationId;
        const sameQuantity = newQuantity.equals(oldQty);
        if (sameLocation && sameQuantity) {
          throw new ServiceError("productionCorrectNoChange", "BAD_REQUEST");
        }

        const sourceClassificationId = classificationHoldingEntry(original, original.location);
        const sourceAgg = await tx.stockMovement.aggregate({
          where: {
            locationId: original.locationId,
            sizeId,
            classificationId: sourceClassificationId,
            unit,
          },
          _sum: { quantity: true },
        });
        const sourceBefore = new Decimal(sourceAgg._sum.quantity ?? 0);

        const dest = await tx.stockLocation.findUnique({
          where: { id: data.locationId },
          include: LOCATION_CLASS_INCLUDE,
        });
        if (!dest || dest.isVirtual) {
          throw new ServiceError("locationNotFound", "NOT_FOUND");
        }
        if (!dest.isActive) throw new ServiceError("locationDisabled");
        if (!trackedUnits(dest.segment).includes(unit)) {
          throw new ServiceError("inputUnitNotAllowedForLocation");
        }

        const needsSize = unit === "BUNDLE" || tonNeedsSize(dest.segment);
        if (needsSize) {
          if (sizeId == null) throw new ServiceError("sizeRequiredForLocation");
          if (!dest.allowedGrade) throw new ServiceError("locationGradeUnset");

          // One-size zones: destination must already hold this size, or be
          // empty (and match expectedSize when configured). Same-bay qty-only
          // corrections simulate the reverse before checking occupancy.
          if (enforcesOneSize(dest.segment)) {
            const bundleBalances = await tx.stockMovement.groupBy({
              by: ["sizeId"],
              where: {
                locationId: dest.id,
                unit: "BUNDLE",
                sizeId: { not: null },
              },
              _sum: { quantity: true },
            });

            let positive = bundleBalances.filter((row) =>
              new Decimal(row._sum.quantity ?? 0).greaterThan(0),
            );

            if (sameLocation && unit === "BUNDLE") {
              positive = positive
                .map((row) => {
                  if (row.sizeId !== sizeId) return row;
                  const remaining = new Decimal(row._sum.quantity ?? 0).minus(oldQty);
                  return { ...row, _sum: { quantity: remaining } };
                })
                .filter((row) => new Decimal(row._sum.quantity ?? 0).greaterThan(0));
            }

            const occupyingSizeId = positive.find((row) => row.sizeId === sizeId)
              ? sizeId
              : positive[0]?.sizeId ?? null;

            if (occupyingSizeId != null && sizeId !== occupyingSizeId) {
              const existing = await tx.sizeLookup.findUnique({
                where: { id: occupyingSizeId },
                select: { displayName: true },
              });
              throw new ServiceError("locationHasOtherSizeEmptyFirst", "BAD_REQUEST", {
                locationName: dest.nameAr,
                sizeName: existing?.displayName ?? "آخر",
              });
            }

            if (
              occupyingSizeId == null &&
              dest.expectedSizeId != null &&
              sizeId !== dest.expectedSizeId
            ) {
              throw new ServiceError("locationSizeMustMatchExpected", "BAD_REQUEST", {
                locationName: dest.nameAr,
                sizeName: dest.expectedSize?.displayName ?? "—",
              });
            }
          }
        }

        let bundleCount: number | null = null;
        if (unit === "TON") {
          const requiresBundleCount = isDualUnit(dest.segment);
          const candidate = data.bundleCount ?? original.bundleCount;
          const tonIssue = validateTonEntry({
            tons: newQuantity.toNumber(),
            bundleCount: candidate,
            requiresBundleCount,
            enforceEntryMax: true,
          });
          if (tonIssue) throw toServiceError(tonIssue);
          if (requiresBundleCount) bundleCount = candidate ?? null;
        }

        const reverse = await tx.stockMovement.create({
          data: {
            locationId: original.locationId,
            type: "ADJUSTMENT" satisfies StockMovementType,
            sizeId,
            grade,
            classificationId: sourceClassificationId,
            quantity: oldQty.negated().toFixed(3),
            unit,
            reason,
            createdById: userId,
          },
        });

        // Destination dedication wins: a B500B bay tags the replacement as
        // B500B; an ordinary first-grade bay rejects leftover B500B. A
        // classification never crosses grades. A same-bay fix stays on the
        // line it was reversed from.
        const replacementClassificationId = inheritClassificationFromLocation(
          sameLocation
            ? sourceClassificationId
            : needsSize && original.classificationId != null && dest.allowedGrade === grade
              ? original.classificationId
              : null,
          dest,
        );
        assertMovementMatchesLocationClassification(dest, replacementClassificationId);

        let sourceAfter = sourceBefore.minus(oldQty);
        if (sameLocation && replacementClassificationId === sourceClassificationId) {
          sourceAfter = sourceAfter.plus(newQuantity);
        }
        const sourceNegative = sourceAfter.isNegative();

        const replacement = await tx.stockMovement.create({
          data: {
            locationId: dest.id,
            type: "PRODUCTION_IN" satisfies StockMovementType,
            sizeId: needsSize ? sizeId : null,
            grade: needsSize ? dest.allowedGrade : null,
            classificationId: replacementClassificationId,
            quantity: newQuantity.toFixed(3),
            unit,
            bundleCount,
            shift,
            reason,
            createdById: userId,
          },
        });

        await tx.stockMovement.update({
          where: { id: original.id },
          data: { supersededById: replacement.id },
        });

        await logAudit(tx, {
          userId,
          action: "create",
          entityType: "StockMovement",
          entityId: String(replacement.id),
          details: {
            event: "production_in_correct",
            originalMovementId: original.id,
            reverseMovementId: reverse.id,
            newMovementId: replacement.id,
            fromLocationId: original.locationId,
            toLocationId: dest.id,
            fromLocationCode: original.location.code,
            toLocationCode: dest.code,
            sizeId,
            fromClassificationId: sourceClassificationId,
            toClassificationId: replacementClassificationId,
            previousQuantity: oldQty.toNumber(),
            sourceBalanceAfter: sourceAfter.toNumber(),
            newQuantity: newQuantity.toNumber(),
            unit,
            bundleCount,
            shift,
            reason,
          },
        });

        return {
          originalMovementId: original.id,
          reverseMovementId: reverse.id,
          newMovementId: replacement.id,
          reversedQuantity: oldQty.toNumber(),
          sourceBalance: sourceAfter.toNumber(),
          warningKey: sourceNegative ? ("productionCorrectSourceNegative" as const) : null,
          warningParams: sourceNegative
            ? {
                locationName: original.location.nameAr,
                balance: sourceAfter.toFixed(unit === "BUNDLE" ? 0 : 3),
              }
            : null,
        };
      },
      { isolationLevel: "Serializable" },
    ),
  );

  logger.info(
    {
      originalMovementId: result.originalMovementId,
      newMovementId: result.newMovementId,
      locationId: data.locationId,
      reversedQuantity: result.reversedQuantity,
      sourceBalance: result.sourceBalance,
    },
    "stock production-in corrected",
  );
  return result;
}

// ── Transfer between locations ──────────────────────────────────────────────

export interface RecordTransferResult {
  outMovementId: number;
  inMovementId: number;
}

/**
 * Move stock from one location to another. Writes a paired TRANSFER_OUT
 * (negative on source) and TRANSFER_IN (positive on destination) atomically.
 * Enforces: same counting unit, sufficient source balance, and the
 * one-size-per-location rule on the destination. Grade is taken from each
 * location (a governorates ↔ general move is a legitimate reclassification).
 */
export async function recordTransfer(
  data: TransferInput,
  userId: number,
): Promise<RecordTransferResult> {
  const quantity = new Decimal(data.quantity);

  const result = await withRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const [from, to] = await Promise.all([
          tx.stockLocation.findUnique({ where: { id: data.fromLocationId } }),
          tx.stockLocation.findUnique({
            where: { id: data.toLocationId },
            include: LOCATION_CLASS_INCLUDE,
          }),
        ]);
        if (!from) throw new ServiceError("sourceLocationNotFound", "NOT_FOUND");
        if (!to) throw new ServiceError("destLocationNotFound", "NOT_FOUND");
        if (!from.isActive) throw new ServiceError("sourceLocationDisabled");
        if (!to.isActive) throw new ServiceError("destLocationDisabled");
        if (from.id === to.id) throw new ServiceError("cannotTransferToSameLocation");
        if (from.unit !== to.unit) {
          throw new ServiceError("cannotTransferBetweenBundleAndTon");
        }

        const primaryUnit: StockUnit = from.unit;
        // For rebar (dual) sites the primary unit is BUNDLE and tonnage moves
        // proportionally alongside it. For short-bar the primary unit is TON.
        const dual = isDualUnit(from.segment);

        let sizeId: number | null = null;
        if (primaryUnit === "BUNDLE") {
          if (data.sizeId == null) throw new ServiceError("sizeRequiredForBundleLocations");
          if (!quantity.isInteger()) {
            throw new ServiceError("bundleCountMustBeInteger");
          }
          const size = await tx.sizeLookup.findUnique({
            where: { id: data.sizeId },
            select: { id: true },
          });
          if (!size) throw new ServiceError("sizeNotFound", "BAD_REQUEST");
          sizeId = size.id;

          // Destination single-size rule (same as production-in / adjust):
          //  1) Positive BUNDLE balance of another size blocks the transfer.
          //  2) Empty bay with expectedSize configured must match that size.
          // Lifted for the multi-size ISOLATION zone.
          if (enforcesOneSize(to.segment)) {
            const destBundles = await tx.stockMovement.groupBy({
              by: ["sizeId"],
              where: {
                locationId: to.id,
                unit: "BUNDLE",
                sizeId: { not: null },
              },
              _sum: { quantity: true },
            });
            const positive = destBundles.filter((row) =>
              new Decimal(row._sum.quantity ?? 0).greaterThan(0),
            );
            const occupyingSizeId = positive.find((row) => row.sizeId === sizeId)
              ? sizeId
              : positive[0]?.sizeId ?? null;

            if (occupyingSizeId != null && sizeId !== occupyingSizeId) {
              const existing = await tx.sizeLookup.findUnique({
                where: { id: occupyingSizeId },
                select: { displayName: true },
              });
              throw new ServiceError("destLocationHasOtherSizeEmptyFirst", "BAD_REQUEST", {
                locationName: to.nameAr,
                sizeName: existing?.displayName ?? "آخر",
              });
            }

            if (
              occupyingSizeId == null &&
              to.expectedSizeId != null &&
              sizeId !== to.expectedSizeId
            ) {
              throw new ServiceError("locationSizeMustMatchExpected", "BAD_REQUEST", {
                locationName: to.nameAr,
                sizeName: to.expectedSize?.displayName ?? "—",
              });
            }
          }
        }

        // Which classified line is being moved. Validated against the SOURCE
        // grade; only meaningful on the graded bundle (rebar) path.
        const classificationId = await resolveClassificationForGrade(
          tx,
          data.classificationId ?? null,
          primaryUnit === "BUNDLE" ? from.allowedGrade : null,
        );
        // A classification never crosses grades: a general→isolation move
        // reclassifies the commercial grade, so the technical label is dropped
        // on the destination row.
        const destClassificationId =
          classificationId != null && to.allowedGrade === from.allowedGrade
            ? classificationId
            : null;
        assertMovementMatchesLocationClassification(to, destClassificationId);

        // Available balance at source in the PRIMARY unit for the size and
        // classification line being moved.
        const sourceAgg = await tx.stockMovement.aggregate({
          where: { locationId: from.id, sizeId, classificationId, unit: primaryUnit },
          _sum: { quantity: true },
        });
        const available = new Decimal(sourceAgg._sum.quantity ?? 0);
        if (available.lessThan(quantity)) {
          throw new ServiceError("insufficientBundleBalance", "BAD_REQUEST", {
            locationName: from.nameAr,
            available: available.toString(),
          });
        }

        // For rebar, the actual weight moved is known at transfer time and is
        // sent explicitly — move exactly that (no estimation). It must not
        // exceed the tonnage currently at the source for this size.
        let tonsToMove = new Decimal(0);
        if (dual) {
          if (data.quantityTons == null || data.quantityTons <= 0) {
            throw new ServiceError("transferTonsRequiredForShortbar");
          }
          tonsToMove = new Decimal(data.quantityTons);
          const tonAgg = await tx.stockMovement.aggregate({
            where: { locationId: from.id, sizeId, classificationId, unit: "TON" },
            _sum: { quantity: true },
          });
          const availableTons = new Decimal(tonAgg._sum.quantity ?? 0);
          if (tonsToMove.greaterThan(availableTons)) {
            throw new ServiceError("insufficientTonBalance", "BAD_REQUEST", {
              locationName: from.nameAr,
              availableTons: availableTons.toString(),
            });
          }
        }

        const transferGroupId = randomUUID();
        const reason = data.reason?.trim() || null;

        const makePair = async (
          unit: StockUnit,
          amount: Decimal,
        ): Promise<{ outId: number; inId: number } | null> => {
          if (amount.lessThanOrEqualTo(0)) return null;
          const [out, inn] = await Promise.all([
            tx.stockMovement.create({
              data: {
                locationId: from.id,
                type: "TRANSFER_OUT" satisfies StockMovementType,
                sizeId,
                grade: from.allowedGrade,
                classificationId,
                quantity: amount.negated().toFixed(3),
                unit,
                transferGroupId,
                reason,
                createdById: userId,
              },
            }),
            tx.stockMovement.create({
              data: {
                locationId: to.id,
                type: "TRANSFER_IN" satisfies StockMovementType,
                sizeId,
                grade: to.allowedGrade,
                classificationId: destClassificationId,
                quantity: amount.toFixed(3),
                unit,
                transferGroupId,
                reason,
                createdById: userId,
              },
            }),
          ]);
          return { outId: out.id, inId: inn.id };
        };

        const primaryPair = await makePair(primaryUnit, quantity);
        if (!primaryPair) throw new ServiceError("quantityMustBePositive");
        const tonPair = dual ? await makePair("TON", tonsToMove) : null;

        await logAudit(tx, {
          userId,
          action: "create",
          entityType: "StockMovement",
          entityId: String(primaryPair.outId),
          details: {
            event: "transfer",
            fromLocationId: from.id,
            fromLocationCode: from.code,
            toLocationId: to.id,
            toLocationCode: to.code,
            sizeId,
            classificationId,
            quantity: quantity.toNumber(),
            unit: primaryUnit,
            tonsMoved: dual ? tonsToMove.toNumber() : null,
            outMovementId: primaryPair.outId,
            inMovementId: primaryPair.inId,
            tonOutMovementId: tonPair?.outId ?? null,
            tonInMovementId: tonPair?.inId ?? null,
          },
        });

        return { outMovementId: primaryPair.outId, inMovementId: primaryPair.inId };
      },
      { isolationLevel: "Serializable" },
    ),
  );

  logger.info(
    {
      fromLocationId: data.fromLocationId,
      toLocationId: data.toLocationId,
      ...result,
    },
    "stock transfer recorded",
  );
  return result;
}

// ── Physical-count adjustment ───────────────────────────────────────────────

export interface RecordAdjustmentResult {
  movementId: number;
  previousQuantity: number;
  actualQuantity: number;
  delta: number;
}

/**
 * Reconcile the system balance with a physical count. The caller sends the
 * ACTUAL counted quantity; we compute the signed delta against the current
 * balance for (location, size) and record it as an ADJUSTMENT movement.
 * History is never rewritten — the correction is itself a movement.
 *
 * One-size rule interplay: introducing a NEW size (balance goes from ≤0 to >0)
 * is blocked while another size still holds a positive balance. Corrections
 * to a size that is already positive are allowed in both directions so legacy
 * mixed-size locations can be counted and drained size by size.
 */
export async function recordAdjustment(
  data: AdjustmentInput,
  userId: number,
): Promise<RecordAdjustmentResult> {
  const actual = new Decimal(data.actualQuantity);

  const result = await withRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const location = await tx.stockLocation.findUnique({
          where: { id: data.locationId },
          include: LOCATION_CLASS_INCLUDE,
        });
        if (!location) throw new ServiceError("locationNotFound", "NOT_FOUND");
        if (!location.isActive) throw new ServiceError("locationDisabled");

        const unit: StockUnit = data.unit;
        if (!trackedUnits(location.segment).includes(unit)) {
          throw new ServiceError("correctionUnitNotAllowedForLocation");
        }
        const needsSize = unit === "BUNDLE" || tonNeedsSize(location.segment);

        let sizeId: number | null = null;
        let grade: SalesOrderGrade | null = null;

        if (unit === "BUNDLE" && !actual.isInteger()) {
          throw new ServiceError("bundleCountMustBeInteger");
        }

        if (needsSize) {
          if (data.sizeId == null) throw new ServiceError("sizeRequiredForLocation");
          const size = await tx.sizeLookup.findUnique({
            where: { id: data.sizeId },
            select: { id: true },
          });
          if (!size) throw new ServiceError("sizeNotFound", "BAD_REQUEST");
          sizeId = size.id;
          grade = location.allowedGrade;
        }

        // The physical count targets the bay's dedicated line (ordinary vs
        // B500B). A dedicated bay inherits its class when the clerk omits one.
        const classificationId = await resolveClassificationForGrade(
          tx,
          inheritClassificationFromLocation(data.classificationId, location),
          grade,
        );
        assertMovementMatchesLocationClassification(location, classificationId);

        const agg = await tx.stockMovement.aggregate({
          where: { locationId: location.id, sizeId, classificationId, unit },
          _sum: { quantity: true },
        });
        const current = new Decimal(agg._sum.quantity ?? 0);
        const delta = actual.minus(current);
        if (delta.isZero()) {
          throw new ServiceError("noStockDifference");
        }

        // Single-size zones: if the bay already holds a positive BUNDLE
        // balance of size X, BUNDLE and TON corrections for a different size
        // are blocked when they would create a new line (current ≤ 0). Legacy
        // wrong-size lines that are already positive may still be counted
        // down to zero. A count of exactly zero is always allowed: it clears a
        // leftover line (e.g. negative tons) and can never park a foreign size.
        // ISOLATION is multi-size and skips this rule.
        if (
          enforcesOneSize(location.segment) &&
          sizeId != null &&
          current.lessThanOrEqualTo(0) &&
          !actual.isZero()
        ) {
          const bundleBalances = await tx.stockMovement.groupBy({
            by: ["sizeId"],
            where: {
              locationId: location.id,
              unit: "BUNDLE",
              sizeId: { not: null },
            },
            _sum: { quantity: true },
          });
          const occupyingSizeId = bundleBalances.find((row) =>
            new Decimal(row._sum.quantity ?? 0).greaterThan(0),
          )?.sizeId;
          if (occupyingSizeId != null && sizeId !== occupyingSizeId) {
            const existing = await tx.sizeLookup.findUnique({
              where: { id: occupyingSizeId },
              select: { displayName: true },
            });
            throw new ServiceError("locationHasOtherSizeCorrectFirst", "BAD_REQUEST", {
              locationName: location.nameAr,
              sizeName: existing?.displayName ?? "آخر",
            });
          }
          // Empty bay: if expected size is configured, new lines must match it.
          if (
            occupyingSizeId == null &&
            location.expectedSizeId != null &&
            sizeId !== location.expectedSizeId &&
            delta.greaterThan(0)
          ) {
            const expected = await tx.sizeLookup.findUnique({
              where: { id: location.expectedSizeId },
              select: { displayName: true },
            });
            throw new ServiceError("locationSizeMustMatchExpected", "BAD_REQUEST", {
              locationName: location.nameAr,
              sizeName: expected?.displayName ?? "—",
            });
          }
        }

        const movement = await tx.stockMovement.create({
          data: {
            locationId: location.id,
            type: "ADJUSTMENT" satisfies StockMovementType,
            sizeId,
            grade,
            classificationId,
            quantity: delta.toFixed(3),
            unit,
            reason: data.reason.trim(),
            createdById: userId,
          },
        });

        await logAudit(tx, {
          userId,
          action: "create",
          entityType: "StockMovement",
          entityId: String(movement.id),
          details: {
            event: "adjustment",
            locationId: location.id,
            locationCode: location.code,
            sizeId,
            classificationId,
            previousQuantity: current.toNumber(),
            actualQuantity: actual.toNumber(),
            delta: delta.toNumber(),
            unit,
            reason: data.reason.trim(),
          },
        });

        return {
          movementId: movement.id,
          previousQuantity: current.toNumber(),
          actualQuantity: actual.toNumber(),
          delta: delta.toNumber(),
        };
      },
      { isolationLevel: "Serializable" },
    ),
  );

  logger.info(
    { locationId: data.locationId, movementId: result.movementId, delta: result.delta },
    "stock adjustment recorded",
  );
  return result;
}

// ── Load-out on truck close ─────────────────────────────────────────────────

export interface LoadOutResult {
  deducted: number;
  skipped: number;
}

/**
 * Deduct stock for every internal weigh session of a truck that was loaded
 * from a stock location. Called from `closeOperation` INSIDE its transaction
 * so the deduction commits atomically with the close (a rollback undoes both).
 *
 * Rules:
 * - Only sessions with a `sourceLocationId` are deducted; exempt-truck mirror
 *   sessions and pre-stock-module rows (no source) are ignored.
 * - BUNDLE sites deduct `bundleCount` (skipped with a warning if it is missing).
 * - TON (short-bar) sites deduct `weightTons`.
 * - We do NOT block on insufficient stock: the truck physically left the yard,
 *   so the movement must be recorded even if it drives the balance negative —
 *   a negative balance is the signal that an opening balance was never entered.
 */
export async function applyLoadOutForClose(
  tx: Prisma.TransactionClient,
  truckId: number,
  userId: number,
): Promise<LoadOutResult> {
  // Dark-launch: while the stock module is disabled, stock deductions are inert
  // even if a weigh session somehow carries a source/production flag. This keeps
  // truck close working on production before the module is released (no yards,
  // no virtual location) and matches pre-stock behaviour exactly.
  if (!isStockModuleEnabled()) return { deducted: 0, skipped: 0 };

  const sessions = await tx.weighSession.findMany({
    // Two kinds of sessions produce ledger movements: those loaded from a real
    // yard location (deduction), and direct-from-production cross-docks (a
    // paired receipt + load-out on the virtual location).
    where: {
      truckOperationId: truckId,
      OR: [{ sourceLocationId: { not: null } }, { fromProduction: true }],
    },
    include: { sourceLocation: true },
  });
  if (sessions.length === 0) return { deducted: 0, skipped: 0 };

  // Fetch the virtual cross-dock location once, only if needed.
  let virtualLocation: Awaited<ReturnType<typeof tx.stockLocation.findFirst>> | null = null;
  if (sessions.some((s) => s.fromProduction && s.sourceLocationId == null)) {
    virtualLocation = await tx.stockLocation.findFirst({ where: { isVirtual: true } });
    if (!virtualLocation) {
      // Should never happen — the location is seeded by migration. Fail loudly
      // rather than silently dropping the cross-dock ledger trail.
      throw new ServiceError("defaultDirectDeliveryLocationNotFound", "NOT_FOUND");
    }
  }

  let deducted = 0;
  let skipped = 0;
  const movements: Array<{
    weighSessionId: number;
    locationId: number;
    locationCode: string;
    sizeId: number | null;
    quantity: number;
    unit: "BUNDLE" | "TON";
  }> = [];

  for (const s of sessions) {
    // Direct-from-production cross-dock: no yard stock to deduct. Record a
    // receipt (+) into the virtual location and an immediate load-out (−) from
    // it, so the material still has a complete in→out ledger trail (net zero).
    if (s.fromProduction && s.sourceLocationId == null) {
      const vloc = virtualLocation!;
      // Mirror whatever units the session carries: bundles (needs count+size)
      // and always tons. Size is preserved for reporting; may be null.
      const passes: Array<{ unit: StockUnit; quantity: Decimal; sizeId: number | null }> = [];
      if (s.bundleCount != null && s.bundleCount > 0 && s.sizeId != null) {
        passes.push({ unit: "BUNDLE", quantity: new Decimal(s.bundleCount), sizeId: s.sizeId });
      }
      const tons = new Decimal(s.weightTons);
      if (tons.greaterThan(0)) {
        passes.push({ unit: "TON", quantity: tons, sizeId: s.sizeId ?? null });
      }
      if (passes.length === 0) {
        skipped++;
        continue;
      }
      for (const p of passes) {
        // Receipt from the production line. Classification comes from the
        // weigh session — production knows what it just rolled.
        await tx.stockMovement.create({
          data: {
            locationId: vloc.id,
            type: "PRODUCTION_IN" satisfies StockMovementType,
            sizeId: p.sizeId,
            grade: null,
            classificationId: s.classificationId,
            quantity: p.quantity.toFixed(3),
            unit: p.unit,
            weighSessionId: s.id,
            truckOperationId: truckId,
            reason: "تسليم مباشر من خط الإنتاج",
            createdById: userId,
          },
        });
        // Immediate load-out onto the truck.
        await tx.stockMovement.create({
          data: {
            locationId: vloc.id,
            type: "LOAD_OUT" satisfies StockMovementType,
            sizeId: p.sizeId,
            grade: null,
            classificationId: s.classificationId,
            quantity: p.quantity.negated().toFixed(3),
            unit: p.unit,
            weighSessionId: s.id,
            truckOperationId: truckId,
            reason: "تسليم مباشر من خط الإنتاج",
            createdById: userId,
          },
        });
        deducted++;
        movements.push({
          weighSessionId: s.id,
          locationId: vloc.id,
          locationCode: vloc.code,
          sizeId: p.sizeId,
          quantity: p.quantity.toNumber(),
          unit: p.unit,
        });
      }
      continue;
    }

    const loc = s.sourceLocation;
    if (!loc) continue;

    const units = trackedUnits(loc.segment);
    const dual = isDualUnit(loc.segment);
    // A session yields up to two deductions on a rebar site: bundles + tons.
    const toCreate: Array<{
      unit: StockUnit;
      quantity: Decimal;
      sizeId: number | null;
      classificationId: number | null;
    }> = [];

    if (units.includes("BUNDLE")) {
      // Rebar bundle deduction needs both a count and a size; skip (warn) if
      // either is missing rather than corrupting per-size balances.
      if (s.bundleCount != null && s.bundleCount > 0 && s.sizeId != null) {
        toCreate.push({
          unit: "BUNDLE",
          quantity: new Decimal(s.bundleCount),
          sizeId: s.sizeId,
          classificationId: s.classificationId,
        });
      } else {
        logger.warn(
          { truckId, weighSessionId: s.id, locationId: loc.id },
          "load-out: bundle deduction skipped (missing bundleCount or size)",
        );
      }
    }
    if (units.includes("TON")) {
      const tons = new Decimal(s.weightTons);
      if (tons.greaterThan(0)) {
        // Rebar tonnage mirrors the bundle size (and classification);
        // short-bar carries neither.
        toCreate.push({
          unit: "TON",
          quantity: tons,
          sizeId: dual ? s.sizeId : null,
          classificationId: dual ? s.classificationId : null,
        });
      }
    }

    if (toCreate.length === 0) {
      skipped++;
      continue;
    }

    for (const m of toCreate) {
      await tx.stockMovement.create({
        data: {
          locationId: loc.id,
          type: "LOAD_OUT" satisfies StockMovementType,
          sizeId: m.sizeId,
          grade: loc.allowedGrade,
          classificationId: m.classificationId,
          quantity: m.quantity.negated().toFixed(3),
          unit: m.unit,
          weighSessionId: s.id,
          truckOperationId: truckId,
          createdById: userId,
        },
      });
      deducted++;
      movements.push({
        weighSessionId: s.id,
        locationId: loc.id,
        locationCode: loc.code,
        sizeId: m.sizeId,
        quantity: m.quantity.toNumber(),
        unit: m.unit,
      });
    }
  }

  if (deducted > 0 || skipped > 0) {
    await logAudit(tx, {
      userId,
      action: "create",
      entityType: "TruckOperation",
      entityId: String(truckId),
      details: { event: "stock_load_out", truckId, deducted, skipped, movements },
    });
  }

  logger.info({ truckId, deducted, skipped }, "stock load-out applied on truck close");
  return { deducted, skipped };
}

// ── Movement log ────────────────────────────────────────────────────────────

export interface MovementListItem {
  id: number;
  createdAt: Date;
  type: StockMovementType;
  locationId: number;
  locationCode: string;
  locationNameAr: string;
  sizeName: string | null;
  grade: SalesOrderGrade | null;
  /** Technical classification (B500B / B400DWR); null = unclassified. */
  classificationName: string | null;
  quantity: number;
  unit: "BUNDLE" | "TON";
  /** Work shift (production entries only) — stored, may differ from clock. */
  shift: ShiftValue | null;
  reason: string | null;
  createdBy: string;
}

export interface MovementFilters {
  locationId?: number;
  type?: StockMovementType;
  from?: Date;
  to?: Date;
}

export async function listMovements(
  filters: MovementFilters,
  pagination: PaginationParams,
): Promise<PaginatedResult<MovementListItem>> {
  const where: Prisma.StockMovementWhereInput = {};
  if (filters.locationId) where.locationId = filters.locationId;
  if (filters.type) where.type = filters.type;
  // Analytics-start floor — the ledger UI sends no date filter, so without
  // this the full pre-start history would leak into the list.
  const window = await clampEventWindow(filters.from, filters.to);
  if (window.from || window.to) {
    where.createdAt = {
      ...(window.from ? { gte: window.from } : {}),
      ...(window.to ? { lte: window.to } : {}),
    };
  }

  const [rows, total] = await Promise.all([
    prisma.stockMovement.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (pagination.page - 1) * pagination.pageSize,
      take: pagination.pageSize,
      include: {
        location: { select: { code: true, nameAr: true } },
        size: { select: { displayName: true } },
        classification: { select: { displayName: true } },
        creator: { select: { username: true, fullName: true } },
      },
    }),
    prisma.stockMovement.count({ where }),
  ]);

  const data: MovementListItem[] = rows.map((r) => ({
    id: r.id,
    createdAt: r.createdAt,
    type: r.type,
    locationId: r.locationId,
    locationCode: r.location.code,
    locationNameAr: r.location.nameAr,
    sizeName: r.size?.displayName ?? null,
    grade: r.grade,
    classificationName: r.classification?.displayName ?? null,
    quantity: new Decimal(r.quantity).toNumber(),
    unit: r.unit,
    shift: r.shift,
    reason: r.reason,
    createdBy: r.creator.fullName || r.creator.username,
  }));

  return { data, total, page: pagination.page, pageSize: pagination.pageSize };
}

/**
 * Production-in entries of the CURRENT operational day (08:00 → 08:00), all
 * users, newest first. Used by the production-entry screen so a clerk can see
 * what was already recorded — by themselves and by the paired role — and
 * avoid duplicate/conflicting entries. Accessible to production clerks who
 * lack the full movement-log permission.
 *
 * During the morning grace window the just-ended EVENING shift is included too
 * (tagged `operationalDay: "previous"`), so an entry recorded at 08:0x and
 * attributed to that shift stays visible — and correctable — instead of
 * vanishing the moment it is saved. Outside the grace window the feed is the
 * current operational day only.
 */
/** Today's production feed — includes segment/sizeId so the UI can flag
 *  rebar sites that received only one of the two parallel units. */
export interface TodayProductionItem extends MovementListItem {
  sizeId: number | null;
  segment: StockLocationSegment;
  /** Bundles a rebar TON entry covers; null for bundle rows and legacy entries. */
  bundleCount: number | null;
  /** Which operational day the entry belongs to, relative to right now. */
  operationalDay: "current" | "previous";
}

/** How many entries the feed may carry — a busy day fills several hundred. */
const TODAY_PRODUCTION_FEED_LIMIT = 500;

export async function listTodayProduction(): Promise<TodayProductionItem[]> {
  const now = new Date();
  const dayStart = operationalDayStart(now);
  // Only the morning boundary crosses operational days, so the previous
  // EVENING shift is surfaced during the 08:00 grace window and nowhere else.
  const inMorningGrace = inShiftGraceWindow(now) && naturalShift(now) === "MORNING";
  const from = new Date(dayStart);
  if (inMorningGrace) from.setHours(from.getHours() - 12);

  const rows = await prisma.stockMovement.findMany({
    // Exclude the virtual cross-dock receipts — those are dispatch trail, not
    // real production entries the clerks are reconciling. Superseded rows are
    // hidden so a corrected entry does not double-count in the feed.
    where: {
      type: "PRODUCTION_IN",
      createdAt: { gte: from },
      supersededById: null,
      location: { isVirtual: false },
    },
    orderBy: { createdAt: "desc" },
    take: TODAY_PRODUCTION_FEED_LIMIT,
    include: {
      location: { select: { code: true, nameAr: true, segment: true } },
      size: { select: { displayName: true } },
      classification: { select: { displayName: true } },
      creator: { select: { username: true, fullName: true } },
    },
  });

  const items: TodayProductionItem[] = [];
  for (const r of rows) {
    // Effective shift: stored value for production rows (always set on new
    // rows); fall back to the natural shift for rows predating the column.
    const shift = r.shift ?? naturalShift(r.createdAt);
    const isPrevious =
      r.createdAt < dayStart || belongsToPreviousOperationalDay(r.createdAt, r.shift);
    // Of the previous day only its EVENING shift is under review right now; a
    // late 20:0x entry back-dated to that day's MORNING is already settled.
    if (isPrevious && (!inMorningGrace || shift !== "EVENING")) continue;

    items.push({
      id: r.id,
      createdAt: r.createdAt,
      type: r.type,
      locationId: r.locationId,
      locationCode: r.location.code,
      locationNameAr: r.location.nameAr,
      sizeId: r.sizeId,
      sizeName: r.size?.displayName ?? null,
      segment: r.location.segment,
      grade: r.grade,
      classificationName: r.classification?.displayName ?? null,
      quantity: new Decimal(r.quantity).toNumber(),
      unit: r.unit,
      bundleCount: r.bundleCount ?? null,
      shift,
      operationalDay: isPrevious ? "previous" : "current",
      reason: r.reason,
      createdBy: r.creator.fullName || r.creator.username,
    });
  }
  return items;
}

/** Active locations (id + code + name + unit + grade) for pickers. */
export async function listActiveLocationOptions() {
  return prisma.stockLocation.findMany({
    where: { isActive: true, isVirtual: false },
    orderBy: [{ yardId: "asc" }, { sortOrder: "asc" }, { code: "asc" }],
    select: {
      id: true,
      code: true,
      nameAr: true,
      unit: true,
      allowedGrade: true,
      segment: true,
      yardId: true,
      expectedSizeId: true,
      expectedClassificationId: true,
    },
  });
}
