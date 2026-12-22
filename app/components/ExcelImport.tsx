// components/ExcelImport.tsx
import { useMemo, useRef, useState } from 'react';
import '../styles/excel-import.css';
import {
  BillingCycle,
  ImportBatchMeta,
  ImportDateFilter,
  computeTransactionFingerprint,
} from '../lib/billingCycles';
import { formatDisplayDate } from '../lib/dateUtils';
import {
  WorkbookSheetSummary,
  analyzeWorkbookForCycle,
  filterSheetRowsByDateSelection,
} from '../lib/excelReupload';
import { saveSnapshotToIdb } from '../lib/indexedDbCache';
import {
  CANONICAL_EXCEL_FIELDS,
  CanonicalExcelField,
  ExcelColumnMapping,
  applyColumnMappingToRawRows,
  detectExcelColumnMapping,
  extractColumnSamples,
  loadSavedColumnMapping,
  saveColumnMapping,
} from '../lib/excelColumnMapping';

export interface ExcelImportResult {
  rows: any[];
  shopLocMap: { [buyer: string]: string };
  mode: 'append' | 'replace';
  batchMeta: ImportBatchMeta;
}

interface ExcelImportProps {
  activeCycle: BillingCycle;
  existingTransactions: any[];
  onDataImport: (result: ExcelImportResult) => void;
  onMappingExtracted: (map: { [buyer: string]: string }) => void;
}

