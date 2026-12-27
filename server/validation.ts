import { z } from 'zod';
import {
  ALL_QUIZ_DIFFICULTIES,
  ALLOWED_QUIZ_QUESTION_COUNTS,
} from '../src/lib/quizBatch';

export const CONTEXT_LIMITS = {
  maxDocumentsPerRequest: 12,
  maxPagesPerDocument: 40,
  maxCharsPerPage: 6_000,
  maxTotalContextChars: 48_000,
  maxQuestionChars: 2_000,
  maxHistoryMessages: 8,
  maxDocumentSizeBytes: 15 * 1024 * 1024,
} as const;

export const pageSchema = z.object({
  pageNumber: z.number().int().min(1).max(1000),
  text: z.string().max(12_000),
});

export const documentPayloadSchema = z.object({
  id: z.string().min(1).max(120),
  title: z.string().min(1).max(240),
  fileType: z.enum(['pdf', 'txt']),
  isSample: z.boolean().optional(),
  pages: z.array(pageSchema).min(1).max(120),
});

export const LEARNING_MODES = ['standard', 'explain-simply', 'socratic', 'exam-prep'] as const;
export type LearningModeParam = (typeof LEARNING_MODES)[number];

export const chatRequestSchema = z.object({
  question: z
    .string()
    .trim()
    .min(1, 'Please enter a question.')
    .max(CONTEXT_LIMITS.maxQuestionChars, 'Question is too long (maximum 2,000 characters).'),
  responseStyle: z.enum(['concise', 'balanced', 'detailed']).optional().default('balanced'),
  learningMode: z.enum(LEARNING_MODES).optional().default('standard'),
  documents: z
    .array(documentPayloadSchema)
    .min(1, 'Please select or upload at least one document.')
    .max(CONTEXT_LIMITS.maxDocumentsPerRequest, 'Too many documents selected (maximum 12).'),
  history: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string().max(4_000),
      })
    )
    .max(CONTEXT_LIMITS.maxHistoryMessages)
    .optional()
    .default([]),
});

export const insightsRequestSchema = z.object({
  scope: z.enum(['document', 'workspace']).default('document'),
  documents: z
    .array(documentPayloadSchema)
    .min(1, 'At least one document is required to generate insights.')
    .max(CONTEXT_LIMITS.maxDocumentsPerRequest),
});

export const connectionsRequestSchema = z.object({
  documents: z
    .array(documentPayloadSchema)
    .min(2, 'Select at least two documents to discover connections.')
    .max(CONTEXT_LIMITS.maxDocumentsPerRequest),
});

export const THEORY_QUESTION_TYPES = ['short-answer', 'long-answer', 'mixed'] as const;
export const THEORY_EVAL_DISCLAIMER =
  'AI-generated indicative assessment for study practice only — not official academic grading.';

export const quizRequestSchema = z.object({
  documents: z
    .array(documentPayloadSchema)
    .min(1, 'Select at least one document to generate a quiz.')
    .max(CONTEXT_LIMITS.maxDocumentsPerRequest),
  questionCount: z
    .number()
    .int()
    .refine(
      (n) => (ALLOWED_QUIZ_QUESTION_COUNTS as readonly number[]).includes(n),
      'Supported question counts are 3, 5, 7, 10, 20, 30, or 50.'
    )
    .optional()
    .default(5),
  difficulty: z.enum(ALL_QUIZ_DIFFICULTIES).optional().default('medium'),
  excludeQuestions: z.array(z.string().max(500)).max(60).optional().default([]),
  batchIndex: z.number().int().min(1).max(10).optional(),
  totalBatches: z.number().int().min(1).max(10).optional(),
});

export const theoryQuestionsRequestSchema = z.object({
  documents: z
    .array(documentPayloadSchema)
    .min(1, 'Select at least one document to generate theory questions.')
    .max(CONTEXT_LIMITS.maxDocumentsPerRequest),
  questionCount: z.number().int().min(3).max(10).optional().default(5),
  questionType: z.enum(THEORY_QUESTION_TYPES).optional().default('mixed'),
  difficulty: z.enum(ALL_QUIZ_DIFFICULTIES).optional().default('medium'),
});

