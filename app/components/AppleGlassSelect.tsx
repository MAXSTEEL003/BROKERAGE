'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';

export interface AppleGlassOption {
  value: string;
  label: string;
}

interface AppleGlassSelectProps {
  id?: string;
  value: string;
  options: AppleGlassOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  searchable?: boolean;
  triggerStyle?: React.CSSProperties;
  ariaLabel?: string;
}

export const AppleGlassSelect: React.FC<AppleGlassSelectProps> = ({
  id,
  value,
  options,
  onChange,
  placeholder = 'Select...',
  searchable,
  triggerStyle,
  ariaLabel,
}) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const selectedOption = useMemo(
    () => options.find((o) => o.value === value),
    [options, value]
  );

  const showSearch = searchable ?? options.length > 10;

  const filteredOptions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((o) => o.label.toLowerCase().includes(q));
  }, [options, query]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      return;
    }
    const onDocMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocMouseDown);
    document.addEventListener('keydown', onKeyDown);
    if (showSearch) {
      setTimeout(() => searchInputRef.current?.focus(), 20);
    }
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, showSearch]);

  return (
    <div
      ref={containerRef}
      style={{ position: 'relative', width: '100%' }}
    >
      <button
        id={id}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => setOpen((p) => !p)}
        style={{
          width: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          padding: '7px 14px',
          borderRadius: '9999px',
          backgroundColor: open ? 'rgba(255, 255, 255, 0.13)' : 'rgba(255, 255, 255, 0.075)',
          backgroundImage: 'linear-gradient(180deg, rgba(255, 255, 255, 0.11) 0%, rgba(255, 255, 255, 0.045) 100%)',
          color: '#f5f5f7',
          border: open ? '1px solid rgba(10, 132, 255, 0.85)' : '1px solid rgba(255, 255, 255, 0.18)',
          boxShadow: open
            ? '0 0 0 3px rgba(10, 132, 255, 0.24), inset 0 1px 0.5px rgba(255, 255, 255, 0.24)'
            : 'inset 0 1px 0.5px rgba(255, 255, 255, 0.18), 0 2px 6px rgba(0, 0, 0, 0.25)',
          backdropFilter: 'blur(12px) saturate(150%)',
          WebkitBackdropFilter: 'blur(12px) saturate(150%)',
          fontSize: '12.5px',
          fontWeight: 500,
          fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Inter', sans-serif",
          cursor: 'pointer',
          textAlign: 'left',
          ...triggerStyle,
        }}
      >
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {selectedOption ? selectedOption.label : placeholder}
        </span>
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.25"
          strokeLinecap="round"
          strokeLinejoin="round"
          style={{
            flexShrink: 0,
            opacity: 0.8,
            transform: open ? 'rotate(180deg)' : 'rotate(0deg)',
            transition: 'transform 180ms cubic-bezier(0.22, 1, 0.36, 1)',
          }}
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>

      {open && (
        <div
          role="listbox"
          className="liquid-modal-enter"
          style={{
            position: 'absolute',
            top: 'calc(100% + 6px)',
            left: 0,
            minWidth: '100%',
            width: 'max-content',
            maxWidth: '360px',
            zIndex: 1600,
            borderRadius: '16px',
            padding: '6px',
            background: 'rgba(18, 24, 38, 0.92)',
            border: '1px solid rgba(255, 255, 255, 0.18)',
            boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.16), 0 20px 44px -8px rgba(0, 0, 0, 0.78)',
            backdropFilter: 'blur(22px) saturate(165%)',
            WebkitBackdropFilter: 'blur(22px) saturate(165%)',
          }}
        >
          {showSearch && (
            <div style={{ padding: '2px 2px 6px' }}>
              <input
                ref={searchInputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search..."
                style={{
                  width: '100%',
                  padding: '6px 11px',
                  borderRadius: '9999px',
                  border: '1px solid rgba(255, 255, 255, 0.16)',
                  background: 'rgba(255, 255, 255, 0.08)',
                  color: '#f5f5f7',
                  fontSize: '12px',
                  outline: 'none',
                }}
              />
            </div>
          )}

          <div style={{ maxHeight: '260px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '2px' }}>
            {filteredOptions.length === 0 ? (
              <div style={{ padding: '8px 12px', fontSize: '12px', color: '#94a3b8' }}>
                No matches
              </div>
            ) : (
              filteredOptions.map((opt) => {
                const isSelected = opt.value === value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onClick={() => {
                      onChange(opt.value);
                      setOpen(false);
                    }}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '8px',
                      width: '100%',
                      padding: '7px 11px',
                      borderRadius: '10px',
                      border: 'none',
                      background: isSelected
                        ? 'linear-gradient(180deg, rgba(10, 132, 255, 0.92) 0%, rgba(0, 102, 238, 0.92) 100%)'
                        : 'transparent',
                      color: isSelected ? '#ffffff' : '#e2e8f0',
                      fontSize: '12.5px',
                      fontWeight: isSelected ? 600 : 400,
                      textAlign: 'left',
                      cursor: 'pointer',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{opt.label}</span>
                    {isSelected && <span style={{ fontSize: '11px', flexShrink: 0 }}>✓</span>}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default AppleGlassSelect;
