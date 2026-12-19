import {
  CycleCollectionEntriesData,
  cleanDisplayName,
  encodeFirestoreDocId,
  normalizePartyName,
} from './billingCycles';
import {
  BuyerAliasRegistry,
  computeBuyerNameSimilarity,
  normalizeForAliasMatch,
} from './buyerAliases';
import { parseTransactionDate } from './dateUtils';
import type { CycleCalcSettings } from './jointView';

export type ComparisonClassification =
  | 'Exact Match'
  | 'Previously Approved Alias'
  | 'Likely Name Variation'
  | '6-Char Prefix Match'
  | '5-Char Prefix Match'
  | 'Ambiguous Match'
  | 'New Buyer'
  | 'April–July Only';

export interface CycleBuyerStats {
  buyerName: string;
  normBuyerName: string;
  permanentBuyerId: string;
  place: string;
  txCount: number;
  totalQty: number;
  totalPayable: number;
  originalNames: string[];
  approvedAliases: string[];
  prefix6: string;
  prefix5: string;
}

export interface BuyerComparisonRow {
  serialNumber: number;
  augNovBuyerName: string;
  augNovRoad: string;
  suggestedAprJulBuyerName: string;
  aprJulRoad: string;
  alternativeCandidateNames: string;
  matchingReason: string;
  matchConfidence: number;
  aprJulQuantity: number;
  augNovQuantity: number;
  aprJulPayable: number;
  augNovPayable: number;
  combinedPayableIfMerged: number;
  classification: ComparisonClassification;
  approvedCanonicalName: string;
  reviewDecision: string;
  remarks: string;
  // Metadata for summary / traceability
  augNovOriginalNames: string[];
  augNovPermanentBuyerId: string;
  augNovTxCount: number;
  aprJulPermanentBuyerId: string;
  aprJulTxCount: number;
  approvedAliases: string[];
}

export interface InternalDuplicateRow {
  serialNumber: number;
  buyerNameA: string;
  roadA: string;
  txCountA: number;
  qtyA: number;
  payableA: number;
  buyerNameB: string;
  roadB: string;
  txCountB: number;
  qtyB: number;
  payableB: number;
  similarityScore: number;
  matchingReason: string;
}

export interface BuyerComparisonSummary {
  totalVerifiedAprJulBuyers: number;
  totalAugNovBuyers: number;
  exactMatches: number;
  previouslyApprovedAliases: number;
  nameVariations: number;
  possibleMatches: number;
  sixCharPrefixMatches: number;
  fiveCharPrefixMatches: number;
  ambiguousBuyers: number;
  newBuyers: number;
  aprJulOnlyBuyers: number;
  internalPotentialDuplicates: number;
  totalBuyersRequiringManualReview: number;
}

