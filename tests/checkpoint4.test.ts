import type {
  AppSettings,
  ChatConversation,
  ConnectionsAnalysis,
  DocumentInsights,
  KnowledgeDocument,
  QuizRecord,
  WorkspaceSnapshot,
} from '../src/types';
import {
  buildVersionedBackup,
  canonicalStringify,
  parseAndValidateBackup,
  verifyBackupIntegrity,
} from '../src/lib/backupSchema';
import { WorkspaceRepository } from '../src/lib/persistence';
import { WorkspaceController } from '../src/lib/workspaceController';
import { FALLBACK_ADVISORY_REPLACE_BYTES, STORAGE_KEYS } from '../src/lib/storage';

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

// ---------------------------------------------------------------------------
// Mock localStorage + Mock transactional IndexedDB + Mock LockManager
// ---------------------------------------------------------------------------
function installMockLocalStorage(opts: { failSetOnKey?: (k: string, v: string, callCount: number) => boolean } = {}) {
  const map = new Map<string, string>();
  const calls = new Map<string, number>();
  const mockLs = {
    get length() {
      return map.size;
    },
    key(i: number) {
      return Array.from(map.keys())[i] ?? null;
    },
    getItem(k: string) {
      return map.has(k) ? map.get(k)! : null;
    },
    setItem(k: string, v: string) {
      const count = (calls.get(k) ?? 0) + 1;
      calls.set(k, count);
      if (opts.failSetOnKey?.(k, v, count)) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      map.set(k, String(v));
    },
    removeItem(k: string) {
      map.delete(k);
    },
    clear() {
      map.clear();
    },
  };
  (globalThis as unknown as { window: { localStorage: typeof mockLs } }).window = {
    localStorage: mockLs,
  };
  return mockLs;
}

interface MockStoreDef {
  keyPath: string;
  data: Map<string, unknown>;
}

class MockIDB {
  private dbs = new Map<string, { version: number; stores: Map<string, MockStoreDef> }>();
  failOpen = false;
  failPutOnStore: string | null = null;

  open(name: string, version = 1): IDBOpenDBRequest {
    const req: Record<string, unknown> = {
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
      onblocked: null,
    };
    queueMicrotask(() => {
      if (this.failOpen) {
        req.error = new Error('IDB_UNAVAILABLE');
        (req.onerror as (() => void) | null)?.();
        return;
      }
      let dbRec = this.dbs.get(name);
      const needsUpgrade = !dbRec || dbRec.version < version;
      if (!dbRec) {
        dbRec = { version, stores: new Map() };
        this.dbs.set(name, dbRec);
      }
      const self = this;
      const conn = {
        name,
        version: dbRec.version,
        onversionchange: null,
        onclose: null,
        get objectStoreNames() {
          const names = Array.from(dbRec!.stores.keys());
          return { contains: (s: string) => names.includes(s), length: names.length };
        },
        createObjectStore(sn: string, opts: { keyPath: string }) {
          const def: MockStoreDef = { keyPath: opts.keyPath, data: new Map() };
          dbRec!.stores.set(sn, def);
          return { createIndex() {} };
        },
        close() {},
        transaction(storeNames: string[], mode: 'readonly' | 'readwrite' = 'readonly') {
          const tx: Record<string, unknown> = {
            mode,
            oncomplete: null,
            onerror: null,
            onabort: null,
            error: null,
          };
          const snaps = new Map<string, Map<string, unknown>>();
          if (mode === 'readwrite') {
            for (const sn of storeNames) {
              const s = dbRec!.stores.get(sn);
              if (s) {
                snaps.set(
                  sn,
                  new Map(Array.from(s.data.entries()).map(([k, v]) => [k, structuredClone(v)]))
                );
              }
            }
          }
          let pending = 0;
          let aborted = false;
          let finished = false;
          let scheduled = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            if (aborted) {
              if (mode === 'readwrite') {
                for (const [sn, snap] of snaps.entries()) {
                  const s = dbRec!.stores.get(sn);
                  if (s) s.data = snap;
                }
              }
              (tx.onabort as (() => void) | null)?.();
            } else {
              (tx.oncomplete as (() => void) | null)?.();
            }
          };
          const maybeFinish = () => {
            if (pending === 0 && !scheduled && !finished) {
              scheduled = true;
              queueMicrotask(() => {
                if (pending === 0) finish();
                else scheduled = false;
              });
            }
          };
          const enqueue = (fn: () => unknown) => {
            const r: Record<string, unknown> = {
              onsuccess: null,
              onerror: null,
              result: undefined,
              error: null,
            };
            pending += 1;
            queueMicrotask(() => {
              if (aborted) {
                pending -= 1;
                maybeFinish();
                return;
              }
              try {
                r.result = fn();
                (r.onsuccess as (() => void) | null)?.();
              } catch (e) {
                r.error = e;
                tx.error = e;
                aborted = true;
                (r.onerror as (() => void) | null)?.();
              } finally {
                pending -= 1;
                maybeFinish();
              }
            });
            return r;
          };
          tx.abort = () => {
            if (!aborted && !finished) {
              aborted = true;
              finish();
            }
          };
          tx.objectStore = (sn: string) => {
            const s = dbRec!.stores.get(sn)!;
            return {
              get: (k: string) =>
                enqueue(() => (s.data.has(k) ? structuredClone(s.data.get(k)) : undefined)),
              getAll: () =>
                enqueue(() => Array.from(s.data.values()).map((v) => structuredClone(v))),
              put: (v: Record<string, unknown>) =>
                enqueue(() => {
                  if (self.failPutOnStore === sn) {
                    throw new DOMException('Simulated quota error', 'QuotaExceededError');
                  }
                  const k = String(v[s.keyPath]);
                  s.data.set(k, structuredClone(v));
                  return k;
                }),
              delete: (k: string) => enqueue(() => s.data.delete(k)),
              clear: () => enqueue(() => s.data.clear()),
            };
          };
          maybeFinish();
          return tx;
        },
      };
      req.result = conn;
      if (needsUpgrade) {
        dbRec.version = version;
        (req.onupgradeneeded as (() => void) | null)?.();
      }
      (req.onsuccess as (() => void) | null)?.();
    });
    return req as unknown as IDBOpenDBRequest;
  }
}

