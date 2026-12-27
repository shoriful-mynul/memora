import type { WorkspaceSnapshot } from '../src/types';
import { buildVersionedBackup, parseAndValidateBackup } from '../src/lib/backupSchema';
import { DEFAULT_SETTINGS } from '../src/lib/storage';
import {
  buildChatLearningModeInstruction,
  buildDocumentsFingerprint,
  chatRequestSchema,
  flashcardsRequestSchema,
  LEARNING_MODES,
  sanitizeFlashcards,
  type ValidatedDoc,
} from '../server/validation';
import { createDedupeKey, runWithDedupe } from '../server/gemini';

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

const SAMPLE_DOCS: ValidatedDoc[] = [
  {
    id: 'doc-1',
    title: 'Memory Systems Notes',
    fileType: 'pdf',
    pages: [
      { pageNumber: 1, text: 'Working memory holds temporary information during active tasks.' },
      { pageNumber: 2, text: 'Long-term consolidation strengthens traces during sleep.' },
      { pageNumber: 3, text: 'Retrieval practice improves recall more than passive rereading.' },
    ],
  },
  {
    id: 'doc-2',
    title: 'Study Strategy Guide',
    fileType: 'txt',
    pages: [
      { pageNumber: 1, text: 'Active recall pairs questions with delayed feedback.' },
      { pageNumber: 2, text: 'Interleaving mixes related topics to build discrimination.' },
    ],
  },
];

