import type { QuizQuestion, WorkspaceSnapshot } from '../src/types';
import {
  buildDifficultyGuidance,
  dedupeQuizQuestions,
  formatQuizDifficulty,
  normalizeQuizDifficulty,
  planQuizBatches,
} from '../src/lib/quizBatch';
import {
  quizRequestSchema,
  sanitizeQuizQuestions,
  sanitizeTheoryEvaluation,
  sanitizeTheoryQuestions,
  THEORY_EVAL_DISCLAIMER,
  theoryEvaluateRequestSchema,
  theoryQuestionsRequestSchema,
  type ValidatedDoc,
} from '../server/validation';
import { buildVersionedBackup, parseAndValidateBackup } from '../src/lib/backupSchema';
import { DEFAULT_SETTINGS } from '../src/lib/storage';
import { generateQuizBatchedApi } from '../src/lib/api';

// ---------------------------------------------------------------------------
// Minimal dependency-free test runner (keeps tsconfig clean for Vite)
// ---------------------------------------------------------------------------
let passed = 0;
let failed = 0;

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

function assertEqual<T>(actual: T, expected: T, msg: string): void {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${msg}\n  expected: ${b}\n  actual:   ${a}`);
}

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const DOCS: ValidatedDoc[] = [
  {
    id: 'doc-1',
    title: 'Operating Systems Notes',
    fileType: 'pdf',
    pages: [
      { pageNumber: 1, text: 'Processes have isolated address spaces while threads share memory.' },
      { pageNumber: 2, text: 'Virtual memory maps logical addresses to physical frames using page tables.' },
      { pageNumber: 3, text: 'Deadlocks require mutual exclusion, hold and wait, no preemption, and circular wait.' },
    ],
  },
  {
    id: 'doc-2',
    title: 'Databases Guide',
    fileType: 'txt',
    pages: [
      { pageNumber: 1, text: 'ACID properties guarantee atomicity, consistency, isolation, and durability.' },
      { pageNumber: 2, text: 'B-tree indexes speed up range queries at the cost of extra write maintenance.' },
    ],
  },
];

function makeMcq(n: number, text?: string): QuizQuestion {
  return {
    id: `raw-${n}`,
    question: text ?? `Unique question number ${n} about concept_${n}?`,
    options: ['Option A', 'Option B', 'Option C', 'Option D'],
    correctIndex: n % 4,
    explanation: `Explanation ${n}`,
    sourceDocTitle: 'Operating Systems Notes',
    sourcePage: 1,
  };
}

async function run() {
  // 1. quizRequestSchema question counts & backward compatibility
  await test('1. quizRequestSchema accepts 3, 5, 7, 10, 20, 30, 50 and rejects unsupported counts', () => {
    const allowed = [3, 5, 7, 10, 20, 30, 50];
    for (const count of allowed) {
      const parsed = quizRequestSchema.safeParse({ documents: [DOCS[0]], questionCount: count });
      assert(parsed.success, `accepts questionCount=${count}`);
    }

    for (const bad of [0, 2, 12, 15, 25, 40, 60, 100]) {
      const parsed = quizRequestSchema.safeParse({ documents: [DOCS[0]], questionCount: bad });
      assert(!parsed.success, `rejects questionCount=${bad}`);
    }

    const defaulted = quizRequestSchema.parse({ documents: [DOCS[0]] });
    assertEqual(defaulted.questionCount, 5, 'default questionCount remains 5');
    assertEqual(defaulted.difficulty, 'medium', 'default difficulty is medium');
  });

  // 2. planQuizBatches
  await test('2. planQuizBatches splits large counts into batches of max 10', () => {
    assertEqual(planQuizBatches(5), [5], '5 -> [5]');
    assertEqual(planQuizBatches(7), [7], '7 -> [7]');
    assertEqual(planQuizBatches(10), [10], '10 -> [10]');
    assertEqual(planQuizBatches(20), [10, 10], '20 -> [10, 10]');
    assertEqual(planQuizBatches(30), [10, 10, 10], '30 -> [10, 10, 10]');
    assertEqual(planQuizBatches(50), [10, 10, 10, 10, 10], '50 -> 5 batches of 10');
    assertEqual(planQuizBatches(0), [], '0 -> []');
  });

  // 3. Cross-batch duplicate & near-duplicate prevention
  await test('3. dedupeQuizQuestions removes exact and substantially repetitive questions across batches', () => {
    const existing = [
      'What are the four Coffman conditions required for a deadlock to occur?',
    ];
    const candidates: QuizQuestion[] = [
      makeMcq(1, 'What are the four Coffman conditions required for a deadlock to occur?'), // exact dup
      makeMcq(2, 'What are the four Coffman conditions required for deadlock to occur in systems?'), // near dup
      makeMcq(3, 'How do processes differ from threads in memory isolation?'), // unique
      makeMcq(4, 'how do processes differ from threads in memory isolation'), // intra-batch dup
      makeMcq(5, 'What role do page tables play in virtual memory translation?'), // unique
    ];

    const { unique, droppedDuplicates } = dedupeQuizQuestions(candidates, existing, 10, 2);
    assertEqual(unique.length, 2, 'keeps only 2 genuinely unique questions');
    assertEqual(droppedDuplicates, 3, 'drops exact, near-dup, and intra-batch duplicate');
    assertEqual(unique[0].id, 'q-2', 'continues sequential IDs cleanly from startIndex');
    assertEqual(unique[1].id, 'q-3', 'second unique ID increments sequentially');
  });

  // 4. Difficulty normalization, validation, and prompt guidance
  await test('4. difficulty supports Easy/Medium/Hard/Mixed plus legacy values with distinct guidance', () => {
    assertEqual(normalizeQuizDifficulty('foundational'), 'easy', 'foundational -> easy');
    assertEqual(normalizeQuizDifficulty('intermediate'), 'medium', 'intermediate -> medium');
    assertEqual(normalizeQuizDifficulty('advanced'), 'hard', 'advanced -> hard');
    assertEqual(normalizeQuizDifficulty('mixed'), 'mixed', 'mixed -> mixed');
    assertEqual(formatQuizDifficulty('foundational'), 'Easy', 'formats legacy foundational');
    assertEqual(formatQuizDifficulty('intermediate'), 'Medium', 'formats legacy intermediate');
    assertEqual(formatQuizDifficulty('advanced'), 'Hard', 'formats legacy advanced');
    assertEqual(formatQuizDifficulty('mixed'), 'Mixed', 'formats mixed');

    for (const diff of ['easy', 'medium', 'hard', 'mixed', 'foundational', 'intermediate', 'advanced']) {
      const ok = quizRequestSchema.safeParse({ documents: [DOCS[0]], difficulty: diff });
      assert(ok.success, `quizRequestSchema accepts difficulty=${diff}`);
    }
    const invalid = quizRequestSchema.safeParse({ documents: [DOCS[0]], difficulty: 'impossible' });
    assert(!invalid.success, 'rejects invalid difficulty');

    const mcqEasy = buildDifficultyGuidance('easy', 'mcq');
    const mcqHard = buildDifficultyGuidance('hard', 'mcq');
    const mcqMixed = buildDifficultyGuidance('mixed', 'mcq');
    const theoryHard = buildDifficultyGuidance('hard', 'theory');
    assert(new Set([mcqEasy, mcqHard, mcqMixed]).size === 3, 'MCQ guidance distinct per difficulty');
    assert(theoryHard.includes('HARD'), 'theory guidance reflects difficulty');
  });

  // 5. sanitizeQuizQuestions preserves hints, clamps indices & pages, drops invalid entries
  await test('5. sanitizeQuizQuestions validates options, clamps correctIndex/page, and keeps optional hint', () => {
    const cleaned = sanitizeQuizQuestions(
      [
        {
          question: '  What do B-tree indexes accelerate?  ',
          options: ['Range queries', 'Power draw', 'DNS lookup', 'Thermal throttling', 'Extra dropped'],
          correctIndex: 99,
          explanation: 'B-trees speed up range queries.',
          hint: '  Think about ordered lookups.  ',
          sourceDocTitle: 'databases guide',
          sourcePage: 12,
        },
        {
          question: 'Invalid too few options',
          options: ['Only one'],
          correctIndex: 0,
        },
      ],
      DOCS,
      5
    );

    assertEqual(cleaned.length, 1, 'drops question with fewer than 2 options');
    assertEqual(cleaned[0].options.length, 4, 'caps options at 4');
    assertEqual(cleaned[0].correctIndex, 3, 'clamps correctIndex to last valid option');
    assertEqual(cleaned[0].hint, 'Think about ordered lookups.', 'preserves trimmed hint');
    assertEqual(cleaned[0].sourceDocTitle, 'Databases Guide', 'uses canonical doc title');
    assertEqual(cleaned[0].sourcePage, 2, 'clamps page to max page of Databases Guide');
  });

  // 6. generateQuizBatchedApi: multi-batch orchestration, progress, dedupe & honest partial reporting
  await test('6. generateQuizBatchedApi combines 20-question batches and reports partial failures honestly', async () => {
    const originalFetch = globalThis.fetch;
    const originalWindow = (globalThis as { window?: unknown }).window;
    // Minimal window stub for client timeout helpers in api.ts
    (globalThis as { window?: unknown }).window = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    };

    try {
      const distinctTopics = [
        'Explain process scheduling preemption tradeoffs in kernels?',
        'How does virtual memory paging prevent fragmentation?',
        'Why do threads share heap memory safely with mutexes?',
        'What causes thrashing under excessive multiprogramming?',
        'Compare contiguous allocation versus linked file blocks?',
        'Describe how TLB caching accelerates address translation?',
        'When does banker algorithm avoid circular deadlock waits?',
        'Outline differences between hard links and symbolic links?',
        'How do semaphores coordinate producer consumer buffers?',
        'Why is context switching overhead higher across processes?',
        'What defines atomicity inside relational database transactions?',
        'How does write ahead logging guarantee crash durability?',
        'Contrast snapshot isolation with strict serializability?',
        'Why do B-tree indexes accelerate ordered range scans?',
        'Explain foreign key referential integrity enforcement?',
        'When should hash indexes replace balanced search trees?',
        'Describe two phase locking deadlock detection strategies?',
        'How does query optimization estimate join cardinalities?',
        'Compare clustered storage layout against heap tables?',
        'What protects concurrent readers during MVCC vacuuming?',
      ];

      // Case A: Full 20-question quiz succeeds across 2 batches of 10
      let callNum = 0;
      const seenExcludeLengths: number[] = [];
      globalThis.fetch = (async (_url: string, init?: RequestInit) => {
        callNum += 1;
        const body = JSON.parse(String(init?.body ?? '{}'));
        seenExcludeLengths.push((body.excludeQuestions ?? []).length);
        const start = callNum === 1 ? 0 : 10;
        const qs = distinctTopics.slice(start, start + 10).map((text, i) => makeMcq(start + i + 1, text));
        return new Response(
          JSON.stringify({
            title: 'OS Exam Quiz',
            difficulty: 'mixed',
            questions: qs,
            model: 'mock-model',
            generatedAt: '2026-12-27T14:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch;

      const progressUpdates: number[] = [];
      const fullRes = await generateQuizBatchedApi({
        documents: DOCS as unknown as Parameters<typeof generateQuizBatchedApi>[0]['documents'],
        questionCount: 20,
        difficulty: 'mixed',
        onProgress: (p) => progressUpdates.push(p.generatedCount),
      });

      assertEqual(callNum, 2, '20 questions triggers exactly 2 batches of 10');
      assertEqual(seenExcludeLengths, [0, 10], 'second batch receives first batch questions in excludeQuestions');
      assertEqual(fullRes.questions.length, 20, 'combines all 20 unique questions');
      assertEqual(fullRes.complete, true, 'marks complete=true only when full count verified');
      assertEqual(fullRes.partial, false, 'marks partial=false when full count verified');
      assert(progressUpdates.includes(10) && progressUpdates.includes(20), 'reports live batch progress');

      // Case B: Batch 2 fails on both attempts -> returns honest partial 10 of 20
      let failCallNum = 0;
      globalThis.fetch = (async () => {
        failCallNum += 1;
        if (failCallNum === 1) {
          return new Response(
            JSON.stringify({
              title: 'Partial Quiz',
              difficulty: 'hard',
              questions: distinctTopics.slice(0, 10).map((text, i) => makeMcq(i + 1, text)),
              model: 'mock-model',
              generatedAt: '2026-12-27T14:00:00.000Z',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            error: { code: 'AI_TIMEOUT', message: 'Batch timed out', retryable: true },
          }),
          { status: 504, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch;

      const partialRes = await generateQuizBatchedApi({
        documents: DOCS as unknown as Parameters<typeof generateQuizBatchedApi>[0]['documents'],
        questionCount: 20,
        difficulty: 'hard',
      });

      assertEqual(failCallNum, 3, 'retries failed batch once before returning partial');
      assertEqual(partialRes.questions.length, 10, 'preserves the 10 succeeded questions');
      assertEqual(partialRes.requestedCount, 20, 'retains requestedCount=20');
      assertEqual(partialRes.complete, false, 'never marks partial quiz as complete');
      assertEqual(partialRes.partial, true, 'explicitly flags partial=true');
      assertEqual(partialRes.failedBatches, 1, 'records 1 failed batch');
      assert((partialRes.warnings?.length ?? 0) > 0, 'includes warning message for partial failure');
    } finally {
      globalThis.fetch = originalFetch;
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  // 7. Theory Practice question schema & sanitization (no leaked model answers)
  await test('7. theoryQuestionsRequestSchema & sanitizeTheoryQuestions support short/long/mixed without model answers', () => {
    const valid = theoryQuestionsRequestSchema.safeParse({
      documents: [DOCS[0]],
      questionCount: 4,
      questionType: 'mixed',
      difficulty: 'hard',
    });
    assert(valid.success, 'accepts valid theory question request');

    const badCount = theoryQuestionsRequestSchema.safeParse({
      documents: [DOCS[0]],
      questionCount: 20,
    });
    assert(!badCount.success, 'rejects out-of-range theory count');

    const sanitized = sanitizeTheoryQuestions(
      [
        {
          type: 'short-answer',
          question: 'Explain why virtual memory uses page tables.',
          maxMarks: 4,
          documentId: 'doc-1',
          sourcePage: 99,
          modelAnswer: 'SHOULD BE STRIPPED',
        } as Record<string, unknown>,
        {
          type: 'long-answer',
          question: 'Discuss all four deadlock conditions and how systems reason about them.',
          maxMarks: 100, // clamped to 25
          sourceDocTitle: 'operating systems notes',
          sourcePage: 3,
        },
        {
          question: '   ', // empty dropped
        },
      ],
      DOCS,
      'mixed',
      5
    );

    assertEqual(sanitized.length, 2, 'drops empty theory prompt');
    assertEqual(sanitized[0].sourcePage, 3, 'clamps sourcePage to doc max');
    assert(!('modelAnswer' in sanitized[0]), 'does not leak modelAnswer before submission');
    assertEqual(sanitized[1].maxMarks, 25, 'clamps maxMarks safely to 25');
    assertEqual(sanitized[1].documentId, 'doc-1', 'resolves documentId from title');
  });

  // 8. Theory evaluation validation, clamping, disclaimer, and source verification
  await test('8. theoryEvaluateRequestSchema & sanitizeTheoryEvaluation validate answers, clamp scores, and verify sources', () => {
    const emptyAns = theoryEvaluateRequestSchema.safeParse({
      documents: [DOCS[0]],
      question: { id: 'tq-1', type: 'short-answer', question: 'What is a deadlock?' },
      studentAnswer: '   ',
    });
    assert(!emptyAns.success, 'rejects empty/whitespace student answer');

    const evalResult = sanitizeTheoryEvaluation(
      {
        score: 14, // exceeds maxMarks=10 -> clamped to 10
        conceptualAccuracy: 130, // clamped to 100
        relevance: -10, // clamped to 0
        completeness: 75,
        strengths: ['  Correctly named mutual exclusion.  ', 'Correctly named mutual exclusion.', ''],
        gapsAndErrors: ['Missed circular wait condition.'],
        improvements: ['List all four Coffman conditions clearly.'],
        modelAnswer: 'A deadlock requires mutual exclusion, hold and wait, no preemption, and circular wait.',
        sourceReferences: [
          { documentId: 'doc-1', documentTitle: 'Operating Systems Notes', pageNumber: 88, excerpt: 'Deadlocks require...' },
          { documentId: 'fake-doc', documentTitle: 'Hallucinated Book', pageNumber: 2 },
        ],
      },
      DOCS,
      10
    );

    assertEqual(evalResult.score, 10, 'clamps score to maxMarks');
    assertEqual(evalResult.percentage, 100, 'percentage matches clamped score');
    assertEqual(evalResult.conceptualAccuracy, 100, 'clamps conceptualAccuracy to 100');
    assertEqual(evalResult.relevance, 0, 'clamps relevance to 0');
    assertEqual(evalResult.completeness, 75, 'keeps valid completeness');
    assertEqual(evalResult.strengths.length, 1, 'dedupes and drops empty feedback bullets');
    assertEqual(evalResult.sourceReferences.length, 1, 'drops hallucinated source document');
    assertEqual(evalResult.sourceReferences[0].pageNumber, 3, 'clamps source reference page number');
    assertEqual(evalResult.isOfficialGrade, false, 'always marks isOfficialGrade=false');
    assertEqual(evalResult.disclaimer, THEORY_EVAL_DISCLAIMER, 'always attaches indicative disclaimer');
  });

  // 9. Backup schema compatibility for new difficulty values & legacy values
  await test('9. backupSchema accepts both new (easy/medium/hard/mixed) and legacy quiz difficulties', async () => {
    const baseQuiz = (id: string, difficulty: 'mixed' | 'intermediate') => ({
      id,
      title: `Quiz ${difficulty}`,
      docIds: ['doc-1'],
      docTitles: ['Operating Systems Notes'],
      difficulty,
      questions: [makeMcq(1)],
      answers: { 'q-1': 0 },
      completed: true,
      score: 1,
      model: 'mock-model',
      generatedAt: '2026-12-27T14:00:00.000Z',
      requestedCount: difficulty === 'mixed' ? 20 : undefined,
      partial: difficulty === 'mixed' ? true : undefined,
    });

    const snapshot: WorkspaceSnapshot = {
      documents: [],
      conversations: [],
      insights: [],
      connections: [],
      quizzes: [baseQuiz('quiz-new', 'mixed'), baseQuiz('quiz-legacy', 'intermediate')],
    };

    const backup = await buildVersionedBackup(snapshot, DEFAULT_SETTINGS);
    const parsed = await parseAndValidateBackup(JSON.stringify(backup), {
      strictIntegrity: true,
      strictDuplicateIds: true,
    });
    assert(parsed.ok, 'v2 backup with mixed and legacy intermediate quiz difficulties passes strict validation');
    assertEqual(parsed.backup.quizzes[0].difficulty, 'mixed', 'preserves mixed difficulty');
    assertEqual(parsed.backup.quizzes[1].difficulty, 'intermediate', 'preserves legacy difficulty');
  });

  console.log(`\nAssessment upgrade tests: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    throw new Error(`${failed} test(s) failed`);
  }
}

void run().catch((err) => {
  console.error(err);
  const proc = (globalThis as { process?: { exitCode?: number } }).process;
  if (proc) proc.exitCode = 1;
});
