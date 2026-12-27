import type {
  Citation,
  ConnectionsAnalysis,
  DocumentInsights,
  FlashcardItem,
  HealthStatus,
  KnowledgeDocument,
  LearningMode,
  QuizDifficulty,
  QuizQuestion,
  ResponseStyle,
  TheoryEvaluation,
  TheoryQuestion,
  TheoryQuestionTypeOption,
} from '../types';
import { dedupeQuizQuestions, planQuizBatches } from './quizBatch';

export class ApiError extends Error {
  status: number;
  code: string;
  retryable: boolean;

  constructor(status: number, code: string, message: string, retryable = false) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

const CLIENT_TIMEOUT_MS = 45_000;

function serializeDocuments(docs: KnowledgeDocument[]) {
  return docs.map((d) => ({
    id: d.id,
    title: d.title,
    fileType: d.fileType,
    isSample: d.isSample,
    pages: d.pages,
  }));
}

async function requestJson<T>(
  url: string,
  options: RequestInit & { timeoutMs?: number } = {}
): Promise<T> {
  const { timeoutMs = CLIENT_TIMEOUT_MS, signal: externalSignal, ...fetchOptions } = options;
  const controller = new AbortController();
  let timedOut = false;

  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      window.clearTimeout(timer);
      throw new ApiError(499, 'ABORTED', 'Request was cancelled.', false);
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    const response = await fetch(url, {
      ...fetchOptions,
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        ...(fetchOptions.headers || {}),
      },
    });

    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }

    if (!response.ok) {
      const errPayload = (body as { error?: { code?: string; message?: string; retryable?: boolean } })
        ?.error;
      const fallbackMessage =
        response.status === 429
          ? 'Too many requests right now. Please wait a moment and try again.'
          : response.status >= 500
            ? 'The server encountered an error. Document previews and local search remain available.'
            : 'The request could not be completed.';
      throw new ApiError(
        response.status,
        errPayload?.code || `HTTP_${response.status}`,
        errPayload?.message || fallbackMessage,
        Boolean(errPayload?.retryable)
      );
    }

    return body as T;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (err instanceof DOMException && err.name === 'AbortError') {
      if (timedOut) {
        throw new ApiError(
          504,
          'CLIENT_TIMEOUT',
          'The request took too long to finish. Try selecting fewer documents and retrying.',
          true
        );
      }
      throw new ApiError(499, 'ABORTED', 'Request cancelled.', false);
    }
    throw new ApiError(
      0,
      'NETWORK_ERROR',
      'Could not reach the Memora server. Please check that the server is running and try again.',
      true
    );
  } finally {
    window.clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

export async function checkBackendHealth(): Promise<HealthStatus> {
  try {
    return await requestJson<HealthStatus>('/api/health', { method: 'GET', timeoutMs: 8_000 });
  } catch {
    return {
      status: 'unreachable',
      aiConfigured: false,
      model: 'unavailable',
      timestamp: new Date().toISOString(),
    };
  }
}

export interface ChatApiResponse {
  answer: string;
  grounded: boolean;
  citations: Citation[];
  followUpSuggestions: string[];
  contextTruncated?: boolean;
  model: string;
}

export function askKnowledgeChat(params: {
  question: string;
  documents: KnowledgeDocument[];
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  responseStyle: ResponseStyle;
  learningMode?: LearningMode;
  signal?: AbortSignal;
}): Promise<ChatApiResponse> {
  return requestJson<ChatApiResponse>('/api/chat', {
    method: 'POST',
    signal: params.signal,
    body: JSON.stringify({
      question: params.question,
      responseStyle: params.responseStyle,
      learningMode: params.learningMode ?? 'standard',
      documents: serializeDocuments(params.documents),
      history: params.history.slice(-8),
    }),
  });
}

export type InsightsApiResponse = Omit<
  DocumentInsights,
  'id' | 'scope' | 'targetKey' | 'targetTitle' | 'docIds'
>;

export function generateInsightsApi(params: {
  scope: 'document' | 'workspace';
  documents: KnowledgeDocument[];
  signal?: AbortSignal;
}): Promise<InsightsApiResponse> {
  return requestJson<InsightsApiResponse>('/api/insights', {
    method: 'POST',
    signal: params.signal,
    body: JSON.stringify({
      scope: params.scope,
      documents: serializeDocuments(params.documents),
    }),
  });
}

export type ConnectionsApiResponse = Omit<ConnectionsAnalysis, 'id' | 'docIds' | 'docTitles'>;

export function analyzeConnectionsApi(params: {
  documents: KnowledgeDocument[];
  signal?: AbortSignal;
}): Promise<ConnectionsApiResponse> {
  return requestJson<ConnectionsApiResponse>('/api/connections', {
    method: 'POST',
    signal: params.signal,
    body: JSON.stringify({
      documents: serializeDocuments(params.documents),
    }),
  });
}

export interface QuizApiResponse {
  title: string;
  difficulty: QuizDifficulty;
  questions: QuizQuestion[];
  requestedCount?: number;
  generatedCount?: number;
  complete?: boolean;
  partial?: boolean;
  failedBatches?: number;
  warnings?: string[];
  contextTruncated?: boolean;
  model: string;
  generatedAt: string;
}

export function generateQuizApi(params: {
  documents: KnowledgeDocument[];
  questionCount: number;
  difficulty: QuizDifficulty;
  excludeQuestions?: string[];
  batchIndex?: number;
  totalBatches?: number;
  signal?: AbortSignal;
}): Promise<QuizApiResponse> {
  return requestJson<QuizApiResponse>('/api/quiz', {
    method: 'POST',
    signal: params.signal,
    body: JSON.stringify({
      documents: serializeDocuments(params.documents),
      questionCount: params.questionCount,
      difficulty: params.difficulty,
      excludeQuestions: params.excludeQuestions,
      batchIndex: params.batchIndex,
      totalBatches: params.totalBatches,
    }),
  });
}

export interface QuizBatchProgress {
  completedBatches: number;
  totalBatches: number;
  generatedCount: number;
  requestedCount: number;
}

/**
 * Generates quizzes of any supported size in batches of up to 10 questions per request,
 * reporting live progress, preventing duplicates across batches, retrying a failed batch once,
 * and surfacing honest partial-completion status without silently claiming completeness.
 */
export async function generateQuizBatchedApi(params: {
  documents: KnowledgeDocument[];
  questionCount: number;
  difficulty: QuizDifficulty;
  signal?: AbortSignal;
  onProgress?: (progress: QuizBatchProgress) => void;
}): Promise<QuizApiResponse> {
  const batches = planQuizBatches(params.questionCount, 10);
  const totalBatches = batches.length;

  if (totalBatches <= 1) {
    params.onProgress?.({
      completedBatches: 0,
      totalBatches: 1,
      generatedCount: 0,
      requestedCount: params.questionCount,
    });
    const res = await generateQuizApi({
      documents: params.documents,
      questionCount: params.questionCount,
      difficulty: params.difficulty,
      signal: params.signal,
    });
    params.onProgress?.({
      completedBatches: 1,
      totalBatches: 1,
      generatedCount: res.questions.length,
      requestedCount: params.questionCount,
    });
    return {
      ...res,
      requestedCount: params.questionCount,
      generatedCount: res.questions.length,
      complete: res.questions.length === params.questionCount,
      partial: res.questions.length < params.questionCount,
    };
  }

  const collected: QuizQuestion[] = [];
  const seenPrompts: string[] = [];
  const warnings: string[] = [];
  let title = '';
  let model = '';
  let contextTruncated = false;
  let failedBatches = 0;
  let lastError: unknown = null;

  for (let i = 0; i < totalBatches; i += 1) {
    if (params.signal?.aborted) {
      throw new ApiError(499, 'ABORTED', 'Request cancelled.', false);
    }

    const batchSize = batches[i];
    params.onProgress?.({
      completedBatches: i,
      totalBatches,
      generatedCount: collected.length,
      requestedCount: params.questionCount,
    });

    let batchSucceeded = false;
    let attemptError: unknown = null;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await generateQuizApi({
          documents: params.documents,
          questionCount: batchSize,
          difficulty: params.difficulty,
          excludeQuestions: seenPrompts.slice(-50),
          batchIndex: i + 1,
          totalBatches,
          signal: params.signal,
        });

        if (!title && res.title) title = res.title;
        if (res.model) model = res.model;
        if (res.contextTruncated) contextTruncated = true;

        const { unique } = dedupeQuizQuestions(
          res.questions,
          seenPrompts,
          batchSize,
          collected.length + 1
        );
        for (const q of unique) {
          collected.push(q);
          seenPrompts.push(q.question);
        }
        if (res.warnings?.length) {
          warnings.push(...res.warnings);
        }
        batchSucceeded = true;
        break;
      } catch (err) {
        if (err instanceof ApiError && err.code === 'ABORTED') {
          throw err;
        }
        attemptError = err;
      }
    }

    if (!batchSucceeded) {
      failedBatches += 1;
      lastError = attemptError;
      warnings.push(`Batch ${i + 1} of ${totalBatches} failed and could not be added.`);
    }

    params.onProgress?.({
      completedBatches: i + 1,
      totalBatches,
      generatedCount: collected.length,
      requestedCount: params.questionCount,
    });
  }

  if (collected.length === 0) {
    if (lastError) throw lastError;
    throw new ApiError(
      502,
      'AI_EMPTY_RESPONSE',
      'Could not generate quiz questions from the selected documents. Please try again.',
      true
    );
  }

  const generatedCount = collected.length;
  const complete = generatedCount === params.questionCount;
  const partial = generatedCount < params.questionCount;

  if (partial && warnings.length === 0) {
    warnings.push(
      `Only ${generatedCount} of ${params.questionCount} unique questions could be generated.`
    );
  }

  return {
    title: title || 'Knowledge Check',
    difficulty: params.difficulty,
    questions: collected,
    requestedCount: params.questionCount,
    generatedCount,
    complete,
    partial,
    failedBatches,
    warnings,
    contextTruncated,
    model: model || 'gemini',
    generatedAt: new Date().toISOString(),
  };
}

