'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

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
  const [menuPos, setMenuPos] = useState<{ top: number; left: number; width: number }>({
    top: 0,
    left: 0,
    width: 220,
  });

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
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

  const updatePosition = () => {
    if (!triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const maxW = Math.min(380, window.innerWidth - 24);
    const width = Math.max(rect.width, 180);
    const clampedLeft = Math.min(rect.left, window.innerWidth - Math.min(width, maxW) - 12);
    setMenuPos({
      top: rect.bottom + 6,
      left: Math.max(12, clampedLeft),
      width: rect.width,
    });
  };

  useEffect(() => {
    if (!open) {
      setQuery('');
      return;
    }
    updatePosition();

    const onDocMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        triggerRef.current &&
        !triggerRef.current.contains(target) &&
        menuRef.current &&
        !menuRef.current.contains(target)
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onScrollOrResize = () => updatePosition();

    document.addEventListener('mousedown', onDocMouseDown);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);

    if (showSearch) {
      setTimeout(() => searchInputRef.current?.focus(), 20);
    }

    return () => {
      document.removeEventListener('mousedown', onDocMouseDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
    };
  }, [open, showSearch]);

  const menuNode =
    open && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={menuRef}
            role="listbox"
            className="liquid-modal-enter"
            style={{
              position: 'fixed',
              top: menuPos.top,
              left: menuPos.left,
              minWidth: menuPos.width,
              width: 'max-content',
              maxWidth: '380px',
              zIndex: 9999,
              borderRadius: '16px',
              padding: '6px',
              background: 'rgba(16, 22, 36, 0.94)',
              border: '1px solid rgba(255, 255, 255, 0.2)',
              boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.18), 0 24px 50px -8px rgba(0, 0, 0, 0.85)',
              backdropFilter: 'blur(24px) saturate(170%)',
              WebkitBackdropFilter: 'blur(24px) saturate(170%)',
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
                    padding: '6px 12px',
                    borderRadius: '9999px',
                    border: '1px solid rgba(255, 255, 255, 0.18)',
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
                          ? 'linear-gradient(180deg, rgba(10, 132, 255, 0.94) 0%, rgba(0, 102, 238, 0.94) 100%)'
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
                      onMouseEnter={(e) => {
                        if (!isSelected) e.currentTarget.style.background = 'rgba(255, 255, 255, 0.09)';
                      }}
                      onMouseLeave={(e) => {
                        if (!isSelected) e.currentTarget.style.background = 'transparent';
                      }}
                    >
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{opt.label}</span>
                      {isSelected && <span style={{ fontSize: '11px', flexShrink: 0 }}>✓</span>}
                    </button>
                  );
                })
              )}
            </div>
          </div>,
          document.body
        )
      : null;

  return (
    <div style={{ position: 'relative', width: '100%' }}>
      <button
        ref={triggerRef}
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
          fontFamily: "'Source Sans 3', 'Source Sans Pro', -apple-system, BlinkMacSystemFont, sans-serif",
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
      {menuNode}
    </div>
  );
};

export default AppleGlassSelect;