const ExcelImport: React.FC<ExcelImportProps> = ({
  activeCycle,
  existingTransactions,
  onDataImport,
  onMappingExtracted,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  const [pendingUpload, setPendingUpload] = useState<{
    fileName: string;
    sheetSummaries: WorkbookSheetSummary[];
    selectedSheets: string[];
  } | null>(null);

  const [dateFilter, setDateFilter] = useState<ImportDateFilter>({
    mode: 'all',
    selectedMonths: [],
    customFrom: '',
    customTo: '',
  });
  const [importMode, setImportMode] = useState<'append' | 'replace'>('append');
  const [confirmReplaceChecked, setConfirmReplaceChecked] = useState(false);
  const [isParsing, setIsParsing] = useState(false);
  const [columnMapping, setColumnMapping] = useState<ExcelColumnMapping>({});

  const handleFileUpload = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    setIsParsing(true);
    setError('');
    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const XLSX = await import('xlsx');
        const data = new Uint8Array(e.target?.result as ArrayBuffer);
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
        // Default to sheets that have at least 1 in-period row, or first sheet
        const withInPeriod = sheetSummaries.filter((s) => s.inPeriodRows > 0).map((s) => s.sheetName);
        const initialSheets = withInPeriod.length > 0 ? withInPeriod : [sheetSummaries[0].sheetName];
        const firstHeaders = Array.from(
          new Set(
            sheetSummaries
              .filter((s) => initialSheets.includes(s.sheetName))
              .flatMap((s) => s.rawHeaders || [])
          )
        );
        setColumnMapping(detectExcelColumnMapping(firstHeaders, loadSavedColumnMapping()));

        setPendingUpload({
          fileName: file.name,
          sheetSummaries,
          selectedSheets: initialSheets,
        });
        setDateFilter({ mode: 'all', selectedMonths: [], customFrom: '', customTo: '' });
        setImportMode('append');
        setConfirmReplaceChecked(false);
        setError('');
      } catch {
        setError('Failed to parse Excel file.');
      } finally {
        setIsParsing(false);
      }
    };
    reader.onerror = () => {
      setError('Failed to read Excel file.');
      setIsParsing(false);
    };

    reader.readAsArrayBuffer(file);
  };

  const mappingMeta = useMemo(() => {
    if (!pendingUpload) return { headers: [] as string[], samples: {} as Record<string, string> };
    const selectedSummaries = pendingUpload.sheetSummaries.filter((s) =>
      pendingUpload.selectedSheets.includes(s.sheetName)
    );
    const headers = Array.from(new Set(selectedSummaries.flatMap((s) => s.rawHeaders || [])));
    const rawRows = selectedSummaries.flatMap((s) => s.rawJsonRows || []);
    return { headers, samples: extractColumnSamples(headers, rawRows) };
  }, [pendingUpload]);

  const filteredPreview = useMemo(() => {
    if (!pendingUpload) return null;
    const mappedSummaries = pendingUpload.sheetSummaries.map((s) => {
      if (!pendingUpload.selectedSheets.includes(s.sheetName) || !s.rawJsonRows) return s;
      const remapped = applyColumnMappingToRawRows(s.rawJsonRows, columnMapping);
      const mergedRows = s.normalizedRows.map((nr, i) => ({
        ...nr,
        ...(remapped[i]?.['SHOP LOC'] !== undefined ? { 'SHOP LOC': remapped[i]['SHOP LOC'] } : {}),
        ...(remapped[i]?.['BUYER NAME'] ? { 'BUYER NAME': remapped[i]['BUYER NAME'] } : {}),
      }));
      return { ...s, normalizedRows: mergedRows };
    });
    const base = filterSheetRowsByDateSelection(
      mappedSummaries,
      pendingUpload.selectedSheets,
      dateFilter,
      activeCycle
    );

    const existingFpSet = new Set<string>();
    if (importMode === 'append') {
      existingTransactions.forEach((r) => {
        existingFpSet.add(r.__txFingerprint || computeTransactionFingerprint(r));
      });
    }

    const seenInFile = new Set<string>();
    const deduplicatedRows: any[] = [];
    const duplicateRows: any[] = [];

    base.validRows.forEach((row) => {
      const fp = computeTransactionFingerprint(row);
      const tagged = { ...row, __txFingerprint: fp };
      if (existingFpSet.has(fp) || seenInFile.has(fp)) {
        duplicateRows.push(tagged);
      } else {
        seenInFile.add(fp);
        deduplicatedRows.push(tagged);
      }
    });

    const totalRowsInSelectedSheets = pendingUpload.sheetSummaries
      .filter((s) => pendingUpload.selectedSheets.includes(s.sheetName))
      .reduce((acc, s) => acc + s.totalRows, 0);

    return {
      ...base,
      deduplicatedRows,
      duplicateRows,
      totalRowsInSelectedSheets,
    };
  }, [pendingUpload, dateFilter, activeCycle, importMode, existingTransactions]);

  const handleConfirmImport = () => {
    if (!pendingUpload || !filteredPreview) return;
    if (pendingUpload.selectedSheets.length === 0) {
      setError('Please select at least one worksheet.');
      return;
    }
    if (importMode === 'replace' && existingTransactions.length > 0 && !confirmReplaceChecked) {
      setError('Please confirm replacing existing transactions in this cycle.');
      return;
    }

    const nowIso = new Date().toISOString();
    const datasetId = `ds_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const taggedRows = filteredPreview.deduplicatedRows.map((r) => ({ ...r, __datasetId: datasetId }));

    saveSnapshotToIdb(`brokerage_v2_snapshot_${datasetId}_v1`, taggedRows).catch(() => {});
    const hasSnapshot = true;

    const batchMeta: ImportBatchMeta = {
      id: `batch_${Date.now()}`,
      datasetId,
      fileName: pendingUpload.fileName,
      sheetNames: pendingUpload.selectedSheets,
      dateFilter,
      uploadPeriod: activeCycle.periodLabel,
      importedAt: nowIso,
      lastUpdatedAt: nowIso,
      totalRowsInFile: filteredPreview.totalRowsInSelectedSheets,
      importedRowCount: taggedRows.length,
      transactionCount: taggedRows.length,
      outOfPeriodCount: filteredPreview.outOfPeriodRows.length,
      invalidDateCount: filteredPreview.invalidDateRows.length,
      duplicateSkippedCount: filteredPreview.duplicateRows.length,
      mode: importMode,
      version: 1,
      versions: [
        {
          version: 1,
          fileName: pendingUpload.fileName,
          sheetNames: pendingUpload.selectedSheets,
          dateFilter,
          reuploadedAt: nowIso,
          addedCount: taggedRows.length,
          modifiedCount: 0,
          missingCount: 0,
          ambiguousCount: 0,
          modifiedDiffs: [],
          affectedBillRefs: [],
          hasSnapshot,
        },
      ],
    };

    const shopLocMap = filteredPreview.shopLocMap;
    saveColumnMapping(columnMapping);
    setPendingUpload(null);
    setConfirmReplaceChecked(false);
    setError('');
    onMappingExtracted(shopLocMap);
    onDataImport({
      rows: taggedRows,
      shopLocMap,
      mode: importMode,
      batchMeta,
    });
  };

  return (
    <div className="excel-import liquid-dropzone" style={{ borderRadius: '12px', padding: '0.75rem', textAlign: 'center' }}>
      <label className="file-input-wrapper" style={{ display: 'inline-block' }}>
        <button
          type="button"
          className="liquid-btn-primary liquid-btn-compact"
          style={{ borderRadius: '9999px', padding: '7px 16px', fontSize: '12.5px' }}
          disabled={isParsing}
          onClick={() => fileInputRef.current?.click()}
        >
          {isParsing && <span className="liquid-spinner" />}
          <span>{isParsing ? 'Parsing Excel...' : `📂 Import Excel (${activeCycle.shortLabel})`}</span>
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".xlsx,.xls"
          style={{ display: 'none' }}
          onClick={(e) => { (e.target as HTMLInputElement).value = ''; }}
          onChange={handleFileUpload}
        />
      </label>
      <div className="file-drop-text">
        Supported formats: .xlsx, .xls · Uploads target <strong>{activeCycle.name}</strong>
      </div>
      {error && <div className="error-alert">{error}</div>}

      {pendingUpload && filteredPreview && (
        <div
          className="liquid-glass-panel liquid-enter"
          style={{
            marginTop: '0.85rem',
            padding: '0.95rem 1.05rem',
            borderRadius: '12px',
            color: '#1D1D1F',
            fontSize: '12.5px',
            textAlign: 'left',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.75rem',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
            <strong style={{ fontSize: '13.5px' }}>
              Configure Import — {pendingUpload.fileName}
            </strong>
            <div style={{ display: 'flex', gap: '0.4rem' }}>
              <button
                type="button"
                onClick={() =>
                  setPendingUpload({
                    ...pendingUpload,
                    selectedSheets: pendingUpload.sheetSummaries.map((s) => s.sheetName),
                  })
                }
                style={{ padding: '3px 8px', borderRadius: '4px', background: '#EAEAEF', color: '#1D1D1F', border: '1px solid #D2D2D7', fontSize: '11px', cursor: 'pointer' }}
              >
                Select All
              </button>
              <button
                type="button"
                onClick={() => setPendingUpload({ ...pendingUpload, selectedSheets: [] })}
                style={{ padding: '3px 8px', borderRadius: '4px', background: '#EAEAEF', color: '#1D1D1F', border: '1px solid #D2D2D7', fontSize: '11px', cursor: 'pointer' }}
              >
                Deselect All
              </button>
            </div>
          </div>

          {/* Worksheet checkboxes with counts & detected date ranges */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', background: '#020617', padding: '0.6rem', borderRadius: '6px' }}>
            {pendingUpload.sheetSummaries.map((sheet) => {
              const checked = pendingUpload.selectedSheets.includes(sheet.sheetName);
              return (
                <label
                  key={sheet.sheetName}
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '0.5rem',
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
                          ? [...pendingUpload.selectedSheets, sheet.sheetName]
                          : pendingUpload.selectedSheets.filter((s) => s !== sheet.sheetName);
                        setPendingUpload({ ...pendingUpload, selectedSheets: next });
                      }}
                    />
                    {sheet.sheetName}
                  </span>
                  <span style={{ fontSize: '11.5px', color: '#6E6E73' }}>
                    {sheet.totalRows} rows ({sheet.inPeriodRows} in {activeCycle.shortLabel}) · Dates:{' '}
                    {sheet.detectedMinDate && sheet.detectedMaxDate
                      ? `${sheet.detectedMinDate} to ${sheet.detectedMaxDate}`
                      : 'No valid dates'}
                  </span>
                </label>
              );
            })}
          </div>

          {/* Date-based import filter */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem', background: '#F5F5F7', padding: '0.65rem', borderRadius: '6px', border: '1px solid #EAEAEF' }}>
            <div style={{ fontWeight: 700, color: '#1D4ED8' }}>
              Date Selection (within {activeCycle.periodLabel})
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '1rem' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                <input
                  type="radio"
                  name="importDateMode"
                  checked={dateFilter.mode === 'all'}
                  onChange={() => setDateFilter({ ...dateFilter, mode: 'all' })}
                />
                All available dates ({activeCycle.shortLabel})
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                <input
                  type="radio"
                  name="importDateMode"
                  checked={dateFilter.mode === 'months'}
                  onChange={() =>
                    setDateFilter({
                      ...dateFilter,
                      mode: 'months',
                      selectedMonths: filteredPreview.availableMonths,
                    })
                  }
                />
                Specific months
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                <input
                  type="radio"
                  name="importDateMode"
                  checked={dateFilter.mode === 'custom'}
                  onChange={() => setDateFilter({ ...dateFilter, mode: 'custom' })}
                />
                Custom date range
              </label>
            </div>

            {dateFilter.mode === 'months' && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.6rem', marginTop: '4px' }}>
                {filteredPreview.availableMonths.length === 0 ? (
                  <span style={{ color: '#6E6E73' }}>No valid in-period months detected in selected sheets.</span>
                ) : (
                  filteredPreview.availableMonths.map((m) => {
                    const checked = dateFilter.selectedMonths.includes(m);
                    return (
                      <label key={m} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', background: '#FFFFFF', padding: '3px 8px', borderRadius: '4px', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            const next = e.target.checked
                              ? [...dateFilter.selectedMonths, m]
                              : dateFilter.selectedMonths.filter((x) => x !== m);
                            setDateFilter({ ...dateFilter, selectedMonths: next });
                          }}
                        />
                        {m}
                      </label>
                    );
                  })
                )}
              </div>
            )}

            {dateFilter.mode === 'custom' && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.6rem', alignItems: 'center', marginTop: '4px' }}>
                <input
                  type="date"
                  value={dateFilter.customFrom || ''}
                  onChange={(e) => setDateFilter({ ...dateFilter, customFrom: e.target.value })}
                  style={{ padding: '4px 8px', borderRadius: '5px', background: '#FFFFFF', color: '#1D1D1F', border: '1px solid #D2D2D7' }}
                />
                <span>to</span>
                <input
                  type="date"
                  value={dateFilter.customTo || ''}
                  onChange={(e) => setDateFilter({ ...dateFilter, customTo: e.target.value })}
                  style={{ padding: '4px 8px', borderRadius: '5px', background: '#FFFFFF', color: '#1D1D1F', border: '1px solid #D2D2D7' }}
                />
              </div>
            )}
          </div>

          {/* Summary counts */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '1rem' }}>
            <span style={{ color: '#15803D' }}>Ready to Import: <strong>{filteredPreview.deduplicatedRows.length}</strong></span>
            <span style={{ color: '#B45309' }}>Out-of-Period (excluded): <strong>{filteredPreview.outOfPeriodRows.length}</strong></span>
            <span style={{ color: '#B91C1C' }}>Invalid Dates (flagged): <strong>{filteredPreview.invalidDateRows.length}</strong></span>
            <span style={{ color: '#6E6E73' }}>Duplicates Skipped: <strong>{filteredPreview.duplicateRows.length}</strong></span>
            {filteredPreview.excludedByDateFilterCount > 0 && (
              <span style={{ color: '#1D4ED8' }}>Filtered by Date Selection: <strong>{filteredPreview.excludedByDateFilterCount}</strong></span>
            )}
          </div>

          {(filteredPreview.outOfPeriodRows.length > 0 || filteredPreview.invalidDateRows.length > 0) && (
            <div style={{ maxHeight: '110px', overflowY: 'auto', background: '#020617', padding: '0.5rem', borderRadius: '6px', fontSize: '11px' }}>
              {filteredPreview.outOfPeriodRows.slice(0, 8).map((r, i) => (
                <div key={`oop_${i}`} style={{ color: '#B45309' }}>
                  [Out of Period · {r.__sheetName}] Date: {formatDisplayDate(r['DATE'] || r['Date'])} | Buyer: {r['BUYER NAME'] || '-'}
                </div>
              ))}
              {filteredPreview.invalidDateRows.slice(0, 8).map((r, i) => (
                <div key={`inv_${i}`} style={{ color: '#B91C1C' }}>
                  [Invalid Date · {r.__sheetName}] Raw: &quot;{String(r['DATE'] || r['Date'] || '')}&quot; | Buyer: {r['BUYER NAME'] || '-'}
                </div>
              ))}
            </div>
          )}

          {mappingMeta.headers.length > 0 && (
            <div style={{ background: '#0f172a', border: '1px solid #334155', borderRadius: '8px', padding: '0.55rem' }}>
              <div style={{ fontWeight: 600, marginBottom: '0.35rem', color: '#93c5fd', fontSize: '12px' }}>
                Excel Column Mapping (Buyer Place / Road preserved separately from Miller)
              </div>
              <div style={{ maxHeight: '170px', overflowY: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11px' }}>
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
                              style={{ width: '100%', padding: '2px 4px', background: '#1e293b', color: '#f8fafc', border: '1px solid #334155', borderRadius: '4px', fontSize: '11px' }}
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

          {existingTransactions.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', paddingTop: '0.25rem', borderTop: '1px solid #EAEAEF' }}>
              <div style={{ fontWeight: 600 }}>
                This cycle already has {existingTransactions.length} transactions:
              </div>
              <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                  <input
                    type="radio"
                    name="importMode"
                    checked={importMode === 'append'}
                    onChange={() => setImportMode('append')}
                  />
                  Append new rows (recommended)
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', color: '#B91C1C' }}>
                  <input
                    type="radio"
                    name="importMode"
                    checked={importMode === 'replace'}
                    onChange={() => setImportMode('replace')}
                  />
                  Replace existing cycle transactions
                </label>
              </div>
              {importMode === 'replace' && (
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', color: '#B91C1C', fontSize: '12px', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={confirmReplaceChecked}
                    onChange={(e) => setConfirmReplaceChecked(e.target.checked)}
                  />
                  I confirm replacing all {existingTransactions.length} existing transactions in {activeCycle.name}
                </label>
              )}
            </div>
          )}

          <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end' }}>
            <button
              type="button"
              onClick={() => {
                setPendingUpload(null);
                setError('');
              }}
              className="liquid-btn-secondary liquid-btn-compact"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={pendingUpload.selectedSheets.length === 0 || (filteredPreview.deduplicatedRows.length === 0 && importMode === 'append')}
              onClick={handleConfirmImport}
              className={importMode === 'replace' ? 'liquid-btn-danger liquid-btn-compact' : 'liquid-btn-primary liquid-btn-compact'}
            >
              Import {filteredPreview.deduplicatedRows.length} Valid Rows
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export default ExcelImport;
