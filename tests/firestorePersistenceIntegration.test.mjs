import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const { initializeApp, deleteApp } = require('firebase/app');
const {
  getAuth,
  connectAuthEmulator,
  signInWithEmailAndPassword,
  signOut,
} = require('firebase/auth');
const {
  getFirestore,
  connectFirestoreEmulator,
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  setDoc,
  serverTimestamp,
  terminate,
} = require('firebase/firestore');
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
      if (fs.existsSync(resolvedTs)) return loadTsModule(path.relative(ROOT, resolvedTs));
      const resolvedTsx = path.resolve(dir, `${specifier}.tsx`);
      if (fs.existsSync(resolvedTsx)) return loadTsModule(path.relative(ROOT, resolvedTsx));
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
const jointView = loadTsModule('app/lib/jointView.ts');
const cycleReconciliation = loadTsModule('app/lib/cycleReconciliation.ts');
const collectionPersistence = loadTsModule('app/lib/collectionPersistence.ts');
const firebaseMod = loadTsModule('app/lib/firebase.ts');

function createMockLocalStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(String(k), String(v)); },
    removeItem: (k) => { store.delete(String(k)); },
    clear: () => { store.clear(); },
  };
}

async function createAuthUserOnEmulator({ authHost, projectId, localId, email, password }) {
  const url = `http://${authHost}/identitytoolkit.googleapis.com/v1/projects/${projectId}/accounts`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer owner',
    },
    body: JSON.stringify({ localId, email, password, emailVerified: true }),
  });
  if (!res.ok) {
    const txt = await res.text();
    if (!txt.includes('EMAIL_EXISTS') && !txt.includes('DUPLICATE')) {
      throw new Error(`Failed to create emulator user: ${res.status} ${txt}`);
    }
  }
}

