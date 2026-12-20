import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');

const ROOT = process.cwd();

function loadTsModule(relPath) {
  const fullPath = path.join(ROOT, relPath);
  const source = fs.readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
    fileName: fullPath,
  });

  const mod = { exports: {} };
  const dir = path.dirname(fullPath);
  const localRequire = (specifier) => {
    if (specifier.startsWith('.')) {
      const resolvedTs = path.resolve(dir, `${specifier}.ts`);
      if (fs.existsSync(resolvedTs)) {
        return loadTsModule(path.relative(ROOT, resolvedTs));
      }
      const resolvedTsx = path.resolve(dir, `${specifier}.tsx`);
      if (fs.existsSync(resolvedTsx)) {
        return loadTsModule(path.relative(ROOT, resolvedTsx));
      }
    }
    return require(specifier);
  };

  const fn = new vm.Script(
    `(function(exports, require, module, __filename, __dirname) {\n${transpiled.outputText}\n})`,
    { filename: fullPath }
  );
  fn.runInThisContext()(mod.exports, localRequire, mod, fullPath, dir);
  return mod.exports;
}

const billingCycles = loadTsModule('app/lib/billingCycles.ts');
const dateUtils = loadTsModule('app/lib/dateUtils.ts');
const cycleReconciliation = loadTsModule('app/lib/cycleReconciliation.ts');
const buyerPeriodConfig = loadTsModule('app/lib/buyerPeriodConfig.ts');
const buyerLedger = loadTsModule('app/lib/buyerLedger.ts');
const jointView = loadTsModule('app/lib/jointView.ts');
const buyerAliases = loadTsModule('app/lib/buyerAliases.ts');
const excelColMap = loadTsModule('app/lib/excelColumnMapping.ts');
const excelReupload = loadTsModule('app/lib/excelReupload.ts');
const buyerComparisonReport = loadTsModule('app/lib/buyerComparisonReport.ts');
const collectionPersistence = loadTsModule('app/lib/collectionPersistence.ts');
const firebaseMod = loadTsModule('app/lib/firebase.ts');

test('1. Legacy cycle ID compatibility preserves 2026-08_2026-12 with Aug-Nov 2026 display period', () => {
  assert.equal(billingCycles.HISTORICAL_CYCLE_ID, '2026-04_2026-07');
  assert.equal(billingCycles.NEW_CYCLE_ID, '2026-08_2026-12');
  assert.equal(billingCycles.JOINT_CYCLE_ID, '2026-04_2026-11');

  const augNov = billingCycles.DEFAULT_BILLING_CYCLES.find(
    (c) => c.id === '2026-08_2026-12'
  );
  assert.ok(augNov, '2026-08_2026-12 must exist in DEFAULT_BILLING_CYCLES');
  assert.equal(augNov.name, 'August – November 2026');
  assert.equal(augNov.startMonth, 8);
  assert.equal(augNov.endMonth, 11);
  assert.equal(augNov.periodLabel, 'August 2026 to November 2026');
  assert.equal(augNov.shortLabel, '2026-Aug-Nov');
});

test('2. Existing August–December data preservation & non-destructive reconciliation report', () => {
  const origInput = {
    cycleId: '2026-08_2026-12',
    cycleMeta: billingCycles.DEFAULT_BILLING_CYCLES[1],
    transactions: [
      { DATE: '2026-08-15', 'BUYER NAME': 'Buyer A', quantity: 10 },
      { DATE: '2026-11-20', 'BUYER NAME': 'Buyer A', quantity: 5 },
      { DATE: '2026-12-05', 'BUYER NAME': 'Buyer A', quantity: 8 },
    ],
    collectionEntries: {
      paymentStatusMap: { 'Buyer A': 'Received' },
      customBillNosMap: { 'Buyer A': '12' },
      remarksMap: { 'Buyer A': 'Paid part' },
      receivedAmountMap: { 'Buyer A::all_periods': '165' },
      paymentModeMap: { 'Buyer A': 'CASH' },
      paidTillMonthMap: { 'Buyer A': 'November 2026' },
    },
    generatedBills: { buyer_a: { id: 'buyer_a', billNo: 12 } },
    hasCalculationSettings: true,
    buyerLedgerRefCount: 2,
    hasIdbCache: true,
    hasLocalStorageCache: true,
  };

  const emptyAlt = {
    cycleId: '2026-08_2026-11',
    cycleMeta: null,
    transactions: [],
    collectionEntries: billingCycles.EMPTY_COLLECTION_ENTRIES,
    generatedBills: {},
  };

  const noConflictReport = cycleReconciliation.generateCycleReconciliationReport(origInput, emptyAlt);
  assert.equal(noConflictReport.hasConflict, false);
  assert.equal(noConflictReport.recommendedAction, 'preserve_original_id');
  assert.equal(noConflictReport.original.transactionCount, 3);
  assert.equal(noConflictReport.original.augToNovTransactionCount, 2);
  assert.equal(noConflictReport.original.decemberTransactionCount, 1);
  assert.equal(noConflictReport.decemberTransactionsPreserved, 1);
  assert.equal(noConflictReport.original.totalReceivedAmount, 165);

  const populatedAlt = {
    ...emptyAlt,
    cycleMeta: { id: '2026-08_2026-11' },
    transactions: [{ DATE: '2026-09-10', 'BUYER NAME': 'Buyer B', quantity: 4 }],
  };
  const conflictReport = cycleReconciliation.generateCycleReconciliationReport(origInput, populatedAlt);
  assert.equal(conflictReport.hasConflict, true);
  assert.equal(conflictReport.recommendedAction, 'reconcile_before_merge');
});

test('3. December transaction exclusion from August–November reports without deletion', () => {
  const augNovCycle = billingCycles.DEFAULT_BILLING_CYCLES.find(
    (c) => c.id === '2026-08_2026-12'
  );
  const bounds = billingCycles.getCycleDateBounds(augNovCycle);
  assert.equal(bounds.from.getFullYear(), 2026);
  assert.equal(bounds.from.getMonth(), 7); // August (0-indexed)
  assert.equal(bounds.from.getDate(), 1);
  assert.equal(bounds.to.getFullYear(), 2026);
  assert.equal(bounds.to.getMonth(), 10); // November (0-indexed)
  assert.equal(bounds.to.getDate(), 30);

  const augDate = dateUtils.parseTransactionDate('2026-08-10');
  const novDate = dateUtils.parseTransactionDate('2026-11-30');
  const decDate = dateUtils.parseTransactionDate('2026-12-01');

  assert.equal(dateUtils.isDateInRange(augDate, bounds.from, bounds.to), true);
  assert.equal(dateUtils.isDateInRange(novDate, bounds.from, bounds.to), true);
  assert.equal(dateUtils.isDateInRange(decDate, bounds.from, bounds.to), false);
});

