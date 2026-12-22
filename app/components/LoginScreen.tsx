'use client';

import React, { useState } from 'react';
import { getAuthorizedAdminUids, signInAdminWithEmail } from '../lib/firebase';
import TejasLogo from './TejasLogo';

interface LoginScreenProps {
  externalError?: string;
}

export const LoginScreen: React.FC<LoginScreenProps> = ({ externalError }) => {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (!email.trim() || !password) {
      setError('Please enter both email and password.');
      return;
    }

    if (getAuthorizedAdminUids().length === 0) {
      setError('No authorized administrator UIDs are configured (NEXT_PUBLIC_ADMIN_UIDS).');
      return;
    }

    setSubmitting(true);
    try {
      const { authorized } = await signInAdminWithEmail(email, password);
      if (!authorized) {
        setError('This account is not authorized to access Tejas Canvassing.');
      }
    } catch (err: any) {
      const code = err?.code || '';
      if (
        code === 'auth/invalid-credential' ||
        code === 'auth/wrong-password' ||
        code === 'auth/user-not-found' ||
        code === 'auth/invalid-email'
      ) {
        setError('Invalid email or password.');
      } else if (code === 'auth/too-many-requests') {
        setError('Too many failed sign-in attempts. Please wait and try again.');
      } else if (code === 'auth/user-disabled') {
        setError('This account has been disabled.');
      } else {
        setError(err?.message || 'Sign-in failed. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const displayError = error || externalError || '';

  return (
    <div
      style={{
        minHeight: '100vh',
        backgroundColor: '#F5F5F7',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '1.5rem',
        fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Source Sans 3', sans-serif",
      }}
    >
      <div
        className="liquid-glass-panel liquid-enter"
        style={{
          width: '100%',
          maxWidth: '420px',
          borderRadius: '14px',
          padding: '2.25rem 2rem',
          color: '#1D1D1F',
          boxShadow: '0 8px 28px rgba(0, 0, 0, 0.08)',
        }}
      >
        <div style={{ marginBottom: '1.75rem' }}>
          <TejasLogo size="xl" showText subtitle="Brokerage Management · Admin Sign In" centered />
        </div>

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px', fontWeight: 600, color: '#52525B' }}>
            Email
            <input
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="admin@example.com"
              style={{
                padding: '9px 12px',
                borderRadius: '8px',
                border: '1px solid #D2D2D7',
                background: '#FFFFFF',
                color: '#1D1D1F',
                fontSize: '13.5px',
                outline: 'none',
              }}
            />
          </label>

          <label style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px', fontWeight: 600, color: '#52525B' }}>
            Password
            <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
              <input
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter password"
                style={{
                  width: '100%',
                  padding: '9px 64px 9px 12px',
                  borderRadius: '8px',
                  border: '1px solid #D2D2D7',
                  background: '#FFFFFF',
                  color: '#1D1D1F',
                  fontSize: '13.5px',
                  outline: 'none',
                }}
              />
              <button
                type="button"
                onClick={() => setShowPassword((p) => !p)}
                style={{
                  position: 'absolute',
                  right: '8px',
                  background: 'transparent',
                  border: 'none',
                  color: '#E60012',
                  fontSize: '12px',
                  fontWeight: 600,
                  cursor: 'pointer',
                  padding: '4px 6px',
                }}
              >
                {showPassword ? 'Hide' : 'Show'}
              </button>
            </div>
          </label>

          {displayError && (
            <div
              role="alert"
              style={{
                background: '#FEF2F2',
                border: '1px solid #FECACA',
                color: '#B91C1C',
                padding: '8px 12px',
                borderRadius: '8px',
                fontSize: '12.5px',
                fontWeight: 600,
              }}
            >
              {displayError}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="liquid-btn-primary"
            style={{
              marginTop: '0.25rem',
              padding: '11px',
              fontSize: '14px',
              width: '100%',
            }}
          >
            {submitting && <span className="liquid-spinner" />}
            {submitting ? 'Signing In…' : 'Sign In'}
          </button>
        </form>
      </div>
    </div>
  );
};

export default LoginScreen;
