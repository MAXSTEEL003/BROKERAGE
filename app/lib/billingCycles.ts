import { formatDisplayDate } from './dateUtils';

export const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const;

export const MONTH_SHORT_NAMES = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
] as const;

export interface ImportModifiedDiff {
  txId: string;
  buyer: string;
  miller: string;
  billNo: string;
  date: string;
  oldValues: { quantity: number; rate: string | number; amount: number; brokerage: number };
  newValues: { quantity: number; rate: string | number; amount: number; brokerage: number };
  billedImpact?: {
    billId: string;
    billNo: number | string;
    brokerageDiff: number;
  };
}

export interface ImportDateFilter {
  mode: 'all' | 'months' | 'custom';
  selectedMonths: string[];
  customFrom?: string;
  customTo?: string;
}

export interface ImportVersionRecord {
  version: number;
  fileName: string;
  sheetNames: string[];
  dateFilter?: ImportDateFilter;
  reuploadedAt: string;
  addedCount: number;
  modifiedCount: number;
  missingCount: number;
  ambiguousCount: number;
  modifiedDiffs: ImportModifiedDiff[];
  affectedBillRefs: Array<{ billId: string; billNo: number | string; partyName: string; brokerageDiff: number }>;
  hasSnapshot?: boolean;
  snapshotRows?: any[];
}

export interface ImportBatchMeta {
  id: string;
  datasetId: string;
  fileName: string;
  sheetNames: string[];
  dateFilter?: ImportDateFilter;
  uploadPeriod?: string;
  importedAt: string;
  lastUpdatedAt?: string;
  totalRowsInFile: number;
  importedRowCount: number;
  transactionCount?: number;
  outOfPeriodCount: number;
  invalidDateCount: number;
  duplicateSkippedCount: number;
  mode: 'append' | 'replace';
  version?: number;
  versions?: ImportVersionRecord[];
}

export interface CycleCalculationSettings {
  commissionType: 'fixed' | 'percentage';
  commissionRate: number;
  fixedRate: number;
  calculationSide: 'miller' | 'buyer';
}

export interface BillingCycle {
  id: string;
  name: string;
  startMonth: number; // 1-12
  startYear: number;
  endMonth: number;   // 1-12
  endYear: number;
  periodLabel: string;
  shortLabel: string;
  createdAt: string;
  updatedAt?: string;
  collectionRecoveryVersion?: string;
  isHistorical?: boolean;
  isJointView?: boolean;
  sourceCycleIds?: string[];
  importHistory?: ImportBatchMeta[];
  settings?: CycleCalculationSettings;
}

export interface GeneratedBillRecord {
  id: string; // `${side}_${encodedPartyKey}`
  cycleId: string;
  side: 'buyer' | 'miller';
  partyName: string;
  normalizedPartyKey: string;
  billNo: number;
  billDate: string;
  periodOfBilling: string;
  shopLoc?: string;
  totalQuantity: number;
  totalAmount: number;
  totalCommission: number;
  gstAmount: number;
  totalAfterGst: number;
  showGstInPdf: boolean;
  commissionType: 'fixed' | 'percentage';
  commissionRate: number;
  fixedRate: number;
  generatedAt: string;
  downloadCount: number;
  requiresReview?: boolean;
  reviewNote?: string;
  rowsSnapshot?: Array<{
    idx: number;
    date: string;
    buyer: string;
    miller: string;
    billNo: string;
    quantity: string;
    rate: string;
    amount: string;
    commission: string;
  }>;
}

export interface CycleCollectionEntriesData {
  paymentStatusMap: Record<string, 'Received' | 'Not Received'>;
  customBillNosMap: Record<string, string>;
  remarksMap: Record<string, string>;
  receivedAmountMap: Record<string, string>;
  paymentModeMap: Record<string, 'CHQEE' | 'CASH'>;
  paidTillMonthMap: Record<string, string>;
}

export const EMPTY_COLLECTION_ENTRIES: CycleCollectionEntriesData = {
  paymentStatusMap: {},
  customBillNosMap: {},
  remarksMap: {},
  receivedAmountMap: {},
  paymentModeMap: {},
  paidTillMonthMap: {},
};

