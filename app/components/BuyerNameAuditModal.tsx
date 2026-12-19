'use client';

import React, { useMemo, useState } from 'react';
import PortalModal from './PortalModal';
import {
  BillingCycle,
  CycleCollectionEntriesData,
  GeneratedBillRecord,
  HISTORICAL_CYCLE_ID,
  NEW_CYCLE_ID,
  cleanDisplayName,
  encodeFirestoreDocId,
  normalizePartyName,
} from '../lib/billingCycles';
import {
  BuyerAliasAuditEntry,
  BuyerAliasRecord,
  BuyerAliasRegistry,
  BuyerAuditItem,
  analyzeBuyerNamesForAudit,
  buildVerifiedMasterBuyerReference,
  computeBuyerAuditSummary,
  saveBuyerAliasRegistryToLocalStorage,
} from '../lib/buyerAliases';
import {
  loadBulkBillingConfigFromLocalStorage,
} from '../lib/buyerPeriodConfig';
import {
  isFirebaseConfigured,
  saveBuyerAliasRegistryToFirestore,
  updateCycleTransactionBuyerNamesInFirestore,
} from '../lib/firebase';
import {
  buildBuyerComparisonReport,
  exportBuyerComparisonWorkbook,
} from '../lib/buyerComparisonReport';
import type { CycleCalcSettings } from '../lib/jointView';

export interface BuyerNameAuditModalProps {
  isOpen: boolean;
  onClose: () => void;
  activeCycle: BillingCycle;
  aprJulTransactions: any[];
  augNovTransactions: any[];
  aprJulCollectionEntries?: CycleCollectionEntriesData;
  augNovCollectionEntries: CycleCollectionEntriesData;
  aprJulSettings?: CycleCalcSettings;
  augNovSettings?: CycleCalcSettings;
  generatedBills?: Record<string, GeneratedBillRecord>;
  registry: BuyerAliasRegistry;
  onRegistryUpdated: (next: BuyerAliasRegistry) => void;
  onTransactionsUpdated?: (cycleId: string, updatedRows: any[]) => void;
}

type AuditFilterTab = 'all' | 'suggested' | 'duplicates' | 'ambiguous' | 'new' | 'resolved';

interface PendingDecision {
  action: 'accept' | 'select_different' | 'rename' | 'keep_new' | 'ignore';
  targetName: string;
}

