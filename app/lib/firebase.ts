import { initializeApp, getApps, getApp, FirebaseApp } from 'firebase/app';
import {
  getAuth,
  Auth,
  User,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  setPersistence,
  browserLocalPersistence,
} from 'firebase/auth';
import {
  getFirestore,
  Firestore,
  collection,
  doc,
  setDoc,
  getDoc,
  getDocs,
  onSnapshot,
  writeBatch,
  runTransaction,
  deleteField,
  serverTimestamp,
} from 'firebase/firestore';
import {
  BillingCycle,
  CycleCollectionEntriesData,
  GeneratedBillRecord,
  encodeFirestoreDocId,
  normalizePartyName,
  buildTransactionDocId,
  computeTransactionFingerprint,
} from './billingCycles';
import type {
  CollectionSnapshotMeta,
  FieldSaveResult,
  PendingBuyerFieldEdit,
} from './collectionPersistence';
import {
  isCycleCollectionWriteSuspended,
  isWriteProtectedCycle,
} from './collectionPersistence';
import type {
  BulkBillingConfig,
} from './buyerPeriodConfig';
import type {
  BuyerAliasRegistry,
} from './buyerAliases';
import type {
  BuyerBillingCycle,
  BuyerDetailState,
  BuyerLedgerEntry,
  PaymentRecord,
} from './buyerLedger';

const firebaseConfig = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY || "AIzaSyBc3358UvZuMDbvp1dMcayXcACNyjzcAW4",
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN || "brokerage-8a128.firebaseapp.com",
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || "brokerage-8a128",
  storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || "brokerage-8a128.firebasestorage.app",
  messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID || "974128985020",
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID || "1:974128985020:web:5f512fdba5fb02fa79f1b9",
  measurementId: process.env.NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID || "G-2SETKFB2Z5"
};

export const isFirebaseConfigured = (): boolean => {
  return Boolean(firebaseConfig.projectId && firebaseConfig.apiKey);
};

let app: FirebaseApp | null = null;
let db: Firestore | null = null;
let auth: Auth | null = null;

if (typeof window !== 'undefined' || isFirebaseConfigured()) {
  try {
    if (isFirebaseConfigured()) {
      app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
      db = getFirestore(app);
      if (typeof window !== 'undefined') {
        auth = getAuth(app);
        setPersistence(auth, browserLocalPersistence).catch(() => {});
      }
    }
  } catch (err) {
    console.warn('Firebase initialization skipped or failed:', err);
  }
}

export { app, db, auth };

export function getAuthorizedAdminUids(): string[] {
  const raw = process.env.NEXT_PUBLIC_ADMIN_UIDS || '';
  return raw
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);
}

export function isAuthorizedAdminUid(uid?: string | null): boolean {
  if (!uid) return false;
  const allowed = getAuthorizedAdminUids();
  if (allowed.length === 0) return false;
  return allowed.includes(uid);
}

export function subscribeToAuthState(
  onUser: (user: User | null) => void
): () => void {
  if (!auth) {
    onUser(null);
    return () => {};
  }
  return onAuthStateChanged(auth, onUser);
}

export async function signInAdminWithEmail(
  email: string,
  password: string
): Promise<{ user: User; authorized: boolean }> {
  if (!auth) {
    throw new Error('Firebase Authentication is not configured.');
  }
  await setPersistence(auth, browserLocalPersistence);
  const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
  const authorized = isAuthorizedAdminUid(cred.user.uid);
  if (!authorized) {
    await signOut(auth);
  }
  return { user: cred.user, authorized };
}

export async function signOutAdmin(): Promise<void> {
  if (!auth) return;
  await signOut(auth);
}

export interface CollectionEntriesData {
  paymentStatusMap: Record<string, 'Received' | 'Not Received'>;
  customBillNosMap: Record<string, string>;
  remarksMap: Record<string, string>;
  receivedAmountMap: Record<string, string>;
  paymentModeMap: Record<string, 'CHQEE' | 'CASH'>;
  paidTillMonthMap: Record<string, string>;
  updatedAt?: string;
}

export interface CycleBuyerEntryDoc {
  buyer: string;
  paymentStatus?: 'Received' | 'Not Received';
  customBillNo?: string;
  remark?: string;
  receivedAmountByPeriod?: Record<string, string>;
  paymentMode?: 'CHQEE' | 'CASH';
  paidTillMonth?: string;
  migratedFromLegacy?: boolean;
  createdAt?: string | null;
  updatedAt: string;
  lastPaymentAt?: string | null;
}

const LEGACY_COLLECTION_DOC_NAME = 'collection_master_entries';
const BATCH_CHUNK_SIZE = 400;
export const ALL_PERIODS_KEY = 'all_periods';

const RESERVED_FIRESTORE_KEY_RE = /^__.*__$/;

const INTERNAL_TX_KEY_MAP: Record<string, string> = {
  __BUYER_NORM__: '_buyerNorm',
  __txFingerprint: '_txFingerprint',
  __datasetId: '_datasetId',
  __sheetName: '_sheetName',
  __rowIndex: '_rowIndex',
  __missingInLatestReupload: '_missingInLatestReupload',
  __all__: ALL_PERIODS_KEY,
};

/**
 * Recursively sanitize any plain object/array so no undefined values or
 * Firestore-reserved `__.*__` field names exist anywhere in the payload.
 */
