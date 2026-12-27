import type {
  ChatConversation,
  ConnectionsAnalysis,
  DeletionTombstone,
  DocumentInsights,
  EntityStoreName,
  KnowledgeDocument,
  QuizRecord,
  WorkspaceSnapshot,
} from '../src/types';
import {
  runWithTwoPhaseLock,
  WorkspaceRepository,
  type ConnectionEvent,
} from '../src/lib/persistence';
import {
  getStorageMeta,
  getTombstonesMap,
  saveStorageMeta,
  saveTombstonesMap,
  STORAGE_KEYS,
  TOMBSTONES_KEY,
} from '../src/lib/storage';
import { detachDocumentReferences } from '../src/lib/documentCleanup';

// ---------------------------------------------------------------------------
// Minimal dependency-free test runner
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
// Faithful In-Memory Mock LocalStorage
// ---------------------------------------------------------------------------
function installMockLocalStorage(opts: { failSet?: (k: string, v: string) => boolean } = {}) {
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
      if (opts.failSet?.(k, v)) {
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

// ---------------------------------------------------------------------------
// Faithful Transactional In-Memory IndexedDB Mock (supports rollback!)
// ---------------------------------------------------------------------------
interface MockStoreDef {
  keyPath: string;
  indexes: string[];
  data: Map<string, unknown>;
}

interface MockDbRecord {
  version: number;
  stores: Map<string, MockStoreDef>;
  openConnections: Set<{ onversionchange: (() => void) | null; onclose: (() => void) | null; close: () => void }>;
}

class MockIndexedDBFactory {
  private dbs = new Map<string, MockDbRecord>();
  failOpenError: Error | null = null;
  blockOpen = false;
  hangOpen = false;
  failTxOnStorePut: string | null = null;
  dropRecordOnReadBackStore: string | null = null;

  getDbRaw(name: string): MockDbRecord | undefined {
    return this.dbs.get(name);
  }

  triggerVersionChange(name: string): void {
    const db = this.dbs.get(name);
    if (!db) return;
    for (const conn of Array.from(db.openConnections)) {
      conn.onversionchange?.();
    }
  }

  open(name: string, version = 1): IDBOpenDBRequest {
    const req: Record<string, unknown> = {
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
      onblocked: null,
      result: undefined,
      error: null,
    };

    if (this.hangOpen) {
      return req as unknown as IDBOpenDBRequest;
    }

    queueMicrotask(() => {
      if (this.blockOpen) {
        (req.onblocked as (() => void) | null)?.();
        return;
      }
      if (this.failOpenError) {
        req.error = this.failOpenError;
        (req.onerror as (() => void) | null)?.();
        return;
      }

      let dbRec = this.dbs.get(name);
      const needsUpgrade = !dbRec || dbRec.version < version;
      if (!dbRec) {
        dbRec = { version, stores: new Map(), openConnections: new Set() };
        this.dbs.set(name, dbRec);
      }

      const self = this;
      const connection = {
        name,
        version: dbRec.version,
        onversionchange: null as (() => void) | null,
        onclose: null as (() => void) | null,
        get objectStoreNames() {
          const names = Array.from(dbRec!.stores.keys());
          return {
            contains: (s: string) => names.includes(s),
            length: names.length,
          };
        },
        createObjectStore(storeName: string, options: { keyPath: string }) {
          const def: MockStoreDef = {
            keyPath: options.keyPath,
            indexes: [],
            data: new Map(),
          };
          dbRec!.stores.set(storeName, def);
          return {
            createIndex(idxName: string) {
              def.indexes.push(idxName);
            },
          };
        },
        close() {
          dbRec!.openConnections.delete(connection);
        },
        transaction(storeNames: string[], mode: 'readonly' | 'readwrite' = 'readonly') {
          const txObj: Record<string, unknown> = {
            mode,
            oncomplete: null,
            onerror: null,
            onabort: null,
            error: null,
          };
          // Snapshot for true atomic rollback on abort/error!
          const snapshots = new Map<string, Map<string, unknown>>();
          if (mode === 'readwrite') {
            for (const sn of storeNames) {
              const sdef = dbRec!.stores.get(sn);
              if (sdef) {
                snapshots.set(sn, new Map(Array.from(sdef.data.entries()).map(([k, v]) => [k, structuredClone(v)])));
              }
            }
          }

          let pending = 0;
          let aborted = false;
          let finished = false;
          let scheduledFinish = false;

          const finish = () => {
            if (finished) return;
            finished = true;
            if (aborted) {
              if (mode === 'readwrite') {
                for (const [sn, snap] of snapshots.entries()) {
                  const sdef = dbRec!.stores.get(sn);
                  if (sdef) sdef.data = snap;
                }
              }
              (txObj.onabort as (() => void) | null)?.();
            } else {
              (txObj.oncomplete as (() => void) | null)?.();
            }
          };

          const maybeFinish = () => {
            if (pending === 0 && !scheduledFinish && !finished) {
              scheduledFinish = true;
              queueMicrotask(() => {
                if (pending === 0) finish();
                else scheduledFinish = false;
              });
            }
          };

          const enqueue = (fn: () => unknown) => {
            const opReq: Record<string, unknown> = {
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
                opReq.result = fn();
                (opReq.onsuccess as (() => void) | null)?.();
              } catch (err) {
                opReq.error = err;
                txObj.error = err;
                aborted = true;
                (opReq.onerror as (() => void) | null)?.();
              } finally {
                pending -= 1;
                maybeFinish();
              }
            });
            return opReq;
          };

          txObj.abort = () => {
            if (!aborted && !finished) {
              aborted = true;
              finish();
            }
          };

          txObj.objectStore = (sn: string) => {
            const sdef = dbRec!.stores.get(sn);
            if (!sdef) throw new Error(`Missing object store: ${sn}`);
            return {
              get(key: string) {
                return enqueue(() => {
                  const val = sdef.data.get(key);
                  return val !== undefined ? structuredClone(val) : undefined;
                });
              },
              getAll() {
                return enqueue(() => {
                  const all = Array.from(sdef.data.values()).map((v) => structuredClone(v));
                  if (mode === 'readonly' && self.dropRecordOnReadBackStore === sn && all.length > 0) {
                    return all.slice(0, all.length - 1);
                  }
                  return all;
                });
              },
              put(value: Record<string, unknown>) {
                return enqueue(() => {
                  if (self.failTxOnStorePut === sn) {
                    throw new DOMException('Simulated quota error', 'QuotaExceededError');
                  }
                  const key = String(value[sdef.keyPath]);
                  sdef.data.set(key, structuredClone(value));
                  return key;
                });
              },
              delete(key: string) {
                return enqueue(() => {
                  sdef.data.delete(key);
                });
              },
              clear() {
                return enqueue(() => {
                  sdef.data.clear();
                });
              },
            };
          };

          maybeFinish();
          return txObj;
        },
      };

      dbRec.openConnections.add(connection);
      req.result = connection;

      if (needsUpgrade) {
        dbRec.version = version;
        (req.onupgradeneeded as (() => void) | null)?.();
      }
      (req.onsuccess as (() => void) | null)?.();
    });

    return req as unknown as IDBOpenDBRequest;
  }
}

