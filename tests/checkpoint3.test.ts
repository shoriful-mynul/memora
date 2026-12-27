import type {
  AppSettings,
  ChatConversation,
  ConnectionsAnalysis,
  DocumentInsights,
  KnowledgeDocument,
  QuizRecord,
} from '../src/types';
import { WorkspaceRepository } from '../src/lib/persistence';
import { WorkspaceController } from '../src/lib/workspaceController';
import { parseAndValidateBackup } from '../src/lib/backupSchema';
import { STORAGE_KEYS } from '../src/lib/storage';

// ---------------------------------------------------------------------------
// Minimal dependency-free assertion runner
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
function installMockLocalStorage() {
  const map = new Map<string, string>();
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

  open(name: string, version = 1): IDBOpenDBRequest {
    const req: Record<string, unknown> = { onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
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
          const tx: Record<string, unknown> = { mode, oncomplete: null, onerror: null, onabort: null, error: null };
          const snaps = new Map<string, Map<string, unknown>>();
          if (mode === 'readwrite') {
            for (const sn of storeNames) {
              const s = dbRec!.stores.get(sn);
              if (s) snaps.set(sn, new Map(Array.from(s.data.entries()).map(([k, v]) => [k, structuredClone(v)])));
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
            const r: Record<string, unknown> = { onsuccess: null, onerror: null, result: undefined, error: null };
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
              get: (k: string) => enqueue(() => (s.data.has(k) ? structuredClone(s.data.get(k)) : undefined)),
              getAll: () => enqueue(() => Array.from(s.data.values()).map((v) => structuredClone(v))),
              put: (v: Record<string, unknown>) =>
                enqueue(() => {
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

function makeDoc(id: string, title: string, isSample = false): KnowledgeDocument {
  return {
    id,
    title,
    fileName: `${id}.txt`,
    fileType: 'txt',
    sizeBytes: 120,
    wordCount: 20,
    pageCount: 1,
    pages: [{ pageNumber: 1, text: `Text for ${title}` }],
    uploadedAt: '2026-12-01T10:00:00.000Z',
    isSample,
    category: 'Research',
    excerpt: `Text for ${title}`,
  };
}

function makeConv(id: string, docIds: string[], msgCount = 1): ChatConversation {
  const messages = Array.from({ length: msgCount }, (_, i) => ({
    id: `m-${i + 1}`,
    role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
    content: `Message ${i + 1}`,
    createdAt: '2026-12-01T10:00:00.000Z',
    ...(i % 2 === 1
      ? {
          citations: [
            {
              documentId: docIds[0],
              documentTitle: 'Source Doc',
              pageNumber: 1,
              excerpt: 'Verbatim excerpt preserved.',
              reason: 'Supports claim.',
            },
          ],
        }
      : {}),
  }));
  return {
    id,
    title: `Conversation ${id}`,
    docIds,
    messages,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
  };
}

function makeInsight(id: string, targetKey: string, docIds: string[]): DocumentInsights {
  return {
    id,
    scope: docIds.length > 1 ? 'workspace' : 'document',
    targetKey,
    targetTitle: `Insight ${targetKey}`,
    docIds,
    summary: `Summary for ${id}`,
    keyTakeaways: ['Takeaway'],
    importantConcepts: [],
    actionableInsights: [],
    terminology: [],
    model: 'gemini-3.5-flash-lite',
    generatedAt: '2026-12-01T10:00:00.000Z',
  };
}

function makeConn(id: string, docIds: string[]): ConnectionsAnalysis {
  return {
    id,
    docIds,
    docTitles: docIds.map((d) => `Title ${d}`),
    overview: `Analysis ${id}`,
    relatedConcepts: [],
    similarities: [],
    differences: [],
    topicConnections: [],
    contradictions: [],
    nodes: docIds.map((d) => ({ id: `n-${d}`, label: d, type: 'document', documentId: d, summary: '' })),
    edges: [],
    model: 'gemini-3.5-flash-lite',
    generatedAt: '2026-12-01T10:00:00.000Z',
  };
}

function makeQuiz(id: string, docIds: string[], completed = false, score = 0): QuizRecord {
  return {
    id,
    title: `Quiz ${id}`,
    docIds,
    docTitles: docIds.map((d) => `Title ${d}`),
    difficulty: 'intermediate',
    questions: [
      {
        id: 'q-1',
        question: 'Question 1?',
        options: ['A', 'B', 'C', 'D'],
        correctIndex: 0,
        explanation: 'Explanation',
        sourceDocTitle: 'Source Doc',
        sourcePage: 1,
      },
      {
        id: 'q-2',
        question: 'Question 2?',
        options: ['A', 'B', 'C', 'D'],
        correctIndex: 1,
        explanation: 'Explanation',
        sourceDocTitle: 'Source Doc',
        sourcePage: 1,
      },
    ],
    answers: completed ? { 'q-1': 0, 'q-2': 1 } : {},
    completed,
    score,
    model: 'gemini-3.5-flash-lite',
    generatedAt: '2026-12-01T10:00:00.000Z',
    completedAt: completed ? '2026-12-01T10:10:00.000Z' : undefined,
  };
}

const DEFAULT_SETTINGS: AppSettings = {
  theme: 'light',
  responseStyle: 'balanced',
  sampleDismissed: false,
};

const SAMPLES = [
  makeDoc('sample-a', 'Sample A', true),
  makeDoc('sample-b', 'Sample B', true),
];

function createController(idb: MockIDB) {
  const repo = new WorkspaceRepository({
    indexedDB: idb as unknown as IDBFactory,
    locks: new MockLocks() as unknown as LockManager,
    broadcastChannelCtor: null,
  });
  return { repo, ctrl: new WorkspaceController(repo) };
}

async function run() {
  // 1. Fresh workspace initialization seeds samples only after hydration
  await test('Fresh workspace seeds sample docs after hydration without premature autosave', async () => {
    installMockLocalStorage();
    const idb = new MockIDB();
    const { repo, ctrl } = createController(idb);
    assertEqual(ctrl.getState().hydrated, false, 'not hydrated initially');
    assertEqual(ctrl.getState().snapshot.documents.length, 0, 'empty before hydration');

    const st = await ctrl.hydrate(DEFAULT_SETTINGS, SAMPLES);
    assertEqual(st.hydrated, true, 'hydrated after init');
    assertEqual(st.mode, 'indexeddb', 'uses IndexedDB');
    assertEqual(st.snapshot.documents.length, 2, 'sample docs seeded post-hydration');
    assert(st.snapshot.documents.every((d) => d.rev === 1 && Boolean(d.gen)), 'seeded docs have rev/gen');
    repo.close();
  });

  // 2. Hydration from existing IndexedDB workspace + no sample resurrection when sampleDismissed
  await test('Hydration loads existing workspace and respects sampleDismissed without overwriting', async () => {
    installMockLocalStorage();
    const idb = new MockIDB();
    const first = createController(idb);
    await first.ctrl.hydrate({ ...DEFAULT_SETTINGS, sampleDismissed: true }, SAMPLES);
    await first.ctrl.addDocuments([makeDoc('user-1', 'My Paper')]);
    first.repo.close();

    // Restart with fresh controller
    const second = createController(idb);
    const st = await second.ctrl.hydrate({ ...DEFAULT_SETTINGS, sampleDismissed: false }, SAMPLES);
    assertEqual(st.snapshot.documents.map((d) => d.id), ['user-1'], 'existing doc loaded, no sample overwrite');
    second.repo.close();
  });

  // 3. Document create, update, delete + reload persistence
  await test('Document create, update, and delete persist across application restart', async () => {
    installMockLocalStorage();
    const idb = new MockIDB();
    const c1 = createController(idb);
    await c1.ctrl.hydrate({ ...DEFAULT_SETTINGS, sampleDismissed: true }, SAMPLES);
    const addRes = await c1.ctrl.addDocuments([makeDoc('doc-x', 'Draft Title')]);
    assert(addRes.ok && addRes.added.length === 1, 'doc created');
    const saved = addRes.added[0];

    const updRes = await c1.ctrl.updateDocument({ ...saved, title: 'Final Title' });
    assert(updRes.ok && updRes.record?.rev === 2, 'doc updated to rev 2');
    c1.repo.close();

    // Restart
    const c2 = createController(idb);
    const st = await c2.ctrl.hydrate({ ...DEFAULT_SETTINGS, sampleDismissed: true }, SAMPLES);
    assertEqual(st.snapshot.documents[0].title, 'Final Title', 'updated title persisted');
    assertEqual(st.snapshot.documents[0].rev, 2, 'rev persisted');

    const delRes = await c2.ctrl.deleteDocument('doc-x', 'detach');
    assert(delRes.ok, 'doc deleted');
    assertEqual(c2.ctrl.getState().snapshot.documents.length, 0, 'state updated after confirmed delete');
    c2.repo.close();
  });

  // 4. Rapid ChatView-style conversation create -> append assistant message serialization
  await test('Conversation rapid sequential upserts serialize cleanly (rev 1 -> rev 2)', async () => {
    installMockLocalStorage();
    const idb = new MockIDB();
    const { repo, ctrl } = createController(idb);
    await ctrl.hydrate({ ...DEFAULT_SETTINGS, sampleDismissed: true }, SAMPLES);
    const base = makeConv('conv-1', ['doc-1'], 1);
    const withReply = makeConv('conv-1', ['doc-1'], 2);

    // Fire both calls concurrently like ChatView does (second still has stale base rev)
    const [r1, r2] = await Promise.all([
      ctrl.upsertConversation(base),
      ctrl.upsertConversation(withReply),
    ]);
    assert(r1.ok && r2.ok, 'both serialized writes succeed');
    assertEqual(ctrl.getState().snapshot.conversations[0].messages.length, 2, 'assistant reply persisted');
    assertEqual(ctrl.getState().snapshot.conversations[0].rev, 2, 'rev incremented cleanly to 2');

    const del = await ctrl.deleteConversation('conv-1');
    assert(del.ok, 'conversation deleted');
    assertEqual(ctrl.getState().snapshot.conversations.length, 0, 'removed from state');
    repo.close();
  });

  // 5. Insights (atomic targetKey replacement) and Connections (6-item cap)
  await test('Insights replace same targetKey atomically and Connections cap at 6', async () => {
    installMockLocalStorage();
    const idb = new MockIDB();
    const { repo, ctrl } = createController(idb);
    await ctrl.hydrate({ ...DEFAULT_SETTINGS, sampleDismissed: true }, SAMPLES);

    const i1 = await ctrl.saveInsight(makeInsight('ins-1', 'doc:d1', ['d1']));
    const i2 = await ctrl.saveInsight(makeInsight('ins-2', 'doc:d1', ['d1']));
    assert(i1.ok && i2.ok, 'both insights saved');
    assertEqual(ctrl.getState().snapshot.insights.length, 1, 'single record per targetKey');
    assertEqual(ctrl.getState().snapshot.insights[0].rev, 2, 'updated in-place atomically to rev 2');
    assertEqual(ctrl.getState().snapshot.insights[0].summary, 'Summary for ins-2', 'latest summary persisted');

    for (let k = 1; k <= 8; k += 1) {
      const cRes = await ctrl.saveConnection(makeConn(`conn-${k}`, ['d1', 'd2']));
      assert(cRes.ok, `saved conn-${k}`);
    }
    assertEqual(ctrl.getState().snapshot.connections.length, 6, 'connections capped at 6');
    assertEqual(ctrl.getState().snapshot.connections[0].id, 'conn-8', 'newest connection kept first');
    repo.close();
  });

  // 6. Quiz creation, answer attempts, and completion persistence
  await test('Quiz creation, incremental answer updates, and completion persist across reload', async () => {
    installMockLocalStorage();
    const idb = new MockIDB();
    const c1 = createController(idb);
    await c1.ctrl.hydrate({ ...DEFAULT_SETTINGS, sampleDismissed: true }, SAMPLES);

    const created = await c1.ctrl.upsertQuiz(makeQuiz('quiz-1', ['doc-1'], false, 0));
    assert(created.ok && created.record, 'quiz created');
    const q1 = await c1.ctrl.upsertQuiz({ ...created.record!, answers: { 'q-1': 0 }, score: 1 });
    assert(q1.ok, 'answer 1 saved');
    const q2 = await c1.ctrl.upsertQuiz({
      ...q1.record!,
      answers: { 'q-1': 0, 'q-2': 1 },
      score: 2,
      completed: true,
      completedAt: '2026-12-27T12:00:00.000Z',
    });
    assert(q2.ok && q2.record?.rev === 3, 'completed quiz at rev 3');
    c1.repo.close();

    const c2 = createController(idb);
    const st = await c2.ctrl.hydrate({ ...DEFAULT_SETTINGS, sampleDismissed: true }, SAMPLES);
    assertEqual(st.snapshot.quizzes[0].completed, true, 'completion persisted');
    assertEqual(st.snapshot.quizzes[0].score, 2, 'score persisted');
    c2.repo.close();
  });

  // 7. Concurrent stale-update handling & workspace replacement in another tab
  await test('Concurrent stale update & workspace Replace in another tab set conflict state without overwriting', async () => {
    installMockLocalStorage();
    const idb = new MockIDB();
    const tabA = createController(idb);
    const tabB = createController(idb);
    await tabA.ctrl.hydrate({ ...DEFAULT_SETTINGS, sampleDismissed: true }, SAMPLES);
    await tabB.ctrl.hydrate({ ...DEFAULT_SETTINGS, sampleDismissed: true }, SAMPLES);

    await tabA.ctrl.addDocuments([makeDoc('shared-doc', 'V1')]);
    await tabB.ctrl.reloadFromRepo();

    const docA = tabA.ctrl.getState().snapshot.documents[0];
    const docB = tabB.ctrl.getState().snapshot.documents[0];

    await tabA.ctrl.updateDocument({ ...docA, title: 'Tab A V2' });
    const staleB = await tabB.ctrl.updateDocument({ ...docB, title: 'Tab B Stale' });
    assert(!staleB.ok && staleB.reason === 'stale-revision', 'Tab B blocked by stale-revision');
    assert(tabB.ctrl.getState().conflict?.reason === 'stale-revision', 'conflict state surfaced');
    assertEqual(tabB.ctrl.getState().snapshot.documents[0].title, 'V1', 'Tab B did not claim fake save');

    // Reload latest resolves conflict cleanly
    await tabB.ctrl.reloadFromRepo();
    assertEqual(tabB.ctrl.getState().conflict, null, 'conflict cleared on reload');
    assertEqual(tabB.ctrl.getState().snapshot.documents[0].title, 'Tab A V2', 'latest title loaded');

    // Tab A performs Replace -> increments workspaceEpoch -> Tab B stale write blocked
    const v2Backup = await tabA.ctrl.buildV2Backup(DEFAULT_SETTINGS);
    const rep = await tabA.ctrl.importBackupReplace(v2Backup, false);
    assert(rep.ok, 'Tab A replaced workspace');

    const staleAfterReplace = await tabB.ctrl.addDocuments([makeDoc('after-rep', 'Stale')]);
    assert(!staleAfterReplace.ok, 'Tab B blocked after workspace Replace');
    assertEqual(tabB.ctrl.getState().conflict?.reason, 'workspace-replaced', 'workspace-replaced conflict');
    tabA.repo.close();
    tabB.repo.close();
  });

  // 8. Document deletion preserves historical conversations, citations, and completed quizzes
  await test('Document deletion preserves historical conversations, citations, and completed quizzes', async () => {
    installMockLocalStorage();
    const idb = new MockIDB();
    const { repo, ctrl } = createController(idb);
    await ctrl.hydrate({ ...DEFAULT_SETTINGS, sampleDismissed: true }, SAMPLES);
    await ctrl.addDocuments([makeDoc('d-learn', 'Learning Science')]);
    await ctrl.upsertConversation(makeConv('c-learn', ['d-learn'], 2));
    await ctrl.saveInsight(makeInsight('i-learn', 'doc:d-learn', ['d-learn']));
    await ctrl.upsertQuiz(makeQuiz('q-learn', ['d-learn'], true, 2));

    const del = await ctrl.deleteDocument('d-learn', 'detach');
    assert(del.ok, 'detach delete succeeded');

    const st = ctrl.getState().snapshot;
    assertEqual(st.documents.length, 0, 'document removed');
    assertEqual(st.insights.length, 0, 'orphaned single-doc insight cleaned');
    assertEqual(st.conversations.length, 1, 'conversation preserved');
    assertEqual(st.conversations[0].messages[1].citations?.[0].excerpt, 'Verbatim excerpt preserved.', 'citation excerpt preserved');
    assertEqual(st.quizzes.length, 1, 'completed quiz preserved');
    assertEqual(st.quizzes[0].completed, true, 'completed status preserved');
    assertEqual(st.quizzes[0].score, 2, 'score preserved');
    repo.close();
  });

  // 9. Sample workspace remove & restore safety
  await test('Sample workspace remove does not destroy completed quizzes, restore recreates safely with new gen', async () => {
    installMockLocalStorage();
    const idb = new MockIDB();
    const { repo, ctrl } = createController(idb);
    await ctrl.hydrate(DEFAULT_SETTINGS, SAMPLES);
    const oldSample = ctrl.getState().snapshot.documents.find((d) => d.id === 'sample-a')!;
    await ctrl.upsertQuiz(makeQuiz('q-sample', ['sample-a'], true, 2));

    const removed = await ctrl.removeSampleDocuments();
    assert(removed, 'samples removed');
    assertEqual(ctrl.getState().snapshot.documents.length, 0, 'sample docs gone');
    assertEqual(ctrl.getState().snapshot.quizzes.length, 1, 'quiz on sample doc preserved');

    const restored = await ctrl.restoreSampleWorkspace(SAMPLES);
    assert(restored, 'samples restored');
    const newSample = ctrl.getState().snapshot.documents.find((d) => d.id === 'sample-a')!;
    assert(newSample.rev === 3 && newSample.gen !== oldSample.gen, 'restored with monotonic rev & new gen');
    repo.close();
  });

  // 10. Backup export/import compatibility (v1 & v2) + Clear All
  await test('Backup export (sync v1 & async v2), import Replace, and Clear All work seamlessly', async () => {
    installMockLocalStorage();
    const idb = new MockIDB();
    const { repo, ctrl } = createController(idb);
    await ctrl.hydrate({ ...DEFAULT_SETTINGS, sampleDismissed: true }, SAMPLES);
    await ctrl.addDocuments([makeDoc('doc-b1', 'Backup Doc')]);

    const syncBackup = ctrl.buildSyncBackup(DEFAULT_SETTINGS);
    assertEqual(syncBackup.version, 1, 'sync legacy export keeps v1 contract');
    const v2Backup = await ctrl.buildV2Backup(DEFAULT_SETTINGS);
    assertEqual(v2Backup.version, 2, 'async v2 export created');
    const validated = await parseAndValidateBackup(JSON.stringify(v2Backup));
    assert(validated.ok && validated.integrity.status === 'valid', 'v2 backup passes integrity check');

    const clearRes = await ctrl.clearAllData();
    assert(clearRes.ok, 'clear all succeeded');
    assertEqual(ctrl.getState().snapshot.documents.length, 0, 'workspace empty');

    if (validated.ok) {
      const imp = await ctrl.importBackupReplace(validated.backup, false);
      assert(imp.ok, 'import Replace succeeded');
      assertEqual(ctrl.getState().snapshot.documents[0].title, 'Backup Doc', 'doc restored');
    }
    repo.close();
  });

  // 11. Legacy localStorage preserved + recovery-readonly behavior when IDB fails
  await test('Controller blocks edits in recovery-readonly and allows read-only frozen snapshot view', async () => {
    const ls = installMockLocalStorage();
    ls.setItem(STORAGE_KEYS.documents, JSON.stringify([makeDoc('legacy-1', 'Frozen Legacy')]));
    const idb = new MockIDB();
    const c1 = createController(idb);
    await c1.ctrl.hydrate(DEFAULT_SETTINGS, SAMPLES);
    await c1.ctrl.addDocuments([makeDoc('new-idb', 'Latest')]);
    c1.repo.close();

    idb.failOpen = true;
    const c2 = createController(idb);
    const st = await c2.ctrl.hydrate(DEFAULT_SETTINGS, SAMPLES);
    assertEqual(st.mode, 'recovery-readonly', 'controller enters recovery-readonly');
    assertEqual(st.snapshot.documents.length, 0, 'does not silently load stale snapshot');

    const addBlocked = await c2.ctrl.addDocuments([makeDoc('should-fail', 'Nope')]);
    assert(!addBlocked.ok, 'mutation rejected');

    c2.ctrl.viewFrozenLegacySnapshotReadOnly();
    assertEqual(c2.ctrl.getState().snapshot.documents[0].id, 'legacy-1', 'frozen snapshot viewable read-only');
    const recoveryJson = c2.ctrl.buildRecoveryExportJson();
    assert(recoveryJson !== null && recoveryJson.includes('legacy-1'), 'recovery export contains legacy doc');
    c2.repo.close();
  });

  console.log(`\nCheckpoint 3 tests complete: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    throw new Error(`${failed} test(s) failed`);
  }
}

void run().catch((err) => {
  console.error(err);
  const proc = (globalThis as { process?: { exitCode?: number } }).process;
  if (proc) proc.exitCode = 1;
});
