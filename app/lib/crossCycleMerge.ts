import {
  MONTH_NAMES,
  cleanDisplayName,
  createBillingCyclePeriodLabel,
  createBillingCycleShortLabel,
  normalizePartyName,
} from './billingCycles';
import { calculateRowBrokerage, getCanonicalTransactionId } from './buyerLedger';
import { getMonthYearLabel, isDateInRange, parseTransactionDate } from './dateUtils';

export interface BilledTxReference {
  billId: string;
  billNo: number | string;
  periodOfBilling: string;
}

export interface BuyerCrossCyclePeriodConfig {
  buyer: string;
  selected: boolean;
  fromMonth: number; // 1-12
  fromYear: number;
  toMonth: number;   // 1-12
  toYear: number;
}

export interface BuyerAvailableDateRange {
  hasTransactions: boolean;
  minMonth: number;
  minYear: number;
  maxMonth: number;
  maxYear: number;
  rangeLabel: string;
}

export interface BuyerCrossCyclePartition {
  buyer: string;
  shopLoc: string;
  periodLabel: string;
  shortLabel: string;
  monthsCount: number;
  unbilledRows: any[];
  alreadyBilledRows: Array<{ row: any; txId: string; billedRef: BilledTxReference }>;
  unbilledQty: number;
  unbilledBrokerage: number;
  totalQty: number;
  totalBrokerage: number;
  statusLabel: string;
  availableRangeLabel: string;
  outOfRangeWarning: string | null;
}

/**
 * Detect earliest and latest transaction month/year across a buyer's transactions (or all transactions).
 */
export function detectBuyerAvailableDateRange(
  transactions: any[],
  buyerName?: string
): BuyerAvailableDateRange {
  const normTarget = buyerName ? normalizePartyName(buyerName) : '';
  let minTotal = Infinity;
  let maxTotal = -Infinity;

  transactions.forEach((row) => {
    if (normTarget) {
      const rowBuyer = normalizePartyName(row['BUYER NAME'] || row['BUYER'] || row['BUYER NAMER'] || row.buyer || '');
      if (rowBuyer !== normTarget) return;
    }
    const rawDate = row['DATE'] ?? row['Date'] ?? row.date;
    const parsed = parseTransactionDate(rawDate);
    if (!parsed) return;
    const total = parsed.getFullYear() * 12 + parsed.getMonth();
    if (total < minTotal) minTotal = total;
    if (total > maxTotal) maxTotal = total;
  });

  if (minTotal === Infinity || maxTotal === -Infinity) {
    return {
      hasTransactions: false,
      minMonth: 0,
      minYear: 0,
      maxMonth: 0,
      maxYear: 0,
      rangeLabel: 'No data',
    };
  }

  const minYear = Math.floor(minTotal / 12);
  const minMonth = (minTotal % 12) + 1;
  const maxYear = Math.floor(maxTotal / 12);
  const maxMonth = (maxTotal % 12) + 1;
  const minStr = `${MONTH_NAMES[minMonth - 1].slice(0, 3)} ${minYear}`;
  const maxStr = `${MONTH_NAMES[maxMonth - 1].slice(0, 3)} ${maxYear}`;

  return {
    hasTransactions: true,
    minMonth,
    minYear,
    maxMonth,
    maxYear,
    rangeLabel: minTotal === maxTotal ? minStr : `${minStr} – ${maxStr}`,
  };
}

/**
 * Extract all unique "MMM yyyy" months from transaction DATE fields, sorted chronologically.
 */
export function detectAvailableMonthsAcrossTransactions(transactions: any[]): string[] {
  const map = new Map<string, number>();
  transactions.forEach((row) => {
    const rawDate = row['DATE'] ?? row['Date'] ?? row.date;
    const parsed = parseTransactionDate(rawDate);
    if (!parsed) return;
    const label = getMonthYearLabel(parsed);
    if (label !== 'Unknown Month' && !map.has(label)) {
      map.set(label, parsed.getFullYear() * 12 + parsed.getMonth());
    }
  });
  return Array.from(map.entries())
    .sort((a, b) => a[1] - b[1])
    .map(([label]) => label);
}

