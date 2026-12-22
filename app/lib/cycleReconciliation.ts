import {
  BillingCycle,
  CycleCollectionEntriesData,
  GeneratedBillRecord,
  HISTORICAL_CYCLE_ID,
  NEW_CYCLE_ID,
  ALT_AUG_NOV_CYCLE_ID,
  canonicalBuyerLookupKey,
  encodeFirestoreDocId,
  getCycleStorageKey,
  normalizePartyName,
} from './billingCycles';
import { parseTransactionDate } from './dateUtils';
import {
  collection,
  deleteField,
  doc,
  Firestore,
  getDoc,
  getDocs,
  runTransaction,
  setDoc,
} from 'firebase/firestore';
import {
  ALL_PERIODS_KEY,
  CycleBuyerEntryDoc,
  db,
  fetchLegacyCollectionMasterEntries,
  makeReceivedAmountMapKey,
  parseReceivedAmountMapKey,
  sanitizeFirestorePayload,
} from './firebase';
import {
  clearCycleCollectionLocalCache,
  resumeCycleCollectionWrites,
  suspendCycleCollectionWrites,
} from './collectionPersistence';

export interface CycleInventorySnapshot {
  cycleId: string;
  cycleExists: boolean;
  transactionCount: number;
  augToNovTransactionCount: number;
  decemberTransactionCount: number;
  collectionEntryCount: number;
  totalReceivedAmount: number;
  remarksCount: number;
  customBillNosCount: number;
  paidTillCount: number;
  generatedBillCount: number;
  importHistoryCount: number;
  hasCalculationSettings: boolean;
  buyerLedgerRefCount: number;
  hasIdbCache: boolean;
  hasLocalStorageCache: boolean;
}

export interface CycleReconciliationReport {
  generatedAt: string;
  originalCycleId: string;
  alternateCycleId: string;
  original: CycleInventorySnapshot;
  alternate: CycleInventorySnapshot;
  hasConflict: boolean;
  decemberTransactionsPreserved: number;
  recommendedAction:
    | 'preserve_original_id'
    | 'reconcile_before_merge'
    | 'no_data_yet';
  notes: string[];
}

export interface CycleInspectionInput {
  cycleId: string;
  cycleMeta?: BillingCycle | null;
  transactions: any[];
  collectionEntries: CycleCollectionEntriesData;
  generatedBills: Record<string, GeneratedBillRecord>;
  hasCalculationSettings?: boolean;
  buyerLedgerRefCount?: number;
  hasIdbCache?: boolean;
  hasLocalStorageCache?: boolean;
}

export function buildCycleInventorySnapshot(input: CycleInspectionInput): CycleInventorySnapshot {
  let augToNovTransactionCount = 0;
  let decemberTransactionCount = 0;

  input.transactions.forEach((row) => {
    const rawDate = row?.['DATE'] || row?.['Date'] || row?.date;
    const d = parseTransactionDate(rawDate);
    if (!d) return;
    if (d.getFullYear() === 2026) {
      const m = d.getMonth() + 1;
      if (m >= 8 && m <= 11) augToNovTransactionCount++;
      else if (m === 12) decemberTransactionCount++;
    }
  });

  const buyersSet = new Set<string>();
  Object.keys(input.collectionEntries.paymentStatusMap || {}).forEach((b) => buyersSet.add(normalizePartyName(b)));
  Object.keys(input.collectionEntries.remarksMap || {}).forEach((b) => buyersSet.add(normalizePartyName(b)));
  Object.keys(input.collectionEntries.customBillNosMap || {}).forEach((b) => buyersSet.add(normalizePartyName(b)));
  Object.keys(input.collectionEntries.paidTillMonthMap || {}).forEach((b) => buyersSet.add(normalizePartyName(b)));
  Object.keys(input.collectionEntries.paymentModeMap || {}).forEach((b) => buyersSet.add(normalizePartyName(b)));

  let totalReceivedAmount = 0;
  Object.entries(input.collectionEntries.receivedAmountMap || {}).forEach(([k, v]) => {
    const buyerPart = k.split('::')[0] || k;
    buyersSet.add(normalizePartyName(buyerPart));
    const num = parseFloat(v);
    if (!isNaN(num)) totalReceivedAmount += num;
  });

  return {
    cycleId: input.cycleId,
    cycleExists: Boolean(input.cycleMeta),
    transactionCount: input.transactions.length,
    augToNovTransactionCount,
    decemberTransactionCount,
    collectionEntryCount: buyersSet.size,
    totalReceivedAmount: Math.round(totalReceivedAmount * 100) / 100,
    remarksCount: Object.values(input.collectionEntries.remarksMap || {}).filter((v) => Boolean(v?.trim())).length,
    customBillNosCount: Object.values(input.collectionEntries.customBillNosMap || {}).filter((v) => Boolean(v?.trim())).length,
    paidTillCount: Object.values(input.collectionEntries.paidTillMonthMap || {}).filter((v) => Boolean(v && v !== 'None')).length,
    generatedBillCount: Object.keys(input.generatedBills || {}).length,
    importHistoryCount: input.cycleMeta?.importHistory?.length || 0,
    hasCalculationSettings: Boolean(input.hasCalculationSettings),
    buyerLedgerRefCount: input.buyerLedgerRefCount || 0,
    hasIdbCache: Boolean(input.hasIdbCache),
    hasLocalStorageCache: Boolean(input.hasLocalStorageCache),
  };
}

