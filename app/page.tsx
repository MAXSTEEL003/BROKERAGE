'use client';

import { useState, useEffect, useMemo, useRef, startTransition } from 'react';
import dynamic from 'next/dynamic';
import type { ExcelImportResult } from './components/ExcelImport';
import LoginScreen from './components/LoginScreen';
import TejasLogo from './components/TejasLogo';

const PanelSkeleton = ({ label }: { label: string }) => (
  <div className="glass-section-card" style={{ padding: '1.25rem', color: '#6E6E73', fontSize: '12.5px' }}>
    {label}
  </div>
);

const ExcelImport = dynamic(() => import('./components/ExcelImport'), {
  ssr: false,
  loading: () => <div style={{ fontSize: '12px', color: '#6E6E73', padding: '0.5rem 0' }}>Loading importer...</div>,
});
const FilterControls = dynamic(() => import('./components/FilterControls'), {
  ssr: false,
  loading: () => <PanelSkeleton label="Loading filters..." />,
});
const DataPreview = dynamic(() => import('./components/DataPreview'), {
  ssr: false,
  loading: () => <PanelSkeleton label="Loading preview..." />,
});
const DataPreviewBuyerSide = dynamic(() => import('./components/DataPreviewB'), {
  ssr: false,
  loading: () => <PanelSkeleton label="Loading buyer preview..." />,
});
const CollectionStatus = dynamic(
  () => import('./components/CollectionStatus').then((m) => m.CollectionStatus),
  {
    ssr: false,
    loading: () => <PanelSkeleton label="Loading collection status..." />,
  }
);
const BillingCycleBar = dynamic(() => import('./components/BillingCycleBar'), {
  ssr: false,
  loading: () => <PanelSkeleton label="Loading billing cycles..." />,
});
const ReuploadModal = dynamic(() => import('./components/ReuploadModal'), {
  ssr: false,
});
import {
  BillingCycle,
  DEFAULT_BILLING_CYCLES,
  GeneratedBillRecord,
  HISTORICAL_CYCLE_ID,
  NEW_CYCLE_ID,
  JOINT_CYCLE_ID,
  ImportBatchMeta,
  ImportDateFilter,
  ImportVersionRecord,
  assignStableBillNumbers,
  getCycleDateBounds,
  getCycleStorageKey,
  cleanDisplayName,
} from './lib/billingCycles';
import {
  BilledTransactionRef,
  ReconciliationResult,
  RoadPlaceRepairPreview,
  applyReconciliationToCycleRows,
  applyRoadPlaceUpdatesToRows,
} from './lib/excelReupload';
import {
  BuyerDetailState,
  getCanonicalTransactionId,
} from './lib/buyerLedger';
import { parseTransactionDate, isDateInRange } from './lib/dateUtils';
import {
  getCycleTransactionsFromIdb,
  saveCycleTransactionsToIdb,
  getAllCachedTransactionsFromIdb,
  saveSnapshotToIdb,
  getSnapshotFromIdb,
} from './lib/indexedDbCache';
import {
  isFirebaseConfigured,
  isAuthorizedAdminUid,
  subscribeToAuthState,
  signOutAdmin,
  subscribeToBillingCycles,
  saveBillingCycleToFirestore,
  subscribeToCycleTransactions,
  saveCycleTransactionsToFirestore,
  subscribeToCycleGeneratedBills,
  saveCycleGeneratedBillToFirestore,
  applyDatasetReuploadToFirestore,
  loadBuyerAliasRegistryFromFirestore,
  updateCycleTransactionLocationsInFirestore,
} from './lib/firebase';
import {
  BuyerAliasRegistry,
  applyBuyerAliasesToRows,
  createEmptyBuyerAliasRegistry,
  loadBuyerAliasRegistryFromLocalStorage,
  saveBuyerAliasRegistryToLocalStorage,
} from './lib/buyerAliases';
import './styles/calculator.css';
import './styles/DataPreview.css';
import './styles/excel-import.css';
import './styles/DataPreviewB.css';