export const HISTORICAL_CYCLE_ID = '2026-04_2026-07';
export const NEW_CYCLE_ID = '2026-08_2026-12';
export const ALT_AUG_NOV_CYCLE_ID = '2026-08_2026-11';
export const JOINT_CYCLE_ID = '2026-04_2026-11';

export function createBillingCycleId(
  startYear: number,
  startMonth: number,
  endYear: number,
  endMonth: number
): string {
  const sm = String(startMonth).padStart(2, '0');
  const em = String(endMonth).padStart(2, '0');
  return `${startYear}-${sm}_${endYear}-${em}`;
}

export function createBillingCycleShortLabel(
  startYear: number,
  startMonth: number,
  endYear: number,
  endMonth: number
): string {
  const sMon = MONTH_SHORT_NAMES[startMonth - 1] || String(startMonth);
  const eMon = MONTH_SHORT_NAMES[endMonth - 1] || String(endMonth);
  if (startYear === endYear) {
    return `${startYear}-${sMon}-${eMon}`;
  }
  return `${startYear}-${sMon}_${endYear}-${eMon}`;
}

export function createBillingCyclePeriodLabel(
  startYear: number,
  startMonth: number,
  endYear: number,
  endMonth: number
): string {
  const sMon = MONTH_NAMES[startMonth - 1] || String(startMonth);
  const eMon = MONTH_NAMES[endMonth - 1] || String(endMonth);
  return `${sMon} ${startYear} to ${eMon} ${endYear}`;
}

export const DEFAULT_BILLING_CYCLES: BillingCycle[] = [
  {
    id: HISTORICAL_CYCLE_ID,
    name: 'April – July 2026',
    startMonth: 4,
    startYear: 2026,
    endMonth: 7,
    endYear: 2026,
    periodLabel: 'April 2026 to July 2026',
    shortLabel: '2026-Apr-Jul',
    createdAt: '2026-04-01T00:00:00.000Z',
    isHistorical: true,
    importHistory: [],
    settings: {
      commissionType: 'fixed',
      commissionRate: 0.02,
      fixedRate: 11,
      calculationSide: 'buyer',
    },
  },
  {
    id: NEW_CYCLE_ID,
    name: 'August – November 2026',
    startMonth: 8,
    startYear: 2026,
    endMonth: 11,
    endYear: 2026,
    periodLabel: 'August 2026 to November 2026',
    shortLabel: '2026-Aug-Nov',
    createdAt: '2026-08-01T00:00:00.000Z',
    isHistorical: false,
    importHistory: [],
    settings: {
      commissionType: 'fixed',
      commissionRate: 0.02,
      fixedRate: 11,
      calculationSide: 'buyer',
    },
  },
  {
    id: JOINT_CYCLE_ID,
    name: 'April – November 2026 (Joint View)',
    startMonth: 4,
    startYear: 2026,
    endMonth: 11,
    endYear: 2026,
    periodLabel: 'April 2026 to November 2026',
    shortLabel: '2026-Apr-Nov',
    createdAt: '2026-04-01T00:00:00.000Z',
    isHistorical: false,
    isJointView: true,
    sourceCycleIds: [HISTORICAL_CYCLE_ID, NEW_CYCLE_ID],
    importHistory: [],
    settings: {
      commissionType: 'fixed',
      commissionRate: 0.02,
      fixedRate: 11,
      calculationSide: 'buyer',
    },
  },
];

export function getCycleDateBounds(cycle: BillingCycle): { from: Date; to: Date } {
  return {
    from: new Date(cycle.startYear, cycle.startMonth - 1, 1, 0, 0, 0, 0),
    to: new Date(cycle.endYear, cycle.endMonth, 0, 23, 59, 59, 999),
  };
}

export function getCycleStorageKey(cycleId: string, key: string): string {
  return `brokerage_v2_cycle_${cycleId}_${key}`;
}

