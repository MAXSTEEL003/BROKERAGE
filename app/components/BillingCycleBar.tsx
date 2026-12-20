'use client';

import React, { useState } from 'react';
import {
  BillingCycle,
  ImportBatchMeta,
  ImportVersionRecord,
  MONTH_NAMES,
  createBillingCycleId,
  createBillingCyclePeriodLabel,
  createBillingCycleShortLabel,
  HISTORICAL_CYCLE_ID,
} from '../lib/billingCycles';
import { formatKolkataTimestamp } from '../lib/buyerLedger';
import {
  dryRunLegacyMigration,
  executeLegacyMigration,
  MigrationDryRunReport,
} from '../lib/migration';
import {
  AuditProgressUpdate,
  CycleRecoveryDryRunPlan,
  executeCycleRecoveryPlan,
  fetchCycleRecoveryDryRun,
} from '../lib/cycleReconciliation';
import AppleGlassSelect from './AppleGlassSelect';
import PortalModal from './PortalModal';

interface BillingCycleBarProps {
  cycles: BillingCycle[];
  activeCycle: BillingCycle;
  transactionCount: number;
  onSelectCycle: (cycleId: string) => void;
  onCreateCycle: (cycle: BillingCycle) => void;
  onStartReupload?: (batch: ImportBatchMeta) => void;
  onOpenRepairDataset?: () => void;
  onRestoreVersion?: (batch: ImportBatchMeta, version: ImportVersionRecord) => void;
}

