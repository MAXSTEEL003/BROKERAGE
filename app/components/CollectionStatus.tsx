import React, { useState, useMemo, useEffect, useCallback, useRef, useDeferredValue } from 'react';
import dynamic from 'next/dynamic';
import { createPortal } from 'react-dom';
import {
  ALL_PERIODS_KEY,
  isFirebaseConfigured,
  subscribeToCycleCollectionEntries,
  saveCycleBuyerFieldUpdateToFirestore,
  saveBuyerLedgerEntryToFirestore,
  makeReceivedAmountMapKey,
  parseReceivedAmountMapKey,
} from '../lib/firebase';
import {
  CollectionSnapshotMeta,
  EMPTY_CYCLE_COLLECTION_DATA,
  PendingBuyerFieldEdit,
  ScopedCollectionEditQueue,
  applyPendingEditsOverlay,
  onCycleWriteSuspensionChange,
  reconcileCollectionSnapshot,
  reconcileCycleRecoveryVersionInLocalCache,
  writeCycleCollectionToLocalCache,
} from '../lib/collectionPersistence';
import {
  BillingCycle,
  CycleCollectionEntriesData,
  GeneratedBillRecord,
  HISTORICAL_CYCLE_ID,
  NEW_CYCLE_ID,
  canonicalBuyerLookupKey,
  encodeFirestoreDocId,
  getCycleDateBounds,
  getCycleStorageKey,
  normalizePartyName,
} from '../lib/billingCycles';
import {
  BuyerAliasRegistry,
  createEmptyBuyerAliasRegistry,
  matchesCollectionSearchQuery,
  resolveBuyerAliasDisplayName,
} from '../lib/buyerAliases';
const BuyerNameAuditModal = dynamic(() => import('./BuyerNameAuditModal'), {
  ssr: false,
});
import { parseTransactionDate, getMonthYearLabel, isDateInRange } from '../lib/dateUtils';
import {
  BuyerDetailState,
  BuyerLedgerEntry,
  getPermanentBuyerId,
  recomputeLedgerRunningBalances,
} from '../lib/buyerLedger';
const BuyerDetailPanel = dynamic(() => import('./BuyerDetailPanel'), {
  ssr: false,
  loading: () => (
    <div style={{ padding: '1rem', fontSize: '12.5px', color: '#6E6E73' }}>
      Loading buyer details...
    </div>
  ),
});
import AppleGlassSelect from './AppleGlassSelect';
import {
  BuyerPeriodBreakdownRow,
  computeJointViewBuyerAggregations,
} from '../lib/jointView';

interface BankDetails {
  accName: string;
  accNo: string;
  bankName: string;
  ifsc: string;
  upi: string;
}

interface Props {
  data: any[];
  commissionType: 'fixed' | 'percentage';
  commissionRate: number;
  fixedRate: number;
  periodOfBilling: string;
  companyName: string;
  bankDetails?: BankDetails;
  companyPhone?: string;
  companyPAN?: string;
  companyGST?: string;
  places?: string[];
  showGstInPdf?: boolean;
  activeCycle: BillingCycle;
  cycles?: BillingCycle[];
  allTransactions?: any[];
  generatedBills?: Record<string, GeneratedBillRecord>;
  buyerAliasRegistry?: BuyerAliasRegistry;
  onBuyerAliasRegistryUpdated?: (next: BuyerAliasRegistry) => void;
  onCycleTransactionsUpdated?: (cycleId: string, updatedRows: any[]) => void;
}

const DEFAULT_BANK: BankDetails = {
  accName: 'THEJAS CANVASING',
  accNo: '50200113540016',
  bankName: 'HDFC Bank',
  ifsc: 'HDFC0001047',
  upi: '9916416995',
};

const findQuantityField = (row: any) => {
  const fields = ['QUINTALS', 'QUANTITY', 'QTY', 'QTLS', 'QUINTAL', 'qtls'];
  for (const field of fields) {
    if (row[field] !== undefined) return parseFloat(row[field]) || 0;
  }
  return 0;
};

const findAmountField = (row: any) => {
  const fields = ['Net Amt.', 'AMOUNT', 'AMT', 'TOTAL', 'TOTAL AMOUNT', 'VALUE', 'Amount'];
  for (const field of fields) {
    if (row[field] !== undefined) return parseFloat(row[field]) || 0;
  }
  return 0;
};

const parseRowDate = (val: any): Date | null => parseTransactionDate(val);

const getRowMonthYear = (row: any): string => {
  const rawDate = row['DATE'] || row['Date'] || row.date;
  return getMonthYearLabel(rawDate);
};

