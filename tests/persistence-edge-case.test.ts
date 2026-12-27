import type {
  AppSettings,
  KnowledgeDocument,
  StorageMeta,
} from '../src/types';
import { WorkspaceRepository } from '../src/lib/persistence';
import { WorkspaceController } from '../src/lib/workspaceController';
import {
  getStorageMeta,
  saveStorageMeta,
  STORAGE_KEYS,
  STORAGE_META_KEY,
} from '../src/lib/storage';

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
  dbs = new Map<string, { version: number; stores: Map<string, MockStoreDef> }>();
  writeCount = 0;

  open(name: string, version = 1): IDBOpenDBRequest {
    const req: Record<string, unknown> = {
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
      onblocked: null,
    };
    queueMicrotask(() => {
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
          if (mode === 'readwrite') {
            self.writeCount += 1;
          }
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

function makeDoc(id: string, title = `Doc ${id}`): KnowledgeDocument {
  return {
    id,
    title,
    fileName: `${id}.txt`,
    fileType: 'txt',
    sizeBytes: 120,
    wordCount: 20,
    pageCount: 1,
    pages: [{ pageNumber: 1, text: `Content of ${id}.` }],
    uploadedAt: '2026-12-20T10:00:00.000Z',
    isSample: false,
    category: 'Research',
    excerpt: `Content of ${id}.`,
  };
}

const sampleDoc: KnowledgeDocument = {
  ...makeDoc('sample-1', 'Sample Guide'),
  isSample: true,
};

const baseSettings: AppSettings = {
  theme: 'dark',
  responseStyle: 'balanced',
  sampleDismissed: false,
};

function makeRepo(idb: MockIDB) {
  return new WorkspaceRepository({
    indexedDB: idb as unknown as IDBFactory,
    locks: new MockLocks() as unknown as LockManager,
  });
}

async function run() {
  // 1. Wiped/evicted IndexedDB after successful migration (empty IDB, missing idbMeta)
  await test('1. Wiped IDB with migrated localStorage meta enters recovery-readonly without mutating state', async () => {
    const ls = installMockLocalStorage();
    const legacyJson = JSON.stringify([makeDoc('legacy-doc', 'Legacy Snapshot Doc')]);
    ls.setItem(STORAGE_KEYS.documents, legacyJson);

    const priorIdb = new MockIDB();
    const priorRepo = makeRepo(priorIdb);
    const first = await priorRepo.init();
    assertEqual(first.mode, 'indexeddb', 'initial migration succeeds');

    const added = await priorRepo.upsertEntity({
      storeName: 'documents',
      mode: 'create',
      record: makeDoc('newer-doc', 'Newer IDB Doc'),
      expectedWorkspaceEpoch: first.meta.workspaceEpoch,
    });
    assert(added.ok, 'write to IDB succeeds');
    const savedMetaRaw = ls.getItem(STORAGE_META_KEY);
    assert(savedMetaRaw !== null, 'mirrored meta exists in localStorage');
    const savedMeta = JSON.parse(savedMetaRaw) as StorageMeta;
    assertEqual(savedMeta.schemaVersion, 2, 'mirrored meta is v2');
    assertEqual(savedMeta.lastIdbSummary?.documents, 1, 'summary recorded migrated doc');

    // Simulate browser wiping/evicting IndexedDB while localStorage survives intact
    const wipedIdb = new MockIDB();
    const repoAfterWipe = makeRepo(wipedIdb);
    const recovered = await repoAfterWipe.init();

    assertEqual(recovered.mode, 'recovery-readonly', 'must enter recovery-readonly');
    assertEqual(recovered.recoveryReason, 'idb-meta-missing', 'reason is idb-meta-missing');
    assertEqual(recovered.meta.idbRevision, savedMeta.idbRevision, 'preserves last known idbRevision');
    assertEqual(recovered.meta.lastIdbSummary?.documents, 1, 'preserves last known summary (not overwritten with 0)');
    assertEqual(ls.getItem(STORAGE_META_KEY), savedMetaRaw, 'localStorage meta untouched byte-for-byte');
    assertEqual(ls.getItem(STORAGE_KEYS.documents), legacyJson, 'legacy snapshot untouched');
    assertEqual(wipedIdb.writeCount, 0, 'zero readwrite transactions executed on wiped IDB');

    // Confirm mutations are strictly blocked
    const writeAttempt = await repoAfterWipe.upsertEntity({
      storeName: 'documents',
      mode: 'create',
      record: makeDoc('blocked-doc'),
      expectedWorkspaceEpoch: recovered.meta.workspaceEpoch,
    });
    assert(!writeAttempt.ok && writeAttempt.reason === 'readonly-mode', 'upsert blocked in recovery-readonly');

    const replaceAttempt = await repoAfterWipe.replaceWorkspace({
      snapshot: { documents: [], conversations: [], insights: [], connections: [], quizzes: [] },
      expectedWorkspaceEpoch: recovered.meta.workspaceEpoch,
      expectedRevision: recovered.meta.idbRevision,
    });
    assert(!replaceAttempt.ok && replaceAttempt.reason === 'readonly-mode', 'replace blocked in recovery-readonly');

    const clearAttempt = await repoAfterWipe.clearAll({
      expectedWorkspaceEpoch: recovered.meta.workspaceEpoch,
      expectedRevision: recovered.meta.idbRevision,
    });
    assert(!clearAttempt.ok && clearAttempt.reason === 'readonly-mode', 'clearAll blocked in recovery-readonly');
  });

  // 2. Missing idbMeta while IndexedDB still contains live entity records
  await test('2. Missing idbMeta with surviving IDB records exposes records read-only and blocks writes', async () => {
    const ls = installMockLocalStorage();
    const idb = new MockIDB();
    const repo = makeRepo(idb);
    const first = await repo.init();
    assertEqual(first.mode, 'indexeddb', 'initial boot writable');

    const added = await repo.upsertEntity({
      storeName: 'documents',
      mode: 'create',
      record: makeDoc('surviving-doc', 'Surviving Record'),
      expectedWorkspaceEpoch: first.meta.workspaceEpoch,
    });
    assert(added.ok, 'document saved');
    const savedMetaRaw = ls.getItem(STORAGE_META_KEY);

    // Corrupt/remove only the workspace_meta record inside IndexedDB
    const metaStore = idb.dbs.get('memora_db')!.stores.get('meta')!;
    metaStore.data.delete('workspace_meta');
    idb.writeCount = 0;

    const reopened = await makeRepo(idb).init();
    assertEqual(reopened.mode, 'recovery-readonly', 'must enter recovery-readonly');
    assertEqual(reopened.recoveryReason, 'idb-meta-missing', 'reason is idb-meta-missing');
    assertEqual(reopened.snapshot.documents.length, 1, 'surviving IDB document exposed read-only');
    assertEqual(reopened.snapshot.documents[0].id, 'surviving-doc', 'correct document preserved');
    assert(
      (reopened.message ?? '').toLowerCase().includes('remaining records'),
      'message notes surviving records'
    );
    assertEqual(ls.getItem(STORAGE_META_KEY), savedMetaRaw, 'localStorage meta untouched');
    assertEqual(idb.writeCount, 0, 'no write transactions executed');
  });

  // 3. Invalid/malformed idbMeta when localStorage says schemaVersion: 2
  await test('3. Malformed idbMeta values enter recovery-readonly instead of accepting inconsistent meta', async () => {
    const invalidMetas: Array<{ label: string; value: Record<string, unknown> }> = [
      { label: 'wrong schemaVersion', value: { key: 'workspace_meta', schemaVersion: 1, workspaceEpoch: 1, idbRevision: 2 } },
      { label: 'non-integer idbRevision', value: { key: 'workspace_meta', schemaVersion: 2, workspaceEpoch: 1, idbRevision: 2.5 } },
      { label: 'negative idbRevision', value: { key: 'workspace_meta', schemaVersion: 2, workspaceEpoch: 1, idbRevision: -1 } },
      { label: 'zero workspaceEpoch', value: { key: 'workspace_meta', schemaVersion: 2, workspaceEpoch: 0, idbRevision: 2 } },
      { label: 'missing workspaceEpoch', value: { key: 'workspace_meta', schemaVersion: 2, idbRevision: 2 } },
    ];

    for (const testCase of invalidMetas) {
      const ls = installMockLocalStorage();
      const idb = new MockIDB();
      const repo = makeRepo(idb);
      await repo.init();
      const savedMetaRaw = ls.getItem(STORAGE_META_KEY);

      idb.dbs.get('memora_db')!.stores.get('meta')!.data.set('workspace_meta', testCase.value);
      idb.writeCount = 0;

      const res = await makeRepo(idb).init();
      assertEqual(res.mode, 'recovery-readonly', `${testCase.label}: enters recovery-readonly`);
      assertEqual(res.recoveryReason, 'idb-meta-missing', `${testCase.label}: sets recoveryReason`);
      assertEqual(ls.getItem(STORAGE_META_KEY), savedMetaRaw, `${testCase.label}: localStorage meta untouched`);
      assertEqual(idb.writeCount, 0, `${testCase.label}: zero IDB writes`);
    }
  });

  // 4. Controller refuses to seed sample docs and allows read-only frozen legacy snapshot view/export
  await test('4. Controller stays read-only on missing idbMeta, skips sample seeding, and supports frozen snapshot view/export', async () => {
    const ls = installMockLocalStorage();
    const legacyDoc = makeDoc('legacy-1', 'Frozen Legacy Doc');
    ls.setItem(STORAGE_KEYS.documents, JSON.stringify([legacyDoc]));
    const seedMeta: StorageMeta = {
      schemaVersion: 2,
      activeBackend: 'indexeddb',
      workspaceEpoch: 3,
      idbRevision: 12,
      fallbackRevision: 0,
      fallbackPendingSync: false,
      v1BackupRetained: true,
      v1SnapshotAt: '2026-12-20T09:00:00.000Z',
      migratedAt: '2026-12-20T09:00:00.000Z',
      lastIdbWriteAt: '2026-12-25T15:00:00.000Z',
      lastIdbSummary: { documents: 5, conversations: 2, insights: 1, connections: 0, quizzes: 3 },
    };
    saveStorageMeta(seedMeta);

    const wipedIdb = new MockIDB();
    const ctrl = new WorkspaceController(makeRepo(wipedIdb));
    const state = await ctrl.hydrate(baseSettings, [sampleDoc]);

    assertEqual(state.mode, 'recovery-readonly', 'controller enters recovery-readonly');
    assertEqual(state.recoveryReason, 'idb-meta-missing', 'controller surfaces recoveryReason');
    assertEqual(state.snapshot.documents.length, 0, 'does not seed sample docs over wiped workspace');
    assertEqual(state.meta.lastIdbSummary?.documents, 5, 'preserves last recorded summary');
    assertEqual(wipedIdb.writeCount, 0, 'no IDB write transactions');

    // Read-only legacy view & export work cleanly without mutating storage
    ctrl.viewFrozenLegacySnapshotReadOnly();
    assertEqual(ctrl.getState().snapshot.documents.length, 1, 'frozen legacy doc viewable read-only');
    assertEqual(ctrl.getState().snapshot.documents[0].id, 'legacy-1', 'frozen doc matches');
    const recoveryJson = ctrl.buildRecoveryExportJson();
    assert(recoveryJson !== null && recoveryJson.includes('legacy-1'), 'recovery export includes legacy doc');

    const addRes = await ctrl.addDocuments([makeDoc('blocked-add')]);
    assert(!addRes.ok, 'controller rejects addDocuments in recovery-readonly');
    assertEqual(getStorageMeta().idbRevision, 12, 'localStorage meta remains intact');
  });

  // 5. Case 1, Case 2, and valid Case 3 continue working without regressions
  await test('5. Valid Case 1 self-heal, Case 2 fresh migration, and Case 3 normal boot remain intact', async () => {
    // Case 2: Fresh install migrates cleanly when idbMeta is absent and localMeta is v1
    const ls1 = installMockLocalStorage();
    ls1.setItem(STORAGE_KEYS.documents, JSON.stringify([makeDoc('fresh-doc')]));
    const idb1 = new MockIDB();
    const freshInit = await makeRepo(idb1).init();
    assertEqual(freshInit.mode, 'indexeddb', 'Case 2 fresh migration writable');
    assertEqual(freshInit.snapshot.documents.length, 1, 'Case 2 migrated document');

    // Case 3: Normal already-migrated boot with valid idbMeta succeeds
    const normalBoot = await makeRepo(idb1).init();
    assertEqual(normalBoot.mode, 'indexeddb', 'Case 3 valid idbMeta writable');
    assertEqual(normalBoot.snapshot.documents[0].id, 'fresh-doc', 'Case 3 loaded document');

    // Case 1: localStorage meta cleared while valid v2 idbMeta exists self-heals
    ls1.removeItem(STORAGE_META_KEY);
    const healed = await makeRepo(idb1).init();
    assertEqual(healed.mode, 'indexeddb', 'Case 1 self-heal writable');
    assertEqual(healed.snapshot.documents[0].id, 'fresh-doc', 'Case 1 preserved document');
    assertEqual(getStorageMeta().schemaVersion, 2, 'Case 1 restored v2 meta mirror');
  });

  console.log(`\nPersistence edge-case tests complete: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    throw new Error(`${failed} test(s) failed`);
  }
}

void run().catch((err) => {
  console.error(err);
  const proc = (globalThis as { process?: { exitCode?: number } }).process;
  if (proc) proc.exitCode = 1;
});