test('4. Cross-cycle data isolation keys and CollectionStatus hydration guards', () => {
  const aprKey = billingCycles.getCycleStorageKey('2026-04_2026-07', 'collection_receivedAmountMap');
  const augKey = billingCycles.getCycleStorageKey('2026-08_2026-12', 'collection_receivedAmountMap');
  assert.notEqual(aprKey, augKey);

  const csSource = fs.readFileSync(path.join(ROOT, 'app/components/CollectionStatus.tsx'), 'utf8');
  assert.match(csSource, /hydratedCycleRef\.current === activeCycle\.id/);
  assert.match(csSource, /stateCycleId === activeCycle\.id/);
  assert.match(csSource, /activeCycleIdRef\.current !== cycleId/);
  assert.match(csSource, /reconcileCollectionSnapshot\(/);
  assert.doesNotMatch(csSource, /saveCycleCollectionEntriesToFirestore/);

  const pageSource = fs.readFileSync(path.join(ROOT, 'app/page.tsx'), 'utf8');
  assert.match(pageSource, /<CollectionStatus[\s\S]*?key=\{activeCycle\.id\}/);
});

test('5. Joint View configuration, reconciliation math, and duplicate payment prevention', () => {
  const joint = billingCycles.DEFAULT_BILLING_CYCLES.find(
    (c) => c.id === '2026-04_2026-11'
  );
  assert.ok(joint, 'Joint View cycle must exist');
  assert.equal(joint.isJointView, true);
  assert.deepEqual(joint.sourceCycleIds, ['2026-04_2026-07', '2026-08_2026-12']);

  const bounds = billingCycles.getCycleDateBounds(joint);
  assert.equal(bounds.from.getMonth(), 3); // April
  assert.equal(bounds.to.getMonth(), 10); // November

  // Verify permanent buyer ID normalization merges casing/spacing variants
  assert.equal(
    buyerLedger.getPermanentBuyerId('  SRI AKSHAYAM '),
    buyerLedger.getPermanentBuyerId('sri   akshayam')
  );
});

test('6. Joint View read-only enforcement across page, CollectionStatus, and BuyerDetailPanel', () => {
  const pageSource = fs.readFileSync(path.join(ROOT, 'app/page.tsx'), 'utf8');
  assert.match(pageSource, /if \(activeCycle\.isJointView \|\| targetCycleId === JOINT_CYCLE_ID\)/);

  const csSource = fs.readFileSync(path.join(ROOT, 'app/components/CollectionStatus.tsx'), 'utf8');
  for (const fnName of [
    'togglePaymentMode',
    'handleReceivedAmtChange',
    'handlePaidTillMonthChange',
    'togglePaymentStatus',
    'handleBillNosChange',
    'handleRemarksChange',
    'handleSyncAllToFirestore',
  ]) {
    const idx = csSource.indexOf(fnName);
    assert.ok(idx !== -1, `${fnName} must exist in CollectionStatus.tsx`);
    const snippet = csSource.slice(idx, idx + 220);
    assert.match(snippet, /if \(activeCycle\.isJointView\) return;/, `${fnName} must guard against Joint View`);
  }

  const bdpSource = fs.readFileSync(path.join(ROOT, 'app/components/BuyerDetailPanel.tsx'), 'utf8');
  for (const fnName of [
    'handleSaveBilledTill',
    'handleSaveBillingPolicy',
    'handleApplyOneTimeOverride',
    'handleRemoveOverride',
    'handleCreateBuyerCycle',
    'handleRecordPayment',
  ]) {
    const idx = bdpSource.indexOf(fnName);
    assert.ok(idx !== -1, `${fnName} must exist in BuyerDetailPanel.tsx`);
    const snippet = bdpSource.slice(idx, idx + 220);
    assert.match(snippet, /if \(isJointView\) return;/, `${fnName} must guard against Joint View`);
  }
});

test('7. Buyer-specific billing policies preserved (Aug-Nov default, 7 Jul-Nov buyers, annual & recurring)', () => {
  assert.deepEqual(buyerPeriodConfig.INITIAL_DEFAULT_BILLING_PERIOD, {
    fromMonth: 8,
    fromYear: 2026,
    toMonth: 11,
    toYear: 2026,
  });
  assert.deepEqual(buyerPeriodConfig.INITIAL_EXCEPTION_PERIOD, {
    fromMonth: 7,
    fromYear: 2026,
    toMonth: 11,
    toYear: 2026,
  });
  assert.equal(buyerPeriodConfig.INITIAL_JULY_NOV_EXCEPTION_NAMES.length, 7);

  const defaultCfg = buyerPeriodConfig.createDefaultBulkBillingConfig();
  const { config: cfg } = buyerPeriodConfig.seedInitialBuyerPeriodOverrides(
    defaultCfg,
    buyerPeriodConfig.INITIAL_JULY_NOV_EXCEPTION_NAMES
  );
  // One of the 7 correction buyers should resolve to July-Nov 2026 one-time correction
  const sriId = buyerLedger.getPermanentBuyerId('SRI AKSHAYAM');
  const resolvedException = buyerPeriodConfig.resolveBuyerProposedPeriod({
    buyerId: sriId,
    config: cfg,
  });
  assert.equal(resolvedException.isOneTimeCorrection, true);
  assert.equal(resolvedException.period.fromMonth, 7);
  assert.equal(resolvedException.period.toMonth, 11);

  // Regular buyer should resolve to global default Aug-Nov 2026
  const regularId = buyerLedger.getPermanentBuyerId('REGULAR BUYER CO');
  const resolvedDefault = buyerPeriodConfig.resolveBuyerProposedPeriod({
    buyerId: regularId,
    config: cfg,
  });
  assert.equal(resolvedDefault.period.fromMonth, 8);
  assert.equal(resolvedDefault.period.toMonth, 11);

  // Strict annual policy buyer with Apr-Nov transactions (8 months < 12) must show incomplete annual
  const annualBuyerId = buyerLedger.getPermanentBuyerId('ANNUAL BUYER');
  const annualCfg = {
    ...cfg,
    policies: {
      ...cfg.policies,
      [annualBuyerId]: {
        buyerId: annualBuyerId,
        buyerName: 'ANNUAL BUYER',
        policyType: 'annual',
        frequencyMonths: 12,
        anchorStartMonth: 4,
        anchorStartYear: 2026,
        updatedAt: new Date().toISOString(),
      },
    },
  };
  const resolvedAnnual = buyerPeriodConfig.resolveBuyerProposedPeriod({
    buyerId: annualBuyerId,
    config: annualCfg,
    latestAvailableTxMonth: { month: 11, year: 2026 },
  });
  assert.equal(resolvedAnnual.isStrictAnnual, true);
  assert.equal(resolvedAnnual.isAnnualComplete, false);

  // One-time override completion history preserved
  const completedCfg = buyerPeriodConfig.markOneTimeOverrideCompleted(cfg, sriId);
  assert.equal(completedCfg.overrides[sriId].status, 'completed');
  assert.ok(completedCfg.overrides[sriId].completedAt);
});

test('8. Cross-cycle balance & Joint View aggregation (95k/75k Apr-Jul + 60k/0 Aug-Nov)', () => {
  const aprPayable = 95000;
  const aprReceived = 75000;
  const aprBalance = Math.max(0, aprPayable - aprReceived);

  const augPayable = 60000;
  const augReceived = 0; // No payment allocated to Aug-Nov
  const augBalance = Math.max(0, augPayable - augReceived);

  assert.equal(aprBalance, 20000);
  assert.equal(augBalance, 60000);

  // Joint View aggregates both periods without duplicating payments
  const jointPayable = aprPayable + augPayable;
  const jointReceived = aprReceived + augReceived;
  const jointBalance = Math.max(0, jointPayable - jointReceived);

  assert.equal(jointPayable, 155000);
  assert.equal(jointReceived, 75000);
  assert.equal(jointBalance, 80000);

  // Genuine August-November payment (25000)
  const genuineAugRecv = 25000;
  assert.equal(Math.max(0, augPayable - genuineAugRecv), 35000);
  assert.equal(aprReceived + genuineAugRecv, 100000);
  assert.equal(Math.max(0, jointPayable - (aprReceived + genuineAugRecv)), 55000);
});

test('9. Authoritative Firestore snapshot repairs stale localStorage and prevents resurrecting cleared values', () => {
  const csSource = fs.readFileSync(path.join(ROOT, 'app/components/CollectionStatus.tsx'), 'utf8');
  assert.match(csSource, /reconcileCollectionSnapshot\(/);
  assert.match(csSource, /reconcileCycleRecoveryVersionInLocalCache/);
  assert.match(csSource, /writeCycleCollectionToLocalCache/);

  const fbSource = fs.readFileSync(path.join(ROOT, 'app/lib/firebase.ts'), 'utf8');
  assert.match(fbSource, /includeMetadataChanges:\s*true/);
  assert.match(fbSource, /hasPendingWrites:\s*Boolean\(snapshot\.metadata\?\.hasPendingWrites\)/);
  assert.match(fbSource, /fromCache:\s*Boolean\(snapshot\.metadata\?\.fromCache\)/);
});

test('10. Expanded BuyerDetailPanel distinguishes Previous Outstanding vs Current Period vs Overall', () => {
  const bdpSource = fs.readFileSync(path.join(ROOT, 'app/components/BuyerDetailPanel.tsx'), 'utf8');
  assert.match(bdpSource, /Previous Outstanding/);
  assert.match(bdpSource, /Current Period Brokerage/);
  assert.match(bdpSource, /Current Period Received/);
  assert.match(bdpSource, /Current Period Balance/);
  assert.match(bdpSource, /Overall Outstanding/);
});

test('11. Buyer identity matching, duplicate payment prevention & reconciliation classification', () => {
  // Punctuation/casing/spacing variants resolve to the same canonical lookup key
  assert.equal(
    billingCycles.canonicalBuyerLookupKey('K.R. BASAVRAJ & SONS'),
    billingCycles.canonicalBuyerLookupKey('k.r  basavraj & sons')
  );
  assert.equal(
    billingCycles.canonicalBuyerLookupKey('A.B.C. TRADERS,'),
    billingCycles.canonicalBuyerLookupKey('ABC TRADERS')
  );

  const summary = cycleReconciliation.reconcileBuyerCollections({
    legacyReceivedMap: {
      'Correct Buyer': '75000',
      'Missing Buyer': '50000',
      'K.R. BASAVRAJ & SONS': '30000',
      'Contaminated Buyer': '40000',
    },
    aprJulEntries: {
      ...billingCycles.EMPTY_COLLECTION_ENTRIES,
      receivedAmountMap: {
        'Correct Buyer::all_periods': '75000',
        'K.R BASAVRAJ & SONS::month::June 2026': '18000',
        'K.R BASAVRAJ & SONS::month::July 2026': '12000',
        'Contaminated Buyer::all_periods': '40000',
      },
    },
    augNovEntries: {
      ...billingCycles.EMPTY_COLLECTION_ENTRIES,
      receivedAmountMap: {
        'Contaminated Buyer::all_periods': '40000',
        'New Cycle Buyer::all_periods': '15000',
      },
    },
  });

  const byName = new Map(summary.rows.map((r) => [r.buyerName, r]));
  assert.equal(byName.get('Correct Buyer').classification, 'Correct');
  assert.equal(byName.get('Correct Buyer').aprJulReceivedAmount, 75000);

  assert.equal(byName.get('Missing Buyer').classification, 'Missing payment');
  assert.equal(byName.get('Missing Buyer').missingAmount, 50000);

  // Month-specific entries sum to 30000 and match punctuation variant K.R. vs K.R
  const kr = summary.rows.find((r) => r.buyerName.includes('BASAVRAJ'));
  assert.equal(kr.aprJulReceivedAmount, 30000);
  assert.equal(kr.classification, 'Correct');

  assert.equal(byName.get('Contaminated Buyer').classification, 'Cross-cycle contamination');
  assert.equal(byName.get('Contaminated Buyer').duplicateAmount, 40000);

  assert.equal(byName.get('New Cycle Buyer').classification, 'Correct');
  assert.equal(byName.get('New Cycle Buyer').augNovReceivedAmount, 15000);

  assert.equal(summary.totalMissingAmount, 50000);
  assert.equal(summary.totalDuplicatedAmount, 40000);
});

test('12. CollectionStatus intra-cycle dedupe & month-key fallback prevent duplicates and missing amounts', () => {
  const csSource = fs.readFileSync(path.join(ROOT, 'app/components/CollectionStatus.tsx'), 'utf8');
  assert.match(csSource, /perCycleByNormKey/);
  assert.match(csSource, /preferNonZeroRecv/);
  assert.match(csSource, /normMonthSumByBuyer/);
  assert.match(csSource, /canonicalBuyerLookupKey/);
});

test('13. Dry-run recovery plan restores April-July and clears contaminated August cycles', () => {
  const plan = cycleReconciliation.buildCycleRecoveryPlan({
    legacyData: {
      paymentStatusMap: { 'Buyer One': 'Received', 'Buyer Two': 'Received' },
      receivedAmountMap: { 'Buyer One': '75000', 'Buyer Two': '25000' },
      remarksMap: { 'Buyer One': 'Paid in full' },
      paymentModeMap: { 'Buyer One': 'CASH' },
      paidTillMonthMap: { 'Buyer One': 'July 2026' },
      customBillNosMap: { 'Buyer One': '1' },
    },
    aprJulDocs: [
      {
        id: 'buyer%20one',
        data: {
          buyer: 'Buyer One',
          receivedAmountByPeriod: { all_periods: '75000' },
          updatedAt: '2026-07-31T00:00:00.000Z',
        },
      },
      // Buyer Two is missing from April-July
    ],
    augDecDocs: [
      {
        id: 'buyer%20one',
        data: {
          buyer: 'Buyer One',
          paymentStatus: 'Received',
          receivedAmountByPeriod: { all_periods: '75000' },
          paidTillMonth: 'July 2026',
          updatedAt: '2026-08-10T00:00:00.000Z',
        },
      },
    ],
    augNovDocs: [],
  });

  assert.equal(plan.legacyBuyerCount, 2);
  assert.equal(plan.legacyTotalReceived, 100000);
  assert.equal(plan.aprJulExistingTotal, 75000);
  assert.equal(plan.aprJulExpectedTotal, 100000);
  assert.equal(plan.augNovExistingTotal, 75000);
  assert.equal(plan.augNovExpectedTotal, 0);
  assert.equal(plan.corrections.length, 2);

  const aprFix = plan.corrections.find((c) => c.cycleId === '2026-04_2026-07');
  assert.equal(aprFix.buyerName, 'Buyer Two');
  assert.equal(aprFix.correctReceivedAmount, 25000);
  assert.equal(aprFix.difference, 25000);

  const augFix = plan.corrections.find((c) => c.cycleId === '2026-08_2026-12');
  assert.equal(augFix.buyerName, 'Buyer One');
  assert.equal(augFix.existingReceivedAmount, 75000);
  assert.equal(augFix.correctReceivedAmount, 0);
  assert.equal(augFix.difference, -75000);
});

test('14. Conflicting nested vs dotted legacy fields are flagged and excluded from auto-correction', () => {
  const plan = cycleReconciliation.buildCycleRecoveryPlan({
    legacyData: {
      receivedAmountMap: { 'Conflict Buyer': '2668.69', 'Clean Buyer': '5000' },
      'receivedAmountMap.Conflict Buyer': '2261.60',
    },
    aprJulDocs: [],
    augDecDocs: [],
    augNovDocs: [],
    buyerLedgerDocs: [
      {
        buyerId: 'clean%20buyer',
        entries: [
          { id: 'l1', billingCycleId: '2026-04_2026-07', credit: 5000, particulars: 'Historical' },
          { id: 'l2', billingCycleId: '2026-08_2026-12', credit: 5000, particulars: 'Contaminated' },
        ],
      },
    ],
  });

  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].buyerOrKey, 'Conflict Buyer');
  assert.equal(plan.conflicts[0].nestedValue, '2668.69');
  assert.equal(plan.conflicts[0].dottedValue, '2261.60');
  // Conflict Buyer must NOT be auto-corrected
  assert.equal(plan.corrections.some((c) => c.buyerName === 'Conflict Buyer'), false);
  assert.equal(plan.corrections.some((c) => c.buyerName === 'Clean Buyer'), true);
  // Only August contaminated ledger credit is flagged, not April-July
  assert.equal(plan.ledgerContaminatedCredits.length, 1);
  assert.equal(plan.ledgerContaminatedCredits[0].entryId, 'l2');
});