// ---------------------------------------------------------------------------
// Mock Exclusive LockManager (respects AbortSignal for acquisition only!)
// ---------------------------------------------------------------------------
class MockLockManager {
  private queues = new Map<string, boolean>();
  private waiters = new Map<string, Array<() => void>>();

  async request<T>(
    name: string,
    options: { mode?: string; signal?: AbortSignal },
    callback: () => Promise<T>
  ): Promise<T> {
    if (this.queues.get(name)) {
      await new Promise<void>((resolve, reject) => {
        const signal = options.signal;
        if (signal?.aborted) {
          reject(new DOMException('The request is aborted.', 'AbortError'));
          return;
        }
        const wake = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = () => {
          const list = this.waiters.get(name) ?? [];
          const idx = list.indexOf(wake);
          if (idx >= 0) list.splice(idx, 1);
          reject(new DOMException('The request is aborted.', 'AbortError'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        const list = this.waiters.get(name) ?? [];
        list.push(wake);
        this.waiters.set(name, list);
      });
    }

    this.queues.set(name, true);
    try {
      return await callback();
    } finally {
      this.queues.set(name, false);
      const next = this.waiters.get(name)?.shift();
      if (next) next();
    }
  }
}

// ---------------------------------------------------------------------------
// Mock BroadcastChannel Hub (for cross-tab presence tests)
// ---------------------------------------------------------------------------
function createBroadcastHub() {
  const channels = new Map<string, Set<MockBC>>();
  class MockBC {
    name: string;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    constructor(name: string) {
      this.name = name;
      const set = channels.get(name) ?? new Set();
      set.add(this);
      channels.set(name, set);
    }
    postMessage(data: unknown) {
      const set = channels.get(this.name);
      if (!set) return;
      for (const peer of set) {
        if (peer === this) continue;
        queueMicrotask(() => {
          peer.onmessage?.({ data } as MessageEvent);
        });
      }
    }
    close() {
      channels.get(this.name)?.delete(this);
    }
  }
  return MockBC as unknown as typeof BroadcastChannel;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
function makeDoc(id = 'doc-1', title = 'Memory Systems'): KnowledgeDocument {
  return {
    id,
    title,
    fileName: `${id}.txt`,
    fileType: 'txt',
    sizeBytes: 100,
    wordCount: 15,
    pageCount: 1,
    pages: [{ pageNumber: 1, text: `Content for ${title}` }],
    uploadedAt: '2026-12-01T10:00:00.000Z',
    isSample: id.startsWith('sample-'),
    category: 'Research',
    excerpt: `Content for ${title}`,
  };
}

function makeConv(id = 'chat-1', title = 'Q&A'): ChatConversation {
  return {
    id,
    title,
    docIds: ['doc-1'],
    messages: [{ id: 'm-1', role: 'user', content: 'Hi', createdAt: '2026-12-01T10:00:00.000Z' }],
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
  };
}

function makeInsight(id = 'ins-1', title = 'Summary'): DocumentInsights {
  return {
    id,
    scope: 'document',
    targetKey: `doc:${id}`,
    targetTitle: title,
    docIds: ['doc-1'],
    summary: 'Summary text',
    keyTakeaways: ['Point 1'],
    importantConcepts: [],
    actionableInsights: [],
    terminology: [],
    model: 'gemini-3.5-flash-lite',
    generatedAt: '2026-12-01T10:00:00.000Z',
  };
}

function makeConn(id = 'conn-1', overview = 'Links'): ConnectionsAnalysis {
  return {
    id,
    docIds: ['doc-1', 'doc-2'],
    docTitles: ['A', 'B'],
    overview,
    relatedConcepts: [],
    similarities: [],
    differences: [],
    topicConnections: [],
    contradictions: [],
    nodes: [],
    edges: [],
    model: 'gemini-3.5-flash-lite',
    generatedAt: '2026-12-01T10:00:00.000Z',
  };
}

function makeQuiz(id = 'quiz-1', title = 'Quiz 1'): QuizRecord {
  return {
    id,
    title,
    docIds: ['doc-1'],
    docTitles: ['Memory Systems'],
    difficulty: 'intermediate',
    questions: [
      {
        id: 'q-1',
        question: 'Q?',
        options: ['A', 'B', 'C', 'D'],
        correctIndex: 0,
        explanation: 'Exp',
        sourceDocTitle: 'Memory Systems',
        sourcePage: 1,
      },
    ],
    answers: { 'q-1': 0 },
    completed: true,
    score: 1,
    model: 'gemini-3.5-flash-lite',
    generatedAt: '2026-12-01T10:00:00.000Z',
  };
}

function makeRepo(idb: MockIndexedDBFactory, opts: Partial<ConstructorParameters<typeof WorkspaceRepository>[0]> = {}) {
  return new WorkspaceRepository({
    indexedDB: idb as unknown as IDBFactory,
    locks: opts.locks !== undefined ? opts.locks : (new MockLockManager() as unknown as LockManager),
    broadcastChannelCtor: opts.broadcastChannelCtor !== undefined ? opts.broadcastChannelCtor : null,
    openTimeoutMs: opts.openTimeoutMs ?? 200,
    lockAcquireTimeoutMs: opts.lockAcquireTimeoutMs ?? 200,
    slowWriteWarningMs: opts.slowWriteWarningMs ?? 500,
    presenceWaitMs: opts.presenceWaitMs ?? 50,
    onConnectionEvent: opts.onConnectionEvent,
    afterIdbSyncCommitHook: opts.afterIdbSyncCommitHook,
  });
}

async function run() {
  // 1. Database initialization (fresh install) & reopening
  await test('Fresh install initializes all 7 stores & indexes and reopens cleanly', async () => {
    installMockLocalStorage();
    const idb = new MockIndexedDBFactory();
    const repo = makeRepo(idb);
    const res = await repo.init();
    assertEqual(res.mode, 'indexeddb', 'mode should be indexeddb');
    assertEqual(res.meta.schemaVersion, 2, 'schemaVersion should be 2');
    const rawDb = idb.getDbRaw('memora_db');
    assert(rawDb !== undefined, 'db created');
    for (const s of ['documents', 'conversations', 'insights', 'connections', 'quizzes', 'tombstones', 'meta']) {
      assert(rawDb!.stores.has(s), `store ${s} exists`);
    }
    assert(rawDb!.stores.get('documents')!.indexes.includes('uploadedAt'), 'documents index');
    assert(rawDb!.stores.get('tombstones')!.indexes.includes('deletedAt'), 'tombstones index');
    repo.close();

    // Reopen
    const repo2 = makeRepo(idb);
    const res2 = await repo2.init();
    assertEqual(res2.mode, 'indexeddb', 'reopen mode');
    assertEqual(res2.snapshot.documents.length, 0, 'empty fresh workspace');
    repo2.close();
  });

  // 2. Successful v1->v2 migration & legacy localStorage preservation
  await test('Successful v1-to-v2 migration assigns rev/gen and preserves legacy localStorage untouched', async () => {
    const ls = installMockLocalStorage();
    const rawDocJson = JSON.stringify([makeDoc('doc-v1', 'Legacy Doc')]);
    const rawQuizJson = JSON.stringify([makeQuiz('quiz-v1', 'Legacy Quiz')]);
    ls.setItem(STORAGE_KEYS.documents, rawDocJson);
    ls.setItem(STORAGE_KEYS.quizzes, rawQuizJson);

    const idb = new MockIndexedDBFactory();
    const repo = makeRepo(idb);
    const res = await repo.init();
    assertEqual(res.mode, 'indexeddb', 'migrated to IDB');
    assertEqual(res.meta.schemaVersion, 2, 'schema v2');
    assertEqual(res.meta.v1BackupRetained, true, 'v1 backup retained');
    assertEqual(res.snapshot.documents.length, 1, 'doc migrated');
    assertEqual(res.snapshot.documents[0].rev, 1, 'rev initialized to 1');
    assert(Boolean(res.snapshot.documents[0].gen), 'gen assigned');
    assertEqual(res.snapshot.quizzes.length, 1, 'quiz migrated');

    // Legacy localStorage keys MUST be byte-for-byte untouched
    assertEqual(ls.getItem(STORAGE_KEYS.documents), rawDocJson, 'legacy docs untouched');
    assertEqual(ls.getItem(STORAGE_KEYS.quizzes), rawQuizJson, 'legacy quizzes untouched');

    // Add a new doc in IDB and confirm legacy keys remain frozen
    const addRes = await repo.upsertEntity({
      storeName: 'documents',
      mode: 'create',
      record: makeDoc('doc-v2', 'New IDB Doc'),
      expectedWorkspaceEpoch: res.meta.workspaceEpoch,
    });
    assert(addRes.ok, 'new doc created in IDB');
    assertEqual(ls.getItem(STORAGE_KEYS.documents), rawDocJson, 'legacy docs still frozen after IDB write');
    repo.close();
  });

  // 3. Interrupted migration (tx abort/quota) and crash between commit & meta update
  await test('Interrupted migration rolls back cleanly and recovers idempotently on next boot', async () => {
    const ls = installMockLocalStorage();
    ls.setItem(STORAGE_KEYS.documents, JSON.stringify([makeDoc('doc-1')]));

    const idb = new MockIndexedDBFactory();
    idb.failTxOnStorePut = 'quizzes';
    const repoFail = makeRepo(idb);
    // Seed a quiz so put('quizzes') triggers rollback
    ls.setItem(STORAGE_KEYS.quizzes, JSON.stringify([makeQuiz('q-1')]));
    const failInit = await repoFail.init();
    assertEqual(failInit.mode, 'localstorage-fallback', 'stays in fallback on failed migration');
    assertEqual(getStorageMeta().schemaVersion, 1, 'schemaVersion stays 1');
    assert(Boolean(getStorageMeta().lastSyncError), 'lastSyncError recorded');
    assertEqual(idb.getDbRaw('memora_db')!.stores.get('documents')!.data.size, 0, 'IDB rolled back completely');
    repoFail.close();

    // Retry cleanly, but simulate crash right after IDB commit before localStorage meta finalized
    idb.failTxOnStorePut = null;
    const repoCrash = makeRepo(idb, {
      afterIdbSyncCommitHook: () => {
        throw new Error('SIMULATED_CRASH_BEFORE_META_UPDATE');
      },
    });
    const crashInit = await repoCrash.init();
    assertEqual(crashInit.mode, 'localstorage-fallback', 'crash left meta unfinalized');
    assertEqual(getStorageMeta().schemaVersion, 1, 'localStorage meta still v1');
    assertEqual(idb.getDbRaw('memora_db')!.stores.get('documents')!.data.size, 1, 'IDB actually committed');
    repoCrash.close();

    // Next boot sees committed matching manifest and finalizes idempotently
    const repoRecover = makeRepo(idb);
    const recInit = await repoRecover.init();
    assertEqual(recInit.mode, 'indexeddb', 'recovered cleanly to IDB');
    assertEqual(recInit.meta.schemaVersion, 2, 'meta finalized to v2');
    assertEqual(recInit.snapshot.documents.length, 1, 'no duplicate documents');
    assertEqual(recInit.snapshot.quizzes.length, 1, 'quiz present');
    repoRecover.close();
  });

  // 4. Migration verification failure
  await test('Migration verification failure keeps localStorage active without marking v2', async () => {
    const ls = installMockLocalStorage();
    ls.setItem(STORAGE_KEYS.documents, JSON.stringify([makeDoc('doc-1'), makeDoc('doc-2')]));

    const idb = new MockIndexedDBFactory();
    idb.dropRecordOnReadBackStore = 'documents';
    const repo = makeRepo(idb);
    const res = await repo.init();
    assertEqual(res.mode, 'localstorage-fallback', 'falls back on verification mismatch');
    assertEqual(getStorageMeta().schemaVersion, 1, 'does not mark v2');
    assert(getStorageMeta().lastSyncError?.includes('verification'), 'records verification error');
    repo.close();
  });

  // 5. IndexedDB unavailable (before & after migration) + blocked open
  await test('IDB unavailable after migration enters recovery-readonly and protects frozen v1 snapshot', async () => {
    const ls = installMockLocalStorage();
    const frozenJson = JSON.stringify([makeDoc('doc-old', 'Frozen V1')]);
    ls.setItem(STORAGE_KEYS.documents, frozenJson);

    const idb = new MockIndexedDBFactory();
    const repo1 = makeRepo(idb);
    const init1 = await repo1.init();
    await repo1.upsertEntity({
      storeName: 'documents',
      mode: 'create',
      record: makeDoc('doc-latest', 'Latest IDB Doc'),
      expectedWorkspaceEpoch: init1.meta.workspaceEpoch,
    });
    repo1.close();

    // Now IDB fails to open
    idb.failOpenError = new Error('IDB_DISABLED');
    const repoOutage = makeRepo(idb);
    const outInit = await repoOutage.init();
    assertEqual(outInit.mode, 'recovery-readonly', 'must enter recovery-readonly');
    assertEqual(outInit.snapshot.documents.length, 0, 'does not load stale v1 as active');
    assertEqual(getStorageMeta().fallbackPendingSync, false, 'does not set fallbackPendingSync');
    assertEqual(ls.getItem(STORAGE_KEYS.documents), frozenJson, 'legacy v1 untouched');

    const writeBlocked = await repoOutage.upsertEntity({
      storeName: 'documents',
      mode: 'create',
      record: makeDoc('doc-should-fail'),
      expectedWorkspaceEpoch: outInit.meta.workspaceEpoch,
    });
    assert(!writeBlocked.ok && writeBlocked.reason === 'readonly-mode', 'mutations rejected in recovery-readonly');
    repoOutage.close();

    // IDB recovers -> latest IDB data is intact!
    idb.failOpenError = null;
    const repoBack = makeRepo(idb);
    const backInit = await repoBack.init();
    assertEqual(backInit.mode, 'indexeddb', 'recovered to IDB');
    assertEqual(backInit.snapshot.documents.length, 2, 'both old & latest IDB docs intact');
    assert(backInit.snapshot.documents.some((d) => d.id === 'doc-latest'), 'latest IDB doc preserved');
    repoBack.close();
  });

  await test('Blocked IDB upgrade emits onblocked event and enters recovery-readonly when migrated', async () => {
    const ls = installMockLocalStorage();
    ls.setItem(STORAGE_KEYS.documents, JSON.stringify([makeDoc('doc-1')]));
    const idb = new MockIndexedDBFactory();
    const repo1 = makeRepo(idb);
    await repo1.init();
    repo1.close();

    const events: ConnectionEvent[] = [];
    idb.blockOpen = true;
    const repo2 = makeRepo(idb, { openTimeoutMs: 60, onConnectionEvent: (e) => events.push(e) });
    const res = await repo2.init();
    assertEqual(res.mode, 'recovery-readonly', 'enters recovery-readonly');
    assertEqual(res.recoveryReason, 'idb-blocked', 'reports idb-blocked');
    assert(events.some((e) => e.type === 'blocked'), 'blocked event emitted');
    repo2.close();
  });

  // 6. Concurrent update/update, delete/update, delete/delete
  await test('Concurrent update/update, delete/update, and delete/delete enforce OCC cleanly', async () => {
    installMockLocalStorage();
    const idb = new MockIndexedDBFactory();
    const tabA = makeRepo(idb);
    const tabB = makeRepo(idb);
    const initA = await tabA.init();
    await tabB.init();

    const created = await tabA.upsertEntity({
      storeName: 'quizzes',
      mode: 'create',
      record: makeQuiz('quiz-1', 'Initial'),
      expectedWorkspaceEpoch: initA.meta.workspaceEpoch,
    });
    assert(created.ok && created.record, 'quiz created');
    const v1 = created.record!;

    // Concurrent update/update: Tab A wins, Tab B rejected
    const updA = await tabA.upsertEntity({
      storeName: 'quizzes',
      mode: 'update',
      record: { ...v1, title: 'Tab A Edit' },
      expectedWorkspaceEpoch: initA.meta.workspaceEpoch,
      expectedRev: v1.rev,
      expectedGen: v1.gen,
    });
    assert(updA.ok && updA.record?.rev === 2, 'Tab A updated to rev 2');

    const updB = await tabB.upsertEntity({
      storeName: 'quizzes',
      mode: 'update',
      record: { ...v1, title: 'Tab B Stale Edit' },
      expectedWorkspaceEpoch: initA.meta.workspaceEpoch,
      expectedRev: v1.rev,
      expectedGen: v1.gen,
    });
    assert(!updB.ok && updB.reason === 'stale-revision', 'Tab B rejected stale-revision');

    // Update committed first -> stale delete rejected
    const staleDel = await tabB.deleteEntity({
      storeName: 'quizzes',
      id: 'quiz-1',
      expectedWorkspaceEpoch: initA.meta.workspaceEpoch,
      expectedRev: v1.rev!,
      expectedGen: v1.gen,
    });
    assert(!staleDel.ok && staleDel.reason === 'stale-revision', 'stale delete rejected');

    // Valid delete by Tab A
    const delA = await tabA.deleteEntity({
      storeName: 'quizzes',
      id: 'quiz-1',
      expectedWorkspaceEpoch: initA.meta.workspaceEpoch,
      expectedRev: updA.record!.rev!,
      expectedGen: updA.record!.gen,
    });
    assert(delA.ok && delA.deletedRev === 3, 'delete wrote tombstone rev 3');

    // Concurrent delete/delete -> idempotent success
    const delB = await tabB.deleteEntity({
      storeName: 'quizzes',
      id: 'quiz-1',
      expectedWorkspaceEpoch: initA.meta.workspaceEpoch,
      expectedRev: updA.record!.rev!,
      expectedGen: updA.record!.gen,
    });
    assert(delB.ok && delB.alreadyDeleted === true && delB.noop === true, 'second delete is idempotent');

    // Stale update after delete -> rejected by tombstone
    const resurrect = await tabB.upsertEntity({
      storeName: 'quizzes',
      mode: 'update',
      record: { ...updA.record!, title: 'Zombie!' },
      expectedWorkspaceEpoch: initA.meta.workspaceEpoch,
      expectedRev: updA.record!.rev,
      expectedGen: updA.record!.gen,
    });
    assert(!resurrect.ok && resurrect.reason === 'deleted', 'cannot resurrect deleted quiz');
    tabA.close();
    tabB.close();
  });

  // 7. Tombstone protection across ALL 5 entity types
  await test('Tombstone protection blocks resurrection across all 5 entity stores', async () => {
    installMockLocalStorage();
    const idb = new MockIndexedDBFactory();
    const repo = makeRepo(idb);
    const init = await repo.init();
    const epoch = init.meta.workspaceEpoch;

    const fixtures: Array<{ storeName: EntityStoreName; rec: KnowledgeDocument | ChatConversation | DocumentInsights | ConnectionsAnalysis | QuizRecord }> = [
      { storeName: 'documents', rec: makeDoc('d-t') },
      { storeName: 'conversations', rec: makeConv('c-t') },
      { storeName: 'insights', rec: makeInsight('i-t') },
      { storeName: 'connections', rec: makeConn('x-t') },
      { storeName: 'quizzes', rec: makeQuiz('q-t') },
    ];

    for (const { storeName, rec } of fixtures) {
      const c = await repo.upsertEntity({ storeName, mode: 'create', record: rec, expectedWorkspaceEpoch: epoch });
      assert(c.ok && c.record, `created ${storeName}`);
      const d = await repo.deleteEntity({
        storeName,
        id: rec.id,
        expectedWorkspaceEpoch: epoch,
        expectedRev: c.record!.rev!,
        expectedGen: c.record!.gen,
      });
      assert(d.ok, `deleted ${storeName}`);

      const updRes = await repo.upsertEntity({
        storeName,
        mode: 'update',
        record: c.record!,
        expectedWorkspaceEpoch: epoch,
        expectedRev: c.record!.rev,
        expectedGen: c.record!.gen,
      });
      assert(!updRes.ok && updRes.reason === 'deleted', `${storeName} update blocked by tombstone`);

      const createReuse = await repo.upsertEntity({
        storeName,
        mode: 'create',
        record: rec,
        expectedWorkspaceEpoch: epoch,
      });
      assert(!createReuse.ok && createReuse.reason === 'deleted', `${storeName} create reuse blocked without opt-in`);
    }

    // Verify missing-or-deleted blocks update even after tombstone is pruned!
    idb.getDbRaw('memora_db')!.stores.get('tombstones')!.data.clear();
    const afterPrune = await repo.upsertEntity({
      storeName: 'quizzes',
      mode: 'update',
      record: { ...makeQuiz('q-t'), rev: 1 },
      expectedWorkspaceEpoch: epoch,
      expectedRev: 1,
    });
    assert(!afterPrune.ok && afterPrune.reason === 'missing-or-deleted', 'update still blocked after tombstone prune');
    repo.close();
  });

  // 8. Same-ID recreation & generation validation (even after tombstone pruning!)
  await test('Same-ID recreation assigns monotonic rev and new gen, blocking stale tabs even after prune', async () => {
    installMockLocalStorage();
    const idb = new MockIndexedDBFactory();
    const repo = makeRepo(idb);
    const init = await repo.init();
    const epoch = init.meta.workspaceEpoch;

    const c1 = await repo.upsertEntity({
      storeName: 'documents',
      mode: 'create',
      record: makeDoc('sample-cognitive-load', 'Sample V1'),
      expectedWorkspaceEpoch: epoch,
    });
    assert(c1.ok && c1.record, 'created sample doc');
    const oldRec = c1.record!;

    await repo.deleteEntity({
      storeName: 'documents',
      id: oldRec.id,
      expectedWorkspaceEpoch: epoch,
      expectedRev: oldRec.rev!,
      expectedGen: oldRec.gen,
    });

    // Recreate with allowRecreateDeleted: true while tombstone exists -> rev = 3, new gen
    const c2 = await repo.upsertEntity({
      storeName: 'documents',
      mode: 'create',
      record: makeDoc('sample-cognitive-load', 'Sample V2'),
      expectedWorkspaceEpoch: epoch,
      allowRecreateDeleted: true,
    });
    assert(c2.ok && c2.record, 'recreated sample doc');
    assertEqual(c2.record!.rev, 3, 'monotonic rev = deletedRev + 1');
    assert(c2.record!.gen !== oldRec.gen, 'brand new gen assigned');

    // Now delete, prune tombstone, recreate at rev = 1 with fresh gen
    await repo.deleteEntity({
      storeName: 'documents',
      id: oldRec.id,
      expectedWorkspaceEpoch: epoch,
      expectedRev: c2.record!.rev!,
      expectedGen: c2.record!.gen,
    });
    idb.getDbRaw('memora_db')!.stores.get('tombstones')!.data.clear();
    const c3 = await repo.upsertEntity({
      storeName: 'documents',
      mode: 'create',
      record: makeDoc('sample-cognitive-load', 'Sample V3 After Prune'),
      expectedWorkspaceEpoch: epoch,
      allowRecreateDeleted: true,
    });
    assert(c3.ok && c3.record, 'recreated after prune');
    assertEqual(c3.record!.rev, 1, 'rev restarted at 1 after prune');
    assert(c3.record!.gen !== oldRec.gen, 'gen still differs from oldRec');

    // Old tab holding rev=1 & oldRec.gen is rejected by gen mismatch!
    const staleWrite = await repo.upsertEntity({
      storeName: 'documents',
      mode: 'update',
      record: { ...oldRec, title: 'Old Tab Stale Write' },
      expectedWorkspaceEpoch: epoch,
      expectedRev: oldRec.rev,
      expectedGen: oldRec.gen,
    });
    assert(!staleWrite.ok && staleWrite.reason === 'recreated-instance', 'gen check blocks stale rev=1 collision');
    repo.close();
  });

  // 9. workspaceEpoch protection across Replace, Clear All, and mutations
  await test('workspaceEpoch blocks stale tabs after Replace and Clear All', async () => {
    installMockLocalStorage();
    const idb = new MockIndexedDBFactory();
    const repo = makeRepo(idb);
    const init = await repo.init();
    const oldEpoch = init.meta.workspaceEpoch;

    const c = await repo.upsertEntity({
      storeName: 'documents',
      mode: 'create',
      record: makeDoc('doc-old'),
      expectedWorkspaceEpoch: oldEpoch,
    });
    assert(c.ok && c.record, 'created doc-old');

    const replaced = await repo.replaceWorkspace({
      snapshot: {
        documents: [makeDoc('doc-restored', 'Restored')],
        conversations: [],
        insights: [],
        connections: [],
        quizzes: [],
      },
      expectedWorkspaceEpoch: oldEpoch,
      expectedRevision: repo.getMeta().idbRevision,
    });
    assert(replaced.ok && replaced.workspaceEpoch === oldEpoch + 1, 'epoch incremented on Replace');

    // Stale mutation using oldEpoch fails
    const staleUpd = await repo.upsertEntity({
      storeName: 'documents',
      mode: 'create',
      record: makeDoc('doc-stale'),
      expectedWorkspaceEpoch: oldEpoch,
    });
    assert(!staleUpd.ok && staleUpd.reason === 'workspace-replaced', 'create blocked by stale epoch');

    const staleDel = await repo.deleteEntity({
      storeName: 'documents',
      id: 'doc-restored',
      expectedWorkspaceEpoch: oldEpoch,
      expectedRev: 1,
    });
    assert(!staleDel.ok && staleDel.reason === 'workspace-replaced', 'delete blocked by stale epoch');

    const staleCleanup = await repo.applyCleanupPlan(
      detachDocumentReferences('doc-restored', replaced.record!),
      oldEpoch
    );
    assert(!staleCleanup.ok && staleCleanup.reason === 'workspace-replaced', 'cleanup blocked by stale epoch');

    // Clear All increments epoch again
    const cleared = await repo.clearAll({
      expectedWorkspaceEpoch: replaced.workspaceEpoch!,
      expectedRevision: replaced.idbRevision!,
    });
    assert(cleared.ok && cleared.workspaceEpoch === oldEpoch + 2, 'epoch incremented on Clear All');

    const staleClear = await repo.clearAll({
      expectedWorkspaceEpoch: replaced.workspaceEpoch!,
      expectedRevision: replaced.idbRevision!,
    });
    assert(!staleClear.ok && staleClear.reason === 'workspace-replaced', 'stale clear blocked');
    repo.close();
  });

  // 10. Complete Fallback-to-IndexedDB synchronization INCLUDING deletions & tombstones
  await test('Fallback-to-IndexedDB sync removes zombie records, syncs empty stores, and copies tombstones', async () => {
    const ls = installMockLocalStorage();
    const idb = new MockIndexedDBFactory();

    // Step 1: Start in fallback (IDB unavailable before migration)
    idb.failOpenError = new Error('TEMP_DOWN');
    const fb = makeRepo(idb);
    const fbInit = await fb.init();
    assertEqual(fbInit.mode, 'localstorage-fallback', 'starts in fallback');

    const dKeep = await fb.upsertEntity({
      storeName: 'documents',
      mode: 'create',
      record: makeDoc('doc-keep', 'Keep'),
      expectedWorkspaceEpoch: fbInit.meta.workspaceEpoch,
    });
    const dDel = await fb.upsertEntity({
      storeName: 'documents',
      mode: 'create',
      record: makeDoc('doc-del', 'Delete Me'),
      expectedWorkspaceEpoch: fbInit.meta.workspaceEpoch,
    });
    const qDel = await fb.upsertEntity({
      storeName: 'quizzes',
      mode: 'create',
      record: makeQuiz('quiz-empty', 'Will empty store'),
      expectedWorkspaceEpoch: fbInit.meta.workspaceEpoch,
    });
    assert(dKeep.ok && dDel.ok && qDel.ok, 'created fallback items');

    // Delete doc-del and quiz-empty (emptying quizzes store!)
    await fb.deleteEntity({
      storeName: 'documents',
      id: 'doc-del',
      expectedWorkspaceEpoch: fbInit.meta.workspaceEpoch,
      expectedRev: dDel.record!.rev!,
      expectedGen: dDel.record!.gen,
    });
    await fb.deleteEntity({
      storeName: 'quizzes',
      id: 'quiz-empty',
      expectedWorkspaceEpoch: fbInit.meta.workspaceEpoch,
      expectedRev: qDel.record!.rev!,
      expectedGen: qDel.record!.gen,
    });
    fb.close();

    // Pre-seed IDB with stale zombie records (simulating pre-existing uncommitted store contents)
    idb.failOpenError = null;
    const seedReq = idb.open('memora_db', 1);
    await new Promise<void>((resolve) => {
      seedReq.onupgradeneeded = () => {
        const db = seedReq.result;
        for (const s of ['documents', 'conversations', 'insights', 'connections', 'quizzes']) {
          db.createObjectStore(s, { keyPath: 'id' });
        }
        db.createObjectStore('tombstones', { keyPath: 'key' });
        db.createObjectStore('meta', { keyPath: 'key' });
      };
      seedReq.onsuccess = () => {
        const tx = seedReq.result.transaction(['documents', 'quizzes'], 'readwrite');
        tx.objectStore('documents').put(makeDoc('doc-zombie', 'Zombie Doc'));
        tx.objectStore('documents').put(makeDoc('doc-del', 'Should Be Gone'));
        tx.objectStore('quizzes').put(makeQuiz('quiz-zombie', 'Zombie Quiz'));
        tx.oncomplete = () => {
          seedReq.result.close();
          resolve();
        };
      };
    });

    // Now IDB becomes available -> full-store sync runs!
    const syncedRepo = makeRepo(idb);
    const syncInit = await syncedRepo.init();
    assertEqual(syncInit.mode, 'indexeddb', 'upgraded to IDB');
    assertEqual(syncInit.snapshot.documents.map((d) => d.id), ['doc-keep'], 'zombie & deleted docs removed');
    assertEqual(syncInit.snapshot.quizzes.length, 0, 'empty quizzes store synced accurately');
    assert(Boolean(syncInit.tombstones['documents:doc-del']), 'document tombstone synced');
    assert(Boolean(syncInit.tombstones['quizzes:quiz-empty']), 'quiz tombstone synced');

    // Confirm stale resurrection blocked in IDB after sync
    const resurrect = await syncedRepo.upsertEntity({
      storeName: 'documents',
      mode: 'update',
      record: { ...dDel.record!, title: 'Zombie Back' },
      expectedWorkspaceEpoch: syncInit.meta.workspaceEpoch,
      expectedRev: dDel.record!.rev,
      expectedGen: dDel.record!.gen,
    });
    assert(!resurrect.ok && resurrect.reason === 'deleted', 'synced tombstone blocks resurrection');
    assertEqual(getStorageMeta().fallbackPendingSync, false, 'fallbackPendingSync cleared');
    assert(ls.getItem(STORAGE_KEYS.documents) !== null, 'legacy localStorage preserved');
    syncedRepo.close();
  });

  // 11. Web Locks acquisition timeout (zero writes!)
  await test('Web Locks acquisition timeout aborts cleanly with phase=acquiring and zero writes', async () => {
    const locks = new MockLockManager();
    let releaseBlocker!: () => void;
    const blockerReady = new Promise<void>((resolve) => {
      void locks.request('test_lock', { mode: 'exclusive' }, async () => {
        resolve();
        await new Promise<void>((r) => {
          releaseBlocker = r;
        });
      });
    });
    await blockerReady;

    let callbackRan = false;
    const res = await runWithTwoPhaseLock(
      locks as unknown as LockManager,
      'test_lock',
      { acquireTimeoutMs: 80 },
      async () => {
        callbackRan = true;
        return 'should-not-run';
      }
    );
    releaseBlocker();

    assert(!res.ok, 'lock acquisition must fail on timeout');
    if (!res.ok) {
      assertEqual(res.reason, 'lock-timeout', 'reason is lock-timeout');
      assertEqual(res.phase, 'acquiring', 'phase is acquiring');
      assertEqual(res.safeToRetry, true, 'safeToRetry is true');
    }
    assertEqual(callbackRan, false, 'critical section never executed');
  });

  // 12. Critical section completing after 5 seconds (real >5s timer!)
  await test('Web Locks critical section completing after 5 seconds finishes cleanly (no false timeout)', async () => {
    const locks = new MockLockManager();
    let slowNoticeCount = 0;
    const start = Date.now();
    const res = await runWithTwoPhaseLock(
      locks as unknown as LockManager,
      'long_lock',
      {
        acquireTimeoutMs: 5_000,
        slowWarningMs: 1_000,
        onSlowExecution: () => {
          slowNoticeCount += 1;
        },
      },
      async () => {
        await new Promise((r) => setTimeout(r, 5_150));
        return 'saved-ok';
      }
    );
    const elapsed = Date.now() - start;
    assert(elapsed >= 5_000, `elapsed ${elapsed}ms should exceed 5s`);
    assert(res.ok && res.value === 'saved-ok', 'critical section completed cleanly');
    assertEqual(res.phase, 'completed', 'phase is completed');
    assert(slowNoticeCount >= 1, 'slow execution warning fired without aborting');
  });

  // 13. Read-only degraded modes (no Web Locks / no BroadcastChannel / second tab active)
  await test('Degraded fallback modes enforce read-only when Web Locks are absent', async () => {
    installMockLocalStorage();
    const idb = new MockIndexedDBFactory();
    idb.failOpenError = new Error('NO_IDB');

    // Neither Web Locks nor BroadcastChannel
    const strictRepo = makeRepo(idb, { locks: null, broadcastChannelCtor: null });
    const strictInit = await strictRepo.init();
    assertEqual(strictInit.mode, 'fallback-readonly-no-locks', 'strict read-only mode');
    assertEqual(strictInit.recoveryReason, 'no-locks-no-broadcast', 'correct reason');
    const denied = await strictRepo.upsertEntity({
      storeName: 'documents',
      mode: 'create',
      record: makeDoc('d-no'),
      expectedWorkspaceEpoch: strictInit.meta.workspaceEpoch,
    });
    assert(!denied.ok && denied.reason === 'readonly-mode', 'writes blocked');
    strictRepo.close();

    // No Web Locks, BroadcastChannel detects second active tab
    const MockBC = createBroadcastHub();
    const tab1 = makeRepo(idb, { locks: null, broadcastChannelCtor: MockBC, presenceWaitMs: 60 });
    const init1 = await tab1.init();
    assertEqual(init1.mode, 'localstorage-fallback', 'first tab enters fallback');

    const tab2 = makeRepo(idb, { locks: null, broadcastChannelCtor: MockBC, presenceWaitMs: 80 });
    const init2 = await tab2.init();
    assertEqual(init2.mode, 'fallback-readonly-no-locks', 'second tab forced read-only');
    assertEqual(init2.recoveryReason, 'another-tab-active', 'detects active first tab');
    tab1.close();
    tab2.close();
  });

  // 14. Connection onversionchange event & fallback Replace rollback-failed recovery
  await test('onversionchange notifies listener and failed fallback rollback enters replace-partial-error', async () => {
    const ls = installMockLocalStorage();
    const idb = new MockIndexedDBFactory();
    const events: ConnectionEvent[] = [];
    const repo = makeRepo(idb, { onConnectionEvent: (e) => events.push(e) });
    await repo.init();
    idb.triggerVersionChange('memora_db');
    assert(events.some((e) => e.type === 'version-change'), 'onversionchange event fired');
    repo.close();

    // Fallback Replace rollback failure: first key (conversations) writes, second key (documents) fails,
    // and rollback of conversations also fails with QuotaExceededError.
    let convWriteCount = 0;
    let failStage: 'none' | 'doc-write-and-rollback' = 'none';
    const ls2 = installMockLocalStorage({
      failSet: (k) => {
        if (failStage !== 'doc-write-and-rollback') return false;
        if (k === STORAGE_KEYS.conversations) {
          convWriteCount += 1;
          return convWriteCount >= 2; // write #1 succeeds, rollback write #2 fails!
        }
        return k === STORAGE_KEYS.documents;
      },
    });
    ls2.setItem(STORAGE_KEYS.documents, JSON.stringify([makeDoc('orig-doc', 'Original')]));
    ls2.setItem(STORAGE_KEYS.conversations, JSON.stringify([makeConv('orig-chat', 'Original Chat')]));
    ls2.setItem(TOMBSTONES_KEY, JSON.stringify({}));
    saveStorageMeta({
      schemaVersion: 1,
      activeBackend: 'localstorage-fallback',
      workspaceEpoch: 1,
      idbRevision: 0,
      fallbackRevision: 1,
      fallbackPendingSync: true,
      v1BackupRetained: true,
    });
    const idbDown = new MockIndexedDBFactory();
    idbDown.failOpenError = new Error('NO_IDB');
    const fbRepo = makeRepo(idbDown);
    const fbInit = await fbRepo.init();
    failStage = 'doc-write-and-rollback';
    const replaceRes = await fbRepo.replaceWorkspace({
      snapshot: {
        documents: [makeDoc('new-doc', 'Incoming')],
        conversations: [], // shrinks first so it writes before documents fails!
        insights: [],
        connections: [],
        quizzes: [],
      },
      expectedWorkspaceEpoch: fbInit.meta.workspaceEpoch,
      expectedRevision: fbInit.meta.fallbackRevision,
    });
    assert(!replaceRes.ok && replaceRes.reason === 'rollback-failed', 'detects rollback failure');
    assertEqual(fbRepo.getMode(), 'replace-partial-error', 'enters replace-partial-error');
    const recovery = fbRepo.getPartialReplaceRecoverySnapshot();
    assert(recovery && recovery[STORAGE_KEYS.documents]?.includes('orig-doc'), 'in-memory snapshot preserved');
    assert(recovery && recovery[STORAGE_KEYS.conversations]?.includes('orig-chat'), 'in-memory conv snapshot preserved');

    // Recovery succeeds once storage space returns
    failStage = 'none';
    const retry = await fbRepo.retryPartialReplaceRollback();
    assert(retry.ok && retry.failedKeys.length === 0, 'manual rollback retry succeeds');
    assertEqual(fbRepo.getMode(), 'localstorage-fallback', 'exits recovery mode cleanly');
    assert(ls2.getItem(STORAGE_KEYS.documents)?.includes('orig-doc'), 'original doc restored');
    assertEqual(Object.keys(getTombstonesMap()).length, 0, 'tombstones valid');
    fbRepo.close();
  });

  console.log(`\nCheckpoint 2 tests complete: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    throw new Error(`${failed} test(s) failed`);
  }
}

void run().catch((err) => {
  console.error(err);
  const proc = (globalThis as { process?: { exitCode?: number } }).process;
  if (proc) proc.exitCode = 1;
});