function hasAnyCycleData(snap: CycleInventorySnapshot): boolean {
  return (
    snap.transactionCount > 0 ||
    snap.collectionEntryCount > 0 ||
    snap.generatedBillCount > 0 ||
    snap.importHistoryCount > 0 ||
    snap.buyerLedgerRefCount > 0
  );
}

/**
 * Non-destructive reconciliation report comparing original `2026-08_2026-12`
 * and alternate `2026-08_2026-11` without mutating or deleting any records.
 */
export function generateCycleReconciliationReport(
  originalInput: CycleInspectionInput,
  alternateInput: CycleInspectionInput
): CycleReconciliationReport {
  const original = buildCycleInventorySnapshot(originalInput);
  const alternate = buildCycleInventorySnapshot(alternateInput);
  const origHasData = hasAnyCycleData(original);
  const altHasData = hasAnyCycleData(alternate);
  const hasConflict = origHasData && altHasData;

  const notes: string[] = [];
  if (original.decemberTransactionCount > 0) {
    notes.push(
      `${original.decemberTransactionCount} December 2026 transaction(s) in ${original.cycleId} are preserved in storage and excluded from August–November 2026 reports.`
    );
  }
  if (hasConflict) {
    notes.push(
      `Both ${NEW_CYCLE_ID} and ${ALT_AUG_NOV_CYCLE_ID} contain data. Review this report before merging or migrating.`
    );
  } else if (origHasData) {
    notes.push(
      `Original cycle ID ${NEW_CYCLE_ID} is preserved with August–November 2026 display period; no migration required.`
    );
  } else if (altHasData) {
    notes.push(
      `Only ${ALT_AUG_NOV_CYCLE_ID} contains data; preserved non-destructively.`
    );
  } else {
    notes.push('Neither cycle contains transactions or collection records yet.');
  }

  return {
    generatedAt: new Date().toISOString(),
    originalCycleId: original.cycleId,
    alternateCycleId: alternate.cycleId,
    original,
    alternate,
    hasConflict,
    decemberTransactionsPreserved: original.decemberTransactionCount + alternate.decemberTransactionCount,
    recommendedAction: hasConflict
      ? 'reconcile_before_merge'
      : origHasData || altHasData
        ? 'preserve_original_id'
        : 'no_data_yet',
    notes,
  };
}

export function checkCycleLocalStoragePresence(cycleId: string): {
  hasLocalStorageCache: boolean;
  hasCalculationSettings: boolean;
} {
  if (typeof window === 'undefined') {
    return { hasLocalStorageCache: false, hasCalculationSettings: false };
  }
  const hasSettings = Boolean(localStorage.getItem(getCycleStorageKey(cycleId, 'settings')));
  const keys = [
    'transactions',
    'generatedBills',
    'collection_paymentStatusMap',
    'collection_receivedAmountMap',
    'collection_remarksMap',
    'collection_customBillNosMap',
    'collection_paymentModeMap',
    'collection_paidTillMonthMap',
  ];
  const hasAny = hasSettings || keys.some((k) => {
    const val = localStorage.getItem(getCycleStorageKey(cycleId, k));
    return Boolean(val && val !== '{}' && val !== '[]');
  });
  return { hasLocalStorageCache: hasAny, hasCalculationSettings: hasSettings };
}

export type BuyerReconciliationClassification =
  | 'Correct'
  | 'Missing payment'
  | 'Duplicate payment'
  | 'Cross-cycle contamination'
  | 'Buyer identity mismatch'
  | 'Conflicting records';

export interface BuyerReconciliationRow {
  buyerName: string;
  permanentBuyerId: string;
  legacyReceivedAmount: number;
  aprJulReceivedAmount: number;
  augNovReceivedAmount: number;
  jointViewReceivedAmount: number;
  expectedReceivedAmount: number;
  duplicateAmount: number;
  missingAmount: number;
  sourceDocumentIds: string[];
  identifiedRootCause: string;
  classification: BuyerReconciliationClassification;
}

export interface BuyerWiseReconciliationSummary {
  rows: BuyerReconciliationRow[];
  totalLegacyReceived: number;
  totalAprJulReceived: number;
  totalAugNovReceived: number;
  totalJointViewReceived: number;
  totalDuplicatedAmount: number;
  totalMissingAmount: number;
}

