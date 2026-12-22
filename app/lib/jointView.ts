import {
  BillingCycle,
  CycleCollectionEntriesData,
  canonicalBuyerLookupKey,
  getCycleDateBounds,
  normalizePartyName,
} from './billingCycles';
import { getMonthYearLabel, isDateInRange, parseTransactionDate } from './dateUtils';
import { ALL_PERIODS_KEY, makeReceivedAmountMapKey, parseReceivedAmountMapKey } from './firebase';
import { BuyerAliasRegistry, resolveBuyerAliasDisplayName } from './buyerAliases';

export interface CycleCalcSettings {
  commissionType: 'fixed' | 'percentage';
  commissionRate: number;
  fixedRate: number;
}

export interface JointViewSourceInput {
  cycle: BillingCycle;
  transactions: any[];
  collectionEntries: CycleCollectionEntriesData;
  settings: CycleCalcSettings;
}

export interface BuyerPeriodBreakdownRow {
  cycleId: string;
  label: string;
  qty: number;
  baseComm: number;
  gstAmt: number;
  totalPayable: number;
  receivedAmt: number;
  balanceDue: number;
  status: 'Tallied' | 'Partial' | 'Unpaid';
  paymentMode: 'CHQEE' | 'CASH';
}

export interface JointViewBuyerAggregation {
  buyer: string;
  normBuyer: string;
  place: string;
  totalQty: number;
  baseComm: number;
  paymentMode: 'CHQEE' | 'CASH';
  isGst: boolean;
  gstAmt: number;
  totalPayable: number;
  receivedAmtStr: string;
  receivedAmt: number;
  balanceDue: number;
  tallyStatus: 'Tallied' | 'Partial' | 'Unpaid';
  paidTillMonth: string;
  autoBillNos: string;
  billNos: string;
  paymentStatus: 'Received' | 'Not Received';
  remarks: string;
  periodBreakdown: BuyerPeriodBreakdownRow[];
}

export interface JointViewAmbiguousBuyerFlag {
  canonicalKey: string;
  variants: string[];
}

const findQuantityField = (row: any): number => {
  const fields = ['QUINTALS', 'QUANTITY', 'QTY', 'QTLS', 'QUINTAL', 'qtls'];
  for (const field of fields) {
    if (row[field] !== undefined) return parseFloat(row[field]) || 0;
  }
  return 0;
};

const findAmountField = (row: any): number => {
  const fields = ['Net Amt.', 'AMOUNT', 'AMT', 'TOTAL', 'TOTAL AMOUNT', 'VALUE', 'Amount'];
  for (const field of fields) {
    if (row[field] !== undefined) return parseFloat(row[field]) || 0;
  }
  return 0;
};

function computeSourceCycleBuyerReceived(
  buyerDisplay: string,
  normBuyer: string,
  canonBuyer: string,
  receivedAmountMap: Record<string, string>,
  isAllMonths: boolean,
  activePeriodKey: string
): number {
  const normRecvByPeriod = new Map<string, string>();
  const canonRecvByPeriod = new Map<string, string>();
  const normMonthSum = new Map<string, number>();
  const canonMonthSum = new Map<string, number>();

  const preferNonZero = (map: Map<string, string>, key: string, val: string) => {
    const existing = map.get(key);
    if (existing === undefined || ((parseFloat(existing) || 0) === 0 && (parseFloat(val) || 0) > 0)) {
      map.set(key, val);
    }
  };

  Object.entries(receivedAmountMap || {}).forEach(([mapKey, val]) => {
    const { buyer: kb, periodKey: kp } = parseReceivedAmountMapKey(mapKey);
    const nb = normalizePartyName(kb);
    const cb = canonicalBuyerLookupKey(kb);
    if (nb) preferNonZero(normRecvByPeriod, `${nb}::${kp}`, val);
    if (cb) preferNonZero(canonRecvByPeriod, `${cb}::${kp}`, val);

    if (kp.startsWith('month::')) {
      const num = parseFloat(val);
      if (!isNaN(num) && num > 0) {
        if (nb) normMonthSum.set(nb, (normMonthSum.get(nb) || 0) + num);
        if (cb) canonMonthSum.set(cb, (canonMonthSum.get(cb) || 0) + num);
      }
    }
  });

  const recvKey = makeReceivedAmountMapKey(buyerDisplay, activePeriodKey);
  const legacyAllKey = isAllMonths ? makeReceivedAmountMapKey(buyerDisplay, '__all__') : '';
  let raw =
    receivedAmountMap[recvKey] ??
    normRecvByPeriod.get(`${normBuyer}::${activePeriodKey}`) ??
    canonRecvByPeriod.get(`${canonBuyer}::${activePeriodKey}`) ??
    (legacyAllKey ? receivedAmountMap[legacyAllKey] : undefined) ??
    '';

  if (isAllMonths && (!raw || (parseFloat(raw) || 0) === 0)) {
    const mSum = normMonthSum.get(normBuyer) ?? canonMonthSum.get(canonBuyer);
    if (mSum && mSum > 0) {
      raw = String(Math.round(mSum * 100) / 100);
    }
  }

  return parseFloat(raw) || 0;
}