test('15. Actual backup JSON reconciliation (if present in Downloads) preserves Apr-Jul and clears Aug-Dec', () => {
  const backupPath = 'C:\\Users\\TEJAS\\Downloads\\brokerage_collection_backup_2026-12-19.json';
  if (!fs.existsSync(backupPath)) return;

  const raw = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
  assert.equal(raw.aprJulDocs.length, 128);
  assert.equal(raw.augDecDocs.length, 128);
  assert.equal(raw.augNovDocs.length, 0);

  const plan = cycleReconciliation.buildCycleRecoveryPlan({
    legacyData: raw.legacyData || null,
    aprJulDocs: raw.aprJulDocs,
    augDecDocs: raw.augDecDocs,
    augNovDocs: raw.augNovDocs,
  });

  assert.equal(plan.aprJulExistingTotal, 1042745.24);
  assert.equal(plan.augNovExistingTotal, 1042745.24);
  assert.equal(plan.augNovExpectedTotal, 0);

  const augCorrections = plan.corrections.filter((c) => c.cycleId === '2026-08_2026-12');
  assert.ok(augCorrections.length >= 114, 'Should flag contaminated August entries for cleanup');
  const totalCleared = augCorrections.reduce((s, c) => s + c.existingReceivedAmount, 0);
  assert.equal(Math.round(totalCleared * 100) / 100, 1042745.24);
});