/**
 * Filter & deduplicate transactions across uploaded cycles using actual transaction DATEs.
 */
export function filterTransactionsByMonthOrDateRange(
  transactions: any[],
  mode: 'months' | 'custom',
  selectedMonths: string[],
  customFrom?: string,
  customTo?: string
): any[] {
  const seen = new Set<string>();
  const monthsSet = new Set(selectedMonths);
  const fromDate = mode === 'custom' && customFrom ? parseTransactionDate(customFrom) : null;
  const toDate = mode === 'custom' && customTo ? parseTransactionDate(customTo) : null;
  const result: any[] = [];

  transactions.forEach((row, idx) => {
    const rawDate = row['DATE'] ?? row['Date'] ?? row.date;
    const parsed = parseTransactionDate(rawDate);
    if (!parsed) return;

    if (mode === 'months') {
      if (monthsSet.size === 0) return;
      const label = getMonthYearLabel(parsed);
      if (!monthsSet.has(label)) return;
    } else {
      if (!isDateInRange(parsed, fromDate, toDate)) return;
    }

    const txId = getCanonicalTransactionId(row, idx);
    if (seen.has(txId)) return;
    seen.add(txId);
    result.push(row);
  });

  return result;
}

/**
 * Partition a single buyer's transactions for a custom [fromMonth/fromYear .. toMonth/toYear] range
 * into unbilled vs. already-billed transactions to prevent duplicate brokerage charges.
 */