export function sanitizeFirestorePayload<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeFirestorePayload(item)) as unknown as T;
  }
  if (value instanceof Date || typeof value !== 'object') {
    return value;
  }
  // Preserve Firestore FieldValue sentinels (e.g. serverTimestamp())
  if (Object.getPrototypeOf(value) !== Object.prototype) {
    return value;
  }

  const out: Record<string, any> = {};
  Object.keys(value as Record<string, any>).forEach((key) => {
    const val = (value as Record<string, any>)[key];
    if (val === undefined || key === '__txDocId') return;

    let safeKey = INTERNAL_TX_KEY_MAP[key] || key;
    if (RESERVED_FIRESTORE_KEY_RE.test(safeKey)) {
      safeKey = `_${safeKey.replace(/^_+|_+$/g, '') || 'field'}`;
    }
    out[safeKey] = sanitizeFirestorePayload(val);
  });
  return out as T;
}

/**
 * Serialize a transaction row into a Firestore-safe document payload.
 */
export function serializeTransactionForFirestore(
  row: Record<string, any>,
  cycleId: string,
  rowIndex: number,
  fingerprint: string
): Record<string, any> {
  const sanitized = sanitizeFirestorePayload(row) as Record<string, any>;
  sanitized._txFingerprint = sanitized._txFingerprint || fingerprint;
  sanitized._rowIndex = typeof sanitized._rowIndex === 'number' ? sanitized._rowIndex : rowIndex;
  sanitized.cycleId = cycleId;
  return sanitized;
}

export function makeReceivedAmountMapKey(buyer: string, periodKey: string): string {
  return `${buyer}::${periodKey}`;
}

export function parseReceivedAmountMapKey(mapKey: string): { buyer: string; periodKey: string } {
  const sepIdx = mapKey.lastIndexOf('::');
  if (sepIdx === -1) {
    return { buyer: mapKey, periodKey: ALL_PERIODS_KEY };
  }
  const rawPeriod = mapKey.slice(sepIdx + 2);
  return {
    buyer: mapKey.slice(0, sepIdx),
    periodKey: rawPeriod === '__all__' ? ALL_PERIODS_KEY : rawPeriod,
  };
}

/**
 * Read-only fetch of the legacy collections/collection_master_entries document.
 * Never modifies or deletes the legacy document.
 */
export const fetchLegacyCollectionMasterEntries = async (): Promise<CollectionEntriesData | null> => {
  if (!db) return null;
  const docRef = doc(db, 'collections', LEGACY_COLLECTION_DOC_NAME);
  const snap = await getDoc(docRef);
  if (!snap.exists()) return null;
  return snap.data() as CollectionEntriesData;
};

/**
 * Subscribe to all billing cycles in Firestore.
 */
export const subscribeToBillingCycles = (
  onData: (cycles: BillingCycle[]) => void,
  onError?: (err: Error) => void
) => {
  if (!db) return () => {};
  const colRef = collection(db, 'billing_cycles');
  return onSnapshot(
    colRef,
    (snapshot) => {
      const list: BillingCycle[] = [];
      snapshot.forEach((d) => {
        const val = d.data() as BillingCycle;
        list.push({ ...val, id: val.id || d.id });
      });
      onData(list);
    },
    (error) => {
      console.warn('Firestore Billing Cycles Subscription Error:', error?.message || error);
      if (onError) onError(error);
    }
  );
};

/**
 * Create or update a billing cycle metadata document.
 */
export const saveBillingCycleToFirestore = async (cycle: BillingCycle): Promise<boolean> => {
  if (!db) return false;
  try {
    const docRef = doc(db, 'billing_cycles', cycle.id);
    await setDoc(
      docRef,
      sanitizeFirestorePayload({
        ...cycle,
        updatedAt: new Date().toISOString(),
      }),
      { merge: true }
    );
    return true;
  } catch (err) {
    console.error(`Failed to save billing cycle ${cycle.id}:`, err);
    return false;
  }
};

/**
 * Subscribe to transactions for a specific billing cycle.
 */
export const subscribeToCycleTransactions = (
  cycleId: string,
  onData: (rows: any[]) => void,
  onError?: (err: Error) => void
) => {
  if (!db || !cycleId) return () => {};
  const colRef = collection(db, 'billing_cycles', cycleId, 'transactions');
  return onSnapshot(
    colRef,
    (snapshot) => {
      const rows: Array<{ __rowIndex?: number; [key: string]: any }> = [];
      snapshot.forEach((d) => {
        const data = d.data();
        rows.push({
          ...data,
          __txDocId: d.id,
          __txFingerprint: data._txFingerprint ?? data.__txFingerprint,
          __datasetId: data._datasetId ?? data.__datasetId,
          __sheetName: data._sheetName ?? data.__sheetName,
          __rowIndex: data._rowIndex ?? data.__rowIndex,
          __missingInLatestReupload: data._missingInLatestReupload ?? data.__missingInLatestReupload,
        });
      });
      rows.sort((a, b) => (a.__rowIndex ?? 0) - (b.__rowIndex ?? 0));
      onData(rows);
    },
    (error) => {
      console.warn(`Firestore Transactions Subscription Error (${cycleId}):`, error?.message || error);
      if (onError) onError(error);
    }
  );
};

/**
 * Persist transactions for a specific billing cycle as individual documents
 * in billing_cycles/{cycleId}/transactions/{transactionId}.
 */