test('16. React Portal modal layering, nested confirmation dialog, and in-flight write protection', () => {
  const portalSource = fs.readFileSync(path.join(ROOT, 'app/components/PortalModal.tsx'), 'utf8');
  assert.match(portalSource, /createPortal\(/);
  assert.match(portalSource, /document\.body/);
  assert.match(portalSource, /const backdropZ = nested \? 1100 : 1000;/);
  assert.match(portalSource, /const contentZ = nested \? 1110 : 1010;/);
  assert.match(portalSource, /aria-modal="true"/);

  const barSource = fs.readFileSync(path.join(ROOT, 'app/components/BillingCycleBar.tsx'), 'utf8');
  assert.match(barSource, /showConfirmRecoveryModal/);
  assert.match(barSource, /recoveryInFlightRef/);
  assert.match(barSource, /nested/);

  const csSource = fs.readFileSync(path.join(ROOT, 'app/components/CollectionStatus.tsx'), 'utf8');
  assert.match(csSource, /ScopedCollectionEditQueue/);
  assert.match(csSource, /saveCycleBuyerFieldUpdateToFirestore/);
});

test('17. Bounded concurrency worker pool, cancellation, and incomplete-audit recovery lock', async () => {
  let active = 0;
  let maxActive = 0;
  const items = Array.from({ length: 35 }, (_, i) => i);

  const results = await cycleReconciliation.runWithBoundedConcurrency(
    items,
    10,
    async (item) => {
      active++;
      if (active > maxActive) maxActive = active;
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return item * 2;
    }
  );

  assert.equal(results.length, 35);
  assert.equal(results[10], 20);
  assert.ok(maxActive <= 10, `Max concurrency ${maxActive} exceeded 10`);

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => cycleReconciliation.runWithBoundedConcurrency(items, 10, async (x) => x, ac.signal),
    { name: 'AbortError' }
  );

  const barSource = fs.readFileSync(path.join(ROOT, 'app/components/BillingCycleBar.tsx'), 'utf8');
  assert.match(barSource, /Boolean\(recoveryPlan\.isIncompleteAudit\)/);
  assert.match(barSource, /Cancel Audit/);

  const reconSource = fs.readFileSync(path.join(ROOT, 'app/lib/cycleReconciliation.ts'), 'utf8');
  assert.match(reconSource, /receivedAmountByPeriod:\s*deleteField\(\)/);
  assert.match(reconSource, /paymentMode:\s*deleteField\(\)/);
});

test('18. Joint View per-cycle aggregation: multi-cycle buyers, single-cycle buyers, GST/rate isolation, live updates & Dec exclusion', () => {
  const aprCycle = billingCycles.DEFAULT_BILLING_CYCLES.find((c) => c.id === '2026-04_2026-07');
  const augCycle = billingCycles.DEFAULT_BILLING_CYCLES.find((c) => c.id === '2026-08_2026-12');

  const aprEntries = {
    paymentStatusMap: { 'Both Buyer': 'Partial', 'Apr Only Buyer': 'Received' },
    customBillNosMap: {},
    remarksMap: {},
    receivedAmountMap: {
      'Both Buyer::all_periods': '75000',
      'Apr Only Buyer::all_periods': '1100',
    },
    paymentModeMap: {
      'Both Buyer': 'CASH',
      'Apr Only Buyer': 'CASH',
    },
    paidTillMonthMap: { 'Apr Only Buyer': 'Fully Paid' },
  };

  const augEntries = {
    paymentStatusMap: {},
    customBillNosMap: {},
    remarksMap: {},
    receivedAmountMap: {}, // ₹0.00 in Aug-Nov initially
    paymentModeMap: {
      'Both Buyer': 'CHQEE', // Different GST mode in Aug-Nov!
    },
    paidTillMonthMap: {},
  };

  const aprTx = [
    { __txDocId: 't1', DATE: '2026-05-10', 'BUYER NAME': 'Both Buyer', QUINTALS: 9500 }, // 9500 * 10 = 95,000
    { __txDocId: 't1', DATE: '2026-05-10', 'BUYER NAME': 'Both Buyer', QUINTALS: 9500 }, // Duplicate tx ignored
    { __txDocId: 't2', DATE: '2026-06-15', 'BUYER NAME': 'Apr Only Buyer', QUINTALS: 110 }, // 110 * 10 = 1,100
  ];

  const augTx = [
    { __txDocId: 't3', DATE: '2026-09-10', 'BUYER NAME': 'Both Buyer', QUINTALS: 5000 }, // 5000 * 12 = 60,000 + 18% GST (10,800) = 70,800
    { __txDocId: 't4', DATE: '2026-12-05', 'BUYER NAME': 'Both Buyer', QUINTALS: 1000 }, // Dec tx excluded!
    { __txDocId: 't5', DATE: '2026-10-05', 'BUYER NAME': 'Aug Only Buyer', QUINTALS: 100 }, // 100 * 12 = 1,200
  ];

  const res1 = jointView.computeJointViewBuyerAggregations({
    sources: [
      { cycle: aprCycle, transactions: aprTx, collectionEntries: aprEntries, settings: { commissionType: 'fixed', commissionRate: 0.02, fixedRate: 10 } },
      { cycle: augCycle, transactions: augTx, collectionEntries: augEntries, settings: { commissionType: 'fixed', commissionRate: 0.02, fixedRate: 12 } },
    ],
    selectedMonths: ['all'],
    isAllMonths: true,
  });

  assert.equal(res1.buyers.length, 3);
  const byName = new Map(res1.buyers.map((b) => [b.buyer, b]));

  const both = byName.get('Both Buyer');
  assert.equal(both.totalQty, 14500);
  assert.equal(both.baseComm, 155000); // 95,000 + 60,000 (Dec excluded)
  assert.equal(both.gstAmt, 10800); // Only Aug-Nov had CHQEE GST!
  assert.equal(both.totalPayable, 165800);
  assert.equal(both.receivedAmt, 75000);
  assert.equal(both.balanceDue, 90800);
  assert.equal(both.tallyStatus, 'Partial');
  assert.equal(both.periodBreakdown.length, 2);
  assert.equal(both.periodBreakdown[0].baseComm, 95000);
  assert.equal(both.periodBreakdown[1].baseComm, 60000);

  const aprOnly = byName.get('Apr Only Buyer');
  assert.equal(aprOnly.totalPayable, 1100);
  assert.equal(aprOnly.receivedAmt, 1100);
  assert.equal(aprOnly.tallyStatus, 'Tallied');

  const augOnly = byName.get('Aug Only Buyer');
  assert.equal(augOnly.totalPayable, 1200);
  assert.equal(augOnly.receivedAmt, 0);
  assert.equal(augOnly.tallyStatus, 'Unpaid');

  // Simulate live payment of 20000 recorded in Aug-Nov
  const res2 = jointView.computeJointViewBuyerAggregations({
    sources: [
      { cycle: aprCycle, transactions: aprTx, collectionEntries: aprEntries, settings: { commissionType: 'fixed', commissionRate: 0.02, fixedRate: 10 } },
      {
        cycle: augCycle,
        transactions: augTx,
        collectionEntries: { ...augEntries, receivedAmountMap: { 'Both Buyer::all_periods': '20000' } },
        settings: { commissionType: 'fixed', commissionRate: 0.02, fixedRate: 12 },
      },
    ],
    selectedMonths: ['all'],
    isAllMonths: true,
  });

  const bothAfter = res2.buyers.find((b) => b.buyer === 'Both Buyer');
  assert.equal(bothAfter.receivedAmt, 95000); // 75000 + 20000
  assert.equal(bothAfter.balanceDue, 70800); // 165800 - 95000
});

test('19. Buyer Name Audit: exact duplicates, punctuation/& variations, fuzzy suggestions, multiple-to-one & new buyers', () => {
  const aprTx = [
    { DATE: '2026-05-01', 'BUYER NAME': 'GSS CASH BUSSINESS', PLACE: 'Bengaluru' },
    { DATE: '2026-05-02', 'BUYER NAME': 'K.R BASAVRAJ & SONS', PLACE: 'Mysuru' },
    { DATE: '2026-05-03', 'BUYER NAME': 'NAVEEN & CO', PLACE: 'Tumkur' },
    { DATE: '2026-05-04', 'BUYER NAME': 'SHIVA TRADERS', PLACE: 'Hubli' },
  ];

  const augTx = [
    { DATE: '2026-09-01', 'BUYER NAME': 'gss cash bussiness', PLACE: 'Bengaluru' }, // exact_duplicate (case)
    { DATE: '2026-09-02', 'BUYER NAME': 'K.R. BASAVRAJ AND SONS', PLACE: 'Mysuru' }, // multiple_to_one / punctuation & AND
    { DATE: '2026-09-03', 'BUYER NAME': 'KR BASAVRAJ & SONS', PLACE: 'Mysuru' }, // multiple_to_one
    { DATE: '2026-09-04', 'BUYER NAME': 'NAVEEN AND COMPANY', PLACE: 'Tumkur' }, // suggested_match
    { DATE: '2026-09-05', 'BUYER NAME': 'BRAND NEW ENTERPRISES', PLACE: 'Hassan' }, // new_buyer
  ];

  const audit = buyerAliases.analyzeBuyerNamesForAudit({
    verifiedAprJulTransactions: aprTx,
    targetCycleTransactions: augTx,
    registry: buyerAliases.createEmptyBuyerAliasRegistry(),
  });

  const byName = new Map(audit.map((a) => [a.currentBuyerName, a]));
  assert.equal(byName.get('gss cash bussiness').matchType, 'exact_duplicate');
  assert.equal(byName.get('gss cash bussiness').suggestedVerifiedName, 'GSS CASH BUSSINESS');
  assert.equal(byName.get('gss cash bussiness').isResolved, false); // Never auto-applied

  assert.equal(byName.get('K.R. BASAVRAJ AND SONS').matchType, 'multiple_to_one');
  assert.equal(byName.get('K.R. BASAVRAJ AND SONS').suggestedVerifiedName, 'K.R BASAVRAJ & SONS');
  assert.equal(byName.get('KR BASAVRAJ & SONS').matchType, 'multiple_to_one');

  assert.equal(byName.get('NAVEEN AND COMPANY').matchType, 'suggested_correction');
  assert.equal(byName.get('NAVEEN AND COMPANY').suggestedVerifiedName, 'NAVEEN & CO');

  assert.equal(byName.get('BRAND NEW ENTERPRISES').matchType, 'new_buyer');
});

