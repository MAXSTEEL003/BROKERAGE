import { MONTH_NAMES, normalizePartyName } from './billingCycles';
import { getPermanentBuyerId } from './buyerLedger';

export interface BillingPeriodRange {
  fromMonth: number; // 1-12
  fromYear: number;
  toMonth: number; // 1-12
  toYear: number;
}

export type BillingPolicyType =
  | 'global_default'
  | 'one_time_override'
  | 'monthly'
  | 'bimonthly'
  | 'quarterly'
  | 'four_monthly'
  | 'half_yearly'
  | 'annual'
  | 'custom_recurring'
  | 'manual';

export interface BuyerBillingPolicy {
  buyerId: string;
  buyerName?: string;
  policyType: BillingPolicyType;
  frequencyMonths?: number; // 1, 2, 3, 4, 6, 12, or custom
  anchorStartMonth?: number; // 1-12
  anchorStartYear?: number;
  updatedAt: string;
}

export interface OneTimeBillingOverride extends BillingPeriodRange {
  buyerId: string;
  buyerName?: string;
  isInitialCorrection?: boolean;
  reason?: string;
  status: 'active' | 'completed';
  completedAt?: string | null;
  updatedAt: string;
}

// Keep backward-compatible alias
export type BuyerPeriodOverride = OneTimeBillingOverride;

export interface ManualDraftPeriod extends BillingPeriodRange {
  buyerId: string;
  selected: boolean;
  includeIncompleteAnnual?: boolean;
  updatedAt: string;
}

export interface BulkBillingConfig {
  defaultPeriod: BillingPeriodRange;
  /** Permanent buyer-specific recurring/annual/manual policies keyed by buyerId */
  policies: Record<string, BuyerBillingPolicy>;
  /** Active or completed one-time overrides keyed by buyerId */
  overrides: Record<string, OneTimeBillingOverride>;
  /** Tracks which initial correction buyerIds have been seeded so user edits/completions persist */
  seededBuyerIds: string[];
  updatedAt: string;
}

export type PriorityRuleSource =
  | 'manual_selection'
  | 'one_time_override'
  | 'saved_policy'
  | 'global_default';

