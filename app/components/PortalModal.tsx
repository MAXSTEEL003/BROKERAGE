'use client';

import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

let openModalCount = 0;
let previousBodyOverflow = '';
const modalStack: symbol[] = [];

export interface PortalModalProps {
  isOpen: boolean;
  onClose?: () => void;
  title?: React.ReactNode;
  subtitle?: React.ReactNode;
  footer?: React.ReactNode;
  children: React.ReactNode;
  maxWidth?: string;
  nested?: boolean;
  closeOnBackdropClick?: boolean;
  closeOnEscape?: boolean;
  borderColor?: string;
  ariaLabel?: string;
}

export const PortalModal: React.FC<PortalModalProps> = ({
  isOpen,
  onClose,
  title,
  subtitle,
  footer,
  children,
  maxWidth = '560px',
  nested = false,
  closeOnBackdropClick = true,
  closeOnEscape = true,
  borderColor = 'rgba(96, 165, 250, 0.45)',
  ariaLabel,
}) => {
  const [mounted, setMounted] = useState(false);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const modalIdRef = useRef<symbol>(Symbol('portal-modal'));

  useEffect(() => {
    setMounted(true);
  }, []);

  // Body scroll lock & modal stack registration
  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return;
    const modalId = modalIdRef.current;
    modalStack.push(modalId);

    if (openModalCount === 0) {
      previousBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
    }
    openModalCount++;

    previousFocusRef.current = document.activeElement as HTMLElement | null;

    // Move focus into the modal on open
    const focusTimer = window.setTimeout(() => {
      if (!contentRef.current) return;
      const focusable = contentRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      );
      if (focusable.length > 0) {
        focusable[0].focus();
      } else {
        contentRef.current.focus();
      }
    }, 0);

    return () => {
      window.clearTimeout(focusTimer);
      const idx = modalStack.lastIndexOf(modalId);
      if (idx !== -1) modalStack.splice(idx, 1);

      openModalCount = Math.max(0, openModalCount - 1);
      if (openModalCount === 0) {
        document.body.style.overflow = previousBodyOverflow;
      }

      if (previousFocusRef.current && typeof previousFocusRef.current.focus === 'function') {
        previousFocusRef.current.focus();
      }
    };
  }, [isOpen]);

  // Escape key & focus trap scoped to topmost modal
  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return;
    const modalId = modalIdRef.current;

    const handleKeyDown = (e: KeyboardEvent) => {
      const isTopModal = modalStack[modalStack.length - 1] === modalId;
      if (!isTopModal) return;

      if (e.key === 'Escape' && closeOnEscape && onClose) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }

      if (e.key === 'Tab' && contentRef.current) {
        const focusable = Array.from(
          contentRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        ).filter((el) => el.offsetParent !== null);

        if (focusable.length === 0) {
          e.preventDefault();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first || !contentRef.current.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last || !contentRef.current.contains(document.activeElement)) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, closeOnEscape, onClose]);

  if (!mounted || !isOpen || typeof document === 'undefined') return null;

  const backdropZ = nested ? 1100 : 1000;
  const contentZ = nested ? 1110 : 1010;

  return createPortal(
    <div
      className="liquid-glass-backdrop"
      role="presentation"
      onClick={(e) => {
        if (closeOnBackdropClick && onClose && e.target === e.currentTarget) {
          onClose();
        }
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: backdropZ,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '1rem',
        background: 'rgba(2, 6, 23, 0.78)',
      }}
    >
      <div
        ref={contentRef}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        tabIndex={-1}
        className="liquid-glass-modal liquid-modal-enter"
        style={{
          position: 'relative',
          zIndex: contentZ,
          width: '100%',
          maxWidth,
          maxHeight: '90vh',
          display: 'flex',
          flexDirection: 'column',
          borderRadius: '14px',
          border: `1px solid ${borderColor}`,
          background: '#161b26',
          color: '#f8fafc',
          overflow: 'hidden',
          outline: 'none',
        }}
      >
        {(title || onClose) && (
          <div
            style={{
              padding: '1rem 1.25rem',
              borderBottom: '1px solid rgba(148, 163, 184, 0.18)',
              display: 'flex',
              alignItems: 'flex-start',
              justifyContent: 'space-between',
              gap: '0.75rem',
              flexShrink: 0,
            }}
          >
            <div style={{ minWidth: 0 }}>
              {title && (
                <div style={{ fontSize: '16px', fontWeight: 700, color: '#f8fafc', lineHeight: 1.3 }}>
                  {title}
                </div>
              )}
              {subtitle && (
                <div style={{ fontSize: '12px', color: '#94a3b8', marginTop: '3px' }}>
                  {subtitle}
                </div>
              )}
            </div>
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                aria-label="Close modal"
                className="liquid-btn-icon"
                style={{ flexShrink: 0 }}
              >
                ✕
              </button>
            )}
          </div>
        )}

        <div
          style={{
            padding: '1rem 1.25rem',
            overflowY: 'auto',
            flex: '1 1 auto',
            minHeight: 0,
          }}
        >
          {children}
        </div>

        {footer && (
          <div
            style={{
              padding: '0.85rem 1.25rem',
              borderTop: '1px solid rgba(148, 163, 184, 0.18)',
              background: 'rgba(15, 23, 42, 0.72)',
              display: 'flex',
              justifyContent: 'flex-end',
              alignItems: 'center',
              gap: '0.5rem',
              flexWrap: 'wrap',
              flexShrink: 0,
            }}
          >
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body
  );
};

export default PortalModal;