export function normalizePartyName(val: unknown): string {
  return (val ?? '')
    .toString()
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Punctuation-tolerant buyer matching key (used only as a fallback when exact
 * normalizePartyName misses due to dots/commas/punctuation in Excel exports).
 */
export function canonicalBuyerLookupKey(val: unknown): string {
  return normalizePartyName(val)
    .replace(/[.,'`"]/g, '')
    .replace(/\s*&\s*/g, ' & ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function cleanDisplayName(val: unknown): string {
  return (val ?? '')
    .toString()
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Safe deterministic Firestore document ID from any string (avoids '/' and reserved '.'/'..').
 */
export function encodeFirestoreDocId(raw: string): string {
  const normalized = cleanDisplayName(raw);
  const encoded = encodeURIComponent(normalized).replace(/\./g, '%2E');
  if (!encoded || encoded === '.' || encoded === '..') {
    return '_empty_';
  }
  return encoded.slice(0, 450);
}

/**
 * Deterministic fingerprint for a transaction row to prevent duplicate imports.
 */
export function computeTransactionFingerprint(row: Record<string, any>): string {
  const dateStr = formatDisplayDate(row['DATE'] || row['Date'] || row.date || '');
  const buyer = normalizePartyName(row['BUYER NAME'] || row['BUYER'] || row['BUYER NAMER'] || row.buyer || '');
  const miller = normalizePartyName(row['MILLER NAME'] || row['MILLER'] || row.miller || '');
  const billNo = cleanDisplayName(row['BILL NO'] || row['BILL'] || row.billNo || '').toLowerCase();
  const qty = parseFloat(String(row['QUINTALS'] ?? row['QUANTITY'] ?? row['QTY'] ?? row['QTLS'] ?? row['QUINTAL'] ?? row['qtls'] ?? row.quantity ?? 0)) || 0;
  const amt = parseFloat(String(row['Net Amt.'] ?? row['AMOUNT'] ?? row['AMT'] ?? row['TOTAL'] ?? row['TOTAL AMOUNT'] ?? row['VALUE'] ?? row['Amount'] ?? row.amount ?? 0)) || 0;
  return `${dateStr}|${buyer}|${miller}|${billNo}|${qty.toFixed(3)}|${amt.toFixed(2)}`;
}

/**
 * Build a deterministic transaction document ID from its fingerprint + occurrence index.
 */
export function buildTransactionDocId(fingerprint: string, occurrenceIndex: number): string {
  // Simple FNV-1a 32-bit hash for compact, URL-safe Firestore doc ID
  let hash = 0x811c9dc5;
  const input = `${fingerprint}#${occurrenceIndex}`;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `tx_${(hash >>> 0).toString(36)}_${occurrenceIndex}`;
}

/**
 * Assign stable bill numbers for a list of parties in a cycle.
 * Existing generated bills keep their original billNo; new parties receive
 * sequential numbers starting after the highest existing billNo for that side.
 */
export function assignStableBillNumbers<T extends { partyName: string }>(
  sortedParties: T[],
  existingBills: Record<string, GeneratedBillRecord>,
  side: 'buyer' | 'miller'
): Array<T & { billNo: number; existingBill?: GeneratedBillRecord }> {
  const sideBills = Object.values(existingBills).filter(b => b.side === side);
  const byNormKey = new Map<string, GeneratedBillRecord>();
  let maxBillNo = 0;

  sideBills.forEach(b => {
    const key = b.normalizedPartyKey || normalizePartyName(b.partyName);
    byNormKey.set(key, b);
    if (typeof b.billNo === 'number' && b.billNo > maxBillNo) {
      maxBillNo = b.billNo;
    }
  });

  let nextBillNo = maxBillNo + 1;
  return sortedParties.map(item => {
    const key = normalizePartyName(item.partyName);
    const existing = byNormKey.get(key);
    if (existing) {
      return { ...item, billNo: existing.billNo, existingBill: existing };
    }
    const assigned = nextBillNo++;
    return { ...item, billNo: assigned };
  });
}

/**
 * Sanitize a string for safe inclusion in a downloaded PDF filename.
 */
export function sanitizeFilenamePart(value: string, maxLen = 40): string {
  return value.replace(/[^a-z0-9_-]/gi, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').substring(0, maxLen) || 'Report';
}
