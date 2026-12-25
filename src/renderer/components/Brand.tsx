import { useId } from 'react';

export function BrandMark({ size = 30 }: { size?: number }) {
  const id = useId().replace(/:/g, '');
  return (
    <svg width={size} height={size * 1.16} viewBox="0 0 36 42" aria-hidden="true" className="brand-mark">
      <defs>
        <linearGradient id={`sf-${id}`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#7cc4ff" />
          <stop offset="0.48" stopColor="#3b82f6" />
          <stop offset="1" stopColor="#1d4ed8" />
        </linearGradient>
      </defs>
      <path d="M6 2h24a2 2 0 0 1 1.7 3L20.5 20.4a2.2 2.2 0 0 1-3.7 0L5.3 5A2 2 0 0 1 6 2Z" fill={`url(#sf-${id})`} opacity="0.92" />
      <path d="M11.4 20.6h13.2a2 2 0 0 1 1.8 1.2L34 35.6a2 2 0 0 1-1.8 2.9H3.8A2 2 0 0 1 2 35.6l7.6-13.8a2 2 0 0 1 1.8-1.2Z" fill={`url(#sf-${id})`} />
      <path d="M13 25h10l4.6 9.5H8.4L13 25Z" fill="#0b1424" opacity="0.34" />
      <rect x="2" y="39.2" width="32" height="2.8" rx="1.4" fill="#60a5fa" opacity="0.9" />
    </svg>
  );
}