export const theoryEvaluateRequestSchema = z.object({
  documents: z
    .array(documentPayloadSchema)
    .min(1, 'At least one source document is required to evaluate an answer.')
    .max(CONTEXT_LIMITS.maxDocumentsPerRequest),
  question: z.object({
    id: z.string().min(1).max(60),
    type: z.enum(['short-answer', 'long-answer']),
    question: z.string().trim().min(5).max(1_000),
    maxMarks: z.number().int().min(1).max(25).optional(),
    sourceDocTitle: z.string().max(240).optional(),
    sourcePage: z.number().int().min(1).max(1000).optional(),
  }),
  studentAnswer: z
    .string()
    .trim()
    .min(1, 'Please write your answer before submitting for evaluation.')
    .max(6_000, 'Answer is too long (maximum 6,000 characters).'),
  difficulty: z.enum(ALL_QUIZ_DIFFICULTIES).optional().default('medium'),
});

export const flashcardsRequestSchema = z.object({
  documents: z
    .array(documentPayloadSchema)
    .min(1, 'Select at least one document to generate flashcards.')
    .max(CONTEXT_LIMITS.maxDocumentsPerRequest),
  cardCount: z.number().int().min(3).max(15).optional().default(8),
});

export function buildChatLearningModeInstruction(mode: LearningModeParam = 'standard'): string {
  switch (mode) {
    case 'explain-simply':
      return 'LEARNING MODE — EXPLAIN SIMPLY: Explain concepts in plain, beginner-friendly language using short sentences and concrete examples or analogies grounded in the provided documents. Define technical terms before using them. Still include accurate citations.';
    case 'socratic':
      return 'LEARNING MODE — SOCRATIC TUTOR: Guide the learner step-by-step instead of immediately giving away the complete final answer. Provide one helpful hint or partial framing from the documents and end with 1 to 2 targeted probing questions to help them reason toward the answer. Adapt to the learner’s responses in recent conversation history—confirm what they got right, gently nudge misconceptions, and only reveal the full synthesized answer once they have reasoned through it or explicitly ask for the final answer. Still ground all hints and citations strictly in the provided documents.';
    case 'exam-prep':
      return 'LEARNING MODE — EXAM PREPARATION: Present a structured, concise, exam-oriented answer highlighting key definitions, core distinctions, testable facts, and common pitfalls mentioned in the documents using scannable bullet points. Still include accurate citations.';
    case 'standard':
    default:
      return '';
  }
}

export interface RawFlashcardCandidate {
  front?: string;
  back?: string;
  documentId?: string;
  sourceDocTitle?: string;
  sourcePage?: number;
}

export function sanitizeFlashcards(
  rawCards: RawFlashcardCandidate[],
  validDocuments: ValidatedDoc[],
  maxCards: number
): Array<{
  id: string;
  front: string;
  back: string;
  documentId?: string;
  sourceDocTitle: string;
  sourcePage: number;
}> {
  const byId = new Map(validDocuments.map((d) => [d.id, d]));
  const result: Array<{
    id: string;
    front: string;
    back: string;
    documentId?: string;
    sourceDocTitle: string;
    sourcePage: number;
  }> = [];

  for (const card of rawCards) {
    if (result.length >= maxCards) break;
    const front = (card.front ?? '').trim().slice(0, 320);
    const back = (card.back ?? '').trim().slice(0, 700);
    if (!front || !back) continue;

    const matchedDoc =
      (card.documentId ? byId.get(card.documentId) : undefined) ??
      validDocuments.find(
        (d) =>
          card.sourceDocTitle &&
          d.title.toLowerCase() === card.sourceDocTitle.trim().toLowerCase()
      ) ??
      validDocuments[0];

    const maxPage = matchedDoc
      ? matchedDoc.pages.reduce((m, p) => Math.max(m, p.pageNumber), 1)
      : 1;
    const safePage = Math.max(1, Math.min(Math.round(card.sourcePage || 1), maxPage));

    result.push({
      id: `fc-${result.length + 1}`,
      front,
      back,
      documentId: matchedDoc?.id,
      sourceDocTitle: matchedDoc?.title ?? (card.sourceDocTitle?.trim() || 'Source document'),
      sourcePage: safePage,
    });
  }

  return result;
}

export interface RawQuizQuestionCandidate {
  question?: string;
  options?: string[];
  correctIndex?: number;
  explanation?: string;
  hint?: string;
  sourceDocTitle?: string;
  sourcePage?: number;
}

