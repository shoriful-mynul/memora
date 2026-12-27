import type {
  ChatConversation,
  ConnectionsAnalysis,
  DocumentInsights,
  KnowledgeDocument,
  QuizRecord,
  WorkspaceSnapshot,
} from '../src/types';
import {
  analyzeDocumentImpact,
  detachDocumentReferences,
  purgeDocumentLinkedData,
} from '../src/lib/documentCleanup';
import {
  buildBoundedContext,
  buildDocumentsFingerprint,
  CONTEXT_LIMITS,
  dedupeCitations,
  dedupeDocuments,
  sampleEvenly,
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

function extractPageNumbers(contextText: string, docId?: string): number[] {
  const regex = /<<<DOCUMENT id="([^"]+)" title="[^"]*" page="(\d+)">>>/g;
  const pages: number[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(contextText)) !== null) {
    if (!docId || match[1] === docId) {
      pages.push(Number(match[2]));
    }
  }
  return pages;
}

function makeLongDoc(id: string, pageCount: number, charsPerPage = 240): ValidatedDoc {
  const pages = Array.from({ length: pageCount }, (_, i) => {
    const p = i + 1;
    const marker = `Section ${p} marker_${p}. `;
    const filler = `General analysis content for page ${p} covering concepts and examples. `;
    const raw = (marker + filler.repeat(12)).slice(0, charsPerPage);
    return { pageNumber: p, text: raw };
  });
  return { id, title: `Long Doc ${id}`, fileType: 'pdf', pages };
}