export interface TheoryQuestionsApiResponse {
  title: string;
  difficulty: QuizDifficulty;
  questionType: TheoryQuestionTypeOption;
  questions: TheoryQuestion[];
  contextTruncated?: boolean;
  model: string;
  generatedAt: string;
}

export function generateTheoryQuestionsApi(params: {
  documents: KnowledgeDocument[];
  questionCount: number;
  questionType: TheoryQuestionTypeOption;
  difficulty: QuizDifficulty;
  signal?: AbortSignal;
}): Promise<TheoryQuestionsApiResponse> {
  return requestJson<TheoryQuestionsApiResponse>('/api/theory/questions', {
    method: 'POST',
    signal: params.signal,
    body: JSON.stringify({
      documents: serializeDocuments(params.documents),
      questionCount: params.questionCount,
      questionType: params.questionType,
      difficulty: params.difficulty,
    }),
  });
}

export function evaluateTheoryAnswerApi(params: {
  documents: KnowledgeDocument[];
  question: TheoryQuestion;
  studentAnswer: string;
  difficulty: QuizDifficulty;
  signal?: AbortSignal;
}): Promise<TheoryEvaluation> {
  return requestJson<TheoryEvaluation>('/api/theory/evaluate', {
    method: 'POST',
    signal: params.signal,
    body: JSON.stringify({
      documents: serializeDocuments(params.documents),
      question: {
        id: params.question.id,
        type: params.question.type,
        question: params.question.question,
        maxMarks: params.question.maxMarks,
        sourceDocTitle: params.question.sourceDocTitle,
        sourcePage: params.question.sourcePage,
      },
      studentAnswer: params.studentAnswer,
      difficulty: params.difficulty,
    }),
  });
}

export interface FlashcardsApiResponse {
  title: string;
  cards: FlashcardItem[];
  contextTruncated?: boolean;
  model: string;
  generatedAt: string;
}

export function generateFlashcardsApi(params: {
  documents: KnowledgeDocument[];
  cardCount: number;
  signal?: AbortSignal;
}): Promise<FlashcardsApiResponse> {
  return requestJson<FlashcardsApiResponse>('/api/flashcards', {
    method: 'POST',
    signal: params.signal,
    body: JSON.stringify({
      documents: serializeDocuments(params.documents),
      cardCount: params.cardCount,
    }),
  });
}