function sumReceivedMapByCanonicalBuyer(
  receivedMap: Record<string, string>
): Map<string, { buyerName: string; total: number; rawKeys: string[]; docIds: Set<string> }> {
  const result = new Map<string, { buyerName: string; total: number; rawKeys: string[]; docIds: Set<string> }>();
  const perBuyerPeriod = new Map<string, { buyerName: string; canonicalBuyer: string; periodKey: string; val: number; rawKey: string }>();

  Object.entries(receivedMap || {}).forEach(([mapKey, rawVal]) => {
    const sepIdx = mapKey.indexOf('::');
    const buyer = sepIdx === -1 ? mapKey : mapKey.slice(0, sepIdx);
    const periodKey = sepIdx === -1 ? 'all_periods' : mapKey.slice(sepIdx + 2);
    const canonicalBuyer = canonicalBuyerLookupKey(buyer);
    if (!canonicalBuyer) return;
    const num = parseFloat(String(rawVal)) || 0;
    const dedupeKey = `${canonicalBuyer}::${periodKey}`;
    const existing = perBuyerPeriod.get(dedupeKey);
    if (!existing || num > existing.val) {
      perBuyerPeriod.set(dedupeKey, { buyerName: buyer, canonicalBuyer, periodKey, val: num, rawKey: mapKey });
    }
  });

  // Group all entries per buyer (preferring all_periods / __all__ if present, otherwise summing month:: entries)
  const byBuyer = new Map<string, Array<{ buyerName: string; periodKey: string; val: number; rawKey: string }>>();
  perBuyerPeriod.forEach((entry) => {
    if (!byBuyer.has(entry.canonicalBuyer)) byBuyer.set(entry.canonicalBuyer, []);
    byBuyer.get(entry.canonicalBuyer)!.push(entry);
  });

  byBuyer.forEach((entries, canonicalBuyer) => {
    const allPeriodsEntry = entries.find((e) => e.periodKey === 'all_periods' || e.periodKey === '__all__');
    const total = allPeriodsEntry && allPeriodsEntry.val > 0
      ? allPeriodsEntry.val
      : entries
          .filter((e) => e.periodKey.startsWith('month::'))
          .reduce((acc, e) => acc + e.val, 0);

    const docIds = new Set<string>(entries.map((e) => encodeFirestoreDocId(normalizePartyName(e.buyerName))));
    result.set(canonicalBuyer, {
      buyerName: entries[0].buyerName,
      total: Math.round(total * 100) / 100,
      rawKeys: entries.map((e) => e.rawKey),
      docIds,
    });
  });

  return result;
}

/**
 * Produces a non-destructive buyer-wise reconciliation table across legacy,
 * April-July, August-November, and Joint View collection records.
 */
export function reconcileBuyerCollections(params: {
  legacyReceivedMap: Record<string, string | number>;
  aprJulEntries: CycleCollectionEntriesData;
  augNovEntries: CycleCollectionEntriesData;
}): BuyerWiseReconciliationSummary {
  const legacyStringMap: Record<string, string> = {};
  Object.entries(params.legacyReceivedMap || {}).forEach(([k, v]) => {
    legacyStringMap[k] = String(v ?? '');
  });

  const legacyByBuyer = sumReceivedMapByCanonicalBuyer(legacyStringMap);
  const aprJulByBuyer = sumReceivedMapByCanonicalBuyer(params.aprJulEntries.receivedAmountMap || {});
  const augNovByBuyer = sumReceivedMapByCanonicalBuyer(params.augNovEntries.receivedAmountMap || {});

  const allKeys = new Set<string>([
    ...legacyByBuyer.keys(),
    ...aprJulByBuyer.keys(),
    ...augNovByBuyer.keys(),
  ]);

  const rows: BuyerReconciliationRow[] = [];
  let totalLegacyReceived = 0;
  let totalAprJulReceived = 0;
  let totalAugNovReceived = 0;
  let totalJointViewReceived = 0;
  let totalDuplicatedAmount = 0;
  let totalMissingAmount = 0;

  Array.from(allKeys).sort().forEach((canonKey) => {
    const leg = legacyByBuyer.get(canonKey);
    const apr = aprJulByBuyer.get(canonKey);
    const aug = augNovByBuyer.get(canonKey);

    const buyerName = apr?.buyerName || leg?.buyerName || aug?.buyerName || canonKey;
    const permanentBuyerId = encodeFirestoreDocId(normalizePartyName(buyerName));

    const legacyAmt = leg?.total || 0;
    const aprAmt = apr?.total || 0;
    const augAmt = aug?.total || 0;
    const jointAmt = Math.round((aprAmt + augAmt) * 100) / 100;
    const expectedAmt = Math.max(legacyAmt, aprAmt);

    let duplicateAmount = 0;
    let missingAmount = 0;
    let identifiedRootCause = 'Matched across legacy and April–July records';
    let classification: BuyerReconciliationClassification = 'Correct';

    const docIds = new Set<string>([
      ...(leg?.docIds || []),
      ...(apr?.docIds || []),
      ...(aug?.docIds || []),
    ]);

    if (augAmt > 0 && Math.abs(augAmt - aprAmt) < 0.01 && aprAmt > 0) {
      duplicateAmount = augAmt;
      classification = 'Cross-cycle contamination';
      identifiedRootCause = 'April–July received amount copied into August–November cycle';
    } else if (jointAmt > expectedAmt + 0.01 && augAmt === 0) {
      duplicateAmount = Math.round((jointAmt - expectedAmt) * 100) / 100;
      classification = 'Duplicate payment';
      identifiedRootCause = 'Duplicate variant or double-counted payment in cycle';
    } else if (legacyAmt > aprAmt + 0.01) {
      missingAmount = Math.round((legacyAmt - aprAmt) * 100) / 100;
      classification = docIds.size > 1 ? 'Buyer identity mismatch' : 'Missing payment';
      identifiedRootCause = docIds.size > 1
        ? 'Multiple buyer name/ID variants caused lookup miss'
        : 'Legacy received amount missing from April–July collection entries';
    } else if (augAmt > 0 && aprAmt === 0 && legacyAmt === 0) {
      classification = 'Correct';
      identifiedRootCause = 'Legitimate August–November collection';
    }

    totalLegacyReceived += legacyAmt;
    totalAprJulReceived += aprAmt;
    totalAugNovReceived += augAmt;
    totalJointViewReceived += jointAmt;
    totalDuplicatedAmount += duplicateAmount;
    totalMissingAmount += missingAmount;

    rows.push({
      buyerName,
      permanentBuyerId,
      legacyReceivedAmount: legacyAmt,
      aprJulReceivedAmount: aprAmt,
      augNovReceivedAmount: augAmt,
      jointViewReceivedAmount: jointAmt,
      expectedReceivedAmount: expectedAmt,
      duplicateAmount,
      missingAmount,
      sourceDocumentIds: Array.from(docIds),
      identifiedRootCause,
      classification,
    });
  });

  return {
    rows,
    totalLegacyReceived: Math.round(totalLegacyReceived * 100) / 100,
    totalAprJulReceived: Math.round(totalAprJulReceived * 100) / 100,
    totalAugNovReceived: Math.round(totalAugNovReceived * 100) / 100,
    totalJointViewReceived: Math.round(totalJointViewReceived * 100) / 100,
    totalDuplicatedAmount: Math.round(totalDuplicatedAmount * 100) / 100,
    totalMissingAmount: Math.round(totalMissingAmount * 100) / 100,
  };
}

