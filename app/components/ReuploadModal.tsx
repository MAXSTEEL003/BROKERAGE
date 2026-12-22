'use client';

import React, { useMemo, useRef, useState } from 'react';
import PortalModal from './PortalModal';
import {
  BillingCycle,
  HISTORICAL_CYCLE_ID,
  ImportBatchMeta,
  ImportDateFilter,
} from '../lib/billingCycles';
import {
  BilledTransactionRef,
  ReconciliationResult,
  RoadPlaceRepairPreview,
  WorkbookSheetSummary,
  analyzeWorkbookForCycle,
  computeRoadPlaceRepairPreview,
  filterSheetRowsByDateSelection,
  reconcileReuploadDataset,
} from '../lib/excelReupload';
import {
  CANONICAL_EXCEL_FIELDS,
  ExcelColumnMapping,
  applyColumnMappingToRawRows,
  detectExcelColumnMapping,
  extractColumnSamples,
  loadSavedColumnMapping,
  saveColumnMapping,
} from '../lib/excelColumnMapping';
import { BuyerAliasRegistry, applyBuyerAliasesToRows } from '../lib/buyerAliases';
import { formatKolkataTimestamp } from '../lib/buyerLedger';

interface ReuploadModalProps {
  activeCycle: BillingCycle;
  targetBatch: ImportBatchMeta;
  existingCycleTransactions: any[];
  billedTxIndex: Map<string, BilledTransactionRef>;
  commissionType: 'fixed' | 'percentage';
  commissionRate: number;
  fixedRate: number;
  buyerAliasRegistry?: BuyerAliasRegistry;
  onConfirmReupload: (params: {
    datasetId: string;
    fileName: string;
    sheetNames: string[];
    dateFilter: ImportDateFilter;
    reconciliation: ReconciliationResult;
  }) => Promise<void>;
  onConfirmLocationRepair?: (params: {
    preview: RoadPlaceRepairPreview;
    fileName: string;
    sheetNames: string[];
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
  buyerAliasRegistry,
  onConfirmReupload,
  onConfirmLocationRepair,
  onClose,
}) => {
  const fileRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  const [applying, setApplying] = useState(false);
  const [repairMode, setRepairMode] = useState<'repair_road_place' | 'reconcile_dataset'>('repair_road_place');
  const [columnMapping, setColumnMapping] = useState<ExcelColumnMapping>({});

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

  const mappingMeta = useMemo(() => {
    if (!parsedFile) return { headers: [] as string[], samples: {} as Record<string, string> };
    const selectedSummaries = parsedFile.sheetSummaries.filter((s) =>
      parsedFile.selectedSheets.includes(s.sheetName)
    );
    const headers = Array.from(new Set(selectedSummaries.flatMap((s) => s.rawHeaders || [])));
    const rawRows = selectedSummaries.flatMap((s) => s.rawJsonRows || []);
    return { headers, samples: extractColumnSamples(headers, rawRows) };
  }, [parsedFile]);

  const filteredSelection = useMemo(() => {
    if (!parsedFile) return null;
    const mappedSummaries = parsedFile.sheetSummaries.map((s) => {
      if (!parsedFile.selectedSheets.includes(s.sheetName) || !s.rawJsonRows) return s;
      const remapped = applyColumnMappingToRawRows(s.rawJsonRows, columnMapping);
      const mergedRows = s.normalizedRows.map((nr, i) => ({
        ...nr,
        ...(remapped[i]?.['SHOP LOC'] !== undefined ? { 'SHOP LOC': remapped[i]['SHOP LOC'] } : {}),
        ...(remapped[i]?.['BUYER NAME'] ? { 'BUYER NAME': remapped[i]['BUYER NAME'] } : {}),
      }));
      const aliasApplied =
        activeCycle.id === HISTORICAL_CYCLE_ID
          ? mergedRows
          : applyBuyerAliasesToRows(mergedRows, buyerAliasRegistry);
      return { ...s, normalizedRows: aliasApplied };
    });
    return filterSheetRowsByDateSelection(
      mappedSummaries,
      parsedFile.selectedSheets,
      dateFilter,
      activeCycle
    );
  }, [parsedFile, columnMapping, buyerAliasRegistry, dateFilter, activeCycle]);

  const roadPlacePreview = useMemo(() => {
    if (!parsedFile || !filteredSelection) return null;
    return computeRoadPlaceRepairPreview({
      existingRows: existingDatasetRows,
      incomingValidRows: filteredSelection.validRows,
      commissionType,
      commissionRate,
      fixedRate,
    });
  }, [parsedFile, filteredSelection, existingDatasetRows, commissionType, commissionRate, fixedRate]);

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
    reader.onload = async (ev) => {
      try {
        const XLSX = await import('xlsx');
        const data = new Uint8Array(ev.target?.result as ArrayBuffer);
        const workbook = XLSX.read(data, { type: 'array' });
        if (!workbook.SheetNames.length) {
          setError('No worksheets found in this Excel file.');
          return;
        }
        const sheetSummaries = analyzeWorkbookForCycle(
          workbook,
          activeCycle,
          (ws) => XLSX.utils.sheet_to_json(ws, { defval: '' })
        );
        const matchingPrev = targetBatch.sheetNames?.filter((s) => workbook.SheetNames.includes(s));
        const selectedSheets = matchingPrev?.length ? matchingPrev : [workbook.SheetNames[0]];
        const initialHeaders = Array.from(
          new Set(
            sheetSummaries
              .filter((s) => selectedSheets.includes(s.sheetName))
              .flatMap((s) => s.rawHeaders || [])
          )
        );
        setColumnMapping(detectExcelColumnMapping(initialHeaders, loadSavedColumnMapping()));
        setParsedFile({ fileName: file.name, sheetSummaries, selectedSheets });
        setError('');
      } catch {
        setError('Failed to parse Excel file.');
      }
    };
    reader.readAsArrayBuffer(file);
  };