/**
 * Pure, per-source-cycle Joint View aggregator.
 * Computes each underlying cycle's brokerage, GST, payable, received, and balance
 * using that cycle's own date bounds, settings, and collection entries, then
 * combines per permanent buyer identity without double-counting.
 */
export function computeJointViewBuyerAggregations(params: {
  sources: JointViewSourceInput[];
  selectedMonths: string[];
  isAllMonths: boolean;
  buyerAliasRegistry?: BuyerAliasRegistry | null;
}): {
  buyers: JointViewBuyerAggregation[];
  ambiguousBuyerFlags: JointViewAmbiguousBuyerFlag[];
} {
  const { sources, selectedMonths, isAllMonths, buyerAliasRegistry } = params;
  const selectedMonthsSet = new Set(selectedMonths);
  const activePeriodKey = isAllMonths
    ? ALL_PERIODS_KEY
    : selectedMonths.length === 1
      ? `month::${selectedMonths[0]}`
      : `months::${[...selectedMonths].sort().join('|')}`;

  // Global buyer registry across all source cycles
  const buyerMaster = new Map<
    string,
    {
      buyer: string;
      place: string;
      autoBillNosSet: Set<string>;
      customBills: string;
      remarks: string;
      paidTillMonth: string;
      perCycle: Map<string, BuyerPeriodBreakdownRow>;
    }
  >();

  const normNamesByCanon = new Map<string, Set<string>>();

  const ensureBuyer = (normBuyer: string, displayName: string, placeClean: string) => {
    const canon = canonicalBuyerLookupKey(displayName);
    if (canon) {
      if (!normNamesByCanon.has(canon)) normNamesByCanon.set(canon, new Set());
      normNamesByCanon.get(canon)!.add(normBuyer);
    }

    let rec = buyerMaster.get(normBuyer);
    if (!rec) {
      rec = {
        buyer: displayName,
        place: placeClean || '-',
        autoBillNosSet: new Set(),
        customBills: '',
        remarks: '',
        paidTillMonth: '',
        perCycle: new Map(),
      };
      buyerMaster.set(normBuyer, rec);
    } else if (placeClean && placeClean !== '-' && rec.place === '-') {
      rec.place = placeClean;
    }
    return rec;
  };

  sources.forEach((src) => {
    const bounds = getCycleDateBounds(src.cycle);
    const seenTx = new Set<string>();
    const groupedInCycle = new Map<
      string,
      {
        buyerDisplay: string;
        place: string;
        qty: number;
        baseComm: number;
        billNos: Set<string>;
      }
    >();

    src.transactions.forEach((row) => {
      const txKey =
        row.__txDocId ||
        row.__txFingerprint ||
        JSON.stringify([row['DATE'], row['BUYER NAME'], row['MILLER NAME'], row['BILL NO'], row['QUINTALS']]);
      if (seenTx.has(txKey)) return;
      seenTx.add(txKey);

      const rawDate = row['DATE'] || row['Date'] || row.date;
      const parsedDate = parseTransactionDate(rawDate);
      if (parsedDate && !isDateInRange(parsedDate, bounds.from, bounds.to)) {
        return; // Exclude out-of-period transactions (e.g. December from Aug-Nov)
      }

      const monthStr = getMonthYearLabel(rawDate);
      if (!isAllMonths && !selectedMonthsSet.has(monthStr)) return;

      const buyerRaw = (row['BUYER NAME'] || row['BUYER'] || row.buyer || '').toString();
      const rawClean = buyerRaw.replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
      const resolvedAlias = src.cycle.isHistorical
        ? { canonicalName: rawClean }
        : resolveBuyerAliasDisplayName(rawClean, buyerAliasRegistry);
      const buyerClean = resolvedAlias.canonicalName || rawClean;
      const normBuyer = normalizePartyName(buyerClean);
      if (!normBuyer) return;

      const placeClean =
        (row['SHOP LOC'] || row['SHOP LOCATION'] || row['PLACE'] || row['LOCATION'] || row['CITY'] || row['ROAD'] || '')
          .toString()
          .trim() || '-';
      const billNo = (row['BILL NO'] || row['BILL'] || row.billNo || '').toString().trim();
      const qty = typeof row.quantity === 'number' ? row.quantity : findQuantityField(row);
      const amt = typeof row.amount === 'number' ? row.amount : findAmountField(row);
      const miller = (row['MILLER NAME'] || row.miller || '').toString();
      const isNidhiAgro = miller.toLowerCase().includes('nidhi agro');

      let comm = 0;
      if (typeof row.commission !== 'undefined' && row.commission !== null && !isNaN(parseFloat(row.commission))) {
        comm = parseFloat(row.commission);
      } else if (isNidhiAgro) {
        comm = amt * 0.01;
      } else if (src.settings.commissionType === 'percentage') {
        comm = amt * src.settings.commissionRate;
      } else {
        comm = qty * src.settings.fixedRate;
      }

      let grp = groupedInCycle.get(normBuyer);
      if (!grp) {
        grp = {
          buyerDisplay: buyerClean,
          place: placeClean,
          qty: 0,
          baseComm: 0,
          billNos: new Set(),
        };
        groupedInCycle.set(normBuyer, grp);
      }
      grp.qty += qty;
      grp.baseComm += comm;
      if (placeClean !== '-' && grp.place === '-') grp.place = placeClean;
      if (billNo) grp.billNos.add(billNo);
    });

    // Build normalized lookup maps for this source cycle's collection entries
    const ce = src.collectionEntries;
    const normMode = new Map<string, 'CHQEE' | 'CASH'>();
    const canonMode = new Map<string, 'CHQEE' | 'CASH'>();
    Object.entries(ce.paymentModeMap || {}).forEach(([k, v]) => {
      const nb = normalizePartyName(k);
      const cb = canonicalBuyerLookupKey(k);
      if (nb && !normMode.has(nb)) normMode.set(nb, v);
      if (cb && !canonMode.has(cb)) canonMode.set(cb, v);
    });

    const normCustomBill = new Map<string, string>();
    Object.entries(ce.customBillNosMap || {}).forEach(([k, v]) => {
      const nb = normalizePartyName(k);
      if (nb && v !== undefined) normCustomBill.set(nb, v);
    });

    const normRemark = new Map<string, string>();
    Object.entries(ce.remarksMap || {}).forEach(([k, v]) => {
      const nb = normalizePartyName(k);
      if (nb && v) normRemark.set(nb, v);
    });

    const normPaidTill = new Map<string, string>();
    Object.entries(ce.paidTillMonthMap || {}).forEach(([k, v]) => {
      const nb = normalizePartyName(k);
      if (nb && v && v !== 'None') normPaidTill.set(nb, v);
    });

    groupedInCycle.forEach((grp, normBuyer) => {
      const master = ensureBuyer(normBuyer, grp.buyerDisplay, grp.place);
      grp.billNos.forEach((bn) => master.autoBillNosSet.add(bn));

      const canonBuyer = canonicalBuyerLookupKey(grp.buyerDisplay);
      const paymentMode =
        ce.paymentModeMap?.[grp.buyerDisplay] ||
        normMode.get(normBuyer) ||
        canonMode.get(canonBuyer) ||
        'CASH';
      const isGst = paymentMode === 'CHQEE';
      const gstAmt = isGst ? grp.baseComm * 0.18 : 0;
      const totalPayable = grp.baseComm + gstAmt;
      const receivedAmt = computeSourceCycleBuyerReceived(
        grp.buyerDisplay,
        normBuyer,
        canonBuyer,
        ce.receivedAmountMap || {},
        isAllMonths,
        activePeriodKey
      );
      const balanceDue = Math.max(0, totalPayable - receivedAmt);

      let status: 'Tallied' | 'Partial' | 'Unpaid' = 'Unpaid';
      if (receivedAmt >= totalPayable - 0.01 && totalPayable > 0) {
        status = 'Tallied';
      } else if (receivedAmt > 0) {
        status = 'Partial';
      }

      const cb = ce.customBillNosMap?.[grp.buyerDisplay] ?? normCustomBill.get(normBuyer);
      if (cb !== undefined && cb !== '') master.customBills = cb;
      const rm = ce.remarksMap?.[grp.buyerDisplay] ?? normRemark.get(normBuyer);
      if (rm) master.remarks = rm;
      const pt = ce.paidTillMonthMap?.[grp.buyerDisplay] ?? normPaidTill.get(normBuyer);
      if (pt) {
        master.paidTillMonth = src.cycle.isHistorical && pt === 'Fully Paid' ? 'July 2026' : pt;
      }

      master.perCycle.set(src.cycle.id, {
        cycleId: src.cycle.id,
        label: src.cycle.name,
        qty: grp.qty,
        baseComm: grp.baseComm,
        gstAmt,
        totalPayable,
        receivedAmt,
        balanceDue,
        status,
        paymentMode,
      });
    });
  });

  const ambiguousBuyerFlags: JointViewAmbiguousBuyerFlag[] = [];
  normNamesByCanon.forEach((normSet, canonicalKey) => {
    if (normSet.size > 1) {
      ambiguousBuyerFlags.push({
        canonicalKey,
        variants: Array.from(normSet),
      });
    }
  });

  const buyers: JointViewBuyerAggregation[] = Array.from(buyerMaster.entries())
    .sort((a, b) => a[1].buyer.localeCompare(b[1].buyer))
    .map(([normBuyer, rec], idx) => {
      const periodBreakdown: BuyerPeriodBreakdownRow[] = sources.map((src) => {
        const existing = rec.perCycle.get(src.cycle.id);
        if (existing) return existing;
        return {
          cycleId: src.cycle.id,
          label: src.cycle.name,
          qty: 0,
          baseComm: 0,
          gstAmt: 0,
          totalPayable: 0,
          receivedAmt: 0,
          balanceDue: 0,
          status: 'Unpaid',
          paymentMode: 'CASH',
        };
      });

      const totalQty = periodBreakdown.reduce((s, r) => s + r.qty, 0);
      const baseComm = periodBreakdown.reduce((s, r) => s + r.baseComm, 0);
      const gstAmt = periodBreakdown.reduce((s, r) => s + r.gstAmt, 0);
      const totalPayable = periodBreakdown.reduce((s, r) => s + r.totalPayable, 0);
      const receivedAmt = periodBreakdown.reduce((s, r) => s + r.receivedAmt, 0);
      const balanceDue = Math.max(0, totalPayable - receivedAmt);

      let tallyStatus: 'Tallied' | 'Partial' | 'Unpaid' = 'Unpaid';
      if (receivedAmt >= totalPayable - 0.01 && totalPayable > 0) {
        tallyStatus = 'Tallied';
      } else if (receivedAmt > 0) {
        tallyStatus = 'Partial';
      }

      const paymentStatus: 'Received' | 'Not Received' = tallyStatus === 'Tallied' ? 'Received' : 'Not Received';
      const anyGst = periodBreakdown.some((r) => r.paymentMode === 'CHQEE' && r.baseComm > 0);
      const paymentMode: 'CHQEE' | 'CASH' = anyGst ? 'CHQEE' : 'CASH';

      const autoBills = Array.from(rec.autoBillNosSet)
        .sort((x, y) => {
          const nx = parseInt(x, 10);
          const ny = parseInt(y, 10);
          if (!isNaN(nx) && !isNaN(ny)) return nx - ny;
          return x.localeCompare(y);
        })
        .join(', ');

      return {
        buyer: rec.buyer,
        normBuyer,
        place: rec.place,
        totalQty,
        baseComm,
        paymentMode,
        isGst: gstAmt > 0,
        gstAmt,
        totalPayable,
        receivedAmtStr: receivedAmt > 0 ? String(Math.round(receivedAmt * 100) / 100) : '',
        receivedAmt,
        balanceDue,
        tallyStatus,
        paidTillMonth: rec.paidTillMonth || (tallyStatus === 'Tallied' ? 'Fully Paid' : 'None'),
        autoBillNos: autoBills,
        billNos: rec.customBills || String(idx + 1),
        paymentStatus,
        remarks: rec.remarks,
        periodBreakdown,
      };
    });

  return { buyers, ambiguousBuyerFlags };
}
