import {
  GeneratedBillRecord,
  buildTransactionDocId,
  computeTransactionFingerprint,
  encodeFirestoreDocId,
  normalizePartyName,
  sanitizeFilenamePart,
  createBillingCycleShortLabel,
  createBillingCyclePeriodLabel,
} from './billingCycles';
import {
  parseTransactionDate,
  isDateInRange,
} from './dateUtils';
import { CollectionEntriesData } from './firebase';

export type BuyerBillingFrequency =
  | 'monthly'
  | 'bimonthly'
  | 'quarterly'
  | 'four_monthly'
  | 'half_yearly'
  | 'yearly'
  | 'custom';

export interface BuyerBillingCycle {
  id: string;
  buyerId: string;
  buyerName: string;
  frequency: BuyerBillingFrequency;
  periodLabel: string;
  shortLabel: string;
  startDate: string; // YYYY-MM-DD
  endDate: string;   // YYYY-MM-DD
  transactionIds: string[];
  commissionType: 'fixed' | 'percentage';
  commissionRate: number;
  fixedRate: number;
  isGst: boolean;
  billId?: string;
  billNo?: number;
  totalQuantity: number;
  totalAmount: number;
  brokerageAmount: number;
  gstAmount: number;
  totalPayable: number;
  receivedAmount: number;
  outstandingBalance: number;
  billingStatus: 'Draft' | 'Billed';
  paymentStatus: 'Unpaid' | 'Partial' | 'Paid';
  createdAt?: string | null;
  updatedAt?: string | null;
  lastPaymentAt?: string | null;
  isHistoricalSummary?: boolean;
}

export type LedgerEntryType =
  | 'bill_generated'
  | 'payment_received'
  | 'partial_payment'
  | 'adjustment'
  | 'correction_reversal'
  | 'historical_summary';

export interface BuyerLedgerEntry {
  id: string;
  buyerId: string;
  buyerName: string;
  billingCycleId?: string;
  billId?: string;
  billNo?: string | number;
  entryDate: string;          // YYYY-MM-DD (actual payment/bill date)
  recordedAt: string | null;  // ISO string or null ("Not recorded" for historical without timestamp)
  serverTimestamp?: unknown;  // Firestore serverTimestamp()
  entryType: LedgerEntryType;
  particulars: string;
  debit: number;
  credit: number;
  paymentMode?: 'CHQEE' | 'CASH' | 'N/A';
  runningBalance: number;
  remarks: string;
  idempotencyKey?: string;
}

export interface PaymentAllocation {
  billId: string;
  cycleId: string;
  billNo: string | number;
  allocatedAmount: number;
}

export interface PaymentRecord {
  id: string;
  buyerId: string;
  buyerName: string;
  amount: number;
  paymentDate: string; // YYYY-MM-DD
  recordedAt: string;
  paymentMode: 'CHQEE' | 'CASH';
  strategy: 'specific' | 'multiple' | 'oldest_first';
  allocations: PaymentAllocation[];
  unallocatedAmount: number;
  remarks: string;
  isCorrection?: boolean;
}

export interface BuyerDetailState {
  buyerId: string;
  buyerName: string;
  billedTill?: string | null;
  cycles: BuyerBillingCycle[];
  ledger: BuyerLedgerEntry[];
  payments: PaymentRecord[];
  bills: Record<string, GeneratedBillRecord>;
  timestamps: {
    createdAt: string | null;
    updatedAt: string | null;
    lastPaymentAt: string | null;
  };
}

export function getPermanentBuyerId(buyerName: string): string {
  return encodeFirestoreDocId(normalizePartyName(buyerName));
}

export function getCanonicalTransactionId(row: Record<string, any>, fallbackIndex = 0): string {
  if (row.__txDocId && typeof row.__txDocId === 'string') {
    return row.__txDocId;
  }
  const fp = row.__txFingerprint || computeTransactionFingerprint(row);
  return buildTransactionDocId(fp, fallbackIndex);
}

