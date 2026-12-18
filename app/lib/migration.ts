import {
  collection,
  doc,
  getDocs,
  writeBatch,
} from 'firebase/firestore';
import {
  ALL_PERIODS_KEY,
  db,
  fetchLegacyCollectionMasterEntries,
  CollectionEntriesData,
  CycleBuyerEntryDoc,
  sanitizeFirestorePayload,
  saveBillingCycleToFirestore,
} from './firebase';
import {
  DEFAULT_BILLING_CYCLES,
  HISTORICAL_CYCLE_ID,
  encodeFirestoreDocId,
  normalizePartyName,
} from './billingCycles';
import { buildHistoricalBuyerLedgerPlan } from './buyerLedger';

export interface AmbiguousMigrationRecord {
  buyerOrKey: string;
  reason: string;
  sourceMap: string;
  rawValue: unknown;
}

export interface MigrationDryRunReport {
  targetCycleId: string;
  legacyDocExists: boolean;
  sourceCounts: {
    paymentStatusMap: number;
    customBillNosMap: number;
    remarksMap: number;
    receivedAmountMap: number;
    paymentModeMap: number;
    paidTillMonthMap: number;
    uniqueBuyers: number;
  };
  sourceReceivedTotal: number;
  existingMigratedCount: number;
  recordsToMigrateCount: number;
  migratedReceivedTotal: number;
  ambiguousRecords: AmbiguousMigrationRecord[];
  entriesToCreate: Array<{ docId: string; entry: CycleBuyerEntryDoc }>;
}

const MONTH_KEY_REGEX = /^(.+)_([A-Za-z]{3}\s+\d{4})$/;
const HISTORICAL_MONTHS_SET = new Set(['Apr 2026', 'May 2026', 'Jun 2026', 'Jul 2026']);

/**
 * Analyze legacy collections/collection_master_entries and existing
 * billing_cycles/2026-04_2026-07/collection_entries without writing anything.
 */
export function buildMigrationPlanFromData(
  legacyData: CollectionEntriesData | null,
  existingTargetDocIds: Set<string>,
  targetCycleId = HISTORICAL_CYCLE_ID
): MigrationDryRunReport {
  if (!legacyData) {
    return {
      targetCycleId,
      legacyDocExists: false,
      sourceCounts: {
        paymentStatusMap: 0,
        customBillNosMap: 0,
        remarksMap: 0,
        receivedAmountMap: 0,
        paymentModeMap: 0,
        paidTillMonthMap: 0,
        uniqueBuyers: 0,
      },
      sourceReceivedTotal: 0,
      existingMigratedCount: existingTargetDocIds.size,
      recordsToMigrateCount: 0,
      migratedReceivedTotal: 0,
      ambiguousRecords: [],
      entriesToCreate: [],
    };
  }

  const paymentStatusMap = legacyData.paymentStatusMap || {};
  const customBillNosMap = legacyData.customBillNosMap || {};
  const remarksMap = legacyData.remarksMap || {};
  const receivedAmountMap = legacyData.receivedAmountMap || {};
  const paymentModeMap = legacyData.paymentModeMap || {};
  const paidTillMonthMap = legacyData.paidTillMonthMap || {};

  const ambiguousRecords: AmbiguousMigrationRecord[] = [];
  const byBuyer = new Map<string, CycleBuyerEntryDoc>();
  const normToRawBuyers = new Map<string, Set<string>>();
  const now = new Date().toISOString();

  const registerBuyer = (rawBuyer: string): CycleBuyerEntryDoc => {
    const norm = normalizePartyName(rawBuyer);
    if (!normToRawBuyers.has(norm)) normToRawBuyers.set(norm, new Set());
    normToRawBuyers.get(norm)!.add(rawBuyer);

    let entry = byBuyer.get(rawBuyer);
    if (!entry) {
      entry = {
        buyer: rawBuyer,
        migratedFromLegacy: true,
        updatedAt: legacyData.updatedAt || now,
      };
      byBuyer.set(rawBuyer, entry);
    }
    return entry;
  };

  Object.entries(paymentStatusMap).forEach(([buyer, val]) => {
    registerBuyer(buyer).paymentStatus = val;
  });
  Object.entries(customBillNosMap).forEach(([buyer, val]) => {
    registerBuyer(buyer).customBillNo = val;
  });
  Object.entries(remarksMap).forEach(([buyer, val]) => {
    registerBuyer(buyer).remark = val;
  });
  Object.entries(paymentModeMap).forEach(([buyer, val]) => {
    registerBuyer(buyer).paymentMode = val;
  });
  Object.entries(paidTillMonthMap).forEach(([buyer, val]) => {
    registerBuyer(buyer).paidTillMonth = val;
  });

  let sourceReceivedTotal = 0;
  Object.entries(receivedAmountMap).forEach(([key, val]) => {
    const num = parseFloat(String(val));
    if (!isNaN(num)) {
      sourceReceivedTotal += num;
    } else if (String(val).trim() !== '') {
      ambiguousRecords.push({
        buyerOrKey: key,
        reason: 'Non-numeric received amount value',
        sourceMap: 'receivedAmountMap',
        rawValue: val,
      });
    }

    const monthMatch = key.match(MONTH_KEY_REGEX);
    if (monthMatch) {
      const buyer = monthMatch[1];
      const monthLabel = monthMatch[2];
      if (!HISTORICAL_MONTHS_SET.has(monthLabel)) {
        ambiguousRecords.push({
          buyerOrKey: key,
          reason: `Month-specific key "${monthLabel}" is outside April–July 2026`,
          sourceMap: 'receivedAmountMap',
          rawValue: val,
        });
      }
      const entry = registerBuyer(buyer);
      if (!entry.receivedAmountByPeriod) entry.receivedAmountByPeriod = {};
      entry.receivedAmountByPeriod[`month::${monthLabel}`] = String(val);
    } else {
      const entry = registerBuyer(key);
      if (!entry.receivedAmountByPeriod) entry.receivedAmountByPeriod = {};
      entry.receivedAmountByPeriod[ALL_PERIODS_KEY] = String(val);
    }
  });

  // Flag case/whitespace collisions across buyer keys
  normToRawBuyers.forEach((rawSet, norm) => {
    if (rawSet.size > 1) {
      ambiguousRecords.push({
        buyerOrKey: Array.from(rawSet).join(' | '),
        reason: `Multiple buyer key variants normalize to "${norm}"`,
        sourceMap: 'multiple',
        rawValue: Array.from(rawSet),
      });
    }
  });

  const entriesToCreate: Array<{ docId: string; entry: CycleBuyerEntryDoc }> = [];
  let existingMigratedCount = 0;
  let migratedReceivedTotal = 0;

  byBuyer.forEach((entry, buyer) => {
    const docId = encodeFirestoreDocId(buyer);
    if (existingTargetDocIds.has(docId)) {
      existingMigratedCount++;
      return; // Idempotent: never overwrite an already migrated record
    }
    if (entry.receivedAmountByPeriod) {
      Object.values(entry.receivedAmountByPeriod).forEach((v) => {
        const n = parseFloat(String(v));
        if (!isNaN(n)) migratedReceivedTotal += n;
      });
    }
    entriesToCreate.push({ docId, entry });
  });

  return {
    targetCycleId,
    legacyDocExists: true,
    sourceCounts: {
      paymentStatusMap: Object.keys(paymentStatusMap).length,
      customBillNosMap: Object.keys(customBillNosMap).length,
      remarksMap: Object.keys(remarksMap).length,
      receivedAmountMap: Object.keys(receivedAmountMap).length,
      paymentModeMap: Object.keys(paymentModeMap).length,
      paidTillMonthMap: Object.keys(paidTillMonthMap).length,
      uniqueBuyers: byBuyer.size,
    },
    sourceReceivedTotal,
    existingMigratedCount,
    recordsToMigrateCount: entriesToCreate.length,
    migratedReceivedTotal,
    ambiguousRecords,
    entriesToCreate,
  };
}

