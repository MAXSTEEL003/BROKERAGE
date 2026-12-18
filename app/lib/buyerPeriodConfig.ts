import { MONTH_NAMES, normalizePartyName } from './billingCycles';
import { getPermanentBuyerId } from './buyerLedger';

export interface BillingPeriodRange {
  fromMonth: number; // 1-12
  fromYear: number;
  toMonth: number; // 1-12
  toYear: number;
}

export interface BuyerPeriodOverride extends BillingPeriodRange {
  buyerId: string;
  buyerName?: string;
  isInitialException?: boolean;
  updatedAt: string;
}

export interface BulkBillingConfig {
  defaultPeriod: BillingPeriodRange;
  overrides: Record<string, BuyerPeriodOverride>; // keyed by permanent buyerId
  seededBuyerIds: string[];
  updatedAt: string;
}

export const INITIAL_DEFAULT_BILLING_PERIOD: BillingPeriodRange = {
  fromMonth: 8,
  fromYear: 2026,
  toMonth: 11,
  toYear: 2026,
};

export const INITIAL_EXCEPTION_PERIOD: BillingPeriodRange = {
  fromMonth: 7,
  fromYear: 2026,
  toMonth: 11,
  toYear: 2026,
};

/**
 * Initial 7 buyers with June 2026 Paid Till requiring July–November 2026.
 * Used only for one-time idempotent seeding into persistent buyer-ID-keyed overrides.
 */
export const INITIAL_JULY_NOV_EXCEPTION_NAMES: string[] = [
  'GSS CASH BUSSINESS',
  'K.R BASAVRAJ & SONS',
  'MARUTHI STORES',
  'MUDIT AGRO FOODS',
  'NAVEEN & CO',
  'PLATINUM TRADERS',
  'SRI AKSHAYAM',
];

const BULK_CONFIG_LS_KEY = 'brokerage_v2_bulk_billing_config';

export function periodsEqual(a: BillingPeriodRange, b: BillingPeriodRange): boolean {
  return (
    a.fromMonth === b.fromMonth &&
    a.fromYear === b.fromYear &&
    a.toMonth === b.toMonth &&
    a.toYear === b.toYear
  );
}

export function countMonthsInPeriod(period: BillingPeriodRange): number {
  const startTotal = period.fromYear * 12 + (period.fromMonth - 1);
  const endTotal = period.toYear * 12 + (period.toMonth - 1);
  if (endTotal < startTotal) return 0;
  return endTotal - startTotal + 1;
}

export function formatMonthYearShort(month: number, year: number): string {
  const m = MONTH_NAMES[month - 1] || String(month);
  return `${m.slice(0, 3)} ${year}`;
}

export function parseMonthYearString(val?: string | null): { month: number; year: number } | null {
  if (!val || typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed || trimmed === '-' || trimmed.toLowerCase() === 'not recorded') return null;

  // Match "YYYY-MM"
  const isoMatch = trimmed.match(/^(\d{4})-(\d{1,2})$/);
  if (isoMatch) {
    const year = parseInt(isoMatch[1], 10);
    const month = parseInt(isoMatch[2], 10);
    if (month >= 1 && month <= 12 && year >= 2000 && year <= 2100) return { month, year };
  }

  // Match "Month YYYY" or "MMM YYYY"
  const parts = trimmed.replace(/[-,/]+/g, ' ').split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    const monthToken = parts[0].toLowerCase();
    const yearToken = parseInt(parts[parts.length - 1], 10);
    if (!isNaN(yearToken) && yearToken >= 2000 && yearToken <= 2100) {
      const mIdx = MONTH_NAMES.findIndex(
        (m) => m.toLowerCase() === monthToken || m.slice(0, 3).toLowerCase() === monthToken.slice(0, 3)
      );
      if (mIdx !== -1) {
        return { month: mIdx + 1, year: yearToken };
      }
    }
  }

  return null;
}

/**
 * Suggest the month immediately following a recorded Paid Till month.
 * Advisory only: never overwrites explicit overrides or implies Billed Till.
 */
export function suggestNextMonthAfterPaidTill(paidTill?: string | null): { month: number; year: number } | null {
  const parsed = parseMonthYearString(paidTill);
  if (!parsed) return null;
  if (parsed.month === 12) {
    return { month: 1, year: parsed.year + 1 };
  }
  return { month: parsed.month + 1, year: parsed.year };
}

export type PeriodShortcutType = '3m' | '4m' | '6m' | '12m' | 'till_latest';