  const handleConfirm = async () => {
    if (!parsedFile) return;
    if (parsedFile.selectedSheets.length === 0) {
      setError('Please select at least one worksheet.');
      return;
    }
    setApplying(true);
    setError('');
    try {
      saveColumnMapping(columnMapping);
      if (repairMode === 'repair_road_place' && roadPlacePreview && onConfirmLocationRepair) {
        await onConfirmLocationRepair({
          preview: roadPlacePreview,
          fileName: parsedFile.fileName,
          sheetNames: parsedFile.selectedSheets,
        });
      } else if (reconciliation) {
        await onConfirmReupload({
          datasetId: targetBatch.datasetId || targetBatch.id,
          fileName: parsedFile.fileName,
          sheetNames: parsedFile.selectedSheets,
          dateFilter,
          reconciliation,
        });
      }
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
    <PortalModal
      isOpen
      onClose={onClose}
      maxWidth="840px"
      borderColor="rgba(59, 130, 246, 0.45)"
      ariaLabel="Re-upload Excel Import"
    >
      <div
        style={{
          borderRadius: '14px',
          padding: '1.25rem',
          width: '100%',
          maxWidth: '840px',
          maxHeight: '90vh',
          overflowY: 'auto',
          color: '#1D1D1F',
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
            <div style={{ fontSize: '11.5px', color: '#6E6E73' }}>
              Original: <strong>{targetBatch.fileName}</strong> · Sheets: {(targetBatch.sheetNames || []).join(', ')} · Uploaded: {formatKolkataTimestamp(targetBatch.importedAt)}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="liquid-btn-icon"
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

        {error && <div style={{ color: '#B91C1C', fontWeight: 600 }}>{error}</div>}

        {parsedFile && filteredSelection && reconciliation && (
          <>
            {/* Flexible Worksheet Selection */}
            <div style={{ background: '#F5F5F7', padding: '0.65rem', borderRadius: '8px', border: '1px solid #EAEAEF' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.45rem' }}>
                <strong style={{ color: '#1D4ED8' }}>Select Worksheets</strong>
                <div style={{ display: 'flex', gap: '0.4rem' }}>
                  <button
                    type="button"
                    onClick={() =>
                      setParsedFile({
                        ...parsedFile,
                        selectedSheets: parsedFile.sheetSummaries.map((s) => s.sheetName),
                      })
                    }
                    style={{ padding: '3px 8px', borderRadius: '4px', background: '#EAEAEF', color: '#1D1D1F', border: '1px solid #D2D2D7', fontSize: '11px', cursor: 'pointer' }}
                  >
                    Select All
                  </button>
                  <button
                    type="button"
                    onClick={() => setParsedFile({ ...parsedFile, selectedSheets: [] })}
                    style={{ padding: '3px 8px', borderRadius: '4px', background: '#EAEAEF', color: '#1D1D1F', border: '1px solid #D2D2D7', fontSize: '11px', cursor: 'pointer' }}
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
                      <span style={{ fontSize: '11px', color: '#6E6E73' }}>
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
            <div style={{ background: '#F5F5F7', padding: '0.65rem', borderRadius: '8px', border: '1px solid #EAEAEF', display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
              <strong style={{ color: '#1D4ED8' }}>Date Selection (within {activeCycle.periodLabel})</strong>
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
                    <label key={m} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', background: '#FFFFFF', padding: '3px 8px', borderRadius: '4px', cursor: 'pointer' }}>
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
                  <input type="date" value={dateFilter.customFrom || ''} onChange={(e) => setDateFilter({ ...dateFilter, customFrom: e.target.value })} style={{ padding: '4px 8px', borderRadius: '5px', background: '#FFFFFF', color: '#1D1D1F', border: '1px solid #D2D2D7' }} />
                  <span>to</span>
                  <input type="date" value={dateFilter.customTo || ''} onChange={(e) => setDateFilter({ ...dateFilter, customTo: e.target.value })} style={{ padding: '4px 8px', borderRadius: '5px', background: '#FFFFFF', color: '#1D1D1F', border: '1px solid #D2D2D7' }} />
                </div>
              )}
            </div>

            {/* Confirmation Summary */}
            {mappingMeta.headers.length > 0 && (
              <div style={{ background: '#0f172a', border: '1px solid #334155', borderRadius: '8px', padding: '0.65rem' }}>
                <div style={{ fontWeight: 700, marginBottom: '0.4rem', color: '#93c5fd', fontSize: '12px' }}>
                  Excel Column Mapping (Buyer Place / Road kept separate from Miller)
                </div>
                <div style={{ maxHeight: '150px', overflowY: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11.5px' }}>
                    <thead>
                      <tr style={{ color: '#94a3b8', borderBottom: '1px solid #334155' }}>
                        <th style={{ padding: '4px', textAlign: 'left' }}>Application Field</th>
                        <th style={{ padding: '4px', textAlign: 'left' }}>Excel Column</th>
                        <th style={{ padding: '4px', textAlign: 'left' }}>Sample Value</th>
                      </tr>
                    </thead>
                    <tbody>
                      {CANONICAL_EXCEL_FIELDS.map((f) => {
                        const selCol = columnMapping[f.field] || '';
                        return (
                          <tr key={f.field} style={{ borderTop: '1px solid rgba(51,65,85,0.5)' }}>
                            <td style={{ padding: '3px 4px', fontWeight: 600 }}>{f.label}</td>
                            <td style={{ padding: '3px 4px' }}>
                              <select
                                value={selCol}
                                onChange={(e) =>
                                  setColumnMapping((prev) => ({ ...prev, [f.field]: e.target.value || undefined }))
                                }
                                style={{ width: '100%', padding: '2px 4px', background: '#1e293b', color: '#f8fafc', border: '1px solid #334155', borderRadius: '4px', fontSize: '11.5px' }}
                              >
                                <option value="">-- Not Mapped --</option>
                                {mappingMeta.headers.map((h) => (
                                  <option key={h} value={h}>{h}</option>
                                ))}
                              </select>
                            </td>
                            <td style={{ padding: '3px 4px', color: '#38bdf8' }}>{selCol ? mappingMeta.samples[selCol] || '—' : '—'}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '1rem', background: '#0f172a', padding: '0.6rem 0.75rem', borderRadius: '8px', border: '1px solid rgba(56,189,248,0.3)' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontWeight: 600, color: '#34d399' }}>
                <input
                  type="radio"
                  name="repairMode"
                  checked={repairMode === 'repair_road_place'}
                  onChange={() => setRepairMode('repair_road_place')}
                />
                A. Update Missing Road/Place Fields Only (Recommended)
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontWeight: 600, color: '#93c5fd' }}>
                <input
                  type="radio"
                  name="repairMode"
                  checked={repairMode === 'reconcile_dataset'}
                  onChange={() => setRepairMode('reconcile_dataset')}
                />
                B. Reconcile Corrected Excel Dataset (Added / Removed / Modified)
              </label>
            </div>

            {repairMode === 'repair_road_place' && roadPlacePreview ? (
              <>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(165px, 1fr))', gap: '0.5rem', background: '#0f172a', padding: '0.75rem', borderRadius: '8px', border: '1px solid rgba(52,211,153,0.35)' }}>
                  <span>Existing Txns: <strong>{roadPlacePreview.existingTransactionCount}</strong></span>
                  <span>Incoming Txns: <strong>{roadPlacePreview.incomingTransactionCount}</strong></span>
                  <span>Matched Txns: <strong style={{ color: '#34d399' }}>{roadPlacePreview.matchedTransactions}</strong></span>
                  <span>Road/Place Updates: <strong style={{ color: '#38bdf8' }}>{roadPlacePreview.roadPlaceValuesToUpdate}</strong></span>
                  <span>Remaining Missing: <strong>{roadPlacePreview.remainingMissingPlaces}</strong></span>
                  <span>New Txns: <strong>{roadPlacePreview.newTransactions}</strong></span>
                  <span>Potential Dupes: <strong style={{ color: roadPlacePreview.potentialDuplicates > 0 ? '#fbbf24' : '#34d399' }}>{roadPlacePreview.potentialDuplicates}</strong></span>
                  <span>Unmatched Txns: <strong>{roadPlacePreview.unmatchedTransactions}</strong></span>
                  <span>Existing Brokerage: <strong>₹{roadPlacePreview.existingBrokerageTotal.toFixed(2)}</strong></span>
                  <span>Proposed Brokerage: <strong style={{ color: '#34d399' }}>₹{roadPlacePreview.proposedBrokerageTotal.toFixed(2)}</strong></span>
                </div>

                {roadPlacePreview.updates.length > 0 && (
                  <div style={{ maxHeight: '160px', overflowY: 'auto', border: '1px solid #334155', borderRadius: '6px' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11.5px' }}>
                      <thead>
                        <tr style={{ background: '#0f172a', color: '#94a3b8', textAlign: 'left' }}>
                          <th style={{ padding: '6px' }}>Buyer / Date</th>
                          <th style={{ padding: '6px' }}>Old Place</th>
                          <th style={{ padding: '6px' }}>New Road / Place</th>
                        </tr>
                      </thead>
                      <tbody>
                        {roadPlacePreview.updates.slice(0, 60).map((u, idx) => (
                          <tr key={`${u.txDocId}_${idx}`} style={{ borderTop: '1px solid #334155' }}>
                            <td style={{ padding: '5px 6px' }}>{u.buyer} ({u.date})</td>
                            <td style={{ padding: '5px 6px', color: '#94a3b8' }}>{u.oldPlace}</td>
                            <td style={{ padding: '5px 6px', color: '#34d399', fontWeight: 700 }}>{u.newPlace}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
                  <button type="button" onClick={onClose} className="liquid-btn-secondary liquid-btn-compact">
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={applying || parsedFile.selectedSheets.length === 0 || roadPlacePreview.roadPlaceValuesToUpdate === 0}
                    onClick={handleConfirm}
                    className="liquid-btn-primary liquid-btn-compact"
                  >
                    {applying && <span className="liquid-spinner" />}
                    {applying ? 'Applying…' : `Apply Road/Place Repair (${roadPlacePreview.roadPlaceValuesToUpdate})`}
                  </button>
                </div>
              </>
            ) : (
              <>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '0.5rem' }}>
              <div style={{ background: '#F5F5F7', padding: '0.55rem 0.75rem', borderRadius: '6px' }}>
                <div style={{ fontSize: '11px', color: '#6E6E73' }}>Existing / Updated</div>
                <strong>{reconciliation.originalCount} → {reconciliation.updatedCount}</strong>
              </div>
              <div style={{ background: '#F5F5F7', padding: '0.55rem 0.75rem', borderRadius: '6px' }}>
                <div style={{ fontSize: '11px', color: '#15803D' }}>New Entries</div>
                <strong style={{ color: '#15803D' }}>{reconciliation.addedRows.length}</strong>
              </div>
              <div style={{ background: '#F5F5F7', padding: '0.55rem 0.75rem', borderRadius: '6px' }}>
                <div style={{ fontSize: '11px', color: '#1D4ED8' }}>Modified</div>
                <strong style={{ color: '#1D4ED8' }}>{reconciliation.modifiedItems.length}</strong>
              </div>
              <div style={{ background: '#F5F5F7', padding: '0.55rem 0.75rem', borderRadius: '6px' }}>
                <div style={{ fontSize: '11px', color: '#B45309' }}>Excluded</div>
                <strong style={{ color: '#B45309' }}>{reconciliation.missingItems.length}</strong>
              </div>
              <div style={{ background: '#F5F5F7', padding: '0.55rem 0.75rem', borderRadius: '6px' }}>
                <div style={{ fontSize: '11px', color: '#B91C1C' }}>Ambiguous</div>
                <strong style={{ color: '#B91C1C' }}>{reconciliation.ambiguousItems.length}</strong>
              </div>
            </div>

            <div style={{ background: '#F5F5F7', padding: '0.65rem 0.85rem', borderRadius: '8px', display: 'flex', flexWrap: 'wrap', gap: '1rem', fontSize: '12px' }}>
              <span>Selected Sheets: <strong>{parsedFile.selectedSheets.join(', ') || 'None'}</strong></span>
              <span>Date Range: <strong>{dateRangeLabel}</strong></span>
              <span>Qty Total: <strong>{reconciliation.previousQtyTotal.toFixed(2)} → {reconciliation.updatedQtyTotal.toFixed(2)} qtl</strong></span>
              <span>Affected Bills: <strong style={{ color: reconciliation.affectedBills.length > 0 ? '#fbbf24' : '#34d399' }}>{reconciliation.affectedBills.length}</strong></span>
            </div>

            {reconciliation.modifiedItems.length > 0 && (
              <div style={{ maxHeight: '160px', overflowY: 'auto', border: '1px solid #EAEAEF', borderRadius: '6px' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11.5px' }}>
                  <thead>
                    <tr style={{ background: '#F5F5F7', color: '#6E6E73', textAlign: 'left' }}>
                      <th style={{ padding: '6px' }}>Buyer / Date / Bill</th>
                      <th style={{ padding: '6px' }}>Old</th>
                      <th style={{ padding: '6px' }}>New</th>
                      <th style={{ padding: '6px' }}>Bill</th>
                    </tr>
                  </thead>
                  <tbody>
                    {reconciliation.modifiedItems.map((m) => (
                      <tr key={m.txId} style={{ borderTop: '1px solid #EAEAEF' }}>
                        <td style={{ padding: '6px' }}>{m.diff.buyer} ({m.diff.date}) #{m.diff.billNo || '-'}</td>
                        <td style={{ padding: '6px', color: '#B91C1C' }}>{m.diff.oldValues.quantity} qtl · ₹{m.diff.oldValues.amount.toFixed(2)}</td>
                        <td style={{ padding: '6px', color: '#6ee7b7' }}>{m.diff.newValues.quantity} qtl · ₹{m.diff.newValues.amount.toFixed(2)}</td>
                        <td style={{ padding: '6px' }}>{m.isBilled && m.billedRef ? `Bill #${m.billedRef.billNo} (Protected)` : 'Unbilled'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {reconciliation.affectedBills.length > 0 && (
              <div style={{ background: 'rgba(217, 119, 6, 0.15)', border: '1px solid rgba(251, 191, 36, 0.45)', borderRadius: '8px', padding: '0.65rem', color: '#92400E' }}>
                <strong>Protected Finalized Bills ({reconciliation.affectedBills.length}):</strong>{' '}
                {reconciliation.affectedBills.map((b) => `Bill #${b.billNo} (${b.partyName}, diff ${b.brokerageDiff >= 0 ? '+' : ''}₹${b.brokerageDiff.toFixed(2)})`).join('; ')}.
                Original bills, ledger entries, and payments will be preserved and flagged for review.
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <button type="button" onClick={onClose} className="liquid-btn-secondary liquid-btn-compact">
                Cancel
              </button>
              <button
                type="button"
                disabled={applying || parsedFile.selectedSheets.length === 0}
                onClick={handleConfirm}
                className="liquid-btn-primary liquid-btn-compact"
              >
                {applying && <span className="liquid-spinner" />}
                {applying ? 'Applying…' : 'Confirm Re-upload'}
              </button>
            </div>
              </>
            )}
          </>
        )}
      </div>
    </PortalModal>
  );
};

export default ReuploadModal;