async function run() {
  // 1. chatRequestSchema learningMode defaults & validation
  await test('1. chatRequestSchema defaults learningMode to standard and validates allowed modes', () => {
    const base = {
      question: 'What is working memory?',
      documents: [SAMPLE_DOCS[0]],
    };

    const defaulted = chatRequestSchema.parse(base);
    assertEqual(defaulted.learningMode, 'standard', 'defaults to standard');

    for (const mode of LEARNING_MODES) {
      const parsed = chatRequestSchema.parse({ ...base, learningMode: mode });
      assertEqual(parsed.learningMode, mode, `accepts ${mode}`);
    }

    const invalid = chatRequestSchema.safeParse({ ...base, learningMode: 'debate' });
    assert(!invalid.success, 'rejects unsupported learning mode');
  });

  // 2. buildChatLearningModeInstruction
  await test('2. buildChatLearningModeInstruction returns empty for standard and distinct guidance for other modes', () => {
    const std = buildChatLearningModeInstruction('standard');
    const simple = buildChatLearningModeInstruction('explain-simply');
    const socratic = buildChatLearningModeInstruction('socratic');
    const exam = buildChatLearningModeInstruction('exam-prep');

    assertEqual(std, '', 'standard mode adds no override instruction');
    assert(simple.includes('EXPLAIN SIMPLY'), 'explain-simply instruction present');
    assert(socratic.includes('SOCRATIC TUTOR'), 'socratic instruction present');
    assert(
      socratic.toLowerCase().includes('question'),
      'socratic mode encourages guiding questions'
    );
    assert(exam.includes('EXAM PREPARATION'), 'exam-prep instruction present');
    assert(
      new Set([simple, socratic, exam]).size === 3,
      'non-standard mode instructions are distinct'
    );
  });

  // 3. Chat dedupe key distinguishes learningMode and coalesces identical requests
  await test('3. chat dedupe key distinguishes learningMode while coalescing identical requests', async () => {
    const docFingerprint = buildDocumentsFingerprint(SAMPLE_DOCS);
    const makePayload = (learningMode: string) => ({
      question: 'Explain active recall',
      responseStyle: 'balanced',
      learningMode,
      docIds: ['doc-1', 'doc-2'],
      docFingerprint,
      history: [{ role: 'user', content: 'Hi' }],
    });

    const keyStd = createDedupeKey('chat', makePayload('standard'));
    const keySocratic = createDedupeKey('chat', makePayload('socratic'));
    const keySimple = createDedupeKey('chat', makePayload('explain-simply'));
    const keyExam = createDedupeKey('chat', makePayload('exam-prep'));

    assert(
      new Set([keyStd, keySocratic, keySimple, keyExam]).size === 4,
      'each learningMode produces a distinct dedupe key'
    );

    const socraticPayload = makePayload('socratic');
    let executions = 0;
    const [r1, r2] = await Promise.all([
      runWithDedupe('chat', socraticPayload, async () => {
        executions += 1;
        await new Promise((resolve) => setTimeout(resolve, 15));
        return { mode: 'socratic', answer: 'What do you remember first?' };
      }),
      runWithDedupe('chat', socraticPayload, async () => {
        executions += 1;
        return { mode: 'socratic', answer: 'Duplicate call' };
      }),
    ]);

    assertEqual(executions, 1, 'identical in-flight chat requests coalesce');
    assertEqual(r1, r2, 'both callers receive the same response');
  });

  // 4. flashcardsRequestSchema validation
  await test('4. flashcardsRequestSchema defaults cardCount to 8 and enforces bounds 3..15', () => {
    const defaulted = flashcardsRequestSchema.parse({ documents: [SAMPLE_DOCS[0]] });
    assertEqual(defaulted.cardCount, 8, 'default cardCount is 8');

    const minOk = flashcardsRequestSchema.safeParse({
      documents: [SAMPLE_DOCS[0]],
      cardCount: 3,
    });
    const maxOk = flashcardsRequestSchema.safeParse({
      documents: [SAMPLE_DOCS[0]],
      cardCount: 15,
    });
    const tooFew = flashcardsRequestSchema.safeParse({
      documents: [SAMPLE_DOCS[0]],
      cardCount: 2,
    });
    const tooMany = flashcardsRequestSchema.safeParse({
      documents: [SAMPLE_DOCS[0]],
      cardCount: 16,
    });
    const noDocs = flashcardsRequestSchema.safeParse({ documents: [], cardCount: 5 });

    assert(minOk.success, 'allows 3 cards');
    assert(maxOk.success, 'allows 15 cards');
    assert(!tooFew.success, 'rejects 2 cards');
    assert(!tooMany.success, 'rejects 16 cards');
    assert(!noDocs.success, 'rejects empty documents list');
  });

  // 5. sanitizeFlashcards drops empties, clamps pages, resolves doc ID/title, and caps count
  await test('5. sanitizeFlashcards validates fields, clamps pages, resolves docs, and enforces maxCards', () => {
    const cleaned = sanitizeFlashcards(
      [
        {
          front: '  What is working memory?  ',
          back: '  Temporary storage for active tasks.  ',
          documentId: 'doc-1',
          sourceDocTitle: 'Wrong Title Override',
          sourcePage: 99, // exceeds doc-1 max page 3 -> clamped to 3
        },
        {
          front: '   ',
          back: 'Should be dropped because front is empty',
          documentId: 'doc-1',
          sourcePage: 1,
        },
        {
          front: 'Missing back?',
          back: '',
          documentId: 'doc-1',
          sourcePage: 1,
        },
        {
          front: 'What does interleaving do?',
          back: 'Mixes related topics to build discrimination.',
          sourceDocTitle: 'study strategy guide', // matched case-insensitively
          sourcePage: -4, // clamped to 1
        },
        {
          front: 'Extra card beyond maxCards',
          back: 'Should be dropped because maxCards is 2',
          documentId: 'doc-2',
          sourcePage: 2,
        },
      ],
      SAMPLE_DOCS,
      2
    );

    assertEqual(cleaned.length, 2, 'drops empty entries and stops at maxCards');
    assertEqual(cleaned[0].id, 'fc-1', 'assigns sequential id');
    assertEqual(cleaned[0].front, 'What is working memory?', 'trims front');
    assertEqual(cleaned[0].back, 'Temporary storage for active tasks.', 'trims back');
    assertEqual(cleaned[0].documentId, 'doc-1', 'preserves matched documentId');
    assertEqual(cleaned[0].sourceDocTitle, 'Memory Systems Notes', 'uses canonical doc title');
    assertEqual(cleaned[0].sourcePage, 3, 'clamps sourcePage down to document max page');

    assertEqual(cleaned[1].id, 'fc-2', 'second card id');
    assertEqual(cleaned[1].documentId, 'doc-2', 'resolves documentId by case-insensitive title');
    assertEqual(cleaned[1].sourcePage, 1, 'clamps negative sourcePage up to 1');
  });

  // 6. Backup compatibility with optional learningMode on ChatMessage
  await test('6. backupSchema remains backwards-compatible with ChatMessage learningMode', async () => {
    const snapshot: WorkspaceSnapshot = {
      documents: [],
      conversations: [
        {
          id: 'conv-1',
          title: 'Study Session',
          docIds: ['doc-1'],
          createdAt: '2026-12-27T10:00:00.000Z',
          updatedAt: '2026-12-27T10:05:00.000Z',
          messages: [
            {
              id: 'm1',
              role: 'user',
              content: 'Explain active recall',
              createdAt: '2026-12-27T10:00:00.000Z',
            },
            {
              id: 'm2',
              role: 'assistant',
              content: 'What happens when you test yourself before rereading?',
              createdAt: '2026-12-27T10:01:00.000Z',
              grounded: true,
              learningMode: 'socratic',
            },
            {
              id: 'm3',
              role: 'assistant',
              content: 'Legacy message without learningMode.',
              createdAt: '2026-12-27T10:02:00.000Z',
              grounded: true,
            },
          ],
        },
      ],
      insights: [],
      connections: [],
      quizzes: [],
    };

    const backup = await buildVersionedBackup(snapshot, DEFAULT_SETTINGS);
    const parsed = await parseAndValidateBackup(JSON.stringify(backup), {
      strictIntegrity: true,
      strictDuplicateIds: true,
    });

    assert(parsed.ok, 'v2 backup with optional learningMode passes strict validation');
    const msgs = parsed.backup.conversations[0].messages;
    assertEqual(msgs[1].learningMode, 'socratic', 'preserves learningMode across backup round-trip');
    assertEqual(msgs[2].learningMode, undefined, 'allows messages without learningMode');
  });

  console.log(`\nSprint feature tests: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    throw new Error(`${failed} test(s) failed`);
  }
}

void run().catch((err) => {
  console.error(err);
  const proc = (globalThis as { process?: { exitCode?: number } }).process;
  if (proc) proc.exitCode = 1;
});