export const saveCycleTransactionsToFirestore = async (
  cycleId: string,
  rows: any[],
  mode: 'append' | 'replace'
): Promise<boolean> => {
  if (!db || !cycleId) return false;
  try {
    const colRef = collection(db, 'billing_cycles', cycleId, 'transactions');

    if (mode === 'replace') {
      const existingSnap = await getDocs(colRef);
      const existingDocs = existingSnap.docs;
      for (let i = 0; i < existingDocs.length; i += BATCH_CHUNK_SIZE) {
        const batch = writeBatch(db);
        existingDocs.slice(i, i + BATCH_CHUNK_SIZE).forEach((d) => batch.delete(d.ref));
        await batch.commit();
      }
    }

    const fpCounts = new Map<string, number>();
    for (let i = 0; i < rows.length; i += BATCH_CHUNK_SIZE) {
      const batch = writeBatch(db);
      const chunk = rows.slice(i, i + BATCH_CHUNK_SIZE);
      chunk.forEach((row, offset) => {
        const rowIndex = i + offset;
        const fp = row.__txFingerprint || computeTransactionFingerprint(row);
        const count = fpCounts.get(fp) || 0;
        fpCounts.set(fp, count + 1);
        const docId = row.__txDocId || buildTransactionDocId(fp, count);
        const docRef = doc(colRef, docId);
        const cleanRow = serializeTransactionForFirestore(row, cycleId, rowIndex, fp);

        batch.set(docRef, cleanRow, { merge: true });
      });
      await batch.commit();
    }
    return true;
  } catch (err) {
    console.error(`Failed to save transactions for cycle ${cycleId}:`, err);
    return false;
  }
};

/**
 * Subscribe to collection entries for a specific billing cycle.
 */
export const subscribeToCycleCollectionEntries = (
  cycleId: string,
  onData: (data: CycleCollectionEntriesData, meta?: CollectionSnapshotMeta) => void,
  onError?: (err: Error) => void
) => {
  if (!db || !cycleId) return () => {};
  const colRef = collection(db, 'billing_cycles', cycleId, 'collection_entries');
  return onSnapshot(
    colRef,
    { includeMetadataChanges: true },
    (snapshot) => {
      const result: CycleCollectionEntriesData = {
        paymentStatusMap: {},
        customBillNosMap: {},
        remarksMap: {},
        receivedAmountMap: {},
        paymentModeMap: {},
        paidTillMonthMap: {},
      };
      const docUpdatedAtByBuyer: Record<string, string> = {};

      snapshot.forEach((d) => {
        const entry = d.data() as CycleBuyerEntryDoc;
        const buyer = entry.buyer;
        if (!buyer) return;

        if (entry.updatedAt) {
          docUpdatedAtByBuyer[buyer] = entry.updatedAt;
        }
        if (entry.paymentStatus !== undefined) {
          result.paymentStatusMap[buyer] = entry.paymentStatus;
        }
        if (entry.customBillNo !== undefined) {
          result.customBillNosMap[buyer] = entry.customBillNo;
        }
        if (entry.remark !== undefined) {
          result.remarksMap[buyer] = entry.remark;
        }
        if (entry.paymentMode !== undefined) {
          result.paymentModeMap[buyer] = entry.paymentMode;
        }
        if (entry.paidTillMonth !== undefined) {
          result.paidTillMonthMap[buyer] = entry.paidTillMonth;
        }
        if (entry.receivedAmountByPeriod) {
          Object.entries(entry.receivedAmountByPeriod).forEach(([periodKey, val]) => {
            if (val === undefined || val === null) return;
            const safePeriod = periodKey === '__all__' ? ALL_PERIODS_KEY : periodKey;
            result.receivedAmountMap[makeReceivedAmountMapKey(buyer, safePeriod)] = String(val);
          });
        }
      });

      onData(result, {
        fromCache: Boolean(snapshot.metadata?.fromCache),
        hasPendingWrites: Boolean(snapshot.metadata?.hasPendingWrites),
        isEmpty: snapshot.empty,
        docUpdatedAtByBuyer,
      });
    },
    (error) => {
      console.warn(`Firestore Collection Subscription Error (${cycleId}):`, error?.message || error);
      if (onError) onError(error);
    }
  );
};

/**
 * Transactionally save ONE explicit buyer field edit scoped strictly to `edit.cycleId`
 * and `edit.permanentBuyerId`. Never reads active UI cycle state and never writes
 * full collection maps.
 */