export function partitionBuyerPeriodTransactions(params: {
  allTransactions: any[];
  buyerName: string;
  fromMonth: number;
  fromYear: number;
  toMonth: number;
  toYear: number;
  billedTxMap: Map<string, BilledTxReference>;
  commissionType: 'fixed' | 'percentage';
  commissionRate: number;
  fixedRate: number;
}): BuyerCrossCyclePartition {
  const {
    allTransactions,
    buyerName,
    fromMonth,
    fromYear,
    toMonth,
    toYear,
    billedTxMap,
    commissionType,
    commissionRate,
    fixedRate,
  } = params;

  const normTarget = normalizePartyName(buyerName);
  const fromDate = new Date(fromYear, fromMonth - 1, 1, 0, 0, 0, 0);
  const toDate = new Date(toYear, toMonth, 0, 23, 59, 59, 999);
  const seen = new Set<string>();

  let minAvailTotal = Infinity;
  let maxAvailTotal = -Infinity;

  const unbilledRows: any[] = [];
  const alreadyBilledRows: Array<{ row: any; txId: string; billedRef: BilledTxReference }> = [];
  let shopLoc = '';
  let unbilledQty = 0;
  let unbilledBrokerage = 0;
  let totalQty = 0;
  let totalBrokerage = 0;

  allTransactions.forEach((row, idx) => {
    const rowBuyer = normalizePartyName(row['BUYER NAME'] || row['BUYER'] || row['BUYER NAMER'] || row.buyer || '');
    if (rowBuyer !== normTarget) return;

    const rawDate = row['DATE'] ?? row['Date'] ?? row.date;
    const parsed = parseTransactionDate(rawDate);
    if (parsed) {
      const mTotal = parsed.getFullYear() * 12 + parsed.getMonth();
      if (mTotal < minAvailTotal) minAvailTotal = mTotal;
      if (mTotal > maxAvailTotal) maxAvailTotal = mTotal;
    }
    if (!isDateInRange(parsed, fromDate, toDate)) return;

    const txId = getCanonicalTransactionId(row, idx);
    if (seen.has(txId)) return;
    seen.add(txId);

    if (!shopLoc) {
      const loc = cleanDisplayName(
        row['SHOP LOC'] || row['SHOP LOCATION'] || row['PLACE'] || row['LOCATION'] || row['CITY'] || row['ROAD'] || ''
      );
      if (loc) shopLoc = loc;
    }

    const calc = calculateRowBrokerage(row, commissionType, commissionRate, fixedRate);
    totalQty += calc.qty;
    totalBrokerage += calc.commission;

    const billedRef = billedTxMap.get(txId);
    if (billedRef) {
      alreadyBilledRows.push({ row, txId, billedRef });
    } else {
      unbilledRows.push(row);
      unbilledQty += calc.qty;
      unbilledBrokerage += calc.commission;
    }
  });

  let statusLabel = 'No Txns';
  if (unbilledRows.length > 0 && alreadyBilledRows.length === 0) {
    statusLabel = `Unbilled (${unbilledRows.length})`;
  } else if (unbilledRows.length === 0 && alreadyBilledRows.length > 0) {
    const billNos = Array.from(new Set(alreadyBilledRows.map((x) => `#${x.billedRef.billNo}`))).join(', ');
    statusLabel = `Already Billed (${billNos})`;
  } else if (unbilledRows.length > 0 && alreadyBilledRows.length > 0) {
    statusLabel = `${unbilledRows.length} Unbilled / ${alreadyBilledRows.length} Billed`;
  }

  const selStartTotal = fromYear * 12 + (fromMonth - 1);
  const selEndTotal = toYear * 12 + (toMonth - 1);
  const monthsCount = selEndTotal >= selStartTotal ? selEndTotal - selStartTotal + 1 : 0;

  let availableRangeLabel = 'No data';
  let outOfRangeWarning: string | null = null;
  if (minAvailTotal !== Infinity && maxAvailTotal !== -Infinity) {
    const minY = Math.floor(minAvailTotal / 12);
    const minM = (minAvailTotal % 12) + 1;
    const maxY = Math.floor(maxAvailTotal / 12);
    const maxM = (maxAvailTotal % 12) + 1;
    const minStr = `${MONTH_NAMES[minM - 1].slice(0, 3)} ${minY}`;
    const maxStr = `${MONTH_NAMES[maxM - 1].slice(0, 3)} ${maxY}`;
    availableRangeLabel = minAvailTotal === maxAvailTotal ? minStr : `${minStr} – ${maxStr}`;

    if (selEndTotal > maxAvailTotal) {
      outOfRangeWarning = `Extends beyond available data (${maxStr})`;
    } else if (selStartTotal < minAvailTotal) {
      outOfRangeWarning = `Starts before earliest data (${minStr})`;
    }
  } else {
    outOfRangeWarning = 'No source transactions found';
  }

  return {
    buyer: buyerName,
    shopLoc,
    periodLabel: createBillingCyclePeriodLabel(fromYear, fromMonth, toYear, toMonth),
    shortLabel: createBillingCycleShortLabel(fromYear, fromMonth, toYear, toMonth),
    monthsCount,
    unbilledRows,
    alreadyBilledRows,
    unbilledQty: Math.round(unbilledQty * 100) / 100,
    unbilledBrokerage: Math.round(unbilledBrokerage * 100) / 100,
    totalQty: Math.round(totalQty * 100) / 100,
    totalBrokerage: Math.round(totalBrokerage * 100) / 100,
    statusLabel,
    availableRangeLabel,
    outOfRangeWarning,
  };
}

// ── Minimal, dependency-free ZIP (STORE) archive builder ──
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function createZipBlob(files: Array<{ name: string; data: Uint8Array }>): Blob {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  files.forEach((file) => {
    const nameBytes = encoder.encode(file.name);
    const data = file.data;
    const crc = crc32(data);

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, 0, true); // STORE
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, data);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + data.length;
  });

  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralParts, eocd] as BlobPart[], { type: 'application/zip' });
}

export { MONTH_NAMES };
