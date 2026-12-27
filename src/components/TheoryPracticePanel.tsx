import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  FileText,
  Info,
  Lightbulb,
  Loader2,
  PenLine,
  RotateCcw,
  Send,
  Sparkles,
} from 'lucide-react';
import type {
  KnowledgeDocument,
  QuizDifficulty,
  TheoryQuestion,
  TheoryQuestionTypeOption,
  TheorySession,
} from '../types';
import {
  ApiError,
  evaluateTheoryAnswerApi,
  generateTheoryQuestionsApi,
} from '../lib/api';
import { createId, formatRelativeDate } from '../lib/storage';
import { formatQuizDifficulty } from '../lib/quizBatch';
import { ErrorBanner } from './ErrorBanner';

interface TheoryPracticePanelProps {
  documents: KnowledgeDocument[];
  selectedDocs: KnowledgeDocument[];
  difficulty: QuizDifficulty;
  session: TheorySession | null;
  onSessionChange: (session: TheorySession | null) => void;
  onOpenDocumentAtPage: (docId: string, pageNumber: number) => void;
}

const QUESTION_TYPE_OPTIONS: Array<{ value: TheoryQuestionTypeOption; label: string }> = [
  { value: 'mixed', label: 'Mixed' },
  { value: 'short-answer', label: 'Short Answer' },
  { value: 'long-answer', label: 'Long Answer' },
];

const THEORY_COUNTS = [3, 5, 7, 10] as const;