export const saveCycleBuyerFieldUpdateToFirestore = async (
  edit: PendingBuyerFieldEdit,
  firestoreOverride?: Firestore
): Promise<FieldSaveResult> => {
  const targetDb = firestoreOverride || db;
  if (!targetDb) {
    return { ok: false, error: 'Firestore is not configured.' };
  }
  if (isWriteProtectedCycle(edit.cycleId) || isCycleCollectionWriteSuspended(edit.cycleId)) {
    return { ok: false, error: `Writes blocked or suspended for cycle ${edit.cycleId}.` };
  }
  if (!edit.buyer || !edit.permanentBuyerId) {
    return { ok: false, error: 'Missing buyer identity for field update.' };
  }

  try {
    const entryId = encodeFirestoreDocId(edit.buyer);
    const docRef = doc(targetDb, 'billing_cycles', edit.cycleId, 'collection_entries', entryId);
    const nextUpdatedAt = edit.updatedAt || new Date().toISOString();

    await runTransaction(targetDb, async (tx) => {
      const snap = await tx.get(docRef);
      const current = snap.exists() ? (snap.data() as Record<string, any>) : null;

      if (current && current.lastOperationId === edit.operationId) {
        // Idempotent retry of the exact same operation
        return;
      }

      if (
        edit.expectedUpdatedAt &&
        current?.updatedAt &&
        current.updatedAt !== edit.expectedUpdatedAt
      ) {
        throw new Error(
          `CONFLICT: Document updated on server (${current.updatedAt} !== ${edit.expectedUpdatedAt}).`
        );
      }

      const patch: Record<string, any> = {
        buyer: edit.buyer,
        permanentBuyerId: edit.permanentBuyerId,
        billingCycleId: edit.cycleId,
        lastOperationId: edit.operationId,
        updatedAt: nextUpdatedAt,
        serverUpdatedAt: serverTimestamp(),
      };

      if (edit.createdAt && (!current || !current.createdAt)) {
        patch.createdAt = edit.createdAt;
      }
      if (edit.lastPaymentAt) {
        patch.lastPaymentAt = edit.lastPaymentAt;
      }

      switch (edit.field) {
        case 'paymentStatus':
          patch.paymentStatus = edit.value;
          break;
        case 'customBillNo':
          patch.customBillNo = edit.value;
          break;
        case 'remark':
          patch.remark = edit.value;
          break;
        case 'paymentMode':
          patch.paymentMode = edit.value;
          break;
        case 'paidTillMonth':
          patch.paidTillMonth = edit.value;
          break;
        case 'receivedAmount': {
          const safePeriodKey =
            !edit.periodKey || edit.periodKey === '__all__'
              ? ALL_PERIODS_KEY
              : edit.periodKey;
          patch.receivedAmountByPeriod = {
            [safePeriodKey]: edit.value === '' ? deleteField() : edit.value,
          };
          break;
        }
      }

      tx.set(docRef, sanitizeFirestorePayload(patch), { merge: true });
    });

    return { ok: true, updatedAt: nextUpdatedAt };
  } catch (err: any) {
    const msg = err?.message || 'Transaction failed';
    const isConflict = msg.startsWith('CONFLICT:');
    console.error(
      `Failed field update (${edit.field}) for ${edit.buyer} [${edit.permanentBuyerId}] in ${edit.cycleId}:`,
      msg
    );
    return { ok: false, conflict: isConflict, error: msg };
  }
};

/**
 * Save a single buyer's collection entry update scoped to a specific billing cycle.
 */
export const saveCycleBuyerEntryToFirestore = async (
  cycleId: string,
  buyer: string,
  updates: {
    paymentStatus?: 'Received' | 'Not Received';
    customBillNo?: string;
    remark?: string;
    receivedAmount?: { periodKey: string; val: string };
    paymentMode?: 'CHQEE' | 'CASH';
    paidTillMonth?: string;
    createdAt?: string;
    updatedAt?: string;
    lastPaymentAt?: string;
    operationId?: string;
  }
): Promise<boolean> => {
  if (!db || !cycleId || !buyer) return false;
  if (isWriteProtectedCycle(cycleId) || isCycleCollectionWriteSuspended(cycleId)) return false;
  try {
    const entryId = encodeFirestoreDocId(buyer);
    const permanentBuyerId = encodeFirestoreDocId(normalizePartyName(buyer));
    const docRef = doc(db, 'billing_cycles', cycleId, 'collection_entries', entryId);
    const nowIso = new Date().toISOString();
    const payload: Record<string, any> = {
      buyer,
      permanentBuyerId,
      billingCycleId: cycleId,
      updatedAt: updates.updatedAt || nowIso,
      serverUpdatedAt: serverTimestamp(),
    };

    if (updates.operationId) payload.lastOperationId = updates.operationId;
    if (updates.createdAt) payload.createdAt = updates.createdAt;
    if (updates.lastPaymentAt) payload.lastPaymentAt = updates.lastPaymentAt;
    if (updates.paymentStatus !== undefined) payload.paymentStatus = updates.paymentStatus;
    if (updates.customBillNo !== undefined) payload.customBillNo = updates.customBillNo;
    if (updates.remark !== undefined) payload.remark = updates.remark;
    if (updates.paymentMode !== undefined) payload.paymentMode = updates.paymentMode;
    if (updates.paidTillMonth !== undefined) payload.paidTillMonth = updates.paidTillMonth;
    if (updates.receivedAmount !== undefined) {
      const safePeriodKey =
        updates.receivedAmount.periodKey === '__all__'
          ? ALL_PERIODS_KEY
          : updates.receivedAmount.periodKey;
      payload.receivedAmountByPeriod = {
        [safePeriodKey]: updates.receivedAmount.val === '' ? deleteField() : updates.receivedAmount.val,
      };
    }

    await setDoc(docRef, sanitizeFirestorePayload(payload), { merge: true });
    return true;
  } catch (err) {
    console.error(`Failed to save buyer entry ${buyer} in cycle ${cycleId}:`, err);
    return false;
  }
};

/**
 * @deprecated Full-map batch collection writes are disabled to prevent cross-cycle
 * contamination. Use explicit field-level operations via `saveCycleBuyerFieldUpdateToFirestore`.
 */
export const saveCycleCollectionEntriesToFirestore = async (
  cycleId: string,
  _data: CycleCollectionEntriesData
): Promise<boolean> => {
  console.warn(
    `[CollectionIsolation] Blocked unsafe full-map save attempt for cycle "${cycleId}". Use field-level edits instead.`
  );
  return false;
};

/**
 * Subscribe to generated bills for a specific billing cycle.
 */