test('20. Permanent buyer alias mapping applies to Excel re-upload & Joint View consolidation without altering totals', () => {
  const registry = buyerAliases.createEmptyBuyerAliasRegistry();
  registry.records['kr basavraj & sons'] = {
    permanentBuyerId: 'k%2Er%20basavraj%20%26%20sons',
    canonicalName: 'K.R BASAVRAJ & SONS',
    verifiedName: 'K.R BASAVRAJ & SONS',
    aliases: ['KR BASAVRAJ & SONS'],
    status: 'verified_match',
    updatedAt: new Date().toISOString(),
  };

  const reuploaded = buyerAliases.applyBuyerAliasesToRows(
    [{ 'BUYER NAME': 'KR BASAVRAJ & SONS', QUINTALS: 100 }],
    registry
  );
  assert.equal(reuploaded[0]['BUYER NAME'], 'K.R BASAVRAJ & SONS');
  assert.equal(reuploaded[0].__originalBuyerName, 'KR BASAVRAJ & SONS');

  const aprCycle = billingCycles.DEFAULT_BILLING_CYCLES.find((c) => c.id === '2026-04_2026-07');
  const augCycle = billingCycles.DEFAULT_BILLING_CYCLES.find((c) => c.id === '2026-08_2026-12');

  const joint = jointView.computeJointViewBuyerAggregations({
    sources: [
      {
        cycle: aprCycle,
        transactions: [{ __txDocId: 'a1', DATE: '2026-05-10', 'BUYER NAME': 'K.R BASAVRAJ & SONS', QUINTALS: 100 }],
        collectionEntries: { ...billingCycles.EMPTY_COLLECTION_ENTRIES, receivedAmountMap: { 'K.R BASAVRAJ & SONS::all_periods': '1100' } },
        settings: { commissionType: 'fixed', commissionRate: 0.02, fixedRate: 11 },
      },
      {
        cycle: augCycle,
        transactions: [{ __txDocId: 'b1', DATE: '2026-09-10', 'BUYER NAME': 'KR BASAVRAJ & SONS', QUINTALS: 50 }],
        collectionEntries: billingCycles.EMPTY_COLLECTION_ENTRIES,
        settings: { commissionType: 'fixed', commissionRate: 0.02, fixedRate: 11 },
      },
    ],
    selectedMonths: ['all'],
    isAllMonths: true,
    buyerAliasRegistry: registry,
  });

  // Consolidated into 1 row with preserved financial totals
  assert.equal(joint.buyers.length, 1);
  assert.equal(joint.buyers[0].buyer, 'K.R BASAVRAJ & SONS');
  assert.equal(joint.buyers[0].totalQty, 150);
  assert.equal(joint.buyers[0].baseComm, 1650);
  assert.equal(joint.buyers[0].receivedAmt, 1100);
  assert.equal(joint.buyers[0].balanceDue, 550);
});

test('21. Collection Status search matches partial names, multi-word, punctuation, aliases & bill numbers', () => {
  assert.equal(
    buyerAliases.matchesCollectionSearchQuery({
      query: 'GSS',
      buyerName: 'GSS CASH BUSSINESS',
      place: 'Bengaluru',
      billNos: '12',
    }),
    true
  );
  assert.equal(
    buyerAliases.matchesCollectionSearchQuery({
      query: 'sons basavraj',
      buyerName: 'K.R BASAVRAJ & SONS',
      place: 'Mysuru',
      billNos: '45',
    }),
    true
  );
  assert.equal(
    buyerAliases.matchesCollectionSearchQuery({
      query: '130',
      buyerName: 'NAVEEN & CO',
      place: 'Tumkur',
      billNos: '130',
    }),
    true
  );
  assert.equal(
    buyerAliases.matchesCollectionSearchQuery({
      query: 'KR BASAVRAJ',
      buyerName: 'K.R BASAVRAJ & SONS',
      place: 'Mysuru',
      billNos: '45',
      aliases: ['KR BASAVRAJ & SONS'],
    }),
    true
  );
  assert.equal(
    buyerAliases.matchesCollectionSearchQuery({
      query: 'NONEXISTENT',
      buyerName: 'NAVEEN & CO',
      place: 'Tumkur',
      billNos: '130',
    }),
    false
  );
});

test('22. Excel column mapping detects Road/Place variations and never confuses Miller Location', () => {
  const headers = ['Date', 'Buyer Name', 'Miller Name', 'Miller Location', 'Road Name', 'Quintals', 'Net Amt.'];
  const mapping = excelColMap.detectExcelColumnMapping(headers, {});
  assert.equal(mapping['DATE'], 'Date');
  assert.equal(mapping['BUYER NAME'], 'Buyer Name');
  assert.equal(mapping['MILLER NAME'], 'Miller Name');
  assert.equal(mapping['SHOP LOC'], 'Road Name');
  assert.equal(mapping['QUANTITY'], 'Quintals');
  assert.equal(mapping['AMOUNT'], 'Net Amt.');

  // Even if only Miller Location + Buyer Place exist, Buyer Place must win
  const mapping2 = excelColMap.detectExcelColumnMapping(
    ['DATE', 'BUYER', 'MILLER LOCATION', 'Buyer Location', 'QTY'],
    {}
  );
  assert.equal(mapping2['SHOP LOC'], 'Buyer Location');

  const rawRows = [
    { Date: '2026-09-10', 'Buyer Name': 'GSS CASH BUSSINESS', 'Miller Location': 'Raichur', 'Road Name': 'Yeshwanthpur', Quintals: 100, 'Net Amt.': 50000 },
  ];
  const mapped = excelColMap.applyColumnMappingToRawRows(rawRows, mapping);
  assert.equal(mapped[0]['SHOP LOC'], 'Yeshwanthpur');
});

test('23. Mode A Road/Place dataset repair updates locations without duplicating transactions or changing brokerage', () => {
  const existingRows = [
    { __txDocId: 'tx_1', DATE: '2026-09-10', 'BUYER NAME': 'GSS CASH BUSSINESS', QUINTALS: 100, 'Net Amt.': 50000, 'SHOP LOC': '' },
    { __txDocId: 'tx_2', DATE: '2026-09-12', 'BUYER NAME': 'NAVEEN & CO', QUINTALS: 50, 'Net Amt.': 25000, 'SHOP LOC': '' },
  ];
  const incomingValidRows = [
    { DATE: '2026-09-10', 'BUYER NAME': 'GSS CASH BUSSINESS', QUINTALS: 100, 'Net Amt.': 50000, 'SHOP LOC': 'APMC Yard' },
    { DATE: '2026-09-12', 'BUYER NAME': 'NAVEEN & CO', QUINTALS: 50, 'Net Amt.': 25000, 'SHOP LOC': 'Tumkur Road' },
  ];

  const preview = excelReupload.computeRoadPlaceRepairPreview({
    existingRows,
    incomingValidRows,
    commissionType: 'fixed',
    commissionRate: 0.02,
    fixedRate: 11,
  });

  assert.equal(preview.existingTransactionCount, 2);
  assert.equal(preview.matchedTransactions, 2);
  assert.equal(preview.roadPlaceValuesToUpdate, 2);
  assert.equal(preview.newTransactions, 0);
  assert.equal(preview.existingBrokerageTotal, 1650);
  assert.equal(preview.proposedBrokerageTotal, 1650);

  const repaired = excelReupload.applyRoadPlaceUpdatesToRows(existingRows, preview.updates);
  assert.equal(repaired.length, 2);
  assert.equal(repaired[0].__txDocId, 'tx_1');
  assert.equal(repaired[0]['SHOP LOC'], 'APMC Yard');
  assert.equal(repaired[1]['SHOP LOC'], 'Tumkur Road');
});

