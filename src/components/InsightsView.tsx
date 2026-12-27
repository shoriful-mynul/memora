import React, { useEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, Lightbulb, Loader2, RefreshCw, Sparkles, Target } from 'lucide-react';
import type { DocumentInsights, KnowledgeDocument } from '../types';
import { generateInsightsApi, ApiError } from '../lib/api';
import { createId, formatRelativeDate } from '../lib/storage';
import { ErrorBanner } from './ErrorBanner';

interface InsightsViewProps {
  documents: KnowledgeDocument[];
  insights: DocumentInsights[];
  preselectedDocId: string | null;
  onConsumePreselectedDoc: () => void;
  onSaveInsight: (insight: DocumentInsights) => void;
  onOpenUpload: () => void;
  onPreviewDocument: (docId: string) => void;
}

export const InsightsView: React.FC<InsightsViewProps> = ({
  documents,
  insights,
  preselectedDocId,
  onConsumePreselectedDoc,
  onSaveInsight,
  onOpenUpload,
  onPreviewDocument,
}) => {
  const [targetKey, setTargetKey] = useState<string>('workspace');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (preselectedDocId && documents.some((d) => d.id === preselectedDocId)) {
      setTargetKey(preselectedDocId);
      onConsumePreselectedDoc();
    } else if (targetKey !== 'workspace' && !documents.some((d) => d.id === targetKey)) {
      setTargetKey(documents[0]?.id ?? 'workspace');
    }
  }, [preselectedDocId, documents, targetKey, onConsumePreselectedDoc]);

  const activeInsight = useMemo(() => {
    return insights.find((i) => i.targetKey === targetKey) ?? null;
  }, [insights, targetKey]);

  const targetDocs = useMemo(() => {
    if (targetKey === 'workspace') return documents;
    const found = documents.find((d) => d.id === targetKey);
    return found ? [found] : [];
  }, [documents, targetKey]);

  const targetTitle =
    targetKey === 'workspace'
      ? `Entire Workspace (${documents.length} documents)`
      : targetDocs[0]?.title ?? 'Selected document';

  const handleGenerate = async () => {
    if (loading || targetDocs.length === 0) return;
    setError(null);
    setLoading(true);
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const response = await generateInsightsApi({
        scope: targetKey === 'workspace' ? 'workspace' : 'document',
        documents: targetDocs,
        signal: controller.signal,
      });

      const saved: DocumentInsights = {
        id: createId('ins'),
        scope: targetKey === 'workspace' ? 'workspace' : 'document',
        targetKey,
        targetTitle,
        docIds: targetDocs.map((d) => d.id),
        summary: response.summary,
        keyTakeaways: response.keyTakeaways,
        importantConcepts: response.importantConcepts,
        actionableInsights: response.actionableInsights,
        terminology: response.terminology,
        model: response.model,
        generatedAt: response.generatedAt,
        contextTruncated: response.contextTruncated,
      };
      onSaveInsight(saved);
    } catch (err) {
      if (!(err instanceof ApiError && err.code === 'ABORTED')) {
        setError(
          err instanceof Error
            ? err.message
            : 'Unable to generate insights right now. Please try again.'
        );
      }
    } finally {
      abortRef.current = null;
      setLoading(false);
    }
  };

  if (documents.length === 0) {
    return (
      <div className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] py-16 px-6 text-center space-y-3 animate-enter">
        <Sparkles className="w-9 h-9 mx-auto text-[#A99CFF]" />
        <h2 className="font-display text-lg font-bold text-[#111827] dark:text-white">
          Add documents to generate insights
        </h2>
        <p className="text-sm text-[#5B6478] dark:text-[#9CA3B5] max-w-md mx-auto">
          Memora synthesizes summaries, key takeaways, core concepts, actionable ideas, and
          terminology directly from your library.
        </p>
        <button
          type="button"
          onClick={onOpenUpload}
          className="px-4 py-2 text-sm font-medium rounded-lg bg-[#7667F8] text-white hover:bg-[#6556EC] cursor-pointer"
        >
          Upload document
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6 animate-enter">
      {/* Controls bar */}
      <section className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-5 flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div className="space-y-1.5 flex-1 max-w-lg">
          <label
            htmlFor="insights-target-select"
            className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5] block"
          >
            Analyze source
          </label>
          <select
            id="insights-target-select"
            value={targetKey}
            onChange={(e) => {
              setTargetKey(e.target.value);
              setError(null);
            }}
            className="w-full rounded-lg border border-[#E5E7F0] dark:border-[#263248] bg-[#F7F7FB] dark:bg-[#111827] px-3.5 py-2.5 text-sm text-[#111827] dark:text-white"
          >
            <option value="workspace">Entire Workspace ({documents.length} documents)</option>
            {documents.map((doc) => (
              <option key={doc.id} value={doc.id}>
                {doc.title} {doc.isSample ? '(Sample)' : ''}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          {targetKey !== 'workspace' && (
            <button
              type="button"
              onClick={() => onPreviewDocument(targetKey)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2.5 text-sm font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] text-[#111827] dark:text-white hover:border-[#7667F8] transition-colors cursor-pointer whitespace-nowrap"
            >
              <BookOpen className="w-4 h-4" />
              Read source
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleGenerate()}
            disabled={loading}
            className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg bg-[#7667F8] text-white hover:bg-[#6556EC] transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
          >
            {loading ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                Analyzing…
              </>
            ) : activeInsight ? (
              <>
                <RefreshCw className="w-4 h-4" />
                Regenerate insights
              </>
            ) : (
              <>
                <Sparkles className="w-4 h-4" />
                Generate insights
              </>
            )}
          </button>
        </div>
      </section>

      {error && (
        <ErrorBanner
          title="Could not generate insights"
          message={error}
          onRetry={() => void handleGenerate()}
          onDismiss={() => setError(null)}
        />
      )}

      {loading && !activeInsight && (
        <div className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-8 space-y-5">
          <div className="flex items-center gap-2.5 text-sm text-[#5B6478] dark:text-[#9CA3B5]">
            <Loader2 className="w-4 h-4 animate-spin text-[#7667F8]" />
            <span>Extracting structured summary, concepts, and terminology with Gemini…</span>
          </div>
          <div className="space-y-2.5 animate-pulse">
            <div className="h-4 w-3/4 rounded bg-[#EFEFF6] dark:bg-[#232F46]" />
            <div className="h-4 w-full rounded bg-[#EFEFF6] dark:bg-[#232F46]" />
            <div className="h-4 w-5/6 rounded bg-[#EFEFF6] dark:bg-[#232F46]" />
          </div>
        </div>
      )}

      {!loading && !activeInsight && (
        <div className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] py-14 px-6 text-center space-y-3">
          <Lightbulb className="w-8 h-8 mx-auto text-[#A99CFF]" />
          <div className="space-y-1">
            <h3 className="font-display text-base font-semibold text-[#111827] dark:text-white">
              No insights generated for this selection yet
            </h3>
            <p className="text-sm text-[#5B6478] dark:text-[#9CA3B5] max-w-md mx-auto">
              Click Generate insights to create a grounded summary, key takeaways, important
              concepts, actionable recommendations, and glossary definitions.
            </p>
          </div>
        </div>
      )}

      {activeInsight && (
        <div className="space-y-6">
          {/* Summary */}
          <section className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-6 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-display text-lg font-bold text-[#111827] dark:text-white">
                Executive summary
              </h2>
              <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                Generated with Gemini · {formatRelativeDate(activeInsight.generatedAt)}
              </p>
            </div>
            <p className="text-[15px] leading-[1.72] text-[#1F2937] dark:text-[#E5E7EB] max-w-[75ch]">
              {activeInsight.summary}
            </p>
            {activeInsight.contextTruncated && (
              <p className="text-xs text-amber-700 dark:text-amber-300">
                Note: Very long sources were trimmed to the most representative pages.
              </p>
            )}
          </section>

          {/* Key Takeaways + Actionable Insights */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
            <section className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-6 space-y-4">
              <h3 className="font-display text-base font-semibold text-[#111827] dark:text-white">
                Key takeaways
              </h3>
              <ul className="space-y-3">
                {activeInsight.keyTakeaways.map((item, idx) => (
                  <li
                    key={idx}
                    className="flex items-start gap-3 text-sm leading-relaxed text-[#1F2937] dark:text-[#E5E7EB]"
                  >
                    <span className="font-mono text-xs text-[#7667F8] dark:text-[#A99CFF] tabular-nums mt-0.5 shrink-0">
                      0{idx + 1}.
                    </span>
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </section>

            <section className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-6 space-y-4">
              <div className="flex items-center gap-2">
                <Target className="w-4 h-4 text-[#7667F8] dark:text-[#A99CFF]" />
                <h3 className="font-display text-base font-semibold text-[#111827] dark:text-white">
                  Actionable insights
                </h3>
              </div>
              <div className="divide-y divide-[#EFEFF6] dark:divide-[#243044]">
                {activeInsight.actionableInsights.map((item, idx) => (
                  <div key={idx} className="py-3 first:pt-0 last:pb-0 space-y-1">
                    <p className="text-sm font-semibold text-[#111827] dark:text-white">
                      {item.title}
                    </p>
                    <p className="text-sm text-[#1F2937] dark:text-[#E5E7EB] leading-relaxed">
                      {item.action}
                    </p>
                    <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">{item.rationale}</p>
                  </div>
                ))}
              </div>
            </section>
          </div>

          {/* Important Concepts */}
          <section className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-6 space-y-4">
            <h3 className="font-display text-base font-semibold text-[#111827] dark:text-white">
              Important concepts
            </h3>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-5">
              {activeInsight.importantConcepts.map((concept, idx) => (
                <div
                  key={idx}
                  className="pt-3 border-t border-[#EFEFF6] dark:border-[#243044] space-y-1.5"
                >
                  <p className="font-display text-sm font-bold text-[#111827] dark:text-white">
                    {concept.name}
                  </p>
                  <p className="text-sm text-[#4B5563] dark:text-[#CBD5E1] leading-relaxed">
                    {concept.explanation}
                  </p>
                  <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                    Source: {concept.sourceTitle}
                  </p>
                </div>
              ))}
            </div>
          </section>

          {/* Important Terminology */}
          <section className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-6 space-y-4">
            <h3 className="font-display text-base font-semibold text-[#111827] dark:text-white">
              Important terminology
            </h3>
            <div className="overflow-x-auto">
              <table className="w-full text-sm text-left">
                <thead>
                  <tr className="border-b border-[#E5E7F0] dark:border-[#263248] text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                    <th className="py-2.5 pr-4 font-medium">Term</th>
                    <th className="py-2.5 pr-4 font-medium">Definition</th>
                    <th className="py-2.5 font-medium whitespace-nowrap">Source</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#EFEFF6] dark:divide-[#243044]">
                  {activeInsight.terminology.map((entry, idx) => (
                    <tr key={idx}>
                      <td className="py-3 pr-4 font-semibold text-[#111827] dark:text-white align-top whitespace-nowrap">
                        {entry.term}
                      </td>
                      <td className="py-3 pr-4 text-[#4B5563] dark:text-[#CBD5E1] leading-relaxed align-top">
                        {entry.definition}
                      </td>
                      <td className="py-3 text-xs text-[#5B6478] dark:text-[#9CA3B5] align-top whitespace-nowrap">
                        {entry.sourceTitle}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}
    </div>
  );
};