export const subscribeToCycleGeneratedBills = (
  cycleId: string,
  onData: (bills: Record<string, GeneratedBillRecord>) => void,
  onError?: (err: Error) => void
) => {
  if (!db || !cycleId) return () => {};
  const colRef = collection(db, 'billing_cycles', cycleId, 'generated_bills');
  return onSnapshot(
    colRef,
    (snapshot) => {
      const map: Record<string, GeneratedBillRecord> = {};
      snapshot.forEach((d) => {
        const val = d.data() as GeneratedBillRecord;
        map[val.id || d.id] = val;
      });
      onData(map);
    },
    (error) => {
      console.warn(`Firestore Generated Bills Subscription Error (${cycleId}):`, error?.message || error);
      if (onError) onError(error);
    }
  );
};

/**
 * Persist a generated bill record for a specific billing cycle.
 */
export const saveCycleGeneratedBillToFirestore = async (
  cycleId: string,
  bill: GeneratedBillRecord
): Promise<boolean> => {
  if (!db || !cycleId) return false;
  try {
    const docRef = doc(db, 'billing_cycles', cycleId, 'generated_bills', bill.id);
    await setDoc(docRef, sanitizeFirestorePayload(bill), { merge: true });
    return true;
  } catch (err) {
    console.error(`Failed to save generated bill ${bill.id} in cycle ${cycleId}:`, err);
    return false;
  }
};

/**
 * Lazy-load a single buyer's permanent billing cycles, ledger, payments, and bills.
 */
export const loadBuyerDetailFromFirestore = async (
  buyerId: string,
  buyerName: string
): Promise<BuyerDetailState | null> => {
  if (!db || !buyerId) return null;
  try {
    const buyerRef = doc(db, 'buyers', buyerId);
    const [buyerSnap, cyclesSnap, ledgerSnap, paymentsSnap, billsSnap] = await Promise.all([
      getDoc(buyerRef),
      getDocs(collection(db, 'buyers', buyerId, 'billing_cycles')),
      getDocs(collection(db, 'buyers', buyerId, 'ledger')),
      getDocs(collection(db, 'buyers', buyerId, 'payments')),
      getDocs(collection(db, 'buyers', buyerId, 'bills')),
    ]);

    const buyerData = buyerSnap.exists() ? buyerSnap.data() : {};
    const cycles: BuyerBillingCycle[] = [];
    cyclesSnap.forEach((d) => cycles.push(d.data() as BuyerBillingCycle));

    const ledger: BuyerLedgerEntry[] = [];
    ledgerSnap.forEach((d) => ledger.push(d.data() as BuyerLedgerEntry));

    const payments: PaymentRecord[] = [];
    paymentsSnap.forEach((d) => payments.push(d.data() as PaymentRecord));

    const bills: Record<string, GeneratedBillRecord> = {};
    billsSnap.forEach((d) => {
      const b = d.data() as GeneratedBillRecord;
      bills[b.id || d.id] = b;
    });

    return {
      buyerId,
      buyerName: buyerData.buyerName || buyerName,
      billedTill: buyerData.billedTill ?? null,
      cycles,
      ledger,
      payments,
      bills,
      timestamps: {
        createdAt: buyerData.createdAt ?? null,
        updatedAt: buyerData.updatedAt ?? null,
        lastPaymentAt: buyerData.lastPaymentAt ?? null,
      },
    };
  } catch (err) {
    console.warn(`Failed to load buyer detail for ${buyerId}:`, (err as any)?.message || err);
    return null;
  }
};

/**
 * Atomically create a buyer-specific billing cycle, generated bill, and debit ledger entry.
 */
export const createBuyerCycleAndBillAtomically = async (
  buyerId: string,
  buyerName: string,
  cycle: BuyerBillingCycle,
  bill: GeneratedBillRecord,
  ledgerEntry: BuyerLedgerEntry
): Promise<boolean> => {
  if (!db || !buyerId) return false;
  try {
    const batch = writeBatch(db);
    const nowIso = new Date().toISOString();

    const buyerRef = doc(db, 'buyers', buyerId);
    batch.set(
      buyerRef,
      {
        buyerId,
        buyerName,
        updatedAt: nowIso,
        serverUpdatedAt: serverTimestamp(),
      },
      { merge: true }
    );

    const cycleRef = doc(db, 'buyers', buyerId, 'billing_cycles', cycle.id);
    batch.set(cycleRef, { ...cycle, serverUpdatedAt: serverTimestamp() }, { merge: true });

    const billRef = doc(db, 'buyers', buyerId, 'bills', bill.id);
    batch.set(billRef, sanitizeFirestorePayload({ ...bill, serverCreatedAt: serverTimestamp() }), { merge: true });

    const ledgerRef = doc(db, 'buyers', buyerId, 'ledger', ledgerEntry.id);
    batch.set(ledgerRef, { ...ledgerEntry, serverTimestamp: serverTimestamp() }, { merge: true });

    await batch.commit();
    return true;
  } catch (err) {
    console.error(`Failed to atomically create buyer cycle & bill for ${buyerId}:`, err);
    return false;
  }
};

/**
 * Atomically record a payment, update allocated buyer billing cycles, and write credit ledger entry.
 */