export const CollectionStatus: React.FC<Props> = ({
  data,
  commissionType,
  commissionRate,
  fixedRate,
  periodOfBilling,
  companyName = 'Tejas Canvassing',
  bankDetails,
  companyPhone,
  companyPAN,
  companyGST,
  places = [],
  showGstInPdf = true,
  activeCycle,
  cycles = [],
  allTransactions,
  generatedBills = {},
  buyerAliasRegistry = createEmptyBuyerAliasRegistry(),
  onBuyerAliasRegistryUpdated,
  onCycleTransactionsUpdated,
}) => {
  const [expandedBuyer, setExpandedBuyer] = useState<string | null>(null);
  const [showBuyerAuditModal, setShowBuyerAuditModal] = useState(false);
  const [externalLedgerTick, setExternalLedgerTick] = useState(0);
  const [sourceEntriesByCycle, setSourceEntriesByCycle] = useState<Record<string, CycleCollectionEntriesData>>({});
  const activeCycleIdRef = useRef(activeCycle.id);
  activeCycleIdRef.current = activeCycle.id;
  const hydratedCycleRef = useRef<string | null>(null);
  const [stateCycleId, setStateCycleId] = useState<string>(activeCycle.id);
  const isJointView = Boolean(activeCycle.isJointView);

  const readCycleMap = <T,>(key: string, fallback: T): T => {
    if (typeof window === 'undefined') return fallback;
    try {
      const cycleMeta = cycles.find((c) => c.id === activeCycle.id) || activeCycle;
      if (cycleMeta.collectionRecoveryVersion) {
        reconcileCycleRecoveryVersionInLocalCache(activeCycle.id, cycleMeta.collectionRecoveryVersion);
      }
      const stored = localStorage.getItem(getCycleStorageKey(activeCycle.id, key));
      return stored ? JSON.parse(stored) : fallback;
    } catch {
      return fallback;
    }
  };

  // Cycle-scoped state persisted in localStorage
  const [paymentStatusMap, setPaymentStatusMap] = useState<Record<string, 'Received' | 'Not Received'>>(() =>
    readCycleMap('collection_paymentStatusMap', {})
  );
  const [customBillNosMap, setCustomBillNosMap] = useState<Record<string, string>>(() =>
    readCycleMap('collection_customBillNosMap', {})
  );
  const [remarksMap, setRemarksMap] = useState<Record<string, string>>(() =>
    readCycleMap('collection_remarksMap', {})
  );
  const [receivedAmountMap, setReceivedAmountMap] = useState<Record<string, string>>(() =>
    readCycleMap('collection_receivedAmountMap', {})
  );
  const [paymentModeMap, setPaymentModeMap] = useState<Record<string, 'CHQEE' | 'CASH'>>(() =>
    readCycleMap('collection_paymentModeMap', {})
  );
  const [paidTillMonthMap, setPaidTillMonthMap] = useState<Record<string, string>>(() =>
    readCycleMap('collection_paidTillMonthMap', {})
  );
  const [timestampsMap, setTimestampsMap] = useState<
    Record<string, { createdAt: string | null; updatedAt: string | null; lastPaymentAt: string | null }>
  >(() => readCycleMap('collection_timestampsMap', {}));

  // Helper methods to safely read from localStorage
  const getStoredJSON = <T,>(key: string, defaultValue: T): T => {
    if (typeof window === 'undefined') return defaultValue;
    try {
      const item = localStorage.getItem(key);
      return item ? JSON.parse(item) : defaultValue;
    } catch {
      return defaultValue;
    }
  };

  const getStoredString = (key: string, defaultValue: string): string => {
    if (typeof window === 'undefined') return defaultValue;
    return localStorage.getItem(key) ?? defaultValue;
  };

  const getStoredBool = (key: string, defaultValue: boolean): boolean => {
    if (typeof window === 'undefined') return defaultValue;
    const item = localStorage.getItem(key);
    return item !== null ? item === 'true' : defaultValue;
  };

  // Filter controls with localStorage persistence
  const [selectedMonths, setSelectedMonths] = useState<string[]>(() => getStoredJSON('collection_selectedMonths', ['all']));
  const [gstViewFilter, setGstViewFilter] = useState<'All' | 'With GST' | 'Without GST'>(() => getStoredString('collection_gstViewFilter', 'All') as any);
  const [filterPaymentStatus, setFilterPaymentStatus] = useState<'All' | 'Not Received' | 'Received' | 'Partial'>(() => getStoredString('collection_filterPaymentStatus', 'All') as any);
  const [unpaidPaidTillFilter, setUnpaidPaidTillFilter] = useState<string>(() => getStoredString('collection_unpaidPaidTillFilter', 'all'));
  const [selectedPlaces, setSelectedPlaces] = useState<string[]>(() => getStoredJSON('collection_selectedPlaces', ['all']));
  const [buyerSearch, setBuyerSearch] = useState<string>(() => getStoredString('collection_buyerSearch', ''));
  const deferredBuyerSearch = useDeferredValue(buyerSearch);
  const pdfExportingRef = useRef(false);

  // PDF Generation Modal State with localStorage persistence
  const [showPdfModal, setShowPdfModal] = useState(false);
  const [pdfSelectedPlaces, setPdfSelectedPlaces] = useState<string[]>([]);
  const [pdfPlaceSearch, setPdfPlaceSearch] = useState<string>('');
  const [pdfPaymentFilter, setPdfPaymentFilter] = useState<'All' | 'Not Received' | 'Received' | 'Partial'>(() => getStoredString('collection_pdfPaymentFilter', 'All') as any);
  const [pdfMonthFilter, setPdfMonthFilter] = useState<string>(() => getStoredString('collection_pdfMonthFilter', 'all'));
  const [pdfGstFilter, setPdfGstFilter] = useState<'All' | 'With GST' | 'Without GST'>(() => getStoredString('collection_pdfGstFilter', 'All') as any);
  const [pdfOrientation, setPdfOrientation] = useState<'portrait' | 'landscape'>(() => getStoredString('collection_pdfOrientation', 'portrait') as any);

  const [pdfIncludeCommCol, setPdfIncludeCommCol] = useState(() => getStoredBool('collection_pdfIncludeCommCol', true));
  const [pdfIncludeGstCol, setPdfIncludeGstCol] = useState(() => getStoredBool('collection_pdfIncludeGstCol', true));
  const [pdfIncludeReceivedCol, setPdfIncludeReceivedCol] = useState(() => getStoredBool('collection_pdfIncludeReceivedCol', true));
  const [pdfIncludeBalanceCol, setPdfIncludeBalanceCol] = useState(() => getStoredBool('collection_pdfIncludeBalanceCol', true));
  const [pdfIncludePaidTillCol, setPdfIncludePaidTillCol] = useState(() => getStoredBool('collection_pdfIncludePaidTillCol', true));
  const [pdfIncludeBillNosCol, setPdfIncludeBillNosCol] = useState(() => getStoredBool('collection_pdfIncludeBillNosCol', true));
  const [pdfIncludeStatusCol, setPdfIncludeStatusCol] = useState(() => getStoredBool('collection_pdfIncludeStatusCol', true));
  const [pdfIncludeRemarksCol, setPdfIncludeRemarksCol] = useState(() => getStoredBool('collection_pdfIncludeRemarksCol', true));
  const [pdfIncludeQRCode, setPdfIncludeQRCode] = useState(() => getStoredBool('collection_pdfIncludeQRCode', false));

  // Persist state updates ONLY after stateCycleId matches activeCycle.id (never during cross-cycle render)
  useEffect(() => {
    if (
      typeof window !== 'undefined' &&
      stateCycleId === activeCycle.id &&
      hydratedCycleRef.current === activeCycle.id &&
      !activeCycle.isJointView
    ) {
      localStorage.setItem(getCycleStorageKey(activeCycle.id, 'collection_paymentStatusMap'), JSON.stringify(paymentStatusMap));
    }
  }, [paymentStatusMap, stateCycleId, activeCycle.id, activeCycle.isJointView]);
  useEffect(() => {
    if (
      typeof window !== 'undefined' &&
      stateCycleId === activeCycle.id &&
      hydratedCycleRef.current === activeCycle.id &&
      !activeCycle.isJointView
    ) {
      localStorage.setItem(getCycleStorageKey(activeCycle.id, 'collection_customBillNosMap'), JSON.stringify(customBillNosMap));
    }
  }, [customBillNosMap, stateCycleId, activeCycle.id, activeCycle.isJointView]);
  useEffect(() => {
    if (
      typeof window !== 'undefined' &&
      stateCycleId === activeCycle.id &&
      hydratedCycleRef.current === activeCycle.id &&
      !activeCycle.isJointView
    ) {
      localStorage.setItem(getCycleStorageKey(activeCycle.id, 'collection_remarksMap'), JSON.stringify(remarksMap));
    }
  }, [remarksMap, stateCycleId, activeCycle.id, activeCycle.isJointView]);
  useEffect(() => {
    if (
      typeof window !== 'undefined' &&
      stateCycleId === activeCycle.id &&
      hydratedCycleRef.current === activeCycle.id &&
      !activeCycle.isJointView
    ) {
      localStorage.setItem(getCycleStorageKey(activeCycle.id, 'collection_receivedAmountMap'), JSON.stringify(receivedAmountMap));
    }
  }, [receivedAmountMap, stateCycleId, activeCycle.id, activeCycle.isJointView]);
  useEffect(() => {
    if (
      typeof window !== 'undefined' &&
      stateCycleId === activeCycle.id &&
      hydratedCycleRef.current === activeCycle.id &&
      !activeCycle.isJointView
    ) {
      localStorage.setItem(getCycleStorageKey(activeCycle.id, 'collection_paymentModeMap'), JSON.stringify(paymentModeMap));
    }
  }, [paymentModeMap, stateCycleId, activeCycle.id, activeCycle.isJointView]);
  useEffect(() => {
    if (
      typeof window !== 'undefined' &&
      stateCycleId === activeCycle.id &&
      hydratedCycleRef.current === activeCycle.id &&
      !activeCycle.isJointView
    ) {
      localStorage.setItem(getCycleStorageKey(activeCycle.id, 'collection_paidTillMonthMap'), JSON.stringify(paidTillMonthMap));
    }
  }, [paidTillMonthMap, stateCycleId, activeCycle.id, activeCycle.isJointView]);
  useEffect(() => {
    if (
      typeof window !== 'undefined' &&
      stateCycleId === activeCycle.id &&
      hydratedCycleRef.current === activeCycle.id &&
      !activeCycle.isJointView
    ) {
      localStorage.setItem(getCycleStorageKey(activeCycle.id, 'collection_timestampsMap'), JSON.stringify(timestampsMap));
    }
  }, [timestampsMap, stateCycleId, activeCycle.id, activeCycle.isJointView]);

  // Firebase Cloud Synchronization State
  const [syncStatus, setSyncStatus] = useState<'synced' | 'syncing' | 'local_only' | 'error'>('local_only');
  const [syncErrorMessage, setSyncErrorMessage] = useState<string>('');

  const showSyncErrorHelp = () => {
    alert(
      `⚠️ Firebase Cloud Sync Error:\n${syncErrorMessage || 'Permission denied or Database not created.'}\n\n` +
      `Fix in 2 Steps:\n` +
      `1. Go to Firebase Console -> Firestore Database:\n   https://console.firebase.google.com/u/0/project/brokerage-8a128/firestore\n   Click "Create database" if it is not enabled yet.\n\n` +
      `2. In the Rules tab, paste:\n` +
      `   rules_version = '2';\n` +
      `   service cloud.firestore {\n` +
      `     match /databases/{database}/documents {\n` +
      `       match /collections/{docId} {\n` +
      `         allow read, write: if true;\n` +
      `       }\n` +
      `     }\n` +
      `   }\n` +
      `   and click "Publish".`
    );
  };

  const authoritativeServerByCycleRef = useRef<Record<string, CycleCollectionEntriesData | null>>({});
  const docUpdatedAtByCycleRef = useRef<Record<string, Record<string, string>>>({});
  const lastSnapshotMetaByCycleRef = useRef<Record<string, CollectionSnapshotMeta>>({});
  const paymentStatusMapRef = useRef(paymentStatusMap);
  paymentStatusMapRef.current = paymentStatusMap;
  const paymentModeMapRef = useRef(paymentModeMap);
  paymentModeMapRef.current = paymentModeMap;
  const receivedAmountMapRef = useRef(receivedAmountMap);
  receivedAmountMapRef.current = receivedAmountMap;
  const remarksMapRef = useRef(remarksMap);
  remarksMapRef.current = remarksMap;

  const appendIdempotentLocalLedgerEntry = useCallback((entry: BuyerLedgerEntry | null) => {
    if (!entry || typeof window === 'undefined') return;
    const lsKey = `brokerage_v2_buyer_${entry.buyerId}`;
    let state: BuyerDetailState;
    try {
      const raw = localStorage.getItem(lsKey);
      state = raw
        ? (JSON.parse(raw) as BuyerDetailState)
        : {
            buyerId: entry.buyerId,
            buyerName: entry.buyerName,
            cycles: [],
            ledger: [],
            payments: [],
            bills: {},
            timestamps: {
              createdAt: entry.recordedAt || new Date().toISOString(),
              updatedAt: entry.recordedAt || new Date().toISOString(),
              lastPaymentAt: entry.credit > 0 ? entry.recordedAt : null,
            },
          };
    } catch {
      state = {
        buyerId: entry.buyerId,
        buyerName: entry.buyerName,
        cycles: [],
        ledger: [],
        payments: [],
        bills: {},
        timestamps: {
          createdAt: entry.recordedAt || new Date().toISOString(),
          updatedAt: entry.recordedAt || new Date().toISOString(),
          lastPaymentAt: entry.credit > 0 ? entry.recordedAt : null,
        },
      };
    }
    const existingIdx = state.ledger.findIndex(
      (e) => e.id === entry.id || (entry.idempotencyKey && e.idempotencyKey === entry.idempotencyKey)
    );
    const nextLedger =
      existingIdx >= 0
        ? state.ledger.map((e, i) => (i === existingIdx ? entry : e))
        : [...state.ledger, entry];
    state.ledger = recomputeLedgerRunningBalances(nextLedger);
    state.timestamps = {
      createdAt: state.timestamps.createdAt || entry.recordedAt,
      updatedAt: entry.recordedAt,
      lastPaymentAt: entry.credit > 0 ? entry.recordedAt : state.timestamps.lastPaymentAt,
    };
    localStorage.setItem(lsKey, JSON.stringify(state));
    setExternalLedgerTick((t) => t + 1);
  }, []);

  const refreshSyncBadgeForCycle = useCallback((cycleId: string) => {
    if (activeCycleIdRef.current !== cycleId) return;
    if (!isFirebaseConfigured()) {
      setSyncStatus('local_only');
      setSyncErrorMessage('');
      return;
    }
    const queue = editQueueRef.current;
    const pending = queue ? queue.getPendingForCycle(cycleId) : [];
    const failedEdit = pending.find((e) => e.status === 'failed');
    if (failedEdit) {
      setSyncStatus('error');
      setSyncErrorMessage(failedEdit.error || 'Pending edit failed to sync. Click Sync to Firebase to retry.');
      return;
    }
    const lastMeta = lastSnapshotMetaByCycleRef.current[cycleId];
    if (pending.length > 0 || lastMeta?.hasPendingWrites) {
      setSyncStatus('syncing');
      setSyncErrorMessage('');
      return;
    }
    if (lastMeta && !lastMeta.fromCache && !lastMeta.hasPendingWrites) {
      setSyncStatus('synced');
      setSyncErrorMessage('');
      return;
    }
    setSyncStatus('local_only');
    setSyncErrorMessage('');
  }, []);

  const editQueueRef = useRef<ScopedCollectionEditQueue | null>(null);
  if (!editQueueRef.current) {
    editQueueRef.current = new ScopedCollectionEditQueue({
      saveFieldEdit: async (edit: PendingBuyerFieldEdit) => {
        if (!isFirebaseConfigured()) {
          return { ok: false, error: 'Firebase not configured.' };
        }
        return saveCycleBuyerFieldUpdateToFirestore(edit);
      },
      saveLedgerEntry: async (buyerId, buyerName, entry) => {
        appendIdempotentLocalLedgerEntry(entry);
        if (!isFirebaseConfigured()) return false;
        return saveBuyerLedgerEntryToFirestore(buyerId, buyerName, entry);
      },
      onQueueChanged: () => {
        refreshSyncBadgeForCycle(activeCycleIdRef.current);
      },
      onEditSucceeded: (edit, newUpdatedAt) => {
        if (newUpdatedAt) {
          if (!docUpdatedAtByCycleRef.current[edit.cycleId]) {
            docUpdatedAtByCycleRef.current[edit.cycleId] = {};
          }
          docUpdatedAtByCycleRef.current[edit.cycleId][edit.buyer] = newUpdatedAt;
        }
        refreshSyncBadgeForCycle(activeCycleIdRef.current);
      },
      onEditFailed: (edit, error) => {
        if (activeCycleIdRef.current === edit.cycleId) {
          setSyncStatus('error');
          setSyncErrorMessage(error);
        }
      },
    });
  }

  useEffect(() => {
    const queue = editQueueRef.current;
    const unsubSuspend = onCycleWriteSuspensionChange((suspendedCycleId, suspended) => {
      if (!suspended) return;
      queue?.discardCycleEdits(suspendedCycleId);
      authoritativeServerByCycleRef.current[suspendedCycleId] = null;
      if (activeCycleIdRef.current === suspendedCycleId) {
        setPaymentStatusMap({});
        setCustomBillNosMap({});
        setRemarksMap({});
        setReceivedAmountMap({});
        setPaymentModeMap({});
        setPaidTillMonthMap({});
        setTimestampsMap({});
      }
    });
    return () => {
      unsubSuspend();
      queue?.dispose();
    };
  }, []);

  // Automatically invalidate stale localStorage caches whenever a cycle receives a newer
  // server-side `collectionRecoveryVersion` (prevents older open tabs or stale caches
  // from resurrecting recovered data).
  useEffect(() => {
    const targetIds = activeCycle.isJointView
      ? activeCycle.sourceCycleIds && activeCycle.sourceCycleIds.length > 0
        ? activeCycle.sourceCycleIds
        : [HISTORICAL_CYCLE_ID, NEW_CYCLE_ID]
      : [activeCycle.id];

    targetIds.forEach((cid) => {
      const meta = cycles.find((c) => c.id === cid) || (cid === activeCycle.id ? activeCycle : undefined);
      if (meta?.collectionRecoveryVersion) {
        const purged = reconcileCycleRecoveryVersionInLocalCache(cid, meta.collectionRecoveryVersion);
        if (purged) {
          editQueueRef.current?.discardCycleEdits(cid);
          authoritativeServerByCycleRef.current[cid] = null;
          if (!activeCycle.isJointView && activeCycleIdRef.current === cid) {
            setPaymentStatusMap({});
            setCustomBillNosMap({});
            setRemarksMap({});
            setReceivedAmountMap({});
            setPaymentModeMap({});
            setPaidTillMonthMap({});
            setTimestampsMap({});
          }
        }
      }
    });
  }, [cycles, activeCycle.id, activeCycle.isJointView, activeCycle.sourceCycleIds, activeCycle.collectionRecoveryVersion]);

  // Reset state to the newly selected cycle's cache and subscribe to its Firestore collection_entries
  // NEVER merges full state maps across cycles or overrides authoritative empty server maps.
  useEffect(() => {
    const cycleId = activeCycle.id;

    const readMapForCycle = <T,>(cid: string, key: string, fallback: T): T => {
      if (typeof window === 'undefined') return fallback;
      try {
        const cycleMeta = cycles.find((c) => c.id === cid);
        if (cycleMeta?.collectionRecoveryVersion) {
          reconcileCycleRecoveryVersionInLocalCache(cid, cycleMeta.collectionRecoveryVersion);
        }
        const stored = localStorage.getItem(getCycleStorageKey(cid, key));
        return stored ? (JSON.parse(stored) as T) : fallback;
      } catch {
        return fallback;
      }
    };

    if (activeCycle.isJointView) {
      const sourceIds =
        activeCycle.sourceCycleIds && activeCycle.sourceCycleIds.length > 0
          ? activeCycle.sourceCycleIds
          : [HISTORICAL_CYCLE_ID, NEW_CYCLE_ID];

      const mergeSourceEntries = (bySource: Record<string, CycleCollectionEntriesData>) => {
        const mergedBills: Record<string, string> = {};
        const mergedRemarks: Record<string, string> = {};
        const mergedMode: Record<string, 'CHQEE' | 'CASH'> = {};
        const mergedPaidTill: Record<string, string> = {};
        const recvSumByNormKey = new Map<string, { buyer: string; periodKey: string; sum: number }>();

        sourceIds.forEach((sid) => {
          const src = bySource[sid];
          if (!src) return;
          Object.entries(src.customBillNosMap || {}).forEach(([b, v]) => {
            if (v) mergedBills[b] = v;
          });
          Object.entries(src.remarksMap || {}).forEach(([b, v]) => {
            if (v) mergedRemarks[b] = v;
          });
          Object.entries(src.paymentModeMap || {}).forEach(([b, v]) => {
            if (v) mergedMode[b] = v;
          });
          Object.entries(src.paidTillMonthMap || {}).forEach(([b, v]) => {
            if (!v || v === 'None') return;
            mergedPaidTill[b] = sid === HISTORICAL_CYCLE_ID && v === 'Fully Paid' ? 'July 2026' : v;
          });
          const perCycleByNormKey = new Map<string, { buyer: string; periodKey: string; val: number }>();
          Object.entries(src.receivedAmountMap || {}).forEach(([mapKey, rawVal]) => {
            const num = parseFloat(rawVal);
            if (!num || isNaN(num)) return;
            const { buyer, periodKey } = parseReceivedAmountMapKey(mapKey);
            const normKey = `${normalizePartyName(buyer)}::${periodKey}`;
            const prevInCycle = perCycleByNormKey.get(normKey);
            if (!prevInCycle || num > prevInCycle.val) {
              perCycleByNormKey.set(normKey, { buyer, periodKey, val: num });
            }
          });
          perCycleByNormKey.forEach(({ buyer, periodKey, val }, normKey) => {
            const existing = recvSumByNormKey.get(normKey);
            if (existing) {
              existing.sum += val;
            } else {
              recvSumByNormKey.set(normKey, { buyer, periodKey, sum: val });
            }
          });
        });

        const mergedRecv: Record<string, string> = {};
        recvSumByNormKey.forEach(({ buyer, periodKey, sum }) => {
          mergedRecv[makeReceivedAmountMapKey(buyer, periodKey)] = String(Math.round(sum * 100) / 100);
        });

        return {
          paymentStatusMap: {} as Record<string, 'Received' | 'Not Received'>,
          customBillNosMap: mergedBills,
          remarksMap: mergedRemarks,
          receivedAmountMap: mergedRecv,
          paymentModeMap: mergedMode,
          paidTillMonthMap: mergedPaidTill,
        };
      };

      const initialBySource: Record<string, CycleCollectionEntriesData> = {};
      sourceIds.forEach((sid) => {
        initialBySource[sid] = {
          paymentStatusMap: readMapForCycle(sid, 'collection_paymentStatusMap', {}),
          customBillNosMap: readMapForCycle(sid, 'collection_customBillNosMap', {}),
          remarksMap: readMapForCycle(sid, 'collection_remarksMap', {}),
          receivedAmountMap: readMapForCycle(sid, 'collection_receivedAmountMap', {}),
          paymentModeMap: readMapForCycle(sid, 'collection_paymentModeMap', {}),
          paidTillMonthMap: readMapForCycle(sid, 'collection_paidTillMonthMap', {}),
        };
      });

      const initialMerged = mergeSourceEntries(initialBySource);
      setSourceEntriesByCycle(initialBySource);
      setPaymentStatusMap(initialMerged.paymentStatusMap);
      setCustomBillNosMap(initialMerged.customBillNosMap);
      setRemarksMap(initialMerged.remarksMap);
      setReceivedAmountMap(initialMerged.receivedAmountMap);
      setPaymentModeMap(initialMerged.paymentModeMap);
      setPaidTillMonthMap(initialMerged.paidTillMonthMap);
      setTimestampsMap({});
      setExpandedBuyer(null);
      setSelectedMonths(['all']);
      hydratedCycleRef.current = cycleId;
      setStateCycleId(cycleId);

      if (!isFirebaseConfigured()) {
        setSyncStatus('local_only');
        return;
      }

      setSyncStatus('syncing');
      const liveBySource: Record<string, CycleCollectionEntriesData> = { ...initialBySource };
      const metaBySource: Record<string, CollectionSnapshotMeta> = {};
      const unsubs = sourceIds.map((sid) =>
        subscribeToCycleCollectionEntries(
          sid,
          (remoteData, meta) => {
            if (activeCycleIdRef.current !== cycleId) return;
            const snapMeta: CollectionSnapshotMeta = meta || { fromCache: false, hasPendingWrites: false };
            metaBySource[sid] = snapMeta;

            const rec = reconcileCollectionSnapshot({
              cycleId: sid,
              authoritativeServerData: authoritativeServerByCycleRef.current[sid] ?? null,
              incomingSnapshotData: remoteData,
              meta: snapMeta,
              pendingEdits: editQueueRef.current?.getPendingForCycle(sid) || [],
            });
            if (rec.ignoredStaleCache) return;

            authoritativeServerByCycleRef.current[sid] = rec.nextAuthoritativeServerData;
            if (!snapMeta.fromCache) {
              writeCycleCollectionToLocalCache(sid, rec.displayedData);
            }
            liveBySource[sid] = rec.displayedData;
            setSourceEntriesByCycle({ ...liveBySource });

            const merged = mergeSourceEntries(liveBySource);
            setPaymentStatusMap(merged.paymentStatusMap);
            setCustomBillNosMap(merged.customBillNosMap);
            setRemarksMap(merged.remarksMap);
            setReceivedAmountMap(merged.receivedAmountMap);
            setPaymentModeMap(merged.paymentModeMap);
            setPaidTillMonthMap(merged.paidTillMonthMap);

            const allConfirmed = sourceIds.every((id) => {
              const m = metaBySource[id];
              return m && !m.fromCache && !m.hasPendingWrites;
            });
            setSyncStatus(allConfirmed ? 'synced' : 'syncing');
            setSyncErrorMessage('');
          },
          (err) => {
            if (activeCycleIdRef.current !== cycleId) return;
            console.warn('Firebase sync error:', err?.message || err);
            setSyncStatus('error');
            setSyncErrorMessage(err?.message || 'Firestore Database not created or rules missing');
          }
        )
      );

      return () => {
        unsubs.forEach((u) => u());
      };
    }

    const cyclePending = editQueueRef.current?.getPendingForCycle(cycleId) || [];
    const cachedBase: CycleCollectionEntriesData = {
      paymentStatusMap: readCycleMap('collection_paymentStatusMap', {}),
      customBillNosMap: readCycleMap('collection_customBillNosMap', {}),
      remarksMap: readCycleMap('collection_remarksMap', {}),
      receivedAmountMap: readCycleMap('collection_receivedAmountMap', {}),
      paymentModeMap: readCycleMap('collection_paymentModeMap', {}),
      paidTillMonthMap: readCycleMap('collection_paidTillMonthMap', {}),
    };
    const initialDisplayed = applyPendingEditsOverlay(cachedBase, cyclePending, cycleId);

    setPaymentStatusMap(initialDisplayed.paymentStatusMap);
    setCustomBillNosMap(initialDisplayed.customBillNosMap);
    setRemarksMap(initialDisplayed.remarksMap);
    setReceivedAmountMap(initialDisplayed.receivedAmountMap);
    setPaymentModeMap(initialDisplayed.paymentModeMap);
    setPaidTillMonthMap(initialDisplayed.paidTillMonthMap);
    setTimestampsMap(readCycleMap('collection_timestampsMap', {}));
    setExpandedBuyer(null);
    setSelectedMonths(readCycleMap<string[]>('collection_selectedMonths', ['all']));
    hydratedCycleRef.current = cycleId;
    setStateCycleId(cycleId);

    if (!isFirebaseConfigured()) {
      setSyncStatus('local_only');
      return;
    }

    setSyncStatus('syncing');
    const unsubscribe = subscribeToCycleCollectionEntries(
      cycleId,
      (remoteData, meta) => {
        if (activeCycleIdRef.current !== cycleId) return;
        const snapMeta: CollectionSnapshotMeta = meta || { fromCache: false, hasPendingWrites: false };
        lastSnapshotMetaByCycleRef.current[cycleId] = snapMeta;
        if (snapMeta.docUpdatedAtByBuyer) {
          docUpdatedAtByCycleRef.current[cycleId] = {
            ...(docUpdatedAtByCycleRef.current[cycleId] || {}),
            ...snapMeta.docUpdatedAtByBuyer,
          };
        }

        const rec = reconcileCollectionSnapshot({
          cycleId,
          authoritativeServerData: authoritativeServerByCycleRef.current[cycleId] ?? null,
          incomingSnapshotData: remoteData,
          meta: snapMeta,
          pendingEdits: editQueueRef.current?.getPendingForCycle(cycleId) || [],
        });

        if (rec.ignoredStaleCache) {
          refreshSyncBadgeForCycle(cycleId);
          return;
        }

        authoritativeServerByCycleRef.current[cycleId] = rec.nextAuthoritativeServerData;
        setPaymentStatusMap(rec.displayedData.paymentStatusMap);
        setCustomBillNosMap(rec.displayedData.customBillNosMap);
        setRemarksMap(rec.displayedData.remarksMap);
        setReceivedAmountMap(rec.displayedData.receivedAmountMap);
        setPaymentModeMap(rec.displayedData.paymentModeMap);
        setPaidTillMonthMap(rec.displayedData.paidTillMonthMap);

        // Once confirmed server state arrives, update localStorage cleanly so deleted/recovered keys vanish
        if (!snapMeta.fromCache && !snapMeta.hasPendingWrites) {
          writeCycleCollectionToLocalCache(cycleId, rec.displayedData);
        }

        setSyncStatus(rec.syncStatus);
        if (rec.syncStatus !== 'error') {
          setSyncErrorMessage('');
        }
      },
      (err) => {
        if (activeCycleIdRef.current !== cycleId) return;
        console.warn('Firebase sync error:', err?.message || err);
        setSyncStatus('error');
        setSyncErrorMessage(err?.message || 'Firestore Database not created or rules missing');
      }
    );

    return () => {
      unsubscribe();
    };
  }, [activeCycle.id, activeCycle.isJointView]);

  const handleSyncAllToFirestore = async () => {
    if (activeCycle.isJointView) return;
    if (!isFirebaseConfigured()) {
      alert('Firebase credentials not set in .env.local. Add NEXT_PUBLIC_FIREBASE_* variables to enable Cloud Firestore sync.');
      return;
    }
    const targetCycleId = activeCycle.id;
    const queue = editQueueRef.current;
    if (!queue) return;

    const pendingCount = queue.getPendingForCycle(targetCycleId).length;
    if (pendingCount === 0) {
      refreshSyncBadgeForCycle(targetCycleId);
      return;
    }

    setSyncStatus('syncing');
    const result = await queue.retryCycleEdits(targetCycleId);
    if (activeCycleIdRef.current !== targetCycleId) return;
    if (result.failed > 0) {
      setSyncStatus('error');
      setSyncErrorMessage(`${result.failed} pending field edit(s) failed to sync. Click Sync to retry.`);
    } else {
      refreshSyncBadgeForCycle(targetCycleId);
    }
  };

  // Persist filter and option selections
  useEffect(() => { if (typeof window !== 'undefined') localStorage.setItem('collection_selectedMonths', JSON.stringify(selectedMonths)); }, [selectedMonths]);
  useEffect(() => { if (typeof window !== 'undefined') localStorage.setItem('collection_gstViewFilter', gstViewFilter); }, [gstViewFilter]);
  useEffect(() => { if (typeof window !== 'undefined') localStorage.setItem('collection_filterPaymentStatus', filterPaymentStatus); }, [filterPaymentStatus]);
  useEffect(() => { if (typeof window !== 'undefined') localStorage.setItem('collection_unpaidPaidTillFilter', unpaidPaidTillFilter); }, [unpaidPaidTillFilter]);
  useEffect(() => { if (typeof window !== 'undefined') localStorage.setItem('collection_selectedPlaces', JSON.stringify(selectedPlaces)); }, [selectedPlaces]);
  useEffect(() => { if (typeof window !== 'undefined') localStorage.setItem('collection_buyerSearch', buyerSearch); }, [buyerSearch]);

  // Persist PDF options
  useEffect(() => { if (typeof window !== 'undefined') localStorage.setItem('collection_pdfOrientation', pdfOrientation); }, [pdfOrientation]);
  useEffect(() => { if (typeof window !== 'undefined') localStorage.setItem('collection_pdfMonthFilter', pdfMonthFilter); }, [pdfMonthFilter]);
  useEffect(() => { if (typeof window !== 'undefined') localStorage.setItem('collection_pdfGstFilter', pdfGstFilter); }, [pdfGstFilter]);
  useEffect(() => { if (typeof window !== 'undefined') localStorage.setItem('collection_pdfPaymentFilter', pdfPaymentFilter); }, [pdfPaymentFilter]);

  useEffect(() => { if (typeof window !== 'undefined') localStorage.setItem('collection_pdfIncludeCommCol', String(pdfIncludeCommCol)); }, [pdfIncludeCommCol]);
  useEffect(() => { if (typeof window !== 'undefined') localStorage.setItem('collection_pdfIncludeGstCol', String(pdfIncludeGstCol)); }, [pdfIncludeGstCol]);
  useEffect(() => { if (typeof window !== 'undefined') localStorage.setItem('collection_pdfIncludeReceivedCol', String(pdfIncludeReceivedCol)); }, [pdfIncludeReceivedCol]);
  useEffect(() => { if (typeof window !== 'undefined') localStorage.setItem('collection_pdfIncludeBalanceCol', String(pdfIncludeBalanceCol)); }, [pdfIncludeBalanceCol]);
  useEffect(() => { if (typeof window !== 'undefined') localStorage.setItem('collection_pdfIncludePaidTillCol', String(pdfIncludePaidTillCol)); }, [pdfIncludePaidTillCol]);
  useEffect(() => { if (typeof window !== 'undefined') localStorage.setItem('collection_pdfIncludeBillNosCol', String(pdfIncludeBillNosCol)); }, [pdfIncludeBillNosCol]);
  useEffect(() => { if (typeof window !== 'undefined') localStorage.setItem('collection_pdfIncludeStatusCol', String(pdfIncludeStatusCol)); }, [pdfIncludeStatusCol]);
  useEffect(() => { if (typeof window !== 'undefined') localStorage.setItem('collection_pdfIncludeRemarksCol', String(pdfIncludeRemarksCol)); }, [pdfIncludeRemarksCol]);
  useEffect(() => { if (typeof window !== 'undefined') localStorage.setItem('collection_pdfIncludeQRCode', String(pdfIncludeQRCode)); }, [pdfIncludeQRCode]);

  // ⚡ PERFORMANCE OPTIMIZATION 1: Pre-calculate & memoize parsed metadata for all raw rows once, scoped to activeCycle date bounds
  const parsedRows = useMemo(() => {
    const bounds = getCycleDateBounds(activeCycle);
    return data
      .filter(row => {
        const rawDate = row['DATE'] || row['Date'] || row.date;
        const parsedDate = parseTransactionDate(rawDate);
        if (!parsedDate) return true;
        return isDateInRange(parsedDate, bounds.from, bounds.to);
      })
      .map(row => {
        const buyerRaw = (row['BUYER NAME'] || row['BUYER'] || row.buyer || '').toString();
        const rawClean = buyerRaw.replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
        const buyerClean =
          activeCycle.id === HISTORICAL_CYCLE_ID
            ? rawClean
            : resolveBuyerAliasDisplayName(rawClean, buyerAliasRegistry).canonicalName || rawClean;
        const placeClean = (row['SHOP LOC'] || row['SHOP LOCATION'] || row['PLACE'] || row['LOCATION'] || row['CITY'] || row['ROAD'] || '').toString().trim() || '-';
        const billNo = (row['BILL NO'] || row['BILL'] || row.billNo || '').toString().trim();
        const qty = typeof row.quantity === 'number' ? row.quantity : findQuantityField(row);
        const amt = typeof row.amount === 'number' ? row.amount : findAmountField(row);
        const miller = (row['MILLER NAME'] || row.miller || '').toString();
        const isNidhiAgro = miller.toLowerCase().includes('nidhi agro');
        const monthStr = getRowMonthYear(row);

        return {
          row,
          buyerClean,
          placeClean,
          billNo,
          qty,
          amt,
          miller,
          isNidhiAgro,
          monthStr,
          rawCommission: row.commission,
        };
      });
  }, [data, activeCycle]);

  // Extract all unique months from dataset sorted chronologically
  const availableMonthsList = useMemo(() => {
    const monthsMap = new Map<string, Date>();
    parsedRows.forEach(item => {
      if (item.monthStr && item.monthStr !== 'Unknown Month' && !monthsMap.has(item.monthStr)) {
        const rawDate = item.row['DATE'] || item.row['Date'] || item.row.date;
        const d = parseRowDate(rawDate) || new Date();
        monthsMap.set(item.monthStr, d);
      }
    });
    return Array.from(monthsMap.entries())
      .sort((a, b) => a[1].getTime() - b[1].getTime())
      .map(entry => entry[0]);
  }, [parsedRows]);

  // ⚡ PERFORMANCE OPTIMIZATION 2: Convert selected months to Set for O(1) lookups
  const selectedMonthsSet = useMemo(() => new Set(selectedMonths), [selectedMonths]);
  const isAllMonths = useMemo(
    () => selectedMonthsSet.has('all') || selectedMonths.length === 0 || selectedMonths.length === availableMonthsList.length,
    [selectedMonthsSet, selectedMonths.length, availableMonthsList.length]
  );

  // Aggregate buyer rows based on selected tick-box Months filter
  const jointViewComputation = useMemo(() => {
    if (!activeCycle.isJointView) return null;
    const sourceIds =
      activeCycle.sourceCycleIds && activeCycle.sourceCycleIds.length > 0
        ? activeCycle.sourceCycleIds
        : [HISTORICAL_CYCLE_ID, NEW_CYCLE_ID];

    const sources = sourceIds.map((sid) => {
      const cycleObj =
        cycles.find((c) => c.id === sid) ||
        ({
          id: sid,
          name: sid === HISTORICAL_CYCLE_ID ? 'April – July 2026' : 'August – November 2026',
          startMonth: sid === HISTORICAL_CYCLE_ID ? 4 : 8,
          startYear: 2026,
          endMonth: sid === HISTORICAL_CYCLE_ID ? 7 : 11,
          endYear: 2026,
          periodLabel: sid === HISTORICAL_CYCLE_ID ? 'April 2026 to July 2026' : 'August 2026 to November 2026',
          shortLabel: sid === HISTORICAL_CYCLE_ID ? '2026-Apr-Jul' : '2026-Aug-Nov',
          createdAt: '',
          isHistorical: sid === HISTORICAL_CYCLE_ID,
        } as BillingCycle);

      const bounds = getCycleDateBounds(cycleObj);
      const cycleTx = data.filter((row) => {
        const tag = row.__sourceCycleId || row.cycleId;
        if (tag) return tag === sid;
        const rawDate = row['DATE'] || row['Date'] || row.date;
        const d = parseTransactionDate(rawDate);
        return d ? isDateInRange(d, bounds.from, bounds.to) : sid === HISTORICAL_CYCLE_ID;
      });

      let calcSettings = {
        commissionType: cycleObj.settings?.commissionType || commissionType,
        commissionRate: cycleObj.settings?.commissionRate ?? commissionRate,
        fixedRate: cycleObj.settings?.fixedRate ?? fixedRate,
      };
      if (typeof window !== 'undefined') {
        try {
          const rawSettings = localStorage.getItem(getCycleStorageKey(sid, 'settings'));
          if (rawSettings) {
            const parsed = JSON.parse(rawSettings);
            calcSettings = {
              commissionType: parsed.commissionType || calcSettings.commissionType,
              commissionRate: typeof parsed.commissionRate === 'number' ? parsed.commissionRate : calcSettings.commissionRate,
              fixedRate: typeof parsed.fixedRate === 'number' ? parsed.fixedRate : calcSettings.fixedRate,
            };
          }
        } catch { }
      }

      return {
        cycle: cycleObj,
        transactions: cycleTx,
        collectionEntries: sourceEntriesByCycle[sid] || {
          paymentStatusMap: {},
          customBillNosMap: {},
          remarksMap: {},
          receivedAmountMap: {},
          paymentModeMap: {},
          paidTillMonthMap: {},
        },
        settings: calcSettings,
      };
    });

    return computeJointViewBuyerAggregations({
      sources,
      selectedMonths,
      isAllMonths,
      buyerAliasRegistry,
    });
  }, [activeCycle.isJointView, activeCycle.sourceCycleIds, cycles, data, sourceEntriesByCycle, commissionType, commissionRate, fixedRate, selectedMonths, isAllMonths, buyerAliasRegistry]);

  const aggregatedBuyers = useMemo(() => {
    if (jointViewComputation) {
      return jointViewComputation.buyers;
    }

    const grouped: Record<string, {
      buyer: string;
      place: string;
      totalQty: number;
      baseComm: number;
      autoBillNosSet: Set<string>;
    }> = {};

    parsedRows.forEach(item => {
      // Fast O(1) month filter lookup
      if (!isAllMonths && !selectedMonthsSet.has(item.monthStr)) return;

      if (!item.buyerClean) return;

      let comm = 0;
      if (typeof item.rawCommission !== 'undefined' && item.rawCommission !== null && !isNaN(parseFloat(item.rawCommission))) {
        comm = parseFloat(item.rawCommission);
      } else if (item.isNidhiAgro) {
        comm = item.amt * 0.01;
      } else if (commissionType === 'percentage') {
        comm = item.amt * commissionRate;
      } else {
        comm = item.qty * fixedRate;
      }

      const buyerKey = normalizePartyName(item.buyerClean);
      if (!buyerKey) return;

      if (!grouped[buyerKey]) {
        grouped[buyerKey] = {
          buyer: item.buyerClean,
          place: item.placeClean,
          totalQty: 0,
          baseComm: 0,
          autoBillNosSet: new Set(),
        };
      }

      grouped[buyerKey].totalQty += item.qty;
      grouped[buyerKey].baseComm += comm;
      if (item.placeClean && item.placeClean !== '-' && grouped[buyerKey].place === '-') {
        grouped[buyerKey].place = item.placeClean;
      }
      if (item.billNo) {
        grouped[buyerKey].autoBillNosSet.add(item.billNo);
      }
    });

    const activePeriodKey = isAllMonths
      ? ALL_PERIODS_KEY
      : selectedMonths.length === 1
        ? `month::${selectedMonths[0]}`
        : `months::${[...selectedMonths].sort().join('|')}`;

    // Build normalized buyer lookup indices so case/whitespace/punctuation differences match cleanly
    const buildNormMap = <T,>(src: Record<string, T>) => {
      const m = new Map<string, T>();
      Object.entries(src).forEach(([k, v]) => {
        const nk = normalizePartyName(k);
        if (nk && !m.has(nk)) m.set(nk, v);
      });
      return m;
    };
    const buildCanonMap = <T,>(src: Record<string, T>) => {
      const m = new Map<string, T>();
      Object.entries(src).forEach(([k, v]) => {
        const ck = canonicalBuyerLookupKey(k);
        if (ck && !m.has(ck)) m.set(ck, v);
      });
      return m;
    };
    const normPaymentMode = buildNormMap(paymentModeMap);
    const canonPaymentMode = buildCanonMap(paymentModeMap);
    const normCustomBills = buildNormMap(customBillNosMap);
    const normRemarks = buildNormMap(remarksMap);
    const normPaymentStatus = buildNormMap(paymentStatusMap);
    const normPaidTill = buildNormMap(paidTillMonthMap);
    const canonPaidTill = buildCanonMap(paidTillMonthMap);

    const normRecvByPeriod = new Map<string, string>();
    const canonRecvByPeriod = new Map<string, string>();
    const normMonthSumByBuyer = new Map<string, number>();
    const canonMonthSumByBuyer = new Map<string, number>();

    const preferNonZeroRecv = (map: Map<string, string>, key: string, val: string) => {
      const existing = map.get(key);
      if (existing === undefined || ((parseFloat(existing) || 0) === 0 && (parseFloat(val) || 0) > 0)) {
        map.set(key, val);
      }
    };

    Object.entries(receivedAmountMap).forEach(([mapKey, val]) => {
      const { buyer: kb, periodKey: kp } = parseReceivedAmountMapKey(mapKey);
      const nb = normalizePartyName(kb);
      const cb = canonicalBuyerLookupKey(kb);
      if (nb) preferNonZeroRecv(normRecvByPeriod, `${nb}::${kp}`, val);
      if (cb) preferNonZeroRecv(canonRecvByPeriod, `${cb}::${kp}`, val);

      if (kp.startsWith('month::')) {
        const num = parseFloat(val);
        if (!isNaN(num) && num > 0) {
          if (nb) normMonthSumByBuyer.set(nb, (normMonthSumByBuyer.get(nb) || 0) + num);
          if (cb) canonMonthSumByBuyer.set(cb, (canonMonthSumByBuyer.get(cb) || 0) + num);
        }
      }
    });

    return Object.values(grouped)
      .sort((a, b) => a.buyer.localeCompare(b.buyer))
      .map((item, idx) => {
        const slNo = (idx + 1).toString();
        const normBuyer = normalizePartyName(item.buyer);
        const canonBuyer = canonicalBuyerLookupKey(item.buyer);
        const autoBills = Array.from(item.autoBillNosSet).sort((x, y) => {
          const nx = parseInt(x, 10);
          const ny = parseInt(y, 10);
          if (!isNaN(nx) && !isNaN(ny)) return nx - ny;
          return x.localeCompare(y);
        }).join(', ');

        const defaultBillNo = slNo;
        const paymentMode =
          paymentModeMap[item.buyer] ||
          normPaymentMode.get(normBuyer) ||
          canonPaymentMode.get(canonBuyer) ||
          'CASH';
        const isGst = paymentMode === 'CHQEE';
        const gstAmt = isGst ? item.baseComm * 0.18 : 0;
        const totalPayable = item.baseComm + gstAmt;

        const recvKey = makeReceivedAmountMapKey(item.buyer, activePeriodKey);
        const legacyAllKey = isAllMonths ? makeReceivedAmountMapKey(item.buyer, '__all__') : '';
        let rawRecvStr =
          receivedAmountMap[recvKey] ??
          normRecvByPeriod.get(`${normBuyer}::${activePeriodKey}`) ??
          canonRecvByPeriod.get(`${canonBuyer}::${activePeriodKey}`) ??
          (legacyAllKey ? receivedAmountMap[legacyAllKey] : undefined) ??
          '';
        if (isAllMonths && (!rawRecvStr || (parseFloat(rawRecvStr) || 0) === 0)) {
          const monthSum = normMonthSumByBuyer.get(normBuyer) ?? canonMonthSumByBuyer.get(canonBuyer);
          if (monthSum && monthSum > 0) {
            rawRecvStr = String(Math.round(monthSum * 100) / 100);
          }
        }
        const receivedAmt = parseFloat(rawRecvStr) || 0;
        const balanceDue = Math.max(0, totalPayable - receivedAmt);

        let tallyStatus: 'Tallied' | 'Partial' | 'Unpaid' = 'Unpaid';
        if (receivedAmt >= totalPayable - 0.01 && totalPayable > 0) {
          tallyStatus = 'Tallied';
        } else if (receivedAmt > 0) {
          tallyStatus = 'Partial';
        }

        const customBills =
          customBillNosMap[item.buyer] !== undefined
            ? customBillNosMap[item.buyer]
            : normCustomBills.get(normBuyer) !== undefined
              ? normCustomBills.get(normBuyer)!
              : defaultBillNo;
        const remarks = remarksMap[item.buyer] ?? normRemarks.get(normBuyer) ?? '';
        const status =
          paymentStatusMap[item.buyer] ||
          normPaymentStatus.get(normBuyer) ||
          (tallyStatus === 'Tallied' ? 'Received' : 'Not Received');
        const paidTillMonth =
          paidTillMonthMap[item.buyer] ||
          normPaidTill.get(normBuyer) ||
          canonPaidTill.get(canonBuyer) ||
          (tallyStatus === 'Tallied' ? 'Fully Paid' : 'None');

        return {
          buyer: item.buyer,
          place: item.place,
          totalQty: item.totalQty,
          baseComm: item.baseComm,
          paymentMode,
          isGst,
          gstAmt,
          totalPayable,
          receivedAmtStr: rawRecvStr,
          receivedAmt,
          balanceDue,
          tallyStatus,
          paidTillMonth,
          autoBillNos: autoBills,
          billNos: customBills,
          paymentStatus: status,
          remarks,
          periodBreakdown: undefined as BuyerPeriodBreakdownRow[] | undefined,
        };
      });
  }, [jointViewComputation, parsedRows, commissionType, commissionRate, fixedRate, isAllMonths, selectedMonthsSet, selectedMonths, paymentStatusMap, customBillNosMap, remarksMap, receivedAmountMap, paymentModeMap, paidTillMonthMap]);

  // Unique list of places
  const allPlacesList = useMemo(() => {
    const set = new Set<string>();
    aggregatedBuyers.forEach(b => {
      if (b.place && b.place !== '-') set.add(b.place);
    });
    return Array.from(set).sort();
  }, [aggregatedBuyers]);

  // ⚡ PERFORMANCE OPTIMIZATION 3: Place lookups using Set
  const selectedPlacesSet = useMemo(() => new Set(selectedPlaces.map(p => p.toLowerCase())), [selectedPlaces]);
  const pdfSelectedPlacesSet = useMemo(() => new Set(pdfSelectedPlaces.map(p => p.toLowerCase())), [pdfSelectedPlaces]);
  const isAllPlaces = useMemo(
    () => selectedPlaces.includes('all') || selectedPlaces.length === 0 || selectedPlaces.length === allPlacesList.length,
    [selectedPlaces, allPlacesList.length]
  );

  // Filtered buyers for display
  const filteredBuyers = useMemo(() => {
    const query = deferredBuyerSearch.trim().toLowerCase();

    return aggregatedBuyers.filter(b => {
      if (filterPaymentStatus === 'Received' && b.tallyStatus !== 'Tallied' && b.paymentStatus !== 'Received') return false;
      if (filterPaymentStatus === 'Not Received' && (b.tallyStatus === 'Tallied' || b.paymentStatus === 'Received')) return false;
      if (filterPaymentStatus === 'Partial' && b.tallyStatus !== 'Partial') return false;

      if (unpaidPaidTillFilter !== 'all') {
        if (unpaidPaidTillFilter === 'none') {
          if (b.paidTillMonth !== 'None' && b.paidTillMonth !== 'Unpaid') return false;
        } else if (b.paidTillMonth !== unpaidPaidTillFilter) {
          return false;
        }
      }

      if (gstViewFilter === 'With GST' && b.paymentMode !== 'CHQEE') return false;
      if (gstViewFilter === 'Without GST' && b.paymentMode !== 'CASH') return false;

      if (!isAllPlaces && !selectedPlacesSet.has(b.place.toLowerCase())) return false;

      if (query) {
        const permanentId = encodeFirestoreDocId(normalizePartyName(b.buyer));
        const aliases = buyerAliasRegistry?.canonicalById?.[permanentId]?.aliases || [];
        const matched = matchesCollectionSearchQuery({
          query: deferredBuyerSearch,
          buyerName: b.buyer,
          place: b.place,
          billNos: b.billNos,
          autoBillNos: b.autoBillNos,
          aliases,
        });
        if (!matched) return false;
      }

      return true;
    });
  }, [aggregatedBuyers, filterPaymentStatus, unpaidPaidTillFilter, gstViewFilter, isAllPlaces, selectedPlacesSet, deferredBuyerSearch, buyerAliasRegistry]);

  // Summary Totals
  const summaryTotals = useMemo(() => {
    let totalQty = 0;
    let totalBaseComm = 0;
    let totalGstAmt = 0;
    let totalPayable = 0;
    let totalReceivedAmt = 0;
    let totalBalanceDue = 0;
    let talliedCount = 0;
    let partialCount = 0;
    let unpaidCount = 0;
    let cashCount = 0;
    let chqCount = 0;

    filteredBuyers.forEach(b => {
      totalQty += b.totalQty;
      totalBaseComm += b.baseComm;
      totalGstAmt += b.gstAmt;
      totalPayable += b.totalPayable;
      totalReceivedAmt += b.receivedAmt;
      totalBalanceDue += b.balanceDue;

      if (b.paymentMode === 'CASH') cashCount++;
      else chqCount++;

      if (b.tallyStatus === 'Tallied' || b.paymentStatus === 'Received') {
        talliedCount++;
      } else if (b.tallyStatus === 'Partial') {
        partialCount++;
      } else {
        unpaidCount++;
      }
    });

    return {
      totalBuyers: filteredBuyers.length,
      totalQty,
      totalBaseComm,
      totalGstAmt,
      totalPayable,
      totalReceivedAmt,
      totalBalanceDue,
      talliedCount,
      partialCount,
      unpaidCount,
      cashCount,
      chqCount,
    };
  }, [filteredBuyers]);

  const activePeriodKey = useMemo(() => {
    if (isAllMonths) return ALL_PERIODS_KEY;
    if (selectedMonths.length === 1) return `month::${selectedMonths[0]}`;
    return `months::${[...selectedMonths].sort().join('|')}`;
  }, [isAllMonths, selectedMonths]);

  const recordBuyerEditTimestamp = useCallback((buyer: string, isPayment: boolean) => {
    const nowIso = new Date().toISOString();
    let result = { createdAt: nowIso, updatedAt: nowIso, lastPaymentAt: isPayment ? nowIso : (null as string | null) };
    setTimestampsMap((prev) => {
      const existing = prev[buyer];
      const next = {
        createdAt: existing?.createdAt || nowIso,
        updatedAt: nowIso,
        lastPaymentAt: isPayment ? nowIso : existing?.lastPaymentAt || null,
      };
      result = next;
      return { ...prev, [buyer]: next };
    });
    return result;
  }, []);

  // ⚡ Explicit, Cycle-Locked Field Edits (Zero whole-map saves, zero side-effects in state updaters)
  const togglePaymentMode = useCallback((buyer: string, currentMode?: string) => {
    if (activeCycle.isJointView) return;
    const cycleId = activeCycle.id;
    const activeMode = paymentModeMapRef.current[buyer] || currentMode || 'CASH';
    const nextMode: 'CHQEE' | 'CASH' = activeMode === 'CHQEE' ? 'CASH' : 'CHQEE';
    const ts = recordBuyerEditTimestamp(buyer, false);
    const expectedUpdatedAt = docUpdatedAtByCycleRef.current[cycleId]?.[buyer] ?? null;

    setPaymentModeMap(prev => ({ ...prev, [buyer]: nextMode }));
    editQueueRef.current?.enqueueEdit(
      {
        cycleId,
        isJointView: activeCycle.isJointView,
        buyer,
        field: 'paymentMode',
        value: nextMode,
        expectedUpdatedAt,
        createdAt: ts.createdAt,
      },
      { immediate: true }
    );
  }, [activeCycle.id, activeCycle.isJointView, recordBuyerEditTimestamp]);

  const handleReceivedAmtChange = useCallback((buyer: string, val: string) => {
    if (activeCycle.isJointView) return;
    const cycleId = activeCycle.id;
    const periodKey = activePeriodKey;
    const recvKey = makeReceivedAmountMapKey(buyer, periodKey);
    const prevAmt = parseFloat(receivedAmountMapRef.current[recvKey] || '0') || 0;
    const nextAmt = parseFloat(val || '0') || 0;
    const mode = paymentModeMapRef.current[buyer] || 'CASH';
    const remarks = remarksMapRef.current[buyer] || '';
    const ts = recordBuyerEditTimestamp(buyer, true);
    const expectedUpdatedAt = docUpdatedAtByCycleRef.current[cycleId]?.[buyer] ?? null;

    setReceivedAmountMap(prev => ({ ...prev, [recvKey]: val }));
    editQueueRef.current?.enqueueEdit(
      {
        cycleId,
        isJointView: activeCycle.isJointView,
        buyer,
        field: 'receivedAmount',
        periodKey,
        value: val,
        expectedUpdatedAt,
        createdAt: ts.createdAt,
        lastPaymentAt: ts.lastPaymentAt,
        ledgerDelta: { prevAmt, nextAmt, paymentMode: mode, remarks },
      },
      { debounceMs: 450 }
    );
  }, [activeCycle.id, activeCycle.isJointView, activePeriodKey, recordBuyerEditTimestamp]);

  const handlePaidTillMonthChange = useCallback((buyer: string, val: string) => {
    if (activeCycle.isJointView) return;
    const cycleId = activeCycle.id;
    const periodKey = activePeriodKey;
    const ts = recordBuyerEditTimestamp(buyer, true);
    const recvKey = makeReceivedAmountMapKey(buyer, periodKey);
    const prevAmt = parseFloat(receivedAmountMapRef.current[recvKey] || '0') || 0;
    const mode = paymentModeMapRef.current[buyer] || 'CASH';
    const expectedUpdatedAt = docUpdatedAtByCycleRef.current[cycleId]?.[buyer] ?? null;

    let newRecvVal = '0';
    if (val !== 'None') {
      let targetMonthsSet = new Set<string>();
      if (val === 'Fully Paid') {
        targetMonthsSet = new Set(availableMonthsList);
      } else {
        const idx = availableMonthsList.indexOf(val);
        if (idx !== -1) {
          targetMonthsSet = new Set(availableMonthsList.slice(0, idx + 1));
        } else {
          targetMonthsSet.add(val);
        }
      }

      const isGst = mode === 'CHQEE';
      let cumBaseComm = 0;

      parsedRows.forEach(item => {
        if (item.buyerClean !== buyer) return;
        if (targetMonthsSet.size > 0 && item.monthStr && !targetMonthsSet.has(item.monthStr)) return;

        let comm = 0;
        if (typeof item.rawCommission !== 'undefined' && item.rawCommission !== null && !isNaN(parseFloat(item.rawCommission))) {
          comm = parseFloat(item.rawCommission);
        } else if (item.isNidhiAgro) {
          comm = item.amt * 0.01;
        } else if (commissionType === 'percentage') {
          comm = item.amt * commissionRate;
        } else {
          comm = item.qty * fixedRate;
        }
        cumBaseComm += comm;
      });

      const cumGst = isGst ? cumBaseComm * 0.18 : 0;
      newRecvVal = (cumBaseComm + cumGst).toFixed(2);
    }

    const nextAmt = parseFloat(newRecvVal) || 0;
    setPaidTillMonthMap(prev => ({ ...prev, [buyer]: val }));
    setReceivedAmountMap(prev => ({ ...prev, [recvKey]: newRecvVal }));

    editQueueRef.current?.enqueueEdit(
      {
        cycleId,
        isJointView: activeCycle.isJointView,
        buyer,
        field: 'paidTillMonth',
        value: val,
        expectedUpdatedAt,
        createdAt: ts.createdAt,
        lastPaymentAt: ts.lastPaymentAt,
      },
      { immediate: true }
    );
    editQueueRef.current?.enqueueEdit(
      {
        cycleId,
        isJointView: activeCycle.isJointView,
        buyer,
        field: 'receivedAmount',
        periodKey,
        value: newRecvVal,
        expectedUpdatedAt,
        createdAt: ts.createdAt,
        lastPaymentAt: ts.lastPaymentAt,
        ledgerDelta: { prevAmt, nextAmt, paymentMode: mode, remarks: `Paid Till: ${val}` },
      },
      { immediate: true }
    );
  }, [activeCycle.id, activeCycle.isJointView, activePeriodKey, availableMonthsList, parsedRows, commissionType, commissionRate, fixedRate, recordBuyerEditTimestamp]);

  const togglePaymentStatus = useCallback((buyer: string, currentStatus?: string) => {
    if (activeCycle.isJointView) return;
    const cycleId = activeCycle.id;
    const activeStatus = paymentStatusMapRef.current[buyer] || currentStatus || 'Not Received';
    const nextStatus: 'Received' | 'Not Received' = activeStatus === 'Received' ? 'Not Received' : 'Received';
    const ts = recordBuyerEditTimestamp(buyer, false);
    const expectedUpdatedAt = docUpdatedAtByCycleRef.current[cycleId]?.[buyer] ?? null;

    setPaymentStatusMap(prev => ({ ...prev, [buyer]: nextStatus }));
    editQueueRef.current?.enqueueEdit(
      {
        cycleId,
        isJointView: activeCycle.isJointView,
        buyer,
        field: 'paymentStatus',
        value: nextStatus,
        expectedUpdatedAt,
        createdAt: ts.createdAt,
      },
      { immediate: true }
    );
  }, [activeCycle.id, activeCycle.isJointView, recordBuyerEditTimestamp]);

  const handleBillNosChange = useCallback((buyer: string, val: string) => {
    if (activeCycle.isJointView) return;
    const cycleId = activeCycle.id;
    const ts = recordBuyerEditTimestamp(buyer, false);
    const expectedUpdatedAt = docUpdatedAtByCycleRef.current[cycleId]?.[buyer] ?? null;

    setCustomBillNosMap(prev => ({ ...prev, [buyer]: val }));
    editQueueRef.current?.enqueueEdit(
      {
        cycleId,
        isJointView: activeCycle.isJointView,
        buyer,
        field: 'customBillNo',
        value: val,
        expectedUpdatedAt,
        createdAt: ts.createdAt,
      },
      { debounceMs: 450 }
    );
  }, [activeCycle.id, activeCycle.isJointView, recordBuyerEditTimestamp]);

  const handleRemarksChange = useCallback((buyer: string, val: string) => {
    if (activeCycle.isJointView) return;
    const cycleId = activeCycle.id;
    const ts = recordBuyerEditTimestamp(buyer, false);
    const expectedUpdatedAt = docUpdatedAtByCycleRef.current[cycleId]?.[buyer] ?? null;

    setRemarksMap(prev => ({ ...prev, [buyer]: val }));
    editQueueRef.current?.enqueueEdit(
      {
        cycleId,
        isJointView: activeCycle.isJointView,
        buyer,
        field: 'remark',
        value: val,
        expectedUpdatedAt,
        createdAt: ts.createdAt,
      },
      { debounceMs: 450 }
    );
  }, [activeCycle.id, activeCycle.isJointView, recordBuyerEditTimestamp]);

  // PDF Generation
  const generateCollectionDueListPDF = async () => {
    if (pdfExportingRef.current) return;
    pdfExportingRef.current = true;
    setShowPdfModal(false);

    try {
      const [{ default: jsPDF }, { default: autoTable }] = await Promise.all([
        import('jspdf'),
        import('jspdf-autotable'),
      ]);

      const isPdfAllPlaces = pdfSelectedPlaces.includes('all') || pdfSelectedPlaces.length === 0;

      const pdfRows = aggregatedBuyers.filter(b => {
        if (pdfPaymentFilter === 'Received' && b.tallyStatus !== 'Tallied' && b.paymentStatus !== 'Received') return false;
        if (pdfPaymentFilter === 'Not Received' && (b.tallyStatus === 'Tallied' || b.paymentStatus === 'Received')) return false;
        if (pdfPaymentFilter === 'Partial' && b.tallyStatus !== 'Partial') return false;

        if (pdfGstFilter === 'With GST' && b.paymentMode !== 'CHQEE') return false;
        if (pdfGstFilter === 'Without GST' && b.paymentMode !== 'CASH') return false;

        if (!isPdfAllPlaces && !pdfSelectedPlacesSet.has(b.place.toLowerCase())) return false;
        return true;
      });

      const doc = new jsPDF({ orientation: pdfOrientation, unit: 'pt', format: 'a4' });
    const pageWidth = doc.internal.pageSize.getWidth();
    const marginX = 20;
    let finalY = 20;

    // Helper for Indian number formatting
    const fmtNum = (val: number): string => {
      if (isNaN(val) || val === undefined || val === null) return '0.00';
      return val.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    };

    const fmtCurr = (val: number): string => {
      if (isNaN(val) || val === undefined || val === null) return '₹0.00';
      return `₹${val.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    };

    // ── Company Header (Compact Top Layout for Maximum Page Capacity) ──
    doc.setTextColor(0, 0, 255);
    doc.setFontSize(18);
    doc.setFont('helvetica', 'bold');
    doc.text((companyName || 'THEJAS CANVASING').toUpperCase(), pageWidth / 2, finalY, { align: 'center' });

    doc.setTextColor(0, 0, 0);
    doc.setFontSize(8.5);
    doc.setFont('helvetica', 'bold');
    doc.text(
      'No. 123, 1st Floor, 4th main Road, Yeshwanthpur, APMC Yard, Bengaluru - 560022',
      pageWidth / 2, finalY + 16, { align: 'center' }
    );
    doc.text(
      `Phone: ${companyPhone || (bankDetails?.upi ?? DEFAULT_BANK.upi)} ; PAN NO: ${companyPAN || 'AEBPA6445G'}; GST NO: ${companyGST || '29AEBPA6445G2Z0'}`,
      pageWidth / 2, finalY + 28, { align: 'center' }
    );
    doc.setLineWidth(1.2);
    doc.setDrawColor(0, 0, 255);
    doc.line(20, finalY + 36, pageWidth - 20, finalY + 36);
    finalY += 48;

    doc.setFontSize(11);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(185, 28, 28); // Vibrant Red title
    doc.text('COLLECTION STATUS & BROKERAGE DUE LIST', pageWidth / 2, finalY, { align: 'center' });
    finalY += 13;

    doc.setFontSize(7.5);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(71, 85, 105);

    const monthLabel = pdfMonthFilter === 'all' ? (periodOfBilling || 'All Months') : pdfMonthFilter;
    const placeLabel = isPdfAllPlaces ? 'All Places' : pdfSelectedPlaces.filter(p => p !== 'all').join(', ');
    const gstLabel = pdfGstFilter === 'With GST' ? 'GST Only' : pdfGstFilter === 'Without GST' ? 'NO GST Only' : 'All (GST + NO GST)';
    const filterStr = `Period: ${monthLabel}   |   Places: ${placeLabel}   |   Mode: ${gstLabel}   |   Status: ${pdfPaymentFilter.toUpperCase()}`;
    doc.text(filterStr, pageWidth / 2, finalY, { align: 'center' });
    finalY += 12;

    const shouldIncludeGstCol = pdfIncludeGstCol && (showGstInPdf !== false);

    const tableHeadRow = ['#', 'Buyer Name', 'Place'];
    if (pdfIncludeBillNosCol) tableHeadRow.push('Bill No');
    tableHeadRow.push('Qty (qtl)');
    tableHeadRow.push('Mode');
    if (pdfIncludeCommCol) tableHeadRow.push('Base Comm');
    if (shouldIncludeGstCol) tableHeadRow.push('18% GST');
    tableHeadRow.push('Payable');
    if (pdfIncludeReceivedCol) tableHeadRow.push('Received');
    if (pdfIncludeBalanceCol) tableHeadRow.push('Balance');
    if (pdfIncludePaidTillCol) tableHeadRow.push('Paid Till');
    if (pdfIncludeStatusCol) tableHeadRow.push('Status');
    if (pdfIncludeRemarksCol) tableHeadRow.push('Remarks');

    const tableBody = pdfRows.map((item, idx) => {
      const rowArr: (string | number)[] = [idx + 1, item.buyer, item.place];
      if (pdfIncludeBillNosCol) rowArr.push(item.billNos || '-');
      rowArr.push(fmtNum(item.totalQty));
      rowArr.push(item.paymentMode === 'CHQEE' ? 'GST' : 'NO GST');
      if (pdfIncludeCommCol) rowArr.push(fmtNum(item.baseComm));
      if (shouldIncludeGstCol) rowArr.push(fmtNum(item.gstAmt));
      rowArr.push(fmtNum(item.totalPayable));
      if (pdfIncludeReceivedCol) rowArr.push(fmtNum(item.receivedAmt));
      if (pdfIncludeBalanceCol) rowArr.push(fmtNum(item.balanceDue));
      if (pdfIncludePaidTillCol) rowArr.push(item.paidTillMonth || '-');
      if (pdfIncludeStatusCol) rowArr.push(item.tallyStatus === 'Tallied' ? 'Tallied' : item.tallyStatus === 'Partial' ? 'Partial' : 'Pending');
      if (pdfIncludeRemarksCol) rowArr.push(item.remarks || '');
      return rowArr;
    });

    const totalQtyAll = pdfRows.reduce((s, b) => s + b.totalQty, 0);
    const totalBaseCommAll = pdfRows.reduce((s, b) => s + b.baseComm, 0);
    const totalGstAll = pdfRows.reduce((s, b) => s + b.gstAmt, 0);
    const totalPayableAll = pdfRows.reduce((s, b) => s + b.totalPayable, 0);
    const totalReceivedAll = pdfRows.reduce((s, b) => s + b.receivedAmt, 0);
    const totalBalanceAll = pdfRows.reduce((s, b) => s + b.balanceDue, 0);

    const tableFootRow: string[] = ['TOTAL', '', ''];
    if (pdfIncludeBillNosCol) tableFootRow.push('');
    tableFootRow.push(fmtNum(totalQtyAll)); // Show ONLY Total Qty
    tableFootRow.push('');
    if (pdfIncludeCommCol) tableFootRow.push('');
    if (shouldIncludeGstCol) tableFootRow.push('');
    tableFootRow.push('');
    if (pdfIncludeReceivedCol) tableFootRow.push('');
    if (pdfIncludeBalanceCol) tableFootRow.push('');
    if (pdfIncludePaidTillCol) tableFootRow.push('');
    if (pdfIncludeStatusCol) tableFootRow.push('');
    if (pdfIncludeRemarksCol) tableFootRow.push('');

    const columnStyles: Record<number, any> = {};
    tableHeadRow.forEach((colName, index) => {
      if (colName === '#') {
        columnStyles[index] = { halign: 'center', cellWidth: 14 };
      } else if (colName === 'Buyer Name') {
        columnStyles[index] = { halign: 'left', fontStyle: 'bold' };
      } else if (colName === 'Place') {
        columnStyles[index] = { halign: 'left' };
      } else if (colName === 'Mode' || colName === 'Paid Till' || colName === 'Status') {
        columnStyles[index] = { halign: 'center' };
      } else if (colName.includes('Qty') || colName.includes('Comm') || colName.includes('GST') || colName.includes('Payable') || colName.includes('Received') || colName.includes('Balance')) {
        columnStyles[index] = { halign: 'right' };
      } else {
        columnStyles[index] = { halign: 'left' };
      }
    });

    autoTable(doc, {
      startY: finalY,
      head: [tableHeadRow],
      body: tableBody,
      foot: [tableFootRow],
      theme: 'grid',
      styles: {
        font: 'helvetica',
        fontSize: 6.8, // Compact font size to fit maximum rows in single page
        cellPadding: 1.8, // Reduced padding for high density
        lineWidth: 0.1,
        lineColor: [203, 213, 225],
        halign: 'left',
        valign: 'middle',
        minCellHeight: 11,
      },
      headStyles: {
        fillColor: [30, 41, 59], // Sleek Dark Slate column headings
        textColor: [255, 255, 255],
        halign: 'center',
        valign: 'middle',
        fontStyle: 'bold',
        fontSize: 7,
        lineWidth: 0.15,
        lineColor: [51, 65, 85],
        cellPadding: { top: 2.5, bottom: 2.5, left: 1, right: 1 },
        overflow: 'linebreak',
      },
      footStyles: {
        fillColor: [241, 245, 249],
        textColor: [15, 23, 42],
        fontStyle: 'bold',
        fontSize: 7,
        valign: 'middle',
        lineWidth: 0.2,
        lineColor: [148, 163, 184],
        cellPadding: 2.2,
      },
      columnStyles: columnStyles,
      margin: { left: marginX, right: marginX, top: 20, bottom: 20 },
    });

    finalY = (doc as any).lastAutoTable.finalY + 14;

    doc.setFontSize(8);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(30, 41, 59);
    doc.text('Authorized Signatory', pageWidth - marginX, finalY, { align: 'right' });
    finalY += 14;

    // Add dynamic page numbers footer
    const totalPages = (doc as any).internal.getNumberOfPages();
    for (let i = 1; i <= totalPages; i++) {
      doc.setPage(i);
      doc.setFontSize(7);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(100, 116, 139);
      doc.text(
        `Page ${i} of ${totalPages}  |  Generated by ${companyName}`,
        pageWidth / 2,
        doc.internal.pageSize.getHeight() - 10,
        { align: 'center' }
      );
    }

    let placeSuffix = 'All_Places';
    if (!isPdfAllPlaces && pdfSelectedPlaces.length > 0) {
      placeSuffix = pdfSelectedPlaces
        .map(p => p.trim())
        .map(p => p.charAt(0).toUpperCase() + p.slice(1))
        .join('_')
        .replace(/[^a-zA-Z0-9_]/g, '');
    }
    const monthSuffix = pdfMonthFilter === 'all' ? '' : `_${pdfMonthFilter.replace(/\s+/g, '_')}`;
      doc.save(`Collection_Due_List_${activeCycle.shortLabel}_${placeSuffix}${monthSuffix}.pdf`);
    } catch (err) {
      console.error('Collection PDF export failed:', err);
      alert('Failed to generate Collection Due List PDF. Please try again.');
    } finally {
      pdfExportingRef.current = false;
    }
  };

  const isHistoricalMigrationPending =
    activeCycle.id === HISTORICAL_CYCLE_ID &&
    Object.keys(receivedAmountMap).length === 0 &&
    Object.keys(remarksMap).length === 0 &&
    Object.keys(paidTillMonthMap).length === 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', color: '#1D1D1F' }}>
      {isJointView && (
        <div
          style={{
            background: 'rgba(59, 130, 246, 0.16)',
            border: '1px solid rgba(96, 165, 250, 0.45)',
            color: '#bfdbfe',
            padding: '0.75rem 1rem',
            borderRadius: '10px',
            fontSize: '12.5px',
          }}
        >
          <strong>Joint View ({activeCycle.periodLabel}):</strong>{' '}
          Combining transactions and received amounts from <strong>April – July 2026</strong> and <strong>August – November 2026</strong>. Payment edits are read-only here — switch to an individual billing cycle to record or edit payments.
        </div>
      )}
      {isJointView && jointViewComputation && jointViewComputation.ambiguousBuyerFlags.length > 0 && (
        <div
          style={{
            background: 'rgba(217, 119, 6, 0.16)',
            border: '1px solid rgba(251, 191, 36, 0.45)',
            color: '#92400E',
            padding: '0.65rem 1rem',
            borderRadius: '10px',
            fontSize: '12px',
          }}
        >
          <strong>Ambiguous Buyer Identities Flagged ({jointViewComputation.ambiguousBuyerFlags.length}):</strong>{' '}
          {jointViewComputation.ambiguousBuyerFlags.map((f) => f.variants.join(' / ')).join(' | ')} — kept separate to avoid merging different buyers.
        </div>
      )}
      {isHistoricalMigrationPending && (
        <div
          style={{
            background: 'rgba(217, 119, 6, 0.16)',
            border: '1px solid rgba(251, 191, 36, 0.45)',
            color: '#92400E',
            padding: '0.75rem 1rem',
            borderRadius: '10px',
            fontSize: '12.5px',
          }}
        >
          <strong>Historical April–July 2026 Collection Records Pending Recovery:</strong>{' '}
          <code>billing_cycles/2026-04_2026-07/collection_entries</code> currently has 0 records. Click{' '}
          <strong>Legacy Migration</strong> in the Billing Cycle bar above to review and recover the 128 buyer records (₹10,42,745.24).
        </div>
      )}
      {/* KPI Summary Grid */}
      <div style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
        gap: '0.85rem'
      }}>
        <div className="liquid-glass-panel liquid-card liquid-enter" style={{ padding: '0.85rem', borderRadius: '10px' }}>
          <span style={{ fontSize: '11px', color: '#6E6E73', fontWeight: 600, display: 'block', marginBottom: '3px' }}>Total Buyers</span>
          <span style={{ fontSize: '1.3rem', fontWeight: 800, color: '#1D1D1F' }}>{summaryTotals.totalBuyers}</span>
        </div>

        <div className="liquid-glass-panel liquid-card liquid-enter" style={{ border: '1px solid rgba(56, 189, 248, 0.25)', padding: '0.85rem', borderRadius: '10px' }}>
          <span style={{ fontSize: '11px', color: '#6E6E73', fontWeight: 600, display: 'block', marginBottom: '3px' }}>Total Quantity</span>
          <span style={{ fontSize: '1.3rem', fontWeight: 800, color: '#0369A1' }}>{summaryTotals.totalQty.toFixed(2)} <span style={{ fontSize: '0.8rem' }}>qtl</span></span>
        </div>

        <div className="liquid-glass-panel liquid-card liquid-enter liquid-enter-delay-1" style={{ padding: '0.85rem', borderRadius: '10px' }}>
          <span style={{ fontSize: '11px', color: '#6E6E73', fontWeight: 600, display: 'block', marginBottom: '3px' }}>Base Commission</span>
          <span style={{ fontSize: '1.3rem', fontWeight: 800, color: '#1D1D1F' }}>₹{summaryTotals.totalBaseComm.toFixed(2)}</span>
        </div>

        <div className="liquid-glass-panel liquid-card liquid-enter liquid-enter-delay-1" style={{ background: 'rgba(139, 92, 246, 0.14)', border: '1px solid rgba(139, 92, 246, 0.35)', padding: '0.85rem', borderRadius: '10px' }}>
          <span style={{ fontSize: '11px', color: '#6D28D9', fontWeight: 600, display: 'block', marginBottom: '3px' }}>18% GST ({summaryTotals.chqCount} GST)</span>
          <span style={{ fontSize: '1.3rem', fontWeight: 800, color: '#6D28D9' }}>₹{summaryTotals.totalGstAmt.toFixed(2)}</span>
        </div>

        <div className="liquid-glass-panel liquid-card liquid-enter liquid-enter-delay-1" style={{ background: 'rgba(245, 158, 11, 0.12)', border: '1px solid rgba(245, 158, 11, 0.3)', padding: '0.85rem', borderRadius: '10px' }}>
          <span style={{ fontSize: '11px', color: '#B45309', fontWeight: 600, display: 'block', marginBottom: '3px' }}>Total Payable</span>
          <span style={{ fontSize: '1.3rem', fontWeight: 800, color: '#B45309' }}>₹{summaryTotals.totalPayable.toFixed(2)}</span>
        </div>

        <div className="liquid-glass-panel liquid-card liquid-enter liquid-enter-delay-2" style={{ background: 'rgba(59, 130, 246, 0.16)', border: '1.5px solid rgba(59, 130, 246, 0.48)', padding: '0.85rem', borderRadius: '10px' }}>
          <span style={{ fontSize: '11px', color: '#1D4ED8', fontWeight: 700, display: 'block', marginBottom: '3px' }}>Total Received</span>
          <span style={{ fontSize: '1.3rem', fontWeight: 800, color: '#1D4ED8' }}>₹{summaryTotals.totalReceivedAmt.toFixed(2)}</span>
        </div>

        <div className="liquid-glass-panel liquid-card liquid-enter liquid-enter-delay-2" style={{ background: 'rgba(239, 68, 68, 0.16)', border: '1.5px solid rgba(239, 68, 68, 0.45)', padding: '0.85rem', borderRadius: '10px' }}>
          <span style={{ fontSize: '11px', color: '#B91C1C', fontWeight: 700, display: 'block', marginBottom: '3px' }}>Balance Due</span>
          <span style={{ fontSize: '1.3rem', fontWeight: 800, color: '#B91C1C' }}>₹{summaryTotals.totalBalanceDue.toFixed(2)}</span>
        </div>
      </div>

      {/* ⚡ OPTIMIZED HEADER CARD */}
      <div className="liquid-glass-panel" style={{
        position: 'relative',
        borderRadius: '16px',
        padding: '1.15rem 1.25rem',
      }}>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1rem' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontSize: '1.25rem' }}>📋</span>
              <h2 style={{ margin: 0, fontSize: '1.25rem', fontWeight: 800, color: '#1D1D1F', letterSpacing: '-0.02em' }}>
                Collection Status & Brokerage Due List
              </h2>
            </div>
            <p style={{ margin: '3px 0 0', fontSize: '0.82rem', color: '#6E6E73' }}>
              Optimized collection tracking: tick-box months, received amount tallying, GST view breakdown, and paid-till month filtering.
            </p>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            {/* Cloud Sync Status Indicator */}
            <button
              type="button"
              onClick={() => {
                if (syncStatus === 'error') {
                  showSyncErrorHelp();
                } else {
                  handleSyncAllToFirestore();
                }
              }}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                padding: '7px 13px',
                borderRadius: '8px',
                fontSize: '12px',
                fontWeight: 700,
                cursor: 'pointer',
                border: syncStatus === 'synced'
                  ? '1px solid rgba(16, 185, 129, 0.4)'
                  : syncStatus === 'syncing'
                    ? '1px solid rgba(59, 130, 246, 0.4)'
                    : syncStatus === 'error'
                      ? '1px solid rgba(239, 68, 68, 0.5)'
                      : '1px solid rgba(148, 163, 184, 0.3)',
                background: syncStatus === 'synced'
                  ? 'rgba(16, 185, 129, 0.15)'
                  : syncStatus === 'syncing'
                    ? 'rgba(59, 130, 246, 0.15)'
                    : syncStatus === 'error'
                      ? 'rgba(239, 68, 68, 0.2)'
                      : 'rgba(148, 163, 184, 0.1)',
                color: syncStatus === 'synced'
                  ? '#34d399'
                  : syncStatus === 'syncing'
                    ? '#60a5fa'
                    : syncStatus === 'error'
                      ? '#f87171'
                      : '#cbd5e1',
                transition: 'background-color 150ms ease, border-color 150ms ease, color 150ms ease',
              }}
              title={syncStatus === 'error' ? 'Click to fix Firebase setup' : 'Retry any pending field edits to Firebase'}
            >
              <span style={{
                width: '8px',
                height: '8px',
                borderRadius: '50%',
                backgroundColor: syncStatus === 'synced' ? '#10b981' : syncStatus === 'syncing' ? '#3b82f6' : syncStatus === 'error' ? '#ef4444' : '#94a3b8',
                boxShadow: syncStatus === 'synced' ? '0 0 6px #10b981' : syncStatus === 'syncing' ? '0 0 6px #3b82f6' : syncStatus === 'error' ? '0 0 6px #ef4444' : 'none'
              }} />
              {syncStatus === 'synced' && '☁️ Cloud Synced'}
              {syncStatus === 'syncing' && '⏳ Syncing...'}
              {syncStatus === 'local_only' && '💾 Local Only'}
              {syncStatus === 'error' && '⚠️ Firebase Sync Error'}
            </button>

            {!isJointView && (
              <button
                type="button"
                onClick={handleSyncAllToFirestore}
                className="liquid-btn-secondary liquid-btn-compact"
                title="Retry pending explicit field edits to Firebase Cloud (never overwrites full maps)"
              >
                <span>🔄</span> Sync to Firebase
              </button>
            )}

            <button
              type="button"
              onClick={() => setShowBuyerAuditModal(true)}
              className="liquid-btn-secondary liquid-btn-compact"
              title="Review and resolve August–November buyer names against April–July verified buyers"
            >
              <span>🧾</span> Review Buyer Names
            </button>

            <button
              onClick={() => setShowPdfModal(true)}
              className="liquid-btn-primary liquid-btn-compact"
            >
              <span>📄</span> Generate PDF Due List
            </button>
          </div>
        </div>

        {/* ⚡ OPTIMIZED COMPACT FILTERS GRID */}
        <div className="collection-filter-toolbar" style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(185px, 1fr))',
          gap: '0.75rem',
          background: '#F5F5F7',
          padding: '0.85rem',
          borderRadius: '14px',
          border: '1px solid #EAEAEF'
        }}>
          {/* Month Tick-Box Multi-Select — Full-Width Top Strip + Reset Bill Nos */}
          <div style={{ gridColumn: '1 / -1', display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.65rem' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem', flex: 1 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <label style={{ fontSize: '11.5px', fontWeight: 700, color: '#0369A1' }}>
                  📅 Months ({isAllMonths ? 'All' : `${selectedMonths.length}`}):
                </label>
                <button
                  type="button"
                  onClick={() => setSelectedMonths(['all'])}
                  style={{ background: 'transparent', border: 'none', color: '#0369A1', fontSize: '10.5px', fontWeight: 700, cursor: 'pointer' }}
                >
                  All
                </button>
                <span style={{ color: '#475569' }}>|</span>
                <button
                  type="button"
                  onClick={() => setSelectedMonths([])}
                  style={{ background: 'transparent', border: 'none', color: '#B91C1C', fontSize: '10.5px', fontWeight: 700, cursor: 'pointer' }}
                >
                  Clear
                </button>
              </div>

              <div style={{
                background: '#F5F5F7',
                borderRadius: '10px',
                padding: '5px 10px',
                border: '1px solid rgba(56, 189, 248, 0.25)',
                display: 'flex',
                flexWrap: 'wrap',
                gap: '6px 12px',
                alignItems: 'center'
              }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11.5px', cursor: 'pointer', color: '#1D1D1F', fontWeight: 700 }}>
                <input
                  type="checkbox"
                  checked={selectedMonthsSet.has('all')}
                  onChange={() => setSelectedMonths(selectedMonthsSet.has('all') ? [] : ['all'])}
                  style={{ accentColor: '#0369A1', cursor: 'pointer' }}
                />
                🌟 All Months
              </label>
              {availableMonthsList.map(m => (
                <label key={m} style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11px', cursor: 'pointer', color: '#52525B' }}>
                  <input
                    type="checkbox"
                    checked={isAllMonths || selectedMonthsSet.has(m)}
                    onChange={() => {
                      if (isAllMonths) {
                        setSelectedMonths(availableMonthsList.filter(x => x !== m));
                      } else if (selectedMonthsSet.has(m)) {
                        const next = selectedMonths.filter(x => x !== m);
                        setSelectedMonths(next.length === 0 ? ['all'] : next);
                      } else {
                        const next = [...selectedMonths, m];
                        setSelectedMonths(next.length === availableMonthsList.length ? ['all'] : next);
                      }
                    }}
                    style={{ accentColor: '#0369A1', cursor: 'pointer' }}
                  />
                  {m}
                </label>
              ))}
              </div>
            </div>

            {!isJointView && (
              <button
                type="button"
                onClick={() => {
                  setCustomBillNosMap({});
                  if (typeof window !== 'undefined') {
                    localStorage.removeItem('collection_customBillNosMap');
                  }
                }}
                className="liquid-btn-secondary liquid-btn-compact"
                title="Reset all Bill Nos back to sequential 1, 2, 3..."
              >
                🔄 Reset Bill Nos to Sl No
              </button>
            )}
          </div>

          {/* GST View Switcher */}
          <div>
            <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#6D28D9', marginBottom: '5px' }}>
              ⚖️ GST View Mode
            </label>
            <div style={{ display: 'flex', gap: '3px', background: '#F5F5F7', padding: '3px', borderRadius: '8px', border: '1px solid #D2D2D7' }}>
              {(['All', 'With GST', 'Without GST'] as const).map(mode => (
                <button
                  key={mode}
                  onClick={() => setGstViewFilter(mode)}
                  style={{
                    flex: 1,
                    padding: '6px 4px',
                    borderRadius: '6px',
                    border: 'none',
                    fontSize: '11px',
                    fontWeight: 700,
                    cursor: 'pointer',
                    background: gstViewFilter === mode
                      ? (mode === 'With GST' ? 'linear-gradient(135deg, #8b5cf6, #7c3aed)' : mode === 'Without GST' ? 'linear-gradient(135deg, #10b981, #059669)' : 'linear-gradient(135deg, #3b82f6, #2563eb)')
                      : 'transparent',
                    color: gstViewFilter === mode ? '#ffffff' : '#94a3b8',
                    transition: 'background-color 150ms ease, border-color 150ms ease, color 150ms ease'
                  }}
                >
                  {mode === 'With GST' ? 'GST' : mode === 'Without GST' ? 'NO GST' : 'All'}
                </button>
              ))}
            </div>
          </div>

          {/* Payment Tally Filter */}
          <div>
            <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#B45309', marginBottom: '5px' }}>
              📊 Payment Tally Filter
            </label>
            <div style={{ display: 'flex', gap: '3px', background: '#F5F5F7', padding: '3px', borderRadius: '8px', border: '1px solid #D2D2D7' }}>
              {(['All', 'Not Received', 'Partial', 'Received'] as const).map(st => (
                <button
                  key={st}
                  onClick={() => {
                    setFilterPaymentStatus(st);
                    if (st !== 'Not Received' && st !== 'Partial') {
                      setUnpaidPaidTillFilter('all');
                    }
                  }}
                  style={{
                    flex: 1,
                    padding: '6px 3px',
                    borderRadius: '6px',
                    border: 'none',
                    fontSize: '10.5px',
                    fontWeight: 700,
                    cursor: 'pointer',
                    background: filterPaymentStatus === st
                      ? (st === 'Received' ? 'linear-gradient(135deg, #10b981, #059669)' : st === 'Partial' ? 'linear-gradient(135deg, #f59e0b, #d97706)' : st === 'Not Received' ? 'linear-gradient(135deg, #ef4444, #dc2626)' : 'linear-gradient(135deg, #3b82f6, #2563eb)')
                      : 'transparent',
                    color: filterPaymentStatus === st ? '#ffffff' : '#94a3b8',
                    transition: 'background-color 150ms ease, border-color 150ms ease, color 150ms ease'
                  }}
                >
                  {st === 'Not Received' ? 'Unpaid' : st}
                </button>
              ))}
            </div>
          </div>

          {/* Paid-Till Month Filter for Unpaid / Partial Buyers */}
          {(filterPaymentStatus === 'Not Received' || filterPaymentStatus === 'Partial' || filterPaymentStatus === 'All') && (
            <div>
              <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#ef4444', marginBottom: '5px' }}>
                ⏳ Unpaid Paid-Till Filter
              </label>
              <AppleGlassSelect
                value={unpaidPaidTillFilter}
                onChange={(val) => setUnpaidPaidTillFilter(val)}
                searchable={false}
                triggerStyle={{ color: '#B91C1C', border: '1px solid rgba(255, 105, 97, 0.42)' }}
                options={[
                  { value: 'all', label: '🌟 All Statuses' },
                  { value: 'none', label: 'Unpaid (None)' },
                  ...availableMonthsList.map((m) => ({ value: m, label: m })),
                ]}
              />
            </div>
          )}

          {/* Place Filter Dropdown */}
          <div>
            <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#0369A1', marginBottom: '5px' }}>
              📍 Place Filter
            </label>
            <AppleGlassSelect
              value={selectedPlaces.includes('all') ? 'all' : selectedPlaces[0] || 'all'}
              onChange={(val) => setSelectedPlaces(val === 'all' ? ['all'] : [val])}
              options={[
                { value: 'all', label: `🌟 All Places (${allPlacesList.length})` },
                ...allPlacesList.map((p) => ({ value: p, label: p })),
              ]}
            />
          </div>

          {/* Search Input */}
          <div style={{ gridColumn: 'span 2', minWidth: '240px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '5px' }}>
              <label style={{ fontSize: '11.5px', fontWeight: 700, color: '#1D1D1F' }}>
                🔍 Search Buyer / Bill
              </label>
              <span style={{ fontSize: '11px', color: '#6E6E73', fontWeight: 600 }}>
                Showing {filteredBuyers.length} of {aggregatedBuyers.length}
              </span>
            </div>
            <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
              <input
                type="text"
                placeholder="Search buyer name, alias, place, or bill # (e.g. GSS, 130)..."
                value={buyerSearch}
                onChange={e => setBuyerSearch(e.target.value)}
                style={{
                  width: '100%',
                  padding: '8px 34px 8px 14px',
                  fontSize: '13px',
                  borderRadius: '8px',
                  border: '1px solid rgba(56, 189, 248, 0.35)',
                  background: '#F5F5F7',
                  color: '#1D1D1F',
                }}
              />
              {buyerSearch && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => setBuyerSearch('')}
                  style={{
                    position: 'absolute',
                    right: '8px',
                    background: 'rgba(148, 163, 184, 0.18)',
                    border: 'none',
                    borderRadius: '999px',
                    width: '20px',
                    height: '20px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: '#1D1D1F',
                    fontSize: '11px',
                    cursor: 'pointer',
                  }}
                >
                  ✕
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* ⚡ OPTIMIZED TABLE CONTAINER WITH DENSE ROW PADDING */}
      <div style={{
        background: 'linear-gradient(145deg, #FFFFFF, #F5F5F7)',
        backdropFilter: 'blur(16px)',
        border: '1px solid #D2D2D7',
        borderRadius: '14px',
        overflow: 'hidden',
        boxShadow: '0 8px 30px rgba(0, 0, 0, 0.3)'
      }}>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12.5px' }}>
            <thead style={{ position: 'sticky', top: 0, zIndex: 10, backdropFilter: 'blur(10px)' }}>
              <tr style={{
                background: 'linear-gradient(180deg, #1e293b 0%, #0f172a 100%)',
                color: '#1D1D1F',
                borderBottom: '2px solid rgba(59, 130, 246, 0.4)',
                textAlign: 'left',
                textTransform: 'uppercase',
                fontSize: '11.5px',
                fontWeight: 700,
                letterSpacing: '0.05em',
                fontFamily: "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
              }}>
                <th style={{ padding: '11px 6px', width: '32px', textAlign: 'center', color: '#6E6E73' }}>#</th>
                <th style={{ padding: '11px 10px', minWidth: '125px', color: '#1D1D1F' }}>Buyer Name</th>
                <th style={{ padding: '11px 8px', width: '70px', maxWidth: '75px', color: '#0369A1' }}>Place</th>
                <th style={{ padding: '11px 8px', textAlign: 'center', minWidth: '85px', color: '#1D1D1F' }}>Qty (qtl)</th>
                <th style={{ padding: '11px 8px', width: '110px', textAlign: 'center', color: '#6D28D9' }}>Mode</th>
                <th style={{ padding: '11px 10px', textAlign: 'right', minWidth: '85px', color: '#52525B' }}>Base Comm</th>
                <th style={{ padding: '11px 10px', textAlign: 'right', minWidth: '85px', color: '#6D28D9' }}>18% GST</th>
                <th style={{ padding: '11px 10px', textAlign: 'right', minWidth: '95px', color: '#B45309', fontWeight: 800 }}>Total Payable</th>
                <th style={{
                  padding: '11px 10px',
                  minWidth: '125px',
                  textAlign: 'right',
                  background: 'rgba(59, 130, 246, 0.25)',
                  color: '#1D4ED8',
                  fontWeight: 800,
                  borderLeft: '1px solid rgba(59, 130, 246, 0.3)',
                  borderRight: '1px solid rgba(59, 130, 246, 0.3)'
                }}>
                  💵 Received Amt
                </th>
                <th style={{ padding: '11px 10px', textAlign: 'right', color: '#B91C1C', fontWeight: 800, minWidth: '95px' }}>Balance Due</th>
                <th style={{ padding: '11px 8px', minWidth: '115px', color: '#B45309', textAlign: 'center' }}>📅 Paid Till</th>
                <th style={{ padding: '11px 6px', width: '55px', maxWidth: '60px', textAlign: 'center', color: '#52525B' }}>Bill No</th>
                <th style={{ padding: '11px 8px', width: '100px', textAlign: 'center', color: '#15803D' }}>Status</th>
                <th style={{ padding: '11px 10px', minWidth: '130px', color: '#0369A1' }}>📝 Remarks</th>
              </tr>
            </thead>
            <tbody>
              {filteredBuyers.length === 0 ? (
                <tr>
                  <td colSpan={14} style={{ padding: '2.5rem', textAlign: 'center', color: '#6E6E73' }}>
                    <div style={{ fontSize: '1.6rem', marginBottom: '6px' }}>🔍</div>
                    <div style={{ fontWeight: 600, fontSize: '13.5px', color: '#6E6E73' }}>
                      {buyerSearch.trim()
                        ? `No buyer records matched "${buyerSearch.trim()}" under current filters.`
                        : 'No buyer collection records match current filters.'}
                    </div>
                    {(buyerSearch.trim() || filterPaymentStatus !== 'All' || unpaidPaidTillFilter !== 'all' || gstViewFilter !== 'All' || !isAllPlaces || !isAllMonths) && (
                      <button
                        type="button"
                        onClick={() => {
                          setBuyerSearch('');
                          setFilterPaymentStatus('All');
                          setUnpaidPaidTillFilter('all');
                          setGstViewFilter('All');
                          setSelectedPlaces(['all']);
                          setSelectedMonths(['all']);
                        }}
                        className="liquid-btn-secondary liquid-btn-compact"
                        style={{ marginTop: '0.75rem' }}
                      >
                        Reset Filters
                      </button>
                    )}
                  </td>
                </tr>
              ) : (
                filteredBuyers.map((b, idx) => {
                  const isTallied = b.tallyStatus === 'Tallied';
                  const isPartial = b.tallyStatus === 'Partial';
                  const isExpanded = expandedBuyer === b.buyer;
                  return (
                    <React.Fragment key={b.buyer}>
                      <tr
                        style={{
                          borderBottom: '1px solid #EAEAEF',
                          background: isTallied
                            ? 'rgba(16, 185, 129, 0.04)'
                            : isPartial
                              ? 'rgba(245, 158, 11, 0.04)'
                              : 'transparent',
                          transition: 'background 0.15s',
                        }}
                      >
                        <td style={{ padding: '8px', textAlign: 'center', color: '#6E6E73', fontWeight: 600 }}>
                          {idx + 1}
                        </td>
                        <td
                          onClick={() => setExpandedBuyer(prev => (prev === b.buyer ? null : b.buyer))}
                          style={{ padding: '8px', fontWeight: 700, color: '#1D1D1F', cursor: 'pointer' }}
                          title="Click to expand buyer ledger & billing cycles"
                        >
                          {b.buyer}
                        </td>
                        <td style={{ padding: '8px 4px', color: '#52525B', maxWidth: '65px' }}>
                          <span
                            style={{
                              background: 'rgba(255,255,255,0.07)',
                              border: '1px solid #EAEAEF',
                              padding: '2px 5px',
                              borderRadius: '4px',
                              fontSize: '10.5px',
                              fontWeight: 600,
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              display: 'inline-block',
                              maxWidth: '60px'
                            }}
                            title={b.place}
                          >
                            {b.place}
                          </span>
                        </td>
                        <td style={{ padding: '8px', textAlign: 'center', fontWeight: 700, color: '#1D1D1F' }}>
                          {b.totalQty.toFixed(2)}
                        </td>

                        {/* Payment Mode Selector Pill */}
                        <td style={{ padding: '8px', textAlign: 'center' }}>
                          <button
                            type="button"
                            disabled={isJointView}
                            onClick={() => !isJointView && togglePaymentMode(b.buyer, b.paymentMode)}
                            style={{
                              padding: '4px 10px',
                              borderRadius: '16px',
                              border: b.paymentMode === 'CHQEE' ? '1px solid rgba(139, 92, 246, 0.4)' : '1px solid rgba(16, 185, 129, 0.4)',
                              fontSize: '11px',
                              fontWeight: 800,
                              cursor: isJointView ? 'default' : 'pointer',
                              opacity: isJointView ? 0.8 : 1,
                              background: b.paymentMode === 'CHQEE' ? 'rgba(139, 92, 246, 0.18)' : 'rgba(16, 185, 129, 0.18)',
                              color: b.paymentMode === 'CHQEE' ? '#c084fc' : '#34d399',
                              transition: 'background-color 120ms ease, border-color 120ms ease, color 120ms ease',
                            }}
                          >
                            {b.paymentMode === 'CHQEE' ? 'GST' : 'NO GST'}
                          </button>
                        </td>

                        <td style={{ padding: '8px', textAlign: 'right', color: '#52525B', fontWeight: 600 }}>
                          ₹{b.baseComm.toFixed(2)}
                        </td>
                        <td style={{ padding: '8px', textAlign: 'right', color: b.isGst ? '#c084fc' : '#64748b', fontWeight: b.isGst ? 700 : 400 }}>
                          ₹{b.gstAmt.toFixed(2)}
                        </td>
                        <td style={{ padding: '8px', textAlign: 'right', fontWeight: 800, color: '#B45309' }}>
                          ₹{b.totalPayable.toFixed(2)}
                        </td>

                        {/* Received Amount Input */}
                        <td style={{ padding: '8px', background: 'rgba(59, 130, 246, 0.08)' }}>
                          <input
                            type="number"
                            step="any"
                            inputMode="decimal"
                            disabled={isJointView}
                            value={b.receivedAmtStr}
                            placeholder="0.00"
                            onChange={e => !isJointView && handleReceivedAmtChange(b.buyer, e.target.value)}
                            style={{
                              width: '100%',
                              padding: '5px 8px',
                              borderRadius: '7px',
                              border: '1.5px solid rgba(59, 130, 246, 0.45)',
                              background: '#F5F5F7',
                              color: '#1D4ED8',
                              fontSize: '13px',
                              fontWeight: 800,
                              textAlign: 'right',
                              outline: 'none',
                              appearance: 'none',
                              MozAppearance: 'textfield',
                              WebkitAppearance: 'none'
                            }}
                          />
                        </td>

                        {/* Balance Due */}
                        <td style={{ padding: '8px', textAlign: 'right', fontWeight: 800, color: b.balanceDue > 0 ? '#f87171' : '#34d399' }}>
                          ₹{b.balanceDue.toFixed(2)}
                        </td>

                        {/* Paid Till Month Dropdown */}
                        <td style={{ padding: '8px', textAlign: 'center' }}>
                          <select
                            disabled={isJointView}
                            value={b.paidTillMonth}
                            onChange={e => !isJointView && handlePaidTillMonthChange(b.buyer, e.target.value)}
                            style={{
                              width: '100%',
                              padding: '5px 6px',
                              borderRadius: '6px',
                              border: '1px solid #FDE68A',
                              background: '#F5F5F7',
                              color: b.paidTillMonth === 'Fully Paid' ? '#34d399' : b.paidTillMonth === 'None' ? '#f87171' : '#fbbf24',
                              fontSize: '11.5px',
                              fontWeight: 700,
                              outline: 'none',
                              cursor: 'pointer'
                            }}
                          >
                            <option value="None">None</option>
                            <option value="Fully Paid">Fully Paid</option>
                            {availableMonthsList.map(m => (
                              <option key={m} value={m}>{m}</option>
                            ))}
                          </select>
                        </td>

                        {/* Bill Nos */}
                        <td style={{ padding: '8px 4px', width: '48px', maxWidth: '55px', textAlign: 'center' }}>
                          <input
                            type="text"
                            maxLength={6}
                            disabled={isJointView}
                            value={b.billNos}
                            placeholder="#"
                            onChange={e => !isJointView && handleBillNosChange(b.buyer, e.target.value)}
                            style={{
                              width: '100%',
                              maxWidth: '48px',
                              padding: '5px 4px',
                              borderRadius: '6px',
                              border: '1px solid #D2D2D7',
                              background: '#F5F5F7',
                              color: '#1D1D1F',
                              fontSize: '11.5px',
                              fontWeight: 700,
                              textAlign: 'center',
                              outline: 'none',
                            }}
                          />
                        </td>

                        {/* Status Button */}
                        <td style={{ padding: '8px', textAlign: 'center' }}>
                          <button
                            disabled={isJointView}
                            onClick={() => !isJointView && togglePaymentStatus(b.buyer, b.paymentStatus)}
                            style={{
                              width: '100%',
                              padding: '5px 8px',
                              borderRadius: '16px',
                              border: 'none',
                              fontWeight: 800,
                              fontSize: '11px',
                              cursor: 'pointer',
                              background: isTallied || b.paymentStatus === 'Received'
                                ? 'linear-gradient(135deg, #10b981, #059669)'
                                : isPartial
                                  ? 'linear-gradient(135deg, #f59e0b, #d97706)'
                                  : 'linear-gradient(135deg, #ef4444, #dc2626)',
                              color: '#ffffff',
                              boxShadow: isTallied ? '0 2px 8px rgba(16,185,129,0.3)' : '0 2px 8px rgba(239,68,68,0.3)',
                              transition: 'background-color 120ms ease, border-color 120ms ease, color 120ms ease',
                            }}
                          >
                            {isTallied || b.paymentStatus === 'Received' ? '✓ Tallied' : isPartial ? '⏳ Partial' : '✕ Unpaid'}
                          </button>
                        </td>

                        {/* Remarks */}
                        <td style={{ padding: '6px' }}>
                          <input
                            type="text"
                            disabled={isJointView}
                            value={b.remarks}
                            placeholder="Add note..."
                            onChange={e => !isJointView && handleRemarksChange(b.buyer, e.target.value)}
                            style={{
                              width: '100%',
                              padding: '5px 7px',
                              borderRadius: '6px',
                              border: '1px solid rgba(56, 189, 248, 0.35)',
                              background: '#F5F5F7',
                              color: '#0369A1',
                              fontSize: '11.5px',
                              fontWeight: 600,
                              outline: 'none',
                            }}
                          />
                        </td>
                      </tr>
                      {isExpanded && (
                        <tr>
                          <td colSpan={14} style={{ padding: 0, borderBottom: '1px solid rgba(59, 130, 246, 0.3)' }}>
                            <BuyerDetailPanel
                              buyerName={b.buyer}
                              buyerPlace={b.place}
                              activeCycle={activeCycle}
                              allTransactions={allTransactions && allTransactions.length > 0 ? allTransactions : data}
                              commissionType={commissionType}
                              commissionRate={commissionRate}
                              fixedRate={fixedRate}
                              companyName={companyName}
                              bankDetails={bankDetails}
                              companyPhone={companyPhone}
                              companyPAN={companyPAN}
                              companyGST={companyGST}
                              showGstInPdf={showGstInPdf}
                              initialTimestamps={timestampsMap[b.buyer]}
                              externalLedgerTick={externalLedgerTick}
                              currentCyclePayable={b.totalPayable}
                              currentCycleReceived={b.receivedAmt}
                              periodBreakdown={b.periodBreakdown}
                            />
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      <BuyerNameAuditModal
        isOpen={showBuyerAuditModal}
        onClose={() => setShowBuyerAuditModal(false)}
        activeCycle={activeCycle}
        aprJulTransactions={(allTransactions && allTransactions.length > 0 ? allTransactions : data).filter((r) => {
          const tag = r.__sourceCycleId || r.cycleId;
          if (tag) return tag === HISTORICAL_CYCLE_ID;
          const d = parseTransactionDate(r['DATE'] || r['Date'] || r.date);
          return d ? d.getFullYear() === 2026 && d.getMonth() + 1 >= 4 && d.getMonth() + 1 <= 7 : false;
        })}
        augNovTransactions={(allTransactions && allTransactions.length > 0 ? allTransactions : data).filter((r) => {
          const tag = r.__sourceCycleId || r.cycleId;
          if (tag) return tag === NEW_CYCLE_ID;
          const d = parseTransactionDate(r['DATE'] || r['Date'] || r.date);
          return d ? d.getFullYear() === 2026 && d.getMonth() + 1 >= 8 && d.getMonth() + 1 <= 11 : false;
        })}
        aprJulCollectionEntries={sourceEntriesByCycle[HISTORICAL_CYCLE_ID]}
        augNovCollectionEntries={
          sourceEntriesByCycle[NEW_CYCLE_ID] || {
            paymentStatusMap: activeCycle.id === NEW_CYCLE_ID ? paymentStatusMap : {},
            customBillNosMap: activeCycle.id === NEW_CYCLE_ID ? customBillNosMap : {},
            remarksMap: activeCycle.id === NEW_CYCLE_ID ? remarksMap : {},
            receivedAmountMap: activeCycle.id === NEW_CYCLE_ID ? receivedAmountMap : {},
            paymentModeMap: activeCycle.id === NEW_CYCLE_ID ? paymentModeMap : {},
            paidTillMonthMap: activeCycle.id === NEW_CYCLE_ID ? paidTillMonthMap : {},
          }
        }
        aprJulSettings={(() => {
          const c = cycles.find((cy) => cy.id === HISTORICAL_CYCLE_ID);
          const base = {
            commissionType: c?.settings?.commissionType || commissionType,
            commissionRate: c?.settings?.commissionRate ?? commissionRate,
            fixedRate: c?.settings?.fixedRate ?? fixedRate,
          };
          if (typeof window !== 'undefined') {
            try {
              const raw = localStorage.getItem(getCycleStorageKey(HISTORICAL_CYCLE_ID, 'settings'));
              if (raw) {
                const p = JSON.parse(raw);
                return {
                  commissionType: p.commissionType || base.commissionType,
                  commissionRate: typeof p.commissionRate === 'number' ? p.commissionRate : base.commissionRate,
                  fixedRate: typeof p.fixedRate === 'number' ? p.fixedRate : base.fixedRate,
                };
              }
            } catch { }
          }
          return base;
        })()}
        augNovSettings={(() => {
          const c = cycles.find((cy) => cy.id === NEW_CYCLE_ID);
          const base = {
            commissionType: c?.settings?.commissionType || commissionType,
            commissionRate: c?.settings?.commissionRate ?? commissionRate,
            fixedRate: c?.settings?.fixedRate ?? fixedRate,
          };
          if (typeof window !== 'undefined') {
            try {
              const raw = localStorage.getItem(getCycleStorageKey(NEW_CYCLE_ID, 'settings'));
              if (raw) {
                const p = JSON.parse(raw);
                return {
                  commissionType: p.commissionType || base.commissionType,
                  commissionRate: typeof p.commissionRate === 'number' ? p.commissionRate : base.commissionRate,
                  fixedRate: typeof p.fixedRate === 'number' ? p.fixedRate : base.fixedRate,
                };
              }
            } catch { }
          }
          return base;
        })()}
        generatedBills={generatedBills}
        registry={buyerAliasRegistry}
        onRegistryUpdated={(next) => onBuyerAliasRegistryUpdated?.(next)}
        onTransactionsUpdated={onCycleTransactionsUpdated}
      />

      {/* PDF Modal (portaled to document.body to avoid stacking-context traps) */}
      {showPdfModal && typeof document !== 'undefined' && createPortal(
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Collection Due List PDF Options"
          style={{
            position: 'fixed', inset: 0, zIndex: 1000,
            background: '#F5F5F7', backdropFilter: 'blur(8px)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: '1rem', fontFamily: "'Inter','Segoe UI',sans-serif"
          }}
        >
          <div style={{
            background: '#ffffff', borderRadius: '16px', width: '100%', maxWidth: '490px',
            padding: '1.5rem', boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.4)',
            color: '#1e293b'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '0.4rem' }}>
              <span style={{ fontSize: '1.3rem' }}>📄</span>
              <h3 style={{ margin: 0, fontSize: '1.2rem', fontWeight: 800, color: '#0f172a' }}>
                Collection Due List PDF Options
              </h3>
            </div>
            <p style={{ margin: '0 0 1.25rem', fontSize: '12.5px', color: '#6E6E73' }}>
              Customize month filter, GST modes, and columns for your PDF export.
            </p>

            <div style={{ marginBottom: '0.85rem' }}>
              <label style={{ display: 'block', fontWeight: 700, fontSize: '12px', marginBottom: '5px', color: '#334155' }}>
                Month Filter for PDF:
              </label>
              <select
                value={pdfMonthFilter}
                onChange={e => setPdfMonthFilter(e.target.value)}
                style={{
                  width: '100%', padding: '7px 10px', borderRadius: '7px',
                  border: '1px solid #cbd5e1', fontSize: '12.5px', background: '#f8fafc',
                  color: '#0f172a', fontWeight: 600, outline: 'none'
                }}
              >
                <option value="all">All Months</option>
                {availableMonthsList.map(m => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
            </div>

            {/* Place Filter for PDF */}
            {/* 📍 Multi-select Place Filter for PDF */}
            <div style={{ marginBottom: '0.85rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '5px' }}>
                <label style={{ fontWeight: 700, fontSize: '12px', color: '#334155' }}>
                  📍 Place Filter for PDF ({allPlacesList.length} Places):
                </label>
                <div style={{ display: 'flex', gap: '6px', fontSize: '11px' }}>
                  <button
                    type="button"
                    onClick={() => setPdfSelectedPlaces(['all'])}
                    style={{ background: 'none', border: 'none', color: '#2563eb', fontWeight: 700, cursor: 'pointer' }}
                  >
                    Select All
                  </button>
                  <span style={{ color: '#6E6E73' }}>|</span>
                  <button
                    type="button"
                    onClick={() => setPdfSelectedPlaces([])}
                    style={{ background: 'none', border: 'none', color: '#ef4444', fontWeight: 700, cursor: 'pointer' }}
                  >
                    Uncheck All
                  </button>
                </div>
              </div>

              <div style={{
                background: '#f8fafc',
                borderRadius: '7px',
                padding: '7px 10px',
                border: '1px solid #cbd5e1',
                display: 'flex',
                flexWrap: 'wrap',
                gap: '6px 12px',
                maxHeight: '110px',
                overflowY: 'auto'
              }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: '5px', fontSize: '11.5px', cursor: 'pointer', color: '#0f172a', fontWeight: 700 }}>
                  <input
                    type="checkbox"
                    checked={pdfSelectedPlaces.includes('all')}
                    onChange={() => setPdfSelectedPlaces(pdfSelectedPlaces.includes('all') ? [] : ['all'])}
                    style={{ accentColor: '#2563eb', cursor: 'pointer' }}
                  />
                  🌟 All Places
                </label>
                {allPlacesList.map(p => {
                  const pLower = p.toLowerCase();
                  const isChecked = !pdfSelectedPlaces.includes('all') && pdfSelectedPlacesSet.has(pLower);
                  return (
                    <label key={p} style={{ display: 'flex', alignItems: 'center', gap: '5px', fontSize: '11px', cursor: 'pointer', color: isChecked ? '#1e40af' : '#475569', fontWeight: isChecked ? 700 : 400 }}>
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => {
                          if (pdfSelectedPlaces.includes('all')) {
                            setPdfSelectedPlaces([pLower]);
                          } else if (pdfSelectedPlacesSet.has(pLower)) {
                            const next = pdfSelectedPlaces.filter(x => x.toLowerCase() !== pLower);
                            setPdfSelectedPlaces(next);
                          } else {
                            const next = [...pdfSelectedPlaces, pLower];
                            setPdfSelectedPlaces(next.length === allPlacesList.length ? ['all'] : next);
                          }
                        }}
                        style={{ accentColor: '#2563eb', cursor: 'pointer' }}
                      />
                      {p}
                    </label>
                  );
                })}
              </div>
            </div>

            <div style={{ marginBottom: '0.85rem' }}>
              <label style={{ display: 'block', fontWeight: 700, fontSize: '12px', marginBottom: '5px', color: '#334155' }}>
                GST Mode Filter for PDF:
              </label>
              <div style={{ display: 'flex', gap: '5px', background: '#f1f5f9', padding: '3px', borderRadius: '7px' }}>
                {(['All', 'With GST', 'Without GST'] as const).map(st => (
                  <button
                    type="button"
                    key={st}
                    onClick={() => setPdfGstFilter(st)}
                    style={{
                      flex: 1, padding: '6px 8px', borderRadius: '5px', border: 'none',
                      fontSize: '11.5px', fontWeight: 700, cursor: 'pointer',
                      background: pdfGstFilter === st ? '#2563eb' : 'transparent',
                      color: pdfGstFilter === st ? '#ffffff' : '#64748b',
                    }}
                  >
                    {st === 'With GST' ? 'GST Only' : st === 'Without GST' ? 'NO GST Only' : 'All'}
                  </button>
                ))}
              </div>
            </div>

            <div style={{ marginBottom: '0.85rem' }}>
              <label style={{ display: 'block', fontWeight: 700, fontSize: '12px', marginBottom: '5px', color: '#334155' }}>
                Payment Status Filter for PDF:
              </label>
              <div style={{ display: 'flex', gap: '5px', background: '#f1f5f9', padding: '3px', borderRadius: '7px' }}>
                {(['All', 'Not Received', 'Partial', 'Received'] as const).map(st => (
                  <button
                    type="button"
                    key={st}
                    onClick={() => setPdfPaymentFilter(st)}
                    style={{
                      flex: 1, padding: '6px 8px', borderRadius: '5px', border: 'none',
                      fontSize: '11px', fontWeight: 700, cursor: 'pointer',
                      background: pdfPaymentFilter === st ? '#2563eb' : 'transparent',
                      color: pdfPaymentFilter === st ? '#ffffff' : '#64748b',
                    }}
                  >
                    {st === 'Not Received' ? 'Unpaid' : st}
                  </button>
                ))}
              </div>
            </div>

            {/* Page Orientation Selector */}
            <div style={{ marginBottom: '0.85rem' }}>
              <label style={{ display: 'block', fontWeight: 700, fontSize: '12px', marginBottom: '5px', color: '#334155' }}>
                PDF Page Orientation:
              </label>
              <div style={{ display: 'flex', gap: '5px', background: '#f1f5f9', padding: '3px', borderRadius: '7px' }}>
                {(['portrait', 'landscape'] as const).map(orient => (
                  <button
                    type="button"
                    key={orient}
                    onClick={() => setPdfOrientation(orient)}
                    style={{
                      flex: 1, padding: '6px 8px', borderRadius: '5px', border: 'none',
                      fontSize: '11.5px', fontWeight: 700, cursor: 'pointer',
                      background: pdfOrientation === orient ? '#2563eb' : 'transparent',
                      color: pdfOrientation === orient ? '#ffffff' : '#64748b',
                      textTransform: 'capitalize'
                    }}
                  >
                    📄 {orient} {orient === 'portrait' ? '(Default)' : ''}
                  </button>
                ))}
              </div>
            </div>

            {/* Column Toggles Grid */}
            <div style={{ marginBottom: '1.15rem' }}>
              <label style={{ display: 'block', fontWeight: 700, fontSize: '12px', marginBottom: '6px', color: '#334155' }}>
                Include PDF Columns (ON / OFF):
              </label>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px', background: '#f8fafc', padding: '10px 12px', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12px', cursor: 'pointer', fontWeight: 600, color: '#1e293b' }}>
                  <input
                    type="checkbox"
                    checked={pdfIncludeBalanceCol}
                    onChange={e => setPdfIncludeBalanceCol(e.target.checked)}
                    style={{ accentColor: '#d97706', cursor: 'pointer' }}
                  />
                  Balance Due Column
                </label>

                <label style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12px', cursor: 'pointer', fontWeight: 600, color: '#1e293b' }}>
                  <input
                    type="checkbox"
                    checked={pdfIncludePaidTillCol}
                    onChange={e => setPdfIncludePaidTillCol(e.target.checked)}
                    style={{ accentColor: '#d97706', cursor: 'pointer' }}
                  />
                  Paid Till Month Column
                </label>

                <label style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12px', cursor: 'pointer', fontWeight: 600, color: '#1e293b' }}>
                  <input
                    type="checkbox"
                    checked={pdfIncludeBillNosCol}
                    onChange={e => setPdfIncludeBillNosCol(e.target.checked)}
                    style={{ accentColor: '#d97706', cursor: 'pointer' }}
                  />
                  Bill Nos Column
                </label>

                <label style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12px', cursor: 'pointer', fontWeight: 600, color: '#1e293b' }}>
                  <input
                    type="checkbox"
                    checked={pdfIncludeStatusCol}
                    onChange={e => setPdfIncludeStatusCol(e.target.checked)}
                    style={{ accentColor: '#d97706', cursor: 'pointer' }}
                  />
                  Tally Status Column
                </label>

                <label style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12px', cursor: 'pointer', fontWeight: 600, color: '#1e293b' }}>
                  <input
                    type="checkbox"
                    checked={pdfIncludeRemarksCol}
                    onChange={e => setPdfIncludeRemarksCol(e.target.checked)}
                    style={{ accentColor: '#d97706', cursor: 'pointer' }}
                  />
                  Remarks Column
                </label>

                <label style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12px', cursor: 'pointer', fontWeight: 600, color: '#1e293b' }}>
                  <input
                    type="checkbox"
                    checked={pdfIncludeReceivedCol}
                    onChange={e => setPdfIncludeReceivedCol(e.target.checked)}
                    style={{ accentColor: '#d97706', cursor: 'pointer' }}
                  />
                  Received Amt Column
                </label>

                <label style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12px', cursor: 'pointer', fontWeight: 600, color: '#1e293b' }}>
                  <input
                    type="checkbox"
                    checked={pdfIncludeGstCol}
                    onChange={e => setPdfIncludeGstCol(e.target.checked)}
                    style={{ accentColor: '#d97706', cursor: 'pointer' }}
                  />
                  18% GST Column
                </label>

                <label style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12px', cursor: 'pointer', fontWeight: 600, color: '#1e293b' }}>
                  <input
                    type="checkbox"
                    checked={pdfIncludeCommCol}
                    onChange={e => setPdfIncludeCommCol(e.target.checked)}
                    style={{ accentColor: '#d97706', cursor: 'pointer' }}
                  />
                  Base Comm Column
                </label>
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <button
                type="button"
                onClick={() => setShowPdfModal(false)}
                style={{
                  padding: '8px 16px', borderRadius: '7px', border: '1px solid #cbd5e1',
                  background: '#f1f5f9', color: '#475569', fontWeight: 700, fontSize: '12.5px',
                  cursor: 'pointer'
                }}
              >
                Cancel
              </button>

              <button
                type="button"
                onClick={generateCollectionDueListPDF}
                style={{
                  padding: '8px 20px', borderRadius: '7px', border: 'none',
                  background: 'linear-gradient(135deg, #d97706, #b45309)', color: '#ffffff',
                  fontWeight: 800, fontSize: '12.5px', cursor: 'pointer',
                  boxShadow: '0 4px 12px rgba(217,119,6,0.35)'
                }}
              >
                ⬇ Download Due List PDF
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
};