/**
 * Run a read-only dry-run migration check against live Firestore.
 */
export async function dryRunLegacyMigration(
  targetCycleId = HISTORICAL_CYCLE_ID
): Promise<MigrationDryRunReport> {
  const legacyData = await fetchLegacyCollectionMasterEntries();
  const existingIds = new Set<string>();

  if (db) {
    const targetCol = collection(db, 'billing_cycles', targetCycleId, 'collection_entries');
    const snap = await getDocs(targetCol);
    snap.forEach((d) => existingIds.add(d.id));
  }

  return buildMigrationPlanFromData(legacyData, existingIds, targetCycleId);
}

/**
 * Execute the idempotent migration ONLY after explicit user confirmation.
 * Preserves the original collections/collection_master_entries document untouched.
 */
export async function executeLegacyMigration(
  targetCycleId = HISTORICAL_CYCLE_ID
): Promise<{ report: MigrationDryRunReport; writtenCount: number; ledgerWrittenCount: number }> {
  if (!db) {
    throw new Error('Firestore is not configured.');
  }

  const legacyData = await fetchLegacyCollectionMasterEntries();
  const report = await dryRunLegacyMigration(targetCycleId);

  // Ensure default billing cycles exist in Firestore
  for (const cycle of DEFAULT_BILLING_CYCLES) {
    await saveBillingCycleToFirestore(cycle);
  }

  const colRef = collection(db, 'billing_cycles', targetCycleId, 'collection_entries');
  const CHUNK = 400;
  let writtenCount = 0;

  if (report.legacyDocExists && report.recordsToMigrateCount > 0) {
    for (let i = 0; i < report.entriesToCreate.length; i += CHUNK) {
      const batch = writeBatch(db);
      const slice = report.entriesToCreate.slice(i, i + CHUNK);
      slice.forEach(({ docId, entry }) => {
        batch.set(doc(colRef, docId), sanitizeFirestorePayload(entry));
        writtenCount++;
      });
      await batch.commit();
    }
  }

  // Also seed idempotent historical_summary entries into buyers/{buyerId}/ledger
  let ledgerWrittenCount = 0;
  if (legacyData && targetCycleId === HISTORICAL_CYCLE_ID) {
    const ledgerPlan = buildHistoricalBuyerLedgerPlan(legacyData, targetCycleId);
    for (let i = 0; i < ledgerPlan.length; i += CHUNK) {
      const batch = writeBatch(db);
      const slice = ledgerPlan.slice(i, i + CHUNK);
      slice.forEach(({ buyerId, buyerName, entry }) => {
        batch.set(
          doc(db!, 'buyers', buyerId),
          { buyerId, buyerName, updatedAt: new Date().toISOString() },
          { merge: true }
        );
        batch.set(
          doc(db!, 'buyers', buyerId, 'ledger', entry.id),
          sanitizeFirestorePayload(entry),
          { merge: true }
        );
        ledgerWrittenCount++;
      });
      await batch.commit();
    }
  }

  return { report, writtenCount, ledgerWrittenCount };
}