export const recordBuyerPaymentAtomically = async (
  buyerId: string,
  buyerName: string,
  payment: PaymentRecord,
  ledgerEntry: BuyerLedgerEntry,
  updatedCycles: BuyerBillingCycle[]
): Promise<boolean> => {
  if (!db || !buyerId) return false;
  try {
    const batch = writeBatch(db);
    const nowIso = new Date().toISOString();

    const buyerRef = doc(db, 'buyers', buyerId);
    batch.set(
      buyerRef,
      {
        buyerId,
        buyerName,
        updatedAt: nowIso,
        lastPaymentAt: payment.recordedAt,
        serverUpdatedAt: serverTimestamp(),
      },
      { merge: true }
    );

    const paymentRef = doc(db, 'buyers', buyerId, 'payments', payment.id);
    batch.set(paymentRef, { ...payment, serverTimestamp: serverTimestamp() }, { merge: true });

    const ledgerRef = doc(db, 'buyers', buyerId, 'ledger', ledgerEntry.id);
    batch.set(ledgerRef, { ...ledgerEntry, serverTimestamp: serverTimestamp() }, { merge: true });

    const firestore = db;
    updatedCycles.forEach((c) => {
      const cycleRef = doc(firestore, 'buyers', buyerId, 'billing_cycles', c.id);
      batch.set(cycleRef, { ...c, updatedAt: nowIso, lastPaymentAt: payment.recordedAt }, { merge: true });
    });

    await batch.commit();
    return true;
  } catch (err) {
    console.error(`Failed to atomically record buyer payment for ${buyerId}:`, err);
    return false;
  }
};

/**
 * Save a single ledger entry (e.g. adjustment or correction) idempotently.
 */
export const saveBuyerLedgerEntryToFirestore = async (
  buyerId: string,
  buyerName: string,
  entry: BuyerLedgerEntry
): Promise<boolean> => {
  if (!db || !buyerId) return false;
  try {
    const batch = writeBatch(db);
    const nowIso = new Date().toISOString();
    batch.set(
      doc(db, 'buyers', buyerId),
      { buyerId, buyerName, updatedAt: nowIso, serverUpdatedAt: serverTimestamp() },
      { merge: true }
    );
    batch.set(
      doc(db, 'buyers', buyerId, 'ledger', entry.id),
      { ...entry, serverTimestamp: serverTimestamp() },
      { merge: true }
    );
    await batch.commit();
    return true;
  } catch (err) {
    console.error(`Failed to save ledger entry for ${buyerId}:`, err);
    return false;
  }
};

/**
 * Commit re-uploaded transaction updates/additions and cycle version metadata.
 * Never touches collection_entries, generated_bills, buyer ledgers, or other cycles.
 */
export const applyDatasetReuploadToFirestore = async (
  cycleId: string,
  rowsToUpsert: any[],
  rowIdsToDelete: string[],
  updatedCycle: BillingCycle
): Promise<boolean> => {
  if (!db || !cycleId) return false;
  try {
    const colRef = collection(db, 'billing_cycles', cycleId, 'transactions');

    // Delete unbilled transactions excluded by corrected worksheet/date selection
    for (let i = 0; i < rowIdsToDelete.length; i += BATCH_CHUNK_SIZE) {
      const delBatch = writeBatch(db);
      rowIdsToDelete.slice(i, i + BATCH_CHUNK_SIZE).forEach((txId) => {
        delBatch.delete(doc(colRef, txId));
      });
      await delBatch.commit();
    }

    if (rowsToUpsert.length === 0) {
      const cycleRef = doc(db, 'billing_cycles', cycleId);
      await setDoc(
        cycleRef,
        sanitizeFirestorePayload({
          ...updatedCycle,
          updatedAt: new Date().toISOString(),
          serverUpdatedAt: serverTimestamp(),
        }),
        { merge: true }
      );
      return true;
    }

    for (let i = 0; i < rowsToUpsert.length; i += BATCH_CHUNK_SIZE) {
      const batch = writeBatch(db);
      const chunk = rowsToUpsert.slice(i, i + BATCH_CHUNK_SIZE);
      chunk.forEach((row, offset) => {
        const fp = row.__txFingerprint || computeTransactionFingerprint(row);
        const docId =
          row.__txDocId ||
          buildTransactionDocId(fp, i + offset);
        const cleanRow = serializeTransactionForFirestore(row, cycleId, i + offset, fp);
        cleanRow.serverUpdatedAt = serverTimestamp();
        batch.set(doc(colRef, docId), cleanRow, { merge: true });
      });

      // Include cycle metadata update in the final chunk for atomicity
      if (i + BATCH_CHUNK_SIZE >= rowsToUpsert.length) {
        batch.set(
          doc(db, 'billing_cycles', cycleId),
          sanitizeFirestorePayload({
            ...updatedCycle,
            updatedAt: new Date().toISOString(),
            serverUpdatedAt: serverTimestamp(),
          }),
          { merge: true }
        );
      }
      await batch.commit();
    }
    return true;
  } catch (err) {
    console.error(`Failed to apply dataset re-upload for cycle ${cycleId}:`, err);
    return false;
  }
};

/**
 * Read-only fetch of transactions across multiple billing cycles from Firestore,
 * deduplicated by canonical transaction ID/fingerprint. Never merges or mutates Firestore collections.
 */
