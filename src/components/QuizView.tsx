import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  GraduationCap,
  Lightbulb,
  Loader2,
  RotateCcw,
  Trash2,
  XCircle,
} from 'lucide-react';
import type {
  KnowledgeDocument,
  QuizDifficulty,
  QuizRecord,
  TheorySession,
} from '../types';
import {
  ApiError,
  generateQuizBatchedApi,
  type QuizBatchProgress,
} from '../lib/api';
import {
  formatQuizDifficulty,
  UI_QUIZ_DIFFICULTIES,
  UI_QUIZ_QUESTION_COUNTS,
} from '../lib/quizBatch';
import { createId, formatRelativeDate } from '../lib/storage';
import { ErrorBanner } from './ErrorBanner';
import { TheoryPracticePanel } from './TheoryPracticePanel';

interface QuizViewProps {
  documents: KnowledgeDocument[];
  quizzes: QuizRecord[];
  theorySession: TheorySession | null;
  onTheorySessionChange: (session: TheorySession | null) => void;
  onUpsertQuiz: (quiz: QuizRecord) => void;
  onDeleteQuiz: (quizId: string) => void;
  onOpenDocumentAtPage: (docId: string, pageNumber: number) => void;
  onOpenUpload: () => void;
}

export const QuizView: React.FC<QuizViewProps> = ({
  documents,
  quizzes,
  theorySession,
  onTheorySessionChange,
  onUpsertQuiz,
  onDeleteQuiz,
  onOpenDocumentAtPage,
  onOpenUpload,
}) => {
  const [practiceMode, setPracticeMode] = useState<'mcq' | 'theory'>('mcq');
  const [selectedDocIds, setSelectedDocIds] = useState<string[]>(() => documents.map((d) => d.id));
  const [questionCount, setQuestionCount] = useState<number>(5);
  const [difficulty, setDifficulty] = useState<QuizDifficulty>('medium');
  const [activeQuizId, setActiveQuizId] = useState<string | null>(quizzes[0]?.id ?? null);
  const [loading, setLoading] = useState(false);
  const [batchProgress, setBatchProgress] = useState<QuizBatchProgress | null>(null);
  const [revealedHints, setRevealedHints] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setSelectedDocIds((prev) => {
      const valid = prev.filter((id) => documents.some((d) => d.id === id));
      return valid.length > 0 ? valid : documents.map((d) => d.id);
    });
  }, [documents]);

  useEffect(() => {
    if (activeQuizId && !quizzes.some((q) => q.id === activeQuizId)) {
      setActiveQuizId(quizzes[0]?.id ?? null);
    }
  }, [quizzes, activeQuizId]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const activeQuiz = useMemo(
    () => quizzes.find((q) => q.id === activeQuizId) ?? null,
    [quizzes, activeQuizId]
  );

  const selectedDocs = useMemo(
    () => documents.filter((d) => selectedDocIds.includes(d.id)),
    [documents, selectedDocIds]
  );

  const toggleDoc = (id: string) => {
    setSelectedDocIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const handleGenerate = async () => {
    if (loading || selectedDocs.length === 0) return;
    setError(null);
    setLoading(true);
    setBatchProgress({
      completedBatches: 0,
      totalBatches: Math.ceil(questionCount / 10),
      generatedCount: 0,
      requestedCount: questionCount,
    });
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const response = await generateQuizBatchedApi({
        documents: selectedDocs,
        questionCount,
        difficulty,
        signal: controller.signal,
        onProgress: (progress) => setBatchProgress(progress),
      });

      const isPartial =
        Boolean(response.partial) || response.questions.length < questionCount;
      const warningText =
        isPartial
          ? response.warnings?.join(' ') ||
            `Generated ${response.questions.length} of ${questionCount} requested questions.`
          : undefined;

      const created: QuizRecord = {
        id: createId('quiz'),
        title: response.title,
        docIds: selectedDocs.map((d) => d.id),
        docTitles: selectedDocs.map((d) => d.title),
        difficulty: response.difficulty,
        questions: response.questions,
        answers: {},
        completed: false,
        score: 0,
        model: response.model,
        generatedAt: response.generatedAt,
        requestedCount: questionCount,
        partial: isPartial,
        generationWarning: warningText,
      };
      onUpsertQuiz(created);
      setActiveQuizId(created.id);
      setRevealedHints({});
    } catch (err) {
      if (!(err instanceof ApiError && err.code === 'ABORTED')) {
        setError(
          err instanceof Error
            ? err.message
            : 'Unable to generate a quiz right now. Please try again.'
        );
      }
    } finally {
      abortRef.current = null;
      setLoading(false);
      setBatchProgress(null);
    }
  };

  const handleSelectOption = (questionId: string, optionIndex: number) => {
    if (!activeQuiz) return;
    if (activeQuiz.answers[questionId] !== undefined) return; // Lock after answering

    const nextAnswers = { ...activeQuiz.answers, [questionId]: optionIndex };
    const score = activeQuiz.questions.reduce(
      (sum, q) => sum + (nextAnswers[q.id] === q.correctIndex ? 1 : 0),
      0
    );
    const completed = Object.keys(nextAnswers).length === activeQuiz.questions.length;

    onUpsertQuiz({
      ...activeQuiz,
      answers: nextAnswers,
      score,
      completed,
      completedAt: completed ? new Date().toISOString() : activeQuiz.completedAt,
    });
  };

  const handleRetake = () => {
    if (!activeQuiz) return;
    onUpsertQuiz({
      ...activeQuiz,
      answers: {},
      score: 0,
      completed: false,
      completedAt: undefined,
    });
  };

  if (documents.length === 0) {
    return (
      <div className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] py-16 px-6 text-center space-y-3 animate-enter">
        <GraduationCap className="w-9 h-9 mx-auto text-[#A99CFF]" />
        <h2 className="font-display text-lg font-bold text-[#111827] dark:text-white">
          Upload documents to create quizzes
        </h2>
        <p className="text-sm text-[#5B6478] dark:text-[#9CA3B5] max-w-md mx-auto">
          Test your retention with grounded multiple-choice questions, explanations, and score
          tracking drawn directly from your sources.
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

  const answeredCount = activeQuiz ? Object.keys(activeQuiz.answers).length : 0;

  return (
    <div className="space-y-6 animate-enter">
      {/* Assessment Mode Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          className="inline-flex items-center gap-1 p-1 rounded-xl bg-[#ECECF4] dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248]"
          role="tablist"
          aria-label="Assessment mode"
        >
          <button
            type="button"
            role="tab"
            aria-selected={practiceMode === 'mcq'}
            onClick={() => setPracticeMode('mcq')}
            className={`inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              practiceMode === 'mcq'
                ? 'bg-white dark:bg-[#111827] text-[#111827] dark:text-white shadow-xs'
                : 'text-[#5B6478] dark:text-[#9CA3B5] hover:text-[#111827] dark:hover:text-white'
            }`}
          >
            <GraduationCap className="w-4 h-4" />
            MCQ Quiz
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={practiceMode === 'theory'}
            onClick={() => setPracticeMode('theory')}
            className={`inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              practiceMode === 'theory'
                ? 'bg-white dark:bg-[#111827] text-[#111827] dark:text-white shadow-xs'
                : 'text-[#5B6478] dark:text-[#9CA3B5] hover:text-[#111827] dark:hover:text-white'
            }`}
          >
            <BookOpen className="w-4 h-4" />
            Theory Practice
          </button>
        </div>

        {/* Shared Difficulty Selector */}
        <div className="flex items-center gap-2.5">
          <span className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5]">Difficulty</span>
          <div
            className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#ECECF4] dark:bg-[#111827]"
            role="group"
            aria-label="Difficulty level"
          >
            {UI_QUIZ_DIFFICULTIES.map((level) => (
              <button
                key={level}
                type="button"
                aria-pressed={difficulty === level}
                disabled={loading}
                onClick={() => setDifficulty(level)}
                className={`px-3 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50 ${
                  difficulty === level
                    ? 'bg-white dark:bg-[#182132] text-[#111827] dark:text-white shadow-xs'
                    : 'text-[#5B6478] dark:text-[#9CA3B5] hover:text-[#111827] dark:hover:text-white'
                }`}
              >
                {formatQuizDifficulty(level)}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Shared Document Scope Selector */}
      <section className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-5 space-y-2.5">
        <p className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5] tabular-nums">
          Source documents ({selectedDocIds.length} selected)
        </p>
        <div className="flex flex-wrap gap-2">
          {documents.map((doc) => {
            const active = selectedDocIds.includes(doc.id);
            return (
              <button
                key={doc.id}
                type="button"
                aria-pressed={active}
                disabled={loading}
                onClick={() => toggleDoc(doc.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg transition-colors cursor-pointer max-w-xs disabled:opacity-50 ${
                  active
                    ? 'bg-[#7667F8]/14 text-[#4C3FD9] dark:text-[#C4BAFF] border border-[#7667F8]/40'
                    : 'bg-[#F3F3FA] dark:bg-[#232F46] text-[#5B6478] dark:text-[#9CA3B5] border border-transparent hover:text-[#111827] dark:hover:text-white'
                }`}
              >
                {active && <Check className="w-3.5 h-3.5 shrink-0" />}
                <span className="truncate">{doc.title}</span>
              </button>
            );
          })}
        </div>
      </section>

      {practiceMode === 'theory' ? (
        <TheoryPracticePanel
          documents={documents}
          selectedDocs={selectedDocs}
          difficulty={difficulty}
          session={theorySession}
          onSessionChange={onTheorySessionChange}
          onOpenDocumentAtPage={onOpenDocumentAtPage}
        />
      ) : (
        <>
          {/* MCQ Generator Configuration */}
          <section className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-5 sm:p-6 space-y-4">
            <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
              <div className="flex flex-wrap items-end gap-4">
                <div className="space-y-1.5">
                  <label
                    htmlFor="quiz-count"
                    className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5] block"
                  >
                    Questions
                  </label>
                  <select
                    id="quiz-count"
                    value={questionCount}
                    onChange={(e) => setQuestionCount(Number(e.target.value))}
                    disabled={loading}
                    className="rounded-lg border border-[#E5E7F0] dark:border-[#263248] bg-[#F7F7FB] dark:bg-[#111827] px-3 py-2 text-sm text-[#111827] dark:text-white tabular-nums disabled:opacity-50"
                  >
                    {UI_QUIZ_QUESTION_COUNTS.map((count) => (
                      <option key={count} value={count}>
                        {count} questions
                      </option>
                    ))}
                  </select>
                </div>
                {questionCount > 10 && (
                  <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] pb-2">
                    Generated in {Math.ceil(questionCount / 10)} batches of up to 10 to prevent
                    truncation and duplicates.
                  </p>
                )}
              </div>

              <div className="flex items-center gap-2 shrink-0 self-start md:self-auto">
                {loading && (
                  <button
                    type="button"
                    onClick={() => abortRef.current?.abort()}
                    className="px-3.5 py-2 text-sm font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] text-[#4B5563] dark:text-[#CBD5E1] hover:bg-[#F7F7FB] dark:hover:bg-[#1E293B] cursor-pointer"
                  >
                    Cancel
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleGenerate()}
                  disabled={loading || selectedDocIds.length === 0}
                  className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg bg-[#7667F8] text-white hover:bg-[#6556EC] transition-colors cursor-pointer disabled:opacity-40 whitespace-nowrap"
                >
                  {loading ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Generating quiz…
                    </>
                  ) : (
                    <>
                      <GraduationCap className="w-4 h-4" />
                      Generate new quiz
                    </>
                  )}
                </button>
              </div>
            </div>

            {loading && batchProgress && batchProgress.totalBatches > 1 && (
              <div className="space-y-2 pt-2 border-t border-[#EFEFF6] dark:border-[#243044]">
                <div className="flex items-center justify-between gap-2 text-xs text-[#5B6478] dark:text-[#9CA3B5] font-mono tabular-nums">
                  <span>
                    Batch {Math.min(batchProgress.completedBatches + 1, batchProgress.totalBatches)}{' '}
                    of {batchProgress.totalBatches}
                  </span>
                  <span>
                    {batchProgress.generatedCount} / {batchProgress.requestedCount} questions ready
                  </span>
                </div>
                <div
                  className="h-2 rounded-full bg-[#ECECF4] dark:bg-[#263248] overflow-hidden"
                  role="progressbar"
                  aria-valuenow={batchProgress.generatedCount}
                  aria-valuemin={0}
                  aria-valuemax={batchProgress.requestedCount}
                  aria-label="Quiz batch generation progress"
                >
                  <div
                    className="h-full bg-[#7667F8] transition-all duration-300"
                    style={{
                      width: `${Math.round(
                        (batchProgress.completedBatches / batchProgress.totalBatches) * 100
                      )}%`,
                    }}
                  />
                </div>
              </div>
            )}
          </section>

          {error && (
            <ErrorBanner
              title="Could not generate quiz"
              message={error}
              onRetry={() => void handleGenerate()}
              onDismiss={() => setError(null)}
            />
          )}

          {/* Main Quiz area + history */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <div className="lg:col-span-8 space-y-5">
          {!activeQuiz && !loading && (
            <div className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] py-14 px-6 text-center space-y-2">
              <GraduationCap className="w-8 h-8 mx-auto text-[#A99CFF]" />
              <h3 className="font-display text-base font-semibold text-[#111827] dark:text-white">
                No quiz created yet
              </h3>
              <p className="text-sm text-[#5B6478] dark:text-[#9CA3B5] max-w-md mx-auto">
                Pick your source documents, question count, and difficulty, then generate a grounded
                multiple-choice quiz.
              </p>
            </div>
          )}

          {loading && !activeQuiz && (
            <div className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] py-14 px-6 flex items-center justify-center gap-2.5 text-sm text-[#5B6478] dark:text-[#9CA3B5]">
              <Loader2 className="w-4 h-4 animate-spin text-[#7667F8]" />
              <span>Writing grounded questions and explanations…</span>
            </div>
          )}

          {activeQuiz && (
            <div className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-6 space-y-6">
              <div className="flex flex-wrap items-start justify-between gap-4 pb-4 border-b border-[#EFEFF6] dark:border-[#243044]">
                <div className="space-y-1">
                  <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                    {formatQuizDifficulty(activeQuiz.difficulty)} · Generated with Gemini ·{' '}
                    {formatRelativeDate(activeQuiz.generatedAt)}
                  </p>
                  <h2 className="font-display text-xl font-bold text-[#111827] dark:text-white">
                    {activeQuiz.title}
                  </h2>
                </div>
                <div className="flex items-center gap-4 shrink-0">
                  <div className="text-right">
                    <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">Score</p>
                    <p className="font-display text-xl font-bold text-[#111827] dark:text-white tabular-nums">
                      {activeQuiz.score} / {activeQuiz.questions.length}
                    </p>
                  </div>
                  {answeredCount > 0 && (
                    <button
                      type="button"
                      onClick={handleRetake}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] hover:border-[#7667F8] cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      Retake
                    </button>
                  )}
                </div>
              </div>

              {/* Partial quiz warning (honest count reporting) */}
              {(activeQuiz.partial ||
                (activeQuiz.requestedCount !== undefined &&
                  activeQuiz.questions.length < activeQuiz.requestedCount)) && (
                <div
                  role="alert"
                  className="rounded-xl border border-amber-300 bg-amber-50 dark:border-amber-500/35 dark:bg-amber-500/10 p-4 flex items-start gap-2.5 text-xs text-amber-950 dark:text-amber-100"
                >
                  <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                  <div className="space-y-0.5">
                    <p className="font-semibold">
                      Partial quiz: {activeQuiz.questions.length} of{' '}
                      {activeQuiz.requestedCount ?? activeQuiz.questions.length} requested questions
                      generated
                    </p>
                    <p className="opacity-90">
                      {activeQuiz.generationWarning ||
                        'One or more batches did not return enough unique questions. All generated questions below are ready to practice.'}
                    </p>
                  </div>
                </div>
              )}

              {/* Completion Summary */}
              {activeQuiz.completed && (
                <div className="rounded-xl bg-[#F7F7FB] dark:bg-[#111827] border border-[#E5E7F0] dark:border-[#263248] p-4 flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <p className="font-display text-sm font-bold text-[#111827] dark:text-white tabular-nums">
                      Completed — {Math.round((activeQuiz.score / activeQuiz.questions.length) * 100)}%
                      accuracy
                    </p>
                    <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                      Review each explanation and source citation below to reinforce weak areas.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleRetake}
                    className="px-3.5 py-2 text-xs font-semibold rounded-lg bg-[#7667F8] text-white hover:bg-[#6556EC] cursor-pointer"
                  >
                    Try again
                  </button>
                </div>
              )}

              {/* Questions list */}
              <div className="space-y-7">
                {activeQuiz.questions.map((q, qIdx) => {
                  const chosen = activeQuiz.answers[q.id];
                  const isAnswered = chosen !== undefined;
                  const isCorrect = chosen === q.correctIndex;

                  return (
                    <div
                      key={q.id}
                      className="space-y-3 pb-7 border-b border-[#EFEFF6] dark:border-[#243044] last:border-b-0 last:pb-0"
                    >
                      <div className="flex items-start gap-2.5">
                        <span className="font-mono text-xs font-semibold text-[#7667F8] dark:text-[#A99CFF] tabular-nums mt-1 shrink-0">
                          {String(qIdx + 1).padStart(2, '0')}.
                        </span>
                        <p className="font-display text-[15px] font-semibold text-[#111827] dark:text-white leading-snug">
                          {q.question}
                        </p>
                      </div>

                      <div className="space-y-2 pl-7">
                        {q.options.map((opt, optIdx) => {
                          const selectedThis = chosen === optIdx;
                          const correctThis = optIdx === q.correctIndex;

                          let styleClass =
                            'border-[#E5E7F0] dark:border-[#263248] bg-white dark:bg-[#141C2B] hover:border-[#7667F8] text-[#1F2937] dark:text-[#E5E7EB]';
                          if (isAnswered) {
                            if (correctThis) {
                              styleClass =
                                'border-emerald-500 bg-emerald-50/70 dark:bg-[#74DCC3]/12 text-emerald-950 dark:text-[#C8F5EA]';
                            } else if (selectedThis && !correctThis) {
                              styleClass =
                                'border-rose-400 bg-rose-50/70 dark:bg-rose-500/12 text-rose-950 dark:text-rose-200';
                            } else {
                              styleClass =
                                'border-[#EFEFF6] dark:border-[#243044] opacity-60 text-[#5B6478] dark:text-[#9CA3B5]';
                            }
                          }

                          return (
                            <button
                              key={optIdx}
                              type="button"
                              disabled={isAnswered}
                              onClick={() => handleSelectOption(q.id, optIdx)}
                              className={`w-full text-left rounded-lg border px-3.5 py-2.5 text-sm flex items-center justify-between gap-3 transition-colors ${
                                isAnswered ? 'cursor-default' : 'cursor-pointer'
                              } ${styleClass}`}
                            >
                              <span className="leading-snug">{opt}</span>
                              {isAnswered && correctThis && (
                                <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-[#74DCC3] shrink-0" />
                              )}
                              {isAnswered && selectedThis && !correctThis && (
                                <XCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
                              )}
                            </button>
                          );
                        })}

                        {!isAnswered && q.hint && (
                          <div className="pt-1">
                            {revealedHints[q.id] ? (
                              <p className="rounded-lg bg-[#F8F7FF] dark:bg-[#1E2440] border border-[#7667F8]/25 px-3 py-2 text-xs text-[#4B5563] dark:text-[#CBD5E1] flex items-start gap-2">
                                <Lightbulb className="w-3.5 h-3.5 text-[#7667F8] dark:text-[#A99CFF] shrink-0 mt-0.5" />
                                <span>{q.hint}</span>
                              </p>
                            ) : (
                              <button
                                type="button"
                                onClick={() =>
                                  setRevealedHints((prev) => ({ ...prev, [q.id]: true }))
                                }
                                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#5B4CE6] dark:text-[#A99CFF] hover:underline cursor-pointer"
                              >
                                <Lightbulb className="w-3.5 h-3.5" />
                                Show hint
                              </button>
                            )}
                          </div>
                        )}

                        {isAnswered && (
                          <div className="pt-2 space-y-1 text-xs leading-relaxed">
                            <p
                              className={`font-semibold ${
                                isCorrect
                                  ? 'text-emerald-700 dark:text-[#74DCC3]'
                                  : 'text-rose-700 dark:text-rose-300'
                              }`}
                            >
                              {isCorrect ? 'Correct answer' : 'Incorrect'}
                            </p>
                            <p className="text-[#4B5563] dark:text-[#CBD5E1]">{q.explanation}</p>
                            <p className="text-[#5B6478] dark:text-[#9CA3B5] font-mono">
                              Source: {q.sourceDocTitle} · p. {q.sourcePage}
                            </p>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Saved Quiz History */}
        <aside className="lg:col-span-4 rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-5 space-y-3">
          <h3 className="font-display text-sm font-semibold text-[#111827] dark:text-white">
            Quiz history
          </h3>
          {quizzes.length === 0 ? (
            <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] leading-relaxed">
              Generated quizzes and scores are stored locally so you can review or retake them
              anytime.
            </p>
          ) : (
            <div className="divide-y divide-[#EFEFF6] dark:divide-[#243044]">
              {quizzes.map((q) => (
                <div key={q.id} className="py-3 first:pt-1 last:pb-0 flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setActiveQuizId(q.id)}
                    className="text-left min-w-0 flex-1 space-y-0.5 cursor-pointer"
                  >
                    <p
                      className={`text-sm font-medium truncate ${
                        q.id === activeQuizId
                          ? 'text-[#7667F8] dark:text-[#A99CFF]'
                          : 'text-[#111827] dark:text-white'
                      }`}
                    >
                      {q.title}
                    </p>
                    <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] tabular-nums">
                      {q.completed
                        ? `${Math.round((q.score / q.questions.length) * 100)}% (${q.score}/${q.questions.length})`
                        : `${Object.keys(q.answers).length}/${q.questions.length} answered`}{' '}
                      · <span>{formatQuizDifficulty(q.difficulty)}</span>
                      {q.partial ? ' · Partial' : ''}
                    </p>
                  </button>
                  <button
                    type="button"
                    onClick={() => onDeleteQuiz(q.id)}
                    aria-label={`Delete quiz ${q.title}`}
                    className="p-1 text-[#5B6478] hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer shrink-0"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </aside>
          </div>
        </>
      )}
    </div>
  );
};