export interface BuyerComparisonReport {
  generatedAt: string;
  summary: BuyerComparisonSummary;
  allRows: BuyerComparisonRow[];
  exactMatchRows: BuyerComparisonRow[];
  nameVariationRows: BuyerComparisonRow[];
  possibleMatchRows: BuyerComparisonRow[];
  ambiguousRows: BuyerComparisonRow[];
  newBuyerRows: BuyerComparisonRow[];
  aprJulOnlyRows: BuyerComparisonRow[];
  internalDuplicateRows: InternalDuplicateRow[];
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

const extractPlace = (row: any): string =>
  cleanDisplayName(row['SHOP LOC'] || row['PLACE'] || row['ROAD'] || row['Road'] || row['Road Name'] || '');

const extractAlnumPrefix = (name: string, length: number): string => {
  const alnum = normalizeForAliasMatch(name).replace(/[^a-z0-9]/g, '');
  return alnum.length >= length ? alnum.slice(0, length) : '';
};

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

function aggregateCycleBuyers(params: {
  transactions: any[];
  settings?: CycleCalcSettings;
  collectionEntries?: CycleCollectionEntriesData;
  registry?: BuyerAliasRegistry | null;
  excludeDecember2026?: boolean;
}): CycleBuyerStats[] {
  const settings: CycleCalcSettings = params.settings || {
    commissionType: 'fixed',
    commissionRate: 0.02,
    fixedRate: 11,
  };
  const paymentModeMap = params.collectionEntries?.paymentModeMap || {};

  const map = new Map<
    string,
    {
      buyerName: string;
      normBuyerName: string;
      permanentBuyerId: string;
      place: string;
      txCount: number;
      totalQty: number;
      baseComm: number;
      originalNames: Set<string>;
      approvedAliases: Set<string>;
    }
  >();

  for (const row of params.transactions || []) {
    if (params.excludeDecember2026) {
      const d = parseTransactionDate(row['DATE'] || row['Date'] || row.date);
      if (d && d.getFullYear() === 2026 && d.getMonth() + 1 === 12) {
        continue;
      }
    }

    const currentName = cleanDisplayName(row['BUYER NAME'] || row['BUYER NAMER'] || row['BUYER'] || row.buyer || '');
    const originalName = cleanDisplayName(row.__originalBuyerName || currentName);
    if (!currentName) continue;

    const norm = normalizePartyName(currentName);
    if (!norm) continue;

    const qty = findQuantityField(row);
    const amt = findAmountField(row);
    const comm =
      settings.commissionType === 'percentage'
        ? amt * settings.commissionRate
        : qty * settings.fixedRate;
    const place = extractPlace(row);

    const aliasRec = params.registry?.records?.[norm];
    const permId =
      aliasRec && aliasRec.status !== 'ignored' && aliasRec.permanentBuyerId
        ? aliasRec.permanentBuyerId
        : encodeFirestoreDocId(norm);

    const existing = map.get(norm);
    if (!existing) {
      const origSet = new Set<string>();
      if (originalName) origSet.add(originalName);
      const aliasSet = new Set<string>(aliasRec?.aliases || []);
      map.set(norm, {
        buyerName: currentName,
        normBuyerName: norm,
        permanentBuyerId: permId,
        place,
        txCount: 1,
        totalQty: qty,
        baseComm: comm,
        originalNames: origSet,
        approvedAliases: aliasSet,
      });
    } else {
      existing.txCount += 1;
      existing.totalQty += qty;
      existing.baseComm += comm;
      if (!existing.place && place) existing.place = place;
      if (originalName) existing.originalNames.add(originalName);
    }
  }

  return Array.from(map.values())
    .map((b) => {
      const mode =
        paymentModeMap[b.buyerName] ||
        paymentModeMap[b.normBuyerName] ||
        paymentModeMap[`${b.buyerName}__all_periods`] ||
        'CASH';
      const gstAmt = mode === 'CHQEE' ? round2(b.baseComm * 0.18) : 0;
      const totalPayable = round2(b.baseComm + gstAmt);
      return {
        buyerName: b.buyerName,
        normBuyerName: b.normBuyerName,
        permanentBuyerId: b.permanentBuyerId,
        place: b.place,
        txCount: b.txCount,
        totalQty: round2(b.totalQty),
        totalPayable,
        originalNames: Array.from(b.originalNames),
        approvedAliases: Array.from(b.approvedAliases),
        prefix6: extractAlnumPrefix(b.buyerName, 6),
        prefix5: extractAlnumPrefix(b.buyerName, 5),
      };
    })
    .sort((a, b) => a.buyerName.localeCompare(b.buyerName));
}

function buildRemarks(aug: CycleBuyerStats, apr?: CycleBuyerStats, extra?: string): string {
  const parts: string[] = [];
  if (aug.originalNames.some((n) => n !== aug.buyerName)) {
    parts.push(`Original: ${aug.originalNames.join('; ')}`);
  }
  parts.push(`Aug–Nov ID: ${aug.permanentBuyerId} (${aug.txCount} tx)`);
  if (apr) {
    parts.push(`Apr–Jul ID: ${apr.permanentBuyerId} (${apr.txCount} tx)`);
  }
  if (aug.approvedAliases.length > 0) {
    parts.push(`Aliases: ${aug.approvedAliases.join('; ')}`);
  }
  if (extra) {
    parts.push(extra);
  }
  return parts.join(' | ');
}

/**
 * Build a read-only, non-destructive Buyer Name Comparison Report comparing
 * the verified April–July 2026 dataset against the August–November 2026 dataset.
 */
export function buildBuyerComparisonReport(params: {
  aprJulTransactions: any[];
  augNovTransactions: any[];
  aprJulSettings?: CycleCalcSettings;
  augNovSettings?: CycleCalcSettings;
  aprJulCollectionEntries?: CycleCollectionEntriesData;
  augNovCollectionEntries?: CycleCollectionEntriesData;
  registry?: BuyerAliasRegistry | null;
}): BuyerComparisonReport {
  const aprStats = aggregateCycleBuyers({
    transactions: params.aprJulTransactions || [],
    settings: params.aprJulSettings,
    collectionEntries: params.aprJulCollectionEntries,
    registry: params.registry,
    excludeDecember2026: false,
  });

  const augStats = aggregateCycleBuyers({
    transactions: params.augNovTransactions || [],
    settings: params.augNovSettings,
    collectionEntries: params.augNovCollectionEntries,
    registry: params.registry,
    excludeDecember2026: true,
  });

  const aprByNorm = new Map<string, CycleBuyerStats>();
  const aprByAliasNorm = new Map<string, CycleBuyerStats[]>();
  const aprByPrefix6 = new Map<string, CycleBuyerStats[]>();
  const aprByPrefix5 = new Map<string, CycleBuyerStats[]>();

  for (const apr of aprStats) {
    aprByNorm.set(apr.normBuyerName, apr);
    const aliasKey = normalizeForAliasMatch(apr.buyerName);
    if (aliasKey) {
      const list = aprByAliasNorm.get(aliasKey) || [];
      list.push(apr);
      aprByAliasNorm.set(aliasKey, list);
    }
    if (apr.prefix6) {
      const list6 = aprByPrefix6.get(apr.prefix6) || [];
      list6.push(apr);
      aprByPrefix6.set(apr.prefix6, list6);
    }
    if (apr.prefix5) {
      const list5 = aprByPrefix5.get(apr.prefix5) || [];
      list5.push(apr);
      aprByPrefix5.set(apr.prefix5, list5);
    }
  }

  const matchedAprNorms = new Set<string>();
  const allRows: BuyerComparisonRow[] = [];

  for (const aug of augStats) {
    const aliasKey = normalizeForAliasMatch(aug.buyerName);
    const regRecord = params.registry?.records?.[aug.normBuyerName];

    let classification: ComparisonClassification = 'New Buyer';
    let suggestedApr: CycleBuyerStats | undefined;
    let alternativeCandidates: string[] = [];
    let matchingReason = 'No matching verified April–July buyer';
    let matchConfidence = 0;
    let approvedCanonicalName = '';
    let reviewDecision = '';
    let extraRemark = '';

    // 1. Previously Approved Aliases
    if (
      regRecord &&
      regRecord.status !== 'ignored' &&
      regRecord.canonicalName &&
      regRecord.status === 'verified_match' &&
      normalizePartyName(regRecord.canonicalName) !== aug.normBuyerName
    ) {
      const targetNorm = normalizePartyName(regRecord.canonicalName);
      suggestedApr = aprByNorm.get(targetNorm);
      classification = 'Previously Approved Alias';
      matchConfidence = 100;
      matchingReason = 'Matched via previously approved permanent buyer alias';
      approvedCanonicalName = regRecord.canonicalName;
      reviewDecision = 'Approved Alias';
    } else {
      // 2. Exact & Normalized Matches
      const exactNormMatch = aprByNorm.get(aug.normBuyerName);
      const aliasNormMatches = aprByAliasNorm.get(aliasKey) || [];
      const exactCandidates = exactNormMatch
        ? [exactNormMatch]
        : aliasNormMatches;

      if (exactCandidates.length === 1) {
        suggestedApr = exactCandidates[0];
        classification = 'Exact Match';
        matchConfidence = suggestedApr.buyerName === aug.buyerName ? 100 : 99;
        matchingReason =
          suggestedApr.buyerName === aug.buyerName
            ? 'Exact buyer name match'
            : 'Exact normalized match (case / whitespace / punctuation / & vs AND)';
      } else if (exactCandidates.length > 1) {
        suggestedApr = exactCandidates[0];
        alternativeCandidates = exactCandidates.slice(1).map((c) => c.buyerName);
        classification = 'Ambiguous Match';
        matchConfidence = 92;
        matchingReason = 'Multiple April–July buyers share normalized name';
      } else {
        // 3. Full-name similarity ranking
        const scored = aprStats
          .map((apr) => ({
            apr,
            score: computeBuyerNameSimilarity(aug.buyerName, apr.buyerName, aug.place, apr.place),
          }))
          .sort((a, b) => b.score - a.score);

        const top = scored[0];
        const runnerUp = scored[1];

        if (top && top.score >= 95 && (!runnerUp || top.score - runnerUp.score >= 5)) {
          suggestedApr = top.apr;
          classification = 'Likely Name Variation';
          matchConfidence = top.score;
          matchingReason =
            aug.place && top.apr.place && normalizePartyName(aug.place) === normalizePartyName(top.apr.place)
              ? 'High-confidence spelling similarity + matching Road/Place'
              : 'High-confidence distinctive-token spelling similarity';
        } else if (top && top.score >= 85) {
          const close = scored.filter((c) => c.score >= 85 && top.score - c.score <= 8);
          suggestedApr = top.apr;
          alternativeCandidates = close.slice(1, 5).map((c) => c.apr.buyerName);
          classification = 'Ambiguous Match';
          matchConfidence = top.score;
          if (
            aug.place &&
            top.apr.place &&
            normalizePartyName(aug.place) !== normalizePartyName(top.apr.place)
          ) {
            matchingReason = 'Strong name similarity with conflicting Road/Place';
            extraRemark = `Location conflict: ${aug.place} vs ${top.apr.place}`;
          } else {
            matchingReason =
              close.length > 1
                ? 'Multiple close April–July candidates (85%–94%)'
                : 'Moderate-confidence name variation (85%–94%) requiring manual review';
          }
        } else {
          // 4. First 6 normalized characters
          const p6Candidates = (aug.prefix6 ? aprByPrefix6.get(aug.prefix6) || [] : [])
            .map((apr) => ({
              apr,
              score: computeBuyerNameSimilarity(aug.buyerName, apr.buyerName, aug.place, apr.place),
            }))
            .sort((a, b) => b.score - a.score);

          if (p6Candidates.length === 1) {
            suggestedApr = p6Candidates[0].apr;
            classification = '6-Char Prefix Match';
            matchConfidence = Math.max(p6Candidates[0].score, 75);
            matchingReason = `First 6 normalized characters match ("${aug.prefix6}")`;
          } else if (p6Candidates.length > 1) {
            suggestedApr = p6Candidates[0].apr;
            alternativeCandidates = p6Candidates.slice(1, 5).map((c) => c.apr.buyerName);
            classification = 'Ambiguous Match';
            matchConfidence = Math.max(p6Candidates[0].score, 75);
            matchingReason = `Multiple April–July buyers share 6-char prefix ("${aug.prefix6}")`;
          } else {
            // 5. First 5 normalized characters (secondary comparison)
            const p5Candidates = (aug.prefix5 ? aprByPrefix5.get(aug.prefix5) || [] : [])
              .map((apr) => ({
                apr,
                score: computeBuyerNameSimilarity(aug.buyerName, apr.buyerName, aug.place, apr.place),
              }))
              .sort((a, b) => b.score - a.score);

            if (p5Candidates.length === 1) {
              suggestedApr = p5Candidates[0].apr;
              classification = '5-Char Prefix Match';
              matchConfidence = Math.max(p5Candidates[0].score, 68);
              matchingReason = `First 5 normalized characters match ("${aug.prefix5}")`;
            } else if (p5Candidates.length > 1) {
              suggestedApr = p5Candidates[0].apr;
              alternativeCandidates = p5Candidates.slice(1, 5).map((c) => c.apr.buyerName);
              classification = 'Ambiguous Match';
              matchConfidence = Math.max(p5Candidates[0].score, 68);
              matchingReason = `Multiple April–July buyers share 5-char prefix ("${aug.prefix5}")`;
            }
          }
        }
      }
    }

    if (suggestedApr && classification !== 'New Buyer') {
      matchedAprNorms.add(suggestedApr.normBuyerName);
    }

    const aprQty = suggestedApr ? suggestedApr.totalQty : 0;
    const aprPayable = suggestedApr ? suggestedApr.totalPayable : 0;

    allRows.push({
      serialNumber: allRows.length + 1,
      augNovBuyerName: aug.buyerName,
      augNovRoad: aug.place || '-',
      suggestedAprJulBuyerName: classification === 'New Buyer' ? '' : suggestedApr?.buyerName || '',
      aprJulRoad: classification === 'New Buyer' ? '' : suggestedApr?.place || '-',
      alternativeCandidateNames: alternativeCandidates.join('; '),
      matchingReason,
      matchConfidence,
      aprJulQuantity: aprQty,
      augNovQuantity: aug.totalQty,
      aprJulPayable: aprPayable,
      augNovPayable: aug.totalPayable,
      combinedPayableIfMerged: round2(aprPayable + aug.totalPayable),
      classification,
      approvedCanonicalName,
      reviewDecision,
      remarks: buildRemarks(aug, suggestedApr, extraRemark),
      augNovOriginalNames: aug.originalNames,
      augNovPermanentBuyerId: aug.permanentBuyerId,
      augNovTxCount: aug.txCount,
      aprJulPermanentBuyerId: suggestedApr?.permanentBuyerId || '',
      aprJulTxCount: suggestedApr?.txCount || 0,
      approvedAliases: aug.approvedAliases,
    });
  }

  // April–July Only Buyers (not matched to any August–November buyer)
  const aprJulOnlyRows: BuyerComparisonRow[] = [];
  for (const apr of aprStats) {
    if (matchedAprNorms.has(apr.normBuyerName)) continue;
    aprJulOnlyRows.push({
      serialNumber: aprJulOnlyRows.length + 1,
      augNovBuyerName: '',
      augNovRoad: '',
      suggestedAprJulBuyerName: apr.buyerName,
      aprJulRoad: apr.place || '-',
      alternativeCandidateNames: '',
      matchingReason: 'No transactions in August–November 2026',
      matchConfidence: 0,
      aprJulQuantity: apr.totalQty,
      augNovQuantity: 0,
      aprJulPayable: apr.totalPayable,
      augNovPayable: 0,
      combinedPayableIfMerged: apr.totalPayable,
      classification: 'April–July Only',
      approvedCanonicalName: apr.buyerName,
      reviewDecision: 'Verified Historical Only',
      remarks: `Apr–Jul ID: ${apr.permanentBuyerId} (${apr.txCount} tx)`,
      augNovOriginalNames: [],
      augNovPermanentBuyerId: '',
      augNovTxCount: 0,
      aprJulPermanentBuyerId: apr.permanentBuyerId,
      aprJulTxCount: apr.txCount,
      approvedAliases: apr.approvedAliases,
    });
  }

  // Possible Internal August–November Duplicates
  const internalDuplicateRows: InternalDuplicateRow[] = [];
  for (let i = 0; i < augStats.length; i++) {
    for (let j = i + 1; j < augStats.length; j++) {
      const a = augStats[i];
      const b = augStats[j];
      const normMatch = normalizeForAliasMatch(a.buyerName) === normalizeForAliasMatch(b.buyerName);
      const sim = computeBuyerNameSimilarity(a.buyerName, b.buyerName, a.place, b.place);
      const p6Match = Boolean(a.prefix6 && b.prefix6 && a.prefix6 === b.prefix6);

      if (normMatch || sim >= 85 || p6Match) {
        let reason = 'High spelling similarity within August–November';
        if (normMatch) reason = 'Exact normalized duplicate within August–November';
        else if (!normMatch && sim < 85 && p6Match) reason = `Shared 6-char prefix ("${a.prefix6}") within August–November`;

        internalDuplicateRows.push({
          serialNumber: internalDuplicateRows.length + 1,
          buyerNameA: a.buyerName,
          roadA: a.place || '-',
          txCountA: a.txCount,
          qtyA: a.totalQty,
          payableA: a.totalPayable,
          buyerNameB: b.buyerName,
          roadB: b.place || '-',
          txCountB: b.txCount,
          qtyB: b.totalQty,
          payableB: b.totalPayable,
          similarityScore: normMatch ? 99 : Math.max(sim, p6Match ? 75 : 0),
          matchingReason: reason,
        });
      }
    }
  }

  const exactMatchRows = allRows.filter((r) => r.classification === 'Exact Match');
  const previouslyApprovedAliasRows = allRows.filter(
    (r) => r.classification === 'Previously Approved Alias'
  );
  const likelyVariationRows = allRows.filter((r) => r.classification === 'Likely Name Variation');
  const nameVariationRows = [...previouslyApprovedAliasRows, ...likelyVariationRows];
  const sixCharPrefixRows = allRows.filter((r) => r.classification === '6-Char Prefix Match');
  const fiveCharPrefixRows = allRows.filter((r) => r.classification === '5-Char Prefix Match');
  const possibleMatchRows = [...sixCharPrefixRows, ...fiveCharPrefixRows];
  const ambiguousRows = allRows.filter((r) => r.classification === 'Ambiguous Match');
  const newBuyerRows = allRows.filter((r) => r.classification === 'New Buyer');

  const summary: BuyerComparisonSummary = {
    totalVerifiedAprJulBuyers: aprStats.length,
    totalAugNovBuyers: augStats.length,
    exactMatches: exactMatchRows.length,
    previouslyApprovedAliases: previouslyApprovedAliasRows.length,
    nameVariations: likelyVariationRows.length,
    possibleMatches: possibleMatchRows.length,
    sixCharPrefixMatches: sixCharPrefixRows.length,
    fiveCharPrefixMatches: fiveCharPrefixRows.length,
    ambiguousBuyers: ambiguousRows.length,
    newBuyers: newBuyerRows.length,
    aprJulOnlyBuyers: aprJulOnlyRows.length,
    internalPotentialDuplicates: internalDuplicateRows.length,
    totalBuyersRequiringManualReview:
      likelyVariationRows.length + possibleMatchRows.length + ambiguousRows.length,
  };

  return {
    generatedAt: new Date().toISOString(),
    summary,
    allRows,
    exactMatchRows,
    nameVariationRows,
    possibleMatchRows,
    ambiguousRows,
    newBuyerRows,
    aprJulOnlyRows,
    internalDuplicateRows,
  };
}

export const COMPARISON_WORKSHEET_NAMES = [
  '01 - Summary',
  '02 - All Buyers',
  '03 - Exact Matches',
  '04 - Name Variations',
  '05 - Possible Matches',
  '06 - Ambiguous Buyers',
  '07 - New Buyers',
  '08 - April-July Only',
  '09 - Internal Duplicates',
] as const;

const CLASSIFICATION_FILL_ARGB: Record<ComparisonClassification, string> = {
  'Exact Match': 'FFDCFCE7', // Green
  'Previously Approved Alias': 'FFDCFCE7', // Green
  'Likely Name Variation': 'FFDBEAFE', // Blue
  '6-Char Prefix Match': 'FFFEF9C3', // Yellow
  '5-Char Prefix Match': 'FFFEF9C3', // Yellow
  'Ambiguous Match': 'FFFFEDD5', // Orange
  'New Buyer': 'FFF3E8FF', // Purple
  'April–July Only': 'FFF1F5F9', // Slate
};

const COMPARISON_HEADERS = [
  'Serial Number',
  'August–November Buyer Name',
  'August–November Road',
  'Suggested April–July Buyer Name',
  'April–July Road',
  'Alternative Candidate Names',
  'Matching Reason',
  'Match Confidence',
  'April–July Quantity',
  'August–November Quantity',
  'April–July Payable',
  'August–November Payable',
  'Combined Payable If Merged',
  'Classification',
  'Approved Canonical Name',
  'Review Decision',
  'Remarks',
];

function styleHeaderAndAutoSize(worksheet: any, headers: string[]) {
  worksheet.views = [{ state: 'frozen', ySplit: 1 }];
  worksheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: headers.length },
  };

  const headerRow = worksheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
  headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
  headerRow.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
  headerRow.height = 26;

  worksheet.columns.forEach((col: any, idx: number) => {
    let maxLen = (headers[idx] || '').length + 4;
    col.eachCell({ includeEmpty: false }, (cell: any) => {
      const val = cell.value == null ? '' : String(cell.value);
      maxLen = Math.max(maxLen, val.length + 3);
    });
    col.width = Math.min(Math.max(maxLen, 12), 44);
  });
}