/**
 * Format any ISO string, Date, or Firestore Timestamp-like object into
 * Asia/Kolkata timezone: "18-Dec-2026, 03:24:36 PM".
 * Returns "Not recorded" if missing/invalid (never fabricates historical timestamps).
 */
export function formatKolkataTimestamp(value: unknown): string {
  if (value === null || value === undefined || value === '') {
    return 'Not recorded';
  }

  let dateObj: Date | null = null;
  if (value instanceof Date) {
    dateObj = value;
  } else if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    if (!isNaN(parsed.getTime())) dateObj = parsed;
  } else if (typeof value === 'object' && value !== null && 'toDate' in value && typeof (value as any).toDate === 'function') {
    const parsed = (value as any).toDate();
    if (parsed instanceof Date && !isNaN(parsed.getTime())) dateObj = parsed;
  } else if (typeof value === 'object' && value !== null && 'seconds' in value) {
    const secs = Number((value as any).seconds);
    if (!isNaN(secs)) dateObj = new Date(secs * 1000);
  }

  if (!dateObj || isNaN(dateObj.getTime())) {
    return 'Not recorded';
  }

  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  }).formatToParts(dateObj);

  const get = (type: string) => parts.find((p) => p.type === type)?.value || '';
  const day = get('day');
  const month = get('month');
  const year = get('year');
  const hour = get('hour');
  const minute = get('minute');
  const second = get('second');
  const dayPeriod = get('dayPeriod').toUpperCase();

  return `${day}-${month}-${year}, ${hour}:${minute}:${second} ${dayPeriod}`;
}