export interface LegacyFieldConflict {
  buyerOrKey: string;
  field: string;
  nestedValue: string | number;
  dottedValue: string | number;
}

export interface RecoveryCorrectionItem {
  buyerName: string;
  permanentBuyerId: string;
  cycleId: string;
  existingReceivedAmount: number;
  correctReceivedAmount: number;
  difference: number;
  affectedFields: string[];
  affectedFirestorePath: string;
  proposedCorrection: string;
  docId: string;
  expectedUpdatedAt?: string | null;
  clearCustomBillNo?: boolean;
  restoredEntry?: CycleBuyerEntryDoc;
}

export type AuditProgressStage =
  | 'loading_collections'
  | 'inspecting_ledgers'
  | 'comparing_payments'
  | 'preparing_report'
  | 'completed'
  | 'cancelled';

export interface AuditProgressUpdate {
  stage: AuditProgressStage;
  message: string;
  completed: number;
  total: number;
  elapsedMs: number;
}

export interface AuditPerformanceMetrics {
  totalDurationMs: number;
  collectionFetchMs: number;
  ledgerFetchMs: number;
  calculationMs: number;
  firestoreQueryCount: number;
  uniqueBuyerCount: number;
  failedLedgerReads: number;
}

export interface CycleRecoveryDryRunPlan {
  generatedAt: string;
  legacyBuyerCount: number;
  legacyTotalReceived: number;
  aprJulExistingTotal: number;
  aprJulExpectedTotal: number;
  augNovExistingTotal: number;
  augNovExpectedTotal: number;
  conflicts: LegacyFieldConflict[];
  ledgerContaminatedCredits: Array<{ buyerId: string; entryId: string; billingCycleId: string; credit: number; particulars: string }>;
  corrections: RecoveryCorrectionItem[];
  isIncompleteAudit?: boolean;
  failedLedgerBuyerIds?: string[];
  auditMetrics?: AuditPerformanceMetrics;
  backupSnapshot: {
    legacyData: Record<string, any> | null;
    aprJulDocs: Array<{ id: string; data: CycleBuyerEntryDoc }>;
    augDecDocs: Array<{ id: string; data: CycleBuyerEntryDoc }>;
    augNovDocs: Array<{ id: string; data: CycleBuyerEntryDoc }>;
    buyerLedgerDocs?: Array<{ buyerId: string; entries: any[] }>;
  };
}

const MONTH_KEY_RE = /^(.+?)_([A-Za-z]+ \d{4})$/;

function extractDocReceivedTotal(docData: CycleBuyerEntryDoc): number {
  if (!docData?.receivedAmountByPeriod) return 0;
  const entries = Object.entries(docData.receivedAmountByPeriod);
  const allEntry = entries.find(([k]) => k === ALL_PERIODS_KEY || k === '__all__');
  if (allEntry) {
    const n = parseFloat(String(allEntry[1])) || 0;
    if (n > 0) return Math.round(n * 100) / 100;
  }
  const monthSum = entries
    .filter(([k]) => k.startsWith('month::'))
    .reduce((sum, [, v]) => sum + (parseFloat(String(v)) || 0), 0);
  return Math.round(monthSum * 100) / 100;
}

/**
 * Pure, non-destructive dry-run builder for restoring April-July 2026
 * from legacy collection_master_entries and clearing contaminated payment
 * fields from August cycle IDs (2026-08_2026-12 and 2026-08_2026-11).
 */