export function sanitizeQuizQuestions(
  rawQuestions: RawQuizQuestionCandidate[],
  validDocuments: ValidatedDoc[],
  maxCount: number
): Array<{
  id: string;
  question: string;
  options: string[];
  correctIndex: number;
  explanation: string;
  hint?: string;
  sourceDocTitle: string;
  sourcePage: number;
}> {
  const result: Array<{
    id: string;
    question: string;
    options: string[];
    correctIndex: number;
    explanation: string;
    hint?: string;
    sourceDocTitle: string;
    sourcePage: number;
  }> = [];

  for (const q of rawQuestions) {
    if (result.length >= maxCount) break;
    const questionText = (q.question ?? '').trim().slice(0, 600);
    if (!questionText || !Array.isArray(q.options)) continue;
    const cleanedOptions = q.options
      .map((opt) => (typeof opt === 'string' ? opt.trim().slice(0, 320) : ''))
      .filter(Boolean)
      .slice(0, 4);
    if (cleanedOptions.length < 2) continue;

    const correctIndex = Math.max(
      0,
      Math.min(Math.round(Number.isFinite(q.correctIndex) ? (q.correctIndex as number) : 0), cleanedOptions.length - 1)
    );
    const matchedDoc =
      validDocuments.find(
        (d) =>
          q.sourceDocTitle &&
          d.title.toLowerCase() === q.sourceDocTitle.trim().toLowerCase()
      ) ?? validDocuments[0];
    const maxPage = matchedDoc
      ? matchedDoc.pages.reduce((m, p) => Math.max(m, p.pageNumber), 1)
      : 1;
    const safePage = Math.max(1, Math.min(Math.round(q.sourcePage || 1), maxPage));
    const hint = typeof q.hint === 'string' && q.hint.trim() ? q.hint.trim().slice(0, 260) : undefined;

    result.push({
      id: `q-${result.length + 1}`,
      question: questionText,
      options: cleanedOptions,
      correctIndex,
      explanation: (q.explanation ?? '').trim().slice(0, 800) || 'Grounded in the selected source document.',
      ...(hint ? { hint } : {}),
      sourceDocTitle: matchedDoc?.title ?? (q.sourceDocTitle?.trim() || 'Source document'),
      sourcePage: safePage,
    });
  }

  return result;
}

export interface RawTheoryQuestionCandidate {
  type?: string;
  question?: string;
  maxMarks?: number;
  expectedDepthHint?: string;
  documentId?: string;
  sourceDocTitle?: string;
  sourcePage?: number;
}

export function sanitizeTheoryQuestions(
  rawQuestions: RawTheoryQuestionCandidate[],
  validDocuments: ValidatedDoc[],
  requestedType: 'short-answer' | 'long-answer' | 'mixed',
  maxCount: number
): Array<{
  id: string;
  type: 'short-answer' | 'long-answer';
  question: string;
  maxMarks: number;
  expectedDepthHint: string;
  documentId?: string;
  sourceDocTitle: string;
  sourcePage: number;
}> {
  const byId = new Map(validDocuments.map((d) => [d.id, d]));
  const result: Array<{
    id: string;
    type: 'short-answer' | 'long-answer';
    question: string;
    maxMarks: number;
    expectedDepthHint: string;
    documentId?: string;
    sourceDocTitle: string;
    sourcePage: number;
  }> = [];

  for (const raw of rawQuestions) {
    if (result.length >= maxCount) break;
    const questionText = (raw.question ?? '').trim().slice(0, 700);
    if (!questionText) continue;

    let type: 'short-answer' | 'long-answer';
    if (requestedType === 'short-answer' || requestedType === 'long-answer') {
      type = requestedType;
    } else if (raw.type === 'long-answer' || raw.type === 'short-answer') {
      type = raw.type;
    } else {
      type = result.length % 2 === 0 ? 'short-answer' : 'long-answer';
    }

    const defaultMarks = type === 'long-answer' ? 10 : 4;
    const rawMarks = Number.isFinite(raw.maxMarks) ? Math.round(raw.maxMarks as number) : defaultMarks;
    const maxMarks = Math.max(1, Math.min(rawMarks, 25));

    const defaultHint =
      type === 'long-answer'
        ? 'Aim for 1–2 structured paragraphs covering core concepts, relationships, and supporting details.'
        : 'Aim for 2–4 concise sentences focusing on the core definition or key explanation.';
    const expectedDepthHint =
      typeof raw.expectedDepthHint === 'string' && raw.expectedDepthHint.trim()
        ? raw.expectedDepthHint.trim().slice(0, 220)
        : defaultHint;

    const matchedDoc =
      (raw.documentId ? byId.get(raw.documentId) : undefined) ??
      validDocuments.find(
        (d) =>
          raw.sourceDocTitle &&
          d.title.toLowerCase() === raw.sourceDocTitle.trim().toLowerCase()
      ) ??
      validDocuments[0];

    const maxPage = matchedDoc
      ? matchedDoc.pages.reduce((m, p) => Math.max(m, p.pageNumber), 1)
      : 1;
    const safePage = Math.max(1, Math.min(Math.round(raw.sourcePage || 1), maxPage));

    result.push({
      id: `tq-${result.length + 1}`,
      type,
      question: questionText,
      maxMarks,
      expectedDepthHint,
      documentId: matchedDoc?.id,
      sourceDocTitle: matchedDoc?.title ?? (raw.sourceDocTitle?.trim() || 'Source document'),
      sourcePage: safePage,
    });
  }

  return result;
}

