import { cleanDisplayName, normalizePartyName } from './billingCycles';

export type CanonicalExcelField =
  | 'DATE'
  | 'BUYER NAME'
  | 'MILLER NAME'
  | 'BILL NO'
  | 'QUANTITY'
  | 'RATE'
  | 'AMOUNT'
  | 'SHOP LOC';

export interface ColumnMappingFieldMeta {
  field: CanonicalExcelField;
  label: string;
  required?: boolean;
}

export const CANONICAL_EXCEL_FIELDS: ColumnMappingFieldMeta[] = [
  { field: 'DATE', label: 'Transaction Date', required: true },
  { field: 'BUYER NAME', label: 'Buyer Name', required: true },
  { field: 'SHOP LOC', label: 'Buyer Place / Road' },
  { field: 'MILLER NAME', label: 'Miller Name' },
  { field: 'BILL NO', label: 'Bill No' },
  { field: 'QUANTITY', label: 'Quantity / Quintals', required: true },
  { field: 'RATE', label: 'Rate' },
  { field: 'AMOUNT', label: 'Net Amount' },
];

export type ExcelColumnMapping = Partial<Record<CanonicalExcelField, string>>;

export const COLUMN_MAPPING_LS_KEY = 'brokerage_v2_excel_column_mapping';

const FIELD_HEADING_ALIASES: Record<CanonicalExcelField, string[]> = {
  DATE: ['DATE', 'TX DATE', 'TRANSACTION DATE', 'BILL DATE'],
  'BUYER NAME': ['BUYER NAME', 'BUYER', 'BUYER NAMER', 'PARTY NAME', 'PARTY'],
  'MILLER NAME': ['MILLER NAME', 'MILLER', 'MILL'],
  'BILL NO': ['BILL NO', 'BILL', 'INVOICE NO', 'INV NO'],
  QUANTITY: ['QUINTALS', 'QUANTITY', 'QTY', 'QTLS', 'QUINTAL'],
  RATE: ['RATE', 'PRICE'],
  AMOUNT: ['NET AMT.', 'NET AMT', 'AMOUNT', 'AMT', 'TOTAL', 'TOTAL AMOUNT', 'VALUE'],
  'SHOP LOC': [
    'ROAD',
    'ROAD NAME',
    'PLACE',
    'BUYER PLACE',
    'BUYER LOCATION',
    'SHOP LOC',
    'SHOP LOCATION',
    'LOCATION',
    'CITY',
  ],
};

function isMillerLocationHeading(cleanedUpper: string): boolean {
  return (
    cleanedUpper.includes('MILLER') &&
    (cleanedUpper.includes('LOC') ||
      cleanedUpper.includes('PLACE') ||
      cleanedUpper.includes('ROAD') ||
      cleanedUpper.includes('CITY'))
  );
}

export function loadSavedColumnMapping(): ExcelColumnMapping {
  if (typeof window === 'undefined') return {};
  try {
    const raw = localStorage.getItem(COLUMN_MAPPING_LS_KEY);
    return raw ? (JSON.parse(raw) as ExcelColumnMapping) : {};
  } catch {
    return {};
  }
}

export function saveColumnMapping(mapping: ExcelColumnMapping): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(COLUMN_MAPPING_LS_KEY, JSON.stringify(mapping));
  } catch {
    // Ignore storage errors
  }
}

/**
 * Auto-detect Excel column mappings from worksheet headers, honoring saved
 * administrator preferences when present and never confusing miller location
 * with buyer location.
 */
export function detectExcelColumnMapping(
  headers: string[],
  savedMapping?: ExcelColumnMapping
): ExcelColumnMapping {
  const result: ExcelColumnMapping = {};
  const headerByUpper = new Map<string, string>();
  headers.forEach((h) => {
    const u = h.trim().toUpperCase();
    if (u && !headerByUpper.has(u)) {
      headerByUpper.set(u, h);
    }
  });

  CANONICAL_EXCEL_FIELDS.forEach(({ field }) => {
    // 1. Prefer saved mapping if that exact header exists in this workbook
    const savedCol = savedMapping?.[field];
    if (savedCol && headers.includes(savedCol)) {
      if (!(field === 'SHOP LOC' && isMillerLocationHeading(savedCol.trim().toUpperCase()))) {
        result[field] = savedCol;
        return;
      }
    }

    // 2. Match known aliases in priority order
    const aliases = FIELD_HEADING_ALIASES[field];
    for (const alias of aliases) {
      const matchedHeader = headerByUpper.get(alias);
      if (matchedHeader) {
        if (field === 'SHOP LOC' && isMillerLocationHeading(matchedHeader.trim().toUpperCase())) {
          continue;
        }
        result[field] = matchedHeader;
        return;
      }
    }

    // 3. Fallback substring match for SHOP LOC (Buyer Place / Road), excluding Miller columns
    if (field === 'SHOP LOC') {
      for (const h of headers) {
        const u = h.trim().toUpperCase();
        if (isMillerLocationHeading(u)) continue;
        if (u.includes('ROAD') || u.includes('PLACE') || u.includes('BUYER LOC') || u === 'LOC') {
          result[field] = h;
          return;
        }
      }
    }
  });

  return result;
}

/**
 * Extract first non-empty sample value for each header from raw Excel rows.
 */
export function extractColumnSamples(headers: string[], rawRows: any[]): Record<string, string> {
  const samples: Record<string, string> = {};
  headers.forEach((h) => {
    for (let i = 0; i < Math.min(rawRows.length, 50); i++) {
      const val = rawRows[i]?.[h];
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        samples[h] = String(val).trim().slice(0, 48);
        break;
      }
    }
    if (!samples[h]) samples[h] = '—';
  });
  return samples;
}

/**
 * Apply an approved ExcelColumnMapping to raw Excel rows, producing normalized
 * application fields while preserving non-mapped metadata.
 */
export function applyColumnMappingToRawRows(
  rawRows: any[],
  mapping: ExcelColumnMapping
): any[] {
  return rawRows.map((rawRow) => {
    const out: Record<string, any> = { ...rawRow };

    (Object.entries(mapping) as Array<[CanonicalExcelField, string | undefined]>).forEach(
      ([appField, excelCol]) => {
        if (!excelCol || rawRow[excelCol] === undefined) return;
        const val = rawRow[excelCol];
        if (appField === 'SHOP LOC') {
          out['SHOP LOC'] = cleanDisplayName(val);
        } else if (appField === 'BUYER NAME') {
          out['BUYER NAME'] = cleanDisplayName(val);
        } else {
          out[appField] = val;
        }
      }
    );

    if (out['BUYER NAME']) {
      out._buyerNorm = normalizePartyName(out['BUYER NAME']);
    }
    return out;
  });
}
