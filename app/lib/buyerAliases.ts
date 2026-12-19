import {
  cleanDisplayName,
  encodeFirestoreDocId,
  normalizePartyName,
} from './billingCycles';

export interface BuyerAliasRecord {
  permanentBuyerId: string;
  canonicalName: string;
  verifiedName?: string;
  aliases: string[];
  place?: string;
  status: 'verified_match' | 'renamed' | 'new_buyer' | 'ignored';
  updatedAt: string;
}

export interface BuyerAliasAuditEntry {
  id: string;
  action: 'apply_mapping' | 'reverse_mapping';
  sourceNames: string[];
  canonicalName: string;
  permanentBuyerId: string;
  affectedTxCount: number;
  timestamp: string;
  reversed?: boolean;
}

export interface BuyerAliasRegistry {
  records: Record<string, BuyerAliasRecord>; // keyed by normalizePartyName(alias) -> BuyerAliasRecord
  canonicalById: Record<string, BuyerAliasRecord>; // keyed by permanentBuyerId
  auditHistory: BuyerAliasAuditEntry[];
  updatedAt: string;
}

export type BuyerAuditMatchType =
  | 'exact_match'
  | 'exact_duplicate'
  | 'multiple_to_one'
  | 'suggested_correction'
  | 'possible_duplicate'
  | 'ambiguous_match'
  | 'new_buyer'
  | 'resolved';

export interface VerifiedMasterBuyerRecord {
  permanentBuyerId: string;
  buyerName: string;
  normName: string;
  place: string;
  txCount: number;
  policyType?: string;
}

export interface BuyerAuditSummaryStats {
  totalVerifiedAprJulBuyers: number;
  totalAugNovBuyers: number;
  exactMatches: number;
  suggestedCorrections: number;
  possibleDuplicates: number;
  ambiguousMatches: number;
  newBuyers: number;
  unresolvedNames: number;
  resolvedNames: number;
}

export interface BuyerAuditItem {
  id: string;
  currentBuyerName: string;
  normBuyerName: string;
  place: string;
  transactionCount: number;
  suggestedVerifiedName: string;
  matchConfidence: number; // 0-100
  matchType: BuyerAuditMatchType;
  reason: string;
  isResolved: boolean;
  resolvedAction?: 'accept' | 'select_different' | 'rename' | 'keep_new' | 'ignore';
  targetCanonicalName?: string;
}

export const BUYER_ALIASES_LS_KEY = 'brokerage_v2_buyer_aliases';

export function createEmptyBuyerAliasRegistry(): BuyerAliasRegistry {
  return {
    records: {},
    canonicalById: {},
    auditHistory: [],
    updatedAt: new Date().toISOString(),
  };
}

export function loadBuyerAliasRegistryFromLocalStorage(): BuyerAliasRegistry {
  if (typeof window === 'undefined') return createEmptyBuyerAliasRegistry();
  try {
    const raw = localStorage.getItem(BUYER_ALIASES_LS_KEY);
    if (!raw) return createEmptyBuyerAliasRegistry();
    const parsed = JSON.parse(raw) as BuyerAliasRegistry;
    return {
      records: parsed.records || {},
      canonicalById: parsed.canonicalById || {},
      auditHistory: Array.isArray(parsed.auditHistory) ? parsed.auditHistory : [],
      updatedAt: parsed.updatedAt || new Date().toISOString(),
    };
  } catch {
    return createEmptyBuyerAliasRegistry();
  }
}

export function saveBuyerAliasRegistryToLocalStorage(registry: BuyerAliasRegistry): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(BUYER_ALIASES_LS_KEY, JSON.stringify(registry));
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Normalize buyer name for punctuation/ampersand/spacing comparison without
 * mutating the stored permanent buyer ID format.
 */