export interface ResolvedBuyerPeriod {
  period: BillingPeriodRange;
  source: PriorityRuleSource;
  ruleLabel: string;
  policyType: BillingPolicyType;
  isStrictAnnual: boolean;
  isAnnualComplete: boolean;
  nextDueLabel: string | null;
  isOneTimeCorrection: boolean;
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
 * Initial 7 buyers with June 2026 Paid Till requiring July–November 2026
 * as a one-time billing correction.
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
const MANUAL_DRAFTS_LS_KEY = 'brokerage_v2_bulk_manual_drafts';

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

export function addMonthsToMonthYear(
  month: number,
  year: number,
  deltaMonths: number
): { month: number; year: number } {
  const total = year * 12 + (month - 1) + deltaMonths;
  return {
    year: Math.floor(total / 12),
    month: ((total % 12) + 12) % 12 + 1,
  };
}

export function getPolicyFrequencyMonths(policyType: BillingPolicyType, customMonths?: number): number {
  switch (policyType) {
    case 'monthly':
      return 1;
    case 'bimonthly':
      return 2;
    case 'quarterly':
      return 3;
    case 'four_monthly':
      return 4;
    case 'half_yearly':
      return 6;
    case 'annual':
      return 12;
    case 'custom_recurring':
      return Math.max(1, customMonths || 3);
    default:
      return 4;
  }
}

export function formatPolicyLabel(policy?: BuyerBillingPolicy | null): string {
  if (!policy || policy.policyType === 'global_default') return 'Global Default';
  switch (policy.policyType) {
    case 'one_time_override':
      return 'One-Time Override';
    case 'monthly':
      return 'Monthly (1m)';
    case 'bimonthly':
      return 'Two-Month (2m)';
    case 'quarterly':
      return 'Three-Month (3m)';
    case 'four_monthly':
      return 'Four-Month (4m)';
    case 'half_yearly':
      return 'Six-Month (6m)';
    case 'annual':
      return 'Annual (12m)';
    case 'custom_recurring':
      return `Custom (${policy.frequencyMonths || 3}m)`;
    case 'manual':
      return 'Manual Selection';
    default:
      return 'Global Default';
  }
}

export function computeRecurringPeriodForPolicy(
  policy: BuyerBillingPolicy,
  fallbackDefault: BillingPeriodRange
): { period: BillingPeriodRange; nextDue: { month: number; year: number } } {
  const freq = getPolicyFrequencyMonths(policy.policyType, policy.frequencyMonths);
  const startMonth = policy.anchorStartMonth || fallbackDefault.fromMonth;
  const startYear = policy.anchorStartYear || fallbackDefault.fromYear;
  const end = addMonthsToMonthYear(startMonth, startYear, freq - 1);
  const nextDue = addMonthsToMonthYear(end.month, end.year, 1);
  return {
    period: {
      fromMonth: startMonth,
      fromYear: startYear,
      toMonth: end.month,
      toYear: end.year,
    },
    nextDue,
  };
}

/**
 * Resolve a buyer's proposed billing period using the strict 4-tier priority:
 * 1. Explicit manual period selected during the current generation operation.
 * 2. Active one-time billing override.
 * 3. Saved buyer-specific recurring billing policy.
 * 4. Global default billing period.
 */
export function resolveBuyerProposedPeriod(params: {
  buyerId: string;
  config: BulkBillingConfig;
  manualDraft?: ManualDraftPeriod | null;
  latestAvailableTxMonth?: { month: number; year: number } | null;
}): ResolvedBuyerPeriod {
  const { buyerId, config, manualDraft, latestAvailableTxMonth } = params;
  const savedPolicy = config.policies[buyerId];
  const activeOverride =
    config.overrides[buyerId] && config.overrides[buyerId].status === 'active'
      ? config.overrides[buyerId]
      : null;

  const isStrictAnnual = savedPolicy?.policyType === 'annual';
  let isAnnualComplete = true;
  let nextDueLabel: string | null = null;

  if (isStrictAnnual && savedPolicy) {
    const { period: annualPeriod, nextDue } = computeRecurringPeriodForPolicy(
      savedPolicy,
      config.defaultPeriod
    );
    nextDueLabel = formatMonthYearShort(nextDue.month, nextDue.year);
    const annualEndTotal = annualPeriod.toYear * 12 + (annualPeriod.toMonth - 1);
    if (latestAvailableTxMonth) {
      const availTotal = latestAvailableTxMonth.year * 12 + (latestAvailableTxMonth.month - 1);
      isAnnualComplete = availTotal >= annualEndTotal;
    } else {
      isAnnualComplete = false;
    }
  }

  // Priority 1: Explicit manual period selected during current generation operation
  if (manualDraft) {
    return {
      period: {
        fromMonth: manualDraft.fromMonth,
        fromYear: manualDraft.fromYear,
        toMonth: manualDraft.toMonth,
        toYear: manualDraft.toYear,
      },
      source: 'manual_selection',
      ruleLabel: 'Manual Selection',
      policyType: savedPolicy?.policyType || 'global_default',
      isStrictAnnual,
      isAnnualComplete,
      nextDueLabel,
      isOneTimeCorrection: Boolean(activeOverride?.isInitialCorrection),
    };
  }

  // Priority 2: Active one-time billing override
  if (activeOverride) {
    return {
      period: {
        fromMonth: activeOverride.fromMonth,
        fromYear: activeOverride.fromYear,
        toMonth: activeOverride.toMonth,
        toYear: activeOverride.toYear,
      },
      source: 'one_time_override',
      ruleLabel: activeOverride.isInitialCorrection ? 'One-Time Correction' : 'One-Time Override',
      policyType: savedPolicy?.policyType || 'one_time_override',
      isStrictAnnual,
      isAnnualComplete,
      nextDueLabel,
      isOneTimeCorrection: Boolean(activeOverride.isInitialCorrection),
    };
  }

  // Priority 3: Saved buyer-specific recurring billing policy
  if (savedPolicy && savedPolicy.policyType !== 'global_default' && savedPolicy.policyType !== 'manual') {
    const { period, nextDue } = computeRecurringPeriodForPolicy(savedPolicy, config.defaultPeriod);
    return {
      period,
      source: 'saved_policy',
      ruleLabel: formatPolicyLabel(savedPolicy),
      policyType: savedPolicy.policyType,
      isStrictAnnual,
      isAnnualComplete,
      nextDueLabel: formatMonthYearShort(nextDue.month, nextDue.year),
      isOneTimeCorrection: false,
    };
  }

  // Priority 4: Global default billing period
  return {
    period: { ...config.defaultPeriod },
    source: 'global_default',
    ruleLabel: 'Global Default',
    policyType: savedPolicy?.policyType || 'global_default',
    isStrictAnnual: false,
    isAnnualComplete: true,
    nextDueLabel: null,
    isOneTimeCorrection: false,
  };
}

export function parseMonthYearString(val?: string | null): { month: number; year: number } | null {
  if (!val || typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed || trimmed === '-' || trimmed.toLowerCase() === 'not recorded') return null;

  const isoMatch = trimmed.match(/^(\d{4})-(\d{1,2})$/);
  if (isoMatch) {
    const year = parseInt(isoMatch[1], 10);
    const month = parseInt(isoMatch[2], 10);
    if (month >= 1 && month <= 12 && year >= 2000 && year <= 2100) return { month, year };
  }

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
    policies: {},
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
    // Normalize any legacy override objects lacking `status`
    const normalizedOverrides: Record<string, OneTimeBillingOverride> = {};
    Object.entries(parsed.overrides || {}).forEach(([k, v]) => {
      if (!v) return;
      normalizedOverrides[k] = {
        ...v,
        status: v.status || 'active',
      };
    });
    return {
      defaultPeriod: parsed.defaultPeriod || { ...INITIAL_DEFAULT_BILLING_PERIOD },
      policies: parsed.policies || {},
      overrides: normalizedOverrides,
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

export function loadManualDraftsFromLocalStorage(): Record<string, ManualDraftPeriod> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = localStorage.getItem(MANUAL_DRAFTS_LS_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as Record<string, ManualDraftPeriod>;
  } catch {
    return {};
  }
}

export function saveManualDraftsToLocalStorage(drafts: Record<string, ManualDraftPeriod>): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(MANUAL_DRAFTS_LS_KEY, JSON.stringify(drafts));
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Idempotently preconfigure July–November 2026 as a one-time billing correction
 * for the 7 specified buyers using their permanent buyer IDs.
 * Never overwrites an existing/completed override or re-seeds after removal.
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
          isInitialCorrection: true,
          reason: 'Historical Paid Till June 2026 — one-time July–November correction',
          status: 'active',
          completedAt: null,
          updatedAt: new Date().toISOString(),
        };
      }
      changed = true;
    }
  });

  INITIAL_JULY_NOV_EXCEPTION_NAMES.forEach((name) => {
    const buyerId = getPermanentBuyerId(name);
    if (!seededSet.has(buyerId)) {
      seededSet.add(buyerId);
      if (!nextOverrides[buyerId]) {
        nextOverrides[buyerId] = {
          buyerId,
          buyerName: name,
          ...INITIAL_EXCEPTION_PERIOD,
          isInitialCorrection: true,
          reason: 'Historical Paid Till June 2026 — one-time July–November correction',
          status: 'active',
          completedAt: null,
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

/**
 * Mark an active one-time override as completed after successful bill finalization.
 * Does not affect permanent billing policies or future cycles.
 */
export function markOneTimeOverrideCompleted(
  cfg: BulkBillingConfig,
  buyerId: string
): BulkBillingConfig {
  const existing = cfg.overrides[buyerId];
  if (!existing || existing.status === 'completed') return cfg;
  return {
    ...cfg,
    overrides: {
      ...cfg.overrides,
      [buyerId]: {
        ...existing,
        status: 'completed',
        completedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    },
    updatedAt: new Date().toISOString(),
  };
}