export const BillingCycleBar: React.FC<BillingCycleBarProps> = ({
  cycles,
  activeCycle,
  transactionCount,
  onSelectCycle,
  onCreateCycle,
  onStartReupload,
  onOpenRepairDataset,
  onRestoreVersion,
}) => {
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showMigrationModal, setShowMigrationModal] = useState(false);

  const [newName, setNewName] = useState('');
  const [startMonth, setStartMonth] = useState(1);
  const [startYear, setStartYear] = useState(activeCycle.startYear || 2026);
  const [endMonth, setEndMonth] = useState(3);
  const [endYear, setEndYear] = useState(activeCycle.startYear || 2026);
  const [createError, setCreateError] = useState('');

  const [migrationReport, setMigrationReport] = useState<MigrationDryRunReport | null>(null);
  const [migrationLoading, setMigrationLoading] = useState(false);
  const [migrationStatusMsg, setMigrationStatusMsg] = useState('');

  const [showRecoveryModal, setShowRecoveryModal] = useState(false);
  const [showConfirmRecoveryModal, setShowConfirmRecoveryModal] = useState(false);
  const [recoveryPlan, setRecoveryPlan] = useState<CycleRecoveryDryRunPlan | null>(null);
  const [recoveryLoading, setRecoveryLoading] = useState(false);
  const [recoveryStatusMsg, setRecoveryStatusMsg] = useState('');
  const [auditProgress, setAuditProgress] = useState<AuditProgressUpdate | null>(null);
  const [auditElapsedMs, setAuditElapsedMs] = useState(0);
  const recoveryAbortRef = React.useRef<AbortController | null>(null);
  const recoveryInFlightRef = React.useRef(false);

  const handleOpenCreate = () => {
    setCreateError('');
    setNewName('');
    setShowCreateModal(true);
  };

  const handleCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const startVal = startYear * 12 + startMonth;
    const endVal = endYear * 12 + endMonth;
    if (endVal < startVal) {
      setCreateError('End month/year must be on or after start month/year.');
      return;
    }

    const id = createBillingCycleId(startYear, startMonth, endYear, endMonth);
    if (cycles.some((c) => c.id === id)) {
      setCreateError(`A billing cycle with ID "${id}" already exists.`);
      return;
    }

    const periodLabel = createBillingCyclePeriodLabel(startYear, startMonth, endYear, endMonth);
    const shortLabel = createBillingCycleShortLabel(startYear, startMonth, endYear, endMonth);
    const cycle: BillingCycle = {
      id,
      name: newName.trim() || `${MONTH_NAMES[startMonth - 1]} – ${MONTH_NAMES[endMonth - 1]} ${startYear === endYear ? startYear : `${startYear}/${endYear}`}`,
      startMonth,
      startYear,
      endMonth,
      endYear,
      periodLabel,
      shortLabel,
      createdAt: new Date().toISOString(),
      isHistorical: false,
      importHistory: [],
      settings: {
        commissionType: 'fixed',
        commissionRate: 0.02,
        fixedRate: 11,
        calculationSide: 'buyer',
      },
    };

    onCreateCycle(cycle);
    setShowCreateModal(false);
  };

  const handleRunDryRun = async () => {
    setShowMigrationModal(true);
    setMigrationLoading(true);
    setMigrationStatusMsg('');
    try {
      const report = await dryRunLegacyMigration(HISTORICAL_CYCLE_ID);
      setMigrationReport(report);
    } catch (err: any) {
      setMigrationStatusMsg(`Dry-run failed: ${err?.message || 'Unknown error'}`);
    } finally {
      setMigrationLoading(false);
    }
  };

  const handleConfirmMigration = async () => {
    if (!migrationReport || migrationReport.recordsToMigrateCount === 0) return;
    setMigrationLoading(true);
    setMigrationStatusMsg('');
    try {
      const { writtenCount, ledgerWrittenCount } = await executeLegacyMigration(HISTORICAL_CYCLE_ID);
      const updatedReport = await dryRunLegacyMigration(HISTORICAL_CYCLE_ID);
      setMigrationReport(updatedReport);
      setMigrationStatusMsg(`Migrated ${writtenCount} buyer collection records and ${ledgerWrittenCount} historical ledger summaries into ${HISTORICAL_CYCLE_ID}. Legacy document preserved untouched.`);
    } catch (err: any) {
      setMigrationStatusMsg(`Migration failed: ${err?.message || 'Unknown error'}`);
    } finally {
      setMigrationLoading(false);
    }
  };

  const handleRunRecoveryDryRun = async () => {
    if (recoveryLoading) return;
    recoveryAbortRef.current?.abort();
    const controller = new AbortController();
    recoveryAbortRef.current = controller;

    setShowRecoveryModal(true);
    setRecoveryLoading(true);
    setRecoveryPlan(null);
    setRecoveryStatusMsg('');
    setAuditElapsedMs(0);
    setAuditProgress({
      stage: 'loading_collections',
      message: 'Loading collection records...',
      completed: 0,
      total: 0,
      elapsedMs: 0,
    });

    const startTime = Date.now();
    const timer = window.setInterval(() => {
      setAuditElapsedMs(Date.now() - startTime);
    }, 200);

    try {
      const plan = await fetchCycleRecoveryDryRun({
        concurrency: 10,
        signal: controller.signal,
        onProgress: (update) => {
          setAuditProgress(update);
        },
      });
      setRecoveryPlan(plan);
      setAuditElapsedMs(plan.auditMetrics?.totalDurationMs ?? Date.now() - startTime);
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        setRecoveryStatusMsg('Audit cancelled by administrator.');
      } else {
        setRecoveryStatusMsg(`Dry-run failed: ${err?.message || 'Unknown error'}`);
      }
    } finally {
      window.clearInterval(timer);
      recoveryAbortRef.current = null;
      setRecoveryLoading(false);
    }
  };

  const handleCancelRecoveryDryRun = () => {
    recoveryAbortRef.current?.abort();
  };

  const handleDownloadRecoveryBackup = () => {
    if (!recoveryPlan) return;
    const blob = new Blob([JSON.stringify(recoveryPlan.backupSnapshot, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `brokerage_collection_backup_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExecuteRecovery = async () => {
    if (!recoveryPlan || recoveryPlan.corrections.length === 0 || recoveryInFlightRef.current) return;
    recoveryInFlightRef.current = true;
    setShowConfirmRecoveryModal(false);
    setRecoveryLoading(true);
    setRecoveryStatusMsg('');
    try {
      const { aprJulRestored, augCleared, skippedStale } = await executeCycleRecoveryPlan(recoveryPlan);
      const updated = await fetchCycleRecoveryDryRun();
      setRecoveryPlan(updated);
      setRecoveryStatusMsg(
        `Approved recovery complete: restored ${aprJulRestored} April–July entries, cleared ${augCleared} contaminated August entries${skippedStale ? `, skipped ${skippedStale} stale records` : ''}. All stale local caches invalidated.`
      );
    } catch (err: any) {
      setRecoveryStatusMsg(`Recovery failed: ${err?.message || 'Unknown error'}`);
    } finally {
      recoveryInFlightRef.current = false;
      setRecoveryLoading(false);
    }
  };

  const importHistory = activeCycle.isJointView
    ? cycles
        .filter((c) => !c.isJointView && (!activeCycle.sourceCycleIds || activeCycle.sourceCycleIds.includes(c.id)))
        .flatMap((c) => c.importHistory || [])
    : activeCycle.importHistory || [];
  const years = Array.from({ length: 11 }, (_, i) => 2022 + i);

  return (
    <div
      className="liquid-glass-panel liquid-enter"
      style={{
        borderRadius: '12px',
        padding: '0.85rem 1.1rem',
        marginBottom: '1rem',
        display: 'flex',
        flexDirection: 'column',
        gap: '0.65rem',
      }}
    >
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '0.75rem',
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.75rem' }}>
          <label
            htmlFor="billing-cycle-select"
            style={{ fontSize: '12px', fontWeight: 700, color: '#FF3B30', textTransform: 'uppercase', letterSpacing: '0.04em' }}
          >
            Billing Cycle:
          </label>
          <div style={{ minWidth: '280px' }}>
            <AppleGlassSelect
              id="billing-cycle-select"
              value={activeCycle.id}
              onChange={(val) => onSelectCycle(val)}
              searchable={false}
              triggerStyle={{ fontWeight: 600 }}
              options={cycles.map((c) => ({
                value: c.id,
                label: `${c.name} (${c.id})`,
              }))}
            />
          </div>

          <span
            style={{
              background: 'rgba(16, 185, 129, 0.15)',
              border: '1px solid rgba(16, 185, 129, 0.4)',
              color: '#34d399',
              padding: '4px 10px',
              borderRadius: '999px',
              fontSize: '12px',
              fontWeight: 600,
            }}
          >
            Active Period: {activeCycle.periodLabel} · {transactionCount} txns
          </span>
          {activeCycle.isJointView && (
            <span
              style={{
                background: 'rgba(59, 130, 246, 0.18)',
                border: '1px solid rgba(96, 165, 250, 0.45)',
                color: '#93c5fd',
                padding: '4px 10px',
                borderRadius: '999px',
                fontSize: '12px',
                fontWeight: 600,
              }}
            >
              Joint View (Read-Only)
            </span>
          )}
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
          <button
            type="button"
            onClick={handleOpenCreate}
            className="liquid-btn-primary liquid-btn-compact"
          >
            + New Billing Cycle
          </button>

          <button
            type="button"
            onClick={() => setShowHistory((prev) => !prev)}
            className="liquid-btn-secondary liquid-btn-compact"
          >
            Import History ({importHistory.length})
          </button>

          {activeCycle.id === HISTORICAL_CYCLE_ID && (
            <button
              type="button"
              onClick={handleRunDryRun}
              style={{
                background: 'rgba(217, 119, 6, 0.18)',
                color: '#fbbf24',
                border: '1px solid rgba(251, 191, 36, 0.4)',
                borderRadius: '6px',
                padding: '6px 12px',
                fontSize: '12px',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Legacy Migration
            </button>
          )}

          {!activeCycle.isJointView && onOpenRepairDataset && (
            <button
              type="button"
              onClick={onOpenRepairDataset}
              className="liquid-btn-secondary liquid-btn-compact"
              title="Repair missing Road/Place fields or reconcile corrected Excel dataset"
            >
              🛠 Repair / Re-seed Dataset
            </button>
          )}

          {!activeCycle.isJointView && (
            <button
              type="button"
              onClick={handleRunRecoveryDryRun}
              style={{
                background: 'rgba(59, 130, 246, 0.18)',
                color: '#93c5fd',
                border: '1px solid rgba(96, 165, 250, 0.4)',
                borderRadius: '6px',
                padding: '6px 12px',
                fontSize: '12px',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Reconciliation Audit (Dry-Run)
            </button>
          )}
        </div>
      </div>

      {showHistory && (
        <div
          style={{
            background: 'rgba(15, 23, 42, 0.85)',
            border: '1px solid rgba(148, 163, 184, 0.25)',
            borderRadius: '8px',
            padding: '0.75rem',
            fontSize: '12px',
            color: '#cbd5e1',
          }}
        >
          <div style={{ fontWeight: 700, marginBottom: '0.4rem', color: '#f8fafc' }}>
            Import History — {activeCycle.name}
          </div>
          {importHistory.length === 0 ? (
            <div style={{ color: '#94a3b8' }}>No Excel files imported into this cycle yet.</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
              {importHistory.map((batch) => (
                <div
                  key={batch.datasetId || batch.id}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.35rem',
                    padding: '8px 10px',
                    background: 'rgba(30, 41, 59, 0.7)',
                    borderRadius: '6px',
                    border: '1px solid rgba(148, 163, 184, 0.2)',
                  }}
                >
                  <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                    <div>
                      <strong>{batch.fileName}</strong> ({batch.sheetNames.join(', ')}) ·{' '}
                      <span style={{ color: '#93c5fd', fontWeight: 700 }}>v{batch.version || 1}</span> ·{' '}
                      <span style={{ color: '#34d399' }}>{batch.uploadPeriod || activeCycle.periodLabel}</span> ·{' '}
                      <span>{batch.transactionCount ?? batch.importedRowCount} txns</span>
                    </div>
                    {onStartReupload && !activeCycle.isJointView && (
                      <button
                        type="button"
                        onClick={() => onStartReupload(batch)}
                        style={{
                          padding: '4px 10px',
                          borderRadius: '5px',
                          background: '#2563eb',
                          color: '#fff',
                          border: 'none',
                          fontSize: '11.5px',
                          fontWeight: 700,
                          cursor: 'pointer',
                        }}
                      >
                        ↻ Re-upload / Edit Import
                      </button>
                    )}
                  </div>
                  <div style={{ fontSize: '11px', color: '#94a3b8', display: 'flex', flexWrap: 'wrap', gap: '0.85rem' }}>
                    <span>Uploaded: {formatKolkataTimestamp(batch.importedAt)}</span>
                    <span>Last Updated: {formatKolkataTimestamp(batch.lastUpdatedAt || batch.importedAt)}</span>
                    {batch.dateFilter && (
                      <span>
                        Date Filter:{' '}
                        {batch.dateFilter.mode === 'all'
                          ? 'All'
                          : batch.dateFilter.mode === 'months'
                          ? batch.dateFilter.selectedMonths.join(', ')
                          : `${batch.dateFilter.customFrom || '...'} to ${batch.dateFilter.customTo || '...'}`}
                      </span>
                    )}
                    <span>Skipped Dupes: {batch.duplicateSkippedCount} | Out-of-Period: {batch.outOfPeriodCount} | Invalid Dates: {batch.invalidDateCount}</span>
                  </div>
                  {batch.versions && batch.versions.length > 1 && (
                    <div style={{ marginTop: '4px', paddingTop: '4px', borderTop: '1px solid rgba(255,255,255,0.08)', fontSize: '11px' }}>
                      <strong style={{ color: '#cbd5e1' }}>Version History:</strong>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', marginTop: '3px' }}>
                        {batch.versions.map((v) => (
                          <div key={v.version} style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                            <span style={{ color: '#94a3b8' }}>
                              v{v.version} ({v.fileName}) · {formatKolkataTimestamp(v.reuploadedAt)} · +{v.addedCount} / ~{v.modifiedCount} / -{v.missingCount} / ?{v.ambiguousCount}
                              {v.affectedBillRefs.length > 0 ? ` · Affected Bills: ${v.affectedBillRefs.map((b) => `#${b.billNo}`).join(', ')}` : ''}
                            </span>
                            {onRestoreVersion && (v.hasSnapshot || v.snapshotRows) && v.version !== (batch.version || 1) && (
                              <button
                                type="button"
                                onClick={() => onRestoreVersion(batch, v)}
                                style={{
                                  padding: '2px 8px',
                                  borderRadius: '4px',
                                  background: '#334155',
                                  color: '#e2e8f0',
                                  border: '1px solid rgba(148,163,184,0.35)',
                                  fontSize: '10.5px',
                                  cursor: 'pointer',
                                }}
                              >
                                Restore v{v.version}
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <PortalModal
        isOpen={showCreateModal}
        onClose={() => setShowCreateModal(false)}
        title="Create New Billing Cycle"
        maxWidth="440px"
        borderColor="rgba(59, 130, 246, 0.45)"
        footer={
          <>
            <button
              type="button"
              onClick={() => setShowCreateModal(false)}
              className="liquid-btn-secondary liquid-btn-compact"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="create-billing-cycle-form"
              className="liquid-btn-primary liquid-btn-compact"
            >
              Create Cycle
            </button>
          </>
        }
      >
        <form
          id="create-billing-cycle-form"
          onSubmit={handleCreateSubmit}
          style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}
        >
          <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
            Cycle Name (optional)
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="e.g. January – March 2027"
              style={{ padding: '7px 10px', borderRadius: '6px', background: '#0f172a', color: '#f8fafc', border: '1px solid #334155' }}
            />
          </label>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
              Start Month
              <select
                value={startMonth}
                onChange={(e) => setStartMonth(Number(e.target.value))}
                style={{ padding: '7px', borderRadius: '6px', background: '#0f172a', color: '#f8fafc', border: '1px solid #334155' }}
              >
                {MONTH_NAMES.map((m, i) => (
                  <option key={m} value={i + 1}>{m}</option>
                ))}
              </select>
            </label>

            <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
              Start Year
              <select
                value={startYear}
                onChange={(e) => setStartYear(Number(e.target.value))}
                style={{ padding: '7px', borderRadius: '6px', background: '#0f172a', color: '#f8fafc', border: '1px solid #334155' }}
              >
                {years.map((y) => (
                  <option key={y} value={y}>{y}</option>
                ))}
              </select>
            </label>

            <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
              End Month
              <select
                value={endMonth}
                onChange={(e) => setEndMonth(Number(e.target.value))}
                style={{ padding: '7px', borderRadius: '6px', background: '#0f172a', color: '#f8fafc', border: '1px solid #334155' }}
              >
                {MONTH_NAMES.map((m, i) => (
                  <option key={m} value={i + 1}>{m}</option>
                ))}
              </select>
            </label>

            <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
              End Year
              <select
                value={endYear}
                onChange={(e) => setEndYear(Number(e.target.value))}
                style={{ padding: '7px', borderRadius: '6px', background: '#0f172a', color: '#f8fafc', border: '1px solid #334155' }}
              >
                {years.map((y) => (
                  <option key={y} value={y}>{y}</option>
                ))}
              </select>
            </label>
          </div>

          <div style={{ fontSize: '12px', color: '#94a3b8' }}>
            Permanent Cycle ID: <code>{createBillingCycleId(startYear, startMonth, endYear, endMonth)}</code>
          </div>

          {createError && (
            <div style={{ color: '#f87171', fontSize: '12px', fontWeight: 600 }}>{createError}</div>
          )}
        </form>
      </PortalModal>

      <PortalModal
        isOpen={showMigrationModal}
        onClose={() => setShowMigrationModal(false)}
        title="Legacy Collection Migration (Dry-Run & Confirm)"
        maxWidth="540px"
        borderColor="rgba(251, 191, 36, 0.45)"
        footer={
          <>
            <button
              type="button"
              onClick={() => setShowMigrationModal(false)}
              className="liquid-btn-secondary liquid-btn-compact"
            >
              Close
            </button>
            {migrationReport && migrationReport.recordsToMigrateCount > 0 && (
              <button
                type="button"
                disabled={migrationLoading}
                onClick={handleConfirmMigration}
                className="liquid-btn-amber liquid-btn-compact"
              >
                Confirm &amp; Migrate ({migrationReport.recordsToMigrateCount})
              </button>
            )}
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', fontSize: '13px' }}>
          {migrationLoading && <div>Checking Firestore legacy records...</div>}
          {migrationReport && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', background: '#0f172a', padding: '0.75rem', borderRadius: '8px' }}>
              <div>Target Cycle: <strong>{migrationReport.targetCycleId}</strong></div>
              <div>Legacy Document Exists: <strong>{migrationReport.legacyDocExists ? 'Yes' : 'No'}</strong></div>
              <div>Source Unique Buyers: <strong>{migrationReport.sourceCounts.uniqueBuyers}</strong></div>
              <div>Already Migrated (Skipped): <strong>{migrationReport.existingMigratedCount}</strong></div>
              <div>Pending Migration: <strong>{migrationReport.recordsToMigrateCount}</strong></div>
              <div>Source Received Total: <strong>₹{migrationReport.sourceReceivedTotal.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</strong></div>
              <div>Pending Migrated Received Total: <strong>₹{migrationReport.migratedReceivedTotal.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</strong></div>
              <div>Ambiguous Records Flagged: <strong>{migrationReport.ambiguousRecords.length}</strong></div>
            </div>
          )}
          {migrationStatusMsg && (
            <div style={{ color: '#34d399', fontWeight: 600 }}>{migrationStatusMsg}</div>
          )}
        </div>
      </PortalModal>

      <PortalModal
        isOpen={showRecoveryModal}
        onClose={() => {
          if (recoveryLoading) handleCancelRecoveryDryRun();
          setShowRecoveryModal(false);
        }}
        title="Cycle Collection Reconciliation & Recovery (Dry-Run)"
        subtitle="Read-only inspection of April–July 2026 and August–November 2026 collection records."
        maxWidth="900px"
        borderColor="rgba(96, 165, 250, 0.45)"
        footer={
          <>
            {recoveryLoading && (
              <button
                type="button"
                onClick={handleCancelRecoveryDryRun}
                className="liquid-btn-amber liquid-btn-compact"
              >
                Cancel Audit
              </button>
            )}
            {recoveryPlan && (
              <button
                type="button"
                onClick={handleDownloadRecoveryBackup}
                className="liquid-btn-success liquid-btn-compact"
              >
                Download JSON Backup
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                if (recoveryLoading) handleCancelRecoveryDryRun();
                setShowRecoveryModal(false);
              }}
              className="liquid-btn-secondary liquid-btn-compact"
            >
              Close
            </button>
            {recoveryPlan && recoveryPlan.corrections.length > 0 && (
              <button
                type="button"
                disabled={recoveryLoading || Boolean(recoveryPlan.isIncompleteAudit)}
                title={
                  recoveryPlan.isIncompleteAudit
                    ? 'Recovery disabled: incomplete audit due to failed Firestore reads'
                    : undefined
                }
                onClick={() => setShowConfirmRecoveryModal(true)}
                className="liquid-btn-danger liquid-btn-compact"
              >
                Approve &amp; Execute Recovery ({recoveryPlan.corrections.length})
              </button>
            )}
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem', fontSize: '12.5px' }}>
          {recoveryLoading && (
            <div style={{ background: '#0f172a', border: '1px solid rgba(56,189,248,0.35)', borderRadius: '8px', padding: '0.75rem', display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#93c5fd', fontWeight: 600 }}>
                  <span className="liquid-spinner" />
                  {auditProgress?.message || 'Loading collection records...'}
                </span>
                <span style={{ fontFamily: 'monospace', color: '#94a3b8' }}>
                  {(auditElapsedMs / 1000).toFixed(1)}s
                </span>
              </div>
              {auditProgress && auditProgress.total > 0 && (
                <div style={{ width: '100%', height: '6px', background: '#1e293b', borderRadius: '999px', overflow: 'hidden' }}>
                  <div
                    style={{
                      width: `${Math.min(100, Math.round((auditProgress.completed / auditProgress.total) * 100))}%`,
                      height: '100%',
                      background: 'linear-gradient(90deg, #38bdf8, #34d399)',
                      transition: 'width 150ms ease-out',
                    }}
                  />
                </div>
              )}
            </div>
          )}
          {recoveryPlan && (
            <>
              {recoveryPlan.isIncompleteAudit && (
                <div style={{ background: 'rgba(239,68,68,0.18)', border: '1px solid rgba(248,113,113,0.55)', borderRadius: '8px', padding: '0.65rem', color: '#fecaca', fontSize: '12px' }}>
                  <strong>Incomplete Audit Warning:</strong>{' '}
                  {recoveryPlan.failedLedgerBuyerIds?.length || 0} buyer ledger read(s) failed and cannot be assumed empty. Recovery approval is disabled until all required reads succeed.
                </div>
              )}
              {recoveryPlan.auditMetrics && (
                <div style={{ fontSize: '11.5px', color: '#94a3b8', display: 'flex', flexWrap: 'wrap', gap: '0.75rem' }}>
                  <span>Status: <strong style={{ color: '#34d399' }}>Audit completed</strong></span>
                  <span>Elapsed: <strong>{(recoveryPlan.auditMetrics.totalDurationMs / 1000).toFixed(2)}s</strong></span>
                  <span>Collections: <strong>{recoveryPlan.auditMetrics.collectionFetchMs}ms</strong></span>
                  <span>Ledgers ({recoveryPlan.auditMetrics.uniqueBuyerCount}): <strong>{recoveryPlan.auditMetrics.ledgerFetchMs}ms</strong></span>
                  <span>Queries: <strong>{recoveryPlan.auditMetrics.firestoreQueryCount}</strong></span>
                </div>
              )}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: '0.5rem', background: '#0f172a', padding: '0.75rem', borderRadius: '8px' }}>
                <div>Legacy Buyers: <strong>{recoveryPlan.legacyBuyerCount}</strong></div>
                <div>Legacy Total: <strong>₹{recoveryPlan.legacyTotalReceived.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</strong></div>
                <div>Apr–Jul Existing: <strong>₹{recoveryPlan.aprJulExistingTotal.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</strong></div>
                <div>Aug–Nov Existing: <strong>₹{recoveryPlan.augNovExistingTotal.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</strong></div>
                <div>Proposed Corrections: <strong>{recoveryPlan.corrections.length}</strong></div>
                <div>Flagged Conflicts: <strong style={{ color: recoveryPlan.conflicts.length > 0 ? '#f87171' : '#34d399' }}>{recoveryPlan.conflicts.length}</strong></div>
                <div>Aug Ledger Credits: <strong style={{ color: recoveryPlan.ledgerContaminatedCredits.length > 0 ? '#fbbf24' : '#34d399' }}>{recoveryPlan.ledgerContaminatedCredits.length}</strong></div>
              </div>
              {recoveryPlan.conflicts.length > 0 && (
                <div style={{ background: 'rgba(239,68,68,0.14)', border: '1px solid rgba(248,113,113,0.4)', borderRadius: '8px', padding: '0.6rem', color: '#fecaca', fontSize: '11.5px' }}>
                  <strong>Conflicting Legacy Fields Flagged ({recoveryPlan.conflicts.length}) — excluded from auto-correction:</strong>{' '}
                  {recoveryPlan.conflicts.map((cf) => `${cf.buyerOrKey} (nested: ${cf.nestedValue}, dotted: ${cf.dottedValue})`).join('; ')}
                </div>
              )}
              {recoveryPlan.corrections.length > 0 ? (
                <div style={{ maxHeight: '340px', overflowY: 'auto', border: '1px solid rgba(148,163,184,0.2)', borderRadius: '8px' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11.5px' }}>
                    <thead style={{ background: '#0f172a', position: 'sticky', top: 0, zIndex: 20 }}>
                      <tr>
                        <th style={{ padding: '6px', textAlign: 'left' }}>Buyer</th>
                        <th style={{ padding: '6px', textAlign: 'left' }}>Cycle</th>
                        <th style={{ padding: '6px', textAlign: 'right' }}>Existing</th>
                        <th style={{ padding: '6px', textAlign: 'right' }}>Correct</th>
                        <th style={{ padding: '6px', textAlign: 'right' }}>Diff</th>
                        <th style={{ padding: '6px', textAlign: 'left' }}>Proposed Correction</th>
                      </tr>
                    </thead>
                    <tbody>
                      {recoveryPlan.corrections.map((c, idx) => (
                        <tr key={`${c.cycleId}-${c.docId}-${idx}`} style={{ borderTop: '1px solid rgba(148,163,184,0.12)' }}>
                          <td style={{ padding: '5px 6px' }}>{c.buyerName}</td>
                          <td style={{ padding: '5px 6px', fontFamily: 'monospace', fontSize: '10.5px' }}>{c.cycleId}</td>
                          <td style={{ padding: '5px 6px', textAlign: 'right' }}>₹{c.existingReceivedAmount.toFixed(2)}</td>
                          <td style={{ padding: '5px 6px', textAlign: 'right', color: '#34d399' }}>₹{c.correctReceivedAmount.toFixed(2)}</td>
                          <td style={{ padding: '5px 6px', textAlign: 'right', color: c.difference < 0 ? '#f87171' : '#fbbf24' }}>{c.difference >= 0 ? '+' : ''}₹{c.difference.toFixed(2)}</td>
                          <td style={{ padding: '5px 6px', color: '#cbd5e1' }}>{c.proposedCorrection}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div style={{ color: '#34d399', fontWeight: 600 }}>
                  No discrepancies detected. April–July matches legacy backup and August–November has ₹0.00 received.
                </div>
              )}
            </>
          )}
          {recoveryStatusMsg && (
            <div style={{ color: '#34d399', fontWeight: 600 }}>{recoveryStatusMsg}</div>
          )}
        </div>
      </PortalModal>

      <PortalModal
        isOpen={showConfirmRecoveryModal}
        onClose={() => !recoveryLoading && setShowConfirmRecoveryModal(false)}
        title="Confirm Production Recovery"
        nested
        maxWidth="460px"
        borderColor="rgba(239, 68, 68, 0.55)"
        footer={
          <>
            <button
              type="button"
              disabled={recoveryLoading}
              onClick={() => setShowConfirmRecoveryModal(false)}
              className="liquid-btn-secondary liquid-btn-compact"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={recoveryLoading}
              onClick={handleExecuteRecovery}
              className="liquid-btn-danger liquid-btn-compact"
            >
              {recoveryLoading ? 'Executing...' : 'Yes, Execute Recovery'}
            </button>
          </>
        }
      >
        <div style={{ fontSize: '13px', color: '#e2e8f0', lineHeight: 1.5 }}>
          This will apply <strong>{recoveryPlan?.corrections.length || 0}</strong> verified corrections to Firestore (preserving transactions, generated bills, and buyer policies). Make sure you have downloaded the JSON backup first.
        </div>
      </PortalModal>
    </div>
  );
};

export default BillingCycleBar;
