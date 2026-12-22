'use client';

import React, { useEffect, useMemo, useState } from 'react';
import PortalModal from './PortalModal';
import type { BuyerPeriodBreakdownRow } from '../lib/jointView';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import * as XLSX from 'xlsx';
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
  encodeFirestoreDocId,
  normalizePartyName,
} from '../lib/billingCycles';
import {
  BillingPolicyType,
  BulkBillingConfig,
  BuyerBillingPolicy,
  OneTimeBillingOverride,
  computeRecurringPeriodForPolicy,
  formatMonthYearShort,
  getPolicyFrequencyMonths,
  loadBulkBillingConfigFromLocalStorage,
  saveBulkBillingConfigToLocalStorage,
} from '../lib/buyerPeriodConfig';
import {
  BuyerBillingCycle,
  BuyerBillingFrequency,
  BuyerDetailState,
  BuyerLedgerEntry,
  PaymentRecord,
  allocatePaymentToCycles,
  buildBuyerPdfFilename,
  buildWhatsAppShareMessage,
  buildWhatsAppWebUrl,
  calculateRowBrokerage,
  computeFilteredLedgerSummary,
  computePeriodEndDate,
  extractBuyerWhatsAppPhone,
  formatBuyerCycleLabels,
  formatKolkataTimestamp,
  getPermanentBuyerId,
  recomputeLedgerRunningBalances,
  selectUnbilledTransactionsForBuyerCycle,
} from '../lib/buyerLedger';
import {
  createBuyerCycleAndBillAtomically,
  isFirebaseConfigured,
  loadBulkBillingConfigFromFirestore,
  loadBuyerDetailFromFirestore,
  recordBuyerPaymentAtomically,
  saveBulkBillingConfigToFirestore,
  saveBuyerBilledTillToFirestore,
  saveBuyerLedgerEntryToFirestore,
} from '../lib/firebase';

interface BuyerDetailPanelProps {
  buyerName: string;
  buyerPlace: string;
  activeCycle: BillingCycle;
  allTransactions: any[];
  commissionType: 'fixed' | 'percentage';
  commissionRate: number;
  fixedRate: number;
  companyName: string;
  bankDetails?: BankDetails;
  companyPhone?: string;
  companyPAN?: string;
  companyGST?: string;
  showGstInPdf?: boolean;
  initialTimestamps?: {
    createdAt: string | null;
    updatedAt: string | null;
    lastPaymentAt: string | null;
  };
  externalLedgerTick?: number;
  currentCyclePayable?: number;
  currentCycleReceived?: number;
  periodBreakdown?: BuyerPeriodBreakdownRow[];
}

const getBuyerLocalStorageKey = (buyerId: string) => `brokerage_v2_buyer_${buyerId}`;

