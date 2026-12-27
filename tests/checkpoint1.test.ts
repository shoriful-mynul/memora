import type {
  AppSettings,
  ChatConversation,
  ConnectionsAnalysis,
  DeletionTombstone,
  DocumentInsights,
  KnowledgeDocument,
  QuizRecord,
  WorkspaceSnapshot,
} from '../src/types';
import {
  analyzeBackupMerge,
  buildMergePlan,
  buildVersionedBackup,
  canonicalStringify,
  parseAndValidateBackup,
  resolveSettingsForMerge,
} from '../src/lib/backupSchema';
import {
  analyzeDocumentImpact,
  detachDocumentReferences,
  purgeDocumentLinkedData,
} from '../src/lib/documentCleanup';
import {
  clearLegacyDataKeys,
  computeStoreManifest,
  estimateOtherLocalStorageUtf16Bytes,
  estimateSerializedUtf16Bytes,
  getStorageMeta,
  getTombstonesMap,
  hasLegacyDataKeys,
  probeBestEffortLocalStorageHeadroom,
  pruneTombstonesMap,
  restoreRawSnapshot,
  safeReadRawSnapshot,
  saveStorageMeta,
  saveTombstonesMap,
  STORAGE_KEYS,
  STORAGE_META_KEY,
} from '../src/lib/storage';

// ---------------------------------------------------------------------------
// Minimal dependency-free assertion runner (keeps tsconfig clean for Vite)
// ---------------------------------------------------------------------------
let passed = 0;
let failed = 0;