export function computeShortcutPeriod(
  shortcut: PeriodShortcutType,
  base: BillingPeriodRange,
  latestAvailable?: { month: number; year: number } | null
): BillingPeriodRange {
  if (shortcut === 'till_latest' && latestAvailable) {
    const startTotal = base.fromYear * 12 + (base.fromMonth - 1);
    const endTotal = latestAvailable.year * 12 + (latestAvailable.month - 1);
    if (endTotal >= startTotal) {
      return {
        fromMonth: base.fromMonth,
        fromYear: base.fromYear,
        toMonth: latestAvailable.month,
        toYear: latestAvailable.year,
      };
    }
    return {
      fromMonth: latestAvailable.month,
      fromYear: latestAvailable.year,
      toMonth: latestAvailable.month,
      toYear: latestAvailable.year,
    };
  }

  const monthsCount =
    shortcut === '3m' ? 3 : shortcut === '4m' ? 4 : shortcut === '6m' ? 6 : 12;
  // Anchor on base.toMonth/toYear and count backward (monthsCount - 1) months
  const endTotal = base.toYear * 12 + (base.toMonth - 1);
  const startTotal = endTotal - (monthsCount - 1);
  const fromYear = Math.floor(startTotal / 12);
  const fromMonth = (startTotal % 12) + 1;
  return {
    fromMonth,
    fromYear,
    toMonth: base.toMonth,
    toYear: base.toYear,
  };
}

export function createDefaultBulkBillingConfig(): BulkBillingConfig {
  return {
    defaultPeriod: { ...INITIAL_DEFAULT_BILLING_PERIOD },
    overrides: {},
    seededBuyerIds: [],
    updatedAt: new Date().toISOString(),
  };
}

export function loadBulkBillingConfigFromLocalStorage(): BulkBillingConfig {
  if (typeof window === 'undefined') return createDefaultBulkBillingConfig();
  try {
    const raw = localStorage.getItem(BULK_CONFIG_LS_KEY);
    if (!raw) return createDefaultBulkBillingConfig();
    const parsed = JSON.parse(raw) as Partial<BulkBillingConfig>;
    return {
      defaultPeriod: parsed.defaultPeriod || { ...INITIAL_DEFAULT_BILLING_PERIOD },
      overrides: parsed.overrides || {},
      seededBuyerIds: Array.isArray(parsed.seededBuyerIds) ? parsed.seededBuyerIds : [],
      updatedAt: parsed.updatedAt || new Date().toISOString(),
    };
  } catch {
    return createDefaultBulkBillingConfig();
  }
}

export function saveBulkBillingConfigToLocalStorage(cfg: BulkBillingConfig): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(BULK_CONFIG_LS_KEY, JSON.stringify(cfg));
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Idempotently preconfigure July–November 2026 for the 7 specified buyers
 * using their permanent buyer IDs (resolved from migrated April–July records when available).
 * Never overwrites an existing override or re-seeds an override the user explicitly removed.
 */
export function seedInitialBuyerPeriodOverrides(
  cfg: BulkBillingConfig,
  historicalEntries?: Array<{ buyer: string; paidTillMonth?: string }>
): { config: BulkBillingConfig; changed: boolean } {
  const nextOverrides = { ...cfg.overrides };
  const seededSet = new Set(cfg.seededBuyerIds);
  let changed = false;

  const targetNormMap = new Map<string, string>();
  INITIAL_JULY_NOV_EXCEPTION_NAMES.forEach((name) => {
    targetNormMap.set(normalizePartyName(name), name);
  });

  // 1. Resolve from migrated April–July collection entries first
  (historicalEntries || []).forEach((entry) => {
    const norm = normalizePartyName(entry.buyer || '');
    if (!targetNormMap.has(norm)) return;
    const buyerId = getPermanentBuyerId(entry.buyer);
    if (!seededSet.has(buyerId)) {
      seededSet.add(buyerId);
      if (!nextOverrides[buyerId]) {
        nextOverrides[buyerId] = {
          buyerId,
          buyerName: entry.buyer,
          ...INITIAL_EXCEPTION_PERIOD,
          isInitialException: true,
          updatedAt: new Date().toISOString(),
        };
      }
      changed = true;
    }
  });

  // 2. Ensure all 7 permanent buyer IDs are seeded even if historical entries haven't loaded
  INITIAL_JULY_NOV_EXCEPTION_NAMES.forEach((name) => {
    const buyerId = getPermanentBuyerId(name);
    if (!seededSet.has(buyerId)) {
      seededSet.add(buyerId);
      if (!nextOverrides[buyerId]) {
        nextOverrides[buyerId] = {
          buyerId,
          buyerName: name,
          ...INITIAL_EXCEPTION_PERIOD,
          isInitialException: true,
          updatedAt: new Date().toISOString(),
        };
      }
      changed = true;
    }
  });

  if (!changed) return { config: cfg, changed: false };
  return {
    config: {
      ...cfg,
      overrides: nextOverrides,
      seededBuyerIds: Array.from(seededSet),
      updatedAt: new Date().toISOString(),
    },
    changed: true,
  };
}