export const BuyerNameAuditModal: React.FC<BuyerNameAuditModalProps> = ({
  isOpen,
  onClose,
  activeCycle,
  aprJulTransactions,
  augNovTransactions,
  aprJulCollectionEntries,
  augNovCollectionEntries,
  aprJulSettings,
  augNovSettings,
  generatedBills = {},
  registry,
  onRegistryUpdated,
  onTransactionsUpdated,
}) => {
  const [filterTab, setFilterTab] = useState<AuditFilterTab>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({});
  const [decisions, setDecisions] = useState<Record<string, PendingDecision>>({});
  const [showDryRunConfirm, setShowDryRunConfirm] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [applying, setApplying] = useState(false);
  const [exportingReport, setExportingReport] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');

  const verifiedMaster = useMemo(
    () => buildVerifiedMasterBuyerReference(aprJulTransactions),
    [aprJulTransactions]
  );

  const verifiedBuyerOptions = useMemo(
    () => verifiedMaster.map((b) => b.buyerName),
    [verifiedMaster]
  );

  const auditItems = useMemo(
    () =>
      analyzeBuyerNamesForAudit({
        verifiedAprJulTransactions: aprJulTransactions,
        targetCycleTransactions: augNovTransactions,
        registry,
      }),
    [aprJulTransactions, augNovTransactions, registry]
  );

  const auditSummary = useMemo(
    () => computeBuyerAuditSummary(verifiedMaster, auditItems),
    [verifiedMaster, auditItems]
  );

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return auditItems.filter((item) => {
      if (filterTab === 'suggested') {
        if (!['exact_duplicate', 'multiple_to_one', 'suggested_correction'].includes(item.matchType)) return false;
      } else if (filterTab === 'duplicates') {
        if (!['exact_duplicate', 'possible_duplicate', 'multiple_to_one'].includes(item.matchType)) return false;
      } else if (filterTab === 'ambiguous') {
        if (!['ambiguous_match', 'multiple_to_one'].includes(item.matchType)) return false;
      } else if (filterTab === 'new') {
        if (item.matchType !== 'new_buyer') return false;
      } else if (filterTab === 'resolved') {
        if (!item.isResolved) return false;
      }

      if (q) {
        const matchCur = item.currentBuyerName.toLowerCase().includes(q);
        const matchSug = item.suggestedVerifiedName.toLowerCase().includes(q);
        const matchPlace = item.place.toLowerCase().includes(q);
        if (!matchCur && !matchSug && !matchPlace) return false;
      }
      return true;
    });
  }, [auditItems, filterTab, searchQuery]);

  const counts = useMemo(() => {
    let suggested = 0;
    let duplicates = 0;
    let ambiguous = 0;
    let newBuyers = 0;
    let resolved = 0;
    auditItems.forEach((i) => {
      if (['exact_duplicate', 'multiple_to_one', 'suggested_correction'].includes(i.matchType)) suggested++;
      if (['exact_duplicate', 'possible_duplicate', 'multiple_to_one'].includes(i.matchType)) duplicates++;
      if (['ambiguous_match', 'multiple_to_one'].includes(i.matchType)) ambiguous++;
      if (i.matchType === 'new_buyer') newBuyers++;
      if (i.isResolved) resolved++;
    });
    return { all: auditItems.length, suggested, duplicates, ambiguous, newBuyers, resolved };
  }, [auditItems]);

  const setItemDecision = (item: BuyerAuditItem, action: PendingDecision['action'], targetName: string) => {
    setDecisions((prev) => ({
      ...prev,
      [item.normBuyerName]: { action, targetName: cleanDisplayName(targetName) },
    }));
    setSelectedIds((prev) => ({ ...prev, [item.normBuyerName]: true }));
  };

  const handleBulkSelectSuggested = () => {
    const nextSel: Record<string, boolean> = { ...selectedIds };
    const nextDec: Record<string, PendingDecision> = { ...decisions };
    filteredItems.forEach((item) => {
      if (
        !item.isResolved &&
        item.suggestedVerifiedName &&
        item.matchConfidence >= 95 &&
        item.matchType !== 'ambiguous_match' &&
        item.matchType !== 'possible_duplicate'
      ) {
        nextSel[item.normBuyerName] = true;
        if (!nextDec[item.normBuyerName]) {
          nextDec[item.normBuyerName] = { action: 'accept', targetName: item.suggestedVerifiedName };
        }
      }
    });
    setSelectedIds(nextSel);
    setDecisions(nextDec);
  };

  // Dry-run summary for selected corrections
  const dryRunPlan = useMemo(() => {
    const bulkCfg = loadBulkBillingConfigFromLocalStorage();
    const selectedItems = auditItems.filter((item) => selectedIds[item.normBuyerName]);

    return selectedItems.map((item) => {
      const dec = decisions[item.normBuyerName] || {
        action: item.suggestedVerifiedName ? 'accept' : 'keep_new',
        targetName: item.suggestedVerifiedName || item.currentBuyerName,
      };
      const canonicalName =
        dec.action === 'keep_new' || dec.action === 'ignore'
          ? item.currentBuyerName
          : cleanDisplayName(dec.targetName || item.suggestedVerifiedName || item.currentBuyerName);

      const srcId = encodeFirestoreDocId(item.normBuyerName);
      const tgtId = encodeFirestoreDocId(normalizePartyName(canonicalName));

      const hasAugPayment = Object.entries(augNovCollectionEntries.receivedAmountMap || {}).some(([k, v]) => {
        const b = k.split('::')[0] || '';
        return normalizePartyName(b) === item.normBuyerName && (parseFloat(v) || 0) > 0;
      });
      const hasBills = Object.values(generatedBills).some(
        (gb) => gb.side === 'buyer' && normalizePartyName(gb.partyName) === item.normBuyerName
      );
      const policyConflict =
        srcId !== tgtId &&
        Boolean(bulkCfg.policies[srcId] && bulkCfg.policies[tgtId] && bulkCfg.policies[srcId].policyType !== bulkCfg.policies[tgtId].policyType);

      return {
        item,
        decision: dec,
        canonicalName,
        permanentBuyerId: tgtId,
        affectedTxCount: item.transactionCount,
        hasAugPayment,
        hasBills,
        policyConflict,
      };
    });
  }, [auditItems, selectedIds, decisions, augNovCollectionEntries, generatedBills]);

  const hasAnyConflict = dryRunPlan.some((d) => d.hasAugPayment || d.policyConflict);

  const handleApplySelected = async () => {
    if (dryRunPlan.length === 0 || applying) return;
    setApplying(true);
    setStatusMsg('');
    try {
      const nowIso = new Date().toISOString();
      const nextRecords = { ...registry.records };
      const nextCanonicalById = { ...registry.canonicalById };
      const newAuditEntries: BuyerAliasAuditEntry[] = [];
      const txRenameMap = new Map<string, string>();

      dryRunPlan.forEach(({ item, decision, canonicalName, permanentBuyerId, affectedTxCount }) => {
        const status: BuyerAliasRecord['status'] =
          decision.action === 'ignore'
            ? 'ignored'
            : decision.action === 'keep_new'
              ? 'new_buyer'
              : decision.action === 'rename'
                ? 'renamed'
                : 'verified_match';

        const existingCanon = nextCanonicalById[permanentBuyerId];
        const aliasesSet = new Set<string>(existingCanon?.aliases || []);
        aliasesSet.add(item.currentBuyerName);

        const record: BuyerAliasRecord = {
          permanentBuyerId,
          canonicalName,
          verifiedName: status === 'verified_match' ? canonicalName : existingCanon?.verifiedName,
          aliases: Array.from(aliasesSet),
          place: item.place !== '-' ? item.place : existingCanon?.place,
          status,
          updatedAt: nowIso,
        };

        nextRecords[item.normBuyerName] = record;
        nextCanonicalById[permanentBuyerId] = record;

        if (status !== 'ignored' && normalizePartyName(canonicalName) !== item.normBuyerName) {
          txRenameMap.set(item.normBuyerName, canonicalName);
        }

        newAuditEntries.push({
          id: `alias_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          action: 'apply_mapping',
          sourceNames: [item.currentBuyerName],
          canonicalName,
          permanentBuyerId,
          affectedTxCount,
          timestamp: nowIso,
        });
      });

      const nextRegistry: BuyerAliasRegistry = {
        records: nextRecords,
        canonicalById: nextCanonicalById,
        auditHistory: [...newAuditEntries, ...registry.auditHistory],
        updatedAt: nowIso,
      };

      saveBuyerAliasRegistryToLocalStorage(nextRegistry);
      if (isFirebaseConfigured()) {
        await saveBuyerAliasRegistryToFirestore(nextRegistry);
      }

      // Safely consolidate August-November transactions (never modify April-July)
      if (txRenameMap.size > 0) {
        const firestoreUpdates: Array<{ txDocId: string; newBuyerName: string; originalBuyerName: string }> = [];
        const updatedAugRows = augNovTransactions.map((row) => {
          const rawBuyer = cleanDisplayName(row['BUYER NAME'] || row['BUYER NAMER'] || row['BUYER'] || row.buyer || '');
          const norm = normalizePartyName(rawBuyer);
          const targetName = txRenameMap.get(norm);
          if (!targetName) return row;
          const orig = row.__originalBuyerName || row._originalBuyerName || rawBuyer;
          if (row.__txDocId) {
            firestoreUpdates.push({ txDocId: row.__txDocId, newBuyerName: targetName, originalBuyerName: orig });
          }
          return {
            ...row,
            __originalBuyerName: orig,
            'BUYER NAME': targetName,
            _buyerNorm: normalizePartyName(targetName),
          };
        });

        if (isFirebaseConfigured() && firestoreUpdates.length > 0 && activeCycle.id !== HISTORICAL_CYCLE_ID) {
          await updateCycleTransactionBuyerNamesInFirestore(NEW_CYCLE_ID, firestoreUpdates);
        }
        onTransactionsUpdated?.(NEW_CYCLE_ID, updatedAugRows);
      }

      onRegistryUpdated(nextRegistry);
      setSelectedIds({});
      setShowDryRunConfirm(false);
      setStatusMsg(`Applied ${dryRunPlan.length} buyer name mapping(s) safely. April–July historical records were not modified.`);
    } catch (err: any) {
      setStatusMsg(`Failed to apply mappings: ${err?.message || 'Unknown error'}`);
    } finally {
      setApplying(false);
    }
  };

  const handleReverseMapping = async (entry: BuyerAliasAuditEntry) => {
    if (applying) return;
    setApplying(true);
    setStatusMsg('');
    try {
      const nowIso = new Date().toISOString();
      const nextRecords = { ...registry.records };
      const restoreMap = new Map<string, string>();

      entry.sourceNames.forEach((srcName) => {
        const srcNorm = normalizePartyName(srcName);
        delete nextRecords[srcNorm];
        restoreMap.set(normalizePartyName(entry.canonicalName), srcName);
      });

      const nextHistory = registry.auditHistory.map((h) =>
        h.id === entry.id ? { ...h, reversed: true } : h
      );
      nextHistory.unshift({
        id: `rev_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        action: 'reverse_mapping',
        sourceNames: entry.sourceNames,
        canonicalName: entry.canonicalName,
        permanentBuyerId: entry.permanentBuyerId,
        affectedTxCount: entry.affectedTxCount,
        timestamp: nowIso,
      });

      const nextRegistry: BuyerAliasRegistry = {
        records: nextRecords,
        canonicalById: registry.canonicalById,
        auditHistory: nextHistory,
        updatedAt: nowIso,
      };

      saveBuyerAliasRegistryToLocalStorage(nextRegistry);
      if (isFirebaseConfigured()) {
        await saveBuyerAliasRegistryToFirestore(nextRegistry);
      }

      // Restore original buyer name on August-November transactions where _originalBuyerName matches
      const firestoreUpdates: Array<{ txDocId: string; newBuyerName: string; originalBuyerName: string }> = [];
      const srcNamesSet = new Set(entry.sourceNames.map((s) => normalizePartyName(s)));
      const updatedAugRows = augNovTransactions.map((row) => {
        const orig = cleanDisplayName(row.__originalBuyerName || row._originalBuyerName || '');
        if (!orig || !srcNamesSet.has(normalizePartyName(orig))) return row;
        if (row.__txDocId) {
          firestoreUpdates.push({ txDocId: row.__txDocId, newBuyerName: orig, originalBuyerName: orig });
        }
        return {
          ...row,
          'BUYER NAME': orig,
          _buyerNorm: normalizePartyName(orig),
        };
      });

      if (isFirebaseConfigured() && firestoreUpdates.length > 0) {
        await updateCycleTransactionBuyerNamesInFirestore(NEW_CYCLE_ID, firestoreUpdates);
      }
      onTransactionsUpdated?.(NEW_CYCLE_ID, updatedAugRows);
      onRegistryUpdated(nextRegistry);
      setStatusMsg(`Reversed alias mapping for "${entry.sourceNames.join(', ')}".`);
    } catch (err: any) {
      setStatusMsg(`Failed to reverse mapping: ${err?.message || 'Unknown error'}`);
    } finally {
      setApplying(false);
    }
  };

  const handleExportComparisonReport = async () => {
    setExportingReport(true);
    setStatusMsg('');
    try {
      const report = buildBuyerComparisonReport({
        aprJulTransactions,
        augNovTransactions,
        aprJulSettings,
        augNovSettings,
        aprJulCollectionEntries,
        augNovCollectionEntries,
        registry,
      });
      await exportBuyerComparisonWorkbook(report);
      const s = report.summary;
      setStatusMsg(
        `Exported Buyer_Name_Comparison_Apr-Jul_vs_Aug-Nov_2026.xlsx (${s.totalVerifiedAprJulBuyers} Apr–Jul, ${s.totalAugNovBuyers} Aug–Nov, ${s.totalBuyersRequiringManualReview} requiring manual review).`
      );
    } catch (err: any) {
      setStatusMsg(err?.message || 'Failed to export Buyer Comparison Report.');
    } finally {
      setExportingReport(false);
    }
  };

  return (
    <>
      <PortalModal
        isOpen={isOpen}
        onClose={onClose}
        title="Review Buyer Names — August–November 2026 Audit"
        subtitle="Verified April–July 2026 buyer names are used as the master reference. Fuzzy matches are never applied automatically."
        maxWidth="1060px"
        borderColor="rgba(56, 189, 248, 0.45)"
        footer={
          <>
            <button
              type="button"
              onClick={handleExportComparisonReport}
              disabled={exportingReport}
              className="liquid-btn-secondary liquid-btn-compact"
            >
              {exportingReport ? 'Exporting...' : 'Export Buyer Comparison Report'}
            </button>
            <button
              type="button"
              onClick={() => setShowHistory((p) => !p)}
              className="liquid-btn-secondary liquid-btn-compact"
            >
              {showHistory ? 'Back to Audit Table' : `Audit History (${registry.auditHistory.length})`}
            </button>
            {!showHistory && (
              <button
                type="button"
                onClick={handleBulkSelectSuggested}
                className="liquid-btn-amber liquid-btn-compact"
              >
                Select All Suggested
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="liquid-btn-secondary liquid-btn-compact"
            >
              Close
            </button>
            {!showHistory && dryRunPlan.length > 0 && (
              <button
                type="button"
                onClick={() => setShowDryRunConfirm(true)}
                className="liquid-btn-primary liquid-btn-compact"
              >
                Review &amp; Apply Selected ({dryRunPlan.length})
              </button>
            )}
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', fontSize: '12.5px' }}>
          {statusMsg && (
            <div style={{ background: 'rgba(16,185,129,0.16)', border: '1px solid rgba(52,211,153,0.45)', color: '#6ee7b7', padding: '0.55rem 0.8rem', borderRadius: '8px', fontWeight: 600 }}>
              {statusMsg}
            </div>
          )}

          {showHistory ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
              {registry.auditHistory.length === 0 ? (
                <div style={{ color: '#94a3b8', padding: '1rem', textAlign: 'center' }}>No buyer name mappings applied yet.</div>
              ) : (
                registry.auditHistory.map((h) => (
                  <div
                    key={h.id}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '0.75rem',
                      padding: '0.6rem 0.85rem',
                      background: '#0f172a',
                      borderRadius: '8px',
                      border: '1px solid rgba(148,163,184,0.2)',
                    }}
                  >
                    <div>
                      <strong>{h.sourceNames.join(', ')}</strong> → <strong style={{ color: '#34d399' }}>{h.canonicalName}</strong>
                      <div style={{ fontSize: '11px', color: '#94a3b8' }}>
                        {h.action} · {h.affectedTxCount} txns · {new Date(h.timestamp).toLocaleString()} {h.reversed ? '· (Reversed)' : ''}
                      </div>
                    </div>
                    {h.action === 'apply_mapping' && !h.reversed && (
                      <button
                        type="button"
                        disabled={applying}
                        onClick={() => handleReverseMapping(h)}
                        className="liquid-btn-danger liquid-btn-compact"
                      >
                        Reverse
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          ) : (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '0.45rem', background: '#0f172a', padding: '0.6rem 0.75rem', borderRadius: '8px', border: '1px solid rgba(56,189,248,0.25)', fontSize: '11.5px' }}>
                <div>Verified Apr–Jul: <strong style={{ color: '#34d399' }}>{auditSummary.totalVerifiedAprJulBuyers}</strong></div>
                <div>Aug–Nov Buyers: <strong>{auditSummary.totalAugNovBuyers}</strong></div>
                <div>Exact Matches: <strong style={{ color: '#34d399' }}>{auditSummary.exactMatches}</strong></div>
                <div>Suggested: <strong style={{ color: '#fbbf24' }}>{auditSummary.suggestedCorrections}</strong></div>
                <div>Duplicates: <strong style={{ color: '#fca5a5' }}>{auditSummary.possibleDuplicates}</strong></div>
                <div>Ambiguous: <strong style={{ color: '#f59e0b' }}>{auditSummary.ambiguousMatches}</strong></div>
                <div>New Buyers: <strong style={{ color: '#38bdf8' }}>{auditSummary.newBuyers}</strong></div>
                <div>Unresolved: <strong style={{ color: auditSummary.unresolvedNames > 0 ? '#f87171' : '#34d399' }}>{auditSummary.unresolvedNames}</strong></div>
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', justifyContent: 'space-between', alignItems: 'center' }}>
                <div className="liquid-segmented-track" style={{ flexWrap: 'wrap' }}>
                  {(
                    [
                      ['all', `All (${counts.all})`],
                      ['suggested', `Suggested (${counts.suggested})`],
                      ['duplicates', `Duplicates (${counts.duplicates})`],
                      ['ambiguous', `Ambiguous (${counts.ambiguous})`],
                      ['new', `New Buyers (${counts.newBuyers})`],
                      ['resolved', `Resolved (${counts.resolved})`],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setFilterTab(key)}
                      className={`liquid-segmented-btn${filterTab === key ? ' active' : ''}`}
                      style={{ fontSize: '11.5px', padding: '5px 10px' }}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search buyer, suggestion, place..."
                  style={{
                    minWidth: '240px',
                    padding: '6px 10px',
                    borderRadius: '8px',
                    border: '1px solid #334155',
                    background: '#0f172a',
                    color: '#f8fafc',
                    fontSize: '12px',
                  }}
                />
              </div>

              <div style={{ maxHeight: '420px', overflowY: 'auto', border: '1px solid rgba(148,163,184,0.2)', borderRadius: '8px' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                  <thead style={{ background: '#0f172a', position: 'sticky', top: 0, zIndex: 20 }}>
                    <tr>
                      <th style={{ padding: '7px', width: '32px', textAlign: 'center' }}>Sel</th>
                      <th style={{ padding: '7px', textAlign: 'left' }}>August–November Name</th>
                      <th style={{ padding: '7px', textAlign: 'left' }}>Verified April–July Name</th>
                      <th style={{ padding: '7px', textAlign: 'left' }}>Road</th>
                      <th style={{ padding: '7px', textAlign: 'center' }}>Txns</th>
                      <th style={{ padding: '7px', textAlign: 'center' }}>Confidence</th>
                      <th style={{ padding: '7px', textAlign: 'left' }}>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredItems.length === 0 ? (
                      <tr>
                        <td colSpan={7} style={{ padding: '1.25rem', textAlign: 'center', color: '#94a3b8' }}>
                          No buyer names match the selected filter or search.
                        </td>
                      </tr>
                    ) : (
                      filteredItems.map((item) => {
                        const dec = decisions[item.normBuyerName];
                        const isChecked = Boolean(selectedIds[item.normBuyerName]);
                        const currentAction = dec?.action || (item.resolvedAction || '');
                        const targetValue = dec?.targetName ?? item.suggestedVerifiedName;

                        return (
                          <tr key={item.id} style={{ borderTop: '1px solid rgba(148,163,184,0.12)' }}>
                            <td style={{ padding: '6px', textAlign: 'center' }}>
                              <input
                                type="checkbox"
                                checked={isChecked}
                                onChange={(e) =>
                                  setSelectedIds((prev) => ({ ...prev, [item.normBuyerName]: e.target.checked }))
                                }
                              />
                            </td>
                            <td style={{ padding: '6px', fontWeight: 600 }}>
                              <div>{item.currentBuyerName}</div>
                              <div style={{ fontSize: '10.5px', color: '#94a3b8' }}>{item.reason}</div>
                            </td>
                            <td style={{ padding: '6px' }}>
                              {currentAction === 'select_different' ? (
                                <select
                                  value={targetValue}
                                  onChange={(e) => setItemDecision(item, 'select_different', e.target.value)}
                                  style={{ width: '100%', padding: '4px', background: '#0f172a', color: '#fff', border: '1px solid #334155', borderRadius: '5px', fontSize: '11.5px' }}
                                >
                                  <option value="">-- Select Verified Buyer --</option>
                                  {verifiedBuyerOptions.map((vb) => (
                                    <option key={vb} value={vb}>{vb}</option>
                                  ))}
                                </select>
                              ) : currentAction === 'rename' ? (
                                <input
                                  type="text"
                                  value={targetValue}
                                  onChange={(e) => setItemDecision(item, 'rename', e.target.value)}
                                  placeholder="Enter canonical name..."
                                  style={{ width: '100%', padding: '4px 6px', background: '#0f172a', color: '#fff', border: '1px solid #38bdf8', borderRadius: '5px', fontSize: '11.5px' }}
                                />
                              ) : (
                                <span style={{ color: item.suggestedVerifiedName ? '#34d399' : '#64748b', fontWeight: 600 }}>
                                  {targetValue || '—'}
                                </span>
                              )}
                            </td>
                            <td style={{ padding: '6px', color: '#38bdf8' }}>{item.place}</td>
                            <td style={{ padding: '6px', textAlign: 'center', fontWeight: 700 }}>{item.transactionCount}</td>
                            <td style={{ padding: '6px', textAlign: 'center' }}>
                              <span
                                style={{
                                  padding: '2px 7px',
                                  borderRadius: '999px',
                                  fontSize: '11px',
                                  fontWeight: 700,
                                  background:
                                    item.matchConfidence >= 95
                                      ? 'rgba(16,185,129,0.2)'
                                      : item.matchConfidence >= 72
                                        ? 'rgba(245,158,11,0.2)'
                                        : 'rgba(100,116,139,0.2)',
                                  color:
                                    item.matchConfidence >= 95
                                      ? '#34d399'
                                      : item.matchConfidence >= 72
                                        ? '#fbbf24'
                                        : '#94a3b8',
                                }}
                              >
                                {item.matchConfidence > 0 ? `${item.matchConfidence}%` : 'New'}
                              </span>
                            </td>
                            <td style={{ padding: '6px' }}>
                              <select
                                value={currentAction}
                                onChange={(e) => {
                                  const act = e.target.value as PendingDecision['action'];
                                  if (!act) return;
                                  const defTarget =
                                    act === 'accept'
                                      ? item.suggestedVerifiedName || item.currentBuyerName
                                      : act === 'keep_new' || act === 'ignore'
                                        ? item.currentBuyerName
                                        : targetValue || item.currentBuyerName;
                                  setItemDecision(item, act, defTarget);
                                }}
                                style={{ padding: '4px 6px', background: '#0f172a', color: '#f8fafc', border: '1px solid #334155', borderRadius: '5px', fontSize: '11.5px' }}
                              >
                                <option value="">Choose Action...</option>
                                {item.suggestedVerifiedName && <option value="accept">Accept Match</option>}
                                <option value="select_different">Select Different Buyer</option>
                                <option value="rename">Rename</option>
                                <option value="keep_new">Keep as New Buyer</option>
                                <option value="ignore">Ignore Suggestion</option>
                              </select>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </PortalModal>

      <PortalModal
        isOpen={showDryRunConfirm}
        onClose={() => !applying && setShowDryRunConfirm(false)}
        title="Dry-Run Preview: Apply Buyer Name Corrections"
        nested
        maxWidth="720px"
        borderColor="rgba(251, 191, 36, 0.5)"
        footer={
          <>
            <button
              type="button"
              disabled={applying}
              onClick={() => setShowDryRunConfirm(false)}
              className="liquid-btn-secondary liquid-btn-compact"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={applying}
              onClick={handleApplySelected}
              className="liquid-btn-primary liquid-btn-compact"
            >
              {applying ? 'Applying...' : `Apply Selected Corrections (${dryRunPlan.length})`}
            </button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem', fontSize: '12px' }}>
          {hasAnyConflict && (
            <div style={{ background: 'rgba(239,68,68,0.16)', border: '1px solid rgba(248,113,113,0.45)', borderRadius: '8px', padding: '0.6rem', color: '#fecaca' }}>
              <strong>Review Required:</strong> One or more selected buyers have existing August–November payments or conflicting billing policies. Verify before applying.
            </div>
          )}
          <div style={{ maxHeight: '280px', overflowY: 'auto', border: '1px solid rgba(148,163,184,0.2)', borderRadius: '8px' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11.5px' }}>
              <thead style={{ background: '#0f172a', position: 'sticky', top: 0 }}>
                <tr>
                  <th style={{ padding: '6px', textAlign: 'left' }}>Original Name</th>
                  <th style={{ padding: '6px', textAlign: 'left' }}>Canonical Name</th>
                  <th style={{ padding: '6px', textAlign: 'center' }}>Txns</th>
                  <th style={{ padding: '6px', textAlign: 'center' }}>Payments / Bills / Policy</th>
                </tr>
              </thead>
              <tbody>
                {dryRunPlan.map((d) => (
                  <tr key={d.item.id} style={{ borderTop: '1px solid rgba(148,163,184,0.12)' }}>
                    <td style={{ padding: '5px 6px' }}>{d.item.currentBuyerName}</td>
                    <td style={{ padding: '5px 6px', color: '#34d399', fontWeight: 700 }}>{d.canonicalName}</td>
                    <td style={{ padding: '5px 6px', textAlign: 'center' }}>{d.affectedTxCount}</td>
                    <td style={{ padding: '5px 6px', textAlign: 'center', color: d.hasAugPayment || d.policyConflict ? '#fbbf24' : '#94a3b8' }}>
                      {d.hasAugPayment ? 'Has Aug Payment · ' : ''}
                      {d.hasBills ? 'Has Bills · ' : ''}
                      {d.policyConflict ? 'Policy Conflict' : 'Clean'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </PortalModal>
    </>
  );
};

export default BuyerNameAuditModal;