export const TheoryPracticePanel: React.FC<TheoryPracticePanelProps> = ({
  documents,
  selectedDocs,
  difficulty,
  session,
  onSessionChange,
  onOpenDocumentAtPage,
}) => {
  const [questionCount, setQuestionCount] = useState<number>(5);
  const [questionType, setQuestionType] = useState<TheoryQuestionTypeOption>('mixed');
  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [evaluatingIds, setEvaluatingIds] = useState<Record<string, boolean>>({});
  const [questionErrors, setQuestionErrors] = useState<Record<string, string>>({});
  const genAbortRef = useRef<AbortController | null>(null);
  const evalAbortRefs = useRef<Record<string, AbortController>>({});

  useEffect(() => {
    return () => {
      genAbortRef.current?.abort();
      Object.values(evalAbortRefs.current).forEach((c) => c.abort());
    };
  }, []);

  const handleGenerate = async () => {
    if (generating || selectedDocs.length === 0) return;
    setGenerateError(null);
    setQuestionErrors({});
    setGenerating(true);
    genAbortRef.current?.abort();
    const controller = new AbortController();
    genAbortRef.current = controller;

    try {
      const response = await generateTheoryQuestionsApi({
        documents: selectedDocs,
        questionCount,
        questionType,
        difficulty,
        signal: controller.signal,
      });

      const created: TheorySession = {
        id: createId('theory'),
        title: response.title,
        docIds: selectedDocs.map((d) => d.id),
        difficulty: response.difficulty,
        questionType: response.questionType,
        questions: response.questions,
        submissions: {},
        model: response.model,
        generatedAt: response.generatedAt,
        contextTruncated: response.contextTruncated,
      };
      onSessionChange(created);
    } catch (err) {
      if (!(err instanceof ApiError && err.code === 'ABORTED')) {
        setGenerateError(
          err instanceof Error
            ? err.message
            : 'Unable to generate theory questions right now. Please try again.'
        );
      }
    } finally {
      genAbortRef.current = null;
      setGenerating(false);
    }
  };

  const handleDraftChange = (questionId: string, value: string) => {
    if (!session) return;
    const prevSub = session.submissions[questionId];
    onSessionChange({
      ...session,
      submissions: {
        ...session.submissions,
        [questionId]: {
          ...prevSub,
          draftAnswer: value,
        },
      },
    });
  };

  const handleSubmitAnswer = async (question: TheoryQuestion) => {
    if (!session) return;
    const draft = (session.submissions[question.id]?.draftAnswer ?? '').trim();
    if (!draft) {
      setQuestionErrors((prev) => ({
        ...prev,
        [question.id]: 'Please write an answer before submitting for evaluation.',
      }));
      return;
    }

    const sourceDocs = documents.filter((d) => session.docIds.includes(d.id));
    const docsForEval = sourceDocs.length > 0 ? sourceDocs : selectedDocs;
    if (docsForEval.length === 0) {
      setQuestionErrors((prev) => ({
        ...prev,
        [question.id]: 'No source documents are available to evaluate this answer.',
      }));
      return;
    }

    setQuestionErrors((prev) => {
      const next = { ...prev };
      delete next[question.id];
      return next;
    });
    setEvaluatingIds((prev) => ({ ...prev, [question.id]: true }));

    evalAbortRefs.current[question.id]?.abort();
    const controller = new AbortController();
    evalAbortRefs.current[question.id] = controller;

    try {
      const evaluation = await evaluateTheoryAnswerApi({
        documents: docsForEval,
        question,
        studentAnswer: draft,
        difficulty: session.difficulty,
        signal: controller.signal,
      });

      onSessionChange({
        ...session,
        submissions: {
          ...session.submissions,
          [question.id]: {
            draftAnswer: draft,
            submittedAnswer: draft,
            evaluation,
          },
        },
      });
    } catch (err) {
      if (!(err instanceof ApiError && err.code === 'ABORTED')) {
        setQuestionErrors((prev) => ({
          ...prev,
          [question.id]:
            err instanceof Error
              ? err.message
              : 'Could not evaluate your answer right now. Please try again.',
        }));
      }
    } finally {
      delete evalAbortRefs.current[question.id];
      setEvaluatingIds((prev) => {
        const next = { ...prev };
        delete next[question.id];
        return next;
      });
    }
  };

  const evaluatedCount = session
    ? session.questions.filter((q) => Boolean(session.submissions[q.id]?.evaluation)).length
    : 0;

  return (
    <div className="space-y-5">
      {/* Theory Generation Controls */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-5">
        <div className="flex flex-wrap items-end gap-4">
          <div className="space-y-1.5">
            <label
              htmlFor="theory-count"
              className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5] block"
            >
              Questions
            </label>
            <select
              id="theory-count"
              value={questionCount}
              onChange={(e) => setQuestionCount(Number(e.target.value))}
              disabled={generating}
              className="rounded-lg border border-[#E5E7F0] dark:border-[#263248] bg-[#F7F7FB] dark:bg-[#111827] px-3 py-2 text-sm text-[#111827] dark:text-white tabular-nums disabled:opacity-50"
            >
              {THEORY_COUNTS.map((count) => (
                <option key={count} value={count}>
                  {count} questions
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <span className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5] block">
              Answer format
            </span>
            <div
              className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#ECECF4] dark:bg-[#111827]"
              role="group"
              aria-label="Theory question format"
            >
              {QUESTION_TYPE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={questionType === opt.value}
                  disabled={generating}
                  onClick={() => setQuestionType(opt.value)}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50 ${
                    questionType === opt.value
                      ? 'bg-white dark:bg-[#182132] text-[#111827] dark:text-white shadow-xs'
                      : 'text-[#5B6478] dark:text-[#9CA3B5] hover:text-[#111827] dark:hover:text-white'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0 self-start md:self-auto">
          {generating && (
            <button
              type="button"
              onClick={() => genAbortRef.current?.abort()}
              className="px-3.5 py-2 text-sm font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] text-[#4B5563] dark:text-[#CBD5E1] hover:bg-[#F7F7FB] dark:hover:bg-[#1E293B] cursor-pointer"
            >
              Cancel
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleGenerate()}
            disabled={generating || selectedDocs.length === 0}
            className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg bg-[#7667F8] text-white hover:bg-[#6556EC] transition-colors cursor-pointer disabled:opacity-40 whitespace-nowrap"
          >
            {generating ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                Generating questions…
              </>
            ) : (
              <>
                <PenLine className="w-4 h-4" />
                {session ? 'New theory set' : 'Generate theory set'}
              </>
            )}
          </button>
        </div>
      </div>

      {/* Indicative assessment notice */}
      <div className="rounded-xl border border-[#E5E7F0] dark:border-[#263248] bg-[#F8F7FF] dark:bg-[#182132] px-4 py-3 flex items-start gap-2.5 text-xs text-[#4B5563] dark:text-[#CBD5E1]">
        <Info className="w-4 h-4 text-[#7667F8] dark:text-[#A99CFF] shrink-0 mt-0.5" />
        <p className="leading-relaxed">
          <strong className="text-[#111827] dark:text-white font-semibold">
            Practice self-assessment:
          </strong>{' '}
          Model answers stay hidden until you submit your response. Feedback and scores are
          AI-generated indicative assessments for study practice — not official academic grading.
        </p>
      </div>

      {generateError && (
        <ErrorBanner
          title="Could not generate theory questions"
          message={generateError}
          onRetry={() => void handleGenerate()}
          onDismiss={() => setGenerateError(null)}
        />
      )}

      {generating && !session && (
        <div className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] py-14 px-6 flex items-center justify-center gap-2.5 text-sm text-[#5B6478] dark:text-[#9CA3B5]">
          <Loader2 className="w-4 h-4 animate-spin text-[#7667F8]" />
          <span>Writing exam-style short &amp; long answer prompts…</span>
        </div>
      )}

      {!generating && !session && (
        <div className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] py-14 px-6 text-center space-y-2">
          <BookOpen className="w-8 h-8 mx-auto text-[#A99CFF]" />
          <h3 className="font-display text-base font-semibold text-[#111827] dark:text-white">
            No theory practice set yet
          </h3>
          <p className="text-sm text-[#5B6478] dark:text-[#9CA3B5] max-w-md mx-auto">
            Select your documents, difficulty, and answer format above to generate grounded short
            and long answer questions with indicative AI feedback.
          </p>
        </div>
      )}

      {session && (
        <div className="space-y-5">
          {/* Session Summary Header */}
          <div className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-5 flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1 min-w-0">
              <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                {formatQuizDifficulty(session.difficulty)} · {session.questions.length} questions ·{' '}
                {formatRelativeDate(session.generatedAt)}
                {session.contextTruncated ? ' · Excerpted context' : ''}
              </p>
              <h2 className="font-display text-xl font-bold text-[#111827] dark:text-white truncate">
                {session.title}
              </h2>
            </div>
            <div className="flex items-center gap-4 shrink-0">
              <div className="text-right">
                <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">Evaluated</p>
                <p className="font-display text-xl font-bold text-[#111827] dark:text-white tabular-nums">
                  {evaluatedCount} / {session.questions.length}
                </p>
              </div>
              <button
                type="button"
                onClick={() => onSessionChange(null)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] hover:border-[#7667F8] cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Clear
              </button>
            </div>
          </div>

          {/* Theory Question Cards */}
          <div className="space-y-5">
            {session.questions.map((q, idx) => {
              const sub = session.submissions[q.id];
              const draft = sub?.draftAnswer ?? '';
              const evaluation = sub?.evaluation;
              const isEvaluating = Boolean(evaluatingIds[q.id]);
              const qError = questionErrors[q.id];
              const isLong = q.type === 'long-answer';

              return (
                <article
                  key={q.id}
                  className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-5 sm:p-6 space-y-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-mono font-semibold text-[#7667F8] dark:text-[#A99CFF] tabular-nums">
                        Q{String(idx + 1).padStart(2, '0')}
                      </span>
                      <span className="font-medium px-2 py-0.5 rounded bg-[#EFEFF6] dark:bg-[#232F46] text-[#374151] dark:text-[#E5E7EB]">
                        {isLong ? 'Long Answer' : 'Short Answer'}
                      </span>
                      <span className="text-[#5B6478] dark:text-[#9CA3B5] font-mono tabular-nums">
                        {q.maxMarks} marks
                      </span>
                    </div>
                    {evaluation && (
                      <span className="text-xs font-semibold text-[#5B4CE6] dark:text-[#C4BAFF] font-mono tabular-nums">
                        Indicative: {evaluation.score} / {evaluation.maxMarks} (
                        {evaluation.percentage}%)
                      </span>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    <h3 className="font-display text-base font-semibold text-[#111827] dark:text-white leading-snug">
                      {q.question}
                    </h3>
                    <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                      {q.expectedDepthHint}
                    </p>
                  </div>

                  {/* Answer Input */}
                  <div className="space-y-2">
                    <label
                      htmlFor={`theory-answer-${q.id}`}
                      className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5] block"
                    >
                      Your answer
                    </label>
                    <textarea
                      id={`theory-answer-${q.id}`}
                      value={draft}
                      onChange={(e) => handleDraftChange(q.id, e.target.value)}
                      disabled={isEvaluating}
                      rows={isLong ? 6 : 3}
                      maxLength={6000}
                      placeholder={
                        isLong
                          ? 'Structure your response with key definitions, explanations, and supporting examples from your documents…'
                          : 'Write a concise, clear explanation grounded in your documents…'
                      }
                      className="w-full rounded-lg border border-[#E5E7F0] dark:border-[#263248] bg-[#F7F7FB] dark:bg-[#111827] px-3.5 py-2.5 text-sm text-[#111827] dark:text-white placeholder:text-[#8A93A6] focus:outline-none focus:ring-2 focus:ring-[#7667F8]/40 focus:border-[#7667F8] disabled:opacity-60 leading-relaxed"
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] text-[#5B6478] dark:text-[#9CA3B5] font-mono tabular-nums">
                        {draft.trim().length} / 6000 chars
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleSubmitAnswer(q)}
                        disabled={isEvaluating || draft.trim().length === 0}
                        className="inline-flex items-center gap-2 px-4 py-2 text-xs sm:text-sm font-medium rounded-lg bg-[#7667F8] text-white hover:bg-[#6556EC] transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        {isEvaluating ? (
                          <>
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            Evaluating…
                          </>
                        ) : (
                          <>
                            <Send className="w-3.5 h-3.5" />
                            {evaluation ? 'Revise & re-evaluate' : 'Submit answer'}
                          </>
                        )}
                      </button>
                    </div>
                  </div>

                  {qError && (
                    <ErrorBanner
                      message={qError}
                      onRetry={() => void handleSubmitAnswer(q)}
                      onDismiss={() =>
                        setQuestionErrors((prev) => {
                          const next = { ...prev };
                          delete next[q.id];
                          return next;
                        })
                      }
                    />
                  )}

                  {/* Evaluation Feedback (ONLY revealed after student submits) */}
                  {evaluation && sub?.submittedAnswer && (
                    <div className="mt-2 pt-5 border-t border-[#EFEFF6] dark:border-[#243044] space-y-5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Sparkles className="w-4 h-4 text-[#7667F8] dark:text-[#A99CFF]" />
                          <p className="font-display text-sm font-bold text-[#111827] dark:text-white">
                            Indicative AI Assessment
                          </p>
                        </div>
                        <span className="text-[11px] text-[#5B6478] dark:text-[#9CA3B5]">
                          Study feedback only · Not an official grade
                        </span>
                      </div>

                      {/* Dimension Scores */}
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        {[
                          { label: 'Conceptual Accuracy', value: evaluation.conceptualAccuracy },
                          { label: 'Relevance', value: evaluation.relevance },
                          { label: 'Completeness', value: evaluation.completeness },
                        ].map((metric) => (
                          <div
                            key={metric.label}
                            className="rounded-lg bg-[#F7F7FB] dark:bg-[#111827] border border-[#E5E7F0] dark:border-[#263248] p-3 space-y-1.5"
                          >
                            <div className="flex items-center justify-between gap-2 text-xs">
                              <span className="text-[#5B6478] dark:text-[#9CA3B5]">
                                {metric.label}
                              </span>
                              <span className="font-mono font-semibold text-[#111827] dark:text-white tabular-nums">
                                {metric.value}%
                              </span>
                            </div>
                            <div className="h-1.5 rounded-full bg-[#E5E7F0] dark:bg-[#263248] overflow-hidden">
                              <div
                                className="h-full bg-[#7667F8] transition-all duration-300"
                                style={{ width: `${metric.value}%` }}
                              />
                            </div>
                          </div>
                        ))}
                      </div>

                      {/* Structured Feedback Grid */}
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div className="rounded-lg border border-emerald-200 dark:border-[#74DCC3]/30 bg-emerald-50/50 dark:bg-[#74DCC3]/8 p-4 space-y-2">
                          <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-800 dark:text-[#74DCC3]">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            What you got right
                          </div>
                          {evaluation.strengths.length > 0 ? (
                            <ul className="space-y-1.5 text-xs text-[#1F2937] dark:text-[#E5E7EB] leading-relaxed list-disc pl-4">
                              {evaluation.strengths.map((item, i) => (
                                <li key={i}>{item}</li>
                              ))}
                            </ul>
                          ) : (
                            <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                              No specific strengths noted for this attempt.
                            </p>
                          )}
                        </div>

                        <div className="rounded-lg border border-amber-200 dark:border-amber-500/30 bg-amber-50/50 dark:bg-amber-500/8 p-4 space-y-2">
                          <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-800 dark:text-amber-300">
                            <AlertCircle className="w-3.5 h-3.5" />
                            Missing or incorrect
                          </div>
                          {evaluation.gapsAndErrors.length > 0 ? (
                            <ul className="space-y-1.5 text-xs text-[#1F2937] dark:text-[#E5E7EB] leading-relaxed list-disc pl-4">
                              {evaluation.gapsAndErrors.map((item, i) => (
                                <li key={i}>{item}</li>
                              ))}
                            </ul>
                          ) : (
                            <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                              No major missing concepts or errors identified.
                            </p>
                          )}
                        </div>
                      </div>

                      {evaluation.improvements.length > 0 && (
                        <div className="rounded-lg border border-[#E5E7F0] dark:border-[#263248] bg-[#F7F7FB] dark:bg-[#111827] p-4 space-y-2">
                          <div className="flex items-center gap-1.5 text-xs font-semibold text-[#5B4CE6] dark:text-[#C4BAFF]">
                            <Lightbulb className="w-3.5 h-3.5" />
                            How to improve
                          </div>
                          <ul className="space-y-1.5 text-xs text-[#374151] dark:text-[#D1D5DB] leading-relaxed list-disc pl-4">
                            {evaluation.improvements.map((item, i) => (
                              <li key={i}>{item}</li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {/* Suggested Model Answer */}
                      <div className="rounded-lg border border-[#7667F8]/35 bg-[#F8F7FF] dark:bg-[#1E2440] p-4 space-y-2">
                        <p className="text-xs font-semibold text-[#5B4CE6] dark:text-[#C4BAFF]">
                          Suggested model answer
                        </p>
                        <p className="text-sm text-[#1F2937] dark:text-[#F3F4F6] leading-relaxed whitespace-pre-line">
                          {evaluation.modelAnswer}
                        </p>
                      </div>

                      {/* Source References */}
                      {evaluation.sourceReferences.length > 0 && (
                        <div className="space-y-1.5">
                          <p className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5]">
                            Source references
                          </p>
                          <div className="flex flex-wrap gap-2">
                            {evaluation.sourceReferences.map((ref, i) => (
                              <button
                                key={`${ref.documentId}-${ref.pageNumber}-${i}`}
                                type="button"
                                onClick={() =>
                                  onOpenDocumentAtPage(ref.documentId, ref.pageNumber)
                                }
                                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-[#E5E7F0] dark:border-[#263248] bg-white dark:bg-[#141C2B] text-xs font-medium text-[#5B4CE6] dark:text-[#C4BAFF] hover:border-[#7667F8] cursor-pointer max-w-full"
                              >
                                <FileText className="w-3 h-3 shrink-0" />
                                <span className="truncate">
                                  {ref.documentTitle} · p. {ref.pageNumber}
                                </span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      <p className="text-[11px] text-[#5B6478] dark:text-[#9CA3B5] italic">
                        {evaluation.disclaimer}
                      </p>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