export function normalizeForAliasMatch(val: unknown): string {
  return (val ?? '')
    .toString()
    .replace(/\u00A0/g, ' ')
    .toLowerCase()
    .replace(/\band\b/g, '&')
    .replace(/[.,'`"()/\\-]/g, ' ')
    .replace(/\s*&\s*/g, ' & ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }
  return prev[b.length];
}

const GENERIC_BUSINESS_WORDS = new Set([
  'traders', 'trader', 'stores', 'store', 'enterprises', 'enterprise',
  'agency', 'agencies', 'rice', 'agro', 'foods', 'food', 'industries',
  'industry', 'mills', 'mill', 'company', 'co', 'sons', 'pvt', 'ltd',
  'limited', 'sri', 'shree', 'shri', 'ms', 'and', '&',
]);

const SUFFIX_CANONICAL_MAP: Record<string, string> = {
  trader: 'traders',
  traders: 'traders',
  store: 'stores',
  stores: 'stores',
  enterprise: 'enterprises',
  enterprises: 'enterprises',
  agency: 'agencies',
  agencies: 'agencies',
  food: 'foods',
  foods: 'foods',
  industry: 'industries',
  industries: 'industries',
  mill: 'mills',
  mills: 'mills',
  co: 'company',
  company: 'company',
};

function extractDistinctiveAndSuffixTokens(name: string): {
  distinctive: string[];
  suffixes: string[];
} {
  const tokens = normalizeForAliasMatch(name).split(' ').filter(Boolean);
  const distinctive: string[] = [];
  const suffixes: string[] = [];
  tokens.forEach((t) => {
    if (GENERIC_BUSINESS_WORDS.has(t)) {
      const canonSuffix = SUFFIX_CANONICAL_MAP[t];
      if (canonSuffix) suffixes.push(canonSuffix);
    } else if (t.length > 0) {
      distinctive.push(t);
    }
  });
  return { distinctive, suffixes };
}

export function computeBuyerNameSimilarity(nameA: string, nameB: string, placeA?: string, placeB?: string): number {
  const normA = normalizeForAliasMatch(nameA);
  const normB = normalizeForAliasMatch(nameB);
  if (!normA || !normB) return 0;
  if (normA === normB) return 100;

  const compactA = normA.replace(/\s+/g, '');
  const compactB = normB.replace(/\s+/g, '');
  if (compactA === compactB) return 98;

  const { distinctive: distA, suffixes: sufA } = extractDistinctiveAndSuffixTokens(nameA);
  const { distinctive: distB, suffixes: sufB } = extractDistinctiveAndSuffixTokens(nameB);

  // Sharing generic business words alone must never qualify as a match
  if (distA.length === 0 || distB.length === 0) return 0;

  // If both names carry explicit business-type suffixes (e.g. ENTERPRISES vs TRADERS)
  // and none of those suffixes match, treat as genuinely different businesses
  if (sufA.length > 0 && sufB.length > 0) {
    const sufBSet = new Set(sufB);
    const hasMatchingSuffix = sufA.some((s) => sufBSet.has(s));
    if (!hasMatchingSuffix) {
      return 65;
    }
  }

  const dStrA = distA.join(' ');
  const dStrB = distB.join(' ');
  const dMaxLen = Math.max(dStrA.length, dStrB.length);
  const dLev = 1 - levenshteinDistance(dStrA, dStrB) / dMaxLen;

  // Short distinctive names (<= 4 chars) must match exactly to avoid false positives
  if (Math.min(dStrA.length, dStrB.length) <= 4 && dStrA !== dStrB) {
    return Math.min(60, Math.round(dLev * 100));
  }

  // Require strong distinctive similarity before considering a match
  if (dLev < 0.78) {
    return Math.round(dLev * 100);
  }

  const fullMaxLen = Math.max(normA.length, normB.length);
  const fullLev = 1 - levenshteinDistance(normA, normB) / fullMaxLen;
  let score = dLev * 0.65 + fullLev * 0.35;
  if (dStrA === dStrB && sufA.length > 0 && sufA.join(' ') === sufB.join(' ')) {
    score = Math.max(score, 0.95);
  }

  // Road/Place is supporting evidence ONLY after distinctive similarity passes strict threshold (>= 0.82)
  const pA = normalizePartyName(placeA);
  const pB = normalizePartyName(placeB);
  const hasPlaceA = Boolean(pA && pA !== '-');
  const hasPlaceB = Boolean(pB && pB !== '-');
  if (dLev >= 0.82 && hasPlaceA && hasPlaceB) {
    if (pA === pB) {
      score = Math.min(0.99, score + 0.05);
    } else {
      // Conflicting known locations lower confidence for manual review
      score = Math.max(0.7, score - 0.05);
    }
  }

  return Math.round(score * 100);
}

/**
 * Resolve an imported or displayed buyer name through approved alias mappings.
 */
export function resolveBuyerAliasDisplayName(
  rawBuyerName: string,
  registry?: BuyerAliasRegistry | null
): { canonicalName: string; permanentBuyerId: string; matchedAlias: boolean } {
  const cleaned = cleanDisplayName(rawBuyerName);
  const norm = normalizePartyName(cleaned);
  if (!norm) {
    return { canonicalName: '', permanentBuyerId: '_empty_', matchedAlias: false };
  }

  const record = registry?.records?.[norm];
  if (record && record.status !== 'ignored' && record.canonicalName) {
    return {
      canonicalName: record.canonicalName,
      permanentBuyerId: record.permanentBuyerId || encodeFirestoreDocId(normalizePartyName(record.canonicalName)),
      matchedAlias: normalizePartyName(record.canonicalName) !== norm,
    };
  }

  return {
    canonicalName: cleaned,
    permanentBuyerId: encodeFirestoreDocId(norm),
    matchedAlias: false,
  };
}

/**
 * Apply approved buyer alias mappings to imported transaction rows while
 * preserving `__originalBuyerName` for traceability.
 */
export function applyBuyerAliasesToRows<T extends Record<string, any>>(
  rows: T[],
  registry?: BuyerAliasRegistry | null
): T[] {
  if (!registry || Object.keys(registry.records || {}).length === 0) {
    return rows;
  }
  return rows.map((row) => {
    const rawBuyer = cleanDisplayName(row['BUYER NAME'] || row['BUYER NAMER'] || row['BUYER'] || row.buyer || '');
    if (!rawBuyer) return row;
    const resolved = resolveBuyerAliasDisplayName(rawBuyer, registry);
    if (!resolved.matchedAlias) return row;
    return {
      ...row,
      __originalBuyerName: row.__originalBuyerName || rawBuyer,
      'BUYER NAME': resolved.canonicalName,
      _buyerNorm: normalizePartyName(resolved.canonicalName),
    };
  });
}

/**
 * Extract unique buyer summaries from a list of transactions.
 */
export function extractBuyerStatsFromTransactions(transactions: any[]): Array<{
  buyerName: string;
  normName: string;
  place: string;
  txCount: number;
}> {
  const map = new Map<string, { buyerName: string; normName: string; place: string; txCount: number }>();
  transactions.forEach((row) => {
    const rawBuyer = cleanDisplayName(row['BUYER NAME'] || row['BUYER NAMER'] || row['BUYER'] || row.buyer || '');
    const norm = normalizePartyName(rawBuyer);
    if (!norm) return;
    const place =
      cleanDisplayName(row['SHOP LOC'] || row['SHOP LOCATION'] || row['PLACE'] || row['LOCATION'] || row['CITY'] || row['ROAD'] || '') || '-';
    const existing = map.get(norm);
    if (!existing) {
      map.set(norm, { buyerName: rawBuyer, normName: norm, place, txCount: 1 });
    } else {
      existing.txCount += 1;
      if (existing.place === '-' && place !== '-') existing.place = place;
    }
  });
  return Array.from(map.values()).sort((a, b) => a.buyerName.localeCompare(b.buyerName));
}

/**
 * Build the verified Master Buyer Reference from April–July 2026 transactions
 * (never altering April–July names) and optional buyer billing policies.
 */
export function buildVerifiedMasterBuyerReference(
  verifiedAprJulTransactions: any[],
  policies?: Record<string, { policyType?: string }>
): VerifiedMasterBuyerRecord[] {
  return extractBuyerStatsFromTransactions(verifiedAprJulTransactions).map((b) => {
    const permanentBuyerId = encodeFirestoreDocId(b.normName);
    return {
      permanentBuyerId,
      buyerName: b.buyerName,
      normName: b.normName,
      place: b.place,
      txCount: b.txCount,
      policyType: policies?.[permanentBuyerId]?.policyType,
    };
  });
}

/**
 * Compute summary counts for the Buyer Name Audit.
 */
export function computeBuyerAuditSummary(
  verifiedMaster: VerifiedMasterBuyerRecord[],
  auditItems: BuyerAuditItem[]
): BuyerAuditSummaryStats {
  let exactMatches = 0;
  let suggestedCorrections = 0;
  let possibleDuplicates = 0;
  let ambiguousMatches = 0;
  let newBuyers = 0;
  let unresolvedNames = 0;
  let resolvedNames = 0;

  auditItems.forEach((item) => {
    if (item.matchType === 'exact_match' || (item.isResolved && item.reason.startsWith('Exact match'))) {
      exactMatches++;
    }
    if (item.matchType === 'suggested_correction' || item.matchType === 'exact_duplicate') {
      suggestedCorrections++;
    }
    if (item.matchType === 'possible_duplicate') {
      possibleDuplicates++;
    }
    if (item.matchType === 'ambiguous_match' || item.matchType === 'multiple_to_one') {
      ambiguousMatches++;
    }
    if (item.matchType === 'new_buyer') {
      newBuyers++;
    }
    if (item.isResolved) {
      resolvedNames++;
    } else {
      unresolvedNames++;
    }
  });

  return {
    totalVerifiedAprJulBuyers: verifiedMaster.length,
    totalAugNovBuyers: auditItems.length,
    exactMatches,
    suggestedCorrections,
    possibleDuplicates,
    ambiguousMatches,
    newBuyers,
    unresolvedNames,
    resolvedNames,
  };
}

/**
 * Analyze August-November buyer names against verified April-July buyer names
 * without modifying or auto-applying any fuzzy matches.
 */
export function analyzeBuyerNamesForAudit(params: {
  verifiedAprJulTransactions: any[];
  targetCycleTransactions: any[];
  registry: BuyerAliasRegistry;
}): BuyerAuditItem[] {
  const verifiedBuyers = extractBuyerStatsFromTransactions(params.verifiedAprJulTransactions);
  const targetBuyers = extractBuyerStatsFromTransactions(params.targetCycleTransactions);

  const verifiedByNorm = new Map(verifiedBuyers.map((v) => [v.normName, v]));
  const verifiedByAliasNorm = new Map<string, typeof verifiedBuyers>();
  verifiedBuyers.forEach((v) => {
    const ak = normalizeForAliasMatch(v.buyerName);
    if (!verifiedByAliasNorm.has(ak)) verifiedByAliasNorm.set(ak, []);
    verifiedByAliasNorm.get(ak)!.push(v);
  });

  // Track how many target buyers map to the same verified buyer
  const targetMatchesPerVerified = new Map<string, number>();

  const preliminary = targetBuyers.map((tb, idx) => {
    const existingAlias = params.registry.records[tb.normName];
    if (existingAlias) {
      return {
        id: `audit_${idx}_${tb.normName}`,
        currentBuyerName: tb.buyerName,
        normBuyerName: tb.normName,
        place: tb.place,
        transactionCount: tb.txCount,
        suggestedVerifiedName: existingAlias.canonicalName,
        matchConfidence: 100,
        matchType: 'resolved' as BuyerAuditMatchType,
        reason: `Resolved (${existingAlias.status})`,
        isResolved: true,
        resolvedAction: (existingAlias.status === 'ignored'
          ? 'ignore'
          : existingAlias.status === 'new_buyer'
            ? 'keep_new'
            : existingAlias.status === 'renamed'
              ? 'rename'
              : 'accept') as BuyerAuditItem['resolvedAction'],
        targetCanonicalName: existingAlias.canonicalName,
      };
    }

    // 1. Exact verified match (already identical normalized name)
    const exactVerified = verifiedByNorm.get(tb.normName);
    if (exactVerified) {
      const isExactSameString = exactVerified.buyerName === tb.buyerName;
      if (isExactSameString) {
        return {
          id: `audit_${idx}_${tb.normName}`,
          currentBuyerName: tb.buyerName,
          normBuyerName: tb.normName,
          place: tb.place,
          transactionCount: tb.txCount,
          suggestedVerifiedName: exactVerified.buyerName,
          matchConfidence: 100,
          matchType: 'exact_match' as BuyerAuditMatchType,
          reason: 'Exact match with verified April–July buyer',
          isResolved: true,
          resolvedAction: 'accept' as const,
          targetCanonicalName: exactVerified.buyerName,
        };
      }
      targetMatchesPerVerified.set(
        exactVerified.normName,
        (targetMatchesPerVerified.get(exactVerified.normName) || 0) + 1
      );
      return {
        id: `audit_${idx}_${tb.normName}`,
        currentBuyerName: tb.buyerName,
        normBuyerName: tb.normName,
        place: tb.place,
        transactionCount: tb.txCount,
        suggestedVerifiedName: exactVerified.buyerName,
        matchConfidence: 100,
        matchType: 'exact_duplicate' as BuyerAuditMatchType,
        reason: 'Uppercase/lowercase or spacing variation of verified buyer',
        isResolved: false,
      };
    }

    // 2. Exact match after punctuation/& normalization
    const aliasKey = normalizeForAliasMatch(tb.buyerName);
    const aliasMatches = verifiedByAliasNorm.get(aliasKey);
    if (aliasMatches && aliasMatches.length > 0) {
      const best = aliasMatches[0];
      targetMatchesPerVerified.set(best.normName, (targetMatchesPerVerified.get(best.normName) || 0) + 1);
      return {
        id: `audit_${idx}_${tb.normName}`,
        currentBuyerName: tb.buyerName,
        normBuyerName: tb.normName,
        place: tb.place,
        transactionCount: tb.txCount,
        suggestedVerifiedName: best.buyerName,
        matchConfidence: 99,
        matchType: 'exact_duplicate' as BuyerAuditMatchType,
        reason: 'Punctuation / & vs AND / spacing variation of verified buyer',
        isResolved: false,
      };
    }

    // 3. Conservative fuzzy similarity against verified April-July buyers (require >= 85%)
    let bestVerified: (typeof verifiedBuyers)[0] | null = null;
    let bestScore = 0;
    let secondScore = 0;
    verifiedBuyers.forEach((vb) => {
      const s = computeBuyerNameSimilarity(tb.buyerName, vb.buyerName, tb.place, vb.place);
      if (s > bestScore) {
        secondScore = bestScore;
        bestScore = s;
        bestVerified = vb;
      } else if (s > secondScore) {
        secondScore = s;
      }
    });

    if (bestVerified && bestScore >= 85) {
      const vb = bestVerified as (typeof verifiedBuyers)[0];
      targetMatchesPerVerified.set(vb.normName, (targetMatchesPerVerified.get(vb.normName) || 0) + 1);
      const hasConflictingPlaces =
        tb.place !== '-' &&
        vb.place !== '-' &&
        normalizePartyName(tb.place) !== normalizePartyName(vb.place);
      const isAmbiguous =
        (secondScore >= 85 && bestScore - secondScore <= 4) ||
        bestScore < 95 ||
        hasConflictingPlaces;
      return {
        id: `audit_${idx}_${tb.normName}`,
        currentBuyerName: tb.buyerName,
        normBuyerName: tb.normName,
        place: tb.place,
        transactionCount: tb.txCount,
        suggestedVerifiedName: vb.buyerName,
        matchConfidence: bestScore,
        matchType: (isAmbiguous ? 'ambiguous_match' : 'suggested_correction') as BuyerAuditMatchType,
        reason: hasConflictingPlaces
          ? `Possible match (${bestScore}%) with conflicting Road (${tb.place} vs ${vb.place}) — manual review required`
          : bestScore < 95
            ? `Possible match (${bestScore}%) — manual review required`
            : isAmbiguous
              ? `Ambiguous match: multiple verified buyers scored near ${bestScore}%`
              : `Strong suggested correction (${bestScore}% match${tb.place !== '-' && normalizePartyName(tb.place) === normalizePartyName(vb.place) ? ', Road matches' : ''})`,
        isResolved: false,
      };
    }

    // 4. Possible duplicate among other target-cycle buyers (strict >= 88%)
    let bestPeer: (typeof targetBuyers)[0] | null = null;
    let bestPeerScore = 0;
    targetBuyers.forEach((other) => {
      if (other.normName === tb.normName) return;
      const s = computeBuyerNameSimilarity(tb.buyerName, other.buyerName, tb.place, other.place);
      if (s > bestPeerScore) {
        bestPeerScore = s;
        bestPeer = other;
      }
    });

    if (bestPeer && bestPeerScore >= 88) {
      const peer = bestPeer as (typeof targetBuyers)[0];
      return {
        id: `audit_${idx}_${tb.normName}`,
        currentBuyerName: tb.buyerName,
        normBuyerName: tb.normName,
        place: tb.place,
        transactionCount: tb.txCount,
        suggestedVerifiedName: peer.buyerName,
        matchConfidence: bestPeerScore,
        matchType: 'possible_duplicate' as BuyerAuditMatchType,
        reason: `Possible duplicate of August–November buyer "${peer.buyerName}" (${bestPeerScore}%)`,
        isResolved: false,
      };
    }

    // 5. New buyer without historical match
    return {
      id: `audit_${idx}_${tb.normName}`,
      currentBuyerName: tb.buyerName,
      normBuyerName: tb.normName,
      place: tb.place,
      transactionCount: tb.txCount,
      suggestedVerifiedName: '',
      matchConfidence: 0,
      matchType: 'new_buyer' as BuyerAuditMatchType,
      reason: 'New buyer with no April–July historical match',
      isResolved: false,
    };
  });

  // Upgrade matchType to multiple_to_one if >1 target names point to the same verified buyer
  return preliminary.map((item) => {
    if (!item.isResolved && item.suggestedVerifiedName && item.matchType !== 'ambiguous_match') {
      const vNorm = normalizePartyName(item.suggestedVerifiedName);
      if ((targetMatchesPerVerified.get(vNorm) || 0) > 1) {
        return {
          ...item,
          matchType: 'multiple_to_one',
          reason: `Multiple August–November names match "${item.suggestedVerifiedName}"`,
        };
      }
    }
    return item;
  });
}

/**
 * Multi-word, case-insensitive, punctuation-tolerant, alias-aware & bill-number search.
 */
export function matchesCollectionSearchQuery(params: {
  query: string;
  buyerName: string;
  place: string;
  billNos: string;
  autoBillNos?: string;
  aliases?: string[];
}): boolean {
  const rawQuery = params.query.trim();
  if (!rawQuery) return true;

  const tokens = rawQuery
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) return true;

  const searchableParts = [
    params.buyerName,
    normalizeForAliasMatch(params.buyerName),
    params.place,
    params.billNos,
    params.autoBillNos || '',
    ...(params.aliases || []),
    ...(params.aliases || []).map((a) => normalizeForAliasMatch(a)),
  ]
    .join(' ')
    .toLowerCase();

  return tokens.every((token) => {
    if (searchableParts.includes(token)) return true;
    const normToken = normalizeForAliasMatch(token);
    return normToken.length > 0 && searchableParts.includes(normToken);
  });
}