export interface RawTheoryEvaluationCandidate {
  score?: number;
  conceptualAccuracy?: number;
  relevance?: number;
  completeness?: number;
  strengths?: unknown;
  gapsAndErrors?: unknown;
  improvements?: unknown;
  modelAnswer?: string;
  sourceReferences?: Array<{
    documentId?: string;
    documentTitle?: string;
    pageNumber?: number;
    excerpt?: string;
  }>;
}

function clampPercent(value: unknown, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function cleanFeedbackList(value: unknown, maxItems = 6): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, 420);
    if (!trimmed) continue;
    const norm = trimmed.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function sanitizeTheoryEvaluation(
  raw: RawTheoryEvaluationCandidate,
  validDocuments: ValidatedDoc[],
  maxMarks: number
): {
  score: number;
  maxMarks: number;
  percentage: number;
  conceptualAccuracy: number;
  relevance: number;
  completeness: number;
  strengths: string[];
  gapsAndErrors: string[];
  improvements: string[];
  modelAnswer: string;
  sourceReferences: Array<{
    documentId: string;
    documentTitle: string;
    pageNumber: number;
    excerpt?: string;
  }>;
  disclaimer: string;
  isOfficialGrade: false;
} {
  const safeMaxMarks = Math.max(1, Math.min(Math.round(maxMarks || 5), 25));
  const conceptualAccuracy = clampPercent(raw.conceptualAccuracy, 0);
  const relevance = clampPercent(raw.relevance, 0);
  const completeness = clampPercent(raw.completeness, 0);

  const avgPercent = Math.round((conceptualAccuracy + relevance + completeness) / 3);
  const score =
    typeof raw.score === 'number' && Number.isFinite(raw.score)
      ? Math.max(0, Math.min(safeMaxMarks, Math.round(raw.score * 2) / 2))
      : Math.round(((avgPercent / 100) * safeMaxMarks) * 2) / 2;
  const percentage = Math.max(0, Math.min(100, Math.round((score / safeMaxMarks) * 100)));

  const strengths = cleanFeedbackList(raw.strengths);
  const gapsAndErrors = cleanFeedbackList(raw.gapsAndErrors);
  const improvements = cleanFeedbackList(raw.improvements);
  const modelAnswer =
    typeof raw.modelAnswer === 'string' && raw.modelAnswer.trim()
      ? raw.modelAnswer.trim().slice(0, 2_500)
      : 'No suggested model answer was returned. Review the cited source sections and try again.';

  const byId = new Map(validDocuments.map((d) => [d.id, d]));
  const seenRefs = new Set<string>();
  const sourceReferences: Array<{
    documentId: string;
    documentTitle: string;
    pageNumber: number;
    excerpt?: string;
  }> = [];

  for (const ref of Array.isArray(raw.sourceReferences) ? raw.sourceReferences : []) {
    const matched =
      (ref.documentId ? byId.get(ref.documentId) : undefined) ??
      validDocuments.find(
        (d) =>
          ref.documentTitle &&
          d.title.toLowerCase() === ref.documentTitle.trim().toLowerCase()
      );
    if (!matched) continue;
    const maxPage = matched.pages.reduce((m, p) => Math.max(m, p.pageNumber), 1);
    const pageNumber = Math.max(1, Math.min(Math.round(ref.pageNumber || 1), maxPage));
    const key = `${matched.id}:${pageNumber}`;
    if (seenRefs.has(key)) continue;
    seenRefs.add(key);
    const excerpt =
      typeof ref.excerpt === 'string' && ref.excerpt.trim()
        ? ref.excerpt.trim().slice(0, 240)
        : undefined;
    sourceReferences.push({
      documentId: matched.id,
      documentTitle: matched.title,
      pageNumber,
      ...(excerpt ? { excerpt } : {}),
    });
    if (sourceReferences.length >= 5) break;
  }

  return {
    score,
    maxMarks: safeMaxMarks,
    percentage,
    conceptualAccuracy,
    relevance,
    completeness,
    strengths,
    gapsAndErrors,
    improvements,
    modelAnswer,
    sourceReferences,
    disclaimer: THEORY_EVAL_DISCLAIMER,
    isOfficialGrade: false,
  };
}