function populateComparisonSheet(
  workbook: any,
  sheetName: string,
  rows: BuyerComparisonRow[]
) {
  const ws = workbook.addWorksheet(sheetName);
  ws.addRow(COMPARISON_HEADERS);

  rows.forEach((r, idx) => {
    const excelRow = ws.addRow([
      idx + 1,
      r.augNovBuyerName,
      r.augNovRoad,
      r.suggestedAprJulBuyerName,
      r.aprJulRoad,
      r.alternativeCandidateNames,
      r.matchingReason,
      r.matchConfidence ? `${r.matchConfidence}%` : '',
      r.aprJulQuantity,
      r.augNovQuantity,
      r.aprJulPayable,
      r.augNovPayable,
      r.combinedPayableIfMerged,
      r.classification,
      r.approvedCanonicalName,
      r.reviewDecision,
      r.remarks,
    ]);

    const fillArgb = CLASSIFICATION_FILL_ARGB[r.classification];
    if (fillArgb) {
      excelRow.eachCell((cell: any) => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fillArgb } };
        cell.border = {
          bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        };
      });
    }
    [9, 10].forEach((colIdx) => {
      excelRow.getCell(colIdx).numFmt = '#,##0.00';
    });
    [11, 12, 13].forEach((colIdx) => {
      excelRow.getCell(colIdx).numFmt = '₹#,##0.00';
    });
  });

  styleHeaderAndAutoSize(ws, COMPARISON_HEADERS);
}

