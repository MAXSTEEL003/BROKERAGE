'use client';

import React, { useMemo, useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import {
  BillingCycle,
  ImportBatchMeta,
  ImportDateFilter,
} from '../lib/billingCycles';
import {
  BilledTransactionRef,
  ReconciliationResult,
  WorkbookSheetSummary,
  analyzeWorkbookForCycle,
  filterSheetRowsByDateSelection,
  reconcileReuploadDataset,
} from '../lib/excelReupload';
import { formatKolkataTimestamp } from '../lib/buyerLedger';

interface ReuploadModalProps {
  activeCycle: BillingCycle;
  targetBatch: ImportBatchMeta;
  existingCycleTransactions: any[];
  billedTxIndex: Map<string, BilledTransactionRef>;
  commissionType: 'fixed' | 'percentage';
  commissionRate: number;
  fixedRate: number;
  onConfirmReupload: (params: {
    datasetId: string;
    fileName: string;
    sheetNames: string[];
    dateFilter: ImportDateFilter;
    reconciliation: ReconciliationResult;
  }) => Promise<void>;
  onClose: () => void;
}

export const ReuploadModal: React.FC<ReuploadModalProps> = ({
  activeCycle,
  targetBatch,
  existingCycleTransactions,
  billedTxIndex,
  commissionType,
  commissionRate,
  fixedRate,
  onConfirmReupload,
  onClose,
}) => {
  const fileRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  const [applying, setApplying] = useState(false);

  const [parsedFile, setParsedFile] = useState<{
    fileName: string;
    sheetSummaries: WorkbookSheetSummary[];
    selectedSheets: string[];
  } | null>(null);

  const [dateFilter, setDateFilter] = useState<ImportDateFilter>(
    () => targetBatch.dateFilter || { mode: 'all', selectedMonths: [], customFrom: '', customTo: '' }
  );

  const existingDatasetRows = useMemo(() => {
    const dsId = targetBatch.datasetId || targetBatch.id;
    const matched = existingCycleTransactions.filter((r) => r.__datasetId === dsId);
    if (matched.length === 0 && (activeCycle.importHistory?.length || 0) <= 1) {
      return existingCycleTransactions;
    }
    return matched;
  }, [existingCycleTransactions, targetBatch, activeCycle.importHistory]);

  const filteredSelection = useMemo(() => {
    if (!parsedFile) return null;
    return filterSheetRowsByDateSelection(
      parsedFile.sheetSummaries,
      parsedFile.selectedSheets,
      dateFilter,
      activeCycle
    );
  }, [parsedFile, dateFilter, activeCycle]);

  const reconciliation = useMemo(() => {
    if (!parsedFile || !filteredSelection) return null;
    return reconcileReuploadDataset({
      datasetId: targetBatch.datasetId || targetBatch.id,
      existingDatasetRows,
      incomingValidRows: filteredSelection.validRows,
      outOfPeriodCount: filteredSelection.outOfPeriodRows.length,
      invalidDateCount: filteredSelection.invalidDateRows.length,
      commissionType,
      commissionRate,
      fixedRate,
      billedTxIndex,
    });
  }, [
    parsedFile,
    filteredSelection,
    targetBatch,
    existingDatasetRows,
    commissionType,
    commissionRate,
    fixedRate,
    billedTxIndex,
  ]);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        const data = new Uint8Array(ev.target?.result as ArrayBuffer);
        const workbook = XLSX.read(data, { type: 'array' });
        if (!workbook.SheetNames.length) {
          setError('No worksheets found in this Excel file.');
          return;
        }
        const sheetSummaries = analyzeWorkbookForCycle(workbook, activeCycle);
        const matchingPrev = targetBatch.sheetNames?.filter((s) => workbook.SheetNames.includes(s));
        const selectedSheets = matchingPrev?.length ? matchingPrev : [workbook.SheetNames[0]];
        setParsedFile({ fileName: file.name, sheetSummaries, selectedSheets });
        setError('');
      } catch {
        setError('Failed to parse Excel file.');
      }
    };
    reader.readAsArrayBuffer(file);
  };

  const handleConfirm = async () => {
    if (!reconciliation || !parsedFile) return;
    if (parsedFile.selectedSheets.length === 0) {
      setError('Please select at least one worksheet.');
      return;
    }
    setApplying(true);
    setError('');
    try {
      await onConfirmReupload({
        datasetId: targetBatch.datasetId || targetBatch.id,
        fileName: parsedFile.fileName,
        sheetNames: parsedFile.selectedSheets,
        dateFilter,
        reconciliation,
      });
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Re-upload synchronization failed. No partial success reported.');
    } finally {
      setApplying(false);
    }
  };

  const dateRangeLabel =
    dateFilter.mode === 'all'
      ? `All (${activeCycle.periodLabel})`
      : dateFilter.mode === 'months'
      ? dateFilter.selectedMonths.join(', ') || 'None selected'
      : `${dateFilter.customFrom || '...'} to ${dateFilter.customTo || '...'}`;

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1350,
        background: 'rgba(2, 6, 23, 0.82)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '1rem',
      }}
    >
      <div
        style={{
          background: '#1e293b',
          border: '1px solid rgba(59, 130, 246, 0.45)',
          borderRadius: '12px',
          padding: '1.25rem',
          width: '100%',
          maxWidth: '840px',
          maxHeight: '90vh',
          overflowY: 'auto',
          color: '#f8fafc',
          fontSize: '12.5px',
          display: 'flex',
          flexDirection: 'column',
          gap: '0.85rem',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 700 }}>
              Re-upload / Edit Import (v{(targetBatch.version || 1) + 1})
            </h3>
            <div style={{ fontSize: '11.5px', color: '#94a3b8' }}>
              Original: <strong>{targetBatch.fileName}</strong> · Sheets: {(targetBatch.sheetNames || []).join(', ')} · Uploaded: {formatKolkataTimestamp(targetBatch.importedAt)}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            style={{ background: '#334155', color: '#f8fafc', border: 'none', borderRadius: '6px', padding: '5px 10px', cursor: 'pointer' }}
          >
            ✕
          </button>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', alignItems: 'center' }}>
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            style={{ padding: '7px 14px', borderRadius: '6px', background: '#2563eb', color: '#fff', border: 'none', fontWeight: 700, cursor: 'pointer' }}
          >
            {parsedFile ? `Change Excel File (${parsedFile.fileName})` : 'Select Corrected Excel File (.xlsx/.xls)'}
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".xlsx,.xls"
            style={{ display: 'none' }}
            onClick={(e) => { (e.target as HTMLInputElement).value = ''; }}
            onChange={handleFileChange}
          />
        </div>

        {error && <div style={{ color: '#f87171', fontWeight: 600 }}>{error}</div>}

        {parsedFile && filteredSelection && reconciliation && (
          <>
            {/* Flexible Worksheet Selection */}
            <div style={{ background: '#0f172a', padding: '0.65rem', borderRadius: '8px', border: '1px solid #334155' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.45rem' }}>
                <strong style={{ color: '#93c5fd' }}>Select Worksheets</strong>
                <div style={{ display: 'flex', gap: '0.4rem' }}>
                  <button
                    type="button"
                    onClick={() =>
                      setParsedFile({
                        ...parsedFile,
                        selectedSheets: parsedFile.sheetSummaries.map((s) => s.sheetName),
                      })
                    }
                    style={{ padding: '3px 8px', borderRadius: '4px', background: '#334155', color: '#e2e8f0', border: 'none', fontSize: '11px', cursor: 'pointer' }}
                  >
                    Select All
                  </button>
                  <button
                    type="button"
                    onClick={() => setParsedFile({ ...parsedFile, selectedSheets: [] })}
                    style={{ padding: '3px 8px', borderRadius: '4px', background: '#334155', color: '#e2e8f0', border: 'none', fontSize: '11px', cursor: 'pointer' }}
                  >
                    Deselect All
                  </button>
                </div>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
                {parsedFile.sheetSummaries.map((sheet) => {
                  const checked = parsedFile.selectedSheets.includes(sheet.sheetName);
                  return (
                    <label
                      key={sheet.sheetName}
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        justifyContent: 'space-between',
                        padding: '4px 6px',
                        borderRadius: '4px',
                        background: checked ? 'rgba(59, 130, 246, 0.14)' : 'transparent',
                        cursor: 'pointer',
                      }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontWeight: 600 }}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            const next = e.target.checked
                              ? [...parsedFile.selectedSheets, sheet.sheetName]
                              : parsedFile.selectedSheets.filter((s) => s !== sheet.sheetName);
                            setParsedFile({ ...parsedFile, selectedSheets: next });
                          }}
                        />
                        {sheet.sheetName}
                      </span>
                      <span style={{ fontSize: '11px', color: '#94a3b8' }}>
                        {sheet.totalRows} rows ({sheet.inPeriodRows} in {activeCycle.shortLabel}) · Dates:{' '}
                        {sheet.detectedMinDate && sheet.detectedMaxDate
                          ? `${sheet.detectedMinDate} to ${sheet.detectedMaxDate}`
                          : 'No valid dates'}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>

            {/* Date-based Selection */}
            <div style={{ background: '#0f172a', padding: '0.65rem', borderRadius: '8px', border: '1px solid #334155', display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
              <strong style={{ color: '#93c5fd' }}>Date Selection (within {activeCycle.periodLabel})</strong>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '1rem' }}>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                  <input
                    type="radio"
                    name="reuploadDateMode"
                    checked={dateFilter.mode === 'all'}
                    onChange={() => setDateFilter({ ...dateFilter, mode: 'all' })}
                  />
                  All available dates
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                  <input
                    type="radio"
                    name="reuploadDateMode"
                    checked={dateFilter.mode === 'months'}
                    onChange={() =>
                      setDateFilter({
                        ...dateFilter,
                        mode: 'months',
                        selectedMonths: filteredSelection.availableMonths,
                      })
                    }
                  />
                  Specific months
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                  <input
                    type="radio"
                    name="reuploadDateMode"
                    checked={dateFilter.mode === 'custom'}
                    onChange={() => setDateFilter({ ...dateFilter, mode: 'custom' })}
                  />
                  Custom date range
                </label>
              </div>
              {dateFilter.mode === 'months' && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                  {filteredSelection.availableMonths.map((m) => (
                    <label key={m} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', background: '#1e293b', padding: '3px 8px', borderRadius: '4px', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={dateFilter.selectedMonths.includes(m)}
                        onChange={(e) => {
                          const next = e.target.checked
                            ? [...dateFilter.selectedMonths, m]
                            : dateFilter.selectedMonths.filter((x) => x !== m);
                          setDateFilter({ ...dateFilter, selectedMonths: next });
                        }}
                      />
                      {m}
                    </label>
                  ))}
                </div>
              )}
              {dateFilter.mode === 'custom' && (
                <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                  <input type="date" value={dateFilter.customFrom || ''} onChange={(e) => setDateFilter({ ...dateFilter, customFrom: e.target.value })} style={{ padding: '4px 8px', borderRadius: '5px', background: '#1e293b', color: '#fff', border: '1px solid #334155' }} />
                  <span>to</span>
                  <input type="date" value={dateFilter.customTo || ''} onChange={(e) => setDateFilter({ ...dateFilter, customTo: e.target.value })} style={{ padding: '4px 8px', borderRadius: '5px', background: '#1e293b', color: '#fff', border: '1px solid #334155' }} />
                </div>
              )}
            </div>

            {/* Confirmation Summary */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '0.5rem' }}>
              <div style={{ background: '#0f172a', padding: '0.55rem 0.75rem', borderRadius: '6px' }}>
                <div style={{ fontSize: '11px', color: '#94a3b8' }}>Existing / Updated</div>
                <strong>{reconciliation.originalCount} → {reconciliation.updatedCount}</strong>
              </div>
              <div style={{ background: '#0f172a', padding: '0.55rem 0.75rem', borderRadius: '6px' }}>
                <div style={{ fontSize: '11px', color: '#34d399' }}>New Entries</div>
                <strong style={{ color: '#34d399' }}>{reconciliation.addedRows.length}</strong>
              </div>
              <div style={{ background: '#0f172a', padding: '0.55rem 0.75rem', borderRadius: '6px' }}>
                <div style={{ fontSize: '11px', color: '#60a5fa' }}>Modified</div>
                <strong style={{ color: '#60a5fa' }}>{reconciliation.modifiedItems.length}</strong>
              </div>
              <div style={{ background: '#0f172a', padding: '0.55rem 0.75rem', borderRadius: '6px' }}>
                <div style={{ fontSize: '11px', color: '#fbbf24' }}>Excluded</div>
                <strong style={{ color: '#fbbf24' }}>{reconciliation.missingItems.length}</strong>
              </div>
              <div style={{ background: '#0f172a', padding: '0.55rem 0.75rem', borderRadius: '6px' }}>
                <div style={{ fontSize: '11px', color: '#f87171' }}>Ambiguous</div>
                <strong style={{ color: '#f87171' }}>{reconciliation.ambiguousItems.length}</strong>
              </div>
            </div>

            <div style={{ background: '#0f172a', padding: '0.65rem 0.85rem', borderRadius: '8px', display: 'flex', flexWrap: 'wrap', gap: '1rem', fontSize: '12px' }}>
              <span>Selected Sheets: <strong>{parsedFile.selectedSheets.join(', ') || 'None'}</strong></span>
              <span>Date Range: <strong>{dateRangeLabel}</strong></span>
              <span>Qty Total: <strong>{reconciliation.previousQtyTotal.toFixed(2)} → {reconciliation.updatedQtyTotal.toFixed(2)} qtl</strong></span>
              <span>Affected Bills: <strong style={{ color: reconciliation.affectedBills.length > 0 ? '#fbbf24' : '#34d399' }}>{reconciliation.affectedBills.length}</strong></span>
            </div>

            {reconciliation.modifiedItems.length > 0 && (
              <div style={{ maxHeight: '160px', overflowY: 'auto', border: '1px solid #334155', borderRadius: '6px' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11.5px' }}>
                  <thead>
                    <tr style={{ background: '#0f172a', color: '#94a3b8', textAlign: 'left' }}>
                      <th style={{ padding: '6px' }}>Buyer / Date / Bill</th>
                      <th style={{ padding: '6px' }}>Old</th>
                      <th style={{ padding: '6px' }}>New</th>
                      <th style={{ padding: '6px' }}>Bill</th>
                    </tr>
                  </thead>
                  <tbody>
                    {reconciliation.modifiedItems.map((m) => (
                      <tr key={m.txId} style={{ borderTop: '1px solid #334155' }}>
                        <td style={{ padding: '6px' }}>{m.diff.buyer} ({m.diff.date}) #{m.diff.billNo || '-'}</td>
                        <td style={{ padding: '6px', color: '#fca5a5' }}>{m.diff.oldValues.quantity} qtl · ₹{m.diff.oldValues.amount.toFixed(2)}</td>
                        <td style={{ padding: '6px', color: '#6ee7b7' }}>{m.diff.newValues.quantity} qtl · ₹{m.diff.newValues.amount.toFixed(2)}</td>
                        <td style={{ padding: '6px' }}>{m.isBilled && m.billedRef ? `Bill #${m.billedRef.billNo} (Protected)` : 'Unbilled'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {reconciliation.affectedBills.length > 0 && (
              <div style={{ background: 'rgba(217, 119, 6, 0.15)', border: '1px solid rgba(251, 191, 36, 0.45)', borderRadius: '8px', padding: '0.65rem', color: '#fde68a' }}>
                <strong>Protected Finalized Bills ({reconciliation.affectedBills.length}):</strong>{' '}
                {reconciliation.affectedBills.map((b) => `Bill #${b.billNo} (${b.partyName}, diff ${b.brokerageDiff >= 0 ? '+' : ''}₹${b.brokerageDiff.toFixed(2)})`).join('; ')}.
                Original bills, ledger entries, and payments will be preserved and flagged for review.
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <button type="button" onClick={onClose} style={{ padding: '7px 14px', borderRadius: '6px', background: '#334155', color: '#f8fafc', border: 'none', cursor: 'pointer' }}>
                Cancel
              </button>
              <button
                type="button"
                disabled={applying || parsedFile.selectedSheets.length === 0}
                onClick={handleConfirm}
                style={{ padding: '7px 16px', borderRadius: '6px', background: '#10b981', color: '#fff', border: 'none', fontWeight: 700, cursor: applying ? 'not-allowed' : 'pointer' }}
              >
                {applying ? 'Applying…' : 'Confirm Re-upload'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};

export default ReuploadModal;