export const fetchTransactionsAcrossCycles = async (cycleIds: string[]): Promise<any[]> => {
  if (!db || cycleIds.length === 0) return [];
  const firestore = db;
  const seen = new Set<string>();
  const combined: any[] = [];

  await Promise.all(
    cycleIds.map(async (cycleId) => {
      try {
        const snap = await getDocs(collection(firestore, 'billing_cycles', cycleId, 'transactions'));
        const rows: any[] = [];
        snap.forEach((d) => {
          const data = d.data();
          rows.push({
            ...data,
            __txDocId: d.id,
            __txFingerprint: data._txFingerprint ?? data.__txFingerprint,
            __datasetId: data._datasetId ?? data.__datasetId,
            __sheetName: data._sheetName ?? data.__sheetName,
            __rowIndex: data._rowIndex ?? data.__rowIndex,
            __missingInLatestReupload: data._missingInLatestReupload ?? data.__missingInLatestReupload,
            __sourceCycleId: cycleId,
          });
        });
        rows.sort((a, b) => (a.__rowIndex ?? 0) - (b.__rowIndex ?? 0));
        rows.forEach((r) => {
          const key = r.__txDocId || r.__txFingerprint || computeTransactionFingerprint(r);
          if (!seen.has(key)) {
            seen.add(key);
            combined.push(r);
          }
        });
      } catch (err) {
        console.warn(`Failed to fetch transactions for cycle ${cycleId}:`, (err as any)?.message || err);
      }
    })
  );

  return combined;
};

/**
 * Read-only fetch of finalized generated bills across multiple billing cycles.
 */
export const fetchGeneratedBillsAcrossCycles = async (
  cycleIds: string[]
): Promise<Record<string, GeneratedBillRecord>> => {
  if (!db || cycleIds.length === 0) return {};
  const firestore = db;
  const combined: Record<string, GeneratedBillRecord> = {};

  await Promise.all(
    cycleIds.map(async (cycleId) => {
      try {
        const snap = await getDocs(collection(firestore, 'billing_cycles', cycleId, 'generated_bills'));
        snap.forEach((d) => {
          const val = d.data() as GeneratedBillRecord;
          combined[`${cycleId}::${val.id || d.id}`] = val;
        });
      } catch (err) {
        console.warn(`Failed to fetch generated bills for cycle ${cycleId}:`, (err as any)?.message || err);
      }
    })
  );

  return combined;
};

const BULK_BILLING_CONFIG_DOC_ID = '_bulk_billing_config';
const BUYER_ALIASES_CONFIG_DOC_ID = '_buyer_aliases_config';

export const loadBuyerAliasRegistryFromFirestore = async (): Promise<BuyerAliasRegistry | null> => {
  if (!db) return null;
  try {
    const snap = await getDoc(doc(db, 'buyers', BUYER_ALIASES_CONFIG_DOC_ID));
    if (!snap.exists()) return null;
    const raw = snap.data() as Partial<BuyerAliasRegistry>;
    return {
      records: raw.records || {},
      canonicalById: raw.canonicalById || {},
      auditHistory: Array.isArray(raw.auditHistory) ? raw.auditHistory : [],
      updatedAt: raw.updatedAt || new Date().toISOString(),
    };
  } catch (err) {
    console.warn('Failed to load buyer alias registry from Firestore:', (err as any)?.message || err);
    return null;
  }
};

export const saveBuyerAliasRegistryToFirestore = async (registry: BuyerAliasRegistry): Promise<boolean> => {
  if (!db) return false;
  try {
    await setDoc(
      doc(db, 'buyers', BUYER_ALIASES_CONFIG_DOC_ID),
      sanitizeFirestorePayload({
        ...registry,
        updatedAt: new Date().toISOString(),
        serverUpdatedAt: serverTimestamp(),
      }),
      { merge: true }
    );
    return true;
  } catch (err) {
    console.warn('Failed to save buyer alias registry to Firestore:', (err as any)?.message || err);
    return false;
  }
};

/**
 * Safely update buyer display names on target cycle transactions (e.g. August-November)
 * while preserving original imported buyer name (`_originalBuyerName`) and transaction IDs/fingerprints.
 */
export const updateCycleTransactionBuyerNamesInFirestore = async (
  cycleId: string,
  updates: Array<{ txDocId: string; newBuyerName: string; originalBuyerName: string }>
): Promise<boolean> => {
  if (!db || !cycleId || updates.length === 0) return false;
  try {
    const colRef = collection(db, 'billing_cycles', cycleId, 'transactions');
    for (let i = 0; i < updates.length; i += BATCH_CHUNK_SIZE) {
      const batch = writeBatch(db);
      updates.slice(i, i + BATCH_CHUNK_SIZE).forEach((u) => {
        const ref = doc(colRef, u.txDocId);
        batch.set(
          ref,
          sanitizeFirestorePayload({
            'BUYER NAME': u.newBuyerName,
            _buyerNorm: normalizePartyName(u.newBuyerName),
            _originalBuyerName: u.originalBuyerName,
          }),
          { merge: true }
        );
      });
      await batch.commit();
    }
    return true;
  } catch (err) {
    console.error(`Failed to update transaction buyer names in cycle ${cycleId}:`, err);
    return false;
  }
};

/**
 * Non-destructive metadata-only update of buyer Road/Place (`SHOP LOC`) on matched
 * cycle transactions without altering financial fields or transaction IDs.
 */
export const updateCycleTransactionLocationsInFirestore = async (
  cycleId: string,
  updates: Array<{ txDocId: string; newPlace: string }>
): Promise<boolean> => {
  if (!db || !cycleId || updates.length === 0) return false;
  try {
    const colRef = collection(db, 'billing_cycles', cycleId, 'transactions');
    for (let i = 0; i < updates.length; i += BATCH_CHUNK_SIZE) {
      const batch = writeBatch(db);
      updates.slice(i, i + BATCH_CHUNK_SIZE).forEach((u) => {
        if (!u.txDocId) return;
        const ref = doc(colRef, u.txDocId);
        batch.set(
          ref,
          sanitizeFirestorePayload({
            'SHOP LOC': u.newPlace,
          }),
          { merge: true }
        );
      });
      await batch.commit();
    }
    return true;
  } catch (err) {
    console.error(`Failed to update transaction locations in cycle ${cycleId}:`, err);
    return false;
  }
};