test('E2E Firestore Emulator: recovery, cache invalidation, cycle switching, Joint View & genuine Aug ₹10,000 payment', async () => {
  const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST;
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  assert.ok(firestoreHost, 'FIRESTORE_EMULATOR_HOST must be set (run via firebase emulators:exec)');
  assert.ok(authHost, 'FIREBASE_AUTH_EMULATOR_HOST must be set (run via firebase emulators:exec)');

  const projectId = process.env.GCLOUD_PROJECT || 'brokerage-8a128';
  globalThis.window = globalThis;
  globalThis.localStorage = createMockLocalStorage();

  const [fsHost, fsPortStr] = firestoreHost.split(':');
  const testApp = initializeApp(
    { apiKey: 'demo-key', authDomain: 'demo.firebaseapp.com', projectId },
    `emu_${Date.now()}`
  );
  const auth = getAuth(testApp);
  connectAuthEmulator(auth, `http://${authHost}`, { disableWarnings: true });
  const db = getFirestore(testApp);
  connectFirestoreEmulator(db, fsHost, Number(fsPortStr));

  try {
  // Create & sign in as authorized admin UID matching firestore.rules
  await createAuthUserOnEmulator({
    authHost,
    projectId,
    localId: 'Ai0vWztAUTQch3EuqupOSpLCKOP2',
    email: 'admin-emu@brokerage.test',
    password: 'test-password-123',
  });
  await signInWithEmailAndPassword(auth, 'admin-emu@brokerage.test', 'test-password-123');

  // Verify security rule blocks unauthorized user writes
  const unauthUid = 'unauthorized-user-uid';
  await createAuthUserOnEmulator({
    authHost,
    projectId,
    localId: unauthUid,
    email: 'unauth-emu@brokerage.test',
    password: 'test-password-123',
  });
  await signInWithEmailAndPassword(auth, 'unauth-emu@brokerage.test', 'test-password-123');
  await assert.rejects(
    () =>
      setDoc(doc(db, 'billing_cycles', '2026-08_2026-12', 'collection_entries', 'TEST%20BUYER'), {
        buyer: 'TEST BUYER',
        updatedAt: new Date().toISOString(),
      }),
    /PERMISSION_DENIED|Missing or insufficient permissions/i
  );

  // Switch back to authorized admin
  await signOut(auth);
  await signInWithEmailAndPassword(auth, 'admin-emu@brokerage.test', 'test-password-123');

  // 1. Seed cycles, transactions, legacy baseline, April-July (₹10,42,745.24), and contaminated Aug (₹10,42,745.24)
  const aprCycleId = billingCycles.HISTORICAL_CYCLE_ID;
  const augCycleId = billingCycles.NEW_CYCLE_ID;
  await setDoc(doc(db, 'billing_cycles', aprCycleId), { id: aprCycleId, name: 'April – July 2026' });
  await setDoc(doc(db, 'billing_cycles', augCycleId), { id: augCycleId, name: 'August – November 2026' });

  const aprBuyers = [
    { buyer: 'NAVEEN & CO', recv: '2668.69', mode: 'CHQEE', status: 'Received', bill: '130' },
    { buyer: 'ABHIJEET TRADERS', recv: '2123.00', mode: 'CASH', status: 'Received', bill: '' },
    { buyer: 'BULK HISTORICAL', recv: String((1042745.24 - 2668.69 - 2123.00).toFixed(2)), mode: 'CASH', status: 'Received', bill: '' },
  ];

  // Seed transactions cleanly separated by cycle
  await setDoc(doc(db, 'billing_cycles', aprCycleId, 'transactions', 'tx_apr_1'), {
    DATE: '2026-05-10',
    'BUYER NAME': 'ABHIJEET TRADERS',
    QUINTALS: 500,
    cycleId: aprCycleId,
  });
  await setDoc(doc(db, 'billing_cycles', aprCycleId, 'transactions', 'tx_apr_2'), {
    DATE: '2026-05-12',
    'BUYER NAME': 'NAVEEN & CO',
    QUINTALS: 300,
    cycleId: aprCycleId,
  });
  await setDoc(doc(db, 'billing_cycles', aprCycleId, 'transactions', 'tx_apr_3'), {
    DATE: '2026-05-15',
    'BUYER NAME': 'BULK HISTORICAL',
    QUINTALS: 100000,
    cycleId: aprCycleId,
  });
  await setDoc(doc(db, 'billing_cycles', augCycleId, 'transactions', 'tx_aug_1'), {
    DATE: '2026-09-10',
    'BUYER NAME': 'ABHIJEET TRADERS',
    QUINTALS: 2000,
    cycleId: augCycleId,
  });

  const legacyData = {
    receivedAmountMap: Object.fromEntries(aprBuyers.map((b) => [b.buyer, b.recv])),
    'receivedAmountMap.NAVEEN & CO': '2261.60', // Conflicting legacy dotted field
    paymentModeMap: Object.fromEntries(aprBuyers.map((b) => [b.buyer, b.mode])),
    paymentStatusMap: Object.fromEntries(aprBuyers.map((b) => [b.buyer, b.status])),
    customBillNosMap: Object.fromEntries(aprBuyers.filter((b) => b.bill).map((b) => [b.buyer, b.bill])),
    remarksMap: {},
    paidTillMonthMap: {},
    updatedAt: '2026-12-19T18:00:00.000Z',
  };

  const contaminatedTs = '2026-12-20T17:03:12.381Z';
  const aprDocs = [];
  const augDocs = [];

  for (const b of aprBuyers) {
    const id = billingCycles.encodeFirestoreDocId(b.buyer);
    const aprEntry = {
      buyer: b.buyer,
      paymentStatus: b.status,
      paymentMode: b.mode,
      customBillNo: b.bill,
      receivedAmountByPeriod: { all_periods: b.recv },
      updatedAt: '2026-12-19T20:17:02.343Z',
    };
    const augContam = {
      buyer: b.buyer,
      paymentStatus: 'Not Received',
      paymentMode: b.mode,
      remark: '',
      paidTillMonth: 'None',
      receivedAmountByPeriod: { all_periods: b.recv },
      updatedAt: contaminatedTs,
    };
    await setDoc(doc(db, 'billing_cycles', aprCycleId, 'collection_entries', id), aprEntry);
    await setDoc(doc(db, 'billing_cycles', augCycleId, 'collection_entries', id), augContam);
    aprDocs.push({ id, data: aprEntry });
    augDocs.push({ id, data: augContam });
  }

  // Inject contaminated August localStorage cache (as an old open browser session would have)
  localStorage.setItem(
    billingCycles.getCycleStorageKey(augCycleId, 'collection_receivedAmountMap'),
    JSON.stringify({
      'NAVEEN & CO::all_periods': '2668.69',
      'ABHIJEET TRADERS::all_periods': '2123.00',
    })
  );

  // 2. Verify blocked full-map save & zero automatic writes on cycle switch / cached snapshot
  assert.equal(
    await firebaseMod.saveCycleCollectionEntriesToFirestore(augCycleId, {
      paymentStatusMap: {},
      customBillNosMap: {},
      remarksMap: {},
      receivedAmountMap: { 'ABHIJEET TRADERS::all_periods': '2123.00' },
      paymentModeMap: {},
      paidTillMonthMap: {},
    }),
    false
  );

  // 3. Build dry-run & execute transactional recovery against real Firestore Emulator
  const plan = cycleReconciliation.buildCycleRecoveryPlan({
    legacyData,
    aprJulDocs: aprDocs,
    augDecDocs: augDocs,
    augNovDocs: [],
    buyerLedgerDocs: [],
  });
  assert.equal(plan.legacyTotalReceived, 1042745.24);
  assert.equal(plan.aprJulExistingTotal, 1042745.24);
  assert.equal(plan.augNovExistingTotal, 1042745.24);
  assert.equal(plan.conflicts.length, 1); // NAVEEN & CO legacy conflict flagged

  const recResult = await cycleReconciliation.executeCycleRecoveryPlan(plan, { firestoreOverride: db });
  assert.equal(recResult.aprJulRestored, 0); // Historical Apr-Jul preserved untouched
  assert.equal(recResult.augCleared, 3); // All 3 contaminated Aug docs (incl. NAVEEN & CO) cleared transactionally

  // 4. Verify live Firestore state after recovery
  const aprSnapAfter = await getDocs(collection(db, 'billing_cycles', aprCycleId, 'collection_entries'));
  const augSnapAfter = await getDocs(collection(db, 'billing_cycles', augCycleId, 'collection_entries'));
  const augCycleDoc = (await getDoc(doc(db, 'billing_cycles', augCycleId))).data();
  assert.ok(augCycleDoc.collectionRecoveryVersion, 'Server recovery version must be stamped');

  const extractMapFromSnap = (snap) => {
    const entries = {
      paymentStatusMap: {},
      customBillNosMap: {},
      remarksMap: {},
      receivedAmountMap: {},
      paymentModeMap: {},
      paidTillMonthMap: {},
    };
    const updatedAtByBuyer = {};
    snap.forEach((d) => {
      const data = d.data();
      if (!data.buyer) return;
      if (data.updatedAt) updatedAtByBuyer[data.buyer] = data.updatedAt;
      if (data.paymentStatus) entries.paymentStatusMap[data.buyer] = data.paymentStatus;
      if (data.paymentMode) entries.paymentModeMap[data.buyer] = data.paymentMode;
      if (data.receivedAmountByPeriod) {
        for (const [k, v] of Object.entries(data.receivedAmountByPeriod)) {
          entries.receivedAmountMap[firebaseMod.makeReceivedAmountMapKey(data.buyer, k)] = String(v);
        }
      }
    });
    return { entries, updatedAtByBuyer };
  };

  const aprData = extractMapFromSnap(aprSnapAfter);
  const augData = extractMapFromSnap(augSnapAfter);

  const sumRecv = (map) =>
    Math.round(Object.values(map).reduce((s, v) => s + (parseFloat(v) || 0), 0) * 100) / 100;

  assert.equal(sumRecv(aprData.entries.receivedAmountMap), 1042745.24);
  assert.equal(aprData.entries.receivedAmountMap['NAVEEN & CO::all_periods'], '2668.69');
  assert.equal(sumRecv(augData.entries.receivedAmountMap), 0); // NAVEEN & CO & all Aug receipts cleared to 0.00!

  // 5. Simulate Second Browser Session opening with stale contaminated localStorage cache
  const session2LocalStorage = createMockLocalStorage();
  session2LocalStorage.setItem(
    billingCycles.getCycleStorageKey(augCycleId, 'collection_receivedAmountMap'),
    JSON.stringify({ 'ABHIJEET TRADERS::all_periods': '2123.00', 'NAVEEN & CO::all_periods': '2668.69' })
  );
  globalThis.localStorage = session2LocalStorage;
  const purged = collectionPersistence.reconcileCycleRecoveryVersionInLocalCache(
    augCycleId,
    augCycleDoc.collectionRecoveryVersion
  );
  assert.equal(purged, true);
  assert.equal(
    session2LocalStorage.getItem(billingCycles.getCycleStorageKey(augCycleId, 'collection_receivedAmountMap')),
    null
  );

  // Confirm Joint View reflects ₹10,42,745.24 before new Aug payments
  const augTxDocs = (await getDocs(collection(db, 'billing_cycles', augCycleId, 'transactions'))).docs.map((d) => d.data());
  const aprTxDocs = (await getDocs(collection(db, 'billing_cycles', aprCycleId, 'transactions'))).docs.map((d) => d.data());

  const computeJointReceived = (augEntries) => {
    const aprDef = billingCycles.DEFAULT_BILLING_CYCLES.find((c) => c.id === aprCycleId);
    const augDef = billingCycles.DEFAULT_BILLING_CYCLES.find((c) => c.id === augCycleId);
    const jv = jointView.computeJointViewBuyerAggregations({
      sources: [
        { cycle: aprDef, transactions: aprTxDocs, collectionEntries: aprData.entries, settings: { commissionType: 'fixed', commissionRate: 0.02, fixedRate: 11 } },
        { cycle: augDef, transactions: augTxDocs, collectionEntries: augEntries, settings: { commissionType: 'fixed', commissionRate: 0.02, fixedRate: 11 } },
      ],
      selectedMonths: ['all'],
      isAllMonths: true,
    });
    return Math.round(jv.buyers.reduce((s, b) => s + b.receivedAmt, 0) * 100) / 100;
  };
  assert.equal(computeJointReceived(augData.entries), 1042745.24);

  // 6. Test transactional stale-write protection + record genuine ₹10,000 Aug payment & verify idempotent retry
  const staleRes = await firebaseMod.saveCycleBuyerFieldUpdateToFirestore(
    {
      operationId: 'stale_op_1',
      cycleId: augCycleId,
      permanentBuyerId: billingCycles.encodeFirestoreDocId('abhijeet traders'),
      buyer: 'ABHIJEET TRADERS',
      field: 'receivedAmount',
      periodKey: 'all_periods',
      value: '2123.00',
      expectedUpdatedAt: contaminatedTs, // Stale timestamp from before recovery!
      createdAt: contaminatedTs,
      updatedAt: new Date().toISOString(),
      status: 'pending',
      retryCount: 0,
    },
    db
  );
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.conflict, true);

  // Now record genuine ₹10,000 payment with current updatedAt + retry idempotency on ledger
  const ledgerWrites = new Map();
  const q = new collectionPersistence.ScopedCollectionEditQueue({
    saveFieldEdit: (edit) => firebaseMod.saveCycleBuyerFieldUpdateToFirestore(edit, db),
    saveLedgerEntry: async (buyerId, buyerName, entry) => {
      await setDoc(doc(db, 'buyers', buyerId, 'ledger', entry.id), {
        ...entry,
        serverTimestamp: serverTimestamp(),
      });
      ledgerWrites.set(entry.id, entry);
      return true;
    },
  });

  const genuineEdit = q.enqueueEdit(
    {
      cycleId: augCycleId,
      buyer: 'ABHIJEET TRADERS',
      field: 'receivedAmount',
      periodKey: 'all_periods',
      value: '10000',
      expectedUpdatedAt: augData.updatedAtByBuyer['ABHIJEET TRADERS'],
      ledgerDelta: { prevAmt: 0, nextAmt: 10000, paymentMode: 'CASH', remarks: 'Genuine Aug receipt' },
    },
    { immediate: false, debounceMs: 50 }
  );
  await q.flushKey(collectionPersistence.getPendingEditKey(genuineEdit));
  // Simulate retry of exact same operationId (must NOT double-credit ledger!)
  await firebaseMod.saveCycleBuyerFieldUpdateToFirestore(
    { ...genuineEdit, status: 'pending' },
    db
  );

  const augSnapFinal = await getDocs(collection(db, 'billing_cycles', augCycleId, 'collection_entries'));
  const augDataFinal = extractMapFromSnap(augSnapFinal);
  const abhijeetLedgerSnap = await getDocs(
    collection(db, 'buyers', billingCycles.encodeFirestoreDocId('abhijeet traders'), 'ledger')
  );

  assert.equal(sumRecv(aprData.entries.receivedAmountMap), 1042745.24);
  assert.equal(sumRecv(augDataFinal.entries.receivedAmountMap), 10000);
  assert.equal(computeJointReceived(augDataFinal.entries), 1052745.24);
  assert.equal(abhijeetLedgerSnap.size, 1);
  assert.equal(abhijeetLedgerSnap.docs[0].data().credit, 10000);

  // Confirm live onSnapshot listener reports fromCache: false, hasPendingWrites: false after commit
  const metaCheck = await new Promise((resolve, reject) => {
    const unsub = onSnapshot(
      collection(db, 'billing_cycles', augCycleId, 'collection_entries'),
      { includeMetadataChanges: true },
      (snap) => {
        if (!snap.metadata.fromCache && !snap.metadata.hasPendingWrites) {
          unsub();
          resolve(snap.metadata);
        }
      },
      reject
    );
  });
  assert.equal(metaCheck.fromCache, false);
  assert.equal(metaCheck.hasPendingWrites, false);

  q.dispose();
  } finally {
    await terminate(db).catch(() => {});
    await deleteApp(testApp).catch(() => {});
    if (firebaseMod.db) await terminate(firebaseMod.db).catch(() => {});
    if (firebaseMod.app) await deleteApp(firebaseMod.app).catch(() => {});
  }
});