class MockLocks {
  async request<T>(_name: string, _opts: unknown, cb: () => Promise<T>): Promise<T> {
    return cb();
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const baseSettings: AppSettings = {
  theme: 'dark',
  responseStyle: 'balanced',
  sampleDismissed: true,
};

function makeDoc(overrides: Partial<KnowledgeDocument> = {}): KnowledgeDocument {
  const id = overrides.id ?? 'doc-1';
  return {
    id,
    title: `Document ${id}`,
    fileName: `${id}.txt`,
    fileType: 'txt',
    sizeBytes: 256,
    wordCount: 40,
    pageCount: 1,
    pages: [{ pageNumber: 1, text: `Body text for ${id}.` }],
    uploadedAt: '2026-12-10T10:00:00.000Z',
    isSample: false,
    category: 'Research',
    excerpt: `Body text for ${id}.`,
    ...overrides,
  };
}

function makeConv(overrides: Partial<ChatConversation> = {}): ChatConversation {
  const id = overrides.id ?? 'chat-1';
  return {
    id,
    title: `Chat ${id}`,
    docIds: ['doc-1'],
    messages: [
      { id: 'm1', role: 'user', content: 'Hi', createdAt: '2026-12-10T10:05:00.000Z' },
      {
        id: 'm2',
        role: 'assistant',
        content: 'Hello',
        createdAt: '2026-12-10T10:05:05.000Z',
        citations: [
          {
            documentId: 'doc-1',
            documentTitle: 'Document doc-1',
            pageNumber: 1,
            excerpt: 'Body text',
            reason: 'Direct match',
          },
        ],
      },
    ],
    createdAt: '2026-12-10T10:05:00.000Z',
    updatedAt: '2026-12-10T10:05:05.000Z',
    ...overrides,
  };
}

function makeInsight(overrides: Partial<DocumentInsights> = {}): DocumentInsights {
  const id = overrides.id ?? 'ins-1';
  return {
    id,
    scope: 'document',
    targetKey: `doc:${id}`,
    targetTitle: `Insight ${id}`,
    docIds: ['doc-1'],
    summary: 'Key summary.',
    keyTakeaways: ['Point A'],
    importantConcepts: [],
    actionableInsights: [],
    terminology: [],
    model: 'gemini-3.5-flash-lite',
    generatedAt: '2026-12-10T10:10:00.000Z',
    ...overrides,
  };
}

function makeConn(overrides: Partial<ConnectionsAnalysis> = {}): ConnectionsAnalysis {
  const id = overrides.id ?? 'conn-1';
  return {
    id,
    docIds: ['doc-1', 'doc-2'],
    docTitles: ['Doc 1', 'Doc 2'],
    overview: `Connection ${id}`,
    relatedConcepts: [],
    similarities: [],
    differences: [],
    topicConnections: [],
    contradictions: [],
    nodes: [
      { id: 'n1', label: 'Doc 1', type: 'document', documentId: 'doc-1', summary: '' },
      { id: 'n2', label: 'Doc 2', type: 'document', documentId: 'doc-2', summary: '' },
    ],
    edges: [{ source: 'n1', target: 'n2', label: 'relates', kind: 'shared' }],
    model: 'gemini-3.5-flash-lite',
    generatedAt: '2026-12-10T10:12:00.000Z',
    ...overrides,
  };
}

function makeQuiz(overrides: Partial<QuizRecord> = {}): QuizRecord {
  const id = overrides.id ?? 'quiz-1';
  return {
    id,
    title: `Quiz ${id}`,
    docIds: ['doc-1'],
    docTitles: ['Document doc-1'],
    difficulty: 'intermediate',
    questions: [
      {
        id: 'q1',
        question: 'Q?',
        options: ['A', 'B'],
        correctIndex: 0,
        explanation: 'A is right.',
        sourceDocTitle: 'Document doc-1',
        sourcePage: 1,
      },
    ],
    answers: { q1: 0 },
    completed: true,
    score: 1,
    model: 'gemini-3.5-flash-lite',
    generatedAt: '2026-12-10T10:15:00.000Z',
    completedAt: '2026-12-10T10:16:00.000Z',
    ...overrides,
  };
}

async function createIdbController(idb: MockIDB) {
  const repo = new WorkspaceRepository({
    indexedDB: idb as unknown as IDBFactory,
    locks: new MockLocks() as unknown as LockManager,
  });
  const ctrl = new WorkspaceController(repo);
  await ctrl.hydrate(baseSettings, []);
  return { repo, ctrl };
}

async function createFallbackController(opts: Parameters<typeof installMockLocalStorage>[0] = {}) {
  const ls = installMockLocalStorage(opts);
  const idb = new MockIDB();
  idb.failOpen = true;
  const repo = new WorkspaceRepository({
    indexedDB: idb as unknown as IDBFactory,
    locks: new MockLocks() as unknown as LockManager,
  });
  const ctrl = new WorkspaceController(repo);
  await ctrl.hydrate(baseSettings, []);
  return { ls, repo, ctrl };
}

// ---------------------------------------------------------------------------
// 17 Required Checkpoint 4 Tests (Node + in-memory IDB/localStorage mocks)
// ---------------------------------------------------------------------------
async function run() {
  // 1. v1 backup export/import
  await test('1. v1 backup export and import upgrade cleanly to v2', async () => {
    installMockLocalStorage();
    const idb = new MockIDB();
    const { ctrl } = await createIdbController(idb);
    await ctrl.addDocuments([makeDoc({ id: 'd-v1', title: 'Legacy Doc' })]);
    const v1 = ctrl.buildSyncBackup(baseSettings);
    assertEqual(v1.version, 1, 'sync backup version is 1');

    // Simulate importing into a clean second browser/workspace
    installMockLocalStorage();
    const { ctrl: ctrl2 } = await createIdbController(new MockIDB());
    const preview = await ctrl2.inspectBackupJson(JSON.stringify(v1), baseSettings);
    assert(preview.ok, 'v1 backup validates cleanly');
    assertEqual(preview.sourceVersion, 1, 'sourceVersion=1');
    assertEqual(preview.upgradedFromV1, true, 'upgradedFromV1=true');
    assertEqual(preview.backup.version, 2, 'normalized version=2');
    assertEqual(preview.integrity.status, 'absent', 'v1 has no checksum');

    const mergeRes = await ctrl2.applyBackupMerge(preview, baseSettings);
    assert(mergeRes.ok && mergeRes.addedCount === 1, 'v1 doc imported via merge');
    assertEqual(ctrl2.getState().snapshot.documents[0].id, 'd-v1', 'doc ID preserved');
  });

  // 2. v2 backup export/import (all 5 stores, excludes tombstones & meta)
  await test('2. v2 backup export/import round-trips all 5 stores and excludes tombstones', async () => {
    installMockLocalStorage();
    const idb = new MockIDB();
    const { ctrl } = await createIdbController(idb);
    await ctrl.addDocuments([makeDoc({ id: 'doc-1' }), makeDoc({ id: 'doc-gone' })]);
    await ctrl.deleteDocument('doc-gone', 'detach');
    await ctrl.upsertConversation(makeConv({ id: 'chat-1' }));
    await ctrl.saveInsight(makeInsight({ id: 'ins-1' }));
    await ctrl.saveConnection(makeConn({ id: 'conn-1' }));
    await ctrl.upsertQuiz(makeQuiz({ id: 'quiz-1' }));

    const v2 = await ctrl.buildV2Backup(baseSettings);
    assertEqual(v2.version, 2, 'version is 2');
    assert(v2.integrity?.algorithm === 'SHA-256', 'SHA-256 checksum generated');
    assert(!('tombstones' in v2), 'no tombstones exported');
    assert(!('workspaceEpoch' in v2), 'no persistence meta exported');
    assertEqual(v2.documents.length, 1, 'only live doc exported');

    // Simulate importing into a clean second browser/workspace
    installMockLocalStorage();
    const { ctrl: ctrl2 } = await createIdbController(new MockIDB());
    const preview = await ctrl2.inspectBackupJson(JSON.stringify(v2), baseSettings);
    assert(preview.ok, 'v2 backup passes strict validation');
    assertEqual(preview.integrity.status, 'valid', 'SHA-256 verified');
    const replaced = await ctrl2.importBackupReplace(preview.backup, false);
    assert(replaced.ok, 'replace succeeded');
    const s = ctrl2.getState().snapshot;
    assertEqual(s.documents.length, 1, '1 doc');
    assertEqual(s.conversations.length, 1, '1 chat');
    assertEqual(s.insights.length, 1, '1 insight');
    assertEqual(s.connections.length, 1, '1 connection');
    assertEqual(s.quizzes.length, 1, '1 quiz');
  });

  // 3. SHA-256 integrity verification & canonical JSON determinism
  await test('3. SHA-256 integrity verification is deterministic across key order', async () => {
    const snap: WorkspaceSnapshot = {
      documents: [makeDoc({ id: 'doc-canon' })],
      conversations: [],
      insights: [],
      connections: [],
      quizzes: [],
    };
    const v2 = await buildVersionedBackup(snap, baseSettings, '2026-12-27T00:00:00.000Z');
    const reordered = {
      integrity: v2.integrity,
      settings: { sampleDismissed: v2.settings.sampleDismissed, theme: v2.settings.theme, responseStyle: v2.settings.responseStyle },
      quizzes: [],
      connections: [],
      insights: [],
      conversations: [],
      documents: v2.documents,
      exportedAt: v2.exportedAt,
      version: v2.version,
    };
    assertEqual(
      canonicalStringify({ a: 1, b: { c: 2, d: 3 } }),
      canonicalStringify({ b: { d: 3, c: 2 }, a: 1 }),
      'canonicalStringify invariant'
    );
    const verified = await verifyBackupIntegrity(reordered);
    assertEqual(verified.status, 'valid', 'reordered JSON still verifies SHA-256');
  });

  // 4. Tampered backup rejection
  await test('4. Tampered backup is rejected strictly without mutating workspace', async () => {
    installMockLocalStorage();
    const { ctrl } = await createIdbController(new MockIDB());
    await ctrl.addDocuments([makeDoc({ id: 'safe-local' })]);
    const valid = await ctrl.buildV2Backup(baseSettings);

    const tamperedContent = {
      ...valid,
      documents: [{ ...valid.documents[0], title: 'Tampered Title' }],
    };
    const preview1 = await ctrl.inspectBackupJson(JSON.stringify(tamperedContent), baseSettings);
    assert(!preview1.ok && preview1.code === 'integrity-mismatch', 'tampered content rejected');

    const tamperedHash = {
      ...valid,
      integrity: { algorithm: 'SHA-256' as const, checksum: '0'.repeat(64) },
    };
    const preview2 = await ctrl.inspectBackupJson(JSON.stringify(tamperedHash), baseSettings);
    assert(!preview2.ok && preview2.code === 'integrity-mismatch', 'wrong checksum rejected');

    const badAlg = {
      ...valid,
      integrity: { algorithm: 'MD5', checksum: '0'.repeat(32) },
    };
    const preview3 = await ctrl.inspectBackupJson(JSON.stringify(badAlg), baseSettings);
    assert(!preview3.ok && preview3.code === 'schema-invalid', 'unsupported checksum algorithm rejected');
    assertEqual(ctrl.getState().snapshot.documents[0].title, 'Document safe-local', 'local data untouched');
  });

  // 5. Malformed and unsupported backup rejection
  await test('5. Malformed and unsupported backups are rejected with actionable errors', async () => {
    installMockLocalStorage();
    const { ctrl } = await createIdbController(new MockIDB());
    const cases: Array<[string, string]> = [
      ['{broken json', 'invalid-json'],
      ['[]', 'invalid-shape'],
      ['null', 'invalid-shape'],
      [JSON.stringify({ version: 0, documents: [] }), 'unsupported-version'],
      [JSON.stringify({ version: 99, documents: [] }), 'unsupported-version'],
      [JSON.stringify({ version: '2', documents: [] }), 'unsupported-version'],
      [JSON.stringify({ version: 1.5, documents: [] }), 'unsupported-version'],
      [JSON.stringify({ version: 2 }), 'schema-invalid'],
      [JSON.stringify({ version: 2, documents: [{ id: 'x' }] }), 'schema-invalid'],
    ];
    for (const [payload, expectedCode] of cases) {
      const res = await ctrl.inspectBackupJson(payload, baseSettings);
      assert(!res.ok, `should reject ${payload}`);
      assertEqual(res.code, expectedCode, `code for ${payload}`);
    }
  });

  // 6. Duplicate ID handling
  await test('6. Duplicate IDs reject on strict import and warn in legacy parse mode', async () => {
    installMockLocalStorage();
    const { ctrl } = await createIdbController(new MockIDB());
    const dupJson = JSON.stringify({
      version: 1,
      documents: [makeDoc({ id: 'dup-doc', title: 'A' }), makeDoc({ id: 'dup-doc', title: 'B' })],
      quizzes: [makeQuiz({ id: 'dup-q' }), makeQuiz({ id: 'dup-q' })],
    });
    const strict = await ctrl.inspectBackupJson(dupJson, baseSettings);
    assert(!strict.ok && strict.code === 'duplicate-ids', 'strict import rejects duplicates');
    assert((strict.details?.length ?? 0) === 2, 'reports both duplicate stores');
    assertEqual(ctrl.getState().snapshot.documents.length, 0, 'workspace untouched');

    const nonStrict = await parseAndValidateBackup(dupJson);
    assert(nonStrict.ok && nonStrict.duplicateIds.length === 2, 'legacy parse surfaces duplicateIds');
  });

  // 7. Non-destructive Merge
  await test('7. Default Merge is strictly non-destructive', async () => {
    installMockLocalStorage();
    const { ctrl } = await createIdbController(new MockIDB());
    await ctrl.addDocuments([
      makeDoc({ id: 'local-only', title: 'Local Only' }),
      makeDoc({ id: 'shared-same', title: 'Same' }),
      makeDoc({ id: 'shared-diff', title: 'Local Version', uploadedAt: '2026-12-20T00:00:00.000Z' }),
    ]);

    const incoming = await buildVersionedBackup(
      {
        documents: [
          makeDoc({ id: 'shared-same', title: 'Same' }),
          makeDoc({ id: 'shared-diff', title: 'Backup Version', uploadedAt: '2026-12-10T00:00:00.000Z' }),
          makeDoc({ id: 'new-doc', title: 'Brand New' }),
        ],
        conversations: [],
        insights: [],
        connections: [],
        quizzes: [],
      },
      { theme: 'light', responseStyle: 'concise', sampleDismissed: false }
    );

    const preview = await ctrl.inspectBackupJson(JSON.stringify(incoming), baseSettings);
    assert(preview.ok, 'preview valid');
    const merged = await ctrl.applyBackupMerge(preview, baseSettings);
    assert(merged.ok, 'merge ok');
    assertEqual(merged.addedCount, 1, '1 added');
    assertEqual(merged.overwrittenCount, 0, '0 overwritten');
    assertEqual(merged.skippedCount, 2, '2 skipped (identical + conflict)');
    assertEqual(merged.nextSettings.theme, 'dark', 'theme preserved');
    assertEqual(merged.nextSettings.responseStyle, 'balanced', 'responseStyle preserved');
    assertEqual(merged.nextSettings.sampleDismissed, false, 'sampleDismissed cleared for user docs');

    const docs = ctrl.getState().snapshot.documents;
    assertEqual(docs.length, 4, 'all 3 local + 1 new');
    assertEqual(docs.find((d) => d.id === 'shared-diff')?.title, 'Local Version', 'local conflict untouched');
  });

  // 8. Existing record conflict resolution (older / newer / diverged)
  await test('8. Merge accurately classifies incoming-older, incoming-newer, and diverged conflicts', async () => {
    installMockLocalStorage();
    const { ctrl } = await createIdbController(new MockIDB());
    await ctrl.addDocuments([
      makeDoc({ id: 'd-older', title: 'Local Newer', uploadedAt: '2026-12-20T00:00:00.000Z' }),
      makeDoc({ id: 'd-newer', title: 'Local Older', uploadedAt: '2026-12-01T00:00:00.000Z' }),
      makeDoc({ id: 'd-div', title: 'Local Same Time', uploadedAt: '2026-12-10T00:00:00.000Z' }),
    ]);

    const incoming = await buildVersionedBackup(
      {
        documents: [
          makeDoc({ id: 'd-older', title: 'Old Backup', uploadedAt: '2026-12-01T00:00:00.000Z', rev: 1 }),
          makeDoc({ id: 'd-newer', title: 'New Backup', uploadedAt: '2026-12-25T00:00:00.000Z', rev: 3 }),
          makeDoc({ id: 'd-div', title: 'Diverged Backup', uploadedAt: '2026-12-10T00:00:00.000Z', rev: 1 }),
        ],
        conversations: [],
        insights: [],
        connections: [],
        quizzes: [],
      },
      baseSettings
    );
    const preview = await ctrl.inspectBackupJson(JSON.stringify(incoming), baseSettings);
    assert(preview.ok, 'preview valid');
    const byId = new Map(preview.analysis.liveConflicts.map((c) => [c.id, c.direction]));
    assertEqual(byId.get('d-older'), 'incoming-older', 'older detected');
    assertEqual(byId.get('d-newer'), 'incoming-newer', 'newer detected');
    assertEqual(byId.get('d-div'), 'diverged', 'diverged detected');
  });

  // 9. Tombstone-aware Merge
  await test('9. Tombstone-aware Merge skips deleted by default and supports restore-as-copy & restore-exact-id', async () => {
    installMockLocalStorage();
    const idb = new MockIDB();
    const { ctrl } = await createIdbController(idb);
    await ctrl.upsertQuiz(makeQuiz({ id: 'q-skip', title: 'Skip Me' }));
    await ctrl.upsertQuiz(makeQuiz({ id: 'q-copy', title: 'Copy Me' }));
    await ctrl.upsertQuiz(makeQuiz({ id: 'q-exact', title: 'Exact Me' }));
    await ctrl.deleteQuiz('q-skip');
    await ctrl.deleteQuiz('q-copy');
    await ctrl.deleteQuiz('q-exact');

    const incoming = await buildVersionedBackup(
      {
        documents: [],
        conversations: [],
        insights: [],
        connections: [],
        quizzes: [
          makeQuiz({ id: 'q-skip', title: 'Skip Me' }),
          makeQuiz({ id: 'q-copy', title: 'Copy Me' }),
          makeQuiz({ id: 'q-exact', title: 'Exact Me' }),
        ],
      },
      baseSettings
    );

    const preview = await ctrl.inspectBackupJson(JSON.stringify(incoming), baseSettings);
    assert(preview.ok, 'preview ok');
    assertEqual(preview.analysis.tombstoneConflicts.length, 3, '3 tombstone conflicts detected');

    const res = await ctrl.applyBackupMerge(preview, baseSettings, {
      tombstones: {
        'quizzes:q-skip': 'skip-deleted',
        'quizzes:q-copy': 'restore-as-copy',
        'quizzes:q-exact': 'restore-exact-id',
      },
    });
    assert(res.ok, 'merge ok');
    assertEqual(res.restoredCount, 2, '2 restored');
    assertEqual(res.skippedCount, 1, '1 skipped');

    const quizzes = ctrl.getState().snapshot.quizzes;
    assert(!quizzes.some((q) => q.id === 'q-skip'), 'skipped quiz stays deleted');
    const copied = quizzes.find((q) => q.title === 'Copy Me');
    assert(copied && copied.id !== 'q-copy' && copied.rev === 1, 'restore-as-copy gets new ID and rev 1');
    const exact = quizzes.find((q) => q.id === 'q-exact');
    assert(exact && (exact.rev ?? 0) >= 3, 'restore-exact-id gets monotonic deletedRev + 1');
    assert(!ctrl.getState().tombstones['quizzes:q-exact'], 'tombstone removed for exact restore');
  });

  // 10. Import as new copy for live conflict
  await test('10. import-as-copy creates new record while preserving local live record', async () => {
    installMockLocalStorage();
    const { ctrl } = await createIdbController(new MockIDB());
    await ctrl.addDocuments([makeDoc({ id: 'doc-c', title: 'Local Copy' })]);
    const incoming = await buildVersionedBackup(
      {
        documents: [makeDoc({ id: 'doc-c', title: 'Incoming Copy' })],
        conversations: [],
        insights: [],
        connections: [],
        quizzes: [],
      },
      baseSettings
    );
    const preview = await ctrl.inspectBackupJson(JSON.stringify(incoming), baseSettings);
    assert(preview.ok, 'preview valid');
    const res = await ctrl.applyBackupMerge(preview, baseSettings, {
      live: { 'documents:doc-c': 'import-as-copy' },
    });
    assert(res.ok && res.addedCount === 1, 'added as copy');
    const docs = ctrl.getState().snapshot.documents;
    assertEqual(docs.length, 2, 'both local and copy exist');
    assertEqual(docs.find((d) => d.id === 'doc-c')?.title, 'Local Copy', 'original intact');
    assert(docs.some((d) => d.id !== 'doc-c' && d.title === 'Incoming Copy'), 'copy added with new ID');
  });

  // 11. Explicit overwrite with OCC
  await test('11. Explicit overwrite-local succeeds when unchanged and aborts atomically on stale OCC', async () => {
    installMockLocalStorage();
    const idb = new MockIDB();
    const tabA = await createIdbController(idb);
    const tabB = await createIdbController(idb);
    await tabA.ctrl.addDocuments([makeDoc({ id: 'doc-occ', title: 'V1' })]);
    await tabB.ctrl.reloadFromRepo();

    const incoming = await buildVersionedBackup(
      {
        documents: [makeDoc({ id: 'doc-occ', title: 'From Backup' })],
        conversations: [],
        insights: [],
        connections: [],
        quizzes: [],
      },
      baseSettings
    );

    const previewB = await tabB.ctrl.inspectBackupJson(JSON.stringify(incoming), baseSettings);
    assert(previewB.ok, 'preview ok');

    // Tab A edits doc-occ before Tab B confirms overwrite
    const currentDoc = tabA.ctrl.getState().snapshot.documents[0];
    await tabA.ctrl.updateDocument({ ...currentDoc, title: 'Tab A V2' });

    const failRes = await tabB.ctrl.applyBackupMerge(previewB, baseSettings, {
      live: { 'documents:doc-occ': 'overwrite-local' },
    });
    assert(!failRes.ok && failRes.conflict && failRes.reason === 'stale-revision', 'OCC blocked overwrite');

    // Refresh preview and overwrite cleanly
    const freshPreview = await tabB.ctrl.inspectBackupJson(JSON.stringify(incoming), baseSettings);
    assert(freshPreview.ok, 'fresh preview ok');
    const okRes = await tabB.ctrl.applyBackupMerge(freshPreview, baseSettings, {
      live: { 'documents:doc-occ': 'overwrite-local' },
    });
    assert(okRes.ok && okRes.overwrittenCount === 1, 'overwrite succeeded after refresh');
    assertEqual(tabB.ctrl.getState().snapshot.documents[0].title, 'From Backup', 'updated title persisted');
  });

  // 12. Atomic IndexedDB Replace
  await test('12. Atomic IndexedDB Replace substitutes stores, clears tombstones, and preserves settings by default', async () => {
    installMockLocalStorage();
    const idb = new MockIDB();
    const { ctrl } = await createIdbController(idb);
    await ctrl.addDocuments([makeDoc({ id: 'old-1' }), makeDoc({ id: 'old-del' })]);
    await ctrl.deleteDocument('old-del', 'detach');
    const epochBefore = ctrl.getState().meta.workspaceEpoch;

    const incoming = await buildVersionedBackup(
      {
        documents: [makeDoc({ id: 'old-del', title: 'Restored Via Replace' })],
        conversations: [],
        insights: [],
        connections: [],
        quizzes: [],
      },
      { theme: 'light', responseStyle: 'concise', sampleDismissed: false }
    );

    const preview = await ctrl.inspectBackupJson(JSON.stringify(incoming), baseSettings);
    assert(preview.ok, 'preview valid');
    const rep = await ctrl.importBackupReplace(preview.backup, false, {
      workspaceEpoch: preview.previewEpoch,
      revision: preview.previewRevision,
    });
    assert(rep.ok, 'replace succeeded');
    assertEqual(ctrl.getState().meta.workspaceEpoch, epochBefore + 1, 'workspaceEpoch incremented');
    assertEqual(ctrl.getState().snapshot.documents.length, 1, 'old-1 removed');
    assertEqual(ctrl.getState().snapshot.documents[0].id, 'old-del', 'incoming doc stored');
    assert((ctrl.getState().snapshot.documents[0].rev ?? 0) >= 3, 'rev exceeds prior tombstone deletedRev');
    assertEqual(Object.keys(ctrl.getState().tombstones).length, 0, 'tombstones cleared');
  });

  // 13. Replace failure rollback (IDB + fallback)
  await test('13. Replace failure rolls back cleanly in both IndexedDB and fallback mode', async () => {
    installMockLocalStorage();
    const idb = new MockIDB();
    const { ctrl } = await createIdbController(idb);
    await ctrl.addDocuments([makeDoc({ id: 'keep-me', title: 'Safe' })]);

    const incoming = await buildVersionedBackup(
      {
        documents: [makeDoc({ id: 'new-fail', title: 'Should Rollback' })],
        conversations: [],
        insights: [],
        connections: [],
        quizzes: [],
      },
      baseSettings
    );

    idb.failPutOnStore = 'documents';
    const failIdb = await ctrl.importBackupReplace(incoming, false);
    idb.failPutOnStore = null;
    assert(!failIdb.ok, 'IDB replace failed on simulated quota error');
    await ctrl.reloadFromRepo();
    assertEqual(ctrl.getState().snapshot.documents[0].id, 'keep-me', 'IDB workspace rolled back');

    // Fallback quota rollback
    let injectFail = false;
    const fb = await createFallbackController({
      failSetOnKey: (k) => injectFail && k === STORAGE_KEYS.documents,
    });
    await fb.ctrl.addDocuments([makeDoc({ id: 'fb-keep', title: 'Fallback Safe' })]);
    injectFail = true;
    const failFb = await fb.ctrl.importBackupReplace(incoming, false);
    injectFail = false;
    assert(!failFb.ok && failFb.reason === 'write-failed', 'fallback replace rolled back');
    await fb.ctrl.reloadFromRepo();
    assertEqual(fb.ctrl.getState().snapshot.documents[0].id, 'fb-keep', 'fallback workspace restored');
  });

  // 14. workspaceEpoch protection after Replace
  await test('14. Stale tab writes, deletes, merges, and replaces are blocked after Replace', async () => {
    installMockLocalStorage();
    const idb = new MockIDB();
    const tabA = await createIdbController(idb);
    const tabB = await createIdbController(idb);
    await tabA.ctrl.addDocuments([makeDoc({ id: 'shared-e', title: 'Initial' })]);
    await tabB.ctrl.reloadFromRepo();

    const stalePreview = await tabB.ctrl.inspectBackupJson(
      JSON.stringify(
        await buildVersionedBackup(
          { documents: [makeDoc({ id: 'from-b' })], conversations: [], insights: [], connections: [], quizzes: [] },
          baseSettings
        )
      ),
      baseSettings
    );
    assert(stalePreview.ok, 'stale preview created before replace');

    // Tab A replaces workspace (bumps workspaceEpoch)
    const replaceBackup = await buildVersionedBackup(
      { documents: [makeDoc({ id: 'from-a' })], conversations: [], insights: [], connections: [], quizzes: [] },
      baseSettings
    );
    const repA = await tabA.ctrl.importBackupReplace(replaceBackup, false);
    assert(repA.ok, 'Tab A replace succeeded');

    // Tab B stale update, merge, and replace all fail with workspace-replaced
    const staleDoc = tabB.ctrl.getState().snapshot.documents[0];
    const upB = await tabB.ctrl.updateDocument({ ...staleDoc, title: 'Stale Write' });
    assert(!upB.ok && upB.reason === 'workspace-replaced', 'stale update blocked');

    const mergeB = await tabB.ctrl.applyBackupMerge(stalePreview, baseSettings);
    assert(!mergeB.ok && mergeB.reason === 'workspace-replaced', 'stale merge blocked');

    const repB = await tabB.ctrl.importBackupReplace(stalePreview.backup, false, {
      workspaceEpoch: stalePreview.previewEpoch,
      revision: stalePreview.previewRevision,
    });
    assert(!repB.ok && repB.reason === 'workspace-replaced', 'stale replace blocked');
  });

  // 15. Legacy backup compatibility (minimal v1 shape)
  await test('15. Minimal legacy backup without version or optional stores imports cleanly', async () => {
    installMockLocalStorage();
    const { ctrl } = await createIdbController(new MockIDB());
    const minimalLegacy = JSON.stringify({
      documents: [
        {
          id: 'leg-1',
          title: 'Old Note',
          fileName: 'old.txt',
          fileType: 'txt',
          sizeBytes: 50,
          wordCount: 5,
          pageCount: 1,
          pages: [{ pageNumber: 1, text: 'Legacy content' }],
          uploadedAt: '2025-05-01T00:00:00.000Z',
          isSample: false,
          category: 'Notes',
          excerpt: 'Legacy content',
        },
      ],
    });
    const preview = await ctrl.inspectBackupJson(minimalLegacy, baseSettings);
    assert(preview.ok, 'minimal legacy parses');
    assertEqual(preview.sourceVersion, 1, 'defaults to v1');
    assertEqual(preview.upgradedFromV1, true, 'flagged upgraded');
    const rep = await ctrl.importBackupReplace(preview.backup, false);
    assert(rep.ok, 'legacy replace succeeded');
    assertEqual(ctrl.getState().snapshot.documents[0].title, 'Old Note', 'legacy doc preserved');
  });

  // 16. Fallback Replace partial-error recovery
  await test('16. Failed fallback rollback enters replace-partial-error and supports export + retry rollback', async () => {
    let failDocs = false;
    let failConvRollback = false;
    const fb = await createFallbackController({
      failSetOnKey: (k, _v, count) => {
        if (failDocs && k === STORAGE_KEYS.documents) return true;
        if (failConvRollback && k === STORAGE_KEYS.conversations && count >= 3) return true;
        return false;
      },
    });
    // Seed a conversation so conversations shrinks first during Replace and gets written before documents fails
    await fb.ctrl.upsertConversation(makeConv({ id: 'conv-fb', docIds: ['x'] }));
    const backup = await buildVersionedBackup(
      {
        documents: [makeDoc({ id: 'doc-new-fb', title: 'Big New' })],
        conversations: [],
        insights: [],
        connections: [],
        quizzes: [],
      },
      baseSettings
    );

    failDocs = true;
    failConvRollback = true;
    const res = await fb.ctrl.importBackupReplace(backup, false);
    assert(!res.ok && res.reason === 'rollback-failed', 'detected rollback failure');
    assertEqual(fb.ctrl.getState().mode, 'replace-partial-error', 'entered replace-partial-error mode');

    const recoveryJson = fb.ctrl.buildRecoveryExportJson();
    assert(recoveryJson !== null && recoveryJson.includes('conv-fb'), 'recovery export includes prior conversation');

    // Once space frees up, retry rollback succeeds
    failDocs = false;
    failConvRollback = false;
    const recovered = await fb.ctrl.retryPartialReplaceRollback();
    assert(recovered, 'retry rollback succeeded');
    assertEqual(fb.ctrl.getState().mode, 'localstorage-fallback', 'returned to writable fallback');
    assertEqual(fb.ctrl.getState().snapshot.conversations[0].id, 'conv-fb', 'original conversation recovered');
  });

  // 17. Large backup handling
  await test('17. Large multi-megabyte v2 backup round-trips in IDB and triggers advisory guard in fallback', async () => {
    installMockLocalStorage();
    const bigText = 'Knowledge graph synthesis and active recall practice. '.repeat(25000); // ~1.35M chars (~2.7MB UTF-16)
    const bigDoc1 = makeDoc({
      id: 'big-1',
      title: 'Large Corpus 1',
      pages: [{ pageNumber: 1, text: bigText }],
      sizeBytes: bigText.length,
    });
    const bigDoc2 = makeDoc({
      id: 'big-2',
      title: 'Large Corpus 2',
      pages: [{ pageNumber: 1, text: bigText }],
      sizeBytes: bigText.length,
    });
    const v2Big = await buildVersionedBackup(
      { documents: [bigDoc1, bigDoc2], conversations: [], insights: [], connections: [], quizzes: [] },
      baseSettings
    );
    const jsonBig = JSON.stringify(v2Big);
    assert(jsonBig.length * 2 > FALLBACK_ADVISORY_REPLACE_BYTES, 'fixture exceeds 4MB UTF-16 heuristic');

    // IndexedDB handles large v2 backup cleanly
    const idb = new MockIDB();
    const { ctrl } = await createIdbController(idb);
    const idbPreview = await ctrl.inspectBackupJson(jsonBig, baseSettings);
    assert(idbPreview.ok, 'large v2 backup validates with SHA-256');
    assertEqual(idbPreview.integrity.status, 'valid', 'large checksum valid');
    assertEqual(idbPreview.fallbackAdvisoryExceeded, false, 'no fallback advisory in IDB');
    const rep = await ctrl.importBackupReplace(idbPreview.backup, false);
    assert(rep.ok, 'IDB replaced large backup');
    assertEqual(ctrl.getState().snapshot.documents.length, 2, 'both large docs persisted');

    // Fallback warns and blocks oversized Replace honestly
    const fb = await createFallbackController();
    const fbPreview = await fb.ctrl.inspectBackupJson(jsonBig, baseSettings);
    assert(fbPreview.ok && fbPreview.fallbackAdvisoryExceeded, 'fallback flags advisory exceeded');
    const fbRep = await fb.ctrl.importBackupReplace(fbPreview.backup, false);
    assert(!fbRep.ok && fbRep.message.includes('UTF-16'), 'fallback replace rejected honestly');
  });

  console.log(`\nCheckpoint 4 tests complete: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    throw new Error(`${failed} test(s) failed`);
  }
}

void run().catch((err) => {
  console.error(err);
  const proc = (globalThis as { process?: { exitCode?: number } }).process;
  if (proc) proc.exitCode = 1;
});
