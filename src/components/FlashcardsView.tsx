import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  FileText,
  Layers,
  Loader2,
  RefreshCw,
  RotateCcw,
  Sparkles,
} from 'lucide-react';
import type { FlashcardDeck, KnowledgeDocument } from '../types';
import { ApiError, generateFlashcardsApi } from '../lib/api';
import { createId } from '../lib/storage';
import { ErrorBanner } from './ErrorBanner';

interface FlashcardsViewProps {
  documents: KnowledgeDocument[];
  deck: FlashcardDeck | null;
  onDeckGenerated: (deck: FlashcardDeck | null) => void;
  onOpenDocumentAtPage: (docId: string, pageNumber: number) => void;
  onOpenUpload: () => void;
  isReadOnly?: boolean;
}

const CARD_COUNT_OPTIONS = [5, 8, 10, 12] as const;

export const FlashcardsView: React.FC<FlashcardsViewProps> = ({
  documents,
  deck,
  onDeckGenerated,
  onOpenDocumentAtPage,
  onOpenUpload,
  isReadOnly = false,
}) => {
  const [selectedDocIds, setSelectedDocIds] = useState<string[]>(() => documents.map((d) => d.id));
  const [cardCount, setCardCount] = useState<number>(8);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  // Keep selected docs aligned if library changes
  useEffect(() => {
    setSelectedDocIds((prev) => {
      const valid = prev.filter((id) => documents.some((d) => d.id === id));
      return valid.length > 0 ? valid : documents.map((d) => d.id);
    });
  }, [documents]);

  // Reset card index & flip state whenever a new deck replaces the previous one
  useEffect(() => {
    setCurrentIndex(0);
    setFlipped(false);
  }, [deck?.id]);

  // Abort any in-flight generation on unmount
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const selectedDocs = useMemo(
    () => documents.filter((d) => selectedDocIds.includes(d.id)),
    [documents, selectedDocIds]
  );

  const cards = deck?.cards ?? [];
  const totalCards = cards.length;
  const safeIndex = totalCards > 0 ? Math.min(currentIndex, totalCards - 1) : 0;
  const activeCard = totalCards > 0 ? cards[safeIndex] : null;
  const progressPct = totalCards > 0 ? Math.round(((safeIndex + 1) / totalCards) * 100) : 0;

  const canGoPrev = safeIndex > 0;
  const canGoNext = safeIndex < totalCards - 1;

  const goPrev = () => {
    if (!canGoPrev) return;
    setCurrentIndex((i) => Math.max(0, i - 1));
    setFlipped(false);
  };

  const goNext = () => {
    if (!canGoNext) return;
    setCurrentIndex((i) => Math.min(totalCards - 1, i + 1));
    setFlipped(false);
  };

  // Keyboard shortcuts for quick study (ignore when focused inside form controls)
  useEffect(() => {
    if (!activeCard) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) {
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setCurrentIndex((i) => {
          if (i <= 0) return 0;
          setFlipped(false);
          return i - 1;
        });
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setCurrentIndex((i) => {
          if (i >= totalCards - 1) return totalCards - 1;
          setFlipped(false);
          return i + 1;
        });
      } else if (e.key === ' ' && tag !== 'button' && tag !== 'a') {
        e.preventDefault();
        setFlipped((f) => !f);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeCard, totalCards]);

  const toggleDoc = (id: string) => {
    setSelectedDocIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const allSelected = documents.length > 0 && selectedDocIds.length === documents.length;

  const toggleAllDocs = () => {
    setSelectedDocIds(allSelected ? [] : documents.map((d) => d.id));
  };

  const handleGenerate = async () => {
    if (loading || selectedDocs.length === 0) return;
    setError(null);
    setLoading(true);
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const response = await generateFlashcardsApi({
        documents: selectedDocs,
        cardCount,
        signal: controller.signal,
      });

      const created: FlashcardDeck = {
        id: createId('deck'),
        title: response.title,
        docIds: selectedDocs.map((d) => d.id),
        cards: response.cards,
        model: response.model,
        generatedAt: response.generatedAt,
        contextTruncated: response.contextTruncated,
      };
      onDeckGenerated(created);
    } catch (err) {
      if (!(err instanceof ApiError && err.code === 'ABORTED')) {
        setError(
          err instanceof Error
            ? err.message
            : 'Unable to generate flashcards right now. Please try again.'
        );
      }
    } finally {
      abortRef.current = null;
      setLoading(false);
    }
  };

  const handleCancel = () => {
    abortRef.current?.abort();
  };

  if (documents.length === 0) {
    return (
      <div className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] py-16 px-6 text-center space-y-3 animate-enter">
        <Layers className="w-9 h-9 mx-auto text-[#A99CFF]" />
        <h2 className="font-display text-lg font-bold text-[#111827] dark:text-white">
          Upload documents to create flashcards
        </h2>
        <p className="text-sm text-[#5B6478] dark:text-[#9CA3B5] max-w-md mx-auto">
          Generate concise Q&amp;A flashcards grounded in your study materials with source
          references for quick revision.
        </p>
        <button
          type="button"
          onClick={onOpenUpload}
          disabled={isReadOnly}
          className="px-4 py-2 text-sm font-medium rounded-lg bg-[#7667F8] text-white hover:bg-[#6556EC] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
        >
          Upload document
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6 animate-enter">
      {/* Generator Controls */}
      <section className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-5 sm:p-6 space-y-5">
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
          <div className="flex flex-wrap items-end gap-4">
            <div className="space-y-1.5">
              <label
                htmlFor="flashcard-count"
                className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5] block"
              >
                Deck size
              </label>
              <select
                id="flashcard-count"
                value={cardCount}
                onChange={(e) => setCardCount(Number(e.target.value))}
                disabled={loading}
                className="rounded-lg border border-[#E5E7F0] dark:border-[#263248] bg-[#F7F7FB] dark:bg-[#111827] px-3 py-2 text-sm text-[#111827] dark:text-white tabular-nums disabled:opacity-50"
              >
                {CARD_COUNT_OPTIONS.map((count) => (
                  <option key={count} value={count}>
                    {count} cards
                  </option>
                ))}
              </select>
            </div>
            <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] pb-2">
              {selectedDocs.length} of {documents.length}{' '}
              {documents.length === 1 ? 'document' : 'documents'} selected
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {loading && (
              <button
                type="button"
                onClick={handleCancel}
                className="px-3.5 py-2 text-sm font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] text-[#4B5563] dark:text-[#CBD5E1] hover:bg-[#F7F7FB] dark:hover:bg-[#1E293B] cursor-pointer"
              >
                Cancel
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleGenerate()}
              disabled={loading || selectedDocs.length === 0}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-[#7667F8] text-white hover:bg-[#6556EC] transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {loading ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Generating cards…
                </>
              ) : (
                <>
                  <Sparkles className="w-4 h-4" />
                  {deck ? 'Regenerate deck' : 'Generate flashcards'}
                </>
              )}
            </button>
          </div>
        </div>

        {/* Document Scope Selector */}
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5]">
              Source documents
            </span>
            <button
              type="button"
              onClick={toggleAllDocs}
              disabled={loading}
              className="text-xs font-medium text-[#5B4CE6] dark:text-[#A99CFF] hover:underline cursor-pointer disabled:opacity-50"
            >
              {allSelected ? 'Clear selection' : 'Select all'}
            </button>
          </div>
          <div className="flex flex-wrap gap-2">
            {documents.map((doc) => {
              const selected = selectedDocIds.includes(doc.id);
              return (
                <button
                  key={doc.id}
                  type="button"
                  aria-pressed={selected}
                  disabled={loading}
                  onClick={() => toggleDoc(doc.id)}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer max-w-[260px] disabled:opacity-50 ${
                    selected
                      ? 'bg-[#7667F8]/12 border-[#7667F8]/45 text-[#5B4CE6] dark:bg-[#7667F8]/20 dark:border-[#7667F8]/50 dark:text-[#C4BAFF]'
                      : 'bg-[#F7F7FB] dark:bg-[#111827] border-[#E5E7F0] dark:border-[#263248] text-[#4B5563] dark:text-[#9CA3B5] hover:border-[#A99CFF]'
                  }`}
                >
                  <FileText className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">{doc.title}</span>
                </button>
              );
            })}
          </div>
        </div>
      </section>

      {error && (
        <ErrorBanner
          title="Could not generate flashcards"
          message={error}
          onRetry={selectedDocs.length > 0 ? () => void handleGenerate() : undefined}
          onDismiss={() => setError(null)}
        />
      )}

      {/* Loading State */}
      {loading && !activeCard && (
        <section className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] py-16 px-6 flex flex-col items-center justify-center gap-3 text-center">
          <Loader2 className="w-6 h-6 animate-spin text-[#7667F8]" />
          <p className="font-display text-base font-semibold text-[#111827] dark:text-white">
            Building your revision deck…
          </p>
          <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] max-w-sm">
            Extracting key concepts and crafting source-grounded question &amp; answer cards.
          </p>
        </section>
      )}

      {/* Empty State (documents exist, no deck generated yet) */}
      {!loading && !activeCard && (
        <section className="rounded-xl bg-white dark:bg-[#182132] border border-dashed border-[#D5D8E6] dark:border-[#324059] py-14 px-6 text-center space-y-2.5">
          <Layers className="w-8 h-8 mx-auto text-[#A99CFF]" />
          <h3 className="font-display text-base font-bold text-[#111827] dark:text-white">
            Ready for a quick revision session
          </h3>
          <p className="text-sm text-[#5B6478] dark:text-[#9CA3B5] max-w-md mx-auto">
            Select one or more documents above and click{' '}
            <span className="font-medium text-[#111827] dark:text-white">Generate flashcards</span>{' '}
            to create a deck you can flip through right here.
          </p>
        </section>
      )}

      {/* Active Flashcard Deck */}
      {activeCard && deck && (
        <section className="space-y-4">
          {/* Deck Header + Progress */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <h2 className="font-display text-lg font-bold text-[#111827] dark:text-white truncate">
                {deck.title}
              </h2>
              <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] font-mono tabular-nums">
                Card {safeIndex + 1} of {totalCards}
                {deck.contextTruncated ? ' · Excerpted from large source set' : ''}
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setCurrentIndex(0);
                  setFlipped(false);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] bg-white dark:bg-[#182132] text-[#4B5563] dark:text-[#CBD5E1] hover:border-[#7667F8] cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Restart
              </button>
              <button
                type="button"
                onClick={() => onDeckGenerated(null)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] bg-white dark:bg-[#182132] text-[#4B5563] dark:text-[#CBD5E1] hover:border-[#7667F8] cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                New deck
              </button>
            </div>
          </div>

          {/* Progress Bar */}
          <div
            className="h-1.5 w-full rounded-full bg-[#ECECF4] dark:bg-[#263248] overflow-hidden"
            role="progressbar"
            aria-valuenow={safeIndex + 1}
            aria-valuemin={1}
            aria-valuemax={totalCards}
            aria-label="Flashcard deck progress"
          >
            <div
              className="h-full bg-[#7667F8] transition-all duration-300"
              style={{ width: `${progressPct}%` }}
            />
          </div>

          {/* Interactive Flip Card */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setFlipped((f) => !f)}
              aria-pressed={flipped}
              aria-label={
                flipped
                  ? 'Showing answer. Click to show question.'
                  : 'Showing question. Click to reveal answer.'
              }
              className={`w-full min-h-[260px] sm:min-h-[300px] rounded-2xl border p-6 sm:p-10 text-left flex flex-col justify-between gap-6 transition-all duration-200 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#7667F8] ${
                flipped
                  ? 'bg-[#F8F7FF] dark:bg-[#1E2440] border-[#7667F8]/45 dark:border-[#7667F8]/55 shadow-sm'
                  : 'bg-white dark:bg-[#182132] border-[#E5E7F0] dark:border-[#263248] hover:border-[#A99CFF] shadow-sm'
              }`}
            >
              <div className="flex items-center justify-between gap-3 w-full">
                <span
                  className={`text-[11px] font-semibold uppercase tracking-wider ${
                    flipped
                      ? 'text-[#5B4CE6] dark:text-[#A99CFF]'
                      : 'text-[#5B6478] dark:text-[#9CA3B5]'
                  }`}
                >
                  {flipped ? 'Answer' : 'Question'}
                </span>
                <span className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                  {flipped ? 'Click to see question' : 'Click to reveal answer'}
                </span>
              </div>

              <div className="flex-1 flex items-center justify-center py-2">
                <p
                  className={`text-center leading-relaxed max-w-2xl ${
                    flipped
                      ? 'text-base sm:text-lg font-medium text-[#111827] dark:text-[#F3F4F6]'
                      : 'font-display text-xl sm:text-2xl font-bold text-[#111827] dark:text-white'
                  }`}
                >
                  {flipped ? activeCard.back : activeCard.front}
                </p>
              </div>

              <div className="flex items-center justify-between gap-3 w-full text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                <span className="font-mono tabular-nums">
                  {String(safeIndex + 1).padStart(2, '0')} / {String(totalCards).padStart(2, '0')}
                </span>
                <span>{flipped ? 'Flip back' : 'Tap or press Space to flip'}</span>
              </div>
            </button>

            {/* Source Reference Row (outside flip button so click opens document cleanly) */}
            {flipped && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 px-1">
                <span className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">Source reference</span>
                {activeCard.documentId ? (
                  <button
                    type="button"
                    onClick={() =>
                      onOpenDocumentAtPage(activeCard.documentId!, activeCard.sourcePage)
                    }
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-[#5B4CE6] dark:text-[#C4BAFF] hover:underline cursor-pointer max-w-full"
                  >
                    <FileText className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">
                      {activeCard.sourceDocTitle} · p. {activeCard.sourcePage}
                    </span>
                  </button>
                ) : (
                  <span className="inline-flex items-center gap-1.5 text-xs text-[#5B6478] dark:text-[#9CA3B5] max-w-full">
                    <FileText className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">
                      {activeCard.sourceDocTitle} · p. {activeCard.sourcePage}
                    </span>
                  </span>
                )}
              </div>
            )}
          </div>

          {/* Navigation Controls */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <button
              type="button"
              onClick={goPrev}
              disabled={!canGoPrev}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] bg-white dark:bg-[#182132] text-[#111827] dark:text-white hover:border-[#7667F8] transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <ChevronLeft className="w-4 h-4" />
              Previous
            </button>

            <button
              type="button"
              onClick={() => setFlipped((f) => !f)}
              className="px-4 py-2 text-sm font-medium rounded-lg bg-[#7667F8] text-white hover:bg-[#6556EC] transition-colors cursor-pointer"
            >
              {flipped ? 'Show question' : 'Show answer'}
            </button>

            <button
              type="button"
              onClick={goNext}
              disabled={!canGoNext}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] bg-white dark:bg-[#182132] text-[#111827] dark:text-white hover:border-[#7667F8] transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Next
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        </section>
      )}
    </div>
  );
};