export function buildCycleRecoveryPlan(params: {
  legacyData: (Record<string, any> & {
    paymentStatusMap?: Record<string, 'Received' | 'Not Received'>;
    customBillNosMap?: Record<string, string>;
    remarksMap?: Record<string, string>;
    receivedAmountMap?: Record<string, string>;
    paymentModeMap?: Record<string, 'CHQEE' | 'CASH'>;
    paidTillMonthMap?: Record<string, string>;
    updatedAt?: string;
  }) | null;
  aprJulDocs: Array<{ id: string; data: CycleBuyerEntryDoc }>;
  augDecDocs: Array<{ id: string; data: CycleBuyerEntryDoc }>;
  augNovDocs: Array<{ id: string; data: CycleBuyerEntryDoc }>;
  buyerLedgerDocs?: Array<{ buyerId: string; entries: any[] }>;
}): CycleRecoveryDryRunPlan {
  const corrections: RecoveryCorrectionItem[] = [];
  const conflicts: LegacyFieldConflict[] = [];
  const ledgerContaminatedCredits: Array<{ buyerId: string; entryId: string; billingCycleId: string; credit: number; particulars: string }> = [];
  const nowIso = new Date().toISOString();

  // Detect conflicting nested vs literal dotted fields in legacyData
  const legacy = params.legacyData;
  const conflictedCanonKeys = new Set<string>();
  if (legacy) {
    const nestedRecv = legacy.receivedAmountMap || {};
    Object.keys(legacy).forEach((topKey) => {
      if (topKey.startsWith('receivedAmountMap.')) {
        const subKey = topKey.slice('receivedAmountMap.'.length);
        const dottedVal = legacy[topKey];
        const nestedVal = nestedRecv[subKey];
        if (
          nestedVal !== undefined &&
          dottedVal !== undefined &&
          Math.abs((parseFloat(String(nestedVal)) || 0) - (parseFloat(String(dottedVal)) || 0)) > 0.01
        ) {
          conflicts.push({
            buyerOrKey: subKey,
            field: 'receivedAmountMap',
            nestedValue: nestedVal,
            dottedValue: dottedVal,
          });
          conflictedCanonKeys.add(canonicalBuyerLookupKey(subKey.replace(MONTH_KEY_RE, '$1')));
        }
      }
    });
  }

  // 1. Build expected April-July entries from legacyData
  const expectedByCanon = new Map<string, CycleBuyerEntryDoc>();
  if (legacy) {
    const ensure = (rawBuyer: string): CycleBuyerEntryDoc => {
      const ck = canonicalBuyerLookupKey(rawBuyer);
      let entry = expectedByCanon.get(ck);
      if (!entry) {
        entry = {
          buyer: rawBuyer,
          migratedFromLegacy: true,
          updatedAt: legacy.updatedAt || nowIso,
        };
        expectedByCanon.set(ck, entry);
      }
      return entry;
    };

    Object.entries(legacy.paymentStatusMap || {}).forEach(([b, v]) => { ensure(b).paymentStatus = v; });
    Object.entries(legacy.customBillNosMap || {}).forEach(([b, v]) => { ensure(b).customBillNo = v; });
    Object.entries(legacy.remarksMap || {}).forEach(([b, v]) => { ensure(b).remark = v; });
    Object.entries(legacy.paymentModeMap || {}).forEach(([b, v]) => { ensure(b).paymentMode = v; });
    Object.entries(legacy.paidTillMonthMap || {}).forEach(([b, v]) => { ensure(b).paidTillMonth = v; });
    Object.entries(legacy.receivedAmountMap || {}).forEach(([key, val]) => {
      const m = key.match(MONTH_KEY_RE);
      if (m) {
        const entry = ensure(m[1]);
        if (!entry.receivedAmountByPeriod) entry.receivedAmountByPeriod = {};
        entry.receivedAmountByPeriod[`month::${m[2]}`] = String(val);
      } else {
        const entry = ensure(key);
        if (!entry.receivedAmountByPeriod) entry.receivedAmountByPeriod = {};
        entry.receivedAmountByPeriod[ALL_PERIODS_KEY] = String(val);
      }
    });
  }

  let legacyTotalReceived = 0;
  expectedByCanon.forEach((entry) => {
    legacyTotalReceived += extractDocReceivedTotal(entry);
  });

  // Index existing April-July docs by canonical key
  const existingAprByCanon = new Map<string, Array<{ id: string; data: CycleBuyerEntryDoc }>>();
  let aprJulExistingTotal = 0;
  params.aprJulDocs.forEach((d) => {
    const amt = extractDocReceivedTotal(d.data);
    aprJulExistingTotal += amt;
    const ck = canonicalBuyerLookupKey(d.data.buyer || d.id);
    if (!existingAprByCanon.has(ck)) existingAprByCanon.set(ck, []);
    existingAprByCanon.get(ck)!.push(d);
  });

  expectedByCanon.forEach((expectedEntry, ck) => {
    if (conflictedCanonKeys.has(ck)) return; // Never auto-correct conflicting records
    const expectedAmt = extractDocReceivedTotal(expectedEntry);
    const existingList = existingAprByCanon.get(ck) || [];
    const existingAmt = existingList.reduce((s, d) => s + extractDocReceivedTotal(d.data), 0);
    const docId = encodeFirestoreDocId(expectedEntry.buyer);
    const diff = Math.round((expectedAmt - existingAmt) * 100) / 100;

    if (existingList.length === 0 || Math.abs(diff) > 0.01 || existingList.length > 1) {
      corrections.push({
        buyerName: expectedEntry.buyer,
        permanentBuyerId: encodeFirestoreDocId(normalizePartyName(expectedEntry.buyer)),
        cycleId: HISTORICAL_CYCLE_ID,
        existingReceivedAmount: Math.round(existingAmt * 100) / 100,
        correctReceivedAmount: expectedAmt,
        difference: diff,
        affectedFields: ['receivedAmountByPeriod', 'paymentStatus', 'remark', 'paymentMode', 'paidTillMonth'],
        affectedFirestorePath: `billing_cycles/${HISTORICAL_CYCLE_ID}/collection_entries/${docId}`,
        proposedCorrection:
          existingList.length === 0
            ? 'Restore missing April–July buyer collection entry from legacy backup'
            : existingList.length > 1
              ? 'Consolidate duplicate buyer variants and restore exact April–July received amount'
              : 'Restore April–July received amount to match legacy backup',
        docId,
        expectedUpdatedAt: existingList[0]?.data?.updatedAt || null,
        restoredEntry: expectedEntry,
      });
    }
  });

  // 2. Check both August cycle IDs for contaminated payment values (expected: ₹0.00)
  let augNovExistingTotal = 0;
  const inspectAugCycle = (cycleId: string, docs: Array<{ id: string; data: CycleBuyerEntryDoc }>) => {
    docs.forEach((d) => {
      const existingAmt = extractDocReceivedTotal(d.data);
      augNovExistingTotal += existingAmt;
      const ck = canonicalBuyerLookupKey(d.data.buyer || d.id);
      const aprCustomBill = existingAprByCanon.get(ck)?.[0]?.data?.customBillNo;
      const isCopiedBillNo = Boolean(d.data.customBillNo && aprCustomBill && d.data.customBillNo === aprCustomBill);

      const affectedFields: string[] = [];
      const hasRecvKeys = Boolean(
        d.data.receivedAmountByPeriod && Object.keys(d.data.receivedAmountByPeriod).length > 0
      );
      if (existingAmt > 0 || hasRecvKeys) affectedFields.push('receivedAmountByPeriod');
      if (d.data.paymentStatus === 'Received') affectedFields.push('paymentStatus');
      if (d.data.remark && d.data.remark.trim()) affectedFields.push('remark');
      if (d.data.paidTillMonth && d.data.paidTillMonth !== 'None') affectedFields.push('paidTillMonth');
      if (d.data.paymentMode) affectedFields.push('paymentMode');
      if (d.data.lastPaymentAt) affectedFields.push('lastPaymentAt');
      if (isCopiedBillNo) affectedFields.push('customBillNo');

      if (affectedFields.length > 0) {
        corrections.push({
          buyerName: d.data.buyer || d.id,
          permanentBuyerId: encodeFirestoreDocId(normalizePartyName(d.data.buyer || d.id)),
          cycleId,
          existingReceivedAmount: existingAmt,
          correctReceivedAmount: 0,
          difference: Math.round(-existingAmt * 100) / 100,
          affectedFields,
          affectedFirestorePath: `billing_cycles/${cycleId}/collection_entries/${d.id}`,
          proposedCorrection:
            `Clear contaminated fields (${affectedFields.join(', ')}) while preserving cycle, transactions, bills, and policies`,
          docId: d.id,
          expectedUpdatedAt: d.data.updatedAt || null,
          clearCustomBillNo: isCopiedBillNo,
        });
      }
    });
  };

  inspectAugCycle(NEW_CYCLE_ID, params.augDecDocs);
  inspectAugCycle(ALT_AUG_NOV_CYCLE_ID, params.augNovDocs);

  // 3. Inspect buyer ledger entries for August-November contaminated credits
  (params.buyerLedgerDocs || []).forEach(({ buyerId, entries }) => {
    entries.forEach((e) => {
      if (
        (e.billingCycleId === NEW_CYCLE_ID || e.billingCycleId === ALT_AUG_NOV_CYCLE_ID) &&
        (Number(e.credit) || 0) > 0
      ) {
        ledgerContaminatedCredits.push({
          buyerId,
          entryId: e.id || '',
          billingCycleId: e.billingCycleId,
          credit: Number(e.credit) || 0,
          particulars: e.particulars || '',
        });
      }
    });
  });

  return {
    generatedAt: nowIso,
    legacyBuyerCount: expectedByCanon.size,
    legacyTotalReceived: Math.round(legacyTotalReceived * 100) / 100,
    aprJulExistingTotal: Math.round(aprJulExistingTotal * 100) / 100,
    aprJulExpectedTotal: Math.round(legacyTotalReceived * 100) / 100,
    augNovExistingTotal: Math.round(augNovExistingTotal * 100) / 100,
    augNovExpectedTotal: 0,
    conflicts,
    ledgerContaminatedCredits,
    corrections,
    backupSnapshot: {
      legacyData: params.legacyData,
      aprJulDocs: params.aprJulDocs,
      augDecDocs: params.augDecDocs,
      augNovDocs: params.augNovDocs,
      buyerLedgerDocs: params.buyerLedgerDocs,
    },
  };
}

