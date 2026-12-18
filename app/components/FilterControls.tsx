import React, { useEffect, useState } from 'react';
import { BillingCycle, MONTH_NAMES, getCycleStorageKey } from '../lib/billingCycles';
import AppleGlassSelect from './AppleGlassSelect';

interface Props {
  millers: string[];
  buyers: string[];
  places?: string[];
  selectedMiller: string;
  selectedBuyer: string;
  commissionRate: number;
  commissionType: 'fixed' | 'percentage';
  fixedRate: number;
  billNumber: string;
  billDate: string;
  onMillerChange: (value: string) => void;
  onBuyerChange: (value: string) => void;
  onCommissionRateChange: (value: number) => void;
  onCommissionTypeChange: (value: 'fixed' | 'percentage') => void;
  onFixedRateChange: (value: number) => void;
  onBillNumberChange: (value: string) => void;
  onBillDateChange: (value: string) => void;
  periodOfBilling: string;
  onPeriodOfBillingChange: (value: string) => void;
  shopLocation: string;
  onShopLocationChange: (value: string) => void;
  autoMappedShopLocation?: string;
  onDateRangeChange?: (from: Date, to: Date) => void;
  activeCycle: BillingCycle;
}

const FilterControls: React.FC<Props> = ({
  millers,
  buyers,
  places = [],
  selectedMiller,
  selectedBuyer,
  commissionRate,
  commissionType,
  fixedRate,
  billNumber,
  billDate,
  onMillerChange,
  onBuyerChange,
  onCommissionRateChange,
  onCommissionTypeChange,
  onFixedRateChange,
  onBillNumberChange,
  onBillDateChange,
  periodOfBilling,
  onPeriodOfBillingChange,
  shopLocation,
  onShopLocationChange,
  autoMappedShopLocation,
  onDateRangeChange,
  activeCycle,
}) => {
  const months = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ];

  const getYears = (start: number, end: number) =>
    Array.from({ length: end - start + 1 }, (_, i) => start + i);

  const currentYear = new Date().getFullYear();
  const years = getYears(2020, currentYear + 5);

  const getInitialCycleDateValue = (key: string, fallback: string): string => {
    if (typeof window === 'undefined') return fallback;
    return localStorage.getItem(getCycleStorageKey(activeCycle.id, key)) || fallback;
  };

  const [fromMonth, setFromMonth] = useState<string>(() =>
    getInitialCycleDateValue('fromMonth', MONTH_NAMES[activeCycle.startMonth - 1] || 'April')
  );
  const [fromYear, setFromYear] = useState<string>(() =>
    getInitialCycleDateValue('fromYear', String(activeCycle.startYear))
  );
  const [toMonth, setToMonth] = useState<string>(() =>
    getInitialCycleDateValue('toMonth', MONTH_NAMES[activeCycle.endMonth - 1] || 'July')
  );
  const [toYear, setToYear] = useState<string>(() =>
    getInitialCycleDateValue('toYear', String(activeCycle.endYear))
  );

  // Sync date selectors when switching billing cycles
  useEffect(() => {
    setFromMonth(getInitialCycleDateValue('fromMonth', MONTH_NAMES[activeCycle.startMonth - 1] || 'April'));
    setFromYear(getInitialCycleDateValue('fromYear', String(activeCycle.startYear)));
    setToMonth(getInitialCycleDateValue('toMonth', MONTH_NAMES[activeCycle.endMonth - 1] || 'July'));
    setToYear(getInitialCycleDateValue('toYear', String(activeCycle.endYear)));
  }, [activeCycle.id, activeCycle.startMonth, activeCycle.startYear, activeCycle.endMonth, activeCycle.endYear]);

  const shopLocs = [
'MGB',
'6TH',
'4TH',
'5TH',
'BHADRA',
'KAVERI',
'NAGAWARA',
'CKM',
'NT PET',
'KR PURM',
'BDA',
'MALUR',
'DASANPURA',
'MYSORE',
'VELLORE',
'HOSUR',
'MADANPALLI',
'CHINTAMANI',
'GADCHIROLLI',
'CHANNAPATNA',
'WHITEFIELD',
'BTM LYT',
'MUNIREDDYPALAYA',
'SHIVAMOGA',
'SALEM',
'TUMKUR',
'PALAMANER',
'YPR',
'DODDABALAPUR',
'NELMANGALA',
'MAKALI',
'DHARAMAPURI',
'SUBRAMANYA NAGAR',
'KANAKAPURA',
'CHIKMANGALORE',
'VARTHURU',
'5TH MAIN ROAD',
'SARJAPUR',
'TRICHY',
'PALACODE',
'ARSIKERE',
'HOSADURGA',
'GUDDIYATTAM',
'MUL',
'ULLAL',
'CHANNARAYAPATANA',
'MG COMPLEX',
'MUNIREEDY PALYA',
'DASANAPURA',
'HOSAKOTTE',
'TANJORE'
  ];

  const combinedPlaces = Array.from(new Set([...places, ...shopLocs])).filter(Boolean).sort();

  const monthIndex = (name: string) => [
    'January','February','March','April','May','June',
    'July','August','September','October','November','December'
  ].indexOf(name);

  useEffect(() => {
    const formatted = `${fromMonth} ${fromYear} to ${toMonth} ${toYear}`;
    onPeriodOfBillingChange(formatted);

    if (typeof window !== 'undefined') {
      localStorage.setItem(getCycleStorageKey(activeCycle.id, 'fromMonth'), fromMonth);
      localStorage.setItem(getCycleStorageKey(activeCycle.id, 'fromYear'), fromYear);
      localStorage.setItem(getCycleStorageKey(activeCycle.id, 'toMonth'), toMonth);
      localStorage.setItem(getCycleStorageKey(activeCycle.id, 'toYear'), toYear);
    }

    const fIdx = monthIndex(fromMonth);
    const tIdx = monthIndex(toMonth);
    const from = new Date(parseInt(fromYear, 10), fIdx >= 0 ? fIdx : 0, 1, 0, 0, 0, 0);
    const toDate = new Date(parseInt(toYear, 10), (tIdx >= 0 ? tIdx : 0) + 1, 0, 23, 59, 59, 999);
    onDateRangeChange?.(from, toDate);
  }, [fromMonth, fromYear, toMonth, toYear, activeCycle.id]);

  return (
    <div className="filter-controls" style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
      {/* Row 1: Party & Place Filters */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '0.85rem' }}>
        <label>
          Select Miller:
          <AppleGlassSelect
            value={selectedMiller}
            onChange={(val) => onMillerChange(val)}
            options={[
              { value: 'all', label: 'All Millers' },
              ...[...millers].sort().map((miller) => ({ value: miller, label: miller })),
            ]}
          />
        </label>

        <label>
          Select Buyer:
          <AppleGlassSelect
            value={selectedBuyer}
            onChange={(val) => onBuyerChange(val.trim())}
            options={[
              { value: 'all', label: 'All Buyers' },
              ...[...buyers].sort().map((buyer) => ({ value: buyer, label: buyer })),
            ]}
          />
        </label>

        <label>
          Filter by Place:
          <AppleGlassSelect
            value={shopLocation || 'all'}
            onChange={(val) => onShopLocationChange(val)}
            options={[
              { value: 'all', label: 'All Places' },
              ...combinedPlaces.map((loc) => ({ value: loc, label: loc })),
            ]}
          />
        </label>
      </div>

      {/* Row 2: Rate & Bill Identity */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: '0.85rem', alignItems: 'end' }}>
        <label>
          Commission Type:
          <AppleGlassSelect
            value={commissionType}
            onChange={(val) => onCommissionTypeChange(val as 'fixed' | 'percentage')}
            searchable={false}
            options={[
              { value: 'fixed', label: 'Fixed Rate' },
              { value: 'percentage', label: 'Percentage' },
            ]}
          />
        </label>

        {commissionType === 'fixed' ? (
          <label>
            Fixed Rate:
            <input
              type="number"
              value={fixedRate}
              onChange={e => onFixedRateChange(parseFloat(e.target.value))}
            />
          </label>
        ) : (
          <label>
            Commission Rate:
            <input
              type="number"
              value={commissionRate}
              onChange={e => onCommissionRateChange(parseFloat(e.target.value))}
              step="0.01"
            />
          </label>
        )}

        <label>
          Bill No:
          <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
            <button
              type="button"
              onClick={() => {
                if (!billNumber || billNumber.trim() === '') {
                  onBillNumberChange('0');
                  return;
                }
                const match = billNumber.match(/^(.*?)(\d+)$/);
                if (match) {
                  const prefix = match[1];
                  const numStr = match[2];
                  const num = parseInt(numStr, 10);
                  const nextNum = Math.max(0, num - 1);
                  const paddedNext = String(nextNum).padStart(numStr.length, '0');
                  onBillNumberChange(`${prefix}${paddedNext}`);
                } else {
                  const num = parseInt(billNumber, 10);
                  onBillNumberChange(isNaN(num) ? '0' : String(Math.max(0, num - 1)));
                }
              }}
              style={{
                width: '28px',
                height: '32px',
                borderRadius: '6px',
                border: '1px solid rgba(255,255,255,0.2)',
                background: '#1e293b',
                color: '#f8fafc',
                fontSize: '15px',
                fontWeight: 700,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
              title="Decrease bill number"
            >
              -
            </button>
            <input
              type="text"
              value={billNumber}
              onChange={e => onBillNumberChange(e.target.value)}
              style={{ width: '80px', textAlign: 'center', fontWeight: 700 }}
              placeholder="1"
            />
            <button
              type="button"
              onClick={() => {
                if (!billNumber || billNumber.trim() === '') {
                  onBillNumberChange('1');
                  return;
                }
                const match = billNumber.match(/^(.*?)(\d+)$/);
                if (match) {
                  const prefix = match[1];
                  const numStr = match[2];
                  const num = parseInt(numStr, 10);
                  const nextNum = num + 1;
                  const paddedNext = String(nextNum).padStart(numStr.length, '0');
                  onBillNumberChange(`${prefix}${paddedNext}`);
                } else {
                  const num = parseInt(billNumber, 10);
                  onBillNumberChange(isNaN(num) ? '1' : String(num + 1));
                }
              }}
              style={{
                width: '28px',
                height: '32px',
                borderRadius: '6px',
                border: '1px solid rgba(255,255,255,0.2)',
                background: '#2563eb',
                color: '#ffffff',
                fontSize: '15px',
                fontWeight: 700,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
              title="Increase bill number"
            >
              +
            </button>
          </div>
        </label>

        <label>
          Bill Date:
          <input
            type="date"
            value={billDate}
            onChange={e => onBillDateChange(e.target.value)}
          />
        </label>
      </div>

      {/* Row 3: Billing Period Range */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '0.85rem' }}>
        <label>
          Period From:
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 96px', gap: '6px' }}>
            <AppleGlassSelect
              value={fromMonth}
              onChange={(val) => setFromMonth(val)}
              searchable={false}
              options={months.map((month) => ({ value: month, label: month }))}
            />
            <AppleGlassSelect
              value={fromYear}
              onChange={(val) => setFromYear(val)}
              searchable={false}
              options={years.map((year) => ({ value: year.toString(), label: year.toString() }))}
            />
          </div>
        </label>

        <label>
          Period To:
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 96px', gap: '6px' }}>
            <AppleGlassSelect
              value={toMonth}
              onChange={(val) => setToMonth(val)}
              searchable={false}
              options={months.map((month) => ({ value: month, label: month }))}
            />
            <AppleGlassSelect
              value={toYear}
              onChange={(val) => setToYear(val)}
              searchable={false}
              options={years.map((year) => ({ value: year.toString(), label: year.toString() }))}
            />
          </div>
        </label>
      </div>
    </div>
  );
};

export default FilterControls;