export default function Home() {
  // Billing Cycle state
  const [cycles, setCycles] = useState<BillingCycle[]>(DEFAULT_BILLING_CYCLES);
  const [buyerAliasRegistry, setBuyerAliasRegistry] = useState<BuyerAliasRegistry>(() =>
    createEmptyBuyerAliasRegistry()
  );
  const buyerAliasRegistryRef = useRef(buyerAliasRegistry);
  buyerAliasRegistryRef.current = buyerAliasRegistry;
  const [activeCycleId, setActiveCycleId] = useState<string>(HISTORICAL_CYCLE_ID);
  const activeCycleIdRef = useRef<string>(activeCycleId);
  activeCycleIdRef.current = activeCycleId;

  const activeCycle = useMemo(
    () => cycles.find((c) => c.id === activeCycleId) || cycles[0] || DEFAULT_BILLING_CYCLES[0],
    [cycles, activeCycleId]
  );

  const [excelData, setExcelData] = useState<any[]>([]);
  const [generatedBills, setGeneratedBills] = useState<Record<string, GeneratedBillRecord>>({});
  const [reuploadTargetBatch, setReuploadTargetBatch] = useState<ImportBatchMeta | null>(null);
  const [millers, setMillers] = useState<string[]>([]);
  const [buyers, setBuyers] = useState<string[]>([]);
  const [places, setPlaces] = useState<string[]>([]);
  const [filteredBuyers, setFilteredBuyers] = useState<string[]>([]);
  const [selectedMiller, setSelectedMiller] = useState('all');
  const [selectedBuyer, setSelectedBuyer] = useState('all');
  const [commissionRate, setCommissionRate] = useState(0.02);
  const [commissionType, setCommissionType] = useState<'percentage' | 'fixed'>('fixed');
  const [fixedRate, setFixedRate] = useState(11);
  const [calculationSide, setCalculationSide] = useState<'miller' | 'buyer'>('buyer');
  const [userBillNo, setUserBillNo] = useState('');
  const [userBillDate, setUserBillDate] = useState(() => {
    const today = new Date();
    const yyyy = today.getFullYear();
    const mm = String(today.getMonth() + 1).padStart(2, '0');
    const dd = String(today.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  });
  const [isClient, setIsClient] = useState(false);
  const [authReady, setAuthReady] = useState(false);
  const [authUser, setAuthUser] = useState<{ uid: string; email: string | null } | null>(null);
  const [authError, setAuthError] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [periodOfBilling, setPeriodOfBilling] = useState(DEFAULT_BILLING_CYCLES[0].periodLabel);
  const [buyerShopLocMap, setBuyerShopLocMap] = useState<{ [key: string]: string }>({});
  const [selectedShopLocation, setSelectedShopLocation] = useState('');
  // Track if user explicitly chose a buyer to suppress auto-selection overrides
  const [buyerManuallyChosen, setBuyerManuallyChosen] = useState(false);
  // Company name — editable, persisted to localStorage
  const [companyName, setCompanyName] = useState('Thejas Canvasing');
  const [activeViewTab, setActiveViewTab] = useState<'calculator' | 'collection'>('calculator');
  const [showCompanySettings, setShowCompanySettings] = useState(false);

  // Bank details — editable, persisted to localStorage
  const [bankDetails, setBankDetails] = useState({
    accName: 'THEJAS CANVASING',
    accNo: '50200113540016',
    bankName: 'HDFC Bank',
    ifsc: 'HDFC0001047',
    upi: '9916416995',
  });

  // Additional company details for PDF header: phone, PAN, GST
  const [companyPhone, setCompanyPhone] = useState('9916416995');
  const [companyPAN, setCompanyPAN] = useState('AEBPA6445G');
  const [companyGST, setCompanyGST] = useState('29AEBPA6445G2Z0');
  const [showQRCode, setShowQRCode] = useState(false);
  const [customQRImage, setCustomQRImage] = useState<string | null>(null);
  const [showGstInPdf, setShowGstInPdf] = useState(true);

  // Date range filter — driven by FilterControls month/year selects and active cycle bounds
  const [fromDate, setFromDate] = useState<Date | null>(() => getCycleDateBounds(DEFAULT_BILLING_CYCLES[0]).from);
  const [toDate, setToDate] = useState<Date | null>(() => getCycleDateBounds(DEFAULT_BILLING_CYCLES[0]).to);

  const hasHydratedRef = useRef(false);
  const hydratedSettingsCycleRef = useRef<string | null>(null);

  const safeLocalStorageSet = (key: string, value: string) => {
    try {
      localStorage.setItem(key, value);
    } catch (err) {
      console.warn(`localStorage write skipped for ${key}:`, err);
    }
  };

  const handleDateRangeChange = (from: Date, to: Date) => {
    setFromDate(from);
    setToDate(to);
  };

  const applyRowsToLocalDerivedState = (rows: any[]) => {
    const clean = (val: any) => cleanDisplayName(val);
    const shopLocMap: Record<string, string> = {};
    rows.forEach((row: any) => {
      const buyer = clean(row['BUYER NAME'] || row['BUYER'] || row['BUYER NAMER']);
      const shopLoc = clean(row['SHOP LOC']);
      if (buyer && shopLoc && !shopLocMap[buyer]) {
        shopLocMap[buyer] = shopLoc;
      }
    });
    setBuyerShopLocMap(shopLocMap);

    const uniqueMillers = Array.from(new Set(rows.map((row) => clean(row['MILLER NAME'])))).filter(Boolean);
    const uniqueBuyers = Array.from(new Set(rows.map((row) => clean(row['BUYER NAME'] || row['BUYER'])))).filter(Boolean);
    const uniquePlaces = Array.from(
      new Set(
        rows
          .map((row) =>
            clean(row['SHOP LOC'] || row['SHOP LOCATION'] || row['PLACE'] || row['LOCATION'] || row['CITY'] || row['ROAD'] || '')
          )
          .filter(Boolean)
      )
    );

    setMillers(uniqueMillers);
    setBuyers(uniqueBuyers);
    setPlaces(uniquePlaces);
    setFilteredBuyers(uniqueBuyers);
    setSelectedMiller((prev) => (prev !== 'all' && uniqueMillers.includes(prev) ? prev : 'all'));
    setSelectedBuyer((prev) => {
      if (prev !== 'all' && uniqueBuyers.includes(prev)) return prev;
      return uniqueBuyers.length === 1 ? uniqueBuyers[0] : 'all';
    });
    setSelectedShopLocation((prev) => (prev && (prev === 'all' || uniquePlaces.includes(prev)) ? prev : ''));
  };

  // Helper to normalize buyer names consistently across dataset & selection
  const normalizeBuyer = (val: string) =>
    (val || '')
      .toString()
      .replace(/\u00A0/g, ' ') // NBSP -> space
      .replace(/\s+/g, ' ') // collapse whitespace
      .trim()
      .toLowerCase();

  const handlePeriodOfBillingChange = (value: string) => {
    setPeriodOfBilling(value);
  };

  useEffect(() => {
    setIsClient(true);
    const storedName = localStorage.getItem('companyName');
    if (storedName) setCompanyName(storedName);
    const storedBank = localStorage.getItem('bankDetails');
    if (storedBank) {
      try { setBankDetails(JSON.parse(storedBank)); } catch { }
    }
    const storedPhone = localStorage.getItem('companyPhone');
    if (storedPhone) setCompanyPhone(storedPhone);
    const storedPAN = localStorage.getItem('companyPAN');
    if (storedPAN) setCompanyPAN(storedPAN);
    const storedGST = localStorage.getItem('companyGST');
    if (storedGST) setCompanyGST(storedGST);
    const storedQR = localStorage.getItem('showQRCode');
    if (storedQR !== null) setShowQRCode(storedQR === 'true');
    const storedQRImg = localStorage.getItem('customQRImage');
    if (storedQRImg) setCustomQRImage(storedQRImg);
    const storedGstInPdf = localStorage.getItem('showGstInPdf');
    if (storedGstInPdf !== null) setShowGstInPdf(storedGstInPdf === 'true');
    const storedViewTab = localStorage.getItem('brokerage_v2_active_view_tab');
    if (storedViewTab === 'calculator' || storedViewTab === 'collection') {
      setActiveViewTab(storedViewTab);
    } else if (storedViewTab === 'settings') {
      setActiveViewTab('calculator');
      setShowCompanySettings(true);
    }
    const storedShowSettings = localStorage.getItem('brokerage_v2_show_company_settings');
    if (storedShowSettings !== null) {
      setShowCompanySettings(storedShowSettings === 'true');
    }
    hasHydratedRef.current = true;

    const unsubAuth = subscribeToAuthState((user) => {
      if (user) {
        if (isAuthorizedAdminUid(user.uid)) {
          setAuthUser({ uid: user.uid, email: user.email });
          setAuthError('');
        } else {
          signOutAdmin().catch(() => { });
          setAuthUser(null);
          setAuthError('This account is not authorized to access Tejas Canvassing.');
        }
      } else {
        setAuthUser(null);
      }
      setAuthReady(true);
    });

    // Restore buyer alias registry from localStorage
    setBuyerAliasRegistry(loadBuyerAliasRegistryFromLocalStorage());

    // Restore saved billing cycles & activeCycleId
    const defaultById = new Map(DEFAULT_BILLING_CYCLES.map((c) => [c.id, c]));
    const storedCycles = localStorage.getItem('brokerage_v2_cycles');
    if (storedCycles) {
      try {
        const parsed = JSON.parse(storedCycles) as BillingCycle[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          const mergedMap = new Map<string, BillingCycle>();
          DEFAULT_BILLING_CYCLES.forEach((c) => mergedMap.set(c.id, c));
          parsed.forEach((c) => {
            if (!c?.id) return;
            const def = defaultById.get(c.id);
            if (def) {
              mergedMap.set(c.id, {
                ...c,
                name: def.name,
                startMonth: def.startMonth,
                startYear: def.startYear,
                endMonth: def.endMonth,
                endYear: def.endYear,
                periodLabel: def.periodLabel,
                shortLabel: def.shortLabel,
                isJointView: def.isJointView,
                sourceCycleIds: def.sourceCycleIds,
              });
            } else {
              mergedMap.set(c.id, c);
            }
          });
          setCycles(Array.from(mergedMap.values()));
        }
      } catch { }
    }
    const storedActiveId = localStorage.getItem('brokerage_v2_activeCycleId');
    if (storedActiveId) {
      setActiveCycleId(storedActiveId);
    }

    return () => {
      unsubAuth();
    };
  }, []);

  // Subscribe to billing cycles in Firestore ONLY after authenticated & authorized
  useEffect(() => {
    if (!isClient || !authReady || !authUser || !isFirebaseConfigured()) return;
    loadBuyerAliasRegistryFromFirestore().then((remoteReg) => {
      if (remoteReg) {
        setBuyerAliasRegistry(remoteReg);
        saveBuyerAliasRegistryToLocalStorage(remoteReg);
      }
    });
    const defaultById = new Map(DEFAULT_BILLING_CYCLES.map((c) => [c.id, c]));
    const unsub = subscribeToBillingCycles((remoteCycles) => {
      setCycles((prev) => {
        const map = new Map<string, BillingCycle>();
        DEFAULT_BILLING_CYCLES.forEach((c) => map.set(c.id, c));
        prev.forEach((c) => map.set(c.id, c));
        remoteCycles.forEach((rc) => {
          if (!rc?.id) return;
          const existing = map.get(rc.id);
          const def = defaultById.get(rc.id);
          const merged = existing ? { ...existing, ...rc } : rc;
          if (def) {
            map.set(rc.id, {
              ...merged,
              name: def.name,
              startMonth: def.startMonth,
              startYear: def.startYear,
              endMonth: def.endMonth,
              endYear: def.endYear,
              periodLabel: def.periodLabel,
              shortLabel: def.shortLabel,
              isJointView: def.isJointView,
              sourceCycleIds: def.sourceCycleIds,
            });
          } else {
            map.set(rc.id, merged);
          }
        });
        const next = Array.from(map.values());
        localStorage.setItem('brokerage_v2_cycles', JSON.stringify(next));
        return next;
      });
    });
    return () => unsub();
  }, [isClient]);

  // Persist activeCycleId and reload cycle-specific transactions, generatedBills, settings, and date bounds
  useEffect(() => {
    if (!isClient) return;
    const cycleId = activeCycle.id;
    localStorage.setItem('brokerage_v2_activeCycleId', cycleId);

    // Restore cycle date bounds immediately
    const bounds = getCycleDateBounds(activeCycle);
    setFromDate(bounds.from);
    setToDate(bounds.to);
    setPeriodOfBilling(activeCycle.periodLabel);

    // Restore cycle calculation settings
    const storedSettings = localStorage.getItem(getCycleStorageKey(cycleId, 'settings'));
    if (storedSettings) {
      try {
        const s = JSON.parse(storedSettings);
        if (s.commissionType) setCommissionType(s.commissionType);
        if (typeof s.commissionRate === 'number') setCommissionRate(s.commissionRate);
        if (typeof s.fixedRate === 'number') setFixedRate(s.fixedRate);
        if (s.calculationSide) setCalculationSide(s.calculationSide);
        if (typeof s.selectedMiller === 'string') setSelectedMiller(s.selectedMiller);
        if (typeof s.selectedBuyer === 'string') setSelectedBuyer(s.selectedBuyer);
        if (typeof s.selectedShopLocation === 'string') setSelectedShopLocation(s.selectedShopLocation);
        if (typeof s.userBillNo === 'string') setUserBillNo(s.userBillNo);
        if (typeof s.userBillDate === 'string') setUserBillDate(s.userBillDate);
      } catch { }
    } else if (activeCycle.settings) {
      setCommissionType(activeCycle.settings.commissionType);
      setCommissionRate(activeCycle.settings.commissionRate);
      setFixedRate(activeCycle.settings.fixedRate);
      setCalculationSide(activeCycle.settings.calculationSide);
    }
    hydratedSettingsCycleRef.current = cycleId;

    // Restore cached transactions from IndexedDB (falling back to legacy localStorage if not yet migrated)
    let cancelled = false;
    let remoteDelivered = false;
    setExcelData([]);
    applyRowsToLocalDerivedState([]);

    const dedupeCombinedRows = (rows: any[]): any[] => {
      const seen = new Set<string>();
      const out: any[] = [];
      rows.forEach((r) => {
        const key = r.__txDocId || r.__txFingerprint || JSON.stringify([r['DATE'], r['BUYER NAME'], r['MILLER NAME'], r['BILL NO']]);
        if (!seen.has(key)) {
          seen.add(key);
          out.push(r);
        }
      });
      return out;
    };

    if (activeCycle.isJointView) {
      const sourceIds =
        activeCycle.sourceCycleIds && activeCycle.sourceCycleIds.length > 0
          ? activeCycle.sourceCycleIds
          : [HISTORICAL_CYCLE_ID, NEW_CYCLE_ID];

      const loadJointCached = async () => {
        const idbRows = await getAllCachedTransactionsFromIdb(sourceIds);
        const fallbackRows: any[] = [];
        if (idbRows.length === 0) {
          sourceIds.forEach((sid) => {
            const storedTx = localStorage.getItem(getCycleStorageKey(sid, 'transactions'));
            if (storedTx) {
              try {
                const parsed = JSON.parse(storedTx);
                if (Array.isArray(parsed)) fallbackRows.push(...parsed);
              } catch { }
            }
          });
        }
        if (cancelled || remoteDelivered || activeCycleIdRef.current !== cycleId) return;
        const combined = dedupeCombinedRows(idbRows.length > 0 ? idbRows : fallbackRows);
        setExcelData(combined);
        applyRowsToLocalDerivedState(combined);
      };
      loadJointCached();

      let mergedCachedBills: Record<string, GeneratedBillRecord> = {};
      sourceIds.forEach((sid) => {
        const stored = localStorage.getItem(getCycleStorageKey(sid, 'generatedBills'));
        if (stored) {
          try {
            mergedCachedBills = { ...mergedCachedBills, ...(JSON.parse(stored) || {}) };
          } catch { }
        }
      });
      setGeneratedBills(mergedCachedBills);

      if (!authReady || !authUser || !isFirebaseConfigured()) {
        return () => {
          cancelled = true;
        };
      }

      const rowsBySource: Record<string, any[]> = {};
      const billsBySource: Record<string, Record<string, GeneratedBillRecord>> = {};
      const unsubs: Array<() => void> = [];

      sourceIds.forEach((sid) => {
        unsubs.push(
          subscribeToCycleTransactions(
            sid,
            (remoteRows) => {
              if (activeCycleIdRef.current !== cycleId) return;
              remoteDelivered = true;
              rowsBySource[sid] = remoteRows.map((r) => ({ ...r, __sourceCycleId: r.cycleId || sid }));
              const combined = dedupeCombinedRows(Object.values(rowsBySource).flat());
              setExcelData(combined);
              applyRowsToLocalDerivedState(combined);
            },
            (err) => {
              if (activeCycleIdRef.current !== cycleId) return;
              setError(`Failed to load transactions from Firestore: ${err?.message || 'Permission or network error'}`);
            }
          )
        );
        unsubs.push(
          subscribeToCycleGeneratedBills(sid, (remoteBills) => {
            if (activeCycleIdRef.current !== cycleId) return;
            billsBySource[sid] = remoteBills;
            const merged = Object.values(billsBySource).reduce<Record<string, GeneratedBillRecord>>(
              (acc, bMap) => ({ ...acc, ...bMap }),
              {}
            );
            setGeneratedBills(merged);
          })
        );
      });

      return () => {
        cancelled = true;
        unsubs.forEach((u) => u());
      };
    }

    const loadInitialCachedTx = async () => {
      let cachedRows = await getCycleTransactionsFromIdb(cycleId);
      if (!cachedRows) {
        const storedTx = localStorage.getItem(getCycleStorageKey(cycleId, 'transactions'));
        if (storedTx) {
          try {
            const parsed = JSON.parse(storedTx);
            if (Array.isArray(parsed)) cachedRows = parsed;
          } catch { }
        }
      }
      if (cancelled || remoteDelivered || activeCycleIdRef.current !== cycleId) return;
      const rawRows = cachedRows || [];
      const rows =
        cycleId === HISTORICAL_CYCLE_ID
          ? rawRows
          : applyBuyerAliasesToRows(rawRows, buyerAliasRegistryRef.current);
      setExcelData(rows);
      applyRowsToLocalDerivedState(rows);
    };
    loadInitialCachedTx();

    // Restore cached generatedBills for this cycle
    let cachedBills: Record<string, GeneratedBillRecord> = {};
    const storedBills = localStorage.getItem(getCycleStorageKey(cycleId, 'generatedBills'));
    if (storedBills) {
      try {
        cachedBills = JSON.parse(storedBills) || {};
      } catch { }
    }
    setGeneratedBills(cachedBills);

    if (!authReady || !authUser || !isFirebaseConfigured()) {
      return () => {
        cancelled = true;
      };
    }

    const unsubTx = subscribeToCycleTransactions(
      cycleId,
      (remoteRows) => {
        if (activeCycleIdRef.current !== cycleId) return;
        remoteDelivered = true;
        if (remoteRows.length > 0) {
          const normalizedRemote =
            cycleId === HISTORICAL_CYCLE_ID
              ? remoteRows
              : applyBuyerAliasesToRows(remoteRows, buyerAliasRegistryRef.current);
          // Always update React state & UI first, independently of any local cache
          setExcelData(normalizedRemote);
          applyRowsToLocalDerivedState(normalizedRemote);
          // Cache in IndexedDB asynchronously and remove redundant localStorage tx key
          saveCycleTransactionsToIdb(cycleId, normalizedRemote)
            .then(() => {
              try {
                localStorage.removeItem(getCycleStorageKey(cycleId, 'transactions'));
              } catch { }
            })
            .catch(() => { });
        } else {
          setExcelData([]);
          applyRowsToLocalDerivedState([]);
        }
      },
      (err) => {
        if (activeCycleIdRef.current !== cycleId) return;
        setError(`Failed to load transactions from Firestore: ${err?.message || 'Permission or network error'}`);
      }
    );

    const unsubBills = subscribeToCycleGeneratedBills(cycleId, (remoteBills) => {
      if (activeCycleIdRef.current !== cycleId) return;
      setGeneratedBills((prev) => {
        const merged = { ...prev, ...remoteBills };
        safeLocalStorageSet(getCycleStorageKey(cycleId, 'generatedBills'), JSON.stringify(merged));
        return merged;
      });
    });

    return () => {
      cancelled = true;
      unsubTx();
      unsubBills();
    };
  }, [isClient, authReady, authUser, activeCycle.id]);

  // Persist activeViewTab & showCompanySettings across browser refreshes
  useEffect(() => {
    if (isClient && hasHydratedRef.current) {
      safeLocalStorageSet('brokerage_v2_active_view_tab', activeViewTab);
    }
  }, [activeViewTab, isClient]);

  // Idle-time prefetch of opposite heavy tab after auth settles
  useEffect(() => {
    if (!isClient || !authReady || !authUser) return;
    const prefetch = () => {
      if (activeViewTab === 'calculator') {
        import('./components/CollectionStatus').catch(() => {});
      } else {
        import('./components/DataPreview').catch(() => {});
        import('./components/DataPreviewB').catch(() => {});
        import('./components/FilterControls').catch(() => {});
      }
    };
    const w = window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof w.requestIdleCallback === 'function') {
      const id = w.requestIdleCallback(prefetch, { timeout: 2000 });
      return () => {
        if (typeof w.cancelIdleCallback === 'function') w.cancelIdleCallback(id);
      };
    }
    const timer = window.setTimeout(prefetch, 1200);
    return () => window.clearTimeout(timer);
  }, [isClient, authReady, authUser, activeViewTab]);

  useEffect(() => {
    if (isClient && hasHydratedRef.current) {
      safeLocalStorageSet('brokerage_v2_show_company_settings', String(showCompanySettings));
    }
  }, [showCompanySettings, isClient]);

  // Persist cycle-specific calculation settings & filter/bill inputs (only after cycle settings have hydrated; skipped in Joint View)
  useEffect(() => {
    if (!isClient || hydratedSettingsCycleRef.current !== activeCycle.id || activeCycle.isJointView) return;
    safeLocalStorageSet(
      getCycleStorageKey(activeCycle.id, 'settings'),
      JSON.stringify({
        commissionType,
        commissionRate,
        fixedRate,
        calculationSide,
        selectedMiller,
        selectedBuyer,
        selectedShopLocation,
        userBillNo,
        userBillDate,
      })
    );
  }, [
    isClient,
    activeCycle.id,
    commissionType,
    commissionRate,
    fixedRate,
    calculationSide,
    selectedMiller,
    selectedBuyer,
    selectedShopLocation,
    userBillNo,
    userBillDate,
  ]);

  useEffect(() => {
    if (isClient && hasHydratedRef.current) safeLocalStorageSet('companyName', companyName);
  }, [companyName, isClient]);

  useEffect(() => {
    if (isClient && hasHydratedRef.current) safeLocalStorageSet('bankDetails', JSON.stringify(bankDetails));
  }, [bankDetails, isClient]);

  useEffect(() => {
    if (isClient && hasHydratedRef.current) safeLocalStorageSet('companyPhone', companyPhone);
  }, [companyPhone, isClient]);

  useEffect(() => {
    if (isClient && hasHydratedRef.current) safeLocalStorageSet('companyPAN', companyPAN);
  }, [companyPAN, isClient]);

  useEffect(() => {
    if (isClient && hasHydratedRef.current) safeLocalStorageSet('companyGST', companyGST);
  }, [companyGST, isClient]);

  useEffect(() => {
    if (isClient && hasHydratedRef.current) safeLocalStorageSet('showQRCode', String(showQRCode));
  }, [showQRCode, isClient]);

  useEffect(() => {
    if (isClient && hasHydratedRef.current) safeLocalStorageSet('showGstInPdf', String(showGstInPdf));
  }, [showGstInPdf, isClient]);

  const handleSelectCycle = (cycleId: string) => {
    startTransition(() => {
      setActiveCycleId(cycleId);
    });
    setError('');
  };

  const handleCreateCycle = async (newCycle: BillingCycle) => {
    setCycles((prev) => {
      const next = [...prev, newCycle];
      if (isClient) localStorage.setItem('brokerage_v2_cycles', JSON.stringify(next));
      return next;
    });
    setActiveCycleId(newCycle.id);
    if (isFirebaseConfigured()) {
      await saveBillingCycleToFirestore(newCycle);
    }
  };

  const handleBillGenerated = async (bill: GeneratedBillRecord) => {
    const targetCycleId = bill.cycleId;
    if (activeCycle.isJointView || targetCycleId === JOINT_CYCLE_ID) {
      return;
    }
    setGeneratedBills((prev) => {
      if (activeCycleIdRef.current !== targetCycleId) return prev;
      const next = { ...prev, [bill.id]: bill };
      if (isClient) {
        safeLocalStorageSet(getCycleStorageKey(targetCycleId, 'generatedBills'), JSON.stringify(next));
      }
      return next;
    });
    if (isFirebaseConfigured()) {
      await saveCycleGeneratedBillToFirestore(targetCycleId, bill);
    }
  };

  const handleDataImport = async (result: ExcelImportResult) => {
    const targetCycleId = activeCycle.id;
    try {
      setLoading(true);
      const normalized = result.rows.map((row) => {
        const rawBuyer = row['BUYER NAMER'] || row['BUYER NAME'] || row['BUYER'] || '';
        const cleanedDisplay = cleanDisplayName(rawBuyer);
        return {
          ...row,
          'BUYER NAME': cleanedDisplay,
          '_buyerNorm': normalizeBuyer(cleanedDisplay),
        };
      });

      // Apply approved buyer aliases for non-historical cycles while preserving __originalBuyerName
      const normalizedWithAliases =
        targetCycleId === HISTORICAL_CYCLE_ID
          ? normalized
          : applyBuyerAliasesToRows(normalized, buyerAliasRegistry);

      const nextRows =
        result.mode === 'replace' ? normalizedWithAliases : [...excelData, ...normalizedWithAliases];

      if (activeCycleIdRef.current === targetCycleId) {
        setExcelData(nextRows);
        applyRowsToLocalDerivedState(nextRows);
      }

      if (isClient) {
        saveCycleTransactionsToIdb(targetCycleId, nextRows).catch(() => { });
      }

      // Record import history on the active cycle (lightweight metadata, no embedded full-dataset snapshot)
      const updatedCycle: BillingCycle = {
        ...activeCycle,
        importHistory: [result.batchMeta, ...(activeCycle.importHistory || [])],
        updatedAt: new Date().toISOString(),
      };
      setCycles((prev) => {
        const next = prev.map((c) => (c.id === targetCycleId ? updatedCycle : c));
        if (isClient) safeLocalStorageSet('brokerage_v2_cycles', JSON.stringify(next));
        return next;
      });

      if (isFirebaseConfigured()) {
        const txOk = await saveCycleTransactionsToFirestore(targetCycleId, normalized, result.mode);
        const cycleOk = await saveBillingCycleToFirestore(updatedCycle);
        if (!txOk || !cycleOk) {
          setError('Transactions were cached locally, but Firestore sync failed. Please retry the upload.');
          return;
        }
      }

      setError('');
    } catch (err) {
      setError('Import failed');
    } finally {
      setLoading(false);
    }
  };

  // Build index of canonical txIds associated with finalized brokerage bills
  const billedTxIndex = useMemo(() => {
    const map = new Map<string, BilledTransactionRef>();
    if (!isClient) return map;

    // 1. Check buyer-specific billing cycles in localStorage
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith('brokerage_v2_buyer_')) continue;
      try {
        const raw = localStorage.getItem(k);
        if (!raw) continue;
        const buyerState = JSON.parse(raw) as BuyerDetailState;
        (buyerState.cycles || []).forEach((c) => {
          if (c.billingStatus !== 'Billed') return;
          (c.transactionIds || []).forEach((txId) => {
            if (!map.has(txId)) {
              map.set(txId, {
                billId: c.billId || c.id,
                billNo: c.billNo ?? '-',
                partyName: c.buyerName,
                side: 'buyer',
              });
            }
          });
        });
      } catch { }
    }

    // 2. Check cycle-level generatedBills (buyer & miller)
    const billValues = Object.values(generatedBills);
    if (billValues.length > 0) {
      excelData.forEach((row, idx) => {
        const txId = getCanonicalTransactionId(row, idx);
        if (map.has(txId)) return;
        const rowBuyer = normalizeBuyer(row['BUYER NAME'] || row['BUYER']);
        const rowMiller = normalizeBuyer(row['MILLER NAME'] || row['MILLER']);
        const matchedBill = billValues.find((b) =>
          b.side === 'buyer'
            ? b.normalizedPartyKey === rowBuyer
            : b.normalizedPartyKey === rowMiller
        );
        if (matchedBill) {
          map.set(txId, {
            billId: matchedBill.id,
            billNo: matchedBill.billNo,
            partyName: matchedBill.partyName,
            side: matchedBill.side,
          });
        }
      });
    }

    return map;
  }, [isClient, excelData, generatedBills]);

  const handleConfirmReupload = async (params: {
    datasetId: string;
    fileName: string;
    sheetNames: string[];
    dateFilter: ImportDateFilter;
    reconciliation: ReconciliationResult;
  }) => {
    const targetCycleId = activeCycle.id;
    const { datasetId, fileName, sheetNames, dateFilter, reconciliation } = params;
    const { nextAllCycleRows, nextDatasetRows, rowsToUpsert, rowIdsToDelete } =
      applyReconciliationToCycleRows(excelData, datasetId, reconciliation);

    const nowIso = new Date().toISOString();
    const existingBatch = (activeCycle.importHistory || []).find(
      (b) => (b.datasetId || b.id) === datasetId
    );
    const nextVersionNum = (existingBatch?.version || 1) + 1;
    let hasSnapshot = false;
    if (isClient) {
      hasSnapshot = true;
      saveSnapshotToIdb(`brokerage_v2_snapshot_${datasetId}_v${nextVersionNum}`, nextDatasetRows).catch(() => { });
    }

    const newVersionRecord: ImportVersionRecord = {
      version: nextVersionNum,
      fileName,
      sheetNames,
      dateFilter,
      reuploadedAt: nowIso,
      addedCount: reconciliation.addedRows.length,
      modifiedCount: reconciliation.modifiedItems.length,
      missingCount: reconciliation.missingItems.length,
      ambiguousCount: reconciliation.ambiguousItems.length,
      modifiedDiffs: reconciliation.modifiedItems.map((m) => m.diff),
      affectedBillRefs: reconciliation.affectedBills,
      hasSnapshot,
    };

    const updatedHistory = (activeCycle.importHistory || []).map((b) => {
      if ((b.datasetId || b.id) !== datasetId) return b;
      return {
        ...b,
        fileName,
        sheetNames,
        dateFilter,
        lastUpdatedAt: nowIso,
        transactionCount: nextDatasetRows.length,
        version: nextVersionNum,
        versions: [newVersionRecord, ...(b.versions || [])],
      };
    });

    const updatedCycle: BillingCycle = {
      ...activeCycle,
      importHistory: updatedHistory,
      updatedAt: nowIso,
    };

    if (isFirebaseConfigured()) {
      const ok = await applyDatasetReuploadToFirestore(
        targetCycleId,
        rowsToUpsert,
        rowIdsToDelete,
        updatedCycle
      );
      if (!ok) {
        throw new Error('Firestore synchronization failed. Changes were not committed.');
      }
    }

    // Flag affected generated bills as requiring review without overwriting snapshots or creating adjustments
    if (reconciliation.affectedBills.length > 0) {
      const affectedMap = new Map(reconciliation.affectedBills.map((ab) => [ab.billId, ab]));
      setGeneratedBills((prev) => {
        const next = { ...prev };
        Object.keys(next).forEach((billId) => {
          const impact = affectedMap.get(billId);
          if (impact) {
            const flagged: GeneratedBillRecord = {
              ...next[billId],
              requiresReview: true,
              reviewNote: `Source Excel v${nextVersionNum} modified (${impact.brokerageDiff >= 0 ? '+' : ''}₹${impact.brokerageDiff.toFixed(2)})`,
            };
            next[billId] = flagged;
            if (isFirebaseConfigured()) {
              saveCycleGeneratedBillToFirestore(targetCycleId, flagged);
            }
          }
        });
        if (isClient) {
          localStorage.setItem(getCycleStorageKey(targetCycleId, 'generatedBills'), JSON.stringify(next));
        }
        return next;
      });
    }

    if (activeCycleIdRef.current === targetCycleId) {
      setExcelData(nextAllCycleRows);
      applyRowsToLocalDerivedState(nextAllCycleRows);
    }
    if (isClient) {
      saveCycleTransactionsToIdb(targetCycleId, nextAllCycleRows).catch(() => { });
    }
    setCycles((prev) => {
      const next = prev.map((c) => (c.id === targetCycleId ? updatedCycle : c));
      if (isClient) safeLocalStorageSet('brokerage_v2_cycles', JSON.stringify(next));
      return next;
    });
  };

  const handleRestoreVersion = async (batch: ImportBatchMeta, version: ImportVersionRecord) => {
    const datasetId = batch.datasetId || batch.id;
    let snapshotRows = version.snapshotRows;
    if (!snapshotRows && isClient) {
      snapshotRows = (await getSnapshotFromIdb(`brokerage_v2_snapshot_${datasetId}_v${version.version}`)) || undefined;
      if (!snapshotRows) {
        try {
          const raw = localStorage.getItem(`brokerage_v2_snapshot_${datasetId}_v${version.version}`);
          if (raw) snapshotRows = JSON.parse(raw);
        } catch { }
      }
    }
    if (!snapshotRows) {
      setError(`Snapshot for v${version.version} is not available in local cache.`);
      return;
    }
    const hasBilled = snapshotRows.some((r, idx) =>
      billedTxIndex.has(getCanonicalTransactionId(r, idx))
    );
    const msg = hasBilled
      ? `Restore "${batch.fileName}" to v${version.version}? Finalized brokerage bills and payment records will NOT be overwritten or reversed.`
      : `Restore "${batch.fileName}" to v${version.version}?`;
    if (typeof window !== 'undefined' && !window.confirm(msg)) return;

    const targetCycleId = activeCycle.id;
    const otherRows = excelData.filter((r) => r.__datasetId !== datasetId);
    const restoredRows = snapshotRows.map((r) => ({ ...r, __datasetId: datasetId }));
    const nextAllRows = [...otherRows, ...restoredRows];
    const nowIso = new Date().toISOString();
    const nextVerNum = (batch.version || 1) + 1;
    saveSnapshotToIdb(`brokerage_v2_snapshot_${datasetId}_v${nextVerNum}`, restoredRows).catch(() => { });
    const restoreRecord: ImportVersionRecord = {
      version: nextVerNum,
      fileName: `${version.fileName} (Restored v${version.version})`,
      sheetNames: version.sheetNames,
      reuploadedAt: nowIso,
      addedCount: 0,
      modifiedCount: 0,
      missingCount: 0,
      ambiguousCount: 0,
      modifiedDiffs: [],
      affectedBillRefs: [],
      hasSnapshot: true,
    };

    const updatedCycle: BillingCycle = {
      ...activeCycle,
      importHistory: (activeCycle.importHistory || []).map((b) =>
        (b.datasetId || b.id) === datasetId
          ? {
            ...b,
            lastUpdatedAt: nowIso,
            transactionCount: restoredRows.length,
            version: nextVerNum,
            versions: [restoreRecord, ...(b.versions || [])],
          }
          : b
      ),
      updatedAt: nowIso,
    };

    if (isFirebaseConfigured()) {
      const ok = await applyDatasetReuploadToFirestore(targetCycleId, restoredRows, [], updatedCycle);
      if (!ok) {
        setError('Failed to restore dataset version in Firestore.');
        return;
      }
    }

    if (activeCycleIdRef.current === targetCycleId) {
      setExcelData(nextAllRows);
      applyRowsToLocalDerivedState(nextAllRows);
    }
    if (isClient) {
      saveCycleTransactionsToIdb(targetCycleId, nextAllRows).catch(() => { });
    }
    setCycles((prev) => {
      const next = prev.map((c) => (c.id === targetCycleId ? updatedCycle : c));
      if (isClient) safeLocalStorageSet('brokerage_v2_cycles', JSON.stringify(next));
      return next;
    });
  };

  const handleMillerChange = (miller: string) => {
    setSelectedMiller(miller);
    setSelectedBuyer('all');
    setBuyerManuallyChosen(false);
  };

  const handleBuyerChange = (buyer: string) => {
    setSelectedBuyer(buyer);
    setBuyerManuallyChosen(buyer !== 'all');
  };

  const getFilteredData = () => {
    return excelData.filter(row => {
      const millerMatch = selectedMiller === 'all' || row['MILLER NAME'] === selectedMiller;
      const buyerMatch = selectedBuyer === 'all' || normalizeBuyer(row['BUYER NAME']) === normalizeBuyer(selectedBuyer);

      let placeMatch = true;
      if (selectedShopLocation && selectedShopLocation !== 'all' && selectedShopLocation !== '') {
        const rowPlace = (
          row['SHOP LOC'] || row['SHOP LOCATION'] || row['PLACE'] || row['LOCATION'] || row['CITY'] || row['ROAD'] ||
          buyerShopLocMap[row['BUYER NAME']?.trim()] || ''
        ).toString().trim().toLowerCase();
        placeMatch = rowPlace === selectedShopLocation.toLowerCase();
      }

      // Date range filter (strict: invalid/unrecognized dates are excluded when range is active)
      const rawDate = row['DATE'] ?? row['Date'] ?? row.date;
      const rowDate = parseTransactionDate(rawDate);
      const dateMatch = isDateInRange(rowDate, fromDate, toDate);

      return millerMatch && buyerMatch && placeMatch && dateMatch;
    });
  };

  // All buyers (miller+date filtered, NO buyer filter) — used by the Generate All Buyer PDFs panel
  const getAllBuyerData = () => {
    return excelData.filter(row => {
      const millerMatch = selectedMiller === 'all' || row['MILLER NAME'] === selectedMiller;

      let placeMatch = true;
      if (selectedShopLocation && selectedShopLocation !== 'all' && selectedShopLocation !== '') {
        const rowPlace = (
          row['SHOP LOC'] || row['SHOP LOCATION'] || row['PLACE'] || row['LOCATION'] || row['CITY'] || row['ROAD'] ||
          buyerShopLocMap[row['BUYER NAME']?.trim()] || ''
        ).toString().trim().toLowerCase();
        placeMatch = rowPlace === selectedShopLocation.toLowerCase();
      }

      const rawDate = row['DATE'] ?? row['Date'] ?? row.date;
      const rowDate = parseTransactionDate(rawDate);
      const dateMatch = isDateInRange(rowDate, fromDate, toDate);
      return millerMatch && placeMatch && dateMatch;
    });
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

  const calculateTotalQuantity = (data: any[]) =>
    data.reduce((total, row) => total + findQuantityField(row), 0);

  const calculateTotalAmount = (data: any[]) =>
    data.reduce((total, row) => total + findAmountField(row), 0);

  const calculateTotalCommission = (data: any[]) =>
    data.reduce((total, row) => {
      const qty = findQuantityField(row);
      const amt = findAmountField(row);
      const miller = (row['MILLER NAME'] || '').toLowerCase();
      let commission = 0;

      if (miller.includes('nidhi agro')) {
        commission = amt * 0.01;
      } else if (commissionType === 'percentage') {
        commission = amt * commissionRate;
      } else {
        commission = qty * fixedRate;
      }

      return total + commission;
    }, 0);

  useEffect(() => {
    let nextMillers: string[] = [];
    let nextBuyers: string[] = [];

    if (!excelData.length) {
      setMillers([]);
      setFilteredBuyers([]);
      return;
    }

    const allMillers = Array.from(new Set(excelData.map(r => r['MILLER NAME']).filter(Boolean)));
    const allBuyers = Array.from(new Set(excelData.map(r => r['BUYER NAME']).filter(Boolean)));

    if (calculationSide === 'miller') {
      nextMillers = selectedBuyer === 'all'
        ? allMillers
        : Array.from(new Set(excelData.filter(r => r['BUYER NAME'] === selectedBuyer).map(r => r['MILLER NAME']).filter(Boolean)));

      nextBuyers = selectedMiller === 'all'
        ? allBuyers
        : Array.from(new Set(excelData.filter(r => r['MILLER NAME'] === selectedMiller).map(r => r['BUYER NAME']).filter(Boolean)));
    } else if (calculationSide === 'buyer') {
      nextBuyers = selectedMiller === 'all'
        ? allBuyers
        : Array.from(new Set(excelData.filter(r => r['MILLER NAME'] === selectedMiller).map(r => r['BUYER NAME']).filter(Boolean)));

      nextMillers = selectedBuyer === 'all'
        ? allMillers
        : Array.from(new Set(excelData.filter(r => r['BUYER NAME'] === selectedBuyer).map(r => r['MILLER NAME']).filter(Boolean)));
    } else {
      nextMillers = allMillers;
      nextBuyers = allBuyers;
    }

    // If user manually selected a buyer, ensure it stays in the list even if filtering would drop it
    if (buyerManuallyChosen && selectedBuyer !== 'all' && !nextBuyers.includes(selectedBuyer)) {
      nextBuyers = [...nextBuyers, selectedBuyer];
    }

    setMillers(nextMillers);
    setFilteredBuyers(nextBuyers);

    // Correct miller selection
    if (selectedMiller !== 'all' && !nextMillers.includes(selectedMiller)) {
      if (nextMillers.length === 1) {
        setSelectedMiller(nextMillers[0]);
      } else {
        setSelectedMiller('all');
      }
    }

    // Buyer auto-selection logic (only when not manually chosen)
    if (!buyerManuallyChosen) {
      if (selectedBuyer === 'all' && nextBuyers.length === 1) {
        setSelectedBuyer(nextBuyers[0]);
        return;
      }
      if (selectedBuyer !== 'all' && !nextBuyers.includes(selectedBuyer)) {
        if (nextBuyers.length === 1) {
          setSelectedBuyer(nextBuyers[0]);
        } else if (nextBuyers.length > 0) {
          setSelectedBuyer(nextBuyers[0]);
        } else {
          setSelectedBuyer('all');
        }
      }
    } else {
      // If manually chosen buyer truly disappears from entire dataset, reset.
      const selNorm = normalizeBuyer(selectedBuyer);
      const stillExists = excelData.some(r => normalizeBuyer(r['BUYER NAME']) === selNorm);
      if (!stillExists) {
        setSelectedBuyer('all');
        setBuyerManuallyChosen(false);
      }
    }
  }, [selectedMiller, selectedBuyer, excelData, calculationSide, buyerManuallyChosen]);

  const filteredData = useMemo(() => getFilteredData(), [excelData, selectedMiller, selectedBuyer, fromDate, toDate]);

  // Pre-built buyer list for the Generate All panel — miller+date filtered (stable bill numbers)
  const buyerListForPanel = useMemo(() => {
    const source = getAllBuyerData();
    const grouped: Record<string, any[]> = {};
    source.forEach(row => {
      const buyer = (row['BUYER NAME'] || row['BUYER'] || '').toString().trim();
      if (!buyer) return;
      if (!grouped[buyer]) grouped[buyer] = [];
      grouped[buyer].push(row);
    });
    const sorted = Object.keys(grouped)
      .sort((a, b) => a.localeCompare(b))
      .map((buyer) => ({ partyName: buyer, buyer, rows: grouped[buyer] }));
    return assignStableBillNumbers(sorted, generatedBills, 'buyer').map(({ buyer, billNo, rows }) => ({
      buyer,
      billNo,
      rows,
    }));
  }, [excelData, selectedMiller, fromDate, toDate, generatedBills]);

  // Pre-built miller list for the Generate All Miller PDFs panel (stable bill numbers)
  const millerListForPanel = useMemo(() => {
    const source = getAllBuyerData(); // same filter: miller+date, no buyer filter
    const grouped: Record<string, any[]> = {};
    source.forEach(row => {
      const miller = (row['MILLER NAME'] || '').toString().trim();
      if (!miller) return;
      if (!grouped[miller]) grouped[miller] = [];
      grouped[miller].push(row);
    });
    const sorted = Object.keys(grouped)
      .sort((a, b) => a.localeCompare(b))
      .map((miller) => ({ partyName: miller, miller, rows: grouped[miller] }));
    return assignStableBillNumbers(sorted, generatedBills, 'miller').map(({ miller, billNo, rows }) => ({
      miller,
      billNo,
      rows,
    }));
  }, [excelData, selectedMiller, fromDate, toDate, generatedBills]);
  useEffect(() => {
  }, [filteredData, selectedBuyer, selectedMiller]);

  // When buyer changes, auto-select its mapped shop location (if available)
  useEffect(() => {
    const key = selectedBuyer?.trim();
    if (key && key !== 'all') {
      let loc = buyerShopLocMap[key];
      if (!loc) {
        // Case-insensitive fallback
        const foundKey = Object.keys(buyerShopLocMap).find(k => k.toLowerCase() === key.toLowerCase());
        if (foundKey) loc = buyerShopLocMap[foundKey];
      }
      if (loc && loc !== selectedShopLocation) {
        setSelectedShopLocation(loc);
      }
    }
  }, [selectedBuyer, buyerShopLocMap]);

  // When user manually changes shop location, optionally (future) could filter buyers; placeholder for extensibility.
  const totalQuantity = useMemo(() => calculateTotalQuantity(filteredData), [filteredData]);
  const totalAmount = useMemo(() => calculateTotalAmount(filteredData), [filteredData]);
  const totalCommission = useMemo(() => calculateTotalCommission(filteredData), [filteredData, commissionRate, commissionType, fixedRate]);

  const [otherCyclesTransactions, setOtherCyclesTransactions] = useState<any[]>([]);

  useEffect(() => {
    if (!isClient) return;
    const otherIds = cycles.filter((c) => c.id !== activeCycle.id && !c.isJointView).map((c) => c.id);
    if (otherIds.length === 0) {
      setOtherCyclesTransactions([]);
      return;
    }
    let cancelled = false;
    getAllCachedTransactionsFromIdb(otherIds).then((rows) => {
      if (!cancelled) setOtherCyclesTransactions(rows);
    });
    return () => {
      cancelled = true;
    };
  }, [isClient, cycles, activeCycle.id]);

  // Aggregate transactions across all uploaded cycles (deduplicated) for buyer-specific billing periods
  const allCyclesTransactions = useMemo(() => {
    if (!isClient) return excelData;
    const seen = new Set<string>();
    const combined: any[] = [];
    const pushRows = (rows: any[]) => {
      rows.forEach((r) => {
        const key = r.__txDocId || r.__txFingerprint || JSON.stringify([r['DATE'], r['BUYER NAME'], r['MILLER NAME'], r['BILL NO']]);
        if (!seen.has(key)) {
          seen.add(key);
          combined.push(r);
        }
      });
    };
    pushRows(excelData);
    pushRows(otherCyclesTransactions);
    return combined;
  }, [isClient, excelData, otherCyclesTransactions]);

  if (isClient && !authReady) {
    return (
      <div className="workspace-shell">
        <div className="glass-section-card" style={{ gridColumn: '1 / -1', textAlign: 'center', padding: '3rem' }}>
          <TejasLogo size="lg" showText subtitle="Brokerage Management" centered />
          <p style={{ color: '#6E6E73', marginTop: '1rem' }}>Checking authentication...</p>
        </div>
      </div>
    );
  }

  if (isClient && authReady && !authUser) {
    return <LoginScreen externalError={authError} />;
  }

  return (
    <div className="workspace-shell">
      {/* Floating Navigation Sidebar */}
      <aside className="workspace-sidebar liquid-enter">
        <div className="workspace-brand">
          <TejasLogo size="md" showText subtitle="Brokerage Management" />
        </div>

        <nav className="workspace-nav" aria-label="Primary Workspace Navigation">
          <button
            type="button"
            onClick={() => setActiveViewTab('calculator')}
            className={`workspace-nav-btn${activeViewTab === 'calculator' ? ' active' : ''}`}
          >
            <span>📊</span>
            <span>Calculator &amp; Brokerage</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveViewTab('collection')}
            className={`workspace-nav-btn${activeViewTab === 'collection' ? ' active' : ''}`}
          >
            <span>📋</span>
            <span>Collection Status &amp; Due List</span>
          </button>
          <button
            type="button"
            onClick={() => setShowCompanySettings((prev) => !prev)}
            className={`workspace-nav-btn${showCompanySettings ? ' active' : ''}`}
          >
            <span>⚙️</span>
            <span>Company &amp; PDF Settings</span>
          </button>
        </nav>

        <div className="workspace-sidebar-footer">
          {isClient && (
            <div style={{ fontSize: '11.5px', color: '#6E6E73', lineHeight: 1.4 }}>
              <div style={{ color: '#6E6E73', fontSize: '10px', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Active Cycle
              </div>
              <div style={{ color: '#1D1D1F', fontWeight: 700, marginTop: '2px' }}>{activeCycle.name}</div>
              <div style={{ color: '#15803D', fontSize: '11px' }}>{excelData.length} transactions</div>
            </div>
          )}

          {isClient && authUser && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '4px' }}>
              <div style={{ fontSize: '11px', color: '#6E6E73', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {authUser.email}
              </div>
              <button
                type="button"
                onClick={() => signOutAdmin()}
                className="liquid-btn-danger liquid-btn-compact"
                style={{ width: '100%' }}
              >
                Sign Out
              </button>
            </div>
          )}
        </div>
      </aside>

      {/* Main Workspace Area */}
      <main className="workspace-main">
        <div className="workspace-topbar liquid-enter">
          <div>
            <div style={{ fontSize: '15px', fontWeight: 700, color: '#1D1D1F' }}>
              {activeViewTab === 'collection'
                ? 'Collection Status & Brokerage Due List'
                : 'Brokerage Calculator & Bill Generation'}
            </div>
            <div style={{ fontSize: '11.5px', color: '#6E6E73' }}>
              {activeCycle.periodLabel} · {calculationSide === 'buyer' ? 'Buyer Side' : 'Miller Side'}
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={() => setShowCompanySettings((prev) => !prev)}
              className={showCompanySettings ? 'liquid-btn-primary liquid-btn-compact' : 'liquid-btn-secondary liquid-btn-compact'}
            >
              ⚙️ {showCompanySettings ? 'Hide Company & PDF Settings' : 'Company & PDF Settings'}
            </button>
            <div className="liquid-segmented-track">
              <button
                type="button"
                onClick={() => setActiveViewTab('calculator')}
                className={`liquid-segmented-btn${activeViewTab === 'calculator' ? ' active' : ''}`}
              >
                📊 Calculator
              </button>
              <button
                type="button"
                onClick={() => setActiveViewTab('collection')}
                className={`liquid-segmented-btn${activeViewTab === 'collection' ? ' active-green' : ''}`}
              >
                📋 Collection Status
              </button>
            </div>
          </div>
        </div>

      {isClient ? (
        <>
          <BillingCycleBar
            cycles={cycles}
            activeCycle={activeCycle}
            transactionCount={excelData.length}
            onSelectCycle={handleSelectCycle}
            onCreateCycle={handleCreateCycle}
            onStartReupload={(batch) => setReuploadTargetBatch(batch)}
            onOpenRepairDataset={() => {
              const latest =
                activeCycle.importHistory && activeCycle.importHistory.length > 0
                  ? activeCycle.importHistory[activeCycle.importHistory.length - 1]
                  : {
                      id: `repair_${activeCycle.id}`,
                      datasetId: activeCycle.id,
                      fileName: 'Current Cycle Dataset',
                      sheetNames: [],
                      importedAt: new Date().toISOString(),
                      totalRowsInFile: excelData.length,
                      importedRowCount: excelData.length,
                      outOfPeriodCount: 0,
                      invalidDateCount: 0,
                      duplicateSkippedCount: 0,
                      mode: 'replace' as const,
                    };
              setReuploadTargetBatch(latest);
            }}
            onRestoreVersion={handleRestoreVersion}
          />

          {reuploadTargetBatch && (
            <ReuploadModal
              activeCycle={activeCycle}
              targetBatch={reuploadTargetBatch}
              existingCycleTransactions={excelData}
              billedTxIndex={billedTxIndex}
              commissionType={commissionType}
              commissionRate={commissionRate}
              fixedRate={fixedRate}
              buyerAliasRegistry={buyerAliasRegistry}
              onConfirmReupload={handleConfirmReupload}
              onConfirmLocationRepair={async ({ preview }: { preview: RoadPlaceRepairPreview }) => {
                const targetCycleId = activeCycle.id;
                const nextRows = applyRoadPlaceUpdatesToRows(excelData, preview.updates);
                if (activeCycleIdRef.current === targetCycleId) {
                  setExcelData(nextRows);
                  applyRowsToLocalDerivedState(nextRows);
                }
                if (isClient) {
                  saveCycleTransactionsToIdb(targetCycleId, nextRows).catch(() => {});
                }
                if (isFirebaseConfigured() && preview.updates.length > 0) {
                  const ok = await updateCycleTransactionLocationsInFirestore(
                    targetCycleId,
                    preview.updates
                      .filter((u) => Boolean(u.txDocId))
                      .map((u) => ({ txDocId: u.txDocId, newPlace: u.newPlace }))
                  );
                  if (!ok) {
                    throw new Error('Failed to sync updated Road/Place values to Firestore.');
                  }
                }
              }}
              onClose={() => setReuploadTargetBatch(null)}
            />
          )}

          {showCompanySettings && (
            <section className="glass-section-card liquid-enter" style={{ padding: '1.25rem 1.4rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', borderBottom: '1px solid #EAEAEF', paddingBottom: '0.75rem' }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: '15px', fontWeight: 700, color: '#1D4ED8' }}>Company &amp; PDF Settings</h2>
                  <p style={{ margin: '2px 0 0', fontSize: '11.5px', color: '#6E6E73' }}>
                    Persists independently of Excel uploads and billing cycles.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowCompanySettings(false)}
                  className="liquid-btn-secondary liquid-btn-compact"
                >
                  ▲ Collapse
                </button>
              </div>

              <div className="pdf-settings" style={{ display: 'flex', flexDirection: 'column', gap: '1.15rem' }}>
                {/* Company Details Grid */}
                <div>
                  <p className="pdf-settings__subtitle" style={{ marginTop: 0 }}>Company Header &amp; Registration</p>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.85rem' }}>
                    <div className="pdf-settings__bank-field">
                      <label htmlFor="companyNameInput" className="pdf-settings__bank-label">Company Name</label>
                      <input
                        id="companyNameInput"
                        type="text"
                        value={companyName}
                        onChange={e => setCompanyName(e.target.value)}
                        className="pdf-settings__input"
                      />
                    </div>
                    <div className="pdf-settings__bank-field">
                      <label className="pdf-settings__bank-label">Phone</label>
                      <input
                        type="text"
                        value={companyPhone}
                        onChange={e => setCompanyPhone(e.target.value)}
                        className="pdf-settings__input"
                      />
                    </div>
                    <div className="pdf-settings__bank-field">
                      <label className="pdf-settings__bank-label">PAN No</label>
                      <input
                        type="text"
                        value={companyPAN}
                        onChange={e => setCompanyPAN(e.target.value)}
                        className="pdf-settings__input"
                      />
                    </div>
                    <div className="pdf-settings__bank-field">
                      <label className="pdf-settings__bank-label">GST No</label>
                      <input
                        type="text"
                        value={companyGST}
                        onChange={e => setCompanyGST(e.target.value)}
                        className="pdf-settings__input"
                      />
                    </div>
                  </div>
                </div>

                {/* Bank Details Grid */}
                <div>
                  <p className="pdf-settings__subtitle" style={{ marginTop: 0 }}>Bank Account Details</p>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.85rem' }}>
                    {(['accName', 'accNo', 'bankName', 'ifsc', 'upi'] as const).map(field => (
                      <div key={field} className="pdf-settings__bank-field">
                        <label className="pdf-settings__bank-label">
                          {field === 'accName' ? 'Acc Name' : field === 'accNo' ? 'A/C No' : field === 'bankName' ? 'Bank' : field === 'ifsc' ? 'IFSC' : 'UPI'}
                        </label>
                        <input
                          type="text"
                          value={bankDetails[field]}
                          onChange={e => setBankDetails(prev => ({ ...prev, [field]: e.target.value }))}
                          className="pdf-settings__input"
                        />
                      </div>
                    ))}
                  </div>
                </div>

                {/* QR & GST PDF Options */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '1rem', paddingTop: '0.5rem', borderTop: '1px solid #EAEAEF' }}>
                  <div>
                    <p className="pdf-settings__subtitle" style={{ marginTop: 0 }}>QR Code Settings</p>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.625rem', cursor: 'pointer', fontSize: '0.84rem', fontWeight: 600, color: '#1D1D1F' }}>
                        <input
                          type="checkbox"
                          checked={showQRCode}
                          onChange={e => setShowQRCode(e.target.checked)}
                          style={{ width: '16px', height: '16px', accentColor: '#3b82f6', cursor: 'pointer' }}
                        />
                        Include QR Code (Scan to Pay) in PDF
                      </label>

                      {showQRCode && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                          <label className="liquid-btn-primary liquid-btn-compact" style={{ cursor: 'pointer' }}>
                            📷 {customQRImage ? 'Change QR Image' : 'Upload Custom QR Image'}
                            <input
                              type="file"
                              accept="image/*"
                              style={{ display: 'none' }}
                              onChange={e => {
                                const file = e.target.files?.[0];
                                if (file) {
                                  const reader = new FileReader();
                                  reader.onloadend = () => {
                                    const res = reader.result as string;
                                    setCustomQRImage(res);
                                    if (isClient) safeLocalStorageSet('customQRImage', res);
                                  };
                                  reader.readAsDataURL(file);
                                }
                              }}
                            />
                          </label>

                          {customQRImage && (
                            <>
                              <img
                                src={customQRImage}
                                alt="Custom QR Preview"
                                style={{ width: '36px', height: '36px', borderRadius: '6px', border: '1px solid #D2D2D7', objectFit: 'cover' }}
                              />
                              <button
                                type="button"
                                onClick={() => {
                                  setCustomQRImage(null);
                                  localStorage.removeItem('customQRImage');
                                }}
                                className="liquid-btn-danger liquid-btn-compact"
                              >
                                Reset Default
                              </button>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  <div>
                    <p className="pdf-settings__subtitle" style={{ marginTop: 0 }}>GST Breakdown in PDF</p>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                      <button
                        type="button"
                        onClick={() => setShowGstInPdf(prev => !prev)}
                        className={showGstInPdf ? 'liquid-btn-success liquid-btn-compact' : 'liquid-btn-danger liquid-btn-compact'}
                        style={{ alignSelf: 'flex-start' }}
                      >
                        GST Amount &amp; Total After GST: {showGstInPdf ? 'ON' : 'OFF'}
                      </button>
                      <span style={{ fontSize: '0.8rem', color: '#6E6E73' }}>
                        {showGstInPdf
                          ? '18% GST Amount & Total After GST will be included in PDF'
                          : '18% GST Amount & Total After GST will be hidden in PDF'}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            </section>
          )}

          {activeViewTab === 'collection' ? (
            <CollectionStatus
              key={activeCycle.id}
              data={excelData}
              commissionType={commissionType}
              commissionRate={commissionRate}
              fixedRate={fixedRate}
              periodOfBilling={periodOfBilling}
              companyName={companyName}
              bankDetails={bankDetails}
              companyPhone={companyPhone}
              companyPAN={companyPAN}
              companyGST={companyGST}
              places={places}
              showGstInPdf={showGstInPdf}
              activeCycle={activeCycle}
              cycles={cycles}
              allTransactions={allCyclesTransactions}
              generatedBills={generatedBills}
              buyerAliasRegistry={buyerAliasRegistry}
              onBuyerAliasRegistryUpdated={(nextReg) => {
                setBuyerAliasRegistry(nextReg);
                saveBuyerAliasRegistryToLocalStorage(nextReg);
              }}
              onCycleTransactionsUpdated={(cid, updatedRows) => {
                if (activeCycleIdRef.current === cid) {
                  setExcelData(updatedRows);
                  applyRowsToLocalDerivedState(updatedRows);
                }
                if (isClient) {
                  saveCycleTransactionsToIdb(cid, updatedRows).catch(() => { });
                }
              }}
            />
          ) : (
            <div className="calculator-split-layout liquid-enter">
              {/* Left Control Rail */}
              <div className="calculator-rail">
                <section className="glass-section-card">
                  <div className="glass-section-title">
                    <span>Excel Data Source</span>
                    <span style={{ fontSize: '11px', color: '#15803D', textTransform: 'none' }}>
                      {excelData.length} rows
                    </span>
                  </div>
                  {activeCycle.isJointView ? (
                    <div style={{ fontSize: '12px', color: '#52525B', lineHeight: 1.5, padding: '0.5rem 0' }}>
                      Joint View combines <strong>April – July 2026</strong> and <strong>August – November 2026</strong>. Switch to an individual cycle above to upload or edit Excel files.
                    </div>
                  ) : (
                    <ExcelImport
                      activeCycle={activeCycle}
                      existingTransactions={excelData}
                      onDataImport={handleDataImport}
                      onMappingExtracted={setBuyerShopLocMap}
                    />
                  )}
                  {loading && <div className="loading">Importing data, please wait...</div>}
                  {error && <div className="error-alert">{error}</div>}
                </section>

                <section className="glass-section-card">
                  <div className="glass-section-title">
                    <span>Calculation Side</span>
                  </div>
                  <div className="liquid-segmented-track" style={{ width: '100%', display: 'grid', gridTemplateColumns: '1fr 1fr' }}>
                    <button
                      type="button"
                      onClick={() => setCalculationSide('miller')}
                      className={`liquid-segmented-btn${calculationSide === 'miller' ? ' active-amber' : ''}`}
                      style={{ justifyContent: 'center' }}
                    >
                      🏭 Miller Side
                    </button>
                    <button
                      type="button"
                      onClick={() => setCalculationSide('buyer')}
                      className={`liquid-segmented-btn${calculationSide === 'buyer' ? ' active' : ''}`}
                      style={{ justifyContent: 'center' }}
                    >
                      🛒 Buyer Side
                    </button>
                  </div>
                </section>

                {/* Executive KPI Stats */}
                {excelData.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
                    <div
                      className="liquid-glass-panel liquid-card"
                      style={{
                        background: '#FFFFFF',
                        border: '1px solid #D2D2D7',
                        borderTop: '3px solid #0284C7',
                        borderRadius: '10px',
                        padding: '0.85rem 1rem',
                        boxShadow: '0 1px 2px rgba(0, 0, 0, 0.04)',
                      }}
                    >
                      <span style={{ fontSize: '10.5px', fontWeight: 700, color: '#0369A1', textTransform: 'uppercase', letterSpacing: '0.05em' }}>📦 Total Quantity</span>
                      <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#1D1D1F', marginTop: '3px', fontVariantNumeric: 'tabular-nums' }}>
                        {totalQuantity.toFixed(2)} <span style={{ fontSize: '12px', fontWeight: 600, color: '#6E6E73' }}>qtl</span>
                      </div>
                      <span style={{ fontSize: '11px', color: '#6E6E73', marginTop: '2px', display: 'block' }}>Sum of item quintals</span>
                    </div>

                    <div
                      className="liquid-glass-panel liquid-card"
                      style={{
                        background: '#FFFFFF',
                        border: '1px solid #D2D2D7',
                        borderTop: '3px solid #15803D',
                        borderRadius: '10px',
                        padding: '0.85rem 1rem',
                        boxShadow: '0 1px 2px rgba(0, 0, 0, 0.04)',
                      }}
                    >
                      <span style={{ fontSize: '10.5px', fontWeight: 700, color: '#15803D', textTransform: 'uppercase', letterSpacing: '0.05em' }}>💰 Total Net Amount</span>
                      <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#15803D', marginTop: '3px', fontVariantNumeric: 'tabular-nums' }}>
                        ₹{totalAmount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </div>
                      <span style={{ fontSize: '11px', color: '#6E6E73', marginTop: '2px', display: 'block' }}>Aggregate turnover value</span>
                    </div>

                    <div
                      className="liquid-glass-panel liquid-card"
                      style={{
                        background: '#FFFFFF',
                        border: '1px solid #D2D2D7',
                        borderTop: '3px solid #B45309',
                        borderRadius: '10px',
                        padding: '0.85rem 1rem',
                        boxShadow: '0 1px 2px rgba(0, 0, 0, 0.04)',
                      }}
                    >
                      <span style={{ fontSize: '10.5px', fontWeight: 700, color: '#B45309', textTransform: 'uppercase', letterSpacing: '0.05em' }}>💵 Total Commission</span>
                      <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#B45309', marginTop: '3px', fontVariantNumeric: 'tabular-nums' }}>
                        ₹{totalCommission.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </div>
                      <span style={{ fontSize: '11px', color: '#6E6E73', marginTop: '2px', display: 'block' }}>Calculated brokerage fee</span>
                    </div>
                  </div>
                )}
              </div>

              {/* Right Main Calculator & Preview Stage */}
              <div className="calculator-stage">
              {excelData.length === 0 ? (
                <div className="glass-section-card" style={{ textAlign: 'center', padding: '2.5rem 1.5rem' }}>
                  <div style={{ fontSize: '15px', fontWeight: 700, color: '#1D1D1F' }}>
                    No transactions loaded in {activeCycle.name}
                  </div>
                  <div style={{ fontSize: '12.5px', color: '#6E6E73', marginTop: '6px' }}>
                    Upload an Excel workbook on the left or switch billing cycles above to view calculations and generate PDFs.
                  </div>
                </div>
              ) : (
                <>
                  <FilterControls
                    millers={millers}
                    buyers={filteredBuyers}
                    places={places}
                    selectedMiller={selectedMiller}
                    selectedBuyer={selectedBuyer}
                    commissionRate={commissionRate}
                    commissionType={commissionType}
                    fixedRate={fixedRate}
                    onMillerChange={handleMillerChange}
                    onBuyerChange={handleBuyerChange}
                    onCommissionRateChange={setCommissionRate}
                    onCommissionTypeChange={setCommissionType}
                    onFixedRateChange={setFixedRate}
                    onBillNumberChange={setUserBillNo}
                    onBillDateChange={setUserBillDate}
                    billNumber={userBillNo}
                    billDate={userBillDate}
                    periodOfBilling={periodOfBilling}
                    onPeriodOfBillingChange={handlePeriodOfBillingChange}
                    shopLocation={selectedShopLocation}
                    onShopLocationChange={setSelectedShopLocation}
                    autoMappedShopLocation={selectedBuyer !== 'all' ? buyerShopLocMap[selectedBuyer.trim()] : undefined}
                    onDateRangeChange={handleDateRangeChange}
                    activeCycle={activeCycle}
                  />

                  <div className="preview-wrapper">
                    {calculationSide === 'miller' ? (
                      <DataPreview
                        data={filteredData}
                        commissionRate={commissionRate}
                        commissionType={commissionType}
                        fixedRate={fixedRate}
                        totalTransactions={filteredData.length}
                        totalQuantity={totalQuantity}
                        totalAmount={totalAmount}
                        totalCommission={totalCommission}
                        selectedMiller={selectedMiller}
                        selectedBuyer={selectedBuyer}
                        companyName={companyName}
                        bankDetails={bankDetails}
                        companyPhone={companyPhone}
                        companyPAN={companyPAN}
                        companyGST={companyGST}
                        millerListForPanel={millerListForPanel}
                        userBillNo={userBillNo}
                        userBillDate={userBillDate}
                        periodOfBilling={periodOfBilling}
                        selectedShopLoc={selectedShopLocation}
                        onPeriodOfBillingChange={setPeriodOfBilling}
                        showQRCode={showQRCode}
                        customQRImage={customQRImage}
                        showGstInPdf={showGstInPdf}
                        activeCycle={activeCycle}
                        generatedBills={generatedBills}
                        onBillGenerated={handleBillGenerated}
                      />
                    ) : (
                      <DataPreviewBuyerSide
                        data={filteredData}
                        buyerListForPanel={buyerListForPanel}
                        commissionRate={commissionRate}
                        commissionType={commissionType}
                        fixedRate={fixedRate}
                        totalTransactions={filteredData.length}
                        totalQuantity={totalQuantity}
                        totalAmount={totalAmount}
                        totalCommission={totalCommission}
                        selectedMiller={selectedMiller}
                        selectedBuyer={selectedBuyer}
                        companyName={companyName}
                        bankDetails={bankDetails}
                        companyPhone={companyPhone}
                        companyPAN={companyPAN}
                        companyGST={companyGST}
                        userBillNo={userBillNo}
                        userBillDate={userBillDate}
                        periodOfBilling={periodOfBilling}
                        selectedShopLoc={selectedShopLocation}
                        onPeriodOfBillingChange={setPeriodOfBilling}
                        showQRCode={showQRCode}
                        customQRImage={customQRImage}
                        showGstInPdf={showGstInPdf}
                        activeCycle={activeCycle}
                        cycles={cycles}
                        allCyclesTransactions={allCyclesTransactions}
                        generatedBills={generatedBills}
                        onBillGenerated={handleBillGenerated}
                      />
                    )}
                  </div>
                </>
              )}
              </div>
            </div>
          )}
        </>
      ) : (
        <div>Loading...</div>
      )}
      </main>
    </div>
  );
}