async function run() {
  // 1. dedupeDocuments
  await test('1. dedupeDocuments collapses duplicate docs, page numbers, and repeated page text', () => {
    const input: ValidatedDoc[] = [
      {
        id: 'd1',
        title: 'First Copy',
        fileType: 'pdf',
        pages: [
          { pageNumber: 3, text: 'Unique   page   three.' },
          { pageNumber: 1, text: 'Intro page content.' },
          { pageNumber: 2, text: '  intro page content.  ' }, // duplicate normalized text -> dropped
          { pageNumber: 1, text: 'Duplicate page number 1.' }, // duplicate pageNumber -> dropped
          { pageNumber: 4, text: '   ' }, // empty -> dropped
        ],
      },
      {
        id: 'd1',
        title: 'Second Duplicate Doc',
        fileType: 'pdf',
        pages: [{ pageNumber: 1, text: 'Should be ignored' }],
      },
      {
        id: 'd2',
        title: 'Empty Doc',
        fileType: 'txt',
        pages: [{ pageNumber: 1, text: '   ' }],
      },
    ];

    const deduped = dedupeDocuments(input);
    assertEqual(deduped.length, 1, 'only one unique non-empty doc remains');
    assertEqual(deduped[0].title, 'First Copy', 'keeps first document occurrence');
    assertEqual(
      deduped[0].pages.map((p) => p.pageNumber),
      [1, 3],
      'sorts ascending and drops duplicate page number, duplicate text, and empty page'
    );
  });

  // 2. dedupeCitations
  await test('2. dedupeCitations collapses repeated identical references while preserving distinct pages', () => {
    const citations = [
      { documentId: 'd1', documentTitle: 'A', pageNumber: 2, excerpt: 'Key quote here.', reason: 'R1' },
      { documentId: 'd1', documentTitle: 'A', pageNumber: 2, excerpt: '  key   quote here. ', reason: 'R2' },
      { documentId: 'd1', documentTitle: 'A', pageNumber: 5, excerpt: 'Key quote here.', reason: 'R3' },
      { documentId: 'd1', documentTitle: 'A', pageNumber: 2, excerpt: 'Different quote.', reason: 'R4' },
    ];
    const deduped = dedupeCitations(citations);
    assertEqual(deduped.length, 3, 'collapses exact normalized duplicate only');
    assertEqual(deduped.map((c) => c.reason), ['R1', 'R3', 'R4'], 'keeps first occurrence');
  });

  // 3. sampleEvenly
  await test('3. sampleEvenly handles short, boundary, single, and long lists deterministically', () => {
    assertEqual(sampleEvenly([], 10), [], 'empty list');
    assertEqual(sampleEvenly([1, 2, 3], 5), [1, 2, 3], 'short list preserved');
    assertEqual(sampleEvenly([1, 2, 3], 3), [1, 2, 3], 'exact boundary');
    assertEqual(sampleEvenly([10, 20, 30], 1), [10], 'single sample takes first');

    const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
    const sampled = sampleEvenly(hundred, 10);
    assertEqual(sampled.length, 10, 'returns exact requested count');
    assertEqual(sampled[0], 1, 'includes first item');
    assertEqual(sampled[sampled.length - 1], 100, 'includes last item');
    assertEqual(new Set(sampled).size, 10, 'zero duplicates');
    assertEqual(sampled, sampleEvenly(hundred, 10), 'deterministic');
    // Roughly evenly spaced (~11 pages apart)
    for (let i = 1; i < sampled.length; i += 1) {
      const gap = sampled[i] - sampled[i - 1];
      assert(gap >= 10 && gap <= 12, `spacing balanced (gap=${gap})`);
    }
  });

  // 4. Short doc preserved completely
  await test('4. buildBoundedContext preserves short documents without truncation', () => {
    const shortDoc = makeLongDoc('short', 4, 200);
    const res = buildBoundedContext([shortDoc], '', 10_000);
    assertEqual(res.truncated, false, 'not truncated');
    assertEqual(res.includedPages, 4, 'all 4 pages included');
    assertEqual(extractPageNumbers(res.contextText, 'short'), [1, 2, 3, 4], 'all page numbers intact');
  });

  // 5. Long 100-page document empty query — even full-length sampling
  await test('5. buildBoundedContext samples evenly across 100 pages on empty query (no early-page bias)', () => {
    const longDoc = makeLongDoc('book-100', 100, 200);
    const res = buildBoundedContext([longDoc], '', CONTEXT_LIMITS.maxTotalContextChars);
    const pages = extractPageNumbers(res.contextText, 'book-100');

    assertEqual(res.truncated, true, 'marks long sampled doc as truncated');
    assertEqual(pages.length, CONTEXT_LIMITS.maxPagesPerDocument, 'respects maxPagesPerDocument');
    assertEqual(pages[0], 1, 'includes page 1');
    assertEqual(pages[pages.length - 1], 100, 'includes page 100');
    assert(pages.some((p) => p >= 45 && p <= 55), 'includes middle section');
    assert(pages.some((p) => p >= 70 && p <= 85), 'includes late section');
    assertEqual(new Set(pages).size, pages.length, 'no duplicate pages');
  });

  // 6. Long 100-page document query matching late pages (> 40)
  await test('6. buildBoundedContext finds relevant late pages beyond page 40 when querying', () => {
    const longDoc = makeLongDoc('thesis', 100, 180);
    longDoc.pages[87].text = 'Page 88 discusses quantum_entanglement_bridge protocols in detail.';
    longDoc.pages[94].text = 'Page 95 concludes the quantum_entanglement_bridge benchmark analysis.';

    const res = buildBoundedContext([longDoc], 'quantum_entanglement_bridge benchmark', CONTEXT_LIMITS.maxTotalContextChars);
    const pages = extractPageNumbers(res.contextText, 'thesis');

    assert(pages.includes(88), 'includes matching page 88');
    assert(pages.includes(95), 'includes matching page 95');
    assert(res.contextText.includes('<<<DOCUMENT id="thesis" title="Long Doc thesis" page="88">>>'), 'accurate citation marker p.88');
    assert(res.contextText.includes('<<<DOCUMENT id="thesis" title="Long Doc thesis" page="95">>>'), 'accurate citation marker p.95');
    assertEqual(pages.length, CONTEXT_LIMITS.maxPagesPerDocument, 'fills remaining budget evenly up to limit');
  });

  // 7. Tight budget fair coverage (single long doc & multi-doc)
  await test('7. Tight character budget covers beginning/end/middle and represents every document fairly', () => {
    const bigSingle = makeLongDoc('single-big', 60, 1000);
    const tightSingle = buildBoundedContext([bigSingle], '', 3600);
    const singlePages = extractPageNumbers(tightSingle.contextText, 'single-big');
    assertEqual(tightSingle.truncated, true, 'single tight budget truncated');
    assert(singlePages.includes(1), 'includes beginning');
    assert(singlePages.includes(60), 'includes end');
    assert(singlePages.some((p) => p >= 25 && p <= 35), 'includes middle');

    const docA = makeLongDoc('doc-a', 20, 1200);
    const docB = makeLongDoc('doc-b', 20, 1200);
    const docC = makeLongDoc('doc-c', 20, 1200);
    const multi = buildBoundedContext([docA, docB, docC], '', 4500);
    assert(extractPageNumbers(multi.contextText, 'doc-a').length >= 1, 'doc-a represented');
    assert(extractPageNumbers(multi.contextText, 'doc-b').length >= 1, 'doc-b represented');
    assert(extractPageNumbers(multi.contextText, 'doc-c').length >= 1, 'doc-c represented');
  });

  // 8. Determinism across unordered input pages
  await test('8. buildBoundedContext is deterministic regardless of input page order', () => {
    const ordered = makeLongDoc('det', 80, 150);
    const shuffled: ValidatedDoc = {
      ...ordered,
      pages: [...ordered.pages].reverse(),
    };
    const r1 = buildBoundedContext([ordered], '', 5000);
    const r2 = buildBoundedContext([shuffled], '', 5000);
    assertEqual(r1.contextText, r2.contextText, 'identical output regardless of page ordering');
    assertEqual(r1.includedPages, r2.includedPages, 'identical page count');
  });

  // 9. Document fingerprint & canonical dedupe key behavior
  await test('9. buildDocumentsFingerprint is order-independent and detects edits on same doc ID', () => {
    const d1 = makeLongDoc('doc-1', 3, 120);
    const d2 = makeLongDoc('doc-2', 3, 120);
    const fpA = buildDocumentsFingerprint([d1, d2]);
    const fpB = buildDocumentsFingerprint([d2, d1, d1]);
    assertEqual(fpA, fpB, 'fingerprint ignores doc order and duplicate docs');

    const editedD1: ValidatedDoc = {
      ...d1,
      pages: d1.pages.map((p, i) => (i === 0 ? { ...p, text: `${p.text} EDITED` } : p)),
    };
    const fpEdited = buildDocumentsFingerprint([editedD1, d2]);
    assert(fpA !== fpEdited, 'fingerprint changes when document text changes');

    const k1 = createDedupeKey('chat', { a: 1, b: { x: 2, y: 3 } });
    const k2 = createDedupeKey('chat', { b: { y: 3, x: 2 }, a: 1 });
    assertEqual(k1, k2, 'canonical dedupe key is invariant to object key order');
  });

  // 10. runWithDedupe distinguishes different conversation histories with same historyCount
  await test('10. Chat dedupe separates different histories with same length and coalesces identical requests', async () => {
    const d1 = makeLongDoc('doc-chat', 2, 120);
    const fp = buildDocumentsFingerprint([d1]);

    const payloadA = {
      question: 'Summarize this',
      docIds: ['doc-chat'],
      docFingerprint: fp,
      responseStyle: 'balanced',
      history: [
        { role: 'user', content: 'Topic alpha' },
        { role: 'assistant', content: 'Alpha notes.' },
      ],
    };
    const payloadB = {
      question: 'Summarize this',
      docIds: ['doc-chat'],
      docFingerprint: fp,
      responseStyle: 'balanced',
      history: [
        { role: 'user', content: 'Topic beta' },
        { role: 'assistant', content: 'Beta notes.' },
      ],
    };

    assert(
      createDedupeKey('chat', payloadA) !== createDedupeKey('chat', payloadB),
      'different histories with identical length must have distinct dedupe keys'
    );

    let callCount = 0;
    const runSlow = (label: string) =>
      new Promise<string>((resolve) => {
        callCount += 1;
        setTimeout(() => resolve(label), 25);
      });

    const [resA1, resA2, resB] = await Promise.all([
      runWithDedupe('chat', payloadA, () => runSlow('answer-alpha')),
      runWithDedupe('chat', payloadA, () => runSlow('answer-alpha-duplicate')),
      runWithDedupe('chat', payloadB, () => runSlow('answer-beta')),
    ]);

    assertEqual(callCount, 2, 'coalesces identical A requests while running B separately');
    assertEqual(resA1, 'answer-alpha', 'first A caller gets alpha');
    assertEqual(resA2, 'answer-alpha', 'duplicate A caller shares alpha result');
    assertEqual(resB, 'answer-beta', 'B caller receives distinct beta result');
  });

  // 11. Library deletion impact preview + detach/purge semantics
  await test('11. Document deletion impact accurately feeds detach and purge confirmation flows', () => {
    const doc1: KnowledgeDocument = {
      id: 'd1',
      title: 'Doc One',
      fileName: 'd1.pdf',
      fileType: 'pdf',
      sizeBytes: 1000,
      wordCount: 100,
      pageCount: 2,
      pages: [{ pageNumber: 1, text: 'A' }, { pageNumber: 2, text: 'B' }],
      uploadedAt: '2026-12-20T00:00:00.000Z',
      isSample: false,
      category: 'Research',
      excerpt: 'A',
    };
    const doc2: KnowledgeDocument = { ...doc1, id: 'd2', title: 'Doc Two' };
    const conv: ChatConversation = {
      id: 'c1',
      title: 'Chat',
      docIds: ['d1'],
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          content: 'Answer',
          createdAt: '2026-12-20T01:00:00.000Z',
          citations: [{ documentId: 'd1', documentTitle: 'Doc One', pageNumber: 1, excerpt: 'A', reason: 'r' }],
        },
      ],
      createdAt: '2026-12-20T01:00:00.000Z',
      updatedAt: '2026-12-20T01:00:00.000Z',
    };
    const insight: DocumentInsights = {
      id: 'i1',
      scope: 'document',
      targetKey: 'doc:d1',
      targetTitle: 'Doc One',
      docIds: ['d1'],
      summary: 'S',
      keyTakeaways: [],
      importantConcepts: [],
      actionableInsights: [],
      terminology: [],
      model: 'gemini-3.5-flash-lite',
      generatedAt: '2026-12-20T02:00:00.000Z',
    };
    const conn: ConnectionsAnalysis = {
      id: 'cn1',
      docIds: ['d1', 'd2'],
      docTitles: ['Doc One', 'Doc Two'],
      overview: 'O',
      relatedConcepts: [],
      similarities: [],
      differences: [],
      topicConnections: [],
      contradictions: [],
      nodes: [
        { id: 'n1', label: 'Doc One', type: 'document', documentId: 'd1', summary: '' },
        { id: 'n2', label: 'Doc Two', type: 'document', documentId: 'd2', summary: '' },
      ],
      edges: [{ source: 'n1', target: 'n2', label: 'rel', kind: 'shared' }],
      model: 'gemini-3.5-flash-lite',
      generatedAt: '2026-12-20T03:00:00.000Z',
    };
    const quizCompleted: QuizRecord = {
      id: 'q1',
      title: 'Completed Quiz',
      docIds: ['d1'],
      docTitles: ['Doc One'],
      difficulty: 'intermediate',
      questions: [],
      answers: {},
      completed: true,
      score: 1,
      model: 'gemini-3.5-flash-lite',
      generatedAt: '2026-12-20T04:00:00.000Z',
      completedAt: '2026-12-20T04:05:00.000Z',
    };
    const quizOpen: QuizRecord = { ...quizCompleted, id: 'q2', title: 'Open Quiz', completed: false };

    const snap: WorkspaceSnapshot = {
      documents: [doc1, doc2],
      conversations: [conv],
      insights: [insight],
      connections: [conn],
      quizzes: [quizCompleted, quizOpen],
    };

    const impact = analyzeDocumentImpact('d1', snap);
    assertEqual(impact.conversationCount, 1, '1 linked chat');
    assertEqual(impact.singleDocInsightCount, 1, '1 single-doc insight');
    assertEqual(impact.connectionCount, 1, '1 connection');
    assertEqual(impact.connectionsDroppedOnDetach, 1, 'connection drops below 2 docs');
    assertEqual(impact.completedQuizCount, 1, '1 completed quiz');
    assertEqual(impact.incompleteQuizCount, 1, '1 incomplete quiz');

    const detach = detachDocumentReferences('d1', snap);
    assert(!detach.deletes.some((d) => d.storeName === 'conversations'), 'detach preserves chat');
    assert(!detach.deletes.some((d) => d.storeName === 'quizzes'), 'detach preserves both quizzes');
    assert(detach.deletes.some((d) => d.storeName === 'insights' && d.id === 'i1'), 'detach removes orphan insight');
    assert(detach.deletes.some((d) => d.storeName === 'connections' && d.id === 'cn1'), 'detach drops <2-doc connection');

    const purgeSafe = purgeDocumentLinkedData('d1', snap, { includeCompletedQuizzes: false });
    assert(purgeSafe.deletes.some((d) => d.storeName === 'conversations' && d.id === 'c1'), 'purge removes single-doc chat');
    assert(purgeSafe.deletes.some((d) => d.storeName === 'quizzes' && d.id === 'q2'), 'purge removes open quiz');
    assert(!purgeSafe.deletes.some((d) => d.storeName === 'quizzes' && d.id === 'q1'), 'purge protects completed quiz by default');

    const purgeAll = purgeDocumentLinkedData('d1', snap, { includeCompletedQuizzes: true });
    assert(purgeAll.deletes.some((d) => d.storeName === 'quizzes' && d.id === 'q1'), 'explicit opt-in purges completed quiz');
  });

  console.log(`\nCheckpoint 5 tests complete: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    throw new Error(`${failed} test(s) failed`);
  }
}

void run().catch((err) => {
  console.error(err);
  const proc = (globalThis as { process?: { exitCode?: number } }).process;
  if (proc) proc.exitCode = 1;
});