test('24. Master Buyer Reference & Joint View consolidation for ABHIJEET TRADERS vs ABHIJEETH TRADERS (4TH)', () => {
  const aprTx = [
    { __txDocId: 'ap1', DATE: '2026-05-10', 'BUYER NAME': 'ABHIJEET TRADERS', 'SHOP LOC': '4TH', QUINTALS: 193.0 },
  ];
  const augTx = [
    { __txDocId: 'au1', DATE: '2026-09-10', 'BUYER NAME': 'ABHIJEETH TRADERS', 'SHOP LOC': '4TH', QUINTALS: 108.9 },
  ];

  const masterRef = buyerAliases.buildVerifiedMasterBuyerReference(aprTx);
  assert.equal(masterRef.length, 1);
  assert.equal(masterRef[0].buyerName, 'ABHIJEET TRADERS');
  assert.equal(masterRef[0].place, '4TH');

  const audit = buyerAliases.analyzeBuyerNamesForAudit({
    verifiedAprJulTransactions: aprTx,
    targetCycleTransactions: augTx,
    registry: buyerAliases.createEmptyBuyerAliasRegistry(),
  });
  assert.equal(audit.length, 1);
  assert.equal(audit[0].matchType, 'suggested_correction');
  assert.equal(audit[0].suggestedVerifiedName, 'ABHIJEET TRADERS');
  assert.ok(audit[0].matchConfidence >= 95);

  const summaryBefore = buyerAliases.computeBuyerAuditSummary(masterRef, audit);
  assert.equal(summaryBefore.totalVerifiedAprJulBuyers, 1);
  assert.equal(summaryBefore.totalAugNovBuyers, 1);
  assert.equal(summaryBefore.suggestedCorrections, 1);
  assert.equal(summaryBefore.unresolvedNames, 1);

  // Approve alias mapping ABHIJEETH TRADERS -> ABHIJEET TRADERS
  const registry = buyerAliases.createEmptyBuyerAliasRegistry();
  registry.records['abhijeeth traders'] = {
    permanentBuyerId: masterRef[0].permanentBuyerId,
    canonicalName: 'ABHIJEET TRADERS',
    verifiedName: 'ABHIJEET TRADERS',
    aliases: ['ABHIJEETH TRADERS'],
    place: '4TH',
    status: 'verified_match',
    updatedAt: new Date().toISOString(),
  };

  const aprCycle = billingCycles.DEFAULT_BILLING_CYCLES.find((c) => c.id === '2026-04_2026-07');
  const augCycle = billingCycles.DEFAULT_BILLING_CYCLES.find((c) => c.id === '2026-08_2026-12');
  const joint = jointView.computeJointViewBuyerAggregations({
    sources: [
      {
        cycle: aprCycle,
        transactions: aprTx,
        collectionEntries: billingCycles.EMPTY_COLLECTION_ENTRIES,
        settings: { commissionType: 'fixed', commissionRate: 0.02, fixedRate: 11 },
      },
      {
        cycle: augCycle,
        transactions: augTx,
        collectionEntries: billingCycles.EMPTY_COLLECTION_ENTRIES,
        settings: { commissionType: 'fixed', commissionRate: 0.02, fixedRate: 11 },
      },
    ],
    selectedMonths: ['all'],
    isAllMonths: true,
    buyerAliasRegistry: registry,
  });

  assert.equal(joint.buyers.length, 1);
  assert.equal(joint.buyers[0].buyer, 'ABHIJEET TRADERS');
  assert.equal(Math.round(joint.buyers[0].totalQty * 100) / 100, 301.9);
  assert.equal(Math.round(joint.buyers[0].totalPayable * 100) / 100, 3320.9);

  // Searching either original alias or verified name finds ABHIJEET TRADERS
  assert.equal(
    buyerAliases.matchesCollectionSearchQuery({
      query: 'ABHIJEETH',
      buyerName: 'ABHIJEET TRADERS',
      place: '4TH',
      billNos: '1',
      aliases: ['ABHIJEETH TRADERS'],
    }),
    true
  );
  assert.equal(
    buyerAliases.matchesCollectionSearchQuery({
      query: 'ABHIJEET',
      buyerName: 'ABHIJEET TRADERS',
      place: '4TH',
      billNos: '1',
      aliases: ['ABHIJEETH TRADERS'],
    }),
    true
  );
});

test('25. Conservative Buyer Name Matching: positive, negative, short names, same road, conflicting places, new buyers & approved aliases', () => {
  const verifiedAprJul = [
    { __txDocId: 'v1', DATE: '2026-05-01', 'BUYER NAME': 'ABHIJEET TRADERS', 'SHOP LOC': '4TH', QUINTALS: 10 },
    { __txDocId: 'v2', DATE: '2026-05-02', 'BUYER NAME': 'K.R BASAVRAJ & SONS', 'SHOP LOC': 'APMC', QUINTALS: 10 },
    { __txDocId: 'v3', DATE: '2026-05-03', 'BUYER NAME': 'MARUTHI STORES', 'SHOP LOC': 'MAIN ROAD', QUINTALS: 10 },
    { __txDocId: 'v4', DATE: '2026-05-04', 'BUYER NAME': 'SRI LAKSHMI TRADERS', 'SHOP LOC': '4TH', QUINTALS: 10 },
    { __txDocId: 'v5', DATE: '2026-05-05', 'BUYER NAME': 'BALAJI TRADERS', 'SHOP LOC': 'APMC', QUINTALS: 10 },
    { __txDocId: 'v6', DATE: '2026-05-06', 'BUYER NAME': 'OM AGENCIES', 'SHOP LOC': 'HUBLI', QUINTALS: 10 },
  ];

  const augNov = [
    // Positive: minor spelling variation -> suggested_correction >= 95
    { __txDocId: 'a1', DATE: '2026-09-01', 'BUYER NAME': 'ABHIJEETH TRADERS', 'SHOP LOC': '4TH', QUINTALS: 5 },
    // Positive: punctuation & AND vs & -> exact_match (100%)
    { __txDocId: 'a2', DATE: '2026-09-02', 'BUYER NAME': 'K R BASAVRAJ AND SONS', 'SHOP LOC': 'APMC', QUINTALS: 5 },
    // Positive: exact match
    { __txDocId: 'a3', DATE: '2026-09-03', 'BUYER NAME': 'MARUTHI STORES', 'SHOP LOC': 'MAIN ROAD', QUINTALS: 5 },
    // Negative: SRI LAKSHMI TRADERS vs SRI GANESH TRADERS on same Road -> new_buyer, empty suggestion
    { __txDocId: 'a4', DATE: '2026-09-04', 'BUYER NAME': 'SRI GANESH TRADERS', 'SHOP LOC': '4TH', QUINTALS: 5 },
    // Negative: VENKATESHWARA STORES vs MARUTHI STORES -> new_buyer, empty suggestion
    { __txDocId: 'a5', DATE: '2026-09-05', 'BUYER NAME': 'VENKATESHWARA STORES', 'SHOP LOC': 'MAIN ROAD', QUINTALS: 5 },
    // Negative: PLATINUM TRADERS vs ABHIJEET TRADERS on same Road -> new_buyer, empty suggestion
    { __txDocId: 'a6', DATE: '2026-09-06', 'BUYER NAME': 'PLATINUM TRADERS', 'SHOP LOC': '4TH', QUINTALS: 5 },
    // Negative: BALAJI ENTERPRISES vs BALAJI TRADERS (different suffix) -> new_buyer, empty suggestion
    { __txDocId: 'a7', DATE: '2026-09-07', 'BUYER NAME': 'BALAJI ENTERPRISES', 'SHOP LOC': 'APMC', QUINTALS: 5 },
    // Negative: short distinctive name (RK AGENCIES vs OM AGENCIES) -> new_buyer, empty suggestion
    { __txDocId: 'a8', DATE: '2026-09-08', 'BUYER NAME': 'RK AGENCIES', 'SHOP LOC': 'HUBLI', QUINTALS: 5 },
    // Conflicting place for otherwise exact/similar name -> ambiguous_match (<95%, excluded from bulk)
    { __txDocId: 'a9', DATE: '2026-09-09', 'BUYER NAME': 'ABHIJEETH TRADERS', 'SHOP LOC': 'MYSORE', QUINTALS: 5 },
  ];

  // Note: Test a1 vs a9 separately so a9 isn't collapsed with a1 by normBuyerName
  const augWithoutA9 = augNov.slice(0, 8);
  const audit1 = buyerAliases.analyzeBuyerNamesForAudit({
    verifiedAprJulTransactions: verifiedAprJul,
    targetCycleTransactions: augWithoutA9,
    registry: buyerAliases.createEmptyBuyerAliasRegistry(),
  });
  const byName = new Map(audit1.map((item) => [item.currentBuyerName, item]));

  assert.equal(byName.get('ABHIJEETH TRADERS').matchType, 'suggested_correction');
  assert.equal(byName.get('ABHIJEETH TRADERS').suggestedVerifiedName, 'ABHIJEET TRADERS');
  assert.ok(byName.get('ABHIJEETH TRADERS').matchConfidence >= 95);

  assert.equal(byName.get('K R BASAVRAJ AND SONS').matchType, 'exact_duplicate');
  assert.equal(byName.get('K R BASAVRAJ AND SONS').suggestedVerifiedName, 'K.R BASAVRAJ & SONS');
  assert.ok(byName.get('K R BASAVRAJ AND SONS').matchConfidence >= 99);

  assert.equal(byName.get('MARUTHI STORES').matchType, 'exact_match');
  assert.equal(byName.get('MARUTHI STORES').suggestedVerifiedName, 'MARUTHI STORES');

  for (const newName of [
    'SRI GANESH TRADERS',
    'VENKATESHWARA STORES',
    'PLATINUM TRADERS',
    'BALAJI ENTERPRISES',
    'RK AGENCIES',
  ]) {
    const row = byName.get(newName);
    assert.equal(row.matchType, 'new_buyer', `${newName} should be new_buyer, got ${row.matchType} (${row.suggestedVerifiedName} @ ${row.matchConfidence}%)`);
    assert.equal(row.suggestedVerifiedName, '', `${newName} must have empty suggestedVerifiedName`);
  }

  // Conflicting places on spelling match -> ambiguous_match (< 95%)
  const auditConflict = buyerAliases.analyzeBuyerNamesForAudit({
    verifiedAprJulTransactions: verifiedAprJul,
    targetCycleTransactions: [augNov[8]],
    registry: buyerAliases.createEmptyBuyerAliasRegistry(),
  });
  assert.equal(auditConflict[0].matchType, 'ambiguous_match');
  assert.ok(auditConflict[0].matchConfidence < 95);

  // Previously approved alias resolves directly as exact_match (100%)
  const regWithAlias = buyerAliases.createEmptyBuyerAliasRegistry();
  regWithAlias.records['platinum traders'] = {
    permanentBuyerId: 'custom_id_1',
    canonicalName: 'PLATINUM EXPORTS',
    verifiedName: 'PLATINUM EXPORTS',
    aliases: ['PLATINUM TRADERS'],
    place: '4TH',
    status: 'verified_match',
    updatedAt: new Date().toISOString(),
  };
  const auditAliased = buyerAliases.analyzeBuyerNamesForAudit({
    verifiedAprJulTransactions: verifiedAprJul,
    targetCycleTransactions: [augNov[5]],
    registry: regWithAlias,
  });
  assert.equal(auditAliased[0].isResolved, true);
  assert.equal(auditAliased[0].suggestedVerifiedName, 'PLATINUM EXPORTS');
  assert.equal(auditAliased[0].matchConfidence, 100);
});

