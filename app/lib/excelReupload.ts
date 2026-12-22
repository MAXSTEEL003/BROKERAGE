import type * as XLSXType from 'xlsx';
import {
  BillingCycle,
  ImportDateFilter,
  ImportModifiedDiff,
  buildTransactionDocId,
  cleanDisplayName,
  computeTransactionFingerprint,
  normalizePartyName,
} from './billingCycles';
import { calculateRowBrokerage, getCanonicalTransactionId } from './buyerLedger';
import {
  formatDisplayDate,
  getMonthYearLabel,
  isDateInCycleRange,
  isDateInRange,
  parseTransactionDate,
} from './dateUtils';

const IMPORT_HEADER_MAP: Record<string, string> = {
  QTY: 'QUANTITY',
  QTLS: 'QUANTITY',
  QUINTALS: 'QUANTITY',
  QUINTAL: 'QUANTITY',
  AMT: 'AMOUNT',
  TOTAL: 'AMOUNT',
  'TOTAL AMOUNT': 'AMOUNT',
  VALUE: 'AMOUNT',
  RATE: 'RATE',
  DATE: 'DATE',
  PLACE: 'SHOP LOC',
  'SHOP LOC': 'SHOP LOC',
  'BUYER NAMER': 'BUYER',
  BUYER: 'BUYER',
  'BUYER NAME': 'BUYER',
};

export interface WorkbookSheetSummary {
  sheetName: string;
  totalRows: number;
  inPeriodRows: number;
  outOfPeriodRows: number;
  invalidDateRows: number;
  detectedMinDate: string | null;
  detectedMaxDate: string | null;
  availableMonths: string[];
  normalizedRows: any[];
}

/**
 * Inspect every worksheet in an Excel workbook independently of sheet names.
 * Detects transaction counts, date ranges, and available months from the DATE column.
 */
export function analyzeWorkbookForCycle(
  workbook: XLSXType.WorkBook,
  activeCycle: BillingCycle,
  sheetToJson: (ws: XLSXType.WorkSheet) => any[]
): WorkbookSheetSummary[] {
  return workbook.SheetNames.map((sheetName) => {
    const ws = workbook.Sheets[sheetName];
    const jsonData: any[] = ws ? sheetToJson(ws) : [];
    const normalizedRows: any[] = [];
    let inPeriodRows = 0;
    let outOfPeriodRows = 0;
    let invalidDateRows = 0;
    let minDate: Date | null = null;
    let maxDate: Date | null = null;
    const monthsMap = new Map<string, number>();

    jsonData.forEach((rawRow) => {
      const normalizedRow: any = {};
      Object.keys(rawRow).forEach((key) => {
        const cleaned = key.trim().toUpperCase();
        const mapped = IMPORT_HEADER_MAP[cleaned] || cleaned;
        if (mapped === 'SHOP LOC' && normalizedRow['SHOP LOC']) return;
        normalizedRow[mapped] = rawRow[key];
      });
      const rawBuyer = normalizedRow['BUYER'] || normalizedRow['BUYER NAMER'] || normalizedRow['BUYER NAME'] || '';
      normalizedRow['BUYER NAME'] = cleanDisplayName(rawBuyer);
      normalizedRow.__sheetName = sheetName;
      normalizedRows.push(normalizedRow);

      const parsedDate = parseTransactionDate(normalizedRow['DATE'] ?? normalizedRow['Date']);
      if (!parsedDate) {
        invalidDateRows++;
        return;
      }
      if (!minDate || parsedDate.getTime() < minDate.getTime()) minDate = parsedDate;
      if (!maxDate || parsedDate.getTime() > maxDate.getTime()) maxDate = parsedDate;

      if (
        isDateInCycleRange(
          parsedDate,
          activeCycle.startYear,
          activeCycle.startMonth,
          activeCycle.endYear,
          activeCycle.endMonth
        )
      ) {
        inPeriodRows++;
        const mLabel = getMonthYearLabel(parsedDate);
        if (mLabel !== 'Unknown Month' && !monthsMap.has(mLabel)) {
          monthsMap.set(mLabel, parsedDate.getFullYear() * 12 + parsedDate.getMonth());
        }
      } else {
        outOfPeriodRows++;
      }
    });

    const availableMonths = Array.from(monthsMap.entries())
      .sort((a, b) => a[1] - b[1])
      .map(([label]) => label);

    return {
      sheetName,
      totalRows: jsonData.length,
      inPeriodRows,
      outOfPeriodRows,
      invalidDateRows,
      detectedMinDate: minDate ? formatDisplayDate(minDate) : null,
      detectedMaxDate: maxDate ? formatDisplayDate(maxDate) : null,
      availableMonths,
      normalizedRows,
    };
  });
}

