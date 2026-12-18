import { format } from 'date-fns';

const MONTH_ABBR_MAP: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

/**
 * Create a local-midnight Date if year/month(0-11)/day(1-31) form a valid calendar date.
 */
function buildValidatedLocalDate(year: number, monthIndex: number, day: number): Date | null {
  if (!Number.isInteger(year) || !Number.isInteger(monthIndex) || !Number.isInteger(day)) {
    return null;
  }
  if (year < 1900 || year > 2100 || monthIndex < 0 || monthIndex > 11 || day < 1 || day > 31) {
    return null;
  }
  const d = new Date(year, monthIndex, day, 0, 0, 0, 0);
  if (
    d.getFullYear() !== year ||
    d.getMonth() !== monthIndex ||
    d.getDate() !== day
  ) {
    return null;
  }
  return d;
}

/**
 * Parse transaction date from Excel serial number, Date object, DD-MM-YYYY,
 * DD/MM/YYYY, DD-MMM-YYYY, or ISO YYYY-MM-DD strings.
 * Returns a local-midnight Date or null if invalid/unrecognized.
 */
export function parseTransactionDate(value: unknown): Date | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  if (value instanceof Date) {
    if (isNaN(value.getTime())) return null;
    return buildValidatedLocalDate(value.getFullYear(), value.getMonth(), value.getDate());
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 1 || value > 2958465) {
      return null;
    }
    const wholeDays = Math.floor(value);
    const utcMs = Date.UTC(1899, 11, 30) + wholeDays * 86400000;
    const utcDate = new Date(utcMs);
    if (isNaN(utcDate.getTime())) return null;
    return buildValidatedLocalDate(
      utcDate.getUTCFullYear(),
      utcDate.getUTCMonth(),
      utcDate.getUTCDate()
    );
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;

    // 1. DD-MM-YYYY or DD/MM/YYYY (1-2 digit day/month, 4-digit year)
    const dmyNumeric = trimmed.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
    if (dmyNumeric) {
      const day = parseInt(dmyNumeric[1], 10);
      const month = parseInt(dmyNumeric[2], 10) - 1;
      const year = parseInt(dmyNumeric[3], 10);
      return buildValidatedLocalDate(year, month, day);
    }

    // 2. DD-MMM-YYYY, DD/MMM/YYYY, or DD MMM YYYY
    const dmyAlpha = trimmed.match(/^(\d{1,2})[-/\s]([A-Za-z]{3,9})[-/\s](\d{4})$/);
    if (dmyAlpha) {
      const day = parseInt(dmyAlpha[1], 10);
      const monKey = dmyAlpha[2].slice(0, 3).toLowerCase();
      const year = parseInt(dmyAlpha[3], 10);
      const monthIndex = MONTH_ABBR_MAP[monKey];
      if (monthIndex !== undefined) {
        return buildValidatedLocalDate(year, monthIndex, day);
      }
      return null;
    }

    // 3. ISO YYYY-MM-DD (optionally with time component T... or space ...)
    const isoMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/);
    if (isoMatch) {
      const year = parseInt(isoMatch[1], 10);
      const month = parseInt(isoMatch[2], 10) - 1;
      const day = parseInt(isoMatch[3], 10);
      return buildValidatedLocalDate(year, month, day);
    }

    return null;
  }

  return null;
}

/**
 * Format a raw date value into DD-MM-YYYY for display & PDF tables.
 */
export function formatDisplayDate(value: unknown): string {
  const parsed = parseTransactionDate(value);
  if (parsed) {
    return format(parsed, 'dd-MM-yyyy');
  }
  return value === null || value === undefined ? '' : String(value);
}

/**
 * Get "MMM yyyy" label (e.g. "Apr 2026") for a transaction row's date, or "Unknown Month".
 */
export function getMonthYearLabel(value: unknown): string {
  const parsed = parseTransactionDate(value);
  if (parsed) {
    return format(parsed, 'MMM yyyy');
  }
  return 'Unknown Month';
}

/**
 * Normalize a Date to local midnight for inclusive day comparison.
 */
function toLocalMidnight(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
}

/**
 * Check whether a parsed date falls within [from, to] (inclusive by calendar day).
 * When from or to is set, a null/invalid date returns false (never silently included).
 */
export function isDateInRange(
  date: Date | null,
  from: Date | null,
  to: Date | null
): boolean {
  if (!from && !to) return true;
  if (!date) return false;
  const t = toLocalMidnight(date);
  if (from && t < toLocalMidnight(from)) return false;
  if (to && t > toLocalMidnight(to)) return false;
  return true;
}

/**
 * Check whether a parsed date falls within a billing cycle's inclusive month/year range.
 * startMonth and endMonth are 1-based (1 = January, 12 = December).
 */
export function isDateInCycleRange(
  date: Date | null,
  startYear: number,
  startMonth: number,
  endYear: number,
  endMonth: number
): boolean {
  if (!date) return false;
  const from = new Date(startYear, startMonth - 1, 1, 0, 0, 0, 0);
  const to = new Date(endYear, endMonth, 0, 23, 59, 59, 999);
  return isDateInRange(date, from, to);
}