/**
 * Build an ExcelJS workbook buffer for `Buyer_Name_Comparison_Apr-Jul_vs_Aug-Nov_2026.xlsx`.
 */
export async function buildBuyerComparisonWorkbookBuffer(
  report: BuyerComparisonReport
): Promise<Uint8Array> {
  const ExcelJSModule = await import('exceljs');
  const ExcelJS = (ExcelJSModule as any).default || ExcelJSModule;
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'BROKERAGE App';
  workbook.created = new Date();

  // 01 - Summary
  const summarySheet = workbook.addWorksheet('01 - Summary');
  const summaryHeaders = ['Metric', 'Count / Value', 'Notes'];
  summarySheet.addRow(summaryHeaders);

  const s = report.summary;
  const summaryRows: Array<[string, number | string, string]> = [
    ['Reference Dataset', 'April–July 2026 (2026-04_2026-07)', 'Manually verified buyer names'],
    ['Audited Dataset', 'August–November 2026 (2026-08_2026-12)', 'Read-only comparison audit'],
    ['Generated At', report.generatedAt, 'No records modified'],
    ['Total Verified April–July Buyers', s.totalVerifiedAprJulBuyers, 'Unique verified buyers from transactions'],
    ['Total August–November Buyers', s.totalAugNovBuyers, 'Unique audited buyers from transactions'],
    ['Exact Matches', s.exactMatches, 'Green highlight — exact or normalized match'],
    ['Previously Approved Aliases', s.previouslyApprovedAliases, 'Green highlight — already resolved via alias'],
    ['Name Variations (Likely)', s.nameVariations, 'Blue highlight — >=95% distinctive similarity'],
    ['Possible Matches (6-Char & 5-Char Prefix)', s.possibleMatches, `Yellow highlight — ${s.sixCharPrefixMatches} 6-char + ${s.fiveCharPrefixMatches} 5-char`],
    ['Ambiguous Buyers', s.ambiguousBuyers, 'Orange highlight — multiple candidates or place conflict'],
    ['New Buyers in August–November', s.newBuyers, 'Purple highlight — no reliable historical match'],
    ['April–July Only Buyers', s.aprJulOnlyBuyers, 'Verified historical buyers absent in Aug–Nov'],
    ['Internal Potential Duplicates (Aug–Nov)', s.internalPotentialDuplicates, 'Pairs within August–November needing review'],
    ['Total Buyers Requiring Manual Review', s.totalBuyersRequiringManualReview, 'Name Variations + Possible Matches + Ambiguous'],
  ];
  summaryRows.forEach((row) => summarySheet.addRow(row));
  styleHeaderAndAutoSize(summarySheet, summaryHeaders);

  // 02 through 08
  populateComparisonSheet(workbook, '02 - All Buyers', report.allRows);
  populateComparisonSheet(workbook, '03 - Exact Matches', report.exactMatchRows);
  populateComparisonSheet(workbook, '04 - Name Variations', report.nameVariationRows);
  populateComparisonSheet(workbook, '05 - Possible Matches', report.possibleMatchRows);
  populateComparisonSheet(workbook, '06 - Ambiguous Buyers', report.ambiguousRows);
  populateComparisonSheet(workbook, '07 - New Buyers', report.newBuyerRows);
  populateComparisonSheet(workbook, '08 - April-July Only', report.aprJulOnlyRows);

  // 09 - Internal Duplicates
  const dupSheet = workbook.addWorksheet('09 - Internal Duplicates');
  const dupHeaders = [
    'Serial Number',
    'August–November Buyer A',
    'Road A',
    'Tx Count A',
    'Quantity A',
    'Payable A',
    'August–November Buyer B',
    'Road B',
    'Tx Count B',
    'Quantity B',
    'Payable B',
    'Similarity Score',
    'Matching Reason',
  ];
  dupSheet.addRow(dupHeaders);
  report.internalDuplicateRows.forEach((d) => {
    const r = dupSheet.addRow([
      d.serialNumber,
      d.buyerNameA,
      d.roadA,
      d.txCountA,
      d.qtyA,
      d.payableA,
      d.buyerNameB,
      d.roadB,
      d.txCountB,
      d.qtyB,
      d.payableB,
      `${d.similarityScore}%`,
      d.matchingReason,
    ]);
    r.eachCell((cell: any) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFEDD5' } };
    });
  });
  styleHeaderAndAutoSize(dupSheet, dupHeaders);

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return new Uint8Array(arrayBuffer);
}

export const BUYER_COMPARISON_EXPORT_FILENAME =
  'Buyer_Name_Comparison_Apr-Jul_vs_Aug-Nov_2026.xlsx';

export async function exportBuyerComparisonWorkbook(
  report: BuyerComparisonReport
): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  const bytes = await buildBuyerComparisonWorkbookBuffer(report);
  const blob = new Blob([bytes as unknown as BlobPart], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = BUYER_COMPARISON_EXPORT_FILENAME;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
  return true;
}