/**
 * Filter rows from selected worksheets by activeCycle bounds and user's date selection.
 */
export function filterSheetRowsByDateSelection(
  summaries: WorkbookSheetSummary[],
  selectedSheets: string[],
  dateFilter: ImportDateFilter,
  activeCycle: BillingCycle
): {
  validRows: any[];
  outOfPeriodRows: any[];
  invalidDateRows: any[];
  excludedByDateFilterCount: number;
  shopLocMap: { [buyer: string]: string };
  availableMonths: string[];
} {
  const selectedSet = new Set(selectedSheets);
  const validRows: any[] = [];
  const outOfPeriodRows: any[] = [];
  const invalidDateRows: any[] = [];
  let excludedByDateFilterCount = 0;
  const shopLocMap: { [buyer: string]: string } = {};
  const monthsOrder = new Map<string, number>();

  const customFrom = dateFilter.mode === 'custom' && dateFilter.customFrom
    ? parseTransactionDate(dateFilter.customFrom)
    : null;
  const customTo = dateFilter.mode === 'custom' && dateFilter.customTo
    ? parseTransactionDate(dateFilter.customTo)
    : null;
  const selectedMonthsSet = new Set(dateFilter.selectedMonths || []);

  summaries.forEach((summary) => {
    if (!selectedSet.has(summary.sheetName)) return;

    summary.normalizedRows.forEach((row) => {
      const buyer = cleanDisplayName(row['BUYER NAME']);
      const shopLoc = cleanDisplayName(row['SHOP LOC']);
      if (buyer && shopLoc && !shopLocMap[buyer]) {
        shopLocMap[buyer] = shopLoc;
      }

      const parsedDate = parseTransactionDate(row['DATE'] ?? row['Date']);
      if (!parsedDate) {
        invalidDateRows.push(row);
        return;
      }

      const inCycle = isDateInCycleRange(
        parsedDate,
        activeCycle.startYear,
        activeCycle.startMonth,
        activeCycle.endYear,
        activeCycle.endMonth
      );
      if (!inCycle) {
        outOfPeriodRows.push(row);
        return;
      }

      const monthLabel = getMonthYearLabel(parsedDate);
      if (monthLabel !== 'Unknown Month' && !monthsOrder.has(monthLabel)) {
        monthsOrder.set(monthLabel, parsedDate.getFullYear() * 12 + parsedDate.getMonth());
      }

      if (dateFilter.mode === 'months' && selectedMonthsSet.size > 0 && !selectedMonthsSet.has(monthLabel)) {
        excludedByDateFilterCount++;
        return;
      }
      if (dateFilter.mode === 'custom' && !isDateInRange(parsedDate, customFrom, customTo)) {
        excludedByDateFilterCount++;
        return;
      }

      validRows.push(row);
    });
  });

  const availableMonths = Array.from(monthsOrder.entries())
    .sort((a, b) => a[1] - b[1])
    .map(([m]) => m);

  return {
    validRows,
    outOfPeriodRows,
    invalidDateRows,
    excludedByDateFilterCount,
    shopLocMap,
    availableMonths,
  };
}

export interface BilledTransactionRef {
  billId: string;
  billNo: number | string;
  partyName: string;
  side: 'buyer' | 'miller';
}

export interface ReconciledModifiedItem {
  txId: string;
  existingRow: any;
  incomingRow: any;
  mergedRow: any;
  diff: ImportModifiedDiff;
  isBilled: boolean;
  billedRef?: BilledTransactionRef;
}