export type ValidatedDoc = z.infer<typeof documentPayloadSchema>;

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length > 2);
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'are', 'from', 'was', 'were',
  'what', 'how', 'why', 'when', 'where', 'who', 'which', 'about', 'into',
  'does', 'did', 'can', 'could', 'would', 'should', 'have', 'has', 'had',
  'not', 'but', 'all', 'any', 'our', 'your', 'their', 'they', 'them', 'there',
  'been', 'being', 'more', 'most', 'some', 'such', 'only', 'also', 'than',
]);

export interface BoundedContextResult {
  contextText: string;
  truncated: boolean;
  includedChars: number;
  includedPages: number;
}

function normalizeForComparison(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Deterministic, dependency-free 64-bit FNV-1a-style digest used to distinguish
 * edited documents sharing the same ID in request deduplication keys.
 */
function hashStringHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Deduplicates incoming documents by ID, sorts pages deterministically by pageNumber,
 * drops duplicate page numbers, and skips identical repeated text within the same document
 * (keeping the earliest pageNumber for accurate citations).
 */
export function dedupeDocuments(documents: ValidatedDoc[]): ValidatedDoc[] {
  const seenDocIds = new Set<string>();
  const uniqueDocs: ValidatedDoc[] = [];

  for (const doc of documents) {
    if (seenDocIds.has(doc.id)) continue;
    seenDocIds.add(doc.id);

    const sortedPages = [...doc.pages].sort((a, b) => a.pageNumber - b.pageNumber);
    const seenPageNumbers = new Set<number>();
    const seenNormalizedTexts = new Set<string>();
    const uniquePages: ValidatedDoc['pages'] = [];

    for (const page of sortedPages) {
      if (seenPageNumbers.has(page.pageNumber)) continue;
      seenPageNumbers.add(page.pageNumber);

      const trimmed = page.text.trim();
      if (!trimmed) continue;

      const norm = normalizeForComparison(trimmed);
      if (seenNormalizedTexts.has(norm)) continue;
      seenNormalizedTexts.add(norm);

      uniquePages.push({ pageNumber: page.pageNumber, text: trimmed });
    }

    if (uniquePages.length > 0) {
      uniqueDocs.push({ ...doc, pages: uniquePages });
    }
  }

  return uniqueDocs;
}

/**
 * Deterministic order-independent fingerprint across document IDs, titles, and page content.
 */
export function buildDocumentsFingerprint(documents: ValidatedDoc[]): string {
  const entries = dedupeDocuments(documents)
    .map((doc) => {
      const pageSummary = doc.pages
        .map((p) => `${p.pageNumber}:${p.text.length}:${hashStringHex(p.text)}`)
        .join('|');
      return `${doc.id}::${doc.title}::${pageSummary}`;
    })
    .sort();
  return hashStringHex(entries.join('\n'));
}

/**
 * Collapses duplicate citations referencing the same document, page, and excerpt.
 */
export function dedupeCitations<
  T extends { documentId: string; pageNumber: number; excerpt: string }
>(citations: T[]): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const cit of citations) {
    const key = `${cit.documentId}:${cit.pageNumber}:${normalizeForComparison(cit.excerpt)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(cit);
  }
  return unique;
}

/**
 * Deterministically samples up to maxCount items evenly across the full list length,
 * always including the first and last item when maxCount >= 2.
 */
export function sampleEvenly<T>(items: T[], maxCount: number): T[] {
  if (maxCount <= 0 || items.length === 0) return [];
  if (items.length <= maxCount) return [...items];
  if (maxCount === 1) return [items[0]];

  const indices: number[] = [];
  const used = new Set<number>();
  for (let i = 0; i < maxCount; i += 1) {
    const idx = Math.round((i * (items.length - 1)) / (maxCount - 1));
    if (!used.has(idx)) {
      used.add(idx);
      indices.push(idx);
    }
  }
  indices.sort((a, b) => a - b);
  return indices.map((i) => items[i]);
}

/**
 * Computes a deterministic spread priority order across 0..length-1 so tight context
 * budgets capture beginning, ending, and evenly spaced middle sections before adjacent pages.
 */
function buildSpreadOrderRanks(length: number): number[] {
  if (length <= 0) return [];
  const ranks = new Array<number>(length).fill(0);
  const visited = new Set<number>();
  let nextRank = 0;

  const assign = (idx: number) => {
    if (idx < 0 || idx >= length || visited.has(idx)) return;
    visited.add(idx);
    ranks[idx] = nextRank++;
  };

  assign(0);
  assign(length - 1);

  const queue: Array<[number, number]> = [];
  if (length > 2) {
    queue.push([0, length - 1]);
  }
  while (queue.length > 0) {
    const [lo, hi] = queue.shift()!;
    if (hi - lo <= 1) continue;
    const mid = Math.floor((lo + hi) / 2);
    assign(mid);
    if (mid - lo > 1) queue.push([lo, mid]);
    if (hi - mid > 1) queue.push([mid, hi]);
  }

  return ranks;
}

export function buildBoundedContext(
  documents: ValidatedDoc[],
  query = '',
  maxTotalChars: number = CONTEXT_LIMITS.maxTotalContextChars
): BoundedContextResult {
  const uniqueDocs = dedupeDocuments(documents);
  const queryTokens = tokenize(query).filter((t) => !STOP_WORDS.has(t));

  interface ScoredChunk {
    doc: ValidatedDoc;
    docIndex: number;
    pageNumber: number;
    text: string;
    score: number;
    spreadRank: number;
  }

  let truncated = false;
  const chunksByDoc: ScoredChunk[][] = [];

  for (let docIndex = 0; docIndex < uniqueDocs.length; docIndex += 1) {
    const doc = uniqueDocs[docIndex];
    const lowerTitle = doc.title.toLowerCase();

    // Score ALL unique non-empty pages before applying maxPagesPerDocument
    const allDocChunks = doc.pages.map((page) => {
      const rawTrimmed = page.text.trim();
      if (rawTrimmed.length > CONTEXT_LIMITS.maxCharsPerPage) {
        truncated = true;
      }
      const cleaned = rawTrimmed.slice(0, CONTEXT_LIMITS.maxCharsPerPage);

      let score = 0;
      if (queryTokens.length > 0) {
        const lowerText = cleaned.toLowerCase();
        for (const token of queryTokens) {
          if (lowerTitle.includes(token)) score += 3;
          let pos = 0;
          let hits = 0;
          while ((pos = lowerText.indexOf(token, pos)) !== -1 && hits < 8) {
            hits += 1;
            pos += token.length;
          }
          score += hits;
        }
      }

      return {
        doc,
        docIndex,
        pageNumber: page.pageNumber,
        text: cleaned,
        score,
        spreadRank: 0,
      };
    });

    let sampled: ScoredChunk[];
    if (allDocChunks.length <= CONTEXT_LIMITS.maxPagesPerDocument) {
      sampled = allDocChunks;
    } else {
      truncated = true;
      if (queryTokens.length > 0) {
        const matching = allDocChunks
          .filter((c) => c.score > 0)
          .sort((a, b) => b.score - a.score || a.pageNumber - b.pageNumber);
        const topMatches = matching.slice(0, CONTEXT_LIMITS.maxPagesPerDocument);
        const pickedPageNums = new Set(topMatches.map((c) => c.pageNumber));
        const remainingBudget = CONTEXT_LIMITS.maxPagesPerDocument - topMatches.length;

        const filler =
          remainingBudget > 0
            ? sampleEvenly(
                allDocChunks.filter((c) => !pickedPageNums.has(c.pageNumber)),
                remainingBudget
              )
            : [];
        sampled = [...topMatches, ...filler].sort((a, b) => a.pageNumber - b.pageNumber);
      } else {
        sampled = sampleEvenly(allDocChunks, CONTEXT_LIMITS.maxPagesPerDocument);
      }
    }

    const ranks = buildSpreadOrderRanks(sampled.length);
    for (let i = 0; i < sampled.length; i += 1) {
      sampled[i].spreadRank = ranks[i];
    }

    chunksByDoc.push(sampled);
  }

  const allChunks = chunksByDoc.flat();
  const totalRawChars = allChunks.reduce((sum, c) => sum + c.text.length, 0);
  let selected: ScoredChunk[] = [];

  if (totalRawChars <= maxTotalChars) {
    selected = allChunks;
  } else {
    truncated = true;
    const perDocMinimumBudget = Math.max(
      900,
      Math.floor(maxTotalChars / Math.max(1, uniqueDocs.length * 1.5))
    );
    const usedKeys = new Set<string>();
    let usedChars = 0;
    const keyOf = (c: ScoredChunk) => `${c.docIndex}:${c.pageNumber}`;

    // Guarantee at least one representative anchor page from each document
    for (const docChunks of chunksByDoc) {
      if (docChunks.length === 0 || usedChars >= maxTotalChars) continue;
      const ordered = [...docChunks].sort((a, b) =>
        queryTokens.length > 0
          ? b.score - a.score || a.spreadRank - b.spreadRank || a.pageNumber - b.pageNumber
          : a.spreadRank - b.spreadRank || a.pageNumber - b.pageNumber
      );
      const top = ordered[0];
      const sliceLen = Math.min(top.text.length, perDocMinimumBudget, maxTotalChars - usedChars);
      if (sliceLen <= 0) continue;
      selected.push({ ...top, text: top.text.slice(0, sliceLen) });
      usedKeys.add(keyOf(top));
      usedChars += sliceLen;
    }

    // Fill remaining context budget fairly:
    // - With a query: prioritize highest relevance score across documents, breaking ties by spreadRank.
    // - Without a query: round-robin across documents by spreadRank (beginning, ending, middle, ...).
    if (queryTokens.length > 0) {
      const remaining = allChunks
        .filter((c) => !usedKeys.has(keyOf(c)))
        .sort((a, b) => b.score - a.score || a.spreadRank - b.spreadRank || a.docIndex - b.docIndex || a.pageNumber - b.pageNumber);

      for (const chunk of remaining) {
        if (usedChars >= maxTotalChars) break;
        const available = maxTotalChars - usedChars;
        if (available < 300) break;
        const sliceLen = Math.min(chunk.text.length, available);
        selected.push({ ...chunk, text: chunk.text.slice(0, sliceLen) });
        usedChars += sliceLen;
      }
    } else {
      const perDocQueues = chunksByDoc.map((docChunks) =>
        docChunks
          .filter((c) => !usedKeys.has(keyOf(c)))
          .sort((a, b) => a.spreadRank - b.spreadRank || a.pageNumber - b.pageNumber)
      );

      let madeProgress = true;
      while (madeProgress && usedChars < maxTotalChars) {
        madeProgress = false;
        for (const queue of perDocQueues) {
          if (queue.length === 0 || usedChars >= maxTotalChars) continue;
          const available = maxTotalChars - usedChars;
          if (available < 300) {
            madeProgress = false;
            break;
          }
          const chunk = queue.shift()!;
          // Cap per-chunk allocation during multi-page sampling so sections share the budget evenly
          const targetChunkCap = Math.max(
            900,
            Math.floor(maxTotalChars / Math.max(1, Math.min(allChunks.length, uniqueDocs.length * 4)))
          );
          const sliceLen = Math.min(chunk.text.length, targetChunkCap, available);
          selected.push({ ...chunk, text: chunk.text.slice(0, sliceLen) });
          usedChars += sliceLen;
          madeProgress = true;
        }
      }
    }

    selected.sort((a, b) => a.docIndex - b.docIndex || a.pageNumber - b.pageNumber);
  }

  const parts: string[] = [];
  for (const chunk of selected) {
    parts.push(
      `<<<DOCUMENT id="${chunk.doc.id}" title="${chunk.doc.title.replace(/"/g, "'")}" page="${chunk.pageNumber}">>>\n${chunk.text}\n<<<END_DOCUMENT>>>`
    );
  }

  const contextText = parts.join('\n\n');
  return {
    contextText,
    truncated,
    includedChars: contextText.length,
    includedPages: selected.length,
  };
}