export const loadBulkBillingConfigFromFirestore = async (): Promise<BulkBillingConfig | null> => {
  if (!db) return null;
  try {
    const snap = await getDoc(doc(db, 'buyers', BULK_BILLING_CONFIG_DOC_ID));
    if (!snap.exists()) return null;
    const raw = snap.data() as Partial<BulkBillingConfig>;
    const normalizedOverrides: BulkBillingConfig['overrides'] = {};
    Object.entries(raw.overrides || {}).forEach(([k, v]) => {
      if (!v) return;
      normalizedOverrides[k] = {
        ...v,
        status: v.status || 'active',
      };
    });
    return {
      defaultPeriod: raw.defaultPeriod || { fromMonth: 8, fromYear: 2026, toMonth: 11, toYear: 2026 },
      policies: raw.policies || {},
      overrides: normalizedOverrides,
      seededBuyerIds: Array.isArray(raw.seededBuyerIds) ? raw.seededBuyerIds : [],
      updatedAt: raw.updatedAt || new Date().toISOString(),
    };
  } catch (err) {
    console.warn('Failed to load bulk billing config from Firestore:', (err as any)?.message || err);
    return null;
  }
};

export const saveBulkBillingConfigToFirestore = async (config: BulkBillingConfig): Promise<boolean> => {
  if (!db) return false;
  try {
    await setDoc(
      doc(db, 'buyers', BULK_BILLING_CONFIG_DOC_ID),
      sanitizeFirestorePayload({
        ...config,
        updatedAt: new Date().toISOString(),
        serverUpdatedAt: serverTimestamp(),
      }),
      { merge: true }
    );
    return true;
  } catch (err) {
    console.warn('Failed to save bulk billing config to Firestore:', (err as any)?.message || err);
    return false;
  }
};

export const saveBuyerBilledTillToFirestore = async (
  buyerId: string,
  buyerName: string,
  billedTill: string
): Promise<boolean> => {
  if (!db || !buyerId) return false;
  try {
    await setDoc(
      doc(db, 'buyers', buyerId),
      sanitizeFirestorePayload({
        buyerId,
        buyerName,
        billedTill,
        updatedAt: new Date().toISOString(),
        serverUpdatedAt: serverTimestamp(),
      }),
      { merge: true }
    );
    return true;
  } catch (err) {
    console.warn(`Failed to save billedTill for ${buyerId}:`, (err as any)?.message || err);
    return false;
  }
};

/**
 * Read-only fetch of collection entries across multiple billing cycles.
 * Returns historical paidTillMonth and raw entries keyed by permanent buyerId without mutating records.
 */
export const fetchCollectionEntriesAcrossCycles = async (
  cycleIds: string[]
): Promise<{
  entriesByCycle: Record<string, CycleBuyerEntryDoc[]>;
  paidTillByBuyerId: Record<string, string>;
  historicalEntries: CycleBuyerEntryDoc[];
}> => {
  const entriesByCycle: Record<string, CycleBuyerEntryDoc[]> = {};
  const paidTillByBuyerId: Record<string, string> = {};
  const historicalEntries: CycleBuyerEntryDoc[] = [];
  if (!db || cycleIds.length === 0) {
    return { entriesByCycle, paidTillByBuyerId, historicalEntries };
  }
  const firestore = db;

  await Promise.all(
    cycleIds.map(async (cycleId) => {
      try {
        const snap = await getDocs(collection(firestore, 'billing_cycles', cycleId, 'collection_entries'));
        const list: CycleBuyerEntryDoc[] = [];
        snap.forEach((d) => {
          const entry = d.data() as CycleBuyerEntryDoc;
          list.push(entry);
          const buyerName = entry.buyer || d.id;
          const buyerId = encodeFirestoreDocId(normalizePartyName(buyerName));
          if (entry.paidTillMonth && entry.paidTillMonth.trim()) {
            paidTillByBuyerId[buyerId] = entry.paidTillMonth.trim();
          }
          if (cycleId === '2026-04_2026-07') {
            historicalEntries.push(entry);
          }
        });
        entriesByCycle[cycleId] = list;
      } catch (err) {
        console.warn(`Failed to fetch collection entries for cycle ${cycleId}:`, (err as any)?.message || err);
      }
    })
  );

  return { entriesByCycle, paidTillByBuyerId, historicalEntries };
};

/**
 * Read-only fetch of manually configured Billed Till values from top-level buyers/{buyerId} docs.
 */
export const fetchAllBuyerBilledTillFromFirestore = async (): Promise<Record<string, string>> => {
  if (!db) return {};
  try {
    const snap = await getDocs(collection(db, 'buyers'));
    const map: Record<string, string> = {};
    snap.forEach((d) => {
      if (d.id === BULK_BILLING_CONFIG_DOC_ID) return;
      const data = d.data();
      if (data?.billedTill && typeof data.billedTill === 'string') {
        map[d.id] = data.billedTill;
      }
    });
    return map;
  } catch (err) {
    console.warn('Failed to fetch buyer billedTill map:', (err as any)?.message || err);
    return {};
  }
};