export interface ReconciledMissingItem {
  txId: string;
  existingRow: any;
  buyer: string;
  miller: string;
  billNo: string;
  date: string;
  quantity: number;
  amount: number;
  brokerage: number;
  isBilled: boolean;
  billedRef?: BilledTransactionRef;
}

export interface ReconciledAmbiguousItem {
  reason: string;
  structuralKey: string;
  existingRows: any[];
  incomingRows: any[];
}

export interface ReconciliationResult {
  datasetId: string;
  originalCount: number;
  updatedCount: number;
  unchangedRows: any[];
  addedRows: any[];
  modifiedItems: ReconciledModifiedItem[];
  missingItems: ReconciledMissingItem[];
  ambiguousItems: ReconciledAmbiguousItem[];
  outOfPeriodCount: number;
  invalidDateCount: number;
  affectedBuyers: string[];
  affectedBills: Array<{
    billId: string;
    billNo: number | string;
    partyName: string;
    brokerageDiff: number;
  }>;
  previousQtyTotal: number;
  updatedQtyTotal: number;
  previousBrokerageTotal: number;
  updatedBrokerageTotal: number;
}

/**
 * Structural identity key excluding mutable numeric fields (QTY, RATE, AMOUNT).
 * Never uses Excel row numbers.
 */
export function computeStructuralMatchKey(row: Record<string, any>): string {
  const dateStr = formatDisplayDate(row['DATE'] ?? row['Date'] ?? row.date ?? '');
  const billNo = cleanDisplayName(row['BILL NO'] ?? row['BILL'] ?? row.billNo ?? '').toLowerCase();
  const buyer = normalizePartyName(row['BUYER NAME'] ?? row['BUYER'] ?? row['BUYER NAMER'] ?? row.buyer ?? '');
  const miller = normalizePartyName(row['MILLER NAME'] ?? row['MILLER'] ?? row.miller ?? '');
  return `${dateStr}|${billNo}|${buyer}|${miller}`;
}

function extractRateValue(row: Record<string, any>): string | number {
  const raw = row['RATE'] ?? row['Rate'] ?? row.rate;
  if (raw === undefined || raw === null || raw === '') return '';
  const num = parseFloat(String(raw));
  return isNaN(num) ? String(raw).trim() : num;
}

function mutableFieldsEqual(a: Record<string, any>, b: Record<string, any>): boolean {
  const calcA = calculateRowBrokerage(a, 'fixed', 0, 1);
  const calcB = calculateRowBrokerage(b, 'fixed', 0, 1);
  if (Math.abs(calcA.qty - calcB.qty) > 0.001) return false;
  if (Math.abs(calcA.amt - calcB.amt) > 0.01) return false;
  if (String(extractRateValue(a)) !== String(extractRateValue(b))) return false;
  const locA = cleanDisplayName(a['SHOP LOC'] ?? a['PLACE'] ?? '').toLowerCase();
  const locB = cleanDisplayName(b['SHOP LOC'] ?? b['PLACE'] ?? '').toLowerCase();
  return locA === locB;
}

/**
 * Reconcile incoming Excel rows against an existing uploaded dataset.
 */
