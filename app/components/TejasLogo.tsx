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
          background: 'linear-gradient(180deg, rgba(255, 255, 255, 0.96) 0%, rgba(240, 240, 244, 0.92) 100%)',
          border: '1px solid rgba(255, 255, 255, 0.55)',
          boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.9), 0 6px 18px -4px rgba(230, 0, 18, 0.28), 0 2px 6px rgba(0, 0, 0, 0.45)',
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
              color: '#F5F5F7',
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
                color: '#A1A1AA',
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