export function computePeriodEndDate(startDateStr: string, frequency: BuyerBillingFrequency): string {
  const start = parseTransactionDate(startDateStr);
  if (!start || frequency === 'custom') return startDateStr;

  const monthsToAdd: Record<Exclude<BuyerBillingFrequency, 'custom'>, number> = {
    monthly: 1,
    bimonthly: 2,
    quarterly: 3,
    four_monthly: 4,
    half_yearly: 6,
    yearly: 12,
  };

  const count = monthsToAdd[frequency];
  const end = new Date(start.getFullYear(), start.getMonth() + count, 0);
  const yyyy = end.getFullYear();
  const mm = String(end.getMonth() + 1).padStart(2, '0');
  const dd = String(end.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function formatBuyerCycleLabels(startDateStr: string, endDateStr: string): {
  periodLabel: string;
  shortLabel: string;
} {
  const s = parseTransactionDate(startDateStr);
  const e = parseTransactionDate(endDateStr);
  if (!s || !e) {
    return { periodLabel: `${startDateStr} to ${endDateStr}`, shortLabel: `${startDateStr}_${endDateStr}` };
  }
  return {
    periodLabel: createBillingCyclePeriodLabel(s.getFullYear(), s.getMonth() + 1, e.getFullYear(), e.getMonth() + 1),
    shortLabel: createBillingCycleShortLabel(s.getFullYear(), s.getMonth() + 1, e.getFullYear(), e.getMonth() + 1),
  };
}

export function calculateRowBrokerage(
  row: Record<string, any>,
  commissionType: 'fixed' | 'percentage',
  commissionRate: number,
  fixedRate: number
): { qty: number; amt: number; commission: number } {
  const qtyFields = ['QUINTALS', 'QUANTITY', 'QTY', 'QTLS', 'QUINTAL', 'qtls'];
  let qty = typeof row.quantity === 'number' ? row.quantity : 0;
  if (!qty) {
    for (const f of qtyFields) {
      if (row[f] !== undefined) {
        qty = parseFloat(row[f]) || 0;
        break;
      }
    }
  }

  const amtFields = ['Net Amt.', 'AMOUNT', 'AMT', 'TOTAL', 'TOTAL AMOUNT', 'VALUE', 'Amount'];
  let amt = typeof row.amount === 'number' ? row.amount : 0;
  if (!amt) {
    for (const f of amtFields) {
      if (row[f] !== undefined) {
        amt = parseFloat(row[f]) || 0;
        break;
      }
    }
  }

  const miller = (row['MILLER NAME'] || row.miller || '').toString().toLowerCase();
  let commission = 0;
  if (typeof row.commission === 'number' && !isNaN(row.commission)) {
    commission = row.commission;
  } else if (miller.includes('nidhi agro')) {
    commission = amt * 0.01;
  } else if (commissionType === 'percentage') {
    commission = amt * commissionRate;
  } else {
    commission = qty * fixedRate;
  }

  return { qty, amt, commission };
}

/**
 * Select buyer transactions in [startDate, endDate] and exclude any canonical transaction IDs
 * already included in another billed cycle for the same buyer on the buyer side.
 */
export function selectUnbilledTransactionsForBuyerCycle(
  allTransactions: any[],
  buyerName: string,
  startDateStr: string,
  endDateStr: string,
  existingBuyerCycles: BuyerBillingCycle[],
  excludeCycleId?: string
): {
  unbilledRows: Array<{ txId: string; row: any }>;
  alreadyBilledRows: Array<{ txId: string; row: any; billedInCycleId: string }>;
} {
  const normBuyer = normalizePartyName(buyerName);
  const from = parseTransactionDate(startDateStr);
  const to = parseTransactionDate(endDateStr);
  if (!from || !to) {
    return { unbilledRows: [], alreadyBilledRows: [] };
  }

  const billedTxMap = new Map<string, string>();
  existingBuyerCycles.forEach((c) => {
    if (c.id === excludeCycleId) return;
    if (c.billingStatus !== 'Billed') return;
    (c.transactionIds || []).forEach((txId) => {
      if (!billedTxMap.has(txId)) billedTxMap.set(txId, c.id);
    });
  });

  const unbilledRows: Array<{ txId: string; row: any }> = [];
  const alreadyBilledRows: Array<{ txId: string; row: any; billedInCycleId: string }> = [];
  const seenTxIds = new Set<string>();

  allTransactions.forEach((row, idx) => {
    const rowBuyer = normalizePartyName(row['BUYER NAME'] || row['BUYER'] || row['BUYER NAMER'] || row.buyer || '');
    if (rowBuyer !== normBuyer) return;

    const rawDate = row['DATE'] ?? row['Date'] ?? row.date;
    const parsedDate = parseTransactionDate(rawDate);
    if (!isDateInRange(parsedDate, from, to)) return;

    const txId = getCanonicalTransactionId(row, idx);
    if (seenTxIds.has(txId)) return;
    seenTxIds.add(txId);

    const billedInCycleId = billedTxMap.get(txId);
    if (billedInCycleId) {
      alreadyBilledRows.push({ txId, row, billedInCycleId });
    } else {
      unbilledRows.push({ txId, row });
    }
  });

  return { unbilledRows, alreadyBilledRows };
}

/**
 * Recompute running balances chronologically: Running balance = Previous balance + Debit - Credit.
 */
export function recomputeLedgerRunningBalances(entries: BuyerLedgerEntry[]): BuyerLedgerEntry[] {
  const sorted = [...entries].sort((a, b) => {
    const dateCmp = (a.entryDate || '').localeCompare(b.entryDate || '');
    if (dateCmp !== 0) return dateCmp;
    const recA = a.recordedAt || '';
    const recB = b.recordedAt || '';
    return recA.localeCompare(recB);
  });

  let balance = 0;
  return sorted.map((entry) => {
    balance = Math.round((balance + (entry.debit || 0) - (entry.credit || 0)) * 100) / 100;
    return {
      ...entry,
      runningBalance: balance,
    };
  });
}

/**
 * Filter ledger entries by date range and/or billing cycle ID, computing
 * Opening Balance (all entries strictly before fromDate), Total Debit, Total Credit, and Closing Balance.
 */
export function computeFilteredLedgerSummary(
  allEntries: BuyerLedgerEntry[],
  fromDateStr: string,
  toDateStr: string,
  cycleIdFilter: string
): {
  openingBalance: number;
  totalDebit: number;
  totalCredit: number;
  closingBalance: number;
  filteredEntries: BuyerLedgerEntry[];
} {
  const ordered = recomputeLedgerRunningBalances(allEntries);
  const from = fromDateStr ? parseTransactionDate(fromDateStr) : null;
  const to = toDateStr ? parseTransactionDate(toDateStr) : null;

  let openingBalance = 0;
  const filteredEntries: BuyerLedgerEntry[] = [];
  let totalDebit = 0;
  let totalCredit = 0;

  ordered.forEach((entry) => {
    if (cycleIdFilter && cycleIdFilter !== 'all' && entry.billingCycleId !== cycleIdFilter) {
      return;
    }

    const entryDate = parseTransactionDate(entry.entryDate);
    if (from && entryDate && entryDate.getTime() < from.getTime()) {
      openingBalance = Math.round((openingBalance + entry.debit - entry.credit) * 100) / 100;
      return;
    }
    if (to && entryDate && entryDate.getTime() > to.getTime()) {
      return;
    }

    totalDebit = Math.round((totalDebit + entry.debit) * 100) / 100;
    totalCredit = Math.round((totalCredit + entry.credit) * 100) / 100;
    filteredEntries.push(entry);
  });

  const closingBalance = Math.round((openingBalance + totalDebit - totalCredit) * 100) / 100;
  return {
    openingBalance,
    totalDebit,
    totalCredit,
    closingBalance,
    filteredEntries,
  };
}

/**
 * Allocate a payment across open buyer billing cycles without exceeding paymentAmount or bill outstanding.
 */
export function allocatePaymentToCycles(
  paymentAmount: number,
  cycles: BuyerBillingCycle[],
  strategy: 'specific' | 'multiple' | 'oldest_first',
  selectedCycleIds: string[] = []
): { allocations: PaymentAllocation[]; unallocatedAmount: number } {
  let remaining = Math.max(0, Math.round(paymentAmount * 100) / 100);
  if (remaining <= 0) return { allocations: [], unallocatedAmount: 0 };

  let candidates = cycles.filter((c) => c.outstandingBalance > 0.009);
  if (strategy === 'specific' || strategy === 'multiple') {
    const allowed = new Set(selectedCycleIds);
    candidates = candidates.filter((c) => allowed.has(c.id));
  }

  // Sort oldest startDate first
  candidates.sort((a, b) => a.startDate.localeCompare(b.startDate));

  const allocations: PaymentAllocation[] = [];
  for (const cycle of candidates) {
    if (remaining <= 0.009) break;
    const alloc = Math.min(remaining, cycle.outstandingBalance);
    const roundedAlloc = Math.round(alloc * 100) / 100;
    if (roundedAlloc > 0) {
      allocations.push({
        billId: cycle.billId || cycle.id,
        cycleId: cycle.id,
        billNo: cycle.billNo ?? '-',
        allocatedAmount: roundedAlloc,
      });
      remaining = Math.round((remaining - roundedAlloc) * 100) / 100;
    }
  }

  return { allocations, unallocatedAmount: remaining };
}

/**
 * Build explicit historical summary ledger entries from legacy collection_master_entries
 * without fabricating payment dates or individual payment histories.
 */
export function buildHistoricalBuyerLedgerPlan(
  legacyData: CollectionEntriesData | null,
  historicalCycleId = '2026-04_2026-07'
): Array<{ buyerId: string; buyerName: string; entry: BuyerLedgerEntry }> {
  if (!legacyData) return [];
  const recvMap = legacyData.receivedAmountMap || {};
  const modeMap = legacyData.paymentModeMap || {};
  const billMap = legacyData.customBillNosMap || {};
  const remarksMap = legacyData.remarksMap || {};

  const results: Array<{ buyerId: string; buyerName: string; entry: BuyerLedgerEntry }> = [];
  Object.entries(recvMap).forEach(([buyer, rawVal]) => {
    const amount = parseFloat(String(rawVal));
    if (isNaN(amount) || amount === 0) return;

    const buyerId = getPermanentBuyerId(buyer);
    const idempotencyKey = `hist_summary_${historicalCycleId}_${buyerId}`;
    results.push({
      buyerId,
      buyerName: buyer,
      entry: {
        id: idempotencyKey,
        buyerId,
        buyerName: buyer,
        billingCycleId: historicalCycleId,
        billNo: billMap[buyer] || '-',
        entryDate: '2026-07-31',
        recordedAt: null, // Never fabricate historical timestamps ("Not recorded")
        entryType: 'historical_summary',
        particulars: `Historical Summary Received (${historicalCycleId})`,
        debit: 0,
        credit: Math.round(amount * 100) / 100,
        paymentMode: modeMap[buyer] || 'CASH',
        runningBalance: -Math.round(amount * 100) / 100,
        remarks: remarksMap[buyer] || 'Migrated historical cumulative receipt',
        idempotencyKey,
      },
    });
  });

  return results;
}

export function buildBuyerPdfFilename(
  billNo: string | number,
  buyerName: string,
  shortLabel: string
): string {
  const padded = String(billNo).padStart(3, '0');
  const safeBuyer = sanitizeFilenamePart(buyerName, 40);
  const safePeriod = sanitizeFilenamePart(shortLabel, 24);
  return `Brokerage_${padded}_${safeBuyer}_${safePeriod}.pdf`;
}

export function buildWhatsAppShareMessage(
  buyerName: string,
  billingPeriod: string,
  billNumber: string | number,
  amount: number
): string {
  const formattedAmt = amount.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return [
    `Hello ${buyerName},`,
    '',
    `Please find your brokerage bill for ${billingPeriod}.`,
    '',
    `Bill No: ${billNumber}`,
    `Brokerage Amount: ₹${formattedAmt}`,
    '',
    'Thank you,',
    'Tejas Canvassing',
  ].join('\n');
}

export function normalizeWhatsAppPhone(rawPhone: unknown): string | null {
  if (rawPhone === null || rawPhone === undefined) return null;
  const digits = String(rawPhone).replace(/\D/g, '');
  if (digits.length === 10) return `91${digits}`;
  if (digits.length >= 11 && digits.length <= 15) return digits;
  return null;
}

export function extractBuyerWhatsAppPhone(
  allTransactions: any[],
  buyerName: string
): string | null {
  const normBuyer = normalizePartyName(buyerName);
  const phoneFields = [
    'WHATSAPP',
    'WHATSAPP NO',
    'WHATSAPP NUMBER',
    'MOBILE',
    'MOBILE NO',
    'PHONE',
    'PHONE NO',
    'CONTACT',
    'CONTACT NO',
  ];
  for (const row of allTransactions) {
    const rowBuyer = normalizePartyName(row['BUYER NAME'] || row['BUYER'] || row['BUYER NAMER'] || row.buyer || '');
    if (rowBuyer !== normBuyer) continue;
    for (const field of phoneFields) {
      const normalized = normalizeWhatsAppPhone(row[field]);
      if (normalized) return normalized;
    }
  }
  return null;
}

export function buildWhatsAppWebUrl(message: string, phone?: string | null): string {
  const encodedText = encodeURIComponent(message);
  if (phone) {
    return `https://web.whatsapp.com/send?phone=${encodeURIComponent(phone)}&text=${encodedText}`;
  }
  return `https://web.whatsapp.com/send?text=${encodedText}`;
}