export function reconcileReuploadDataset(params: {
  datasetId: string;
  existingDatasetRows: any[];
  incomingValidRows: any[];
  outOfPeriodCount: number;
  invalidDateCount: number;
  commissionType: 'fixed' | 'percentage';
  commissionRate: number;
  fixedRate: number;
  billedTxIndex: Map<string, BilledTransactionRef>;
}): ReconciliationResult {
  const {
    datasetId,
    existingDatasetRows,
    incomingValidRows,
    outOfPeriodCount,
    invalidDateCount,
    commissionType,
    commissionRate,
    fixedRate,
    billedTxIndex,
  } = params;

  const unchangedRows: any[] = [];
  const addedRows: any[] = [];
  const modifiedItems: ReconciledModifiedItem[] = [];
  const missingItems: ReconciledMissingItem[] = [];
  const ambiguousItems: ReconciledAmbiguousItem[] = [];

  const matchedExistingIds = new Set<string>();
  const matchedIncomingIdx = new Set<number>();

  const existingWithId = existingDatasetRows.map((row, idx) => ({
    row,
    txId: getCanonicalTransactionId(row, idx),
    structKey: computeStructuralMatchKey(row),
    fp: row.__txFingerprint || computeTransactionFingerprint(row),
  }));

  const incomingWithMeta = incomingValidRows.map((row, idx) => ({
    row,
    idx,
    explicitId: cleanDisplayName(row.__txDocId || row['TX_ID'] || row['TRANSACTION ID'] || ''),
    structKey: computeStructuralMatchKey(row),
    fp: row.__txFingerprint || computeTransactionFingerprint(row),
  }));

  const handlePair = (
    ex: (typeof existingWithId)[number],
    inc: (typeof incomingWithMeta)[number]
  ) => {
    matchedExistingIds.add(ex.txId);
    matchedIncomingIdx.add(inc.idx);

    if (mutableFieldsEqual(ex.row, inc.row)) {
      unchangedRows.push(ex.row);
      return;
    }

    const oldCalc = calculateRowBrokerage(ex.row, commissionType, commissionRate, fixedRate);
    const newCalc = calculateRowBrokerage(inc.row, commissionType, commissionRate, fixedRate);
    const billedRef = billedTxIndex.get(ex.txId);
    const brokerageDiff = Math.round((newCalc.commission - oldCalc.commission) * 100) / 100;

    const mergedRow = {
      ...ex.row,
      ...inc.row,
      __txDocId: ex.txId,
      __datasetId: datasetId,
      __txFingerprint: computeTransactionFingerprint(inc.row),
      __rowIndex: ex.row.__rowIndex,
    };

    modifiedItems.push({
      txId: ex.txId,
      existingRow: ex.row,
      incomingRow: inc.row,
      mergedRow,
      isBilled: Boolean(billedRef),
      billedRef,
      diff: {
        txId: ex.txId,
        buyer: cleanDisplayName(inc.row['BUYER NAME'] || ex.row['BUYER NAME']),
        miller: cleanDisplayName(inc.row['MILLER NAME'] || ex.row['MILLER NAME']),
        billNo: cleanDisplayName(inc.row['BILL NO'] || inc.row['BILL'] || ex.row['BILL NO'] || ''),
        date: formatDisplayDate(inc.row['DATE'] ?? ex.row['DATE']),
        oldValues: {
          quantity: oldCalc.qty,
          rate: extractRateValue(ex.row),
          amount: oldCalc.amt,
          brokerage: Math.round(oldCalc.commission * 100) / 100,
        },
        newValues: {
          quantity: newCalc.qty,
          rate: extractRateValue(inc.row),
          amount: newCalc.amt,
          brokerage: Math.round(newCalc.commission * 100) / 100,
        },
        billedImpact: billedRef
          ? { billId: billedRef.billId, billNo: billedRef.billNo, brokerageDiff }
          : undefined,
      },
    });
  };

  // Step 1: Match by explicit permanent transaction ID if present
  const existingById = new Map(existingWithId.map((e) => [e.txId, e]));
  incomingWithMeta.forEach((inc) => {
    if (!inc.explicitId) return;
    const ex = existingById.get(inc.explicitId);
    if (ex && !matchedExistingIds.has(ex.txId)) {
      handlePair(ex, inc);
    }
  });

  // Step 2: Group remaining rows by structural key (date|billNo|buyer|miller)
  const exBuckets = new Map<string, (typeof existingWithId)[number][]>();
  existingWithId.forEach((ex) => {
    if (matchedExistingIds.has(ex.txId)) return;
    if (!exBuckets.has(ex.structKey)) exBuckets.set(ex.structKey, []);
    exBuckets.get(ex.structKey)!.push(ex);
  });

  const incBuckets = new Map<string, (typeof incomingWithMeta)[number][]>();
  incomingWithMeta.forEach((inc) => {
    if (matchedIncomingIdx.has(inc.idx)) return;
    if (!incBuckets.has(inc.structKey)) incBuckets.set(inc.structKey, []);
    incBuckets.get(inc.structKey)!.push(inc);
  });

  exBuckets.forEach((exList, structKey) => {
    const incList = incBuckets.get(structKey) || [];
    if (incList.length === 0) return;

    // Pair exact fingerprint matches first (handles unchanged duplicates safely)
    const remEx: typeof exList = [];
    const usedInc = new Set<number>();

    exList.forEach((ex) => {
      const exactMatch = incList.find((inc) => !usedInc.has(inc.idx) && inc.fp === ex.fp);
      if (exactMatch) {
        usedInc.add(exactMatch.idx);
        handlePair(ex, exactMatch);
      } else {
        remEx.push(ex);
      }
    });

    const remInc = incList.filter((inc) => !usedInc.has(inc.idx));
    if (remEx.length === 1 && remInc.length === 1) {
      handlePair(remEx[0], remInc[0]);
    } else if (remEx.length > 0 && remInc.length > 0) {
      // Multiple ambiguous candidates with the same structural key
      remEx.forEach((e) => matchedExistingIds.add(e.txId));
      remInc.forEach((i) => matchedIncomingIdx.add(i.idx));
      ambiguousItems.push({
        reason: `Multiple rows (${remEx.length} existing, ${remInc.length} incoming) share key "${structKey}"`,
        structuralKey: structKey,
        existingRows: remEx.map((e) => e.row),
        incomingRows: remInc.map((i) => i.row),
      });
    }
  });

  // Step 3: Remaining incoming rows are Newly Added
  const fpCounts = new Map<string, number>();
  existingWithId.forEach((e) => fpCounts.set(e.fp, (fpCounts.get(e.fp) || 0) + 1));

  incomingWithMeta.forEach((inc) => {
    if (matchedIncomingIdx.has(inc.idx)) return;
    const count = fpCounts.get(inc.fp) || 0;
    fpCounts.set(inc.fp, count + 1);
    const newTxId = buildTransactionDocId(inc.fp, count);
    addedRows.push({
      ...inc.row,
      __txDocId: newTxId,
      __datasetId: datasetId,
      __txFingerprint: inc.fp,
    });
  });

  // Step 4: Remaining existing rows are Missing from updated file (preserve, flag for review)
  existingWithId.forEach((ex) => {
    if (matchedExistingIds.has(ex.txId)) return;
    const calc = calculateRowBrokerage(ex.row, commissionType, commissionRate, fixedRate);
    const billedRef = billedTxIndex.get(ex.txId);
    missingItems.push({
      txId: ex.txId,
      existingRow: ex.row,
      buyer: cleanDisplayName(ex.row['BUYER NAME'] || ex.row['BUYER']),
      miller: cleanDisplayName(ex.row['MILLER NAME'] || ex.row['MILLER']),
      billNo: cleanDisplayName(ex.row['BILL NO'] || ex.row['BILL'] || ''),
      date: formatDisplayDate(ex.row['DATE'] ?? ex.row['Date']),
      quantity: calc.qty,
      amount: calc.amt,
      brokerage: Math.round(calc.commission * 100) / 100,
      isBilled: Boolean(billedRef),
      billedRef,
    });
  });

  // Totals & affected entities
  let previousQtyTotal = 0;
  let previousBrokerageTotal = 0;
  existingDatasetRows.forEach((r) => {
    const c = calculateRowBrokerage(r, commissionType, commissionRate, fixedRate);
    previousQtyTotal += c.qty;
    previousBrokerageTotal += c.commission;
  });

  // Updated totals reflect unchanged + added + modified (plus preserved missing rows)
  let updatedQtyTotal = 0;
  let updatedBrokerageTotal = 0;
  [
    ...unchangedRows,
    ...addedRows,
    ...modifiedItems.map((m) => m.mergedRow),
    ...missingItems.map((m) => m.existingRow),
  ].forEach((r) => {
    const c = calculateRowBrokerage(r, commissionType, commissionRate, fixedRate);
    updatedQtyTotal += c.qty;
    updatedBrokerageTotal += c.commission;
  });

  const affectedBuyersSet = new Set<string>();
  addedRows.forEach((r) => {
    const b = cleanDisplayName(r['BUYER NAME']);
    if (b) affectedBuyersSet.add(b);
  });
  modifiedItems.forEach((m) => {
    if (m.diff.buyer) affectedBuyersSet.add(m.diff.buyer);
  });
  missingItems.forEach((m) => {
    if (m.buyer) affectedBuyersSet.add(m.buyer);
  });

  const billImpactMap = new Map<string, { billId: string; billNo: number | string; partyName: string; brokerageDiff: number }>();
  modifiedItems.forEach((m) => {
    if (!m.billedRef) return;
    const prev = billImpactMap.get(m.billedRef.billId) || {
      billId: m.billedRef.billId,
      billNo: m.billedRef.billNo,
      partyName: m.billedRef.partyName,
      brokerageDiff: 0,
    };
    prev.brokerageDiff = Math.round((prev.brokerageDiff + (m.diff.billedImpact?.brokerageDiff || 0)) * 100) / 100;
    billImpactMap.set(m.billedRef.billId, prev);
  });
  missingItems.forEach((m) => {
    if (!m.billedRef) return;
    const prev = billImpactMap.get(m.billedRef.billId) || {
      billId: m.billedRef.billId,
      billNo: m.billedRef.billNo,
      partyName: m.billedRef.partyName,
      brokerageDiff: 0,
    };
    prev.brokerageDiff = Math.round((prev.brokerageDiff - m.brokerage) * 100) / 100;
    billImpactMap.set(m.billedRef.billId, prev);
  });

  return {
    datasetId,
    originalCount: existingDatasetRows.length,
    updatedCount: incomingValidRows.length,
    unchangedRows,
    addedRows,
    modifiedItems,
    missingItems,
    ambiguousItems,
    outOfPeriodCount,
    invalidDateCount,
    affectedBuyers: Array.from(affectedBuyersSet).sort(),
    affectedBills: Array.from(billImpactMap.values()),
    previousQtyTotal: Math.round(previousQtyTotal * 100) / 100,
    updatedQtyTotal: Math.round(updatedQtyTotal * 100) / 100,
    previousBrokerageTotal: Math.round(previousBrokerageTotal * 100) / 100,
    updatedBrokerageTotal: Math.round(updatedBrokerageTotal * 100) / 100,
  };
}