function assert(cond: unknown, msg: string): void {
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

// ---------------------------------------------------------------------------
// In-memory mock localStorage with optional quota failure injection
// ---------------------------------------------------------------------------
function installMockWindowStorage(opts: { failSetOnKey?: (k: string, v: string) => boolean } = {}) {
  const map = new Map<string, string>();
  const mockLocalStorage = {
    get length() {
      return map.size;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      if (opts.failSetOnKey?.(key, value)) {
        const err = new DOMException('Quota exceeded', 'QuotaExceededError');
        throw err;
      }
      map.set(key, String(value));
    },
    removeItem(key: string) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
  };
  (globalThis as unknown as { window: { localStorage: typeof mockLocalStorage } }).window = {
    localStorage: mockLocalStorage,
  };
  return mockLocalStorage;
}

// ---------------------------------------------------------------------------
// Sample Fixtures
// ---------------------------------------------------------------------------
function makeDoc(overrides: Partial<KnowledgeDocument> = {}): KnowledgeDocument {
  return {
    id: 'doc-1',
    title: 'Memory Systems',
    fileName: 'memory.txt',
    fileType: 'txt',
    sizeBytes: 120,
    wordCount: 20,
    pageCount: 1,
    pages: [{ pageNumber: 1, text: 'Working memory holds active concepts briefly.' }],
    uploadedAt: '2026-12-01T10:00:00.000Z',
    isSample: false,
    category: 'Research',
    excerpt: 'Working memory holds active concepts briefly.',
    rev: 2,
    gen: 'gen-doc-1',
    ...overrides,
  };
}

function makeConv(overrides: Partial<ChatConversation> = {}): ChatConversation {
  return {
    id: 'chat-1',
    title: 'Memory Q&A',
    docIds: ['doc-1'],
    messages: [
      {
        id: 'm-1',
        role: 'user',
        content: 'What is working memory?',
        createdAt: '2026-12-01T10:05:00.000Z',
      },
      {
        id: 'm-2',
        role: 'assistant',
        content: 'It holds active concepts briefly.',
        createdAt: '2026-12-01T10:05:05.000Z',
        citations: [
          {
            documentId: 'doc-1',
            documentTitle: 'Memory Systems',
            pageNumber: 1,
            excerpt: 'Working memory holds active concepts briefly.',
            reason: 'Directly defines working memory.',
          },
        ],
      },
    ],
    createdAt: '2026-12-01T10:05:00.000Z',
    updatedAt: '2026-12-01T10:05:05.000Z',
    rev: 1,
    gen: 'gen-chat-1',
    ...overrides,
  };
}

function makeInsight(overrides: Partial<DocumentInsights> = {}): DocumentInsights {
  return {
    id: 'ins-1',
    scope: 'document',
    targetKey: 'doc:doc-1',
    targetTitle: 'Memory Systems',
    docIds: ['doc-1'],
    summary: 'Concise summary.',
    keyTakeaways: ['Takeaway 1'],
    importantConcepts: [],
    actionableInsights: [],
    terminology: [],
    model: 'gemini-3.5-flash-lite',
    generatedAt: '2026-12-01T10:10:00.000Z',
    rev: 1,
    gen: 'gen-ins-1',
    ...overrides,
  };
}

function makeConn(overrides: Partial<ConnectionsAnalysis> = {}): ConnectionsAnalysis {
  return {
    id: 'conn-1',
    docIds: ['doc-1', 'doc-2'],
    docTitles: ['Memory Systems', 'Attention'],
    overview: 'Memory links to attention.',
    relatedConcepts: [],
    similarities: [],
    differences: [],
    topicConnections: [],
    contradictions: [],
    nodes: [
      { id: 'n-1', label: 'Memory Systems', type: 'document', documentId: 'doc-1', summary: 'Doc 1' },
      { id: 'n-2', label: 'Attention', type: 'document', documentId: 'doc-2', summary: 'Doc 2' },
    ],
    edges: [{ source: 'n-1', target: 'n-2', label: 'shares', kind: 'shared' }],
    model: 'gemini-3.5-flash-lite',
    generatedAt: '2026-12-01T10:12:00.000Z',
    rev: 1,
    gen: 'gen-conn-1',
    ...overrides,
  };
}

function makeQuiz(overrides: Partial<QuizRecord> = {}): QuizRecord {
  return {
    id: 'quiz-1',
    title: 'Memory Quiz',
    docIds: ['doc-1'],
    docTitles: ['Memory Systems'],
    difficulty: 'intermediate',
    questions: [
      {
        id: 'q-1',
        question: 'What holds active concepts?',
        options: ['Working memory', 'Disk', 'RAM', 'Cache'],
        correctIndex: 0,
        explanation: 'Working memory holds active concepts briefly.',
        sourceDocTitle: 'Memory Systems',
        sourcePage: 1,
      },
    ],
    answers: { 'q-1': 0 },
    completed: true,
    score: 1,
    model: 'gemini-3.5-flash-lite',
    generatedAt: '2026-12-01T10:15:00.000Z',
    completedAt: '2026-12-01T10:16:00.000Z',
    rev: 3,
    gen: 'gen-quiz-1',
    ...overrides,
  };
}

const settings: AppSettings = { theme: 'dark', responseStyle: 'balanced', sampleDismissed: false };

async function run() {
  // 1. Canonical stringify
  await test('canonicalStringify is key-order invariant', () => {
    const a = canonicalStringify({ z: 1, a: { d: 2, b: 3 } });
    const b = canonicalStringify({ a: { b: 3, d: 2 }, z: 1 });
    assertEqual(a, b, 'canonical outputs should match');
  });

  // 2. Versioned backup + integrity
  await test('buildVersionedBackup builds v2 with SHA-256 and validates cleanly', async () => {
    const snapshot: WorkspaceSnapshot = {
      documents: [makeDoc()],
      conversations: [makeConv()],
      insights: [makeInsight()],
      connections: [makeConn()],
      quizzes: [makeQuiz()],
    };
    const backup = await buildVersionedBackup(snapshot, settings, '2026-12-27T12:00:00.000Z');
    assertEqual(backup.version, 2, 'backup version must be 2');
    assert(backup.integrity?.algorithm === 'SHA-256', 'integrity must use SHA-256');
    assert(!('tombstones' in backup), 'backup must not export tombstones');

    const parsed = await parseAndValidateBackup(JSON.stringify(backup));
    assert(parsed.ok, 'valid v2 backup must pass validation');
    if (parsed.ok) {
      assertEqual(parsed.sourceVersion, 2, 'sourceVersion');
      assertEqual(parsed.upgradedFromV1, false, 'upgradedFromV1');
      assertEqual(parsed.integrity.status, 'valid', 'integrity must be valid');
      assertEqual(parsed.warnings.length, 0, 'no warnings for clean v2 backup');
    }
  });

  // 3. Tampered backup
  await test('parseAndValidateBackup flags tampered checksum', async () => {
    const backup = await buildVersionedBackup(
      { documents: [makeDoc()], conversations: [], insights: [], connections: [], quizzes: [] },
      settings
    );
    const tampered = { ...backup, documents: [{ ...backup.documents[0], title: 'Hacked!' }] };
    const parsed = await parseAndValidateBackup(JSON.stringify(tampered));
    assert(parsed.ok, 'tampered backup still parses for inspection');
    if (parsed.ok) {
      assertEqual(parsed.integrity.status, 'mismatch', 'must detect checksum mismatch');
      assert(parsed.warnings.length > 0, 'must emit warning on mismatch');
    }
  });

  // 4. Legacy v1 backup compatibility
  await test('parseAndValidateBackup accepts legacy v1 backup and upgrades to v2', async () => {
    const legacy = {
      version: 1,
      exportedAt: '2026-11-01T00:00:00.000Z',
      documents: [makeDoc({ rev: undefined, gen: undefined })],
      settings: { theme: 'light' },
    };
    const parsed = await parseAndValidateBackup(JSON.stringify(legacy));
    assert(parsed.ok, 'legacy v1 backup must succeed');
    if (parsed.ok) {
      assertEqual(parsed.sourceVersion, 1, 'sourceVersion should be 1');
      assertEqual(parsed.upgradedFromV1, true, 'upgradedFromV1 should be true');
      assertEqual(parsed.backup.version, 2, 'normalized version should be 2');
      assertEqual(parsed.backup.documents[0].rev, 1, 'missing rev normalized to 1');
      assertEqual(parsed.backup.quizzes.length, 0, 'missing optional arrays default to []');
      assertEqual(parsed.backup.settings.responseStyle, 'balanced', 'missing setting defaulted');
      assertEqual(parsed.integrity.status, 'absent', 'v1 checksum is absent');
    }
  });

  // 5. Reject future backup versions & malformed inputs
  await test('parseAndValidateBackup rejects version > 2 and malformed payloads', async () => {
    const future = await parseAndValidateBackup(JSON.stringify({ version: 99, documents: [] }));
    assert(!future.ok, 'version 99 must be rejected');

    const badJson = await parseAndValidateBackup('{not json');
    assert(!badJson.ok, 'invalid JSON must be rejected');

    const badShape = await parseAndValidateBackup(JSON.stringify({ version: 2, documents: [{ id: '' }] }));
    assert(!badShape.ok, 'invalid doc shape must be rejected');
  });

  // 6. Duplicate ID deduplication
  await test('parseAndValidateBackup deduplicates duplicate IDs with warning', async () => {
    const dup = {
      version: 1,
      documents: [makeDoc({ id: 'd-dup', title: 'First' }), makeDoc({ id: 'd-dup', title: 'Second' })],
    };
    const parsed = await parseAndValidateBackup(JSON.stringify(dup));
    assert(parsed.ok, 'should normalize duplicate IDs');
    if (parsed.ok) {
      assertEqual(parsed.backup.documents.length, 1, 'one doc retained');
      assert(parsed.warnings.some((w) => w.includes('duplicate')), 'warning emitted');
    }
  });

  // 7. Non-destructive Merge analysis & planning
  await test('Merge keeps newer local live record and skips local tombstones by default', async () => {
    const local: WorkspaceSnapshot = {
      documents: [
        makeDoc({ id: 'doc-live', rev: 5, gen: 'g-live', title: 'Newer Local', uploadedAt: '2026-12-20T00:00:00.000Z' }),
        makeDoc({ id: 'doc-same', rev: 4, gen: 'g-same', title: 'Identical Doc' }),
      ],
      conversations: [],
      insights: [],
      connections: [],
      quizzes: [],
    };
    const tombstones: Record<string, DeletionTombstone> = {
      'quizzes:quiz-deleted': {
        key: 'quizzes:quiz-deleted',
        storeName: 'quizzes',
        id: 'quiz-deleted',
        deletedRev: 4,
        deletedAt: '2026-12-19T00:00:00.000Z',
      },
    };
    const incoming = await buildVersionedBackup(
      {
        documents: [
          makeDoc({ id: 'doc-live', rev: 2, gen: 'g-old', title: 'Older Backup', uploadedAt: '2026-12-01T00:00:00.000Z' }),
          makeDoc({ id: 'doc-same', rev: 1, gen: 'g-other', title: 'Identical Doc' }),
          makeDoc({ id: 'doc-new', rev: 3, gen: 'g-inc', title: 'Brand New' }),
        ],
        conversations: [],
        insights: [],
        connections: [],
        quizzes: [makeQuiz({ id: 'quiz-deleted', rev: 3 })],
      },
      { theme: 'light', responseStyle: 'concise', sampleDismissed: false }
    );

    const analysis = analyzeBackupMerge(incoming, local, tombstones);
    assertEqual(analysis.totals.toAdd, 1, '1 brand new doc');
    assertEqual(analysis.totals.identical, 1, '1 identical doc ignoring rev/gen');
    assertEqual(analysis.totals.liveConflicts, 1, '1 live conflict');
    assertEqual(analysis.liveConflicts[0].direction, 'incoming-older', 'detected incoming older');
    assertEqual(analysis.totals.tombstoneConflicts, 1, '1 tombstone conflict');

    // Default plan: strictly non-destructive
    const defaultPlan = buildMergePlan(analysis, settings, incoming);
    assertEqual(defaultPlan.operations.length, 1, 'only new doc added by default');
    assertEqual(defaultPlan.operations[0].record.id, 'doc-new', 'new doc ID preserved');
    assertEqual(defaultPlan.operations[0].record.rev, 1, 'new doc starts at rev 1');
    assertEqual(defaultPlan.overwrittenCount, 0, 'zero overwrites by default');
    assertEqual(defaultPlan.restoredCount, 0, 'zero tombstone restores by default');
    assertEqual(defaultPlan.skippedCount, 3, 'identical + live conflict + tombstone skipped');

    // Explicit opt-ins: overwrite-local & restore-exact-id
    const optedPlan = buildMergePlan(analysis, settings, incoming, {
      live: { 'documents:doc-live': 'overwrite-local' },
      tombstones: { 'quizzes:quiz-deleted': 'restore-exact-id' },
    });
    const overwriteOp = optedPlan.operations.find((op) => op.record.id === 'doc-live');
    assert(overwriteOp && overwriteOp.mode === 'update', 'overwrite uses update mode');
    assertEqual(overwriteOp?.expectedRev, 5, 'overwrite checks local rev 5');
    assertEqual(overwriteOp?.expectedGen, 'g-live', 'overwrite checks local gen');
    assertEqual(overwriteOp?.record.rev, 6, 'overwrite increments rev to 6');
    assertEqual(overwriteOp?.record.gen, 'g-live', 'overwrite retains live gen');

    const restoreOp = optedPlan.operations.find((op) => op.record.id === 'quiz-deleted');
    assert(restoreOp && restoreOp.allowRecreateDeleted === true, 'restore flags allowRecreateDeleted');
    assertEqual(restoreOp?.record.rev, 5, 'restore uses monotonic deletedRev + 1');
    assertEqual(restoreOp?.tombstoneKeyToRemove, 'quizzes:quiz-deleted', 'removes tombstone key');

    // Restore as copy uses fresh ID
    const copyPlan = buildMergePlan(analysis, settings, incoming, {
      live: { 'documents:doc-live': 'import-as-copy' },
      tombstones: { 'quizzes:quiz-deleted': 'restore-as-copy' },
    });
    const copiedDoc = copyPlan.operations.find((op) => op.storeName === 'documents' && op.record.title === 'Older Backup');
    assert(copiedDoc && copiedDoc.record.id !== 'doc-live', 'copy uses new ID');
    assertEqual(copiedDoc?.record.rev, 1, 'copy starts at rev 1');

    // Settings merge rule
    const keptSettings = resolveSettingsForMerge(
      { theme: 'dark', responseStyle: 'detailed', sampleDismissed: true },
      incoming
    );
    assertEqual(keptSettings.theme, 'dark', 'theme preserved on merge');
    assertEqual(keptSettings.responseStyle, 'detailed', 'responseStyle preserved on merge');
    assertEqual(keptSettings.sampleDismissed, false, 'sampleDismissed cleared for non-sample incoming docs');
  });

  // 8. Document cleanup: detach preserves learning history
  await test('detachDocumentReferences preserves completed quizzes and citations', () => {
    const state: WorkspaceSnapshot = {
      documents: [makeDoc({ id: 'doc-1', title: 'Memory Systems' }), makeDoc({ id: 'doc-2', title: 'Attention' })],
      conversations: [makeConv({ id: 'chat-1', docIds: ['doc-1'] })],
      insights: [
        makeInsight({ id: 'ins-single', docIds: ['doc-1'] }),
        makeInsight({ id: 'ins-multi', scope: 'workspace', docIds: ['doc-1', 'doc-2'] }),
      ],
      connections: [
        makeConn({ id: 'conn-2doc', docIds: ['doc-1', 'doc-2'] }),
        makeConn({
          id: 'conn-3doc',
          docIds: ['doc-1', 'doc-2', 'doc-3'],
          docTitles: ['Memory Systems', 'Attention', 'Graphs'],
          nodes: [
            { id: 'n-1', label: 'Memory Systems', type: 'document', documentId: 'doc-1', summary: '' },
            { id: 'n-2', label: 'Attention', type: 'document', documentId: 'doc-2', summary: '' },
            { id: 'n-3', label: 'Graphs', type: 'document', documentId: 'doc-3', summary: '' },
          ],
          edges: [
            { source: 'n-1', target: 'n-2', label: 'a', kind: 'shared' },
            { source: 'n-2', target: 'n-3', label: 'b', kind: 'extends' },
          ],
        }),
      ],
      quizzes: [makeQuiz({ id: 'quiz-done', docIds: ['doc-1'], completed: true, score: 1 })],
    };

    const impact = analyzeDocumentImpact('doc-1', state);
    assertEqual(impact.completedQuizCount, 1, 'impact counts completed quiz');
    assertEqual(impact.connectionsDroppedOnDetach, 1, '2-doc connection drops on detach');
    assertEqual(impact.singleDocInsightCount, 1, '1 single-doc insight');

    const detach = detachDocumentReferences('doc-1', state);
    const deletedIds = detach.deletes.map((d) => `${d.storeName}:${d.id}`);
    assert(deletedIds.includes('documents:doc-1'), 'doc deleted');
    assert(deletedIds.includes('insights:ins-single'), 'single-doc insight removed');
    assert(deletedIds.includes('connections:conn-2doc'), '2-doc connection dropped');
    assert(!deletedIds.includes('connections:conn-3doc'), '3-doc connection kept');
    assert(!deletedIds.includes('conversations:chat-1'), 'conversation preserved');
    assert(!deletedIds.includes('quizzes:quiz-done'), 'completed quiz preserved');

    const updatedConv = detach.updates.find((u) => u.storeName === 'conversations')?.record as ChatConversation;
    assertEqual(updatedConv.docIds, [], 'docId detached from active scope');
    assertEqual(updatedConv.messages[1].citations?.length, 1, 'historical citation preserved');

    const updatedConn = detach.updates.find((u) => u.storeName === 'connections')?.record as ConnectionsAnalysis;
    assertEqual(updatedConn.docIds, ['doc-2', 'doc-3'], 'remaining docIds kept');
    assertEqual(updatedConn.edges.length, 1, 'incident edge removed cleanly');

    // Purge still protects completed quizzes by default
    const purgeSafe = purgeDocumentLinkedData('doc-1', state);
    assert(!purgeSafe.deletes.some((d) => d.id === 'quiz-done'), 'purge protects completed quiz by default');
    const purgeForce = purgeDocumentLinkedData('doc-1', state, { includeCompletedQuizzes: true });
    assert(purgeForce.deletes.some((d) => d.id === 'quiz-done'), 'explicit opt-in deletes completed quiz');
  });

  // 9. Storage meta, tombstones, snapshots, capacity helpers, manifest
  await test('storage helpers manage meta, tombstones, rollback snapshot, and headroom probe safely', async () => {
    const ls = installMockWindowStorage();
    ls.setItem('other_app_key', '12345');
    ls.setItem(STORAGE_KEYS.documents, JSON.stringify([makeDoc()]));
    assert(hasLegacyDataKeys(), 'detects legacy key');

    const savedMeta = saveStorageMeta({
      schemaVersion: 2,
      activeBackend: 'indexeddb',
      workspaceEpoch: 3,
      idbRevision: 9,
      fallbackRevision: 0,
      fallbackPendingSync: false,
      v1BackupRetained: true,
      v1SnapshotAt: '2026-12-27T00:00:00.000Z',
    });
    assert(savedMeta.ok, 'meta saved and verified');
    assertEqual(getStorageMeta().workspaceEpoch, 3, 'meta round-trip epoch');

    const otherBytes = estimateOtherLocalStorageUtf16Bytes();
    assertEqual(otherBytes, ('other_app_key'.length + '12345'.length) * 2, 'counts only non-Memora keys');
    assert(estimateSerializedUtf16Bytes({ a: 'bc' }) === 6, 'UTF-16 byte estimate');

    const probeOk = probeBestEffortLocalStorageHeadroom(2048);
    assert(probeOk.ok, 'probe passes in mock');
    assertEqual(ls.getItem('memora_quota_probe_tmp'), null, 'probe key cleaned up');

    // Snapshot & restore
    const snap = safeReadRawSnapshot([STORAGE_KEYS.documents, STORAGE_META_KEY]);
    ls.setItem(STORAGE_KEYS.documents, 'corrupted');
    const restored = restoreRawSnapshot(snap);
    assert(restored.ok && restored.failedKeys.length === 0, 'snapshot restored cleanly');
    assert(ls.getItem(STORAGE_KEYS.documents)?.includes('doc-1'), 'original doc restored');

    // Tombstone pruning
    const many: Record<string, DeletionTombstone> = {};
    for (let i = 0; i < 6; i += 1) {
      many[`quizzes:q-${i}`] = {
        key: `quizzes:q-${i}`,
        storeName: 'quizzes',
        id: `q-${i}`,
        deletedRev: 2,
        deletedAt: new Date(Date.UTC(2026, 11, i + 1)).toISOString(),
      };
    }
    const pruned = pruneTombstonesMap(many, 3);
    assertEqual(Object.keys(pruned).sort(), ['quizzes:q-3', 'quizzes:q-4', 'quizzes:q-5'], 'keeps newest 3');
    saveTombstonesMap(pruned);
    assertEqual(Object.keys(getTombstonesMap()).length, 3, 'tombstones round-trip');

    // clearLegacyDataKeys keeps settings and meta intact
    ls.setItem(STORAGE_KEYS.settings, JSON.stringify(settings));
    clearLegacyDataKeys();
    assert(!hasLegacyDataKeys(), 'legacy data keys cleared');
    assert(ls.getItem(STORAGE_KEYS.settings) !== null, 'settings untouched');
    assert(ls.getItem(STORAGE_META_KEY) !== null, 'meta untouched');

    // Manifest order invariance & empty store
    const m1 = await computeStoreManifest('documents', [makeDoc({ id: 'a' }), makeDoc({ id: 'b' })]);
    const m2 = await computeStoreManifest('documents', [makeDoc({ id: 'b' }), makeDoc({ id: 'a' })]);
    assertEqual(m1.fingerprint, m2.fingerprint, 'manifest fingerprint is order-invariant');
    const mEmpty = await computeStoreManifest('quizzes', []);
    assertEqual(mEmpty.count, 0, 'empty manifest count is 0');
    assertEqual(mEmpty.ids, [], 'empty manifest ids empty');

    // Simulated quota error on probe + restoreRawSnapshot
    const failLs = installMockWindowStorage({ failSetOnKey: (k) => k === 'memora_quota_probe_tmp' });
    const probeFail = probeBestEffortLocalStorageHeadroom(2048);
    assert(!probeFail.ok, 'probe reports failure on quota error');
    assertEqual(failLs.getItem('memora_quota_probe_tmp'), null, 'probe still clean after failure');

    installMockWindowStorage({ failSetOnKey: (k) => k === STORAGE_KEYS.documents });
    const partialRestore = restoreRawSnapshot({ [STORAGE_KEYS.documents]: 'prev' });
    assert(!partialRestore.ok, 'detects failed rollback');
    assertEqual(partialRestore.failedKeys, [STORAGE_KEYS.documents], 'reports exact failed key');
  });

  console.log(`\nCheckpoint 1 tests complete: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    throw new Error(`${failed} test(s) failed`);
  }
}

void run().catch((err) => {
  console.error(err);
  const proc = (globalThis as { process?: { exitCode?: number } }).process;
  if (proc) proc.exitCode = 1;
});
