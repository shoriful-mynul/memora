import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Check,
  MessageSquare,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import type { KnowledgeDocument } from '../types';
import { findMatchesInDocument } from '../lib/search';
import { formatBytes, formatRelativeDate } from '../lib/storage';

interface DocumentPreviewDrawerProps {
  document: KnowledgeDocument | null;
  initialPage?: number;
  onClose: () => void;
  onAskAbout: (doc: KnowledgeDocument) => void;
  onGenerateInsights: (doc: KnowledgeDocument) => void;
}

export const DocumentPreviewDrawer: React.FC<DocumentPreviewDrawerProps> = ({
  document,
  initialPage = 1,
  onClose,
  onAskAbout,
  onGenerateInsights,
}) => {
  const [pageNumber, setPageNumber] = useState(initialPage);
  const [searchQuery, setSearchQuery] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setPageNumber(initialPage || 1);
    setSearchQuery('');
    setCopied(false);
  }, [document?.id, initialPage]);

  useEffect(() => {
    if (!document) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [document, onClose]);

  const matches = useMemo(() => {
    if (!document || !searchQuery.trim()) return [];
    return findMatchesInDocument(document, searchQuery);
  }, [document, searchQuery]);

  if (!document) return null;

  const currentPage =
    document.pages.find((p) => p.pageNumber === pageNumber) ?? document.pages[0];
  const currentIndex = Math.max(
    0,
    document.pages.findIndex((p) => p.pageNumber === currentPage.pageNumber)
  );

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(currentPage.text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard unavailable in restricted context
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-[#111827]/45 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label={`Preview ${document.title}`}
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl h-full bg-white dark:bg-[#182132] border-l border-[#E5E7F0] dark:border-[#263248] flex flex-col animate-enter"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-6 py-5 border-b border-[#E5E7F0] dark:border-[#263248] flex items-start justify-between gap-4">
          <div className="min-w-0 space-y-1.5">
            <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] flex flex-wrap items-center gap-1.5">
              <span>{document.isSample ? 'Sample workspace' : 'Uploaded'}</span>
              <span aria-hidden="true">·</span>
              <span>{document.fileType.toUpperCase()}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                {document.pageCount} {document.pageCount === 1 ? 'page' : 'pages'}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                {document.wordCount.toLocaleString()} words
              </span>
              <span aria-hidden="true">·</span>
              <span>{formatBytes(document.sizeBytes)}</span>
              <span aria-hidden="true">·</span>
              <span>{formatRelativeDate(document.uploadedAt)}</span>
            </p>
            <h2 className="font-display text-lg font-bold text-[#111827] dark:text-white leading-snug">
              {document.title}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close document preview"
            className="p-2 rounded-lg text-[#5B6478] hover:text-[#111827] dark:text-[#9CA3B5] dark:hover:text-white hover:bg-[#F3F3FA] dark:hover:bg-[#232F46] cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Search & Page controls */}
        <div className="px-6 py-3 border-b border-[#E5E7F0] dark:border-[#263248] bg-[#F7F7FB] dark:bg-[#111827]/60 flex flex-wrap items-center justify-between gap-3">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-4 h-4 text-[#5B6478] dark:text-[#9CA3B5] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search inside this document…"
              className="w-full pl-9 pr-3 py-1.5 text-sm rounded-lg border border-[#E5E7F0] dark:border-[#263248] bg-white dark:bg-[#182132] text-[#111827] dark:text-white placeholder:text-[#8A92A5]"
            />
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={currentIndex <= 0}
              onClick={() => setPageNumber(document.pages[currentIndex - 1].pageNumber)}
              aria-label="Previous page"
              className="p-1.5 rounded-lg border border-[#E5E7F0] dark:border-[#263248] bg-white dark:bg-[#182132] disabled:opacity-40 hover:bg-[#F3F3FA] dark:hover:bg-[#232F46] cursor-pointer"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <span className="text-xs font-mono tabular-nums text-[#5B6478] dark:text-[#9CA3B5] px-1 whitespace-nowrap">
              Page {currentPage.pageNumber} / {document.pages[document.pages.length - 1].pageNumber}
            </span>
            <button
              type="button"
              disabled={currentIndex >= document.pages.length - 1}
              onClick={() => setPageNumber(document.pages[currentIndex + 1].pageNumber)}
              aria-label="Next page"
              className="p-1.5 rounded-lg border border-[#E5E7F0] dark:border-[#263248] bg-white dark:bg-[#182132] disabled:opacity-40 hover:bg-[#F3F3FA] dark:hover:bg-[#232F46] cursor-pointer"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Local in-doc search matches */}
        {searchQuery.trim() && (
          <div className="px-6 py-2.5 border-b border-[#E5E7F0] dark:border-[#263248] bg-[#EFEFF8]/60 dark:bg-[#1E293B]/60 text-xs">
            {matches.length === 0 ? (
              <p className="text-[#5B6478] dark:text-[#9CA3B5]">
                No matches found for &ldquo;{searchQuery}&rdquo;.
              </p>
            ) : (
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-medium text-[#111827] dark:text-white">
                  {matches.length} matching {matches.length === 1 ? 'page' : 'pages'}:
                </span>
                {matches.map((m) => (
                  <button
                    key={m.pageNumber}
                    type="button"
                    onClick={() => setPageNumber(m.pageNumber)}
                    className={`px-2 py-0.5 rounded font-mono tabular-nums cursor-pointer transition-colors ${
                      m.pageNumber === currentPage.pageNumber
                        ? 'bg-[#7667F8] text-white'
                        : 'bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] text-[#111827] dark:text-white hover:border-[#7667F8]'
                    }`}
                  >
                    p. {m.pageNumber}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Document text body */}
        <div className="flex-1 overflow-y-auto px-6 sm:px-8 py-6">
          <div className="max-w-[65ch] space-y-4">
            <div className="flex items-center justify-between gap-2 pb-2 border-b border-[#EFEFF6] dark:border-[#243044]">
              <span className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5] font-mono tabular-nums">
                {document.fileType === 'pdf' ? 'Page' : 'Section'} {currentPage.pageNumber}
              </span>
              <button
                type="button"
                onClick={handleCopy}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5] hover:text-[#111827] dark:hover:text-white cursor-pointer"
              >
                {copied ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-[#16A34A] dark:text-[#74DCC3]" />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    Copy page text
                  </>
                )}
              </button>
            </div>
            <div className="whitespace-pre-wrap text-[15px] leading-[1.72] text-[#1F2937] dark:text-[#E5E7EB]">
              {currentPage.text}
            </div>
            {document.truncated && (
              <p className="text-xs text-amber-700 dark:text-amber-300 pt-3 border-t border-[#EFEFF6] dark:border-[#243044]">
                Note: This document was trimmed to stay within browser storage and processing limits.
              </p>
            )}
          </div>
        </div>

        {/* Footer actions */}
        <div className="px-6 py-4 border-t border-[#E5E7F0] dark:border-[#263248] bg-[#F7F7FB] dark:bg-[#111827]/60 flex flex-wrap items-center justify-end gap-3">
          <button
            type="button"
            onClick={() => onGenerateInsights(document)}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] bg-white dark:bg-[#182132] text-[#111827] dark:text-white hover:border-[#7667F8] transition-colors cursor-pointer whitespace-nowrap"
          >
            <Sparkles className="w-4 h-4 text-[#7667F8] dark:text-[#A99CFF]" />
            Generate insights
          </button>
          <button
            type="button"
            onClick={() => onAskAbout(document)}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-[#7667F8] text-white hover:bg-[#6556EC] transition-colors cursor-pointer whitespace-nowrap"
          >
            <MessageSquare className="w-4 h-4" />
            Ask AI about this
          </button>
        </div>
      </div>
    </div>
  );
};