/**
 * Apply reconciliation to the cycle's transaction list without touching other datasets
 * and without auto-deleting missing rows.
 */
export function applyReconciliationToCycleRows(
  allCycleRows: any[],
  datasetId: string,
  recon: ReconciliationResult
): {
  nextAllCycleRows: any[];
  nextDatasetRows: any[];
  rowsToUpsert: any[];
  rowIdsToDelete: string[];
} {
  const modifiedById = new Map(recon.modifiedItems.map((m) => [m.txId, m.mergedRow]));
  const missingById = new Map(recon.missingItems.map((m) => [m.txId, m]));

  const otherRows: any[] = [];
  const nextDatasetRows: any[] = [];
  const rowsToUpsert: any[] = [];
  const rowIdsToDelete: string[] = [];

  allCycleRows.forEach((row, idx) => {
    if (row.__datasetId !== datasetId) {
      otherRows.push(row);
      return;
    }
    const txId = getCanonicalTransactionId(row, idx);
    const mod = modifiedById.get(txId);
    if (mod) {
      nextDatasetRows.push(mod);
      rowsToUpsert.push(mod);
      return;
    }
    const missing = missingById.get(txId);
    if (missing) {
      if (missing.isBilled) {
        // Protect finalized bills: preserve billed transactions and flag for review
        const preserved = { ...missing.existingRow, __missingInLatestReupload: true };
        nextDatasetRows.push(preserved);
        rowsToUpsert.push(preserved);
      } else {
        // Unbilled transaction excluded by corrected worksheet/date selection -> remove from active dataset
        rowIdsToDelete.push(txId);
      }
      return;
    }
    nextDatasetRows.push(row);
  });

  recon.addedRows.forEach((added) => {
    nextDatasetRows.push(added);
    rowsToUpsert.push(added);
  });

  return {
    nextAllCycleRows: [...otherRows, ...nextDatasetRows],
    nextDatasetRows,
    rowsToUpsert,
    rowIdsToDelete,
  };
}