/**
 * Bounded-concurrency async worker pool for Firestore subcollection reads.
 */
export async function runWithBoundedConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));

  const runWorker = async () => {
    while (nextIndex < items.length) {
      if (signal?.aborted) {
        throw new DOMException('Audit cancelled by user.', 'AbortError');
      }
      const current = nextIndex++;
      results[current] = await worker(items[current], current);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

/**
 * Read-only Firestore dry-run fetch for the recovery plan with bounded concurrency,
 * progress reporting, cancellation support, and strict error detection.
 */
export async function fetchCycleRecoveryDryRun(options?: {
  concurrency?: number;
  signal?: AbortSignal;
  onProgress?: (update: AuditProgressUpdate) => void;
}): Promise<CycleRecoveryDryRunPlan> {
  if (!db) {
    throw new Error('Firebase Firestore is not configured.');
  }
  const firestore = db;
  const startedAt = performance.now();
  const concurrency = options?.concurrency ?? 10;
  const signal = options?.signal;
  const emit = (stage: AuditProgressStage, message: string, completed = 0, total = 0) => {
    options?.onProgress?.({
      stage,
      message,
      completed,
      total,
      elapsedMs: Math.round(performance.now() - startedAt),
    });
  };

  if (signal?.aborted) {
    emit('cancelled', 'Audit cancelled.');
    throw new DOMException('Audit cancelled by user.', 'AbortError');
  }

  emit('loading_collections', 'Loading collection records...');
  const colStart = performance.now();
  const [legacyData, aprSnap, augDecSnap, augNovSnap] = await Promise.all([
    fetchLegacyCollectionMasterEntries(),
    getDocs(collection(firestore, 'billing_cycles', HISTORICAL_CYCLE_ID, 'collection_entries')),
    getDocs(collection(firestore, 'billing_cycles', NEW_CYCLE_ID, 'collection_entries')),
    getDocs(collection(firestore, 'billing_cycles', ALT_AUG_NOV_CYCLE_ID, 'collection_entries')),
  ]);
  const collectionFetchMs = Math.round(performance.now() - colStart);

  if (signal?.aborted) {
    emit('cancelled', 'Audit cancelled.');
    throw new DOMException('Audit cancelled by user.', 'AbortError');
  }

  const toList = (snap: typeof aprSnap) => {
    const out: Array<{ id: string; data: CycleBuyerEntryDoc }> = [];
    snap.forEach((d) => out.push({ id: d.id, data: d.data() as CycleBuyerEntryDoc }));
    return out;
  };

  const aprJulDocs = toList(aprSnap);
  const augDecDocs = toList(augDecSnap);
  const augNovDocs = toList(augNovSnap);

  // Deduplicate unique permanent buyer IDs so each buyer ledger is queried at most once
  const buyerIds = Array.from(
    new Set(
      [...aprJulDocs, ...augDecDocs, ...augNovDocs].map((d) =>
        encodeFirestoreDocId(normalizePartyName(d.data.buyer || d.id))
      )
    )
  );

  const buyerLedgerDocs: Array<{ buyerId: string; entries: any[] }> = [];
  const failedLedgerBuyerIds: string[] = [];
  let completedLedgers = 0;

  emit('inspecting_ledgers', `Inspecting buyer ledgers (0 / ${buyerIds.length})...`, 0, buyerIds.length);
  const ledgerStart = performance.now();

  await runWithBoundedConcurrency(
    buyerIds,
    concurrency,
    async (buyerId) => {
      try {
        const lSnap = await getDocs(collection(firestore, 'buyers', buyerId, 'ledger'));
        if (!lSnap.empty) {
          const entries: any[] = [];
          lSnap.forEach((ld) => entries.push({ id: ld.id, ...ld.data() }));
          buyerLedgerDocs.push({ buyerId, entries });
        }
      } catch {
        // Never treat a failed read as an empty ledger
        failedLedgerBuyerIds.push(buyerId);
      } finally {
        completedLedgers++;
        emit(
          'inspecting_ledgers',
          `Inspecting buyer ledgers (${completedLedgers} / ${buyerIds.length})...`,
          completedLedgers,
          buyerIds.length
        );
      }
    },
    signal
  );

  const ledgerFetchMs = Math.round(performance.now() - ledgerStart);

  emit('comparing_payments', 'Comparing historical payments...', buyerIds.length, buyerIds.length);
  const calcStart = performance.now();
  const plan = buildCycleRecoveryPlan({
    legacyData,
    aprJulDocs,
    augDecDocs,
    augNovDocs,
    buyerLedgerDocs,
  });
  emit('preparing_report', 'Preparing correction report...', buyerIds.length, buyerIds.length);
  const calculationMs = Math.round(performance.now() - calcStart);
  const totalDurationMs = Math.round(performance.now() - startedAt);

  const auditMetrics: AuditPerformanceMetrics = {
    totalDurationMs,
    collectionFetchMs,
    ledgerFetchMs,
    calculationMs,
    firestoreQueryCount: 4 + buyerIds.length,
    uniqueBuyerCount: buyerIds.length,
    failedLedgerReads: failedLedgerBuyerIds.length,
  };

  console.info('[ReconciliationAudit]', auditMetrics);

  plan.isIncompleteAudit = failedLedgerBuyerIds.length > 0;
  plan.failedLedgerBuyerIds = failedLedgerBuyerIds;
  plan.auditMetrics = auditMetrics;

  emit('completed', 'Audit completed', buyerIds.length, buyerIds.length);
  return plan;
}

/**
 * Approval-gated, idempotent execution of the recovery plan with precondition checks.
 * Restores April-July entries and clears only contaminated payment fields in August cycles.
 */
/**
 * Approval-gated, idempotent, transactionally verified execution of the recovery plan.
 * Suspends collection writes for affected cycles during execution, verifies document versions
 * inside Firestore `runTransaction` (preventing TOCTOU race conditions), clears contaminated
 * payment fields from August cycles (including NAVEEN & CO in August while preserving April–July),
 * and stamps `collectionRecoveryVersion` on billing_cycles docs so stale browser sessions
 * purge contaminated local caches automatically.
 */
export async function executeCycleRecoveryPlan(
  plan: CycleRecoveryDryRunPlan,
  options?: { firestoreOverride?: Firestore; concurrency?: number }
): Promise<{ aprJulRestored: number; augCleared: number; skippedStale: number; recoveryVersion: string }> {
  const firestore = options?.firestoreOverride || db;
  if (!firestore) {
    throw new Error('Firebase Firestore is not configured.');
  }

  const nowIso = new Date().toISOString();
  const concurrency = options?.concurrency ?? 10;
  let aprJulRestored = 0;
  let augCleared = 0;
  let skippedStale = 0;

  const aprCorrections = plan.corrections.filter(
    (c) => c.cycleId === HISTORICAL_CYCLE_ID && c.restoredEntry
  );
  const augCorrections = plan.corrections.filter(
    (c) => c.cycleId === NEW_CYCLE_ID || c.cycleId === ALT_AUG_NOV_CYCLE_ID
  );

  suspendCycleCollectionWrites([HISTORICAL_CYCLE_ID, NEW_CYCLE_ID, ALT_AUG_NOV_CYCLE_ID]);
  try {
    // Transactional CAS restore for April-July entries (non-conflicting only)
    await runWithBoundedConcurrency(aprCorrections, concurrency, async (item) => {
      const ref = doc(firestore, 'billing_cycles', HISTORICAL_CYCLE_ID, 'collection_entries', item.docId);
      const outcome = await runTransaction(firestore, async (tx) => {
        const snap = await tx.get(ref);
        if (snap.exists() && item.expectedUpdatedAt) {
          const current = snap.data() as CycleBuyerEntryDoc;
          if (current.updatedAt && current.updatedAt !== item.expectedUpdatedAt) {
            return 'stale' as const;
          }
        }
        tx.set(
          ref,
          sanitizeFirestorePayload({
            ...item.restoredEntry!,
            collectionRecoveryVersion: nowIso,
            updatedAt: nowIso,
          }),
          { merge: true }
        );
        return 'applied' as const;
      });
      if (outcome === 'applied') aprJulRestored += 1;
      else skippedStale += 1;
    });

    // Transactional CAS clear for contaminated August collection fields
    await runWithBoundedConcurrency(augCorrections, concurrency, async (item) => {
      const ref = doc(firestore, 'billing_cycles', item.cycleId, 'collection_entries', item.docId);
      const outcome = await runTransaction(firestore, async (tx) => {
        const snap = await tx.get(ref);
        if (snap.exists() && item.expectedUpdatedAt) {
          const current = snap.data() as CycleBuyerEntryDoc;
          if (current.updatedAt && current.updatedAt !== item.expectedUpdatedAt) {
            return 'stale' as const;
          }
        }
        const patch: Record<string, any> = {
          buyer: item.buyerName,
          paymentStatus: 'Not Received',
          remark: '',
          paidTillMonth: 'None',
          receivedAmountByPeriod: deleteField(),
          paymentMode: deleteField(),
          lastPaymentAt: null,
          collectionRecoveryVersion: nowIso,
          updatedAt: nowIso,
        };
        if (item.clearCustomBillNo) {
          patch.customBillNo = '';
        }
        tx.set(ref, sanitizeFirestorePayload(patch), { merge: true });
        return 'applied' as const;
      });
      if (outcome === 'applied') augCleared += 1;
      else skippedStale += 1;
    });

    // Bump collectionRecoveryVersion on billing cycle metadata so any stale tab/browser
    // automatically purges old localStorage caches on next snapshot or load.
    const cyclesToStamp = new Set<string>([NEW_CYCLE_ID]);
    if (augCorrections.some((c) => c.cycleId === ALT_AUG_NOV_CYCLE_ID)) {
      cyclesToStamp.add(ALT_AUG_NOV_CYCLE_ID);
    }
    if (aprJulRestored > 0) {
      cyclesToStamp.add(HISTORICAL_CYCLE_ID);
    }
    await Promise.all(
      Array.from(cyclesToStamp).map((cid) =>
        setDoc(
          doc(firestore, 'billing_cycles', cid),
          { collectionRecoveryVersion: nowIso, updatedAt: nowIso },
          { merge: true }
        )
      )
    );

    // Clear current browser localStorage caches for affected August cycles and record version
    [NEW_CYCLE_ID, ALT_AUG_NOV_CYCLE_ID].forEach((cid) => {
      clearCycleCollectionLocalCache(cid, nowIso);
    });
    if (aprJulRestored > 0) {
      clearCycleCollectionLocalCache(HISTORICAL_CYCLE_ID, nowIso);
    }

    return { aprJulRestored, augCleared, skippedStale, recoveryVersion: nowIso };
  } finally {
    resumeCycleCollectionWrites([HISTORICAL_CYCLE_ID, NEW_CYCLE_ID, ALT_AUG_NOV_CYCLE_ID]);
  }
}