export const BuyerDetailPanel: React.FC<BuyerDetailPanelProps> = ({
  buyerName,
  buyerPlace,
  activeCycle,
  allTransactions,
  commissionType,
  commissionRate,
  fixedRate,
  companyName,
  bankDetails,
  companyPhone,
  companyPAN,
  companyGST,
  showGstInPdf = true,
  initialTimestamps,
  externalLedgerTick = 0,
  currentCyclePayable,
  currentCycleReceived,
  periodBreakdown,
}) => {
  const isJointView = Boolean(activeCycle.isJointView);
  const buyerId = useMemo(() => getPermanentBuyerId(buyerName), [buyerName]);
  const [activeTab, setActiveTab] = useState<'ledger' | 'cycles' | 'bills'>('bills');
  const [loading, setLoading] = useState(false);

  const [detailState, setDetailState] = useState<BuyerDetailState>(() => {
    if (typeof window !== 'undefined') {
      try {
        const raw = localStorage.getItem(getBuyerLocalStorageKey(buyerId));
        if (raw) return JSON.parse(raw) as BuyerDetailState;
      } catch { }
    }
    return {
      buyerId,
      buyerName,
      cycles: [],
      ledger: [],
      payments: [],
      bills: {},
      timestamps: initialTimestamps || {
        createdAt: null,
        updatedAt: null,
        lastPaymentAt: null,
      },
    };
  });

  // Persist to localStorage safely whenever detailState changes
  const saveLocalState = (next: BuyerDetailState) => {
    setDetailState(next);
    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem(getBuyerLocalStorageKey(buyerId), JSON.stringify(next));
      } catch (err) {
        console.warn('localStorage quota skipped for buyer detail:', err);
      }
    }
  };

  // Reload from localStorage if external table edit appended a ledger entry
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const raw = localStorage.getItem(getBuyerLocalStorageKey(buyerId));
      if (raw) {
        setDetailState(JSON.parse(raw) as BuyerDetailState);
      }
    } catch { }
  }, [buyerId, externalLedgerTick]);

  // Lazy-load from Firestore once on expand
  useEffect(() => {
    let cancelled = false;
    if (!isFirebaseConfigured()) return;
    setLoading(true);
    loadBuyerDetailFromFirestore(buyerId, buyerName)
      .then((remote) => {
        if (cancelled || !remote) return;
        setDetailState((prev) => {
          const mergedLedgerMap = new Map<string, BuyerLedgerEntry>();
          prev.ledger.forEach((e) => mergedLedgerMap.set(e.id, e));
          remote.ledger.forEach((e) => mergedLedgerMap.set(e.id, e));

          const mergedCyclesMap = new Map<string, BuyerBillingCycle>();
          prev.cycles.forEach((c) => mergedCyclesMap.set(c.id, c));
          remote.cycles.forEach((c) => mergedCyclesMap.set(c.id, c));

          const mergedPaymentsMap = new Map<string, PaymentRecord>();
          prev.payments.forEach((p) => mergedPaymentsMap.set(p.id, p));
          remote.payments.forEach((p) => mergedPaymentsMap.set(p.id, p));

          const next: BuyerDetailState = {
            buyerId,
            buyerName: remote.buyerName || prev.buyerName,
            cycles: Array.from(mergedCyclesMap.values()),
            ledger: recomputeLedgerRunningBalances(Array.from(mergedLedgerMap.values())),
            payments: Array.from(mergedPaymentsMap.values()),
            bills: { ...prev.bills, ...remote.bills },
            timestamps: {
              createdAt: remote.timestamps.createdAt || prev.timestamps.createdAt || initialTimestamps?.createdAt || null,
              updatedAt: remote.timestamps.updatedAt || prev.timestamps.updatedAt || initialTimestamps?.updatedAt || null,
              lastPaymentAt: remote.timestamps.lastPaymentAt || prev.timestamps.lastPaymentAt || initialTimestamps?.lastPaymentAt || null,
            },
          };
          if (typeof window !== 'undefined') {
            try {
              localStorage.setItem(getBuyerLocalStorageKey(buyerId), JSON.stringify(next));
            } catch { }
          }
          return next;
        });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [buyerId, buyerName]);

  // ── Ledger Filters & Payment Form State ──
  const [ledgerFromDate, setLedgerFromDate] = useState('');
  const [ledgerToDate, setLedgerToDate] = useState('');
  const [ledgerCycleFilter, setLedgerCycleFilter] = useState('all');

  const [showPaymentForm, setShowPaymentForm] = useState(false);
  const [payAmount, setPayAmount] = useState('');
  const [payDate, setPayDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [payMode, setPayMode] = useState<'CASH' | 'CHQEE'>('CASH');
  const [payStrategy, setPayStrategy] = useState<'oldest_first' | 'specific' | 'multiple'>('oldest_first');
  const [selectedAllocCycleIds, setSelectedAllocCycleIds] = useState<string[]>([]);
  const [payEntryKind, setPayEntryKind] = useState<'payment' | 'adjustment'>('payment');
  const [payRemarks, setPayRemarks] = useState('');

  // ── Create Billing Cycle Form State ──
  const [showCreateCycleForm, setShowCreateCycleForm] = useState(false);
  const [freq, setFreq] = useState<BuyerBillingFrequency>('monthly');
  const [cycleStartDate, setCycleStartDate] = useState(
    `${activeCycle.startYear}-${String(activeCycle.startMonth).padStart(2, '0')}-01`
  );
  const [cycleEndDate, setCycleEndDate] = useState(() =>
    computePeriodEndDate(
      `${activeCycle.startYear}-${String(activeCycle.startMonth).padStart(2, '0')}-01`,
      'monthly'
    )
  );
  const [cycleIsGst, setCycleIsGst] = useState(false);
  const [cycleBillNo, setCycleBillNo] = useState('');
  const [cycleBillDate, setCycleBillDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [cycleError, setCycleError] = useState('');

  // ── Preview Modal & WhatsApp Notice State ──
  const [previewPdfUrl, setPreviewPdfUrl] = useState<string | null>(null);
  const [previewTitle, setPreviewTitle] = useState('');
  const [actionNotice, setActionNotice] = useState('');
  const [billedTillDraft, setBilledTillDraft] = useState<string>(detailState.billedTill || '');

  useEffect(() => {
    setBilledTillDraft(detailState.billedTill || '');
  }, [detailState.billedTill]);

  const handleSaveBilledTill = async () => {
    if (isJointView) return;
    const cleaned = billedTillDraft.trim();
    const next: BuyerDetailState = {
      ...detailState,
      billedTill: cleaned || null,
    };
    saveLocalState(next);
    if (isFirebaseConfigured()) {
      await saveBuyerBilledTillToFirestore(buyerId, buyerName, cleaned);
    }
    setActionNotice(cleaned ? `Saved Billed Till: ${cleaned}` : 'Cleared Billed Till');
  };

  // ── Buyer Billing Policy & One-Time Override State ──
  const [bulkCfg, setBulkCfg] = useState<BulkBillingConfig>(() => loadBulkBillingConfigFromLocalStorage());
  const savedPolicy = bulkCfg.policies[buyerId];
  const activeOverride =
    bulkCfg.overrides[buyerId] && bulkCfg.overrides[buyerId].status === 'active'
      ? bulkCfg.overrides[buyerId]
      : null;

  const [policyType, setPolicyType] = useState<BillingPolicyType>(savedPolicy?.policyType || 'global_default');
  const [policyFreqMonths, setPolicyFreqMonths] = useState<number>(savedPolicy?.frequencyMonths || 12);
  const [policyAnchorMonth, setPolicyAnchorMonth] = useState<number>(savedPolicy?.anchorStartMonth || 4);
  const [policyAnchorYear, setPolicyAnchorYear] = useState<number>(savedPolicy?.anchorStartYear || 2026);
  const [ovFromMonth, setOvFromMonth] = useState<number>(activeOverride?.fromMonth || bulkCfg.defaultPeriod.fromMonth);
  const [ovFromYear, setOvFromYear] = useState<number>(activeOverride?.fromYear || bulkCfg.defaultPeriod.fromYear);
  const [ovToMonth, setOvToMonth] = useState<number>(activeOverride?.toMonth || bulkCfg.defaultPeriod.toMonth);
  const [ovToYear, setOvToYear] = useState<number>(activeOverride?.toYear || bulkCfg.defaultPeriod.toYear);

  useEffect(() => {
    if (!isFirebaseConfigured()) return;
    loadBulkBillingConfigFromFirestore().then((remote) => {
      if (!remote) return;
      setBulkCfg(remote);
      saveBulkBillingConfigToLocalStorage(remote);
      const p = remote.policies[buyerId];
      if (p) {
        setPolicyType(p.policyType);
        setPolicyFreqMonths(p.frequencyMonths || getPolicyFrequencyMonths(p.policyType));
        setPolicyAnchorMonth(p.anchorStartMonth || 4);
        setPolicyAnchorYear(p.anchorStartYear || 2026);
      }
      const ov = remote.overrides[buyerId];
      if (ov && ov.status === 'active') {
        setOvFromMonth(ov.fromMonth);
        setOvFromYear(ov.fromYear);
        setOvToMonth(ov.toMonth);
        setOvToYear(ov.toYear);
      }
    });
  }, [buyerId]);

  const persistBuyerBulkCfg = async (next: BulkBillingConfig, notice: string) => {
    setBulkCfg(next);
    saveBulkBillingConfigToLocalStorage(next);
    if (isFirebaseConfigured()) {
      await saveBulkBillingConfigToFirestore(next);
    }
    setActionNotice(notice);
  };

  const handleSaveBillingPolicy = async () => {
    if (isJointView) return;
    const nextPolicies = { ...bulkCfg.policies };
    if (policyType === 'global_default') {
      delete nextPolicies[buyerId];
    } else {
      const policyObj: BuyerBillingPolicy = {
        buyerId,
        buyerName,
        policyType,
        frequencyMonths: getPolicyFrequencyMonths(policyType, policyFreqMonths),
        anchorStartMonth: policyAnchorMonth,
        anchorStartYear: policyAnchorYear,
        updatedAt: new Date().toISOString(),
      };
      nextPolicies[buyerId] = policyObj;
    }
    await persistBuyerBulkCfg(
      { ...bulkCfg, policies: nextPolicies, updatedAt: new Date().toISOString() },
      `Saved billing policy (${policyType === 'global_default' ? 'Global Default' : policyType}) for ${buyerName} without modifying ledger.`
    );
  };

  const handleApplyOneTimeOverride = async () => {
    if (isJointView) return;
    const ovObj: OneTimeBillingOverride = {
      buyerId,
      buyerName,
      fromMonth: ovFromMonth,
      fromYear: ovFromYear,
      toMonth: ovToMonth,
      toYear: ovToYear,
      status: 'active',
      completedAt: null,
      updatedAt: new Date().toISOString(),
    };
    await persistBuyerBulkCfg(
      {
        ...bulkCfg,
        overrides: { ...bulkCfg.overrides, [buyerId]: ovObj },
        updatedAt: new Date().toISOString(),
      },
      `Applied one-time override (${formatMonthYearShort(ovFromMonth, ovFromYear)} – ${formatMonthYearShort(ovToMonth, ovToYear)}) for ${buyerName}.`
    );
  };

  const handleRemoveOverride = async () => {
    if (isJointView) return;
    const nextOverrides = { ...bulkCfg.overrides };
    delete nextOverrides[buyerId];
    await persistBuyerBulkCfg(
      { ...bulkCfg, overrides: nextOverrides, updatedAt: new Date().toISOString() },
      `Removed one-time override for ${buyerName}.`
    );
  };

  const handleResetBuyerToGlobalDefault = async () => {
    const nextPolicies = { ...bulkCfg.policies };
    const nextOverrides = { ...bulkCfg.overrides };
    delete nextPolicies[buyerId];
    delete nextOverrides[buyerId];
    setPolicyType('global_default');
    await persistBuyerBulkCfg(
      { ...bulkCfg, policies: nextPolicies, overrides: nextOverrides, updatedAt: new Date().toISOString() },
      `Reset ${buyerName} to Global Default (${formatMonthYearShort(bulkCfg.defaultPeriod.fromMonth, bulkCfg.defaultPeriod.fromYear)} – ${formatMonthYearShort(bulkCfg.defaultPeriod.toMonth, bulkCfg.defaultPeriod.toYear)}).`
    );
  };

  const nextSuggestedPolicyPeriod = useMemo(() => {
    if (policyType === 'global_default' || policyType === 'manual' || policyType === 'one_time_override') {
      return `${formatMonthYearShort(bulkCfg.defaultPeriod.fromMonth, bulkCfg.defaultPeriod.fromYear)} – ${formatMonthYearShort(bulkCfg.defaultPeriod.toMonth, bulkCfg.defaultPeriod.toYear)}`;
    }
    const { period, nextDue } = computeRecurringPeriodForPolicy(
      {
        buyerId,
        buyerName,
        policyType,
        frequencyMonths: getPolicyFrequencyMonths(policyType, policyFreqMonths),
        anchorStartMonth: policyAnchorMonth,
        anchorStartYear: policyAnchorYear,
        updatedAt: '',
      },
      bulkCfg.defaultPeriod
    );
    return `${formatMonthYearShort(period.fromMonth, period.fromYear)} – ${formatMonthYearShort(period.toMonth, period.toYear)} (Next due: ${formatMonthYearShort(nextDue.month, nextDue.year)})`;
  }, [buyerId, buyerName, policyType, policyFreqMonths, policyAnchorMonth, policyAnchorYear, bulkCfg.defaultPeriod]);

  // Clean up blob URL on unmount or change
  useEffect(() => {
    return () => {
      if (previewPdfUrl) URL.revokeObjectURL(previewPdfUrl);
    };
  }, [previewPdfUrl]);

  // Ledger summary & filtered view
  const ledgerSummary = useMemo(
    () => computeFilteredLedgerSummary(detailState.ledger, ledgerFromDate, ledgerToDate, ledgerCycleFilter),
    [detailState.ledger, ledgerFromDate, ledgerToDate, ledgerCycleFilter]
  );

  const overallTotals = useMemo(() => {
    const ordered = recomputeLedgerRunningBalances(detailState.ledger);
    const totalBilled = ordered.reduce((s, e) => s + (e.debit || 0), 0);
    const totalPaid = ordered.reduce((s, e) => s + (e.credit || 0), 0);
    const outstanding = Math.round((totalBilled - totalPaid) * 100) / 100;
    return { totalBilled, totalPaid, outstanding };
  }, [detailState.ledger]);

  // Allocation preview for payment form
  const allocationPreview = useMemo(() => {
    const amt = parseFloat(payAmount) || 0;
    if (amt <= 0 || payEntryKind === 'adjustment') {
      return { allocations: [], unallocatedAmount: amt };
    }
    return allocatePaymentToCycles(amt, detailState.cycles, payStrategy, selectedAllocCycleIds);
  }, [payAmount, payEntryKind, detailState.cycles, payStrategy, selectedAllocCycleIds]);

  // Transaction preview for Create Billing Cycle form
  const cycleTxSelection = useMemo(() => {
    return selectUnbilledTransactionsForBuyerCycle(
      allTransactions,
      buyerName,
      cycleStartDate,
      cycleEndDate,
      detailState.cycles
    );
  }, [allTransactions, buyerName, cycleStartDate, cycleEndDate, detailState.cycles]);

  const cyclePreviewTotals = useMemo(() => {
    let totalQty = 0;
    let totalAmt = 0;
    let baseComm = 0;
    cycleTxSelection.unbilledRows.forEach(({ row }) => {
      const calc = calculateRowBrokerage(row, commissionType, commissionRate, fixedRate);
      totalQty += calc.qty;
      totalAmt += calc.amt;
      baseComm += calc.commission;
    });
    const gstAmt = cycleIsGst ? baseComm * 0.18 : 0;
    return {
      totalQty,
      totalAmt,
      baseComm,
      gstAmt,
      totalPayable: baseComm + gstAmt,
    };
  }, [cycleTxSelection.unbilledRows, commissionType, commissionRate, fixedRate, cycleIsGst]);

  const handleFrequencyChange = (nextFreq: BuyerBillingFrequency) => {
    setFreq(nextFreq);
    if (nextFreq !== 'custom') {
      setCycleEndDate(computePeriodEndDate(cycleStartDate, nextFreq));
    }
  };

  const handleStartDateChange = (nextStart: string) => {
    setCycleStartDate(nextStart);
    if (freq !== 'custom') {
      setCycleEndDate(computePeriodEndDate(nextStart, freq));
    }
  };

  // ── Create Buyer Billing Cycle & Bill Atomically ──
  const handleCreateBuyerCycle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isJointView) return;
    setCycleError('');
    if (!cycleStartDate || !cycleEndDate || cycleEndDate < cycleStartDate) {
      setCycleError('End date must be on or after start date.');
      return;
    }
    if (cycleTxSelection.unbilledRows.length === 0) {
      setCycleError('No unbilled transactions found for this buyer in the selected date range.');
      return;
    }

    const existingBillNos = Object.values(detailState.bills).map((b) => Number(b.billNo) || 0);
    const nextNo = cycleBillNo.trim()
      ? parseInt(cycleBillNo.trim(), 10)
      : (existingBillNos.length > 0 ? Math.max(...existingBillNos) + 1 : 1);

    if (isNaN(nextNo) || nextNo <= 0) {
      setCycleError('Bill number must be a positive number.');
      return;
    }

    const { periodLabel, shortLabel } = formatBuyerCycleLabels(cycleStartDate, cycleEndDate);
    const cycleId = `bcycle_${cycleStartDate}_${cycleEndDate}_${Date.now()}`;
    const billId = `buyer_${encodeFirestoreDocId(normalizePartyName(buyerName))}_${cycleId}`;
    const nowIso = new Date().toISOString();

    const rawRows = cycleTxSelection.unbilledRows.map((x) => x.row);
    const builtRows = buildRows(rawRows, commissionType, commissionRate, fixedRate);

    const newCycle: BuyerBillingCycle = {
      id: cycleId,
      buyerId,
      buyerName,
      frequency: freq,
      periodLabel,
      shortLabel,
      startDate: cycleStartDate,
      endDate: cycleEndDate,
      transactionIds: cycleTxSelection.unbilledRows.map((x) => x.txId),
      commissionType,
      commissionRate,
      fixedRate,
      isGst: cycleIsGst,
      billId,
      billNo: nextNo,
      totalQuantity: cyclePreviewTotals.totalQty,
      totalAmount: cyclePreviewTotals.totalAmt,
      brokerageAmount: cyclePreviewTotals.baseComm,
      gstAmount: cyclePreviewTotals.gstAmt,
      totalPayable: cyclePreviewTotals.totalPayable,
      receivedAmount: 0,
      outstandingBalance: cyclePreviewTotals.totalPayable,
      billingStatus: 'Billed',
      paymentStatus: 'Unpaid',
      createdAt: nowIso,
      updatedAt: nowIso,
      lastPaymentAt: null,
    };

    const newBill: GeneratedBillRecord = {
      id: billId,
      cycleId,
      side: 'buyer',
      partyName: buyerName,
      normalizedPartyKey: normalizePartyName(buyerName),
      billNo: nextNo,
      billDate: cycleBillDate,
      periodOfBilling: periodLabel,
      shopLoc: buyerPlace !== '-' ? buyerPlace : '',
      totalQuantity: cyclePreviewTotals.totalQty,
      totalAmount: cyclePreviewTotals.totalAmt,
      totalCommission: cyclePreviewTotals.baseComm,
      gstAmount: cyclePreviewTotals.gstAmt,
      totalAfterGst: cyclePreviewTotals.totalPayable,
      showGstInPdf: cycleIsGst && showGstInPdf,
      commissionType,
      commissionRate,
      fixedRate,
      generatedAt: nowIso,
      downloadCount: 0,
      rowsSnapshot: builtRows.map((r) => ({ ...r, buyer: r.buyer || buyerName, miller: r.miller || '' })),
    };

    const ledgerEntry: BuyerLedgerEntry = {
      id: `led_bill_${billId}`,
      buyerId,
      buyerName,
      billingCycleId: cycleId,
      billId,
      billNo: nextNo,
      entryDate: cycleBillDate,
      recordedAt: nowIso,
      entryType: 'bill_generated',
      particulars: `Brokerage Bill #${nextNo} (${periodLabel})`,
      debit: Math.round(cyclePreviewTotals.totalPayable * 100) / 100,
      credit: 0,
      paymentMode: cycleIsGst ? 'CHQEE' : 'CASH',
      runningBalance: 0,
      remarks: `${cycleTxSelection.unbilledRows.length} txns`,
      idempotencyKey: `led_bill_${billId}`,
    };

    const nextLedger = recomputeLedgerRunningBalances([...detailState.ledger, ledgerEntry]);
    const nextState: BuyerDetailState = {
      ...detailState,
      cycles: [...detailState.cycles, newCycle],
      ledger: nextLedger,
      bills: { ...detailState.bills, [billId]: newBill },
      timestamps: {
        createdAt: detailState.timestamps.createdAt || nowIso,
        updatedAt: nowIso,
        lastPaymentAt: detailState.timestamps.lastPaymentAt,
      },
    };
    saveLocalState(nextState);
    setShowCreateCycleForm(false);
    setCycleBillNo('');
    setActionNotice(`Created billing cycle ${periodLabel} with Bill #${nextNo}.`);

    if (isFirebaseConfigured()) {
      await createBuyerCycleAndBillAtomically(buyerId, buyerName, newCycle, newBill, ledgerEntry);
    }
  };

  // ── Record Payment / Adjustment Atomically ──
  const handleRecordPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isJointView) return;
    const amt = parseFloat(payAmount);
    if (isNaN(amt) || amt === 0) return;

    const nowIso = new Date().toISOString();

    if (payEntryKind === 'adjustment') {
      const isCredit = amt > 0;
      const entryId = `led_adj_${Date.now()}`;
      const adjEntry: BuyerLedgerEntry = {
        id: entryId,
        buyerId,
        buyerName,
        entryDate: payDate,
        recordedAt: nowIso,
        entryType: 'adjustment',
        particulars: isCredit ? 'Financial Adjustment (Credit)' : 'Financial Adjustment / Reversal (Debit)',
        debit: isCredit ? 0 : Math.abs(amt),
        credit: isCredit ? amt : 0,
        paymentMode: payMode,
        runningBalance: 0,
        remarks: payRemarks || 'Manual adjustment',
        idempotencyKey: entryId,
      };
      const nextLedger = recomputeLedgerRunningBalances([...detailState.ledger, adjEntry]);
      saveLocalState({
        ...detailState,
        ledger: nextLedger,
        timestamps: {
          createdAt: detailState.timestamps.createdAt || nowIso,
          updatedAt: nowIso,
          lastPaymentAt: detailState.timestamps.lastPaymentAt,
        },
      });
      setShowPaymentForm(false);
      setPayAmount('');
      setPayRemarks('');
      if (isFirebaseConfigured()) {
        await saveBuyerLedgerEntryToFirestore(buyerId, buyerName, adjEntry);
      }
      return;
    }

    if (amt < 0) return;
    const { allocations, unallocatedAmount } = allocationPreview;
    const allocMap = new Map(allocations.map((a) => [a.cycleId, a.allocatedAmount]));

    const updatedCycles: BuyerBillingCycle[] = [];
    const nextCycles = detailState.cycles.map((c) => {
      const add = allocMap.get(c.id) || 0;
      if (add <= 0) return c;
      const nextRecv = Math.round((c.receivedAmount + add) * 100) / 100;
      const nextOut = Math.max(0, Math.round((c.totalPayable - nextRecv) * 100) / 100);
      const nextPayStatus: BuyerBillingCycle['paymentStatus'] =
        nextOut <= 0.01 ? 'Paid' : nextRecv > 0 ? 'Partial' : 'Unpaid';
      const updated: BuyerBillingCycle = {
        ...c,
        receivedAmount: nextRecv,
        outstandingBalance: nextOut,
        paymentStatus: nextPayStatus,
        updatedAt: nowIso,
        lastPaymentAt: nowIso,
      };
      updatedCycles.push(updated);
      return updated;
    });

    const paymentId = `pay_${Date.now()}`;
    const paymentRecord: PaymentRecord = {
      id: paymentId,
      buyerId,
      buyerName,
      amount: amt,
      paymentDate: payDate,
      recordedAt: nowIso,
      paymentMode: payMode,
      strategy: payStrategy,
      allocations,
      unallocatedAmount,
      remarks: payRemarks,
    };

    const allocSummary = allocations.length > 0
      ? `Allocated to Bill ${allocations.map((a) => `#${a.billNo} (₹${a.allocatedAmount.toFixed(2)})`).join(', ')}`
      : 'Unallocated Payment';
    const isPartial = allocations.some((a) => {
      const c = updatedCycles.find((uc) => uc.id === a.cycleId);
      return c && c.outstandingBalance > 0.01;
    });

    const ledgerEntry: BuyerLedgerEntry = {
      id: `led_${paymentId}`,
      buyerId,
      buyerName,
      billingCycleId: allocations.length === 1 ? allocations[0].cycleId : undefined,
      billId: allocations.length === 1 ? allocations[0].billId : undefined,
      billNo: allocations.length > 0 ? allocations.map((a) => a.billNo).join(', ') : '-',
      entryDate: payDate,
      recordedAt: nowIso,
      entryType: isPartial ? 'partial_payment' : 'payment_received',
      particulars: `Payment Received (${payMode}) · ${allocSummary}`,
      debit: 0,
      credit: amt,
      paymentMode: payMode,
      runningBalance: 0,
      remarks: payRemarks,
      idempotencyKey: `led_${paymentId}`,
    };

    const nextLedger = recomputeLedgerRunningBalances([...detailState.ledger, ledgerEntry]);
    saveLocalState({
      ...detailState,
      cycles: nextCycles,
      ledger: nextLedger,
      payments: [...detailState.payments, paymentRecord],
      timestamps: {
        createdAt: detailState.timestamps.createdAt || nowIso,
        updatedAt: nowIso,
        lastPaymentAt: nowIso,
      },
    });

    setShowPaymentForm(false);
    setPayAmount('');
    setPayRemarks('');
    setActionNotice(`Recorded payment of ₹${amt.toFixed(2)}.`);

    if (isFirebaseConfigured()) {
      await recordBuyerPaymentAtomically(buyerId, buyerName, paymentRecord, ledgerEntry, updatedCycles);
    }
  };

  // ── Export Ledger PDF ──
  const handleExportLedgerPDF = () => {
    const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4' });
    const pageWidth = doc.internal.pageSize.getWidth();
    doc.setFontSize(15);
    doc.setFont('helvetica', 'bold');
    doc.text(`${companyName.toUpperCase()} — BUYER LEDGER`, pageWidth / 2, 36, { align: 'center' });
    doc.setFontSize(10);
    doc.text(`Buyer: ${buyerName} (${buyerPlace})`, 40, 58);
    doc.text(
      `Period: ${ledgerFromDate || 'Beginning'} to ${ledgerToDate || 'Present'} | Cycle: ${ledgerCycleFilter}`,
      40,
      74
    );
    doc.text(
      `Opening: ₹${ledgerSummary.openingBalance.toFixed(2)} | Debit: ₹${ledgerSummary.totalDebit.toFixed(2)} | Credit: ₹${ledgerSummary.totalCredit.toFixed(2)} | Closing: ₹${ledgerSummary.closingBalance.toFixed(2)}`,
      40,
      90
    );

    autoTable(doc, {
      startY: 106,
      head: [['Date & Time', 'Particulars', 'Bill No', 'Debit', 'Credit', 'Balance', 'Remarks']],
      body: ledgerSummary.filteredEntries.map((e) => [
        `${e.entryDate}\n(${formatKolkataTimestamp(e.recordedAt)})`,
        e.particulars,
        String(e.billNo || '-'),
        e.debit ? e.debit.toFixed(2) : '-',
        e.credit ? e.credit.toFixed(2) : '-',
        e.runningBalance.toFixed(2),
        e.remarks || '-',
      ]),
      styles: { fontSize: 8 },
    });

    doc.save(`Ledger_${buyerName.replace(/[^a-z0-9]/gi, '_')}.pdf`);
  };

  // ── Export Ledger Excel ──
  const handleExportLedgerExcel = () => {
    const rows = [
      {
        'Date & Time': 'Summary',
        Particulars: `Opening Balance: ${ledgerSummary.openingBalance.toFixed(2)} | Closing Balance: ${ledgerSummary.closingBalance.toFixed(2)}`,
        'Bill No.': '',
        Debit: ledgerSummary.totalDebit.toFixed(2),
        Credit: ledgerSummary.totalCredit.toFixed(2),
        Balance: ledgerSummary.closingBalance.toFixed(2),
        Remarks: `Filter: ${ledgerFromDate || 'All'} to ${ledgerToDate || 'All'}`,
      },
      ...ledgerSummary.filteredEntries.map((e) => ({
        'Date & Time': `${e.entryDate} (${formatKolkataTimestamp(e.recordedAt)})`,
        Particulars: e.particulars,
        'Bill No.': e.billNo || '-',
        Debit: e.debit.toFixed(2),
        Credit: e.credit.toFixed(2),
        Balance: e.runningBalance.toFixed(2),
        Remarks: e.remarks || '',
      })),
    ];
    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Buyer Ledger');
    XLSX.writeFile(wb, `Ledger_${buyerName.replace(/[^a-z0-9]/gi, '_')}.xlsx`);
  };

  // ── Build jsPDF for a saved bill snapshot ──
  const buildPdfFromBillRecord = async (bill: GeneratedBillRecord): Promise<jsPDF> => {
    const rows = (bill.rowsSnapshot || []) as ReturnType<typeof buildRows>;
    return buildBuyerPDF({
      companyHeader: companyName,
      billNo: bill.billNo,
      billDate: bill.billDate,
      periodOfBilling: bill.periodOfBilling,
      buyerName: bill.partyName,
      shopLoc: bill.shopLoc || (buyerPlace !== '-' ? buyerPlace : ''),
      rows,
      totalQuantity: bill.totalQuantity,
      totalCommission: bill.totalCommission,
      bank: bankDetails ?? DEFAULT_BANK,
      companyPhone,
      companyPAN,
      companyGST,
      showQRCode: false,
      showGstInPdf: bill.showGstInPdf,
    });
  };

  const handlePreviewBill = async (bill: GeneratedBillRecord) => {
    const doc = await buildPdfFromBillRecord(bill);
    const blob = doc.output('blob');
    const url = URL.createObjectURL(blob);
    if (previewPdfUrl) URL.revokeObjectURL(previewPdfUrl);
    setPreviewTitle(`Bill #${bill.billNo} — ${bill.partyName} (${bill.periodOfBilling})`);
    setPreviewPdfUrl(url);
  };

  const handleDownloadBill = async (bill: GeneratedBillRecord) => {
    const cycle = detailState.cycles.find((c) => c.id === bill.cycleId);
    const shortLabel = cycle?.shortLabel || activeCycle.shortLabel;
    const doc = await buildPdfFromBillRecord(bill);
    doc.save(buildBuyerPdfFilename(bill.billNo, bill.partyName, shortLabel));
  };

  const handleShareWhatsApp = async (bill: GeneratedBillRecord) => {
    const cycle = detailState.cycles.find((c) => c.id === bill.cycleId);
    const shortLabel = cycle?.shortLabel || activeCycle.shortLabel;
    const fileName = buildBuyerPdfFilename(bill.billNo, bill.partyName, shortLabel);
    const doc = await buildPdfFromBillRecord(bill);
    const message = buildWhatsAppShareMessage(
      bill.partyName,
      bill.periodOfBilling,
      bill.billNo,
      bill.totalAfterGst
    );

    // Automatically download the selected brokerage bill PDF so it is ready to attach manually
    doc.save(fileName);

    const registeredPhone = extractBuyerWhatsAppPhone(allTransactions, bill.partyName);
    const waWebUrl = buildWhatsAppWebUrl(message, registeredPhone);
    window.open(waWebUrl, '_blank', 'noopener,noreferrer');

    setActionNotice(
      registeredPhone
        ? `Downloaded "${fileName}". Opened WhatsApp Web for +${registeredPhone} — PDF is ready to attach manually.`
        : `Downloaded "${fileName}". Opened WhatsApp Web — select the recipient and attach the downloaded PDF manually.`
    );
  };

  const billsList = useMemo(() => {
    return Object.values(detailState.bills).sort((a, b) => (b.billNo || 0) - (a.billNo || 0));
  }, [detailState.bills]);

  const [selectedBillId, setSelectedBillId] = useState<string>('');
  const activeSelectedBill = useMemo(() => {
    if (billsList.length === 0) return null;
    return billsList.find((b) => b.id === selectedBillId) || billsList[0];
  }, [billsList, selectedBillId]);

  const handleReconstructOrGenerateActiveBill = async () => {
    const startDateStr = `${activeCycle.startYear}-${String(activeCycle.startMonth).padStart(2, '0')}-01`;
    const endDay = new Date(activeCycle.endYear, activeCycle.endMonth, 0).getDate();
    const endDateStr = `${activeCycle.endYear}-${String(activeCycle.endMonth).padStart(2, '0')}-${String(endDay).padStart(2, '0')}`;

    const { unbilledRows } = selectUnbilledTransactionsForBuyerCycle(
      allTransactions,
      buyerName,
      startDateStr,
      endDateStr,
      detailState.cycles
    );

    if (unbilledRows.length === 0) {
      setActionNotice(`Cannot reconstruct bill: no unbilled transactions found for ${buyerName} in ${activeCycle.periodLabel}.`);
      return;
    }

    const rawRows = unbilledRows.map((x) => x.row);
    let totalQty = 0;
    let totalAmt = 0;
    let baseComm = 0;
    rawRows.forEach((r) => {
      const calc = calculateRowBrokerage(r, commissionType, commissionRate, fixedRate);
      totalQty += calc.qty;
      totalAmt += calc.amt;
      baseComm += calc.commission;
    });

    const billId = `buyer_${encodeFirestoreDocId(normalizePartyName(buyerName))}_${activeCycle.id}`;
    if (detailState.bills[billId]) {
      setSelectedBillId(billId);
      return;
    }

    const existingNos = billsList.map((b) => Number(b.billNo) || 0);
    const nextNo = existingNos.length > 0 ? Math.max(...existingNos) + 1 : 1;
    const nowIso = new Date().toISOString();
    const todayStr = nowIso.slice(0, 10);
    const builtRows = buildRows(rawRows, commissionType, commissionRate, fixedRate);

    const newCycle: BuyerBillingCycle = {
      id: activeCycle.id,
      buyerId,
      buyerName,
      frequency: 'custom',
      periodLabel: activeCycle.periodLabel,
      shortLabel: activeCycle.shortLabel,
      startDate: startDateStr,
      endDate: endDateStr,
      transactionIds: unbilledRows.map((x) => x.txId),
      commissionType,
      commissionRate,
      fixedRate,
      isGst: showGstInPdf,
      billId,
      billNo: nextNo,
      totalQuantity: totalQty,
      totalAmount: totalAmt,
      brokerageAmount: baseComm,
      gstAmount: 0,
      totalPayable: baseComm,
      receivedAmount: 0,
      outstandingBalance: baseComm,
      billingStatus: 'Billed',
      paymentStatus: 'Unpaid',
      createdAt: nowIso,
      updatedAt: nowIso,
      lastPaymentAt: null,
    };

    const newBill: GeneratedBillRecord = {
      id: billId,
      cycleId: activeCycle.id,
      side: 'buyer',
      partyName: buyerName,
      normalizedPartyKey: normalizePartyName(buyerName),
      billNo: nextNo,
      billDate: todayStr,
      periodOfBilling: activeCycle.periodLabel,
      shopLoc: buyerPlace !== '-' ? buyerPlace : '',
      totalQuantity: totalQty,
      totalAmount: totalAmt,
      totalCommission: baseComm,
      gstAmount: 0,
      totalAfterGst: baseComm,
      showGstInPdf: false,
      commissionType,
      commissionRate,
      fixedRate,
      generatedAt: nowIso,
      downloadCount: 0,
      rowsSnapshot: builtRows.map((r) => ({ ...r, buyer: r.buyer || buyerName, miller: r.miller || '' })),
    };

    const ledgerId = `led_bill_${billId}`;
    const alreadyHasLedger = detailState.ledger.some((e) => e.id === ledgerId);
    const ledgerEntry: BuyerLedgerEntry = {
      id: ledgerId,
      buyerId,
      buyerName,
      billingCycleId: activeCycle.id,
      billId,
      billNo: nextNo,
      entryDate: todayStr,
      recordedAt: nowIso,
      entryType: 'bill_generated',
      particulars: `Brokerage Bill #${nextNo} (${activeCycle.periodLabel})`,
      debit: Math.round(baseComm * 100) / 100,
      credit: 0,
      paymentMode: 'CASH',
      runningBalance: 0,
      remarks: `Generated from ${unbilledRows.length} verified txns`,
      idempotencyKey: ledgerId,
    };

    const nextLedger = alreadyHasLedger
      ? detailState.ledger
      : recomputeLedgerRunningBalances([...detailState.ledger, ledgerEntry]);
    const nextCycles = detailState.cycles.some((c) => c.id === newCycle.id)
      ? detailState.cycles
      : [...detailState.cycles, newCycle];

    saveLocalState({
      ...detailState,
      cycles: nextCycles,
      ledger: nextLedger,
      bills: { ...detailState.bills, [billId]: newBill },
      timestamps: {
        createdAt: detailState.timestamps.createdAt || nowIso,
        updatedAt: nowIso,
        lastPaymentAt: detailState.timestamps.lastPaymentAt,
      },
    });
    setSelectedBillId(billId);
    setActionNotice(`Generated Bill #${nextNo} for ${activeCycle.periodLabel}.`);

    if (isFirebaseConfigured()) {
      await createBuyerCycleAndBillAtomically(buyerId, buyerName, newCycle, newBill, ledgerEntry);
    }
  };

  return (
    <div
      className="liquid-glass-panel liquid-enter"
      style={{
        borderTop: '1px solid rgba(59, 130, 246, 0.35)',
        padding: '1rem 1.25rem',
        color: '#1D1D1F',
        fontSize: '12.5px',
      }}
    >
      {/* 1. BROKERAGE BILL ACTIONS — ALWAYS VISIBLE */}
      <div
        style={{
          background: '#FFFFFF',
          border: '1px solid rgba(59, 130, 246, 0.35)',
          borderRadius: '8px',
          padding: '0.75rem 0.95rem',
          marginBottom: '0.75rem',
          display: 'flex',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '0.75rem',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.6rem' }}>
            <strong style={{ color: '#1D4ED8', fontSize: '13px' }}>Brokerage Bill Actions</strong>
            {billsList.length > 1 && (
              <select
                aria-label="Select Brokerage Bill"
                value={activeSelectedBill?.id || ''}
                onChange={(e) => setSelectedBillId(e.target.value)}
                style={{ padding: '3px 8px', borderRadius: '5px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7', fontSize: '12px' }}
              >
                {billsList.map((b) => (
                  <option key={b.id} value={b.id}>
                    Bill #{b.billNo} — {b.periodOfBilling}
                  </option>
                ))}
              </select>
            )}
          </div>

          {activeSelectedBill ? (
            <div style={{ fontSize: '12px', color: '#1D1D1F' }}>
              Bill No: <strong>#{activeSelectedBill.billNo}</strong> · Period: <strong>{activeSelectedBill.periodOfBilling}</strong> · Brokerage: <strong style={{ color: '#B45309' }}>₹{activeSelectedBill.totalAfterGst.toFixed(2)}</strong>
            </div>
          ) : (
            <div style={{ fontSize: '12px', color: '#B45309' }}>
              No saved brokerage bill snapshot exists for {buyerName} in {activeCycle.periodLabel}.
            </div>
          )}
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem', alignItems: 'center' }}>
          {!activeSelectedBill && (
            <button
              type="button"
              onClick={handleReconstructOrGenerateActiveBill}
              className="liquid-btn-primary liquid-btn-compact"
            >
              Generate / Reconstruct Bill
            </button>
          )}
          <button
            type="button"
            disabled={!activeSelectedBill}
            onClick={() => activeSelectedBill && handlePreviewBill(activeSelectedBill)}
            className="liquid-btn-secondary liquid-btn-compact"
          >
            Preview PDF
          </button>
          <button
            type="button"
            disabled={!activeSelectedBill}
            onClick={() => activeSelectedBill && handleDownloadBill(activeSelectedBill)}
            className="liquid-btn-primary liquid-btn-compact"
          >
            Download PDF
          </button>
          <button
            type="button"
            disabled={!activeSelectedBill}
            onClick={() => activeSelectedBill && handleShareWhatsApp(activeSelectedBill)}
            className="liquid-btn-success liquid-btn-compact"
          >
            Share via WhatsApp
          </button>
        </div>
      </div>

      {/* 2. ENTRY INFORMATION */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '0.75rem',
          marginBottom: '0.85rem',
          paddingBottom: '0.65rem',
          borderBottom: '1px solid #EAEAEF',
        }}
      >
        <div>
          <strong style={{ fontSize: '13.5px', color: '#1D4ED8' }}>Entry Information — {buyerName}</strong>
          <span style={{ marginLeft: '10px', color: '#6E6E73', fontSize: '11.5px' }}>
            ID: <code>{buyerId}</code> · {loading ? 'Syncing…' : 'Ready'}
          </span>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '1rem', fontSize: '11px', color: '#6E6E73' }}>
          <span>Original Entry (IST): <strong style={{ color: '#1D1D1F' }}>{formatKolkataTimestamp(detailState.timestamps.createdAt)}</strong></span>
          <span>Last Modified (IST): <strong style={{ color: '#1D1D1F' }}>{formatKolkataTimestamp(detailState.timestamps.updatedAt)}</strong></span>
          <span>Last Payment (IST): <strong style={{ color: '#15803D' }}>{formatKolkataTimestamp(detailState.timestamps.lastPaymentAt)}</strong></span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
            Billed Till:
            <input
              type="text"
              disabled={isJointView}
              value={billedTillDraft}
              onChange={(e) => !isJointView && setBilledTillDraft(e.target.value)}
              placeholder="e.g. July 2026"
              style={{
                width: '105px',
                padding: '2px 6px',
                borderRadius: '4px',
                border: '1px solid #D2D2D7',
                background: '#F5F5F7',
                color: '#1D1D1F',
                fontSize: '11px',
              }}
            />
            {!isJointView && (
              <button
                type="button"
                onClick={handleSaveBilledTill}
                style={{
                  padding: '2px 7px',
                  borderRadius: '4px',
                  border: 'none',
                  background: '#2563eb',
                  color: '#fff',
                  fontSize: '10.5px',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                Save
              </button>
            )}
          </span>
        </div>
      </div>

      {actionNotice && (
        <div
          style={{
            background: 'rgba(16, 185, 129, 0.14)',
            border: '1px solid rgba(16, 185, 129, 0.35)',
            color: '#6ee7b7',
            padding: '6px 10px',
            borderRadius: '6px',
            marginBottom: '0.75rem',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <span>{actionNotice}</span>
          <button
            type="button"
            onClick={() => setActionNotice('')}
            style={{ background: 'transparent', border: 'none', color: '#6ee7b7', cursor: 'pointer', fontWeight: 700 }}
          >
            ✕
          </button>
        </div>
      )}

      {isJointView && periodBreakdown && periodBreakdown.length > 0 && (
        <div
          style={{
            background: '#FFFFFF',
            border: '1px solid rgba(56, 189, 248, 0.3)',
            borderRadius: '8px',
            padding: '0.75rem',
            marginBottom: '0.9rem',
            overflowX: 'auto',
          }}
        >
          <div style={{ fontSize: '12px', fontWeight: 700, color: '#1D4ED8', marginBottom: '0.5rem' }}>
            Period-Wise Breakdown — {buyerName}
          </div>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11.5px' }}>
            <thead>
              <tr style={{ background: '#F5F5F7', color: '#6E6E73' }}>
                <th style={{ padding: '6px 8px', textAlign: 'left' }}>Period</th>
                <th style={{ padding: '6px 8px', textAlign: 'right' }}>Quantity</th>
                <th style={{ padding: '6px 8px', textAlign: 'right' }}>Brokerage</th>
                <th style={{ padding: '6px 8px', textAlign: 'right' }}>GST</th>
                <th style={{ padding: '6px 8px', textAlign: 'right' }}>Total Payable</th>
                <th style={{ padding: '6px 8px', textAlign: 'right' }}>Received Amount</th>
                <th style={{ padding: '6px 8px', textAlign: 'right' }}>Balance Due</th>
                <th style={{ padding: '6px 8px', textAlign: 'center' }}>Status</th>
              </tr>
            </thead>
            <tbody>
              {periodBreakdown.map((row) => (
                <tr key={row.cycleId} style={{ borderTop: '1px solid rgba(148,163,184,0.12)' }}>
                  <td style={{ padding: '6px 8px', fontWeight: 600, color: '#1D1D1F' }}>{row.label}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>{row.qty.toFixed(2)}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>₹{row.baseComm.toFixed(2)}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right' }}>₹{row.gstAmt.toFixed(2)}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right', fontWeight: 700 }}>₹{row.totalPayable.toFixed(2)}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right', color: '#1D4ED8', fontWeight: 700 }}>₹{row.receivedAmt.toFixed(2)}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'right', color: row.balanceDue > 0 ? '#f87171' : '#34d399', fontWeight: 700 }}>₹{row.balanceDue.toFixed(2)}</td>
                  <td style={{ padding: '6px 8px', textAlign: 'center', fontWeight: 700, color: row.status === 'Tallied' ? '#34d399' : row.status === 'Partial' ? '#fbbf24' : '#f87171' }}>
                    {row.status}
                  </td>
                </tr>
              ))}
              {(() => {
                const totQty = periodBreakdown.reduce((s, r) => s + r.qty, 0);
                const totBase = periodBreakdown.reduce((s, r) => s + r.baseComm, 0);
                const totGst = periodBreakdown.reduce((s, r) => s + r.gstAmt, 0);
                const totPay = periodBreakdown.reduce((s, r) => s + r.totalPayable, 0);
                const totRecv = periodBreakdown.reduce((s, r) => s + r.receivedAmt, 0);
                const totBal = Math.max(0, totPay - totRecv);
                const totStatus =
                  totRecv >= totPay - 0.01 && totPay > 0 ? 'Tallied' : totRecv > 0 ? 'Partial' : 'Unpaid';
                return (
                  <tr style={{ borderTop: '2px solid rgba(56,189,248,0.4)', background: '#F5F5F7', fontWeight: 800 }}>
                    <td style={{ padding: '6px 8px', color: '#1D4ED8' }}>Combined Total</td>
                    <td style={{ padding: '6px 8px', textAlign: 'right' }}>{totQty.toFixed(2)}</td>
                    <td style={{ padding: '6px 8px', textAlign: 'right' }}>₹{totBase.toFixed(2)}</td>
                    <td style={{ padding: '6px 8px', textAlign: 'right' }}>₹{totGst.toFixed(2)}</td>
                    <td style={{ padding: '6px 8px', textAlign: 'right', color: '#B45309' }}>₹{totPay.toFixed(2)}</td>
                    <td style={{ padding: '6px 8px', textAlign: 'right', color: '#1D4ED8' }}>₹{totRecv.toFixed(2)}</td>
                    <td style={{ padding: '6px 8px', textAlign: 'right', color: totBal > 0 ? '#f87171' : '#34d399' }}>₹{totBal.toFixed(2)}</td>
                    <td style={{ padding: '6px 8px', textAlign: 'center', color: totStatus === 'Tallied' ? '#34d399' : totStatus === 'Partial' ? '#fbbf24' : '#f87171' }}>
                      {totStatus}
                    </td>
                  </tr>
                );
              })()}
            </tbody>
          </table>
        </div>
      )}

      {/* 3. LEDGER, BILLING CYCLES AND BILL HISTORY TABS */}
      <div className="liquid-segmented-track" style={{ marginBottom: '0.9rem' }}>
        {(
          [
            ['ledger', '📒 Ledger'],
            ['cycles', `🔄 Billing Cycles (${detailState.cycles.length})`],
            ['bills', `🧾 Bill History (${billsList.length})`],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setActiveTab(key)}
            className={`liquid-segmented-btn${activeTab === key ? ' active' : ''}`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* TAB 1: LEDGER */}
      {activeTab === 'ledger' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '0.65rem' }}>
            {(() => {
              const curPayable = typeof currentCyclePayable === 'number' ? currentCyclePayable : cyclePreviewTotals.totalPayable;
              const curReceived = typeof currentCycleReceived === 'number' ? currentCycleReceived : 0;
              const curBalance = Math.max(0, Math.round((curPayable - curReceived) * 100) / 100);
              const prevCyclesOutstanding = detailState.cycles
                .filter((c) => c.id !== activeCycle.id)
                .reduce((sum, c) => sum + Math.max(0, c.outstandingBalance || 0), 0);
              const prevOutstanding =
                prevCyclesOutstanding > 0
                  ? Math.round(prevCyclesOutstanding * 100) / 100
                  : Math.max(0, Math.round((overallTotals.outstanding - curBalance) * 100) / 100);
              const overallOut = Math.round((prevOutstanding + curBalance) * 100) / 100;

              return (
                <>
                  <div style={{ background: '#FFFFFF', padding: '0.65rem 0.85rem', borderRadius: '8px', border: '1px solid #D2D2D7' }}>
                    <div style={{ fontSize: '11px', color: '#6E6E73' }}>Previous Outstanding</div>
                    <div style={{ fontSize: '15px', fontWeight: 800, color: prevOutstanding > 0 ? '#fca5a5' : '#34d399' }}>₹{prevOutstanding.toFixed(2)}</div>
                  </div>
                  <div style={{ background: '#FFFFFF', padding: '0.65rem 0.85rem', borderRadius: '8px', border: '1px solid rgba(251,191,36,0.25)' }}>
                    <div style={{ fontSize: '11px', color: '#6E6E73' }}>Current Period Brokerage</div>
                    <div style={{ fontSize: '15px', fontWeight: 800, color: '#B45309' }}>₹{curPayable.toFixed(2)}</div>
                  </div>
                  <div style={{ background: '#FFFFFF', padding: '0.65rem 0.85rem', borderRadius: '8px', border: '1px solid rgba(16,185,129,0.25)' }}>
                    <div style={{ fontSize: '11px', color: '#6E6E73' }}>Current Period Received</div>
                    <div style={{ fontSize: '15px', fontWeight: 800, color: '#15803D' }}>₹{curReceived.toFixed(2)}</div>
                  </div>
                  <div style={{ background: '#FFFFFF', padding: '0.65rem 0.85rem', borderRadius: '8px', border: '1px solid rgba(56,189,248,0.25)' }}>
                    <div style={{ fontSize: '11px', color: '#6E6E73' }}>Current Period Balance</div>
                    <div style={{ fontSize: '15px', fontWeight: 800, color: curBalance > 0 ? '#f87171' : '#34d399' }}>₹{curBalance.toFixed(2)}</div>
                  </div>
                  <div style={{ background: '#FFFFFF', padding: '0.65rem 0.85rem', borderRadius: '8px', border: '1px solid rgba(248,113,113,0.35)' }}>
                    <div style={{ fontSize: '11px', color: '#6E6E73' }}>Overall Outstanding</div>
                    <div style={{ fontSize: '15px', fontWeight: 800, color: overallOut > 0 ? '#f87171' : '#34d399' }}>₹{overallOut.toFixed(2)}</div>
                  </div>
                </>
              );
            })()}
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.6rem', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center' }}>
              <input type="date" value={ledgerFromDate} onChange={(e) => setLedgerFromDate(e.target.value)} style={{ padding: '4px 8px', borderRadius: '6px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7' }} />
              <span style={{ color: '#6E6E73' }}>to</span>
              <input type="date" value={ledgerToDate} onChange={(e) => setLedgerToDate(e.target.value)} style={{ padding: '4px 8px', borderRadius: '6px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7' }} />
              <select value={ledgerCycleFilter} onChange={(e) => setLedgerCycleFilter(e.target.value)} style={{ padding: '4px 8px', borderRadius: '6px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7' }}>
                <option value="all">All Cycles</option>
                {detailState.cycles.map((c) => (
                  <option key={c.id} value={c.id}>{c.periodLabel}</option>
                ))}
              </select>
            </div>
            <div style={{ display: 'flex', gap: '0.5rem' }}>
              {!isJointView && (
                <button type="button" onClick={() => setShowPaymentForm((p) => !p)} style={{ padding: '5px 10px', borderRadius: '6px', background: '#2563eb', color: '#fff', border: 'none', fontWeight: 700, cursor: 'pointer' }}>
                  + Record Payment / Adjustment
                </button>
              )}
              <button type="button" onClick={handleExportLedgerPDF} style={{ padding: '5px 10px', borderRadius: '6px', background: '#EAEAEF', color: '#1D1D1F', border: '1px solid #D2D2D7', fontWeight: 600, cursor: 'pointer' }}>
                PDF
              </button>
              <button type="button" onClick={handleExportLedgerExcel} style={{ padding: '5px 10px', borderRadius: '6px', background: '#0f766e', color: '#fff', border: 'none', fontWeight: 600, cursor: 'pointer' }}>
                Excel
              </button>
            </div>
          </div>

          {showPaymentForm && (
            <form onSubmit={handleRecordPayment} style={{ background: '#FFFFFF', padding: '0.85rem', borderRadius: '8px', border: '1px solid rgba(59,130,246,0.35)', display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '0.6rem' }}>
                <label style={{ fontSize: '11px' }}>
                  Type
                  <select value={payEntryKind} onChange={(e) => setPayEntryKind(e.target.value as any)} style={{ width: '100%', padding: '5px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7', borderRadius: '5px' }}>
                    <option value="payment">Payment Received</option>
                    <option value="adjustment">Adjustment / Correction</option>
                  </select>
                </label>
                <label style={{ fontSize: '11px' }}>
                  Amount (₹)
                  <input type="number" step="0.01" required value={payAmount} onChange={(e) => setPayAmount(e.target.value)} style={{ width: '100%', padding: '5px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7', borderRadius: '5px' }} />
                </label>
                <label style={{ fontSize: '11px' }}>
                  Actual Payment Date
                  <input type="date" value={payDate} onChange={(e) => setPayDate(e.target.value)} style={{ width: '100%', padding: '5px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7', borderRadius: '5px' }} />
                </label>
                <label style={{ fontSize: '11px' }}>
                  Mode
                  <select value={payMode} onChange={(e) => setPayMode(e.target.value as any)} style={{ width: '100%', padding: '5px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7', borderRadius: '5px' }}>
                    <option value="CASH">CASH</option>
                    <option value="CHQEE">CHQEE</option>
                  </select>
                </label>
                {payEntryKind === 'payment' && (
                  <label style={{ fontSize: '11px' }}>
                    Allocation
                    <select value={payStrategy} onChange={(e) => setPayStrategy(e.target.value as any)} style={{ width: '100%', padding: '5px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7', borderRadius: '5px' }}>
                      <option value="oldest_first">Oldest Outstanding First</option>
                      <option value="specific">Specific Bill</option>
                      <option value="multiple">Multiple Selected Bills</option>
                    </select>
                  </label>
                )}
              </div>

              {payEntryKind === 'payment' && (payStrategy === 'specific' || payStrategy === 'multiple') && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                  {detailState.cycles.filter((c) => c.outstandingBalance > 0.01).map((c) => {
                    const checked = selectedAllocCycleIds.includes(c.id);
                    return (
                      <label key={c.id} style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', background: '#F5F5F7', padding: '4px 8px', borderRadius: '5px' }}>
                        <input
                          type={payStrategy === 'specific' ? 'radio' : 'checkbox'}
                          checked={checked}
                          onChange={(e) => {
                            if (payStrategy === 'specific') {
                              setSelectedAllocCycleIds([c.id]);
                            } else {
                              setSelectedAllocCycleIds((prev) =>
                                e.target.checked ? [...prev, c.id] : prev.filter((id) => id !== c.id)
                              );
                            }
                          }}
                        />
                        Bill #{c.billNo} ({c.shortLabel}) — Due ₹{c.outstandingBalance.toFixed(2)}
                      </label>
                    );
                  })}
                </div>
              )}

              {payEntryKind === 'payment' && allocationPreview.allocations.length > 0 && (
                <div style={{ fontSize: '11.5px', color: '#1D4ED8' }}>
                  Allocation Preview: {allocationPreview.allocations.map((a) => `Bill #${a.billNo}: ₹${a.allocatedAmount.toFixed(2)}`).join(' · ')}
                  {allocationPreview.unallocatedAmount > 0 ? ` · Unallocated: ₹${allocationPreview.unallocatedAmount.toFixed(2)}` : ''}
                </div>
              )}

              <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                <input type="text" placeholder="Remarks..." value={payRemarks} onChange={(e) => setPayRemarks(e.target.value)} style={{ flex: 1, padding: '5px 8px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7', borderRadius: '5px' }} />
                <button type="submit" style={{ padding: '6px 14px', borderRadius: '6px', background: '#10b981', color: '#fff', border: 'none', fontWeight: 700, cursor: 'pointer' }}>Save</button>
                <button type="button" onClick={() => setShowPaymentForm(false)} style={{ padding: '6px 12px', borderRadius: '6px', background: '#EAEAEF', color: '#1D1D1F', border: '1px solid #D2D2D7', cursor: 'pointer' }}>Cancel</button>
              </div>
            </form>
          )}

          {(ledgerFromDate || ledgerToDate || ledgerCycleFilter !== 'all') && (
            <div style={{ fontSize: '11.5px', color: '#52525B', background: '#FFFFFF', padding: '5px 10px', borderRadius: '6px' }}>
              Opening: <strong>₹{ledgerSummary.openingBalance.toFixed(2)}</strong> · Total Debit: <strong>₹{ledgerSummary.totalDebit.toFixed(2)}</strong> · Total Credit: <strong>₹{ledgerSummary.totalCredit.toFixed(2)}</strong> · Closing: <strong>₹{ledgerSummary.closingBalance.toFixed(2)}</strong>
            </div>
          )}

          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
              <thead>
                <tr style={{ background: '#FFFFFF', color: '#6E6E73', textAlign: 'left', borderBottom: '1px solid #D2D2D7' }}>
                  <th style={{ padding: '7px 8px' }}>Date &amp; Time</th>
                  <th style={{ padding: '7px 8px' }}>Particulars</th>
                  <th style={{ padding: '7px 8px' }}>Bill No.</th>
                  <th style={{ padding: '7px 8px', textAlign: 'right' }}>Debit</th>
                  <th style={{ padding: '7px 8px', textAlign: 'right' }}>Credit</th>
                  <th style={{ padding: '7px 8px', textAlign: 'right' }}>Balance</th>
                  <th style={{ padding: '7px 8px' }}>Remarks</th>
                </tr>
              </thead>
              <tbody>
                {ledgerSummary.filteredEntries.length === 0 ? (
                  <tr>
                    <td colSpan={7} style={{ padding: '1rem', textAlign: 'center', color: '#6E6E73' }}>No ledger entries recorded yet.</td>
                  </tr>
                ) : (
                  ledgerSummary.filteredEntries.map((e) => (
                    <tr key={e.id} style={{ borderBottom: '1px solid #EAEAEF' }}>
                      <td style={{ padding: '6px 8px', whiteSpace: 'nowrap' }}>
                        <div>{e.entryDate}</div>
                        <div style={{ fontSize: '10.5px', color: '#6E6E73' }}>{formatKolkataTimestamp(e.recordedAt)}</div>
                      </td>
                      <td style={{ padding: '6px 8px' }}>{e.particulars}</td>
                      <td style={{ padding: '6px 8px' }}>{e.billNo || '-'}</td>
                      <td style={{ padding: '6px 8px', textAlign: 'right', color: '#B45309' }}>{e.debit > 0 ? `₹${e.debit.toFixed(2)}` : '-'}</td>
                      <td style={{ padding: '6px 8px', textAlign: 'right', color: '#15803D' }}>{e.credit > 0 ? `₹${e.credit.toFixed(2)}` : '-'}</td>
                      <td style={{ padding: '6px 8px', textAlign: 'right', fontWeight: 700 }}>₹{e.runningBalance.toFixed(2)}</td>
                      <td style={{ padding: '6px 8px', color: '#6E6E73' }}>{e.remarks || '-'}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 2: BILLING CYCLES */}
      {activeTab === 'cycles' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
          {/* Buyer-Specific Billing Policy & One-Time Override Configuration */}
          <div style={{ background: '#FFFFFF', padding: '0.75rem', borderRadius: '8px', border: '1px solid rgba(148,163,184,0.22)', display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
              <strong style={{ color: '#1D4ED8', fontSize: '12.5px' }}>Billing Policy &amp; Period Configuration</strong>
              <span style={{ fontSize: '11px', color: '#6E6E73' }}>
                Next Suggested: <strong style={{ color: '#15803D' }}>{nextSuggestedPolicyPeriod}</strong>
              </span>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '0.5rem', fontSize: '11px' }}>
              <label>
                Billing Policy
                <select value={policyType} onChange={(e) => setPolicyType(e.target.value as BillingPolicyType)} style={{ width: '100%', padding: '4px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7', borderRadius: '4px' }}>
                  <option value="global_default">Follow Global Default</option>
                  <option value="monthly">Monthly Billing (1m)</option>
                  <option value="bimonthly">Two-Month Billing (2m)</option>
                  <option value="quarterly">Three-Month Billing (3m)</option>
                  <option value="four_monthly">Four-Month Billing (4m)</option>
                  <option value="half_yearly">Six-Month Billing (6m)</option>
                  <option value="annual">Strict Annual Billing (12m)</option>
                  <option value="custom_recurring">Custom Recurring</option>
                  <option value="manual">Manual Period Selection</option>
                </select>
              </label>

              {policyType === 'custom_recurring' && (
                <label>
                  Frequency (Months)
                  <input type="number" min={1} max={36} value={policyFreqMonths} onChange={(e) => setPolicyFreqMonths(Math.max(1, Number(e.target.value) || 1))} style={{ width: '100%', padding: '4px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7', borderRadius: '4px' }} />
                </label>
              )}

              {policyType !== 'global_default' && policyType !== 'manual' && (
                <>
                  <label>
                    Recurring Start Month
                    <select value={policyAnchorMonth} onChange={(e) => setPolicyAnchorMonth(Number(e.target.value))} style={{ width: '100%', padding: '4px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7', borderRadius: '4px' }}>
                      {MONTH_NAMES.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
                    </select>
                  </label>
                  <label>
                    Recurring Start Year
                    <input type="number" min={2020} max={2035} value={policyAnchorYear} onChange={(e) => setPolicyAnchorYear(Number(e.target.value) || 2026)} style={{ width: '100%', padding: '4px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7', borderRadius: '4px' }} />
                  </label>
                </>
              )}

              <label>
                Billed Till (Independent)
                <div style={{ display: 'flex', gap: '4px' }}>
                  <input type="text" value={billedTillDraft} onChange={(e) => setBilledTillDraft(e.target.value)} placeholder="e.g. July 2026" style={{ flex: 1, padding: '4px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7', borderRadius: '4px' }} />
                  <button type="button" onClick={handleSaveBilledTill} style={{ padding: '4px 8px', background: '#EAEAEF', color: '#1D1D1F', border: '1px solid #D2D2D7', borderRadius: '4px', cursor: 'pointer' }}>Save</button>
                </div>
              </label>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem', alignItems: 'center', fontSize: '11px', borderTop: '1px solid #EAEAEF', paddingTop: '0.45rem' }}>
              <span style={{ color: activeOverride ? '#fbbf24' : '#94a3b8' }}>
                One-Time Override: {activeOverride ? `${formatMonthYearShort(activeOverride.fromMonth, activeOverride.fromYear)} – ${formatMonthYearShort(activeOverride.toMonth, activeOverride.toYear)} (Active)` : 'None'}
              </span>
              <select value={ovFromMonth} onChange={(e) => setOvFromMonth(Number(e.target.value))} style={{ padding: '3px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7', borderRadius: '4px' }}>
                {MONTH_NAMES.map((m, i) => <option key={m} value={i + 1}>{m.slice(0, 3)}</option>)}
              </select>
              <input type="number" value={ovFromYear} onChange={(e) => setOvFromYear(Number(e.target.value) || 2026)} style={{ width: '58px', padding: '3px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7', borderRadius: '4px' }} />
              <span>to</span>
              <select value={ovToMonth} onChange={(e) => setOvToMonth(Number(e.target.value))} style={{ padding: '3px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7', borderRadius: '4px' }}>
                {MONTH_NAMES.map((m, i) => <option key={m} value={i + 1}>{m.slice(0, 3)}</option>)}
              </select>
              <input type="number" value={ovToYear} onChange={(e) => setOvToYear(Number(e.target.value) || 2026)} style={{ width: '58px', padding: '3px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7', borderRadius: '4px' }} />

              {!isJointView && (
                <>
                  <button type="button" onClick={handleSaveBillingPolicy} className="liquid-btn-primary liquid-btn-compact">
                    Save Billing Policy
                  </button>
                  <button type="button" onClick={handleApplyOneTimeOverride} className="liquid-btn-secondary liquid-btn-compact">
                    Apply One-Time Override
                  </button>
                  {activeOverride && (
                    <button type="button" onClick={handleRemoveOverride} className="liquid-btn-danger liquid-btn-compact">
                      Remove Override
                    </button>
                  )}
                  <button type="button" onClick={handleResetBuyerToGlobalDefault} className="liquid-btn-secondary liquid-btn-compact">
                    Reset to Global Default
                  </button>
                </>
              )}
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ color: '#6E6E73' }}>Independent billing periods for <strong>{buyerName}</strong></span>
            {!isJointView && (
              <button type="button" onClick={() => setShowCreateCycleForm((p) => !p)} style={{ padding: '5px 12px', borderRadius: '6px', background: '#2563eb', color: '#fff', border: 'none', fontWeight: 700, cursor: 'pointer' }}>
                + Create Billing Cycle
              </button>
            )}
          </div>

          {showCreateCycleForm && (
            <form onSubmit={handleCreateBuyerCycle} style={{ background: '#FFFFFF', padding: '0.85rem', borderRadius: '8px', border: '1px solid rgba(59,130,246,0.35)', display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: '0.6rem' }}>
                <label style={{ fontSize: '11px' }}>
                  Frequency
                  <select value={freq} onChange={(e) => handleFrequencyChange(e.target.value as BuyerBillingFrequency)} style={{ width: '100%', padding: '5px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7', borderRadius: '5px' }}>
                    <option value="monthly">Monthly</option>
                    <option value="bimonthly">Every 2 Months</option>
                    <option value="quarterly">Quarterly (3 Months)</option>
                    <option value="four_monthly">Every 4 Months</option>
                    <option value="half_yearly">Half-Yearly (6 Months)</option>
                    <option value="yearly">Yearly (12 Months)</option>
                    <option value="custom">Custom Dates</option>
                  </select>
                </label>
                <label style={{ fontSize: '11px' }}>
                  Start Date
                  <input type="date" value={cycleStartDate} onChange={(e) => handleStartDateChange(e.target.value)} style={{ width: '100%', padding: '5px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7', borderRadius: '5px' }} />
                </label>
                <label style={{ fontSize: '11px' }}>
                  End Date
                  <input type="date" value={cycleEndDate} onChange={(e) => { setFreq('custom'); setCycleEndDate(e.target.value); }} style={{ width: '100%', padding: '5px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7', borderRadius: '5px' }} />
                </label>
                <label style={{ fontSize: '11px' }}>
                  Bill No (optional)
                  <input type="number" placeholder="Auto" value={cycleBillNo} onChange={(e) => setCycleBillNo(e.target.value)} style={{ width: '100%', padding: '5px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7', borderRadius: '5px' }} />
                </label>
                <label style={{ fontSize: '11px' }}>
                  Bill Date
                  <input type="date" value={cycleBillDate} onChange={(e) => setCycleBillDate(e.target.value)} style={{ width: '100%', padding: '5px', background: '#F5F5F7', color: '#1D1D1F', border: '1px solid #D2D2D7', borderRadius: '5px' }} />
                </label>
                <label style={{ fontSize: '11px', display: 'flex', alignItems: 'center', gap: '6px', marginTop: '14px' }}>
                  <input type="checkbox" checked={cycleIsGst} onChange={(e) => setCycleIsGst(e.target.checked)} />
                  Include 18% GST
                </label>
              </div>

              <div style={{ fontSize: '11.5px', color: '#52525B', background: '#F5F5F7', padding: '6px 10px', borderRadius: '6px' }}>
                Unbilled Txns: <strong style={{ color: '#15803D' }}>{cycleTxSelection.unbilledRows.length}</strong> · Excluded (Already Billed): <strong style={{ color: '#B45309' }}>{cycleTxSelection.alreadyBilledRows.length}</strong> · Qty: <strong>{cyclePreviewTotals.totalQty.toFixed(2)}</strong> · Payable: <strong>₹{cyclePreviewTotals.totalPayable.toFixed(2)}</strong>
              </div>
              {cycleError && <div style={{ color: '#B91C1C', fontSize: '11.5px' }}>{cycleError}</div>}
              <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end' }}>
                <button type="button" onClick={() => setShowCreateCycleForm(false)} style={{ padding: '6px 12px', borderRadius: '6px', background: '#EAEAEF', color: '#1D1D1F', border: '1px solid #D2D2D7', cursor: 'pointer' }}>Cancel</button>
                <button type="submit" style={{ padding: '6px 14px', borderRadius: '6px', background: '#10b981', color: '#fff', border: 'none', fontWeight: 700, cursor: 'pointer' }}>Create &amp; Generate Bill</button>
              </div>
            </form>
          )}

          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
              <thead>
                <tr style={{ background: '#FFFFFF', color: '#6E6E73', textAlign: 'left', borderBottom: '1px solid #D2D2D7' }}>
                  <th style={{ padding: '7px 8px' }}>Period</th>
                  <th style={{ padding: '7px 8px' }}>Bill No.</th>
                  <th style={{ padding: '7px 8px', textAlign: 'right' }}>Brokerage</th>
                  <th style={{ padding: '7px 8px', textAlign: 'right' }}>Received</th>
                  <th style={{ padding: '7px 8px', textAlign: 'right' }}>Balance</th>
                  <th style={{ padding: '7px 8px' }}>Billing Status</th>
                  <th style={{ padding: '7px 8px' }}>Payment Status</th>
                </tr>
              </thead>
              <tbody>
                {detailState.cycles.length === 0 ? (
                  <tr>
                    <td colSpan={7} style={{ padding: '1rem', textAlign: 'center', color: '#6E6E73' }}>No buyer-specific billing cycles created yet.</td>
                  </tr>
                ) : (
                  detailState.cycles.map((c) => (
                    <tr key={c.id} style={{ borderBottom: '1px solid #EAEAEF' }}>
                      <td style={{ padding: '6px 8px' }}>{c.periodLabel}</td>
                      <td style={{ padding: '6px 8px' }}>{c.billNo ?? '-'}</td>
                      <td style={{ padding: '6px 8px', textAlign: 'right' }}>₹{c.totalPayable.toFixed(2)}</td>
                      <td style={{ padding: '6px 8px', textAlign: 'right', color: '#15803D' }}>₹{c.receivedAmount.toFixed(2)}</td>
                      <td style={{ padding: '6px 8px', textAlign: 'right', color: c.outstandingBalance > 0 ? '#f87171' : '#34d399', fontWeight: 700 }}>₹{c.outstandingBalance.toFixed(2)}</td>
                      <td style={{ padding: '6px 8px' }}>{c.billingStatus}</td>
                      <td style={{ padding: '6px 8px' }}>{c.paymentStatus}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 3: BROKERAGE BILLS */}
      {activeTab === 'bills' && (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
            <thead>
              <tr style={{ background: '#FFFFFF', color: '#6E6E73', textAlign: 'left', borderBottom: '1px solid #D2D2D7' }}>
                <th style={{ padding: '7px 8px' }}>Bill No.</th>
                <th style={{ padding: '7px 8px' }}>Bill Date</th>
                <th style={{ padding: '7px 8px' }}>Billing Period</th>
                <th style={{ padding: '7px 8px', textAlign: 'right' }}>Brokerage</th>
                <th style={{ padding: '7px 8px', textAlign: 'right' }}>GST</th>
                <th style={{ padding: '7px 8px', textAlign: 'right' }}>Total Payable</th>
                <th style={{ padding: '7px 8px' }}>Status</th>
                <th style={{ padding: '7px 8px', textAlign: 'right' }}>Outstanding</th>
                <th style={{ padding: '7px 8px', textAlign: 'center' }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {billsList.length === 0 ? (
                <tr>
                  <td colSpan={9} style={{ padding: '1rem', textAlign: 'center', color: '#6E6E73' }}>Bill not generated</td>
                </tr>
              ) : (
                billsList.map((bill) => {
                  const linkedCycle = detailState.cycles.find((c) => c.id === bill.cycleId);
                  const outstanding = linkedCycle ? linkedCycle.outstandingBalance : bill.totalAfterGst;
                  const payStatus = linkedCycle ? linkedCycle.paymentStatus : 'Unpaid';
                  return (
                    <tr key={bill.id} style={{ borderBottom: '1px solid #EAEAEF' }}>
                      <td style={{ padding: '6px 8px', fontWeight: 700 }}>{bill.billNo}</td>
                      <td style={{ padding: '6px 8px' }}>{bill.billDate}</td>
                      <td style={{ padding: '6px 8px' }}>{bill.periodOfBilling}</td>
                      <td style={{ padding: '6px 8px', textAlign: 'right' }}>₹{bill.totalCommission.toFixed(2)}</td>
                      <td style={{ padding: '6px 8px', textAlign: 'right' }}>₹{bill.gstAmount.toFixed(2)}</td>
                      <td style={{ padding: '6px 8px', textAlign: 'right', fontWeight: 700 }}>₹{bill.totalAfterGst.toFixed(2)}</td>
                      <td style={{ padding: '6px 8px' }}>{payStatus}</td>
                      <td style={{ padding: '6px 8px', textAlign: 'right', color: outstanding > 0 ? '#f87171' : '#34d399' }}>₹{outstanding.toFixed(2)}</td>
                      <td style={{ padding: '6px 8px', textAlign: 'center', whiteSpace: 'nowrap' }}>
                        <div style={{ display: 'inline-flex', gap: '4px' }}>
                          <button type="button" onClick={() => handlePreviewBill(bill)} style={{ padding: '4px 8px', borderRadius: '5px', background: '#EAEAEF', color: '#1D1D1F', border: '1px solid #D2D2D7', fontSize: '11px', cursor: 'pointer' }}>Preview</button>
                          <button type="button" onClick={() => handleDownloadBill(bill)} style={{ padding: '4px 8px', borderRadius: '5px', background: '#2563eb', color: '#fff', border: 'none', fontSize: '11px', cursor: 'pointer' }}>Download PDF</button>
                          <button type="button" onClick={() => handleShareWhatsApp(bill)} style={{ padding: '4px 8px', borderRadius: '5px', background: '#16a34a', color: '#fff', border: 'none', fontSize: '11px', cursor: 'pointer' }}>Share via WhatsApp</button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      )}

      <PortalModal
        isOpen={Boolean(previewPdfUrl)}
        onClose={() => {
          if (previewPdfUrl) URL.revokeObjectURL(previewPdfUrl);
          setPreviewPdfUrl(null);
        }}
        title={previewTitle || 'PDF Preview'}
        maxWidth="95vw"
        borderColor="rgba(59, 130, 246, 0.45)"
        footer={
          <button
            type="button"
            onClick={() => {
              if (previewPdfUrl) URL.revokeObjectURL(previewPdfUrl);
              setPreviewPdfUrl(null);
            }}
            className="liquid-btn-danger liquid-btn-compact"
          >
            Close Preview
          </button>
        }
      >
        {previewPdfUrl && (
          <iframe
            src={previewPdfUrl}
            title={previewTitle}
            style={{ width: '100%', height: '72vh', border: '1px solid #D2D2D7', borderRadius: '8px', background: '#fff' }}
          />
        )}
      </PortalModal>
    </div>
  );
};

export default BuyerDetailPanel;
