import React from 'react';

interface MemoraLogoProps {
  compact?: boolean;
  className?: string;
}

export const MemoraLogo: React.FC<MemoraLogoProps> = ({ compact = false, className = '' }) => {
  return (
    <div className={`inline-flex items-center gap-2.5 shrink-0 select-none ${className}`}>
      <svg
        width={compact ? 28 : 30}
        height={compact ? 28 : 30}
        viewBox="0 0 36 36"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
        className="shrink-0"
      >
        {/* Back layered sheet */}
        <rect
          x="5"
          y="7"
          width="11"
          height="22"
          rx="3"
          fill="#A99CFF"
          fillOpacity="0.45"
        />
        {/* Right layered sheet */}
        <rect
          x="20"
          y="7"
          width="11"
          height="22"
          rx="3"
          fill="#7667F8"
          fillOpacity="0.88"
        />
        {/* Left foreground document fold forming abstract M */}
        <path
          d="M7 10.5C7 8.84315 8.34315 7.5 10 7.5H11.2L18 16.4L24.8 7.5H26C27.6569 7.5 29 8.84315 29 10.5V25.5C29 27.1569 27.6569 28.5 26 28.5C24.3431 28.5 23 27.1569 23 25.5V16.6L18 22.8L13 16.6V25.5C13 27.1569 11.6569 28.5 10 28.5C8.34315 28.5 7 27.1569 7 25.5V10.5Z"
          fill="#7667F8"
        />
        {/* Knowledge connection bridge node */}
        <circle cx="18" cy="14" r="2.6" fill="#74DCC3" />
      </svg>
      {!compact && (
        <span className="font-display text-[19px] font-bold tracking-tight text-[#111827] dark:text-white whitespace-nowrap">
          Memora
        </span>
      )}
    </div>
  );
};
