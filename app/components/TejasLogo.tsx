'use client';

import React from 'react';

interface TejasLogoProps {
  size?: 'sm' | 'md' | 'lg' | 'xl';
  showText?: boolean;
  subtitle?: string;
  centered?: boolean;
}

const SIZE_MAP: Record<NonNullable<TejasLogoProps['size']>, number> = {
  sm: 30,
  md: 38,
  lg: 54,
  xl: 72,
};

export const TejasLogo: React.FC<TejasLogoProps> = ({
  size = 'md',
  showText = true,
  subtitle = 'Brokerage Management',
  centered = false,
}) => {
  const dim = SIZE_MAP[size];
  const radius = size === 'xl' ? 18 : size === 'lg' ? 14 : 10;

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: centered ? 'column' : 'row',
        alignItems: 'center',
        justifyContent: centered ? 'center' : 'flex-start',
        gap: centered ? '0.75rem' : '0.7rem',
        textAlign: centered ? 'center' : 'left',
      }}
    >
      <div
        style={{
          width: `${dim}px`,
          height: `${dim}px`,
          borderRadius: `${radius}px`,
          background: '#FFFFFF',
          border: '1px solid #D2D2D7',
          boxShadow: '0 1px 2px rgba(0, 0, 0, 0.06)',
          padding: `${Math.max(4, Math.round(dim * 0.12))}px`,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
        }}
      >
        <img
          src="/tejascanvassingicon.png"
          alt="Tejas Canvassing Logo"
          style={{
            width: '100%',
            height: '100%',
            objectFit: 'contain',
            display: 'block',
          }}
        />
      </div>

      {showText && (
        <div style={{ minWidth: 0 }}>
          <div
            style={{
              fontSize: size === 'xl' ? '1.35rem' : size === 'lg' ? '1.12rem' : '0.95rem',
              fontWeight: 800,
              letterSpacing: '0.06em',
              color: '#1D1D1F',
              lineHeight: 1.15,
            }}
          >
            TEJAS CANVASSING
          </div>
          {subtitle && (
            <div
              style={{
                fontSize: size === 'xl' ? '12px' : '10.5px',
                fontWeight: 600,
                color: '#6E6E73',
                letterSpacing: '0.05em',
                textTransform: 'uppercase',
                marginTop: '2px',
              }}
            >
              {subtitle}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default TejasLogo;
