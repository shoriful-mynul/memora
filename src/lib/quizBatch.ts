import type { QuizDifficulty, QuizQuestion } from '../types';

export const UI_QUIZ_QUESTION_COUNTS = [5, 7, 10, 20, 30, 50] as const;
export const ALLOWED_QUIZ_QUESTION_COUNTS = [3, 5, 7, 10, 20, 30, 50] as const;
export const DEFAULT_QUIZ_BATCH_SIZE = 10;

export const UI_QUIZ_DIFFICULTIES = ['easy', 'medium', 'hard', 'mixed'] as const;
export type CanonicalQuizDifficulty = (typeof UI_QUIZ_DIFFICULTIES)[number];

export const ALL_QUIZ_DIFFICULTIES = [
  'easy',
  'medium',
  'hard',
  'mixed',
  'foundational',
  'intermediate',
  'advanced',
] as const;

/**
 * Normalizes legacy difficulty values ('foundational' | 'intermediate' | 'advanced')
 * into canonical student-facing difficulty levels ('easy' | 'medium' | 'hard' | 'mixed').
 */
export function normalizeQuizDifficulty(
  difficulty?: QuizDifficulty | string | null
): CanonicalQuizDifficulty {
  switch (difficulty) {
    case 'easy':
    case 'foundational':
      return 'easy';
    case 'hard':
    case 'advanced':
      return 'hard';
    case 'mixed':
      return 'mixed';
    case 'medium':
    case 'intermediate':
    default:
      return 'medium';
  }
}

export function formatQuizDifficulty(difficulty?: QuizDifficulty | string | null): string {
  switch (normalizeQuizDifficulty(difficulty)) {
    case 'easy':
      return 'Easy';
    case 'hard':
      return 'Hard';
    case 'mixed':
      return 'Mixed';
    case 'medium':
    default:
      return 'Medium';
  }
}

export function buildDifficultyGuidance(
  difficulty: QuizDifficulty | string,
  target: 'mcq' | 'theory'
): string {
  const canonical = normalizeQuizDifficulty(difficulty);
  if (target === 'mcq') {
    switch (canonical) {
      case 'easy':
        return 'DIFFICULTY — EASY: Focus on foundational recall, clear definitions, core facts, and straightforward comprehension directly stated in the text. Avoid tricky double negatives.';
      case 'hard':
        return 'DIFFICULTY — HARD: Focus on deep analysis, synthesis across sections/documents, nuanced distinctions, edge cases, multi-step reasoning, and plausible high-skill distractors.';
      case 'mixed':
        return 'DIFFICULTY — MIXED: Include a balanced blend of Easy (foundational recall), Medium (conceptual application), and Hard (analytical/synthesis) questions distributed evenly across the batch.';
      case 'medium':
      default:
        return 'DIFFICULTY — MEDIUM: Focus on conceptual understanding, relationships between ideas, cause-and-effect, and practical application grounded in the source material.';
    }
  }

  switch (canonical) {
    case 'easy':
      return 'DIFFICULTY — EASY: Ask clear, foundational recall and definition questions with concise expected answers directly traceable to the sources.';
    case 'hard':
      return 'DIFFICULTY — HARD: Ask rigorous analytical, comparative, evaluative, or synthesis questions requiring nuanced explanation, trade-offs, and integrated evidence from the documents.';
    case 'mixed':
      return 'DIFFICULTY — MIXED: Mix Easy (foundational), Medium (application/explanation), and Hard (analytical/synthesis) questions across the set.';
    case 'medium':
    default:
      return 'DIFFICULTY — MEDIUM: Ask conceptual explanation and application questions requiring students to connect key points and justify reasoning using the documents.';
  }
}

/**
 * Splits a requested total question count into batches of at most `maxBatchSize` (default 10).
 */
export function planQuizBatches(
  totalCount: number,
  maxBatchSize: number = DEFAULT_QUIZ_BATCH_SIZE
): number[] {
  const safeTotal = Math.max(0, Math.floor(totalCount));
  const safeBatch = Math.max(1, Math.floor(maxBatchSize));
  if (safeTotal === 0) return [];

  const batches: number[] = [];
  let remaining = safeTotal;
  while (remaining > 0) {
    const size = Math.min(safeBatch, remaining);
    batches.push(size);
    remaining -= size;
  }
  return batches;
}

const STOP_WORDS = new Set([
  'is', 'in', 'on', 'at', 'to', 'of', 'or', 'as', 'by', 'an', 'be', 'it', 'if', 'no', 'so', 'do', 'we',
  'the', 'and', 'for', 'that', 'this', 'with', 'are', 'from', 'was', 'were',
  'what', 'how', 'why', 'when', 'where', 'who', 'which', 'about', 'into',
  'does', 'did', 'can', 'could', 'would', 'should', 'have', 'has', 'had',
  'not', 'but', 'all', 'any', 'following', 'according', 'document', 'documents',
  'based', 'most', 'best', 'true', 'statement', 'statements', 'correctly',
]);

export function normalizeQuestionKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function questionTokens(text: string): Set<string> {
  const tokens = normalizeQuestionKey(text)
    .split(' ')
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
  return new Set(tokens);
}

/**
 * Computes Jaccard token similarity between two question prompts (0..1)
 * to catch substantially repetitive questions across batches.
 */
export function computeQuestionSimilarity(a: string, b: string): number {
  const normA = normalizeQuestionKey(a);
  const normB = normalizeQuestionKey(b);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;

  const setA = questionTokens(normA);
  const setB = questionTokens(normB);
  if (setA.size === 0 || setB.size === 0) return 0;

  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function isDuplicateQuestion(
  candidateText: string,
  existingTexts: string[],
  similarityThreshold = 0.72
): boolean {
  const candidateNorm = normalizeQuestionKey(candidateText);
  if (!candidateNorm) return true;
  for (const existing of existingTexts) {
    const existingNorm = normalizeQuestionKey(existing);
    if (!existingNorm) continue;
    if (candidateNorm === existingNorm) return true;
    if (computeQuestionSimilarity(candidateNorm, existingNorm) >= similarityThreshold) {
      return true;
    }
  }
  return false;
}

/**
 * Deduplicates MCQ questions against both previously accepted prompts and within the batch itself,
 * assigning stable sequential IDs (`q-1`, `q-2`, ...).
 */
export function dedupeQuizQuestions(
  candidates: QuizQuestion[],
  existingQuestionTexts: string[] = [],
  maxCount?: number,
  startIndex = 1,
  similarityThreshold = 0.72
): { unique: QuizQuestion[]; droppedDuplicates: number } {
  const seenTexts: string[] = [...existingQuestionTexts];
  const unique: QuizQuestion[] = [];
  let droppedDuplicates = 0;

  for (const q of candidates) {
    if (maxCount !== undefined && unique.length >= maxCount) break;
    const trimmed = q.question.trim();
    if (!trimmed) {
      droppedDuplicates += 1;
      continue;
    }
    if (isDuplicateQuestion(trimmed, seenTexts, similarityThreshold)) {
      droppedDuplicates += 1;
      continue;
    }
    seenTexts.push(trimmed);
    unique.push({
      ...q,
      id: `q-${startIndex + unique.length}`,
      question: trimmed,
    });
  }

  return { unique, droppedDuplicates };
}