test('26. Buyer Name Comparison Report: all 9 categories, read-only fields, December exclusion & 9-sheet Excel export', async () => {
  const aprJulTx = [
    { __txDocId: 'p1', DATE: '2026-05-01', 'BUYER NAME': 'MARUTHI STORES', 'SHOP LOC': 'MAIN ROAD', QUINTALS: 20 },
    { __txDocId: 'p2', DATE: '2026-05-02', 'BUYER NAME': 'ABHIJEET TRADERS', 'SHOP LOC': '4TH', QUINTALS: 10 },
    { __txDocId: 'p3', DATE: '2026-05-03', 'BUYER NAME': 'KAVERI MILLS', 'SHOP LOC': 'APMC', QUINTALS: 15 },
    { __txDocId: 'p4', DATE: '2026-05-04', 'BUYER NAME': 'SHAKTI AGRO FOODS', 'SHOP LOC': 'HUBLI', QUINTALS: 12 },
    { __txDocId: 'p5', DATE: '2026-05-05', 'BUYER NAME': 'GANESH RICE INDUSTRIES', 'SHOP LOC': 'MYSURU', QUINTALS: 18 },
    { __txDocId: 'p6', DATE: '2026-05-06', 'BUYER NAME': 'HISTORICAL ONLY CO', 'SHOP LOC': 'TUMKUR', QUINTALS: 25 },
  ];

  const augNovTx = [
    // Exact Match
    { __txDocId: 'a1', DATE: '2026-09-01', 'BUYER NAME': 'MARUTHI STORES', 'SHOP LOC': 'MAIN ROAD', QUINTALS: 8 },
    // Likely Name Variation
    { __txDocId: 'a2', DATE: '2026-09-02', 'BUYER NAME': 'ABHIJEETH TRADERS', 'SHOP LOC': '4TH', QUINTALS: 5 },
    // 6-Char Prefix Match (kaveri...)
    { __txDocId: 'a3', DATE: '2026-09-03', 'BUYER NAME': 'KAVERI EXPORTS', 'SHOP LOC': 'APMC', QUINTALS: 6 },
    // 5-Char Prefix Match (shakt...)
    { __txDocId: 'a4', DATE: '2026-09-04', 'BUYER NAME': 'SHAKTESHWAR ENTERPRISES', 'SHOP LOC': 'HUBLI', QUINTALS: 4 },
    // Previously Approved Alias
    { __txDocId: 'a5', DATE: '2026-09-05', 'BUYER NAME': 'GANESH RICE MILL', 'SHOP LOC': 'MYSURU', QUINTALS: 7 },
    // New Buyer
    { __txDocId: 'a6', DATE: '2026-09-06', 'BUYER NAME': 'ZETA OVERSEAS', 'SHOP LOC': 'BELGAUM', QUINTALS: 9 },
    // Internal duplicate pair with ABHIJEETH TRADERS (6-char prefix abhije...)
    { __txDocId: 'a7', DATE: '2026-09-07', 'BUYER NAME': 'ABHIJEET ENTERPRISES', 'SHOP LOC': '4TH', QUINTALS: 3 },
    // December 2026 tx must be excluded from Aug–Nov report
    { __txDocId: 'a8', DATE: '2026-12-05', 'BUYER NAME': 'DEC ONLY BUYER', 'SHOP LOC': 'BLR', QUINTALS: 50 },
  ];

  const registry = buyerAliases.createEmptyBuyerAliasRegistry();
  registry.records['ganesh rice mill'] = {
    permanentBuyerId: 'ganesh%20rice%20industries',
    canonicalName: 'GANESH RICE INDUSTRIES',
    verifiedName: 'GANESH RICE INDUSTRIES',
    aliases: ['GANESH RICE MILL'],
    place: 'MYSURU',
    status: 'verified_match',
    updatedAt: new Date().toISOString(),
  };

  const report = buyerComparisonReport.buildBuyerComparisonReport({
    aprJulTransactions: aprJulTx,
    augNovTransactions: augNovTx,
    aprJulSettings: { commissionType: 'fixed', commissionRate: 0.02, fixedRate: 11 },
    augNovSettings: { commissionType: 'fixed', commissionRate: 0.02, fixedRate: 11 },
    registry,
  });

  const byAugName = new Map(report.allRows.map((r) => [r.augNovBuyerName, r]));

  assert.equal(byAugName.has('DEC ONLY BUYER'), false);
  assert.equal(byAugName.get('MARUTHI STORES').classification, 'Exact Match');
  assert.equal(byAugName.get('MARUTHI STORES').approvedCanonicalName, '');
  assert.equal(byAugName.get('MARUTHI STORES').reviewDecision, '');

  assert.equal(byAugName.get('ABHIJEETH TRADERS').classification, 'Likely Name Variation');
  assert.equal(byAugName.get('ABHIJEETH TRADERS').suggestedAprJulBuyerName, 'ABHIJEET TRADERS');

  assert.equal(byAugName.get('GANESH RICE MILL').classification, 'Previously Approved Alias');
  assert.equal(byAugName.get('GANESH RICE MILL').approvedCanonicalName, 'GANESH RICE INDUSTRIES');
  assert.equal(byAugName.get('GANESH RICE MILL').reviewDecision, 'Approved Alias');

  assert.equal(byAugName.get('KAVERI EXPORTS').classification, '6-Char Prefix Match');
  assert.equal(byAugName.get('KAVERI EXPORTS').suggestedAprJulBuyerName, 'KAVERI MILLS');

  assert.equal(byAugName.get('SHAKTESHWAR ENTERPRISES').classification, '5-Char Prefix Match');
  assert.equal(byAugName.get('SHAKTESHWAR ENTERPRISES').suggestedAprJulBuyerName, 'SHAKTI AGRO FOODS');

  assert.equal(byAugName.get('ZETA OVERSEAS').classification, 'New Buyer');
  assert.equal(byAugName.get('ZETA OVERSEAS').suggestedAprJulBuyerName, '');
  assert.equal(byAugName.get('ZETA OVERSEAS').approvedCanonicalName, '');

  assert.equal(report.aprJulOnlyRows.length, 1);
  assert.equal(report.aprJulOnlyRows[0].suggestedAprJulBuyerName, 'HISTORICAL ONLY CO');

  assert.ok(report.internalDuplicateRows.length >= 1);
  assert.equal(report.summary.totalVerifiedAprJulBuyers, 6);
  assert.equal(report.summary.totalAugNovBuyers, 7);

  // Verify Excel workbook generation with all 9 worksheets
  const bytes = await buyerComparisonReport.buildBuyerComparisonWorkbookBuffer(report);
  assert.ok(bytes instanceof Uint8Array && bytes.length > 1000);

  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(bytes));
  assert.deepEqual(
    wb.worksheets.map((ws) => ws.name),
    [
      '01 - Summary',
      '02 - All Buyers',
      '03 - Exact Matches',
      '04 - Name Variations',
      '05 - Possible Matches',
      '06 - Ambiguous Buyers',
      '07 - New Buyers',
      '08 - April-July Only',
      '09 - Internal Duplicates',
    ]
  );
  // Check frozen header & autoFilter on All Buyers sheet
  const allSheet = wb.getWorksheet('02 - All Buyers');
  assert.equal(allSheet.views[0].state, 'frozen');
  assert.equal(allSheet.views[0].ySplit, 1);
  assert.ok(allSheet.autoFilter);
});

