'use client';

import React, { useEffect, useMemo, useState } from 'react';
import jsPDF from 'jspdf';
import {
  BankDetails,
  DEFAULT_BANK,
  buildBuyerPDF,
  buildRows,
} from './DataPreviewB';
import {
  BillingCycle,
  GeneratedBillRecord,
  MONTH_NAMES,
  cleanDisplayName,
  encodeFirestoreDocId,
  normalizePartyName,
} from '../lib/billingCycles';
import {
  BilledTxReference,
  BuyerCrossCyclePeriodConfig,
  createZipBlob,
  detectAvailableMonthsAcrossTransactions,
  detectBuyerAvailableDateRange,
  partitionBuyerPeriodTransactions,
} from '../lib/crossCycleMerge';
import {
  BillingPeriodRange,
  BulkBillingConfig,
  PeriodShortcutType,
  computeShortcutPeriod,
  createDefaultBulkBillingConfig,
  formatMonthYearShort,
  loadBulkBillingConfigFromLocalStorage,
  periodsEqual,
  saveBulkBillingConfigToLocalStorage,
  seedInitialBuyerPeriodOverrides,
  suggestNextMonthAfterPaidTill,
} from '../lib/buyerPeriodConfig';
import {
  BuyerDetailState,
  BuyerLedgerEntry,
  buildBuyerPdfFilename,
  getCanonicalTransactionId,
  getPermanentBuyerId,
  recomputeLedgerRunningBalances,
} from '../lib/buyerLedger';
import {
  createBuyerCycleAndBillAtomically,
  fetchAllBuyerBilledTillFromFirestore,
  fetchCollectionEntriesAcrossCycles,
  fetchGeneratedBillsAcrossCycles,
  fetchTransactionsAcrossCycles,
  isFirebaseConfigured,
  loadBulkBillingConfigFromFirestore,
  saveBulkBillingConfigToFirestore,
} from '../lib/firebase';

interface CrossCycleMergeModalProps {
  cycles: BillingCycle[];
  activeCycle: BillingCycle;
  fallbackTransactions: any[];
  commissionType: 'fixed' | 'percentage';
  commissionRate: number;
  fixedRate: number;
  companyName: string;
  bankDetails?: BankDetails;
  companyPhone?: string;
  companyPAN?: string;
  companyGST?: string;
  userBillDate: string;
  showQRCode?: boolean;
  customQRImage?: string | null;
  showGstInPdf?: boolean;
  onClose: () => void;
}

type PeriodFilterMode = 'all' | 'default' | 'custom' | 'out_of_range' | 'already_billed';

