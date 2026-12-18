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

interface BillingCycleBarProps {
  cycles: BillingCycle[];
  activeCycle: BillingCycle;
  transactionCount: number;
  onSelectCycle: (cycleId: string) => void;
  onCreateCycle: (cycle: BillingCycle) => void;
  onStartReupload?: (batch: ImportBatchMeta) => void;
  onRestoreVersion?: (batch: ImportBatchMeta, version: ImportVersionRecord) => void;
}

export const BillingCycleBar: React.FC<BillingCycleBarProps> = ({
  cycles,
  activeCycle,
  transactionCount,
  onSelectCycle,
  onCreateCycle,
  onStartReupload,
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
      const { writtenCount } = await executeLegacyMigration(HISTORICAL_CYCLE_ID);
      const updatedReport = await dryRunLegacyMigration(HISTORICAL_CYCLE_ID);
      setMigrationReport(updatedReport);
      setMigrationStatusMsg(`Migrated ${writtenCount} buyer collection records into ${HISTORICAL_CYCLE_ID}. Legacy document preserved untouched.`);
    } catch (err: any) {
      setMigrationStatusMsg(`Migration failed: ${err?.message || 'Unknown error'}`);
    } finally {
      setMigrationLoading(false);
    }
  };

  const importHistory = activeCycle.importHistory || [];
  const years = Array.from({ length: 11 }, (_, i) => 2022 + i);

  return (
    <div
      style={{
        background: 'linear-gradient(135deg, rgba(30, 41, 59, 0.92), rgba(15, 23, 42, 0.96))',
        border: '1px solid rgba(59, 130, 246, 0.35)',
        borderRadius: '10px',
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
            style={{ fontSize: '12px', fontWeight: 700, color: '#93c5fd', textTransform: 'uppercase', letterSpacing: '0.04em' }}
          >
            Billing Cycle:
          </label>
          <select
            id="billing-cycle-select"
            value={activeCycle.id}
            onChange={(e) => onSelectCycle(e.target.value)}
            style={{
              background: '#0f172a',
              color: '#f8fafc',
              border: '1px solid rgba(59, 130, 246, 0.5)',
              borderRadius: '6px',
              padding: '6px 12px',
              fontSize: '13.5px',
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            {cycles.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({c.id})
              </option>
            ))}
          </select>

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
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
          <button
            type="button"
            onClick={handleOpenCreate}
            style={{
              background: 'linear-gradient(135deg, #3b82f6, #2563eb)',
              color: '#ffffff',
              border: 'none',
              borderRadius: '6px',
              padding: '6px 12px',
              fontSize: '12px',
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            + New Billing Cycle
          </button>

          <button
            type="button"
            onClick={() => setShowHistory((prev) => !prev)}
            style={{
              background: 'rgba(30, 41, 59, 0.9)',
              color: '#cbd5e1',
              border: '1px solid rgba(148, 163, 184, 0.35)',
              borderRadius: '6px',
              padding: '6px 12px',
              fontSize: '12px',
              fontWeight: 600,
              cursor: 'pointer',
            }}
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
                    {onStartReupload && (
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

      {showCreateModal && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 1200,
            background: 'rgba(2, 6, 23, 0.75)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '1rem',
          }}
        >
          <form
            onSubmit={handleCreateSubmit}
            style={{
              background: '#1e293b',
              border: '1px solid rgba(59, 130, 246, 0.45)',
              borderRadius: '12px',
              padding: '1.25rem',
              width: '100%',
              maxWidth: '440px',
              color: '#f8fafc',
              display: 'flex',
              flexDirection: 'column',
              gap: '0.85rem',
            }}
          >
            <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 700 }}>Create New Billing Cycle</h3>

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

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', marginTop: '0.25rem' }}>
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                style={{ padding: '7px 14px', borderRadius: '6px', background: '#334155', color: '#f8fafc', border: 'none', cursor: 'pointer' }}
              >
                Cancel
              </button>
              <button
                type="submit"
                style={{ padding: '7px 14px', borderRadius: '6px', background: '#2563eb', color: '#fff', border: 'none', fontWeight: 700, cursor: 'pointer' }}
              >
                Create Cycle
              </button>
            </div>
          </form>
        </div>
      )}

      {showMigrationModal && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 1200,
            background: 'rgba(2, 6, 23, 0.75)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '1rem',
          }}
        >
          <div
            style={{
              background: '#1e293b',
              border: '1px solid rgba(251, 191, 36, 0.45)',
              borderRadius: '12px',
              padding: '1.25rem',
              width: '100%',
              maxWidth: '540px',
              color: '#f8fafc',
              display: 'flex',
              flexDirection: 'column',
              gap: '0.75rem',
              fontSize: '13px',
            }}
          >
            <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 700 }}>
              Legacy Collection Migration (Dry-Run &amp; Confirm)
            </h3>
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
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <button
                type="button"
                onClick={() => setShowMigrationModal(false)}
                style={{ padding: '7px 14px', borderRadius: '6px', background: '#334155', color: '#f8fafc', border: 'none', cursor: 'pointer' }}
              >
                Close
              </button>
              {migrationReport && migrationReport.recordsToMigrateCount > 0 && (
                <button
                  type="button"
                  disabled={migrationLoading}
                  onClick={handleConfirmMigration}
                  style={{ padding: '7px 14px', borderRadius: '6px', background: '#d97706', color: '#fff', border: 'none', fontWeight: 700, cursor: 'pointer' }}
                >
                  Confirm &amp; Migrate ({migrationReport.recordsToMigrateCount})
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default BillingCycleBar;
