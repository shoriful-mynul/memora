import React from 'react';
import { AlertCircle, RefreshCw, X } from 'lucide-react';

interface ErrorBannerProps {
  title?: string;
  message: string;
  onRetry?: () => void;
  onDismiss?: () => void;
  tone?: 'error' | 'warning';
}

export const ErrorBanner: React.FC<ErrorBannerProps> = ({
  title,
  message,
  onRetry,
  onDismiss,
  tone = 'error',
}) => {
  const isWarning = tone === 'warning';
  return (
    <div
      role="alert"
      className={`rounded-xl border px-4 py-3.5 flex items-start gap-3 ${
        isWarning
          ? 'bg-amber-50/80 border-amber-200 text-amber-950 dark:bg-amber-500/10 dark:border-amber-500/25 dark:text-amber-200'
          : 'bg-rose-50/80 border-rose-200 text-rose-950 dark:bg-rose-500/10 dark:border-rose-500/25 dark:text-rose-200'
      }`}
    >
      <AlertCircle
        className={`w-4.5 h-4.5 shrink-0 mt-0.5 ${
          isWarning ? 'text-amber-600 dark:text-amber-400' : 'text-rose-600 dark:text-rose-400'
        }`}
      />
      <div className="min-w-0 flex-1 space-y-1">
        {title && <p className="text-sm font-semibold leading-snug">{title}</p>}
        <p className="text-sm leading-relaxed opacity-90">{message}</p>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="mt-2 inline-flex items-center gap-1.5 text-xs font-semibold underline underline-offset-4 hover:opacity-80 transition-opacity cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Try again
          </button>
        )}
      </div>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss message"
          className="p-1 rounded-md opacity-70 hover:opacity-100 transition-opacity cursor-pointer shrink-0"
        >
          <X className="w-4 h-4" />
        </button>
      )}
    </div>
  );
};