export const CrossCycleMergeModal: React.FC<CrossCycleMergeModalProps> = ({
  cycles,
  activeCycle,
  fallbackTransactions,
  commissionType,
  commissionRate,
  fixedRate,
  companyName,
  bankDetails,
  companyPhone,
  companyPAN,
  companyGST,
  userBillDate,
  showQRCode = false,
  customQRImage,
  showGstInPdf = true,
  onClose,
}) => {
  const [loading, setLoading] = useState(true);
  const [allTransactions, setAllTransactions] = useState<any[]>(fallbackTransactions);
  const [billedTxMap, setBilledTxMap] = useState<Map<string, BilledTxReference>>(new Map());
  const [paidTillByBuyerId, setPaidTillByBuyerId] = useState<Record<string, string>>({});
  const [billedTillByBuyerId, setBilledTillByBuyerId] = useState<Record<string, string>>({});
  const [prevOutstandingByBuyerId, setPrevOutstandingByBuyerId] = useState<Record<string, number>>({});

  const [bulkConfig, setBulkConfig] = useState<BulkBillingConfig>(() =>
    loadBulkBillingConfigFromLocalStorage()
  );

  const [commonFromMonth, setCommonFromMonth] = useState<number>(bulkConfig.defaultPeriod.fromMonth);
  const [commonFromYear, setCommonFromYear] = useState<number>(bulkConfig.defaultPeriod.fromYear);
  const [commonToMonth, setCommonToMonth] = useState<number>(bulkConfig.defaultPeriod.toMonth);
  const [commonToYear, setCommonToYear] = useState<number>(bulkConfig.defaultPeriod.toYear);
  const [selectedQuickMonths, setSelectedQuickMonths] = useState<string[]>([]);

  const [searchTerm, setSearchTerm] = useState('');
  const [periodFilter, setPeriodFilter] = useState<PeriodFilterMode>('all');
  const [showReviewPanel, setShowReviewPanel] = useState(false);

  const [operationMode, setOperationMode] = useState<'unbilled_only' | 'combined_statement'>('unbilled_only');
  const [finalizeNewBills, setFinalizeNewBills] = useState(false);

  const [buyerConfigs, setBuyerConfigs] = useState<BuyerCrossCyclePeriodConfig[]>([]);
  const [busyMessage, setBusyMessage] = useState('');
  const [previewPdfUrl, setPreviewPdfUrl] = useState<string | null>(null);
  const [previewTitle, setPreviewTitle] = useState('Combined Brokerage PDF Preview');

  useEffect(() => {
    return () => {
      if (previewPdfUrl) URL.revokeObjectURL(previewPdfUrl);
    };
  }, [previewPdfUrl]);

  // Persist bulkConfig to localStorage & Firestore
  const persistBulkConfig = (next: BulkBillingConfig) => {
    setBulkConfig(next);
    saveBulkBillingConfigToLocalStorage(next);
    if (isFirebaseConfigured()) {
      void saveBulkBillingConfigToFirestore(next);
    }
  };

  // Fetch transactions, finalized bills, collection Paid Till, and Billed Till across all cycles
  useEffect(() => {
    let cancelled = false;
    const cycleIds = cycles.map((c) => c.id);

    const loadCrossCycleData = async () => {
      setLoading(true);
      let txs = fallbackTransactions;
      let remoteBills: Record<string, GeneratedBillRecord> = {};
      let paidMap: Record<string, string> = {};
      let histEntries: Array<{ buyer: string; paidTillMonth?: string }> = [];
      let billedTillMap: Record<string, string> = {};
      let remoteConfig: BulkBillingConfig | null = null;

      if (isFirebaseConfigured() && cycleIds.length > 0) {
        const [fetchedTxs, fetchedBills, collectionData, fetchedBilledTill, fetchedCfg] =
          await Promise.all([
            fetchTransactionsAcrossCycles(cycleIds),
            fetchGeneratedBillsAcrossCycles(cycleIds),
            fetchCollectionEntriesAcrossCycles(cycleIds),
            fetchAllBuyerBilledTillFromFirestore(),
            loadBulkBillingConfigFromFirestore(),
          ]);

        if (fetchedTxs.length > 0) txs = fetchedTxs;
        remoteBills = fetchedBills;
        paidMap = collectionData.paidTillByBuyerId;
        histEntries = collectionData.historicalEntries;
        billedTillMap = fetchedBilledTill;
        remoteConfig = fetchedCfg;
      }

      if (cancelled) return;

      // Merge remote config with localStorage & idempotently seed 7 initial exceptions
      const baseConfig = remoteConfig || loadBulkBillingConfigFromLocalStorage() || createDefaultBulkBillingConfig();
      const { config: seededConfig, changed } = seedInitialBuyerPeriodOverrides(baseConfig, histEntries);
      if (changed || remoteConfig) {
        setBulkConfig(seededConfig);
        saveBulkBillingConfigToLocalStorage(seededConfig);
        if (changed && isFirebaseConfigured()) {
          void saveBulkBillingConfigToFirestore(seededConfig);
        }
      }

      setCommonFromMonth(seededConfig.defaultPeriod.fromMonth);
      setCommonFromYear(seededConfig.defaultPeriod.fromYear);
      setCommonToMonth(seededConfig.defaultPeriod.toMonth);
      setCommonToYear(seededConfig.defaultPeriod.toYear);

      // Build map of canonical txId -> BilledTxReference & read buyer local cache for Billed Till / Outstanding
      const map = new Map<string, BilledTxReference>();
      const outstandingMap: Record<string, number> = {};
      const localBilledTill: Record<string, string> = { ...billedTillMap };

      if (typeof window !== 'undefined') {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (!k || !k.startsWith('brokerage_v2_buyer_')) continue;
          try {
            const raw = localStorage.getItem(k);
            if (!raw) continue;
            const bState = JSON.parse(raw) as BuyerDetailState;
            if (bState.billedTill && !localBilledTill[bState.buyerId]) {
              localBilledTill[bState.buyerId] = bState.billedTill;
            }
            if (Array.isArray(bState.ledger) && bState.ledger.length > 0) {
              const ordered = recomputeLedgerRunningBalances(bState.ledger);
              const last = ordered[ordered.length - 1];
              if (last) outstandingMap[bState.buyerId] = last.runningBalance;
            }
            (bState.cycles || []).forEach((c) => {
              if (c.billingStatus !== 'Billed') return;
              (c.transactionIds || []).forEach((txId) => {
                if (!map.has(txId)) {
                  map.set(txId, {
                    billId: c.billId || c.id,
                    billNo: c.billNo ?? '-',
                    periodOfBilling: c.periodLabel,
                  });
                }
              });
            });
          } catch {}
        }
      }

      Object.values(remoteBills).forEach((b) => {
        if (b.side !== 'buyer') return;
        txs.forEach((row, idx) => {
          const rowBuyer = normalizePartyName(row['BUYER NAME'] || row['BUYER']);
          if (rowBuyer !== b.normalizedPartyKey) return;
          const txId = getCanonicalTransactionId(row, idx);
          if (!map.has(txId)) {
            map.set(txId, {
              billId: b.id,
              billNo: b.billNo,
              periodOfBilling: b.periodOfBilling,
            });
          }
        });
      });

      const uniqueBuyers = Array.from(
        new Set(
          txs
            .map((r) => cleanDisplayName(r['BUYER NAME'] || r['BUYER'] || r['BUYER NAMER'] || r.buyer || ''))
            .filter(Boolean)
        )
      ).sort((a, b) => a.localeCompare(b));

      setAllTransactions(txs);
      setBilledTxMap(map);
      setPaidTillByBuyerId(paidMap);
      setBilledTillByBuyerId(localBilledTill);
      setPrevOutstandingByBuyerId(outstandingMap);
      setBuyerConfigs(
        uniqueBuyers.map((buyer) => {
          const bId = getPermanentBuyerId(buyer);
          const ov = seededConfig.overrides[bId];
          const p = ov || seededConfig.defaultPeriod;
          return {
            buyer,
            selected: true,
            fromMonth: p.fromMonth,
            fromYear: p.fromYear,
            toMonth: p.toMonth,
            toYear: p.toYear,
          };
        })
      );
      setLoading(false);
    };

    loadCrossCycleData();
    return () => {
      cancelled = true;
    };
  }, [cycles, activeCycle.id]);

  const availableMonths = useMemo(
    () => detectAvailableMonthsAcrossTransactions(allTransactions),
    [allTransactions]
  );

  const globalDateRange = useMemo(
    () => detectBuyerAvailableDateRange(allTransactions),
    [allTransactions]
  );

  const yearsList = useMemo(() => {
    const set = new Set<number>([
      bulkConfig.defaultPeriod.fromYear,
      bulkConfig.defaultPeriod.toYear,
      2025,
      2026,
      2027,
    ]);
    availableMonths.forEach((m) => {
      const y = parseInt(m.split(' ')[1], 10);
      if (!isNaN(y)) set.add(y);
    });
    return Array.from(set).sort();
  }, [availableMonths, bulkConfig.defaultPeriod]);

  const buyerPartitions = useMemo(() => {
    return buyerConfigs.map((cfg) => {
      const buyerId = getPermanentBuyerId(cfg.buyer);
      const hasOverride = Boolean(bulkConfig.overrides[buyerId]);
      const isCustom = hasOverride && !periodsEqual(cfg, bulkConfig.defaultPeriod);
      const paidTill = paidTillByBuyerId[buyerId] || '';
      const billedTill = billedTillByBuyerId[buyerId] || '';
      const suggestedStart = suggestNextMonthAfterPaidTill(paidTill);
      const part = partitionBuyerPeriodTransactions({
        allTransactions,
        buyerName: cfg.buyer,
        fromMonth: cfg.fromMonth,
        fromYear: cfg.fromYear,
        toMonth: cfg.toMonth,
        toYear: cfg.toYear,
        billedTxMap,
        commissionType,
        commissionRate,
        fixedRate,
      });
      return {
        cfg,
        buyerId,
        isCustom,
        paidTill,
        billedTill,
        suggestedStart,
        part,
      };
    });
  }, [
    buyerConfigs,
    bulkConfig.overrides,
    bulkConfig.defaultPeriod,
    paidTillByBuyerId,
    billedTillByBuyerId,
    allTransactions,
    billedTxMap,
    commissionType,
    commissionRate,
    fixedRate,
  ]);

  const filteredBuyerPartitions = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return buyerPartitions.filter((item) => {
      if (q && !item.cfg.buyer.toLowerCase().includes(q)) return false;
      if (periodFilter === 'default' && item.isCustom) return false;
      if (periodFilter === 'custom' && !item.isCustom) return false;
      if (periodFilter === 'out_of_range' && !item.part.outOfRangeWarning) return false;
      if (periodFilter === 'already_billed' && item.part.alreadyBilledRows.length === 0) return false;
      return true;
    });
  }, [buyerPartitions, searchTerm, periodFilter]);

  const selectedEntries = useMemo(
    () =>
      buyerPartitions.filter(({ cfg, part }) => {
        if (!cfg.selected) return false;
        const rows =
          operationMode === 'unbilled_only'
            ? part.unbilledRows
            : [...part.unbilledRows, ...part.alreadyBilledRows.map((x) => x.row)];
        return rows.length > 0;
      }),
    [buyerPartitions, operationMode]
  );

  // Update a single buyer's period & persist override
  const updateSingleBuyerPeriod = (buyerName: string, nextRange: BillingPeriodRange) => {
    const buyerId = getPermanentBuyerId(buyerName);
    setBuyerConfigs((prev) =>
      prev.map((b) => (b.buyer === buyerName ? { ...b, ...nextRange } : b))
    );
    const nextOverrides = { ...bulkConfig.overrides };
    if (periodsEqual(nextRange, bulkConfig.defaultPeriod)) {
      delete nextOverrides[buyerId];
    } else {
      nextOverrides[buyerId] = {
        buyerId,
        buyerName,
        ...nextRange,
        updatedAt: new Date().toISOString(),
      };
    }
    persistBulkConfig({
      ...bulkConfig,
      overrides: nextOverrides,
      updatedAt: new Date().toISOString(),
    });
  };

  // Apply Common Period to all selected buyers
  const applyCommonPeriodToSelected = () => {
    const targetRange: BillingPeriodRange = {
      fromMonth: commonFromMonth,
      fromYear: commonFromYear,
      toMonth: commonToMonth,
      toYear: commonToYear,
    };
    const nextOverrides = { ...bulkConfig.overrides };
    setBuyerConfigs((prev) =>
      prev.map((cfg) => {
        if (!cfg.selected) return cfg;
        const buyerId = getPermanentBuyerId(cfg.buyer);
        if (periodsEqual(targetRange, bulkConfig.defaultPeriod)) {
          delete nextOverrides[buyerId];
        } else {
          nextOverrides[buyerId] = {
            buyerId,
            buyerName: cfg.buyer,
            ...targetRange,
            updatedAt: new Date().toISOString(),
          };
        }
        return { ...cfg, ...targetRange };
      })
    );
    persistBulkConfig({
      ...bulkConfig,
      overrides: nextOverrides,
      updatedAt: new Date().toISOString(),
    });
    setBusyMessage(
      `Applied ${formatMonthYearShort(targetRange.fromMonth, targetRange.fromYear)} – ${formatMonthYearShort(
        targetRange.toMonth,
        targetRange.toYear
      )} to selected buyers.`
    );
  };

  // Save Common Period as the new Global Default and apply to all non-custom buyers
  const saveAsGlobalDefault = () => {
    const nextDefault: BillingPeriodRange = {
      fromMonth: commonFromMonth,
      fromYear: commonFromYear,
      toMonth: commonToMonth,
      toYear: commonToYear,
    };
    setBuyerConfigs((prev) =>
      prev.map((cfg) => {
        const buyerId = getPermanentBuyerId(cfg.buyer);
        if (bulkConfig.overrides[buyerId]) return cfg;
        return { ...cfg, ...nextDefault };
      })
    );
    persistBulkConfig({
      ...bulkConfig,
      defaultPeriod: nextDefault,
      updatedAt: new Date().toISOString(),
    });
    setBusyMessage(
      `Saved ${formatMonthYearShort(nextDefault.fromMonth, nextDefault.fromYear)} – ${formatMonthYearShort(
        nextDefault.toMonth,
        nextDefault.toYear
      )} as global default period.`
    );
  };

  // Reset selected buyers' overrides back to Global Default
  const resetSelectedToDefault = () => {
    const nextOverrides = { ...bulkConfig.overrides };
    let resetCount = 0;
    setBuyerConfigs((prev) =>
      prev.map((cfg) => {
        if (!cfg.selected) return cfg;
        const buyerId = getPermanentBuyerId(cfg.buyer);
        if (nextOverrides[buyerId]) {
          delete nextOverrides[buyerId];
          resetCount++;
        }
        return { ...cfg, ...bulkConfig.defaultPeriod };
      })
    );
    persistBulkConfig({
      ...bulkConfig,
      overrides: nextOverrides,
      updatedAt: new Date().toISOString(),
    });
    setBusyMessage(`Reset ${resetCount} buyer override(s) to default (${formatMonthYearShort(bulkConfig.defaultPeriod.fromMonth, bulkConfig.defaultPeriod.fromYear)} – ${formatMonthYearShort(bulkConfig.defaultPeriod.toMonth, bulkConfig.defaultPeriod.toYear)}).`);
  };

  // Apply optional shortcut (3m, 4m, 6m, 12m, till_latest)
  const applyPeriodShortcut = (shortcut: PeriodShortcutType) => {
    const latest = globalDateRange.hasTransactions
      ? { month: globalDateRange.maxMonth, year: globalDateRange.maxYear }
      : null;
    const next = computeShortcutPeriod(
      shortcut,
      {
        fromMonth: commonFromMonth,
        fromYear: commonFromYear,
        toMonth: commonToMonth,
        toYear: commonToYear,
      },
      latest
    );
    setCommonFromMonth(next.fromMonth);
    setCommonFromYear(next.fromYear);
    setCommonToMonth(next.toMonth);
    setCommonToYear(next.toYear);
  };

  const applyQuickMonths = (months: string[]) => {
    setSelectedQuickMonths(months);
    if (months.length === 0) return;
    const parseLabel = (lbl: string) => {
      const [monStr, yrStr] = lbl.split(' ');
      const mIdx = MONTH_NAMES.findIndex((m) => m.slice(0, 3).toLowerCase() === monStr.toLowerCase());
      return { month: mIdx + 1, year: parseInt(yrStr, 10) };
    };
    const parsed = months.map(parseLabel).sort((a, b) => a.year * 12 + a.month - (b.year * 12 + b.month));
    const first = parsed[0];
    const last = parsed[parsed.length - 1];
    setCommonFromMonth(first.month);
    setCommonFromYear(first.year);
    setCommonToMonth(last.month);
    setCommonToYear(last.year);
  };

  const buildBuyerBillPdfDoc = async (
    entry: (typeof selectedEntries)[number],
    billNo: number | string,
    existingDoc?: jsPDF
  ): Promise<jsPDF> => {
    const { part } = entry;
    const rows =
      operationMode === 'unbilled_only'
        ? part.unbilledRows
        : [...part.unbilledRows, ...part.alreadyBilledRows.map((x) => x.row)];
    const builtRows = buildRows(rows, commissionType, commissionRate, fixedRate);
    const qty = operationMode === 'unbilled_only' ? part.unbilledQty : part.totalQty;
    const comm = operationMode === 'unbilled_only' ? part.unbilledBrokerage : part.totalBrokerage;

    return buildBuyerPDF({
      companyHeader: companyName,
      billNo,
      billDate: userBillDate,
      periodOfBilling: part.periodLabel,
      buyerName: part.buyer,
      shopLoc: part.shopLoc,
      rows: builtRows,
      totalQuantity: qty,
      totalCommission: comm,
      bank: bankDetails ?? DEFAULT_BANK,
      companyPhone,
      companyPAN,
      companyGST,
      showQRCode,
      customQRImage,
      showGstInPdf,
      existingDoc,
    });
  };

  const maybeFinalizeNewBillForBuyer = async (
    entry: (typeof selectedEntries)[number],
    billNo: number
  ) => {
    if (!finalizeNewBills || operationMode !== 'unbilled_only' || entry.part.unbilledRows.length === 0) {
      return;
    }
    const { cfg, part } = entry;
    const buyerId = getPermanentBuyerId(part.buyer);
    const startDate = `${cfg.fromYear}-${String(cfg.fromMonth).padStart(2, '0')}-01`;
    const endDay = new Date(cfg.toYear, cfg.toMonth, 0).getDate();
    const endDate = `${cfg.toYear}-${String(cfg.toMonth).padStart(2, '0')}-${String(endDay).padStart(2, '0')}`;
    const cycleId = `bcycle_${startDate}_${endDate}`;
    const billId = `buyer_${encodeFirestoreDocId(normalizePartyName(part.buyer))}_${cycleId}`;
    const nowIso = new Date().toISOString();
    const builtRows = buildRows(part.unbilledRows, commissionType, commissionRate, fixedRate);
    const gstAmount = showGstInPdf ? Math.round(part.unbilledBrokerage * 0.18 * 100) / 100 : 0;
    const totalPayable = Math.round((part.unbilledBrokerage + gstAmount) * 100) / 100;

    const ledgerEntry: BuyerLedgerEntry = {
      id: `led_bill_${billId}`,
      buyerId,
      buyerName: part.buyer,
      billingCycleId: cycleId,
      billId,
      billNo,
      entryDate: userBillDate,
      recordedAt: nowIso,
      entryType: 'bill_generated',
      particulars: `Brokerage Bill #${billNo} (${part.periodLabel})`,
      debit: totalPayable,
      credit: 0,
      paymentMode: 'CASH',
      runningBalance: 0,
      remarks: `${part.unbilledRows.length} txns (Cross-cycle)`,
      idempotencyKey: `led_bill_${billId}`,
    };

    const newCycle = {
      id: cycleId,
      buyerId,
      buyerName: part.buyer,
      frequency: 'custom' as const,
      periodLabel: part.periodLabel,
      shortLabel: part.shortLabel,
      startDate,
      endDate,
      transactionIds: part.unbilledRows.map((r, i) => getCanonicalTransactionId(r, i)),
      commissionType,
      commissionRate,
      fixedRate,
      isGst: showGstInPdf,
      billId,
      billNo,
      totalQuantity: part.unbilledQty,
      totalAmount: 0,
      brokerageAmount: part.unbilledBrokerage,
      gstAmount,
      totalPayable,
      receivedAmount: 0,
      outstandingBalance: totalPayable,
      billingStatus: 'Billed' as const,
      paymentStatus: 'Unpaid' as const,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastPaymentAt: null,
    };

    const newBill: GeneratedBillRecord = {
      id: billId,
      cycleId,
      side: 'buyer',
      partyName: part.buyer,
      normalizedPartyKey: normalizePartyName(part.buyer),
      billNo,
      billDate: userBillDate,
      periodOfBilling: part.periodLabel,
      shopLoc: part.shopLoc,
      totalQuantity: part.unbilledQty,
      totalAmount: 0,
      totalCommission: part.unbilledBrokerage,
      gstAmount,
      totalAfterGst: totalPayable,
      showGstInPdf,
      commissionType,
      commissionRate,
      fixedRate,
      generatedAt: nowIso,
      downloadCount: 1,
      rowsSnapshot: builtRows.map((r) => ({ ...r, buyer: r.buyer || part.buyer, miller: r.miller || '' })),
    };

    if (typeof window !== 'undefined') {
      const lsKey = `brokerage_v2_buyer_${buyerId}`;
      try {
        const raw = localStorage.getItem(lsKey);
        const state: BuyerDetailState = raw
          ? JSON.parse(raw)
          : {
              buyerId,
              buyerName: part.buyer,
              cycles: [],
              ledger: [],
              payments: [],
              bills: {},
              timestamps: { createdAt: nowIso, updatedAt: nowIso, lastPaymentAt: null },
            };
        if (!state.ledger.some((e) => e.id === ledgerEntry.id)) {
          state.cycles = [...state.cycles, newCycle];
          state.bills[billId] = newBill;
          state.ledger = recomputeLedgerRunningBalances([...state.ledger, ledgerEntry]);
          localStorage.setItem(lsKey, JSON.stringify(state));
        }
      } catch {}
    }

    if (isFirebaseConfigured()) {
      await createBuyerCycleAndBillAtomically(buyerId, part.buyer, newCycle, newBill, ledgerEntry);
    }
  };

  const handlePreviewSingleBuyer = async (entry: (typeof buyerPartitions)[number], billNo: number) => {
    const rows =
      operationMode === 'unbilled_only'
        ? entry.part.unbilledRows
        : [...entry.part.unbilledRows, ...entry.part.alreadyBilledRows.map((x) => x.row)];
    if (rows.length === 0) {
      setBusyMessage(`No matching rows for ${entry.cfg.buyer} in ${entry.part.periodLabel}.`);
      return;
    }
    const doc = await buildBuyerBillPdfDoc(entry, billNo);
    const blob = doc.output('blob');
    const url = URL.createObjectURL(blob);
    if (previewPdfUrl) URL.revokeObjectURL(previewPdfUrl);
    setPreviewTitle(`${entry.cfg.buyer} — ${entry.part.periodLabel} (Preview Only)`);
    setPreviewPdfUrl(url);
  };

  const handleGenerateIndividual = async () => {
    if (selectedEntries.length === 0) return;
    setBusyMessage(`Generating ${selectedEntries.length} individual PDFs...`);
    for (let i = 0; i < selectedEntries.length; i++) {
      const entry = selectedEntries[i];
      const billNo = i + 1;
      const doc = await buildBuyerBillPdfDoc(entry, billNo);
      doc.save(buildBuyerPdfFilename(billNo, entry.part.buyer, entry.part.shortLabel));
      await maybeFinalizeNewBillForBuyer(entry, billNo);
      await new Promise((r) => setTimeout(r, 150));
    }
    setBusyMessage(`Generated ${selectedEntries.length} individual PDFs.`);
  };

  const buildCombinedDoc = async (allowFinalize: boolean): Promise<jsPDF | null> => {
    if (selectedEntries.length === 0) return null;
    let combinedDoc: jsPDF | undefined;
    for (let i = 0; i < selectedEntries.length; i++) {
      const entry = selectedEntries[i];
      const billNo = i + 1;
      combinedDoc = await buildBuyerBillPdfDoc(entry, billNo, combinedDoc);
      if (allowFinalize) {
        await maybeFinalizeNewBillForBuyer(entry, billNo);
      }
    }
    return combinedDoc || null;
  };

  const handleDownloadMerged = async () => {
    setBusyMessage('Building merged PDF...');
    const doc = await buildCombinedDoc(true);
    if (!doc) return;
    doc.save(`Merged_Brokerage_Bills_${selectedEntries.length}_Buyers.pdf`);
    setBusyMessage(`Downloaded merged PDF (${selectedEntries.length} buyers).`);
  };

  const handlePreviewCombined = async () => {
    setBusyMessage('Preparing preview...');
    const doc = await buildCombinedDoc(false);
    if (!doc) return;
    const blob = doc.output('blob');
    const url = URL.createObjectURL(blob);
    if (previewPdfUrl) URL.revokeObjectURL(previewPdfUrl);
    setPreviewTitle(`Combined Brokerage PDF Preview (${selectedEntries.length} Buyers)`);
    setPreviewPdfUrl(url);
    setBusyMessage('');
  };

  const handlePrintCombined = async () => {
    setBusyMessage('Preparing print...');
    const doc = await buildCombinedDoc(false);
    if (!doc) return;
    const blob = doc.output('blob');
    const url = URL.createObjectURL(blob);
    const win = window.open(url, '_blank');
    if (win) {
      win.onload = () => {
        win.print();
      };
    }
    setBusyMessage('Opened combined PDF for printing (read-only, no duplicate charges).');
  };

  const handleDownloadZip = async () => {
    if (selectedEntries.length === 0) return;
    setBusyMessage(`Packaging ${selectedEntries.length} PDFs into ZIP...`);
    const files: Array<{ name: string; data: Uint8Array }> = [];
    for (let i = 0; i < selectedEntries.length; i++) {
      const entry = selectedEntries[i];
      const billNo = i + 1;
      const doc = await buildBuyerBillPdfDoc(entry, billNo);
      const buf = doc.output('arraybuffer');
      files.push({
        name: buildBuyerPdfFilename(billNo, entry.part.buyer, entry.part.shortLabel),
        data: new Uint8Array(buf),
      });
      await maybeFinalizeNewBillForBuyer(entry, billNo);
    }
    const zipBlob = createZipBlob(files);
    const url = URL.createObjectURL(zipBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Brokerage_Bills_${files.length}_Buyers.zip`;
    a.click();
    URL.revokeObjectURL(url);
    setBusyMessage(`Downloaded ZIP with ${files.length} PDFs.`);
  };

  const customCount = buyerPartitions.filter((b) => b.isCustom).length;
  const reviewTotals = useMemo(() => {
    return selectedEntries.reduce(
      (acc, { part }) => {
        const qty = operationMode === 'unbilled_only' ? part.unbilledQty : part.totalQty;
        const comm = operationMode === 'unbilled_only' ? part.unbilledBrokerage : part.totalBrokerage;
        const gst = showGstInPdf ? Math.round(comm * 0.18 * 100) / 100 : 0;
        acc.qty += qty;
        acc.comm += comm;
        acc.gst += gst;
        acc.payable += comm + gst;
        acc.billedOverlap += part.alreadyBilledRows.length;
        return acc;
      },
      { qty: 0, comm: 0, gst: 0, payable: 0, billedOverlap: 0 }
    );
  }, [selectedEntries, operationMode, showGstInPdf]);

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1400,
        background: 'rgba(2, 6, 23, 0.85)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '1rem',
      }}
    >
      <div
        style={{
          background: '#0f172a',
          border: '1px solid rgba(59, 130, 246, 0.45)',
          borderRadius: '12px',
          width: '100%',
          maxWidth: '1280px',
          maxHeight: '94vh',
          display: 'flex',
          flexDirection: 'column',
          color: '#f8fafc',
          fontSize: '12.5px',
          overflow: 'hidden',
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: '0.85rem 1.25rem',
            background: '#1e293b',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            borderBottom: '1px solid #334155',
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 700 }}>
              🔀 Flexible Buyer-Wise Billing Periods &amp; Bulk Brokerage Printing
            </h3>
            <span style={{ fontSize: '11.5px', color: '#94a3b8' }}>
              Default: <strong>{formatMonthYearShort(bulkConfig.defaultPeriod.fromMonth, bulkConfig.defaultPeriod.fromYear)} – {formatMonthYearShort(bulkConfig.defaultPeriod.toMonth, bulkConfig.defaultPeriod.toYear)}</strong>
              {' '}· {buyerConfigs.length} buyers ({customCount} custom overrides) · {allTransactions.length} deduplicated txns across {cycles.length} cycles
            </span>
          </div>
          <div style={{ display: 'flex', gap: '8px' }}>
            <button
              type="button"
              onClick={() => setShowReviewPanel((v) => !v)}
              style={{
                padding: '6px 12px',
                borderRadius: '6px',
                background: showReviewPanel ? '#d97706' : '#334155',
                color: '#fff',
                border: 'none',
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              {showReviewPanel ? '← Back to Period Table' : `📋 Review Calculation (${selectedEntries.length})`}
            </button>
            <button
              type="button"
              onClick={onClose}
              style={{
                padding: '6px 12px',
                borderRadius: '6px',
                background: '#475569',
                color: '#fff',
                border: 'none',
                cursor: 'pointer',
              }}
            >
              ✕ Close
            </button>
          </div>
        </div>

        {/* Controls */}
        <div
          style={{
            padding: '0.75rem 1.25rem',
            background: '#111827',
            borderBottom: '1px solid #334155',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.55rem',
          }}
        >
          {/* Row 1: Common Period + Shortcuts + Save Default */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem', alignItems: 'center' }}>
              <span style={{ color: '#93c5fd', fontWeight: 600 }}>Common / Default Period:</span>
              <select value={commonFromMonth} onChange={(e) => setCommonFromMonth(Number(e.target.value))} style={{ padding: '4px', background: '#1e293b', color: '#fff', border: '1px solid #334155', borderRadius: '5px' }}>
                {MONTH_NAMES.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
              </select>
              <select value={commonFromYear} onChange={(e) => setCommonFromYear(Number(e.target.value))} style={{ padding: '4px', background: '#1e293b', color: '#fff', border: '1px solid #334155', borderRadius: '5px' }}>
                {yearsList.map((y) => <option key={y} value={y}>{y}</option>)}
              </select>
              <span>to</span>
              <select value={commonToMonth} onChange={(e) => setCommonToMonth(Number(e.target.value))} style={{ padding: '4px', background: '#1e293b', color: '#fff', border: '1px solid #334155', borderRadius: '5px' }}>
                {MONTH_NAMES.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
              </select>
              <select value={commonToYear} onChange={(e) => setCommonToYear(Number(e.target.value))} style={{ padding: '4px', background: '#1e293b', color: '#fff', border: '1px solid #334155', borderRadius: '5px' }}>
                {yearsList.map((y) => <option key={y} value={y}>{y}</option>)}
              </select>
              <button type="button" onClick={applyCommonPeriodToSelected} style={{ padding: '5px 10px', borderRadius: '5px', background: '#2563eb', color: '#fff', border: 'none', fontWeight: 700, cursor: 'pointer' }}>
                Apply to Selected
              </button>
              <button type="button" onClick={saveAsGlobalDefault} style={{ padding: '5px 10px', borderRadius: '5px', background: '#0f766e', color: '#fff', border: 'none', fontWeight: 600, cursor: 'pointer' }} title="Save this period as the editable global default for future brokerage generation">
                Set as Default
              </button>
              <button type="button" onClick={resetSelectedToDefault} style={{ padding: '5px 10px', borderRadius: '5px', background: '#334155', color: '#e2e8f0', border: 'none', fontWeight: 600, cursor: 'pointer' }}>
                Reset Selected to Default
              </button>
            </div>

            {/* Optional Period Shortcuts */}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', alignItems: 'center' }}>
              <span style={{ color: '#94a3b8', fontSize: '11px' }}>Shortcuts:</span>
              {(
                [
                  ['3m', '3 Mo'],
                  ['4m', '4 Mo'],
                  ['6m', '6 Mo'],
                  ['12m', '12 Mo'],
                  ['till_latest', 'Till Latest'],
                ] as Array<[PeriodShortcutType, string]>
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => applyPeriodShortcut(key)}
                  style={{
                    padding: '3px 8px',
                    borderRadius: '4px',
                    background: '#1e293b',
                    color: '#93c5fd',
                    border: '1px solid #334155',
                    fontSize: '11px',
                    cursor: 'pointer',
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* Row 2: Search + Filter + Quick Months + Operation Mode */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.6rem', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem', alignItems: 'center' }}>
              <input
                type="text"
                placeholder="Search buyer..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                style={{ padding: '4px 8px', borderRadius: '5px', background: '#1e293b', color: '#fff', border: '1px solid #334155', width: '170px' }}
              />
              <select
                value={periodFilter}
                onChange={(e) => setPeriodFilter(e.target.value as PeriodFilterMode)}
                style={{ padding: '4px 8px', borderRadius: '5px', background: '#1e293b', color: '#fff', border: '1px solid #334155' }}
              >
                <option value="all">All Buyers ({buyerPartitions.length})</option>
                <option value="default">Default Period ({buyerPartitions.length - customCount})</option>
                <option value="custom">Custom Period ({customCount})</option>
                <option value="out_of_range">Out-of-Range Warnings</option>
                <option value="already_billed">Has Previously Billed</option>
              </select>
              <button
                type="button"
                onClick={() => setBuyerConfigs((prev) => prev.map((b) => ({ ...b, selected: true })))}
                style={{ padding: '4px 8px', borderRadius: '4px', background: '#1e293b', color: '#93c5fd', border: '1px solid #334155', cursor: 'pointer', fontSize: '11px' }}
              >
                Select All
              </button>
              <button
                type="button"
                onClick={() => setBuyerConfigs((prev) => prev.map((b) => ({ ...b, selected: false })))}
                style={{ padding: '4px 8px', borderRadius: '4px', background: '#1e293b', color: '#cbd5e1', border: '1px solid #334155', cursor: 'pointer', fontSize: '11px' }}
              >
                Deselect All
              </button>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', alignItems: 'center' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                <input type="radio" checked={operationMode === 'unbilled_only'} onChange={() => setOperationMode('unbilled_only')} />
                New Bill (Exclude Billed)
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                <input type="radio" checked={operationMode === 'combined_statement'} onChange={() => { setOperationMode('combined_statement'); setFinalizeNewBills(false); }} />
                Combined Statement / Reprint
              </label>
              {operationMode === 'unbilled_only' && (
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer', color: '#fbbf24' }}>
                  <input type="checkbox" checked={finalizeNewBills} onChange={(e) => setFinalizeNewBills(e.target.checked)} />
                  Finalize &amp; Post to Ledger
                </label>
              )}
            </div>
          </div>

          {/* Quick Month Checkboxes */}
          {availableMonths.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', alignItems: 'center', fontSize: '11px' }}>
              <span style={{ color: '#94a3b8' }}>Available Months:</span>
              {availableMonths.map((m) => {
                const checked = selectedQuickMonths.includes(m);
                return (
                  <label key={m} style={{ display: 'inline-flex', alignItems: 'center', gap: '3px', background: checked ? 'rgba(59,130,246,0.28)' : '#1e293b', padding: '2px 7px', borderRadius: '4px', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => {
                        const next = e.target.checked
                          ? [...selectedQuickMonths, m]
                          : selectedQuickMonths.filter((x) => x !== m);
                        applyQuickMonths(next);
                      }}
                    />
                    {m}
                  </label>
                );
              })}
            </div>
          )}
        </div>

        {/* Body: Either Review Panel or Buyer Selection Table */}
        <div style={{ flex: 1, overflowY: 'auto', padding: '0.75rem 1.25rem' }}>
          {loading ? (
            <div>Loading cross-cycle transactions, Paid Till &amp; Billed Till from Firestore...</div>
          ) : showReviewPanel ? (
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.65rem' }}>
                <h4 style={{ margin: 0, color: '#fbbf24' }}>
                  Brokerage Calculation Review — {selectedEntries.length} Selected Buyer(s)
                </h4>
                <span style={{ fontSize: '11.5px', color: '#94a3b8' }}>
                  Total Qty: <strong>{reviewTotals.qty.toFixed(2)}</strong> · Brokerage: <strong>₹{reviewTotals.comm.toFixed(2)}</strong> · GST: <strong>₹{reviewTotals.gst.toFixed(2)}</strong> · Total Payable: <strong style={{ color: '#34d399' }}>₹{reviewTotals.payable.toFixed(2)}</strong>
                  {reviewTotals.billedOverlap > 0 && (
                    <span style={{ color: '#fbbf24', marginLeft: '10px' }}>
                      ⚠ {reviewTotals.billedOverlap} previously billed txns detected
                    </span>
                  )}
                </span>
              </div>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                <thead>
                  <tr style={{ background: '#1e293b', color: '#94a3b8', textAlign: 'left' }}>
                    <th style={{ padding: '6px' }}>Buyer Name</th>
                    <th style={{ padding: '6px' }}>Selected Period</th>
                    <th style={{ padding: '6px', textAlign: 'right' }}>Total Qty</th>
                    <th style={{ padding: '6px', textAlign: 'right' }}>Brokerage</th>
                    <th style={{ padding: '6px', textAlign: 'right' }}>GST (18%)</th>
                    <th style={{ padding: '6px', textAlign: 'right' }}>Total Payable</th>
                    <th style={{ padding: '6px', textAlign: 'right' }}>Prev Outstanding</th>
                    <th style={{ padding: '6px' }}>Already Billed Txns</th>
                  </tr>
                </thead>
                <tbody>
                  {selectedEntries.map(({ cfg, buyerId, part }) => {
                    const qty = operationMode === 'unbilled_only' ? part.unbilledQty : part.totalQty;
                    const comm = operationMode === 'unbilled_only' ? part.unbilledBrokerage : part.totalBrokerage;
                    const gst = showGstInPdf ? Math.round(comm * 0.18 * 100) / 100 : 0;
                    const payable = Math.round((comm + gst) * 100) / 100;
                    const prevOut = prevOutstandingByBuyerId[buyerId] ?? 0;
                    const overlapBills = Array.from(new Set(part.alreadyBilledRows.map((x) => `#${x.billedRef.billNo}`))).join(', ');
                    return (
                      <tr key={cfg.buyer} style={{ borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
                        <td style={{ padding: '5px 6px', fontWeight: 600 }}>{cfg.buyer}</td>
                        <td style={{ padding: '5px 6px' }}>{part.periodLabel} ({part.monthsCount}m)</td>
                        <td style={{ padding: '5px 6px', textAlign: 'right' }}>{qty.toFixed(2)}</td>
                        <td style={{ padding: '5px 6px', textAlign: 'right' }}>₹{comm.toFixed(2)}</td>
                        <td style={{ padding: '5px 6px', textAlign: 'right' }}>₹{gst.toFixed(2)}</td>
                        <td style={{ padding: '5px 6px', textAlign: 'right', color: '#34d399', fontWeight: 700 }}>₹{payable.toFixed(2)}</td>
                        <td style={{ padding: '5px 6px', textAlign: 'right', color: '#94a3b8' }}>₹{prevOut.toFixed(2)}</td>
                        <td style={{ padding: '5px 6px', color: part.alreadyBilledRows.length > 0 ? '#fbbf24' : '#64748b' }}>
                          {part.alreadyBilledRows.length > 0
                            ? `${part.alreadyBilledRows.length} txns (${overlapBills})`
                            : 'None'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
              <thead>
                <tr style={{ background: '#1e293b', color: '#94a3b8', textAlign: 'left', position: 'sticky', top: 0, zIndex: 2 }}>
                  <th style={{ padding: '6px' }}>Select</th>
                  <th style={{ padding: '6px' }}>Buyer Name</th>
                  <th style={{ padding: '6px' }}>Paid Till</th>
                  <th style={{ padding: '6px' }}>Billed Till</th>
                  <th style={{ padding: '6px' }}>Bill From</th>
                  <th style={{ padding: '6px' }}>Bill Till</th>
                  <th style={{ padding: '6px', textAlign: 'right' }}>Total Quantity</th>
                  <th style={{ padding: '6px', textAlign: 'right' }}>Brokerage Amount</th>
                  <th style={{ padding: '6px' }}>Status</th>
                </tr>
              </thead>
              <tbody>
                {filteredBuyerPartitions.map((item, idx) => {
                  const { cfg, isCustom, paidTill, billedTill, suggestedStart, part } = item;
                  const qty = operationMode === 'unbilled_only' ? part.unbilledQty : part.totalQty;
                  const comm = operationMode === 'unbilled_only' ? part.unbilledBrokerage : part.totalBrokerage;
                  return (
                    <tr key={cfg.buyer} style={{ borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
                      <td style={{ padding: '5px 6px' }}>
                        <input
                          type="checkbox"
                          checked={cfg.selected}
                          onChange={(e) =>
                            setBuyerConfigs((prev) =>
                              prev.map((b) => (b.buyer === cfg.buyer ? { ...b, selected: e.target.checked } : b))
                            )
                          }
                        />
                      </td>
                      <td style={{ padding: '5px 6px' }}>
                        <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                          <span>{cfg.buyer}</span>
                          {isCustom ? (
                            <span style={{ fontSize: '10px', padding: '1px 5px', borderRadius: '4px', background: 'rgba(245, 158, 11, 0.2)', color: '#fbbf24' }}>
                              Custom ({part.monthsCount}m)
                            </span>
                          ) : (
                            <span style={{ fontSize: '10px', padding: '1px 5px', borderRadius: '4px', background: 'rgba(59, 130, 246, 0.16)', color: '#93c5fd' }}>
                              Default ({part.monthsCount}m)
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: '10.5px', color: '#94a3b8' }}>
                          Avail: {part.availableRangeLabel}
                          {part.outOfRangeWarning && (
                            <span style={{ color: '#f87171', marginLeft: '6px' }}>⚠ {part.outOfRangeWarning}</span>
                          )}
                        </div>
                      </td>
                      <td style={{ padding: '5px 6px', color: '#cbd5e1', fontSize: '11.5px' }}>
                        <div>{paidTill || '—'}</div>
                        {suggestedStart && (
                          <button
                            type="button"
                            onClick={() =>
                              updateSingleBuyerPeriod(cfg.buyer, {
                                fromMonth: suggestedStart.month,
                                fromYear: suggestedStart.year,
                                toMonth: cfg.toMonth,
                                toYear: cfg.toYear,
                              })
                            }
                            style={{
                              marginTop: '2px',
                              padding: '1px 5px',
                              fontSize: '10px',
                              background: 'rgba(16,185,129,0.15)',
                              color: '#6ee7b7',
                              border: '1px solid rgba(16,185,129,0.3)',
                              borderRadius: '3px',
                              cursor: 'pointer',
                            }}
                            title="Advisory start month after Paid Till"
                          >
                            Start {formatMonthYearShort(suggestedStart.month, suggestedStart.year)}
                          </button>
                        )}
                      </td>
                      <td style={{ padding: '5px 6px', color: '#cbd5e1', fontSize: '11.5px' }}>
                        {billedTill || 'Not recorded'}
                      </td>
                      <td style={{ padding: '5px 6px' }}>
                        <div style={{ display: 'flex', gap: '3px' }}>
                          <select
                            value={cfg.fromMonth}
                            onChange={(e) =>
                              updateSingleBuyerPeriod(cfg.buyer, {
                                fromMonth: Number(e.target.value),
                                fromYear: cfg.fromYear,
                                toMonth: cfg.toMonth,
                                toYear: cfg.toYear,
                              })
                            }
                            style={{ background: '#1e293b', color: '#fff', border: '1px solid #334155', borderRadius: '4px', padding: '2px' }}
                          >
                            {MONTH_NAMES.map((m, i) => <option key={m} value={i + 1}>{m.slice(0, 3)}</option>)}
                          </select>
                          <select
                            value={cfg.fromYear}
                            onChange={(e) =>
                              updateSingleBuyerPeriod(cfg.buyer, {
                                fromMonth: cfg.fromMonth,
                                fromYear: Number(e.target.value),
                                toMonth: cfg.toMonth,
                                toYear: cfg.toYear,
                              })
                            }
                            style={{ background: '#1e293b', color: '#fff', border: '1px solid #334155', borderRadius: '4px', padding: '2px' }}
                          >
                            {yearsList.map((y) => <option key={y} value={y}>{y}</option>)}
                          </select>
                        </div>
                      </td>
                      <td style={{ padding: '5px 6px' }}>
                        <div style={{ display: 'flex', gap: '3px' }}>
                          <select
                            value={cfg.toMonth}
                            onChange={(e) =>
                              updateSingleBuyerPeriod(cfg.buyer, {
                                fromMonth: cfg.fromMonth,
                                fromYear: cfg.fromYear,
                                toMonth: Number(e.target.value),
                                toYear: cfg.toYear,
                              })
                            }
                            style={{ background: '#1e293b', color: '#fff', border: '1px solid #334155', borderRadius: '4px', padding: '2px' }}
                          >
                            {MONTH_NAMES.map((m, i) => <option key={m} value={i + 1}>{m.slice(0, 3)}</option>)}
                          </select>
                          <select
                            value={cfg.toYear}
                            onChange={(e) =>
                              updateSingleBuyerPeriod(cfg.buyer, {
                                fromMonth: cfg.fromMonth,
                                fromYear: cfg.fromYear,
                                toMonth: cfg.toMonth,
                                toYear: Number(e.target.value),
                              })
                            }
                            style={{ background: '#1e293b', color: '#fff', border: '1px solid #334155', borderRadius: '4px', padding: '2px' }}
                          >
                            {yearsList.map((y) => <option key={y} value={y}>{y}</option>)}
                          </select>
                        </div>
                      </td>
                      <td style={{ padding: '5px 6px', textAlign: 'right' }}>{qty.toFixed(2)}</td>
                      <td style={{ padding: '5px 6px', textAlign: 'right', color: '#fbbf24', fontWeight: 700 }}>₹{comm.toFixed(2)}</td>
                      <td style={{ padding: '5px 6px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <span style={{ color: part.alreadyBilledRows.length > 0 ? '#fbbf24' : '#34d399' }}>
                            {part.statusLabel}
                          </span>
                          <button
                            type="button"
                            onClick={() => handlePreviewSingleBuyer(item, idx + 1)}
                            style={{
                              padding: '2px 6px',
                              borderRadius: '4px',
                              background: '#334155',
                              color: '#fff',
                              border: 'none',
                              fontSize: '10.5px',
                              cursor: 'pointer',
                            }}
                          >
                            Preview
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Footer Action Bar */}
        <div
          style={{
            padding: '0.85rem 1.25rem',
            background: '#1e293b',
            borderTop: '1px solid #334155',
            display: 'flex',
            flexWrap: 'wrap',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '0.5rem',
          }}
        >
          <span style={{ color: '#93c5fd', fontWeight: 600 }}>
            {busyMessage || `${selectedEntries.length} buyer(s) ready · Total ₹${reviewTotals.payable.toFixed(2)}`}
          </span>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
            <button type="button" disabled={selectedEntries.length === 0} onClick={handlePreviewCombined} style={{ padding: '7px 12px', borderRadius: '6px', background: '#334155', color: '#fff', border: 'none', fontWeight: 600, cursor: 'pointer' }}>
              Preview Combined PDF
            </button>
            <button type="button" disabled={selectedEntries.length === 0} onClick={handlePrintCombined} style={{ padding: '7px 12px', borderRadius: '6px', background: '#0f766e', color: '#fff', border: 'none', fontWeight: 700, cursor: 'pointer' }}>
              Print Combined PDF
            </button>
            <button type="button" disabled={selectedEntries.length === 0} onClick={handleDownloadMerged} style={{ padding: '7px 12px', borderRadius: '6px', background: '#2563eb', color: '#fff', border: 'none', fontWeight: 700, cursor: 'pointer' }}>
              Download Combined PDF
            </button>
            <button type="button" disabled={selectedEntries.length === 0} onClick={handleDownloadZip} style={{ padding: '7px 12px', borderRadius: '6px', background: '#7c3aed', color: '#fff', border: 'none', fontWeight: 700, cursor: 'pointer' }}>
              Download ZIP
            </button>
            <button type="button" disabled={selectedEntries.length === 0} onClick={handleGenerateIndividual} style={{ padding: '7px 12px', borderRadius: '6px', background: '#10b981', color: '#fff', border: 'none', fontWeight: 700, cursor: 'pointer' }}>
              Generate Individual PDFs
            </button>
          </div>
        </div>
      </div>

      {previewPdfUrl && (
        <div style={{ position: 'fixed', inset: 0, zIndex: 1500, background: 'rgba(2,6,23,0.9)', display: 'flex', flexDirection: 'column', padding: '1rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem', color: '#fff' }}>
            <strong>{previewTitle}</strong>
            <button type="button" onClick={() => { URL.revokeObjectURL(previewPdfUrl); setPreviewPdfUrl(null); }} style={{ padding: '6px 14px', borderRadius: '6px', background: '#dc2626', color: '#fff', border: 'none', fontWeight: 700, cursor: 'pointer' }}>
              Close Preview
            </button>
          </div>
          <iframe src={previewPdfUrl} title="Combined PDF Preview" style={{ flex: 1, width: '100%', borderRadius: '8px', background: '#fff' }} />
        </div>
      )}
    </div>
  );
};

export default CrossCycleMergeModal;