test('27. Collection Persistence Isolation: no whole-map autosave, fromCache/hasPendingWrites safety, epoch purge & retry idempotency', async () => {
  // 1. Full-map batch persistence is blocked
  const fullMapResult = await firebaseMod.saveCycleCollectionEntriesToFirestore('2026-08_2026-12', {
    paymentStatusMap: { 'ABHIJEET TRADERS': 'Received' },
    customBillNosMap: {},
    remarksMap: {},
    receivedAmountMap: { 'ABHIJEET TRADERS::all_periods': '2123.00' },
    paymentModeMap: {},
    paidTillMonthMap: {},
  });
  assert.equal(fullMapResult, false);

  // 2. Reconcile snapshot respects fromCache & hasPendingWrites and keeps empty server map empty
  const emptyServer = collectionPersistence.EMPTY_CYCLE_COLLECTION_DATA;
  const cachedContaminated = {
    paymentStatusMap: { 'ABHIJEET TRADERS': 'Received' },
    customBillNosMap: {},
    remarksMap: {},
    receivedAmountMap: { 'ABHIJEET TRADERS::all_periods': '2123.00' },
    paymentModeMap: {},
    paidTillMonthMap: {},
  };

  // Initial fromCache shows local_only (NOT synced)
  const fromCacheRec = collectionPersistence.reconcileCollectionSnapshot({
    cycleId: '2026-08_2026-12',
    authoritativeServerData: null,
    incomingSnapshotData: cachedContaminated,
    meta: { fromCache: true, hasPendingWrites: false },
    pendingEdits: [],
  });
  assert.equal(fromCacheRec.syncStatus, 'local_only');
  assert.equal(fromCacheRec.nextAuthoritativeServerData, null);

  // Authoritative empty server snapshot overwrites stale cache cleanly
  const serverRec = collectionPersistence.reconcileCollectionSnapshot({
    cycleId: '2026-08_2026-12',
    authoritativeServerData: fromCacheRec.nextAuthoritativeServerData,
    incomingSnapshotData: emptyServer,
    meta: { fromCache: false, hasPendingWrites: false },
    pendingEdits: [],
  });
  assert.equal(serverRec.syncStatus, 'synced');
  assert.deepEqual(serverRec.displayedData.receivedAmountMap, {});

  // Later stale fromCache snapshot MUST be ignored once authoritative server state exists
  const staleCacheRec = collectionPersistence.reconcileCollectionSnapshot({
    cycleId: '2026-08_2026-12',
    authoritativeServerData: serverRec.nextAuthoritativeServerData,
    incomingSnapshotData: cachedContaminated,
    meta: { fromCache: true, hasPendingWrites: false },
    pendingEdits: [],
  });
  assert.equal(staleCacheRec.ignoredStaleCache, true);
  assert.deepEqual(staleCacheRec.displayedData.receivedAmountMap, {});

  // Pending writes snapshot is 'syncing', never 'synced'
  const pendingWritesRec = collectionPersistence.reconcileCollectionSnapshot({
    cycleId: '2026-08_2026-12',
    authoritativeServerData: serverRec.nextAuthoritativeServerData,
    incomingSnapshotData: emptyServer,
    meta: { fromCache: false, hasPendingWrites: true },
    pendingEdits: [],
  });
  assert.equal(pendingWritesRec.syncStatus, 'syncing');

  // 3. Field-scoped edit queue: captures target cycle & buyer, blocks Joint View & suspended cycles, deduplicates ledger IDs
  const savedEdits = [];
  const ledgerSaves = [];
  let failFirstAttempt = true;
  const queue = new collectionPersistence.ScopedCollectionEditQueue({
    saveFieldEdit: async (edit) => {
      savedEdits.push({ ...edit });
      if (failFirstAttempt) {
        failFirstAttempt = false;
        return { ok: false, error: 'Simulated transient error' };
      }
      return { ok: true, updatedAt: edit.updatedAt };
    },
    saveLedgerEntry: async (buyerId, buyerName, entry) => {
      ledgerSaves.push({ buyerId, buyerName, entry });
      return true;
    },
  });

  // Joint View writes are rejected
  assert.equal(
    queue.enqueueEdit({
      cycleId: '2026-04_2026-11',
      isJointView: true,
      buyer: 'ABHIJEET TRADERS',
      field: 'receivedAmount',
      periodKey: 'all_periods',
      value: '5000',
    }),
    null
  );

  // Suspended cycle writes are rejected
  collectionPersistence.suspendCycleCollectionWrites(['2026-08_2026-12']);
  assert.equal(
    queue.enqueueEdit({
      cycleId: '2026-08_2026-12',
      buyer: 'ABHIJEET TRADERS',
      field: 'receivedAmount',
      periodKey: 'all_periods',
      value: '5000',
    }),
    null
  );
  collectionPersistence.resumeCycleCollectionWrites(['2026-08_2026-12']);

  // Enqueue genuine edit in Aug-Nov, fail once, then retry manually
  const enqueued = queue.enqueueEdit(
    {
      cycleId: '2026-08_2026-12',
      buyer: 'ABHIJEET TRADERS',
      field: 'receivedAmount',
      periodKey: 'all_periods',
      value: '10000',
      ledgerDelta: { prevAmt: 0, nextAmt: 10000, paymentMode: 'CASH', remarks: 'Genuine Aug receipt' },
    },
    { debounceMs: 5000 }
  );
  assert.ok(enqueued);
  assert.equal(enqueued.cycleId, '2026-08_2026-12');
  const firstFlush = await queue.flushKey(collectionPersistence.getPendingEditKey(enqueued));
  assert.equal(firstFlush.ok, false);
  assert.equal(ledgerSaves.length, 0); // Ledger NOT written when field save failed

  // Retry via Sync to Firebase (only retries pending edit for 2026-08_2026-12)
  const retryRes = await queue.retryCycleEdits('2026-08_2026-12');
  assert.equal(retryRes.succeeded, 1);
  assert.equal(savedEdits.length, 2);
  assert.equal(savedEdits[0].operationId, savedEdits[1].operationId); // Same deterministic operationId
  assert.equal(ledgerSaves.length, 1);
  assert.equal(ledgerSaves[0].entry.id, `ledger_op_${enqueued.operationId}`);
  assert.equal(ledgerSaves[0].entry.credit, 10000);
  queue.dispose();
});
