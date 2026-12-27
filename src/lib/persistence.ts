import type {
  AppSettings,
  ConnectionsAnalysis,
  DeletionTombstone,
  DocumentInsights,
  EntityStoreName,
  EntityWriteResult,
  KnowledgeDocument,
  MutationMode,
  PersistenceBackend,
  PersistenceMode,
  QuizRecord,
  StorageMeta,
  StorageStatusInfo,
  WorkspaceSnapshot,
  WorkspaceSummaryCounts,
} from '../types';
import {
  clearLegacyDataKeys,
  clearTombstonesKey,
  computeStoreManifest,
  computeWorkspaceSummary,
  createEntityGen,
  estimateOtherLocalStorageUtf16Bytes,
  estimateSerializedUtf16Bytes,
  FALLBACK_ADVISORY_REPLACE_BYTES,
  FALLBACK_MAX_TOMBSTONES,
  getStorageMeta,
  getTombstonesMap,
  hasLegacyDataKeys,
  probeBestEffortLocalStorageHeadroom,
  pruneTombstonesMap,
  restoreRawSnapshot,
  safeReadRawSnapshot,
  saveStorageMeta,
  saveTombstonesMap,
  storage,
  STORAGE_KEYS,
  STORAGE_META_KEY,
  TOMBSTONES_KEY,
  type StoreManifestEntry,
} from './storage';
import type { MergeWriteOperation } from './backupSchema';
import type { DocumentCleanupPlan } from './documentCleanup';

export const DB_NAME = 'memora_db';
export const DB_VERSION = 1;
export const OPEN_TIMEOUT_MS = 5_000;
export const FALLBACK_LOCK_NAME = 'memora_fallback_write';
export const FALLBACK_LOCK_ACQUIRE_TIMEOUT_MS = 5_000;
export const FALLBACK_PRESENCE_CHANNEL = 'memora_fallback_presence';
export const TOMBSTONE_RETENTION_DAYS = 90;
export const IDB_MAX_TOMBSTONES = 5_000;

export const ENTITY_STORE_NAMES: readonly EntityStoreName[] = [
  'documents',
  'conversations',
  'insights',
  'connections',
  'quizzes',
] as const;

const ALL_STORE_NAMES = [...ENTITY_STORE_NAMES, 'tombstones', 'meta'] as const;
const WORKSPACE_META_KEY = 'workspace_meta';

type VersionedEntity = { id: string; rev?: number; gen?: string };

interface IdbWorkspaceMeta extends StorageMeta {
  key: string;
  syncState?: 'committed';
  syncedFromFallbackRevision?: number;
  syncManifest?: Record<EntityStoreName, StoreManifestEntry>;
  tombstoneKeys?: string[];
  syncedAt?: string;
}

export type ConnectionEvent =
  | { type: 'version-change'; message: string }
  | { type: 'blocked'; message: string }
  | { type: 'unexpected-close'; message: string }
  | { type: 'slow-fallback-write'; message: string }
  | { type: 'external-storage-change'; key: string | null };

export interface InitResult {
  mode: PersistenceMode;
  backend: PersistenceBackend;
  snapshot: WorkspaceSnapshot;
  tombstones: Record<string, DeletionTombstone>;
  meta: StorageMeta;
  recoveryReason?:
    | 'idb-unavailable'
    | 'idb-blocked'
    | 'idb-timeout'
    | 'idb-meta-missing'
    | 'sync-conflict'
    | 'no-locks-no-broadcast'
    | 'another-tab-active';
  message?: string;
  webLocksAvailable: boolean;
  broadcastChannelAvailable: boolean;
}

export interface LockResult<T> {
  ok: true;
  value: T;
  phase: 'completed';
}

export interface LockFailure {
  ok: false;
  reason: 'lock-timeout' | 'lock-unavailable' | 'lock-error';
  phase: 'acquiring' | 'acquired' | 'completed';
  safeToRetry: boolean;
  message: string;
}

export interface RepositoryOptions {
  indexedDB?: IDBFactory | null;
  locks?: LockManager | null;
  broadcastChannelCtor?: typeof BroadcastChannel | null;
  openTimeoutMs?: number;
  lockAcquireTimeoutMs?: number;
  slowWriteWarningMs?: number;
  presenceWaitMs?: number;
  onConnectionEvent?: (event: ConnectionEvent) => void;
  /** Optional hook strictly for testing sync failure / interruption paths. */
  afterIdbSyncCommitHook?: () => void;
}

export interface EntityMutationInput<T extends VersionedEntity> {
  storeName: EntityStoreName;
  mode: MutationMode;
  record: T;
  expectedWorkspaceEpoch: number;
  expectedRev?: number;
  expectedGen?: string;
  allowRecreateDeleted?: boolean;
  tombstoneKeyToRemove?: string;
}

export interface EntityDeleteInput {
  storeName: EntityStoreName;
  id: string;
  expectedWorkspaceEpoch: number;
  expectedRev: number;
  expectedGen?: string;
}

export interface ReplaceWorkspaceInput {
  snapshot: WorkspaceSnapshot;
  settings?: AppSettings;
  replaceSettings?: boolean;
  expectedWorkspaceEpoch: number;
  expectedRevision: number;
  overrideAdvisoryLimit?: boolean;
}

export interface ClearAllInput {
  expectedWorkspaceEpoch: number;
  expectedRevision: number;
  alsoClearLegacyKeys?: boolean;
}

// ---------------------------------------------------------------------------
// Pure IDB Helpers (keep transaction bodies strictly synchronous!)
// ---------------------------------------------------------------------------

function makeEmptySnapshot(): WorkspaceSnapshot {
  return {
    documents: [],
    conversations: [],
    insights: [],
    connections: [],
    quizzes: [],
  };
}

function hasAnyRecords(snapshot: WorkspaceSnapshot): boolean {
  return (
    snapshot.documents.length > 0 ||
    snapshot.conversations.length > 0 ||
    snapshot.insights.length > 0 ||
    snapshot.connections.length > 0 ||
    snapshot.quizzes.length > 0
  );
}

function cloneMap<T>(obj: Record<string, T>): Record<string, T> {
  return { ...obj };
}

function tombKey(storeName: EntityStoreName, id: string): string {
  return `${storeName}:${id}`;
}

function getStorageKeyForStore(storeName: EntityStoreName): string {
  return STORAGE_KEYS[storeName];
}

function readFallbackSnapshot(): WorkspaceSnapshot {
  return {
    documents: storage.getDocuments(),
    conversations: storage.getConversations(),
    insights: storage.getInsights(),
    connections: storage.getConnections(),
    quizzes: storage.getQuizzes(),
  };
}

function readFallbackStoreArray(storeName: EntityStoreName): VersionedEntity[] {
  switch (storeName) {
    case 'documents':
      return storage.getDocuments();
    case 'conversations':
      return storage.getConversations();
    case 'insights':
      return storage.getInsights();
    case 'connections':
      return storage.getConnections();
    case 'quizzes':
      return storage.getQuizzes();
  }
}

function validateFallbackArrays(): {
  ok: true;
  snapshot: WorkspaceSnapshot;
  tombstones: Record<string, DeletionTombstone>;
} | { ok: false; error: string } {
  try {
    const snapshot: WorkspaceSnapshot = {
      documents: [],
      conversations: [],
      insights: [],
      connections: [],
      quizzes: [],
    };
    for (const storeName of ENTITY_STORE_NAMES) {
      const key = getStorageKeyForStore(storeName);
      const raw = window.localStorage.getItem(key);
      if (raw === null) continue;
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return { ok: false, error: `Stored ${storeName} data is not a valid list.` };
      }
      const seen = new Map<string, VersionedEntity>();
      for (const item of parsed) {
        if (!item || typeof item !== 'object' || typeof (item as { id?: unknown }).id !== 'string' || !(item as { id: string }).id) {
          return { ok: false, error: `Stored ${storeName} contains a record without a valid ID.` };
        }
        const typed = item as VersionedEntity;
        seen.set(typed.id, typed);
      }
      (snapshot[storeName] as unknown as VersionedEntity[]) = Array.from(seen.values());
    }
    const tombRaw = window.localStorage.getItem(TOMBSTONES_KEY);
    let tombstones: Record<string, DeletionTombstone> = {};
    if (tombRaw !== null) {
      const parsedTomb: unknown = JSON.parse(tombRaw);
      if (!parsedTomb || typeof parsedTomb !== 'object' || Array.isArray(parsedTomb)) {
        return { ok: false, error: 'Stored deletion metadata is invalid.' };
      }
      tombstones = parsedTomb as Record<string, DeletionTombstone>;
    }
    return { ok: true, snapshot, tombstones };
  } catch {
    return { ok: false, error: 'Existing browser storage data contains unreadable JSON.' };
  }
}

async function computeAllManifests(
  snapshot: WorkspaceSnapshot
): Promise<Record<EntityStoreName, StoreManifestEntry>> {
  const [documents, conversations, insights, connections, quizzes] = await Promise.all([
    computeStoreManifest('documents', snapshot.documents),
    computeStoreManifest('conversations', snapshot.conversations),
    computeStoreManifest('insights', snapshot.insights),
    computeStoreManifest('connections', snapshot.connections),
    computeStoreManifest('quizzes', snapshot.quizzes),
  ]);
  return { documents, conversations, insights, connections, quizzes };
}

function manifestsEqual(
  a: Record<EntityStoreName, StoreManifestEntry>,
  b: Record<EntityStoreName, StoreManifestEntry>
): boolean {
  for (const storeName of ENTITY_STORE_NAMES) {
    const ma = a[storeName];
    const mb = b[storeName];
    if (!ma || !mb) return false;
    if (ma.count !== mb.count) return false;
    if (ma.fingerprint !== mb.fingerprint) return false;
    if (ma.ids.length !== mb.ids.length) return false;
    for (let i = 0; i < ma.ids.length; i += 1) {
      if (ma.ids[i] !== mb.ids[i]) return false;
    }
  }
  return true;
}

function stringSetsEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  for (let i = 0; i < sa.length; i += 1) {
    if (sa[i] !== sb[i]) return false;
  }
  return true;
}

function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: string }).name;
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED';
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

function reqGet<T>(store: IDBObjectStore, key: IDBValidKey): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const req = store.get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB get failed'));
  });
}

function reqGetAll<T>(store: IDBObjectStore): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const req = store.getAll();
    req.onsuccess = () => resolve((req.result as T[]) ?? []);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB getAll failed'));
  });
}

function waitTx(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

function readIdbAll(db: IDBDatabase): Promise<{
  snapshot: WorkspaceSnapshot;
  tombstones: Record<string, DeletionTombstone>;
  idbMeta: IdbWorkspaceMeta | undefined;
}> {
  const tx = db.transaction([...ALL_STORE_NAMES], 'readonly');
  const results: {
    snapshot: WorkspaceSnapshot;
    tombstones: Record<string, DeletionTombstone>;
    idbMeta: IdbWorkspaceMeta | undefined;
  } = {
    snapshot: makeEmptySnapshot(),
    tombstones: {},
    idbMeta: undefined,
  };

  for (const storeName of ENTITY_STORE_NAMES) {
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => {
      (results.snapshot[storeName] as unknown as VersionedEntity[]) =
        (req.result as VersionedEntity[]) ?? [];
    };
  }

  const tombReq = tx.objectStore('tombstones').getAll();
  tombReq.onsuccess = () => {
    const list = (tombReq.result as DeletionTombstone[]) ?? [];
    const map: Record<string, DeletionTombstone> = {};
    for (const item of list) {
      map[item.key] = item;
    }
    results.tombstones = map;
  };

  const metaReq = tx.objectStore('meta').get(WORKSPACE_META_KEY);
  metaReq.onsuccess = () => {
    results.idbMeta = metaReq.result as IdbWorkspaceMeta | undefined;
  };

  return waitTx(tx).then(() => results);
}

// ---------------------------------------------------------------------------
// Two-Phase Web Locks Helper (separates acquisition timeout from execution)
// ---------------------------------------------------------------------------

export async function runWithTwoPhaseLock<T>(
  locks: LockManager | null | undefined,
  lockName: string,
  options: {
    acquireTimeoutMs?: number;
    slowWarningMs?: number;
    onSlowExecution?: () => void;
  },
  callback: () => Promise<T>
): Promise<LockResult<T> | LockFailure> {
  if (!locks || typeof locks.request !== 'function') {
    return {
      ok: false,
      reason: 'lock-unavailable',
      phase: 'acquiring',
      safeToRetry: false,
      message: 'Web Locks API is unavailable in this browser context.',
    };
  }

  const acquireTimeoutMs = options.acquireTimeoutMs ?? FALLBACK_LOCK_ACQUIRE_TIMEOUT_MS;
  const slowWarningMs = options.slowWarningMs ?? 3_000;
  const acquireController = new AbortController();
  let phase: 'acquiring' | 'acquired' | 'completed' = 'acquiring';
  let slowTimer: ReturnType<typeof setTimeout> | null = null;
  let acquiredOutcome: { hasValue: boolean; value?: T; hasError: boolean; error?: unknown } = {
    hasValue: false,
    hasError: false,
  };

  const acquireTimer = setTimeout(() => {
    if (phase === 'acquiring') {
      acquireController.abort();
    }
  }, acquireTimeoutMs);

  try {
    await locks.request(
      lockName,
      { mode: 'exclusive', signal: acquireController.signal },
      async () => {
        // Phase transition: lock acquired — clear acquisition timer immediately!
        // Never cancel or Promise.race away an already-running critical section.
        clearTimeout(acquireTimer);
        phase = 'acquired';

        if (options.onSlowExecution && slowWarningMs > 0) {
          slowTimer = setTimeout(() => {
            if (phase === 'acquired') {
              options.onSlowExecution?.();
            }
          }, slowWarningMs);
        }

        try {
          const val = await callback();
          acquiredOutcome = { hasValue: true, value: val, hasError: false };
        } catch (err) {
          acquiredOutcome = { hasValue: false, hasError: true, error: err };
        } finally {
          if (slowTimer) clearTimeout(slowTimer);
          phase = 'completed';
        }
      }
    );
  } catch (err) {
    clearTimeout(acquireTimer);
    if (slowTimer) clearTimeout(slowTimer);

    if (phase === 'acquiring') {
      const isAbort =
        err instanceof Error && (err.name === 'AbortError' || acquireController.signal.aborted);
      return {
        ok: false,
        reason: isAbort ? 'lock-timeout' : 'lock-error',
        phase: 'acquiring',
        safeToRetry: isAbort,
        message: isAbort
          ? 'Another Memora tab is currently saving. Nothing was changed here — please try again.'
          : errorMessage(err, 'Could not acquire browser write lock.'),
      };
    }

    return {
      ok: false,
      reason: 'lock-error',
      phase,
      safeToRetry: false,
      message: errorMessage(err, 'An error occurred while completing the locked write.'),
    };
  }

  if (acquiredOutcome.hasError) {
    throw acquiredOutcome.error;
  }

  return {
    ok: true,
    value: acquiredOutcome.value as T,
    phase: 'completed',
  };
}

// ---------------------------------------------------------------------------
// Workspace Repository Class
// ---------------------------------------------------------------------------

export class WorkspaceRepository {
  private readonly idbFactory: IDBFactory | null;
  private readonly locks: LockManager | null;
  private readonly broadcastChannelCtor: typeof BroadcastChannel | null;
  private readonly openTimeoutMs: number;
  private readonly lockAcquireTimeoutMs: number;
  private readonly slowWriteWarningMs: number;
  private readonly presenceWaitMs: number;
  private readonly onConnectionEvent?: (event: ConnectionEvent) => void;
  private readonly afterIdbSyncCommitHook?: () => void;

  private dbPromise: Promise<IDBDatabase> | null = null;
  private mode: PersistenceMode = 'localstorage-fallback';
  private backend: PersistenceBackend = 'localstorage-fallback';
  private meta: StorageMeta;
  private recoverySnapshot: Record<string, string | null> | null = null;
  private presenceChannel: BroadcastChannel | null = null;
  private tabId: string;

  constructor(options: RepositoryOptions = {}) {
    this.idbFactory =
      options.indexedDB !== undefined
        ? options.indexedDB
        : typeof globalThis !== 'undefined' && 'indexedDB' in globalThis
          ? globalThis.indexedDB
          : null;
    this.locks =
      options.locks !== undefined
        ? options.locks
        : typeof navigator !== 'undefined' && navigator.locks
          ? navigator.locks
          : null;
    this.broadcastChannelCtor =
      options.broadcastChannelCtor !== undefined
        ? options.broadcastChannelCtor
        : typeof globalThis !== 'undefined' && typeof globalThis.BroadcastChannel === 'function'
          ? globalThis.BroadcastChannel
          : null;

    this.openTimeoutMs = options.openTimeoutMs ?? OPEN_TIMEOUT_MS;
    this.lockAcquireTimeoutMs = options.lockAcquireTimeoutMs ?? FALLBACK_LOCK_ACQUIRE_TIMEOUT_MS;
    this.slowWriteWarningMs = options.slowWriteWarningMs ?? 3_000;
    this.presenceWaitMs = options.presenceWaitMs ?? 150;
    this.onConnectionEvent = options.onConnectionEvent;
    this.afterIdbSyncCommitHook = options.afterIdbSyncCommitHook;

    this.meta = getStorageMeta();
    this.tabId = createEntityGen();
  }

  getMode(): PersistenceMode {
    return this.mode;
  }

  getBackend(): PersistenceBackend {
    return this.backend;
  }

  getMeta(): StorageMeta {
    return { ...this.meta };
  }

  getWebLocksAvailable(): boolean {
    return Boolean(this.locks && typeof this.locks.request === 'function');
  }

  getBroadcastChannelAvailable(): boolean {
    return Boolean(this.broadcastChannelCtor);
  }

  getPartialReplaceRecoverySnapshot(): Record<string, string | null> | null {
    return this.recoverySnapshot ? cloneMap(this.recoverySnapshot) : null;
  }

  /**
   * Attempts best-effort rollback after entering replace-partial-error mode.
   */
  async retryPartialReplaceRollback(): Promise<{ ok: boolean; failedKeys: string[] }> {
    if (!this.recoverySnapshot) {
      return { ok: true, failedKeys: [] };
    }
    const result = restoreRawSnapshot(this.recoverySnapshot);
    if (result.ok) {
      this.recoverySnapshot = null;
      this.meta = getStorageMeta();
      this.mode = 'localstorage-fallback';
    }
    return result;
  }

  async getStatus(): Promise<StorageStatusInfo> {
    let usageBytes = storage.estimateUsageBytes();
    let quotaBytes: number | undefined;
    let usageIsEstimate = true;

    if (
      this.backend === 'indexeddb' &&
      typeof navigator !== 'undefined' &&
      typeof navigator.storage?.estimate === 'function'
    ) {
      try {
        const estimate = await navigator.storage.estimate();
        if (typeof estimate.usage === 'number') usageBytes = estimate.usage;
        if (typeof estimate.quota === 'number') quotaBytes = estimate.quota;
        usageIsEstimate = true;
      } catch {
        // Keep UTF-16 estimate fallback
      }
    }

    return {
      mode: this.mode,
      backend: this.backend,
      schemaVersion: this.meta.schemaVersion,
      workspaceEpoch: this.meta.workspaceEpoch,
      idbRevision: this.meta.idbRevision,
      fallbackRevision: this.meta.fallbackRevision,
      usageBytes,
      quotaBytes,
      usageIsEstimate,
      v1BackupRetained: this.meta.v1BackupRetained,
      v1SnapshotAt: this.meta.v1SnapshotAt,
      lastIdbWriteAt: this.meta.lastIdbWriteAt,
      lastIdbSummary: this.meta.lastIdbSummary,
      lastSyncError: this.meta.lastSyncError,
      webLocksAvailable: this.getWebLocksAvailable(),
      broadcastChannelAvailable: this.getBroadcastChannelAvailable(),
    };
  }

  close(): void {
    if (this.presenceChannel) {
      try {
        this.presenceChannel.close();
      } catch {
        // Ignore
      }
      this.presenceChannel = null;
    }
    if (this.dbPromise) {
      const p = this.dbPromise;
      this.dbPromise = null;
      void p.then((db) => db.close()).catch(() => undefined);
    }
  }

  private openDatabase(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    if (!this.idbFactory) {
      return Promise.reject(new Error('IndexedDB is not available in this browser.'));
    }

    this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      let settled = false;
      let blocked = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.dbPromise = null;
        reject(new Error(blocked ? 'IDB_BLOCKED' : 'IDB_TIMEOUT'));
      }, this.openTimeoutMs);

      let request: IDBOpenDBRequest;
      try {
        request = this.idbFactory!.open(DB_NAME, DB_VERSION);
      } catch (err) {
        clearTimeout(timer);
        settled = true;
        this.dbPromise = null;
        reject(err);
        return;
      }

      request.onblocked = () => {
        blocked = true;
        this.onConnectionEvent?.({
          type: 'blocked',
          message: 'Another open tab is blocking a storage update. Close or reload other Memora tabs and retry.',
        });
      };

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('documents')) {
          const store = db.createObjectStore('documents', { keyPath: 'id' });
          store.createIndex('uploadedAt', 'uploadedAt', { unique: false });
          store.createIndex('isSample', 'isSample', { unique: false });
          store.createIndex('fileType', 'fileType', { unique: false });
        }
        if (!db.objectStoreNames.contains('conversations')) {
          const store = db.createObjectStore('conversations', { keyPath: 'id' });
          store.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains('insights')) {
          const store = db.createObjectStore('insights', { keyPath: 'id' });
          store.createIndex('targetKey', 'targetKey', { unique: false });
          store.createIndex('generatedAt', 'generatedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains('connections')) {
          const store = db.createObjectStore('connections', { keyPath: 'id' });
          store.createIndex('generatedAt', 'generatedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains('quizzes')) {
          const store = db.createObjectStore('quizzes', { keyPath: 'id' });
          store.createIndex('generatedAt', 'generatedAt', { unique: false });
          store.createIndex('completed', 'completed', { unique: false });
        }
        if (!db.objectStoreNames.contains('tombstones')) {
          const store = db.createObjectStore('tombstones', { keyPath: 'key' });
          store.createIndex('deletedAt', 'deletedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta', { keyPath: 'key' });
        }
      };

      request.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.dbPromise = null;
        reject(request.error ?? new Error('IDB_UNAVAILABLE'));
      };

      request.onsuccess = () => {
        const db = request.result;
        if (settled) {
          db.close();
          return;
        }
        settled = true;
        clearTimeout(timer);

        db.onversionchange = () => {
          db.close();
          this.dbPromise = null;
          this.onConnectionEvent?.({
            type: 'version-change',
            message: 'Memora storage was updated in another tab. Reload to continue safely.',
          });
        };

        db.onclose = () => {
          this.dbPromise = null;
          this.onConnectionEvent?.({
            type: 'unexpected-close',
            message: 'The browser closed the storage connection. Retry saving or reload the page.',
          });
        };

        resolve(db);
      };
    });

    return this.dbPromise;
  }

  private async detectOtherFallbackTabViaBroadcast(): Promise<boolean> {
    if (!this.broadcastChannelCtor) return false;
    return new Promise<boolean>((resolve) => {
      let ch: BroadcastChannel;
      try {
        ch = new this.broadcastChannelCtor!(FALLBACK_PRESENCE_CHANNEL);
      } catch {
        resolve(false);
        return;
      }

      let foundOther = false;
      const timer = setTimeout(() => {
        if (!foundOther) {
          // Keep channel open to answer future tabs' pings
          this.presenceChannel = ch;
          resolve(false);
        } else {
          ch.close();
          resolve(true);
        }
      }, this.presenceWaitMs);

      ch.onmessage = (ev: MessageEvent) => {
        const msg = ev.data as { type?: string; tabId?: string } | undefined;
        if (!msg || msg.tabId === this.tabId) return;
        if (msg.type === 'ping') {
          ch.postMessage({ type: 'pong', tabId: this.tabId });
        } else if (msg.type === 'pong') {
          foundOther = true;
          clearTimeout(timer);
          ch.close();
          resolve(true);
        }
      };

      ch.postMessage({ type: 'ping', tabId: this.tabId });
    });
  }

  private async enterFallbackMode(
    localMeta: StorageMeta,
    extraReason?: InitResult['recoveryReason'],
    extraMessage?: string
  ): Promise<InitResult> {
    this.backend = 'localstorage-fallback';
    this.meta = localMeta;

    const snapshot = readFallbackSnapshot();
    const tombstones = getTombstonesMap();
    const webLocksAvailable = this.getWebLocksAvailable();
    const broadcastChannelAvailable = this.getBroadcastChannelAvailable();

    if (!webLocksAvailable && !broadcastChannelAvailable) {
      this.mode = 'fallback-readonly-no-locks';
      return {
        mode: this.mode,
        backend: this.backend,
        snapshot,
        tombstones,
        meta: this.getMeta(),
        recoveryReason: 'no-locks-no-broadcast',
        message:
          'This browser context does not support safe multi-tab locking or tab-presence detection. Persistent edits are disabled in fallback mode to prevent silent data loss.',
        webLocksAvailable,
        broadcastChannelAvailable,
      };
    }

    if (!webLocksAvailable && broadcastChannelAvailable) {
      const otherTabOpen = await this.detectOtherFallbackTabViaBroadcast();
      if (otherTabOpen) {
        this.mode = 'fallback-readonly-no-locks';
        return {
          mode: this.mode,
          backend: this.backend,
          snapshot,
          tombstones,
          meta: this.getMeta(),
          recoveryReason: 'another-tab-active',
          message:
            'Another Memora tab is open without Web Locks support. This tab is read-only to prevent silent data loss.',
          webLocksAvailable,
          broadcastChannelAvailable,
        };
      }
    }

    this.mode = 'localstorage-fallback';
    return {
      mode: this.mode,
      backend: this.backend,
      snapshot,
      tombstones,
      meta: this.getMeta(),
      recoveryReason: extraReason,
      message: extraMessage,
      webLocksAvailable,
      broadcastChannelAvailable,
    };
  }

  private async withFallbackLock<T>(
    callback: () => Promise<T>
  ): Promise<LockResult<T> | LockFailure> {
    return runWithTwoPhaseLock(
      this.locks,
      FALLBACK_LOCK_NAME,
      {
        acquireTimeoutMs: this.lockAcquireTimeoutMs,
        slowWarningMs: this.slowWriteWarningMs,
        onSlowExecution: () => {
          this.onConnectionEvent?.({
            type: 'slow-fallback-write',
            message: 'Finishing save in browser fallback storage…',
          });
        },
      },
      callback
    );
  }

  private checkWriteAllowed(): EntityWriteResult<never> | null {
    if (
      this.mode === 'recovery-readonly' ||
      this.mode === 'fallback-readonly-no-locks' ||
      this.mode === 'replace-partial-error'
    ) {
      return {
        ok: false,
        conflict: false,
        reason: 'readonly-mode',
        message:
          this.mode === 'recovery-readonly'
            ? 'Storage is currently in read-only recovery mode.'
            : this.mode === 'replace-partial-error'
              ? 'Automatic saves are paused until you download a recovery backup or complete rollback.'
              : 'Persistent edits are disabled in this degraded fallback tab to prevent data loss.',
      };
    }
    return null;
  }

  /**
   * Initializes persistence, detects post-migration IndexedDB outages, runs atomic
   * v1->v2 migration or fallback-to-IndexedDB full-store synchronization, and verifies integrity.
   */
  async init(): Promise<InitResult> {
    const localMeta = getStorageMeta();
    this.meta = localMeta;

    let db: IDBDatabase;
    try {
      db = await this.openDatabase();
    } catch (err) {
      const code = errorMessage(err, 'IDB_UNAVAILABLE');
      const reason: InitResult['recoveryReason'] =
        code === 'IDB_BLOCKED'
          ? 'idb-blocked'
          : code === 'IDB_TIMEOUT'
            ? 'idb-timeout'
            : 'idb-unavailable';

      // CRITICAL: Never silently fall back to frozen legacy v1 snapshot after a successful migration!
      if (localMeta.schemaVersion === 2) {
        this.backend = 'indexeddb';
        this.mode = 'recovery-readonly';
        return {
          mode: 'recovery-readonly',
          backend: 'indexeddb',
          snapshot: makeEmptySnapshot(),
          tombstones: {},
          meta: this.getMeta(),
          recoveryReason: reason,
          message:
            reason === 'idb-blocked'
              ? 'IndexedDB is blocked by another tab. Close other Memora tabs and retry. Your latest data has not been overwritten.'
              : 'IndexedDB is currently unavailable after a previous upgrade. Memora entered read-only recovery mode to prevent loading or overwriting your latest workspace with an older snapshot.',
          webLocksAvailable: this.getWebLocksAvailable(),
          broadcastChannelAvailable: this.getBroadcastChannelAvailable(),
        };
      }

      // Safe fallback: never migrated yet, so legacy localStorage keys are authoritative.
      return this.enterFallbackMode(localMeta, reason);
    }

    // IndexedDB opened successfully — read existing state
    const existing = await readIdbAll(db);
    const idbMeta = existing.idbMeta;

    // Case 1: Self-heal if localStorage meta was cleared/reset but IDB is already v2 and no fallback writes occurred
    if (
      idbMeta?.schemaVersion === 2 &&
      localMeta.schemaVersion !== 2 &&
      !localMeta.fallbackPendingSync
    ) {
      const healedMeta: StorageMeta = {
        schemaVersion: 2,
        activeBackend: 'indexeddb',
        workspaceEpoch: idbMeta.workspaceEpoch,
        idbRevision: idbMeta.idbRevision,
        fallbackRevision: localMeta.fallbackRevision,
        fallbackPendingSync: false,
        v1BackupRetained: hasLegacyDataKeys(),
        v1SnapshotAt: idbMeta.v1SnapshotAt,
        migratedAt: idbMeta.migratedAt,
        lastIdbWriteAt: idbMeta.lastIdbWriteAt,
        lastIdbSummary: computeWorkspaceSummary(existing.snapshot),
        lastSyncCompletedAt: idbMeta.lastSyncCompletedAt,
      };
      saveStorageMeta(healedMeta);
      this.meta = healedMeta;
      this.backend = 'indexeddb';
      this.mode = 'indexeddb';
      return {
        mode: 'indexeddb',
        backend: 'indexeddb',
        snapshot: existing.snapshot,
        tombstones: existing.tombstones,
        meta: this.getMeta(),
        webLocksAvailable: this.getWebLocksAvailable(),
        broadcastChannelAvailable: this.getBroadcastChannelAvailable(),
      };
    }

    // Case 2: Needs initial v1->v2 migration OR pending fallback-to-IndexedDB synchronization
    if (localMeta.schemaVersion !== 2 || localMeta.fallbackPendingSync) {
      return this.syncFallbackToIndexedDb(db, localMeta, existing);
    }

    // Case 3: Normal already-migrated IndexedDB boot
    // CRITICAL: If localStorage records a prior v2 migration with no pending fallback sync,
    // a missing or malformed IndexedDB metadata record indicates eviction, partial wipe,
    // or corruption. Enter recovery-readonly without altering localStorage meta or IDB.
    const idbMetaValid =
      idbMeta !== undefined &&
      idbMeta.schemaVersion === 2 &&
      typeof idbMeta.workspaceEpoch === 'number' &&
      Number.isInteger(idbMeta.workspaceEpoch) &&
      idbMeta.workspaceEpoch >= 1 &&
      typeof idbMeta.idbRevision === 'number' &&
      Number.isInteger(idbMeta.idbRevision) &&
      idbMeta.idbRevision >= 0;

    if (!idbMetaValid) {
      const hasSurvivingRecords = hasAnyRecords(existing.snapshot);
      this.backend = 'indexeddb';
      this.mode = 'recovery-readonly';
      return {
        mode: 'recovery-readonly',
        backend: 'indexeddb',
        snapshot: existing.snapshot,
        tombstones: existing.tombstones,
        meta: this.getMeta(),
        recoveryReason: 'idb-meta-missing',
        message: hasSurvivingRecords
          ? 'IndexedDB metadata is missing or invalid for a previously migrated workspace. Memora entered read-only recovery mode to protect the remaining records and avoid an inconsistent state. Export a backup before resetting storage.'
          : 'IndexedDB metadata is missing or invalid for a previously migrated workspace (browser storage may have been cleared or evicted). Memora entered read-only recovery mode to prevent silently replacing your workspace history with an empty database.',
        webLocksAvailable: this.getWebLocksAvailable(),
        broadcastChannelAvailable: this.getBroadcastChannelAvailable(),
      };
    }

    const syncedMeta: StorageMeta = {
      ...localMeta,
      schemaVersion: 2,
      activeBackend: 'indexeddb',
      workspaceEpoch: Math.max(localMeta.workspaceEpoch, idbMeta.workspaceEpoch),
      idbRevision: Math.max(localMeta.idbRevision, idbMeta.idbRevision),
      fallbackPendingSync: false,
      v1BackupRetained: hasLegacyDataKeys(),
      lastIdbSummary: computeWorkspaceSummary(existing.snapshot),
    };
    if (
      syncedMeta.workspaceEpoch !== localMeta.workspaceEpoch ||
      syncedMeta.idbRevision !== localMeta.idbRevision ||
      syncedMeta.activeBackend !== localMeta.activeBackend ||
      syncedMeta.v1BackupRetained !== localMeta.v1BackupRetained
    ) {
      saveStorageMeta(syncedMeta);
    }
    this.meta = syncedMeta;
    this.backend = 'indexeddb';
    this.mode = 'indexeddb';

    // Best-effort idle tombstone retention cleanup (does not block boot)
    void this.pruneOldIdbTombstones(db).catch(() => undefined);

    return {
      mode: 'indexeddb',
      backend: 'indexeddb',
      snapshot: existing.snapshot,
      tombstones: existing.tombstones,
      meta: this.getMeta(),
      webLocksAvailable: this.getWebLocksAvailable(),
      broadcastChannelAvailable: this.getBroadcastChannelAvailable(),
    };
  }

  private async syncFallbackToIndexedDb(
    db: IDBDatabase,
    localMeta: StorageMeta,
    existing: {
      snapshot: WorkspaceSnapshot;
      tombstones: Record<string, DeletionTombstone>;
      idbMeta: IdbWorkspaceMeta | undefined;
    }
  ): Promise<InitResult> {
    const idbMeta = existing.idbMeta;
    const now = new Date().toISOString();

    // Halt guard: never overwrite an already-migrated IDB workspace that diverged!
    if (
      idbMeta?.schemaVersion === 2 &&
      idbMeta.syncedFromFallbackRevision !== localMeta.fallbackRevision &&
      (idbMeta.workspaceEpoch > localMeta.workspaceEpoch ||
        (hasAnyRecords(existing.snapshot) && !localMeta.fallbackPendingSync))
    ) {
      this.backend = 'indexeddb';
      this.mode = 'recovery-readonly';
      return {
        mode: 'recovery-readonly',
        backend: 'indexeddb',
        snapshot: existing.snapshot,
        tombstones: existing.tombstones,
        meta: this.getMeta(),
        recoveryReason: 'sync-conflict',
        message:
          'Conflicting localStorage and IndexedDB workspaces were detected. Export both backups before choosing which to keep.',
        webLocksAvailable: this.getWebLocksAvailable(),
        broadcastChannelAvailable: this.getBroadcastChannelAvailable(),
      };
    }

    // Validate fallback arrays before opening a write transaction
    const validated = validateFallbackArrays();
    if (!validated.ok) {
      const updatedMeta: StorageMeta = {
        ...localMeta,
        lastSyncError: validated.error,
        lastSyncAttemptAt: now,
      };
      saveStorageMeta(updatedMeta);
      return this.enterFallbackMode(updatedMeta, undefined, validated.error);
    }

    // Normalize rev/gen outside the transaction
    const normalizedSnapshot: WorkspaceSnapshot = {
      documents: validated.snapshot.documents.map((d) => ({
        ...d,
        rev: d.rev ?? 1,
        gen: d.gen ?? createEntityGen(),
      })),
      conversations: validated.snapshot.conversations.map((c) => ({
        ...c,
        rev: c.rev ?? 1,
        gen: c.gen ?? createEntityGen(),
      })),
      insights: validated.snapshot.insights.map((i) => ({
        ...i,
        rev: i.rev ?? 1,
        gen: i.gen ?? createEntityGen(),
      })),
      connections: validated.snapshot.connections.map((c) => ({
        ...c,
        rev: c.rev ?? 1,
        gen: c.gen ?? createEntityGen(),
      })),
      quizzes: validated.snapshot.quizzes.map((q) => ({
        ...q,
        rev: q.rev ?? 1,
        gen: q.gen ?? createEntityGen(),
      })),
    };
    const tombstones = validated.tombstones;
    const expectedTombstoneKeys = Object.keys(tombstones).sort();

    // Compute expected manifests BEFORE opening the readwrite transaction (no async inside tx!)
    const expectedManifest = await computeAllManifests(normalizedSnapshot);
    const existingManifest = await computeAllManifests(existing.snapshot);

    const alreadyCommittedSameSync =
      idbMeta?.schemaVersion === 2 &&
      idbMeta.syncState === 'committed' &&
      idbMeta.syncedFromFallbackRevision === localMeta.fallbackRevision &&
      manifestsEqual(existingManifest, expectedManifest) &&
      stringSetsEqual(Object.keys(existing.tombstones), expectedTombstoneKeys);

    const targetWorkspaceEpoch = Math.max(localMeta.workspaceEpoch, idbMeta?.workspaceEpoch ?? 1);
    const targetIdbRevision = Math.max(localMeta.idbRevision, idbMeta?.idbRevision ?? 0, 1);

    if (!alreadyCommittedSameSync) {
      try {
        const tx = db.transaction([...ALL_STORE_NAMES], 'readwrite');
        const metaStore = tx.objectStore('meta');
        let skippedConcurrentMigration = false;

        // Re-check meta synchronously inside the same transaction to guard against dual-tab migration
        const inTxMetaReq = metaStore.get(WORKSPACE_META_KEY);
        inTxMetaReq.onsuccess = () => {
          const current = inTxMetaReq.result as IdbWorkspaceMeta | undefined;
          if (
            current?.schemaVersion === 2 &&
            current.syncState === 'committed' &&
            current.syncedFromFallbackRevision !== undefined &&
            current.syncedFromFallbackRevision > localMeta.fallbackRevision
          ) {
            skippedConcurrentMigration = true;
            return;
          }

          // Full-store atomic replacement preserves deletions and empty stores
          for (const storeName of ENTITY_STORE_NAMES) {
            const store = tx.objectStore(storeName);
            store.clear();
            const items = normalizedSnapshot[storeName];
            for (const item of items) {
              store.put(item);
            }
          }

          const tombStore = tx.objectStore('tombstones');
          tombStore.clear();
          for (const t of Object.values(tombstones)) {
            tombStore.put(t);
          }

          const nextIdbMeta: IdbWorkspaceMeta = {
            key: WORKSPACE_META_KEY,
            schemaVersion: 2,
            activeBackend: 'indexeddb',
            workspaceEpoch: targetWorkspaceEpoch,
            idbRevision: targetIdbRevision,
            fallbackRevision: localMeta.fallbackRevision,
            fallbackPendingSync: false,
            v1BackupRetained: hasLegacyDataKeys(),
            v1SnapshotAt: localMeta.v1SnapshotAt ?? now,
            migratedAt: localMeta.migratedAt ?? now,
            lastIdbWriteAt: now,
            lastIdbSummary: computeWorkspaceSummary(normalizedSnapshot),
            lastSyncCompletedAt: now,
            syncState: 'committed',
            syncedFromFallbackRevision: localMeta.fallbackRevision,
            syncManifest: expectedManifest,
            tombstoneKeys: expectedTombstoneKeys,
            syncedAt: now,
          };
          metaStore.put(nextIdbMeta);
        };

        await waitTx(tx);

        // Optional test hook simulating tab crash between IDB commit and localStorage meta update
        this.afterIdbSyncCommitHook?.();

        if (skippedConcurrentMigration) {
          const fresh = await readIdbAll(db);
          this.backend = 'indexeddb';
          this.mode = 'indexeddb';
          this.meta = fresh.idbMeta ?? this.meta;
          return {
            mode: 'indexeddb',
            backend: 'indexeddb',
            snapshot: fresh.snapshot,
            tombstones: fresh.tombstones,
            meta: this.getMeta(),
            webLocksAvailable: this.getWebLocksAvailable(),
            broadcastChannelAvailable: this.getBroadcastChannelAvailable(),
          };
        }
      } catch (err) {
        const msg = isQuotaError(err)
          ? 'Browser storage quota was exceeded during IndexedDB upgrade. Your existing data remains safe.'
          : `IndexedDB upgrade failed: ${errorMessage(err, 'transaction error')}. Your existing data remains safe.`;
        const updatedMeta: StorageMeta = {
          ...localMeta,
          lastSyncError: msg,
          lastSyncAttemptAt: now,
        };
        saveStorageMeta(updatedMeta);
        return this.enterFallbackMode(updatedMeta, undefined, msg);
      }
    }

    // Independent post-commit read-back verification in a fresh readonly transaction
    const verified = await readIdbAll(db);
    const actualManifest = await computeAllManifests(verified.snapshot);
    const manifestMatches = manifestsEqual(actualManifest, expectedManifest);
    const tombstonesMatch = stringSetsEqual(
      Object.keys(verified.tombstones),
      expectedTombstoneKeys
    );

    if (!manifestMatches || !tombstonesMatch) {
      const msg =
        'Post-migration verification detected a mismatch. Keeping localStorage as active storage without deleting legacy data.';
      const updatedMeta: StorageMeta = {
        ...localMeta,
        lastSyncError: msg,
        lastSyncAttemptAt: now,
      };
      saveStorageMeta(updatedMeta);
      return this.enterFallbackMode(updatedMeta, undefined, msg);
    }

    // Finalize backend switch in localStorage meta ONLY after verification passes.
    // Never modify or delete legacy memora_*_v1 data keys!
    const finalizeMeta = async (): Promise<boolean> => {
      const liveMeta = getStorageMeta();
      if (
        liveMeta.fallbackRevision !== localMeta.fallbackRevision ||
        liveMeta.workspaceEpoch !== localMeta.workspaceEpoch
      ) {
        // Another fallback write happened concurrently — keep fallbackPendingSync true so next boot resyncs!
        return false;
      }
      const nextMeta: StorageMeta = {
        schemaVersion: 2,
        activeBackend: 'indexeddb',
        workspaceEpoch: targetWorkspaceEpoch,
        idbRevision: targetIdbRevision,
        fallbackRevision: liveMeta.fallbackRevision,
        fallbackPendingSync: false,
        v1BackupRetained: hasLegacyDataKeys(),
        v1SnapshotAt: liveMeta.v1SnapshotAt ?? now,
        migratedAt: liveMeta.migratedAt ?? now,
        lastIdbWriteAt: now,
        lastIdbSummary: computeWorkspaceSummary(verified.snapshot),
        lastSyncCompletedAt: now,
      };
      const saved = saveStorageMeta(nextMeta);
      if (saved.ok) {
        this.meta = nextMeta;
      }
      return saved.ok;
    };

    let finalized = false;
    if (this.getWebLocksAvailable()) {
      const lockRes = await this.withFallbackLock(finalizeMeta);
      finalized = lockRes.ok && lockRes.value;
    } else {
      finalized = await finalizeMeta();
    }

    if (!finalized) {
      // Could not finalize meta cleanly (e.g. concurrent fallback write during sync); stay in fallback safely
      return this.enterFallbackMode(
        getStorageMeta(),
        undefined,
        'Another tab wrote to fallback storage during upgrade. Keeping fallback active until the next sync.'
      );
    }

    this.backend = 'indexeddb';
    this.mode = 'indexeddb';
    return {
      mode: 'indexeddb',
      backend: 'indexeddb',
      snapshot: verified.snapshot,
      tombstones: verified.tombstones,
      meta: this.getMeta(),
      webLocksAvailable: this.getWebLocksAvailable(),
      broadcastChannelAvailable: this.getBroadcastChannelAvailable(),
    };
  }

  private async pruneOldIdbTombstones(db: IDBDatabase): Promise<void> {
    const cutoffMs = Date.now() - TOMBSTONE_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    const tx = db.transaction(['tombstones'], 'readwrite');
    const store = tx.objectStore('tombstones');
    const req = store.getAll();
    req.onsuccess = () => {
      const all = (req.result as DeletionTombstone[]) ?? [];
      if (all.length === 0) return;
      all.sort((a, b) => Date.parse(b.deletedAt) - Date.parse(a.deletedAt));
      for (let i = 0; i < all.length; i += 1) {
        const entry = all[i];
        const ts = Date.parse(entry.deletedAt);
        if (i >= IDB_MAX_TOMBSTONES || (!Number.isNaN(ts) && ts < cutoffMs)) {
          store.delete(entry.key);
        }
      }
    };
    await waitTx(tx);
  }

  private mirrorIdbMetaBestEffort(nextMeta: StorageMeta): void {
    this.meta = nextMeta;
    // Best-effort mirror to localStorage meta key so future IDB outages are detected
    saveStorageMeta(nextMeta);
  }

  // -------------------------------------------------------------------------
  // Public Mutation APIs (OCC rev + gen, tombstones, workspaceEpoch)
  // -------------------------------------------------------------------------

  async loadAll(): Promise<{
    snapshot: WorkspaceSnapshot;
    tombstones: Record<string, DeletionTombstone>;
    meta: StorageMeta;
  }> {
    if (this.backend === 'indexeddb' && this.mode === 'indexeddb') {
      const db = await this.openDatabase();
      const res = await readIdbAll(db);
      return {
        snapshot: res.snapshot,
        tombstones: res.tombstones,
        meta: this.getMeta(),
      };
    }
    return {
      snapshot: readFallbackSnapshot(),
      tombstones: getTombstonesMap(),
      meta: this.getMeta(),
    };
  }

  async upsertEntity<T extends VersionedEntity>(
    input: EntityMutationInput<T>
  ): Promise<EntityWriteResult<T>> {
    const blocked = this.checkWriteAllowed();
    if (blocked) return blocked;

    if (this.backend === 'indexeddb') {
      return this.upsertEntityIdb(input);
    }
    return this.upsertEntityFallback(input);
  }

  private async upsertEntityIdb<T extends VersionedEntity>(
    input: EntityMutationInput<T>
  ): Promise<EntityWriteResult<T>> {
    const { storeName, mode, record, expectedWorkspaceEpoch, expectedRev, expectedGen, allowRecreateDeleted } = input;
    const tKey = tombKey(storeName, record.id);
    const now = new Date().toISOString();

    let db: IDBDatabase;
    try {
      db = await this.openDatabase();
    } catch (err) {
      return {
        ok: false,
        conflict: false,
        reason: 'write-failed',
        message: `Storage connection unavailable: ${errorMessage(err, 'could not open IndexedDB')}.`,
      };
    }

    let outcome: EntityWriteResult<T> | null = null;
    let nextMirrorMeta: StorageMeta | null = null;
    const tx = db.transaction([storeName, 'tombstones', 'meta'], 'readwrite');
    const entityStore = tx.objectStore(storeName);
    const tombStore = tx.objectStore('tombstones');
    const metaStore = tx.objectStore('meta');

    const metaReq = metaStore.get(WORKSPACE_META_KEY);
    metaReq.onsuccess = () => {
      const currentMeta = metaReq.result as IdbWorkspaceMeta | undefined;
      const liveEpoch = currentMeta?.workspaceEpoch ?? 1;
      if (liveEpoch !== expectedWorkspaceEpoch) {
        outcome = {
          ok: false,
          conflict: true,
          reason: 'workspace-replaced',
          message: 'This workspace was replaced or cleared in another tab. Reload before saving.',
        };
        tx.abort();
        return;
      }

      const existReq = entityStore.get(record.id);
      existReq.onsuccess = () => {
        const existing = existReq.result as T | undefined;
        const tombReq = tombStore.get(tKey);
        tombReq.onsuccess = () => {
          const tombstone = tombReq.result as DeletionTombstone | undefined;

          if (mode === 'create') {
            if (existing) {
              outcome = {
                ok: false,
                conflict: true,
                reason: 'already-exists',
                latestRecord: existing,
                message: 'A record with this ID already exists.',
              };
              tx.abort();
              return;
            }
            if (tombstone && !allowRecreateDeleted) {
              outcome = {
                ok: false,
                conflict: true,
                reason: 'deleted',
                deletedRev: tombstone.deletedRev,
                deletedAt: tombstone.deletedAt,
                message: 'This item was previously deleted in another tab.',
              };
              tx.abort();
              return;
            }

            const nextRev = tombstone && allowRecreateDeleted ? tombstone.deletedRev + 1 : 1;
            const nextGen = createEntityGen();
            const toSave: T = { ...record, rev: nextRev, gen: nextGen };
            entityStore.put(toSave);
            if (tombstone && allowRecreateDeleted) {
              tombStore.delete(tKey);
            }

            const nextIdbRev = (currentMeta?.idbRevision ?? 0) + 1;
            const nextIdbMeta: IdbWorkspaceMeta = {
              ...(currentMeta ?? { ...this.meta, key: WORKSPACE_META_KEY }),
              key: WORKSPACE_META_KEY,
              schemaVersion: 2,
              activeBackend: 'indexeddb',
              workspaceEpoch: liveEpoch,
              idbRevision: nextIdbRev,
              lastIdbWriteAt: now,
            };
            metaStore.put(nextIdbMeta);
            nextMirrorMeta = nextIdbMeta;
            outcome = {
              ok: true,
              record: toSave,
              idbRevision: nextIdbRev,
              workspaceEpoch: liveEpoch,
            };
            return;
          }

          // mode === 'update'
          if (!existing) {
            if (tombstone) {
              outcome = {
                ok: false,
                conflict: true,
                reason: 'deleted',
                deletedRev: tombstone.deletedRev,
                deletedAt: tombstone.deletedAt,
                message: 'This item was deleted in another tab and cannot be overwritten.',
              };
            } else {
              outcome = {
                ok: false,
                conflict: true,
                reason: 'missing-or-deleted',
                message: 'This item no longer exists. Save it as a new copy or discard your edits.',
              };
            }
            tx.abort();
            return;
          }

          const storedRev = existing.rev ?? 0;
          const storedGen = existing.gen ?? '';
          const expRev = expectedRev ?? 0;
          const expGen = expectedGen ?? '';

          if (storedGen !== expGen) {
            outcome = {
              ok: false,
              conflict: true,
              reason: 'recreated-instance',
              latestRecord: existing,
              message: 'This item was deleted and recreated in another tab. Reload to review the latest version.',
            };
            tx.abort();
            return;
          }

          if (storedRev !== expRev) {
            outcome = {
              ok: false,
              conflict: true,
              reason: 'stale-revision',
              latestRecord: existing,
              message: 'This item was updated in another tab. Load the latest version or explicitly save yours.',
            };
            tx.abort();
            return;
          }

          const toSave: T = { ...record, rev: storedRev + 1, gen: existing.gen ?? createEntityGen() };
          entityStore.put(toSave);
          if (tombstone) {
            tombStore.delete(tKey);
          }

          const nextIdbRev = (currentMeta?.idbRevision ?? 0) + 1;
          const nextIdbMeta: IdbWorkspaceMeta = {
            ...(currentMeta ?? { ...this.meta, key: WORKSPACE_META_KEY }),
            key: WORKSPACE_META_KEY,
            schemaVersion: 2,
            activeBackend: 'indexeddb',
            workspaceEpoch: liveEpoch,
            idbRevision: nextIdbRev,
            lastIdbWriteAt: now,
          };
          metaStore.put(nextIdbMeta);
          nextMirrorMeta = nextIdbMeta;
          outcome = {
            ok: true,
            record: toSave,
            idbRevision: nextIdbRev,
            workspaceEpoch: liveEpoch,
          };
        };
      };
    };

    try {
      await waitTx(tx);
      if (nextMirrorMeta) {
        const { key: _k, ...plain } = nextMirrorMeta as IdbWorkspaceMeta;
        this.mirrorIdbMetaBestEffort(plain);
      }
      return outcome!;
    } catch (err) {
      const failedOutcome = outcome as EntityWriteResult<T> | null;
      if (failedOutcome && !failedOutcome.ok) return failedOutcome;
      return {
        ok: false,
        conflict: false,
        reason: 'write-failed',
        message: isQuotaError(err)
          ? 'Browser storage quota was exceeded. Export a backup and free space.'
          : `Unable to save changes: ${errorMessage(err, 'transaction failed')}.`,
      };
    }
  }

  private async upsertEntityFallback<T extends VersionedEntity>(
    input: EntityMutationInput<T>
  ): Promise<EntityWriteResult<T>> {
    const { storeName, mode, record, expectedWorkspaceEpoch, expectedRev, expectedGen, allowRecreateDeleted } = input;
    const tKey = tombKey(storeName, record.id);
    const dataKey = getStorageKeyForStore(storeName);

    const lockRes = await this.withFallbackLock<EntityWriteResult<T>>(async () => {
      const liveMeta = getStorageMeta();
      if (liveMeta.schemaVersion === 2 && !liveMeta.fallbackPendingSync) {
        return {
          ok: false,
          conflict: true,
          reason: 'workspace-replaced',
          message: 'Another tab upgraded storage to IndexedDB. Reload to continue safely.',
        };
      }
      if (liveMeta.workspaceEpoch !== expectedWorkspaceEpoch) {
        return {
          ok: false,
          conflict: true,
          reason: 'workspace-replaced',
          message: 'This workspace was replaced or cleared in another tab. Reload before saving.',
        };
      }

      const snapshotBefore = safeReadRawSnapshot([dataKey, TOMBSTONES_KEY, STORAGE_META_KEY]);
      const items = readFallbackStoreArray(storeName) as T[];
      const tombstones = getTombstonesMap();
      const idx = items.findIndex((item) => item.id === record.id);
      const existing = idx >= 0 ? items[idx] : undefined;
      const tombstone = tombstones[tKey];

      let toSave: T;
      if (mode === 'create') {
        if (existing) {
          return {
            ok: false,
            conflict: true,
            reason: 'already-exists',
            latestRecord: existing,
            message: 'A record with this ID already exists.',
          };
        }
        if (tombstone && !allowRecreateDeleted) {
          return {
            ok: false,
            conflict: true,
            reason: 'deleted',
            deletedRev: tombstone.deletedRev,
            deletedAt: tombstone.deletedAt,
            message: 'This item was previously deleted in another tab.',
          };
        }
        const nextRev = tombstone && allowRecreateDeleted ? tombstone.deletedRev + 1 : 1;
        toSave = { ...record, rev: nextRev, gen: createEntityGen() };
        items.unshift(toSave);
        if (tombstone && allowRecreateDeleted) {
          delete tombstones[tKey];
        }
      } else {
        if (!existing) {
          return tombstone
            ? {
                ok: false,
                conflict: true,
                reason: 'deleted',
                deletedRev: tombstone.deletedRev,
                deletedAt: tombstone.deletedAt,
                message: 'This item was deleted in another tab and cannot be overwritten.',
              }
            : {
                ok: false,
                conflict: true,
                reason: 'missing-or-deleted',
                message: 'This item no longer exists. Save it as a new copy or discard your edits.',
              };
        }
        if ((existing.gen ?? '') !== (expectedGen ?? '')) {
          return {
            ok: false,
            conflict: true,
            reason: 'recreated-instance',
            latestRecord: existing,
            message: 'This item was deleted and recreated in another tab.',
          };
        }
        if ((existing.rev ?? 0) !== (expectedRev ?? 0)) {
          return {
            ok: false,
            conflict: true,
            reason: 'stale-revision',
            latestRecord: existing,
            message: 'This item was updated in another tab.',
          };
        }
        toSave = { ...record, rev: (existing.rev ?? 0) + 1, gen: existing.gen ?? createEntityGen() };
        items[idx] = toSave;
        if (tombstone) {
          delete tombstones[tKey];
        }
      }

      const nextFallbackRev = liveMeta.fallbackRevision + 1;
      const nextMeta: StorageMeta = {
        ...liveMeta,
        fallbackRevision: nextFallbackRev,
        fallbackPendingSync: true,
        lastFallbackWriteAt: new Date().toISOString(),
      };

      const dataSerialized = JSON.stringify(items);
      try {
        window.localStorage.setItem(dataKey, dataSerialized);
        if (window.localStorage.getItem(dataKey) !== dataSerialized) {
          throw new Error('Write verification failed');
        }
        const tSaved = saveTombstonesMap(tombstones);
        if (!tSaved.ok) throw new Error(tSaved.error);
        const mSaved = saveStorageMeta(nextMeta);
        if (!mSaved.ok) throw new Error(mSaved.error);
      } catch (err) {
        const rolledBack = restoreRawSnapshot(snapshotBefore);
        if (!rolledBack.ok) {
          this.recoverySnapshot = snapshotBefore;
          this.mode = 'replace-partial-error';
          return {
            ok: false,
            conflict: false,
            reason: 'rollback-failed',
            phase: 'acquired',
            message: 'Browser storage ran out of space and rollback failed. Download a recovery backup immediately.',
          };
        }
        return {
          ok: false,
          conflict: false,
          reason: 'write-failed',
          phase: 'acquired',
          message: isQuotaError(err)
            ? 'Browser storage is full. Your previous data was restored.'
            : `Unable to save changes: ${errorMessage(err, 'write error')}. Previous data was restored.`,
        };
      }

      this.meta = nextMeta;
      return {
        ok: true,
        record: toSave,
        fallbackRevision: nextFallbackRev,
        workspaceEpoch: nextMeta.workspaceEpoch,
      };
    });

    if (!lockRes.ok) {
      return {
        ok: false,
        conflict: lockRes.reason === 'lock-timeout',
        reason: lockRes.reason === 'lock-timeout' ? 'lock-timeout' : 'write-failed',
        phase: lockRes.phase,
        safeToRetry: lockRes.safeToRetry,
        message: lockRes.message,
      };
    }

    return lockRes.value;
  }

  async deleteEntity(input: EntityDeleteInput): Promise<EntityWriteResult<VersionedEntity>> {
    const blocked = this.checkWriteAllowed();
    if (blocked) return blocked;

    if (this.backend === 'indexeddb') {
      return this.deleteEntityIdb(input);
    }
    return this.deleteEntityFallback(input);
  }

  private async deleteEntityIdb(input: EntityDeleteInput): Promise<EntityWriteResult<VersionedEntity>> {
    const { storeName, id, expectedWorkspaceEpoch, expectedRev, expectedGen } = input;
    const tKey = tombKey(storeName, id);
    const now = new Date().toISOString();

    let db: IDBDatabase;
    try {
      db = await this.openDatabase();
    } catch (err) {
      return {
        ok: false,
        conflict: false,
        reason: 'write-failed',
        message: `Storage connection unavailable: ${errorMessage(err, 'could not open IndexedDB')}.`,
      };
    }

    let outcome: EntityWriteResult<VersionedEntity> | null = null;
    let nextMirrorMeta: StorageMeta | null = null;
    const tx = db.transaction([storeName, 'tombstones', 'meta'], 'readwrite');
    const entityStore = tx.objectStore(storeName);
    const tombStore = tx.objectStore('tombstones');
    const metaStore = tx.objectStore('meta');

    const metaReq = metaStore.get(WORKSPACE_META_KEY);
    metaReq.onsuccess = () => {
      const currentMeta = metaReq.result as IdbWorkspaceMeta | undefined;
      const liveEpoch = currentMeta?.workspaceEpoch ?? 1;
      if (liveEpoch !== expectedWorkspaceEpoch) {
        outcome = {
          ok: false,
          conflict: true,
          reason: 'workspace-replaced',
          message: 'This workspace was replaced or cleared in another tab. Reload before deleting.',
        };
        tx.abort();
        return;
      }

      const existReq = entityStore.get(id);
      existReq.onsuccess = () => {
        const existing = existReq.result as VersionedEntity | undefined;
        const tombReq = tombStore.get(tKey);
        tombReq.onsuccess = () => {
          const tombstone = tombReq.result as DeletionTombstone | undefined;

          if (!existing) {
            // Concurrent delete vs delete: idempotent success
            outcome = {
              ok: true,
              noop: true,
              alreadyDeleted: true,
              deletedRev: tombstone?.deletedRev,
              deletedAt: tombstone?.deletedAt,
              idbRevision: currentMeta?.idbRevision ?? this.meta.idbRevision,
              workspaceEpoch: liveEpoch,
            };
            return;
          }

          if ((existing.gen ?? '') !== (expectedGen ?? '')) {
            outcome = {
              ok: false,
              conflict: true,
              reason: 'recreated-instance',
              latestRecord: existing,
              message: 'This item was deleted and recreated in another tab.',
            };
            tx.abort();
            return;
          }

          if ((existing.rev ?? 0) !== expectedRev) {
            outcome = {
              ok: false,
              conflict: true,
              reason: 'stale-revision',
              latestRecord: existing,
              message: 'This item was updated in another tab. Reload before deleting.',
            };
            tx.abort();
            return;
          }

          const deletedRev = (existing.rev ?? 0) + 1;
          entityStore.delete(id);
          tombStore.put({
            key: tKey,
            storeName,
            id,
            deletedRev,
            deletedAt: now,
          } satisfies DeletionTombstone);

          const nextIdbRev = (currentMeta?.idbRevision ?? 0) + 1;
          const nextIdbMeta: IdbWorkspaceMeta = {
            ...(currentMeta ?? { ...this.meta, key: WORKSPACE_META_KEY }),
            key: WORKSPACE_META_KEY,
            schemaVersion: 2,
            activeBackend: 'indexeddb',
            workspaceEpoch: liveEpoch,
            idbRevision: nextIdbRev,
            lastIdbWriteAt: now,
          };
          metaStore.put(nextIdbMeta);
          nextMirrorMeta = nextIdbMeta;
          outcome = {
            ok: true,
            deletedRev,
            deletedAt: now,
            idbRevision: nextIdbRev,
            workspaceEpoch: liveEpoch,
          };
        };
      };
    };

    try {
      await waitTx(tx);
      if (nextMirrorMeta) {
        const { key: _k, ...plain } = nextMirrorMeta as IdbWorkspaceMeta;
        this.mirrorIdbMetaBestEffort(plain);
      }
      return outcome!;
    } catch (err) {
      const failedOutcome = outcome as EntityWriteResult<VersionedEntity> | null;
      if (failedOutcome && !failedOutcome.ok) return failedOutcome;
      return {
        ok: false,
        conflict: false,
        reason: 'write-failed',
        message: `Unable to delete item: ${errorMessage(err, 'transaction failed')}.`,
      };
    }
  }

  private async deleteEntityFallback(
    input: EntityDeleteInput
  ): Promise<EntityWriteResult<VersionedEntity>> {
    const { storeName, id, expectedWorkspaceEpoch, expectedRev, expectedGen } = input;
    const tKey = tombKey(storeName, id);
    const dataKey = getStorageKeyForStore(storeName);

    const lockRes = await this.withFallbackLock<EntityWriteResult<VersionedEntity>>(async () => {
      const liveMeta = getStorageMeta();
      if (liveMeta.workspaceEpoch !== expectedWorkspaceEpoch) {
        return {
          ok: false,
          conflict: true,
          reason: 'workspace-replaced',
          message: 'This workspace was replaced or cleared in another tab.',
        };
      }

      const snapshotBefore = safeReadRawSnapshot([dataKey, TOMBSTONES_KEY, STORAGE_META_KEY]);
      const items = readFallbackStoreArray(storeName);
      const tombstones = getTombstonesMap();
      const idx = items.findIndex((item) => item.id === id);
      const existing = idx >= 0 ? items[idx] : undefined;
      const tombstone = tombstones[tKey];

      if (!existing) {
        return {
          ok: true,
          noop: true,
          alreadyDeleted: true,
          deletedRev: tombstone?.deletedRev,
          deletedAt: tombstone?.deletedAt,
          fallbackRevision: liveMeta.fallbackRevision,
          workspaceEpoch: liveMeta.workspaceEpoch,
        };
      }

      if ((existing.gen ?? '') !== (expectedGen ?? '')) {
        return {
          ok: false,
          conflict: true,
          reason: 'recreated-instance',
          latestRecord: existing,
          message: 'This item was deleted and recreated in another tab.',
        };
      }
      if ((existing.rev ?? 0) !== expectedRev) {
        return {
          ok: false,
          conflict: true,
          reason: 'stale-revision',
          latestRecord: existing,
          message: 'This item was updated in another tab.',
        };
      }

      const now = new Date().toISOString();
      const deletedRev = (existing.rev ?? 0) + 1;
      items.splice(idx, 1);
      tombstones[tKey] = {
        key: tKey,
        storeName,
        id,
        deletedRev,
        deletedAt: now,
      };
      const nextFallbackRev = liveMeta.fallbackRevision + 1;
      const nextMeta: StorageMeta = {
        ...liveMeta,
        fallbackRevision: nextFallbackRev,
        fallbackPendingSync: true,
        lastFallbackWriteAt: now,
      };

      const dataSerialized = JSON.stringify(items);
      try {
        window.localStorage.setItem(dataKey, dataSerialized);
        if (window.localStorage.getItem(dataKey) !== dataSerialized) {
          throw new Error('Write verification failed');
        }
        const tSaved = saveTombstonesMap(tombstones);
        if (!tSaved.ok) throw new Error(tSaved.error);
        const mSaved = saveStorageMeta(nextMeta);
        if (!mSaved.ok) throw new Error(mSaved.error);
      } catch (err) {
        const rolledBack = restoreRawSnapshot(snapshotBefore);
        if (!rolledBack.ok) {
          this.recoverySnapshot = snapshotBefore;
          this.mode = 'replace-partial-error';
          return {
            ok: false,
            conflict: false,
            reason: 'rollback-failed',
            phase: 'acquired',
            message: 'Storage ran out of space and rollback failed.',
          };
        }
        return {
          ok: false,
          conflict: false,
          reason: 'write-failed',
          phase: 'acquired',
          message: errorMessage(err, 'Unable to delete item; previous data restored.'),
        };
      }

      this.meta = nextMeta;
      return {
        ok: true,
        deletedRev,
        deletedAt: now,
        fallbackRevision: nextFallbackRev,
        workspaceEpoch: nextMeta.workspaceEpoch,
      };
    });

    if (!lockRes.ok) {
      return {
        ok: false,
        conflict: lockRes.reason === 'lock-timeout',
        reason: lockRes.reason === 'lock-timeout' ? 'lock-timeout' : 'write-failed',
        phase: lockRes.phase,
        safeToRetry: lockRes.safeToRetry,
        message: lockRes.message,
      };
    }

    return lockRes.value;
  }

  /**
   * Executes a DocumentCleanupPlan (detach or purge) atomically inside one transaction / lock.
   */
  async applyCleanupPlan(
    plan: DocumentCleanupPlan,
    expectedWorkspaceEpoch: number
  ): Promise<EntityWriteResult<void>> {
    const blocked = this.checkWriteAllowed();
    if (blocked) return blocked;

    if (this.backend === 'indexeddb') {
      const now = new Date().toISOString();
      const db = await this.openDatabase();
      let outcome: EntityWriteResult<void> | null = null;
      let nextMirrorMeta: StorageMeta | null = null;
      const tx = db.transaction([...ALL_STORE_NAMES], 'readwrite');
      const metaStore = tx.objectStore('meta');
      const tombStore = tx.objectStore('tombstones');

      const metaReq = metaStore.get(WORKSPACE_META_KEY);
      metaReq.onsuccess = () => {
        const currentMeta = metaReq.result as IdbWorkspaceMeta | undefined;
        const liveEpoch = currentMeta?.workspaceEpoch ?? 1;
        if (liveEpoch !== expectedWorkspaceEpoch) {
          outcome = {
            ok: false,
            conflict: true,
            reason: 'workspace-replaced',
            message: 'Workspace was replaced or cleared in another tab.',
          };
          tx.abort();
          return;
        }

        const totalChecks = plan.updates.length + plan.deletes.length;
        if (totalChecks === 0) {
          outcome = { ok: true, noop: true, idbRevision: currentMeta?.idbRevision ?? 0, workspaceEpoch: liveEpoch };
          return;
        }

        let remaining = totalChecks;
        let aborted = false;
        const pendingWrites: Array<() => void> = [];

        const commitIfReady = () => {
          remaining -= 1;
          if (remaining > 0 || aborted) return;
          for (const fn of pendingWrites) fn();
          const nextIdbRev = (currentMeta?.idbRevision ?? 0) + 1;
          const nextIdbMeta: IdbWorkspaceMeta = {
            ...(currentMeta ?? { ...this.meta, key: WORKSPACE_META_KEY }),
            key: WORKSPACE_META_KEY,
            schemaVersion: 2,
            activeBackend: 'indexeddb',
            workspaceEpoch: liveEpoch,
            idbRevision: nextIdbRev,
            lastIdbWriteAt: now,
          };
          metaStore.put(nextIdbMeta);
          nextMirrorMeta = nextIdbMeta;
          outcome = { ok: true, idbRevision: nextIdbRev, workspaceEpoch: liveEpoch };
        };

        for (const u of plan.updates) {
          const rec = u.record as VersionedEntity;
          const req = tx.objectStore(u.storeName).get(rec.id);
          req.onsuccess = () => {
            if (aborted) return;
            const existing = req.result as VersionedEntity | undefined;
            if (!existing) {
              aborted = true;
              outcome = {
                ok: false,
                conflict: true,
                reason: 'missing-or-deleted',
                message: 'A linked record was deleted in another tab.',
              };
              tx.abort();
              return;
            }
            if ((existing.rev ?? 0) !== u.expectedRev || (existing.gen ?? '') !== (u.expectedGen ?? '')) {
              aborted = true;
              outcome = {
                ok: false,
                conflict: true,
                reason: 'stale-revision',
                message: 'A linked record was updated in another tab. Reload and retry deletion.',
              };
              tx.abort();
              return;
            }
            pendingWrites.push(() => {
              tx.objectStore(u.storeName).put({
                ...rec,
                rev: (existing.rev ?? 0) + 1,
                gen: existing.gen ?? createEntityGen(),
              });
            });
            commitIfReady();
          };
        }

        for (const d of plan.deletes) {
          const req = tx.objectStore(d.storeName).get(d.id);
          req.onsuccess = () => {
            if (aborted) return;
            const existing = req.result as VersionedEntity | undefined;
            if (!existing) {
              commitIfReady();
              return;
            }
            if ((existing.rev ?? 0) !== d.expectedRev || (existing.gen ?? '') !== (d.expectedGen ?? '')) {
              aborted = true;
              outcome = {
                ok: false,
                conflict: true,
                reason: 'stale-revision',
                message: 'A record queued for deletion was modified in another tab.',
              };
              tx.abort();
              return;
            }
            pendingWrites.push(() => {
              tx.objectStore(d.storeName).delete(d.id);
              tombStore.put({
                key: tombKey(d.storeName, d.id),
                storeName: d.storeName,
                id: d.id,
                deletedRev: (existing.rev ?? 0) + 1,
                deletedAt: now,
              } satisfies DeletionTombstone);
            });
            commitIfReady();
          };
        }
      };

      try {
        await waitTx(tx);
        if (nextMirrorMeta) {
          const { key: _k, ...plain } = nextMirrorMeta as IdbWorkspaceMeta;
          this.mirrorIdbMetaBestEffort(plain);
        }
        return outcome!;
      } catch (err) {
        const failedOutcome = outcome as EntityWriteResult<void> | null;
        if (failedOutcome && !failedOutcome.ok) return failedOutcome;
        return {
          ok: false,
          conflict: false,
          reason: 'write-failed',
          message: `Cleanup failed: ${errorMessage(err, 'transaction aborted')}.`,
        };
      }
    }

    // Fallback atomic-locked execution
    const lockRes = await this.withFallbackLock<EntityWriteResult<void>>(async () => {
      const liveMeta = getStorageMeta();
      if (liveMeta.workspaceEpoch !== expectedWorkspaceEpoch) {
        return {
          ok: false,
          conflict: true,
          reason: 'workspace-replaced',
          message: 'Workspace was replaced or cleared in another tab.',
        };
      }
      const snapshotBefore = safeReadRawSnapshot();
      const ws = readFallbackSnapshot();
      const tombstones = getTombstonesMap();
      const now = new Date().toISOString();

      for (const u of plan.updates) {
        const list = ws[u.storeName] as unknown as VersionedEntity[];
        const rec = u.record as VersionedEntity;
        const idx = list.findIndex((x) => x.id === rec.id);
        if (idx === -1) {
          return {
            ok: false,
            conflict: true,
            reason: 'missing-or-deleted',
            message: 'A linked record was deleted in another tab.',
          };
        }
        const existing = list[idx];
        if ((existing.rev ?? 0) !== u.expectedRev || (existing.gen ?? '') !== (u.expectedGen ?? '')) {
          return {
            ok: false,
            conflict: true,
            reason: 'stale-revision',
            message: 'A linked record was updated in another tab.',
          };
        }
        list[idx] = { ...rec, rev: (existing.rev ?? 0) + 1, gen: existing.gen ?? createEntityGen() };
      }

      for (const d of plan.deletes) {
        const list = ws[d.storeName] as unknown as VersionedEntity[];
        const idx = list.findIndex((x) => x.id === d.id);
        if (idx === -1) continue;
        const existing = list[idx];
        if ((existing.rev ?? 0) !== d.expectedRev || (existing.gen ?? '') !== (d.expectedGen ?? '')) {
          return {
            ok: false,
            conflict: true,
            reason: 'stale-revision',
            message: 'A record queued for deletion was modified in another tab.',
          };
        }
        list.splice(idx, 1);
        tombstones[tombKey(d.storeName, d.id)] = {
          key: tombKey(d.storeName, d.id),
          storeName: d.storeName,
          id: d.id,
          deletedRev: (existing.rev ?? 0) + 1,
          deletedAt: now,
        };
      }

      const nextFallbackRev = liveMeta.fallbackRevision + 1;
      const nextMeta: StorageMeta = {
        ...liveMeta,
        fallbackRevision: nextFallbackRev,
        fallbackPendingSync: true,
        lastFallbackWriteAt: now,
      };
      try {
        for (const storeName of ENTITY_STORE_NAMES) {
          const serialized = JSON.stringify(ws[storeName]);
          window.localStorage.setItem(STORAGE_KEYS[storeName], serialized);
          if (window.localStorage.getItem(STORAGE_KEYS[storeName]) !== serialized) {
            throw new Error(`Write verification failed for ${storeName}`);
          }
        }
        if (!saveTombstonesMap(tombstones).ok) throw new Error('Tombstone save failed');
        if (!saveStorageMeta(nextMeta).ok) throw new Error('Metadata save failed');
      } catch (err) {
        const rb = restoreRawSnapshot(snapshotBefore);
        if (!rb.ok) {
          this.recoverySnapshot = snapshotBefore;
          this.mode = 'replace-partial-error';
          return {
            ok: false,
            conflict: false,
            reason: 'rollback-failed',
            phase: 'acquired',
            message: 'Storage ran out of space during cleanup and rollback failed.',
          };
        }
        return {
          ok: false,
          conflict: false,
          reason: 'write-failed',
          phase: 'acquired',
          message: errorMessage(err, 'Cleanup failed; previous data restored.'),
        };
      }

      this.meta = nextMeta;
      return { ok: true, fallbackRevision: nextFallbackRev, workspaceEpoch: nextMeta.workspaceEpoch };
    });

    if (!lockRes.ok) {
      return {
        ok: false,
        conflict: lockRes.reason === 'lock-timeout',
        reason: lockRes.reason === 'lock-timeout' ? 'lock-timeout' : 'write-failed',
        phase: lockRes.phase,
        safeToRetry: lockRes.safeToRetry,
        message: lockRes.message,
      };
    }
    return lockRes.value;
  }

  /**
   * Executes a MergePlan atomically with workspaceEpoch + per-record rev/gen/tombstone checks.
   */
  async applyMergePlan(
    operations: MergeWriteOperation[],
    expectedWorkspaceEpoch: number
  ): Promise<EntityWriteResult<void>> {
    const blocked = this.checkWriteAllowed();
    if (blocked) return blocked;

    if (this.backend === 'indexeddb') {
      const now = new Date().toISOString();
      const db = await this.openDatabase();
      let outcome: EntityWriteResult<void> | null = null;
      let nextMirrorMeta: StorageMeta | null = null;
      const tx = db.transaction([...ALL_STORE_NAMES], 'readwrite');
      const metaStore = tx.objectStore('meta');
      const tombStore = tx.objectStore('tombstones');

      const metaReq = metaStore.get(WORKSPACE_META_KEY);
      metaReq.onsuccess = () => {
        const currentMeta = metaReq.result as IdbWorkspaceMeta | undefined;
        const liveEpoch = currentMeta?.workspaceEpoch ?? 1;
        if (liveEpoch !== expectedWorkspaceEpoch) {
          outcome = {
            ok: false,
            conflict: true,
            reason: 'workspace-replaced',
            message: 'Workspace changed in another tab. Refresh the Merge preview before applying.',
          };
          tx.abort();
          return;
        }
        if (operations.length === 0) {
          outcome = { ok: true, noop: true, idbRevision: currentMeta?.idbRevision ?? 0, workspaceEpoch: liveEpoch };
          return;
        }

        let remaining = operations.length;
        let aborted = false;
        const pendingWrites: Array<() => void> = [];

        const commitIfReady = () => {
          remaining -= 1;
          if (remaining > 0 || aborted) return;
          for (const fn of pendingWrites) fn();
          const nextIdbRev = (currentMeta?.idbRevision ?? 0) + 1;
          const nextIdbMeta: IdbWorkspaceMeta = {
            ...(currentMeta ?? { ...this.meta, key: WORKSPACE_META_KEY }),
            key: WORKSPACE_META_KEY,
            schemaVersion: 2,
            activeBackend: 'indexeddb',
            workspaceEpoch: liveEpoch,
            idbRevision: nextIdbRev,
            lastIdbWriteAt: now,
          };
          metaStore.put(nextIdbMeta);
          nextMirrorMeta = nextIdbMeta;
          outcome = { ok: true, idbRevision: nextIdbRev, workspaceEpoch: liveEpoch };
        };

        for (const op of operations) {
          const store = tx.objectStore(op.storeName);
          const tk = tombKey(op.storeName, op.record.id);
          const existReq = store.get(op.record.id);
          existReq.onsuccess = () => {
            if (aborted) return;
            const existing = existReq.result as VersionedEntity | undefined;
            const tombReq = tombStore.get(tk);
            tombReq.onsuccess = () => {
              if (aborted) return;
              const tombstone = tombReq.result as DeletionTombstone | undefined;

              if (op.mode === 'create') {
                if (existing) {
                  aborted = true;
                  outcome = {
                    ok: false,
                    conflict: true,
                    reason: 'already-exists',
                    message: 'A conflicting record appeared in another tab. Refresh the Merge preview.',
                  };
                  tx.abort();
                  return;
                }
                if (tombstone && !op.allowRecreateDeleted) {
                  aborted = true;
                  outcome = {
                    ok: false,
                    conflict: true,
                    reason: 'deleted',
                    message: 'A record was deleted in another tab. Refresh the Merge preview.',
                  };
                  tx.abort();
                  return;
                }
                pendingWrites.push(() => {
                  store.put({
                    ...op.record,
                    rev: tombstone && op.allowRecreateDeleted ? tombstone.deletedRev + 1 : 1,
                    gen: op.record.gen ?? createEntityGen(),
                  });
                  if (op.tombstoneKeyToRemove) {
                    tombStore.delete(op.tombstoneKeyToRemove);
                  }
                });
              } else {
                if (!existing) {
                  aborted = true;
                  outcome = {
                    ok: false,
                    conflict: true,
                    reason: tombstone ? 'deleted' : 'missing-or-deleted',
                    message: 'A record targeted for overwrite was deleted in another tab.',
                  };
                  tx.abort();
                  return;
                }
                if (
                  (existing.rev ?? 0) !== (op.expectedRev ?? 0) ||
                  (existing.gen ?? '') !== (op.expectedGen ?? '')
                ) {
                  aborted = true;
                  outcome = {
                    ok: false,
                    conflict: true,
                    reason: 'stale-revision',
                    message: 'A record targeted for overwrite changed in another tab.',
                  };
                  tx.abort();
                  return;
                }
                pendingWrites.push(() => {
                  store.put({
                    ...op.record,
                    rev: (existing.rev ?? 0) + 1,
                    gen: existing.gen ?? createEntityGen(),
                  });
                });
              }
              commitIfReady();
            };
          };
        }
      };

      try {
        await waitTx(tx);
        if (nextMirrorMeta) {
          const { key: _k, ...plain } = nextMirrorMeta as IdbWorkspaceMeta;
          this.mirrorIdbMetaBestEffort(plain);
        }
        return outcome!;
      } catch (err) {
        const failedOutcome = outcome as EntityWriteResult<void> | null;
        if (failedOutcome && !failedOutcome.ok) return failedOutcome;
        return {
          ok: false,
          conflict: false,
          reason: 'write-failed',
          message: `Merge failed: ${errorMessage(err, 'transaction aborted')}.`,
        };
      }
    }

    // Fallback locked Merge
    const lockRes = await this.withFallbackLock<EntityWriteResult<void>>(async () => {
      const liveMeta = getStorageMeta();
      if (liveMeta.workspaceEpoch !== expectedWorkspaceEpoch) {
        return {
          ok: false,
          conflict: true,
          reason: 'workspace-replaced',
          message: 'Workspace changed in another tab. Refresh the Merge preview.',
        };
      }
      const snapshotBefore = safeReadRawSnapshot();
      const ws = readFallbackSnapshot();
      const tombstones = getTombstonesMap();
      const now = new Date().toISOString();

      for (const op of operations) {
        const list = ws[op.storeName] as unknown as VersionedEntity[];
        const idx = list.findIndex((x) => x.id === op.record.id);
        const existing = idx >= 0 ? list[idx] : undefined;
        const tk = tombKey(op.storeName, op.record.id);
        const tombstone = tombstones[tk];

        if (op.mode === 'create') {
          if (existing) {
            return {
              ok: false,
              conflict: true,
              reason: 'already-exists',
              message: 'A conflicting record appeared in another tab.',
            };
          }
          if (tombstone && !op.allowRecreateDeleted) {
            return {
              ok: false,
              conflict: true,
              reason: 'deleted',
              message: 'A record was deleted in another tab.',
            };
          }
          list.push({
            ...op.record,
            rev: tombstone && op.allowRecreateDeleted ? tombstone.deletedRev + 1 : 1,
            gen: op.record.gen ?? createEntityGen(),
          });
          if (op.tombstoneKeyToRemove) {
            delete tombstones[op.tombstoneKeyToRemove];
          }
        } else {
          if (!existing) {
            return {
              ok: false,
              conflict: true,
              reason: tombstone ? 'deleted' : 'missing-or-deleted',
              message: 'A record targeted for overwrite was deleted in another tab.',
            };
          }
          if (
            (existing.rev ?? 0) !== (op.expectedRev ?? 0) ||
            (existing.gen ?? '') !== (op.expectedGen ?? '')
          ) {
            return {
              ok: false,
              conflict: true,
              reason: 'stale-revision',
              message: 'A record targeted for overwrite changed in another tab.',
            };
          }
          list[idx] = {
            ...op.record,
            rev: (existing.rev ?? 0) + 1,
            gen: existing.gen ?? createEntityGen(),
          };
        }
      }

      const serializedMap: Record<string, string> = {};
      for (const storeName of ENTITY_STORE_NAMES) {
        serializedMap[STORAGE_KEYS[storeName]] = JSON.stringify(ws[storeName]);
      }
      const nextFallbackRev = liveMeta.fallbackRevision + 1;
      const nextMeta: StorageMeta = {
        ...liveMeta,
        fallbackRevision: nextFallbackRev,
        fallbackPendingSync: true,
        lastFallbackWriteAt: now,
      };
      try {
        for (const [k, v] of Object.entries(serializedMap)) {
          window.localStorage.setItem(k, v);
          if (window.localStorage.getItem(k) !== v) throw new Error('Write verification failed');
        }
        if (!saveTombstonesMap(tombstones).ok) throw new Error('Tombstone save failed');
        if (!saveStorageMeta(nextMeta).ok) throw new Error('Metadata save failed');
      } catch (err) {
        const rb = restoreRawSnapshot(snapshotBefore);
        if (!rb.ok) {
          this.recoverySnapshot = snapshotBefore;
          this.mode = 'replace-partial-error';
          return {
            ok: false,
            conflict: false,
            reason: 'rollback-failed',
            phase: 'acquired',
            message: 'Storage ran out of space during Merge and rollback failed.',
          };
        }
        return {
          ok: false,
          conflict: false,
          reason: 'write-failed',
          phase: 'acquired',
          message: errorMessage(err, 'Merge failed; previous data restored.'),
        };
      }

      this.meta = nextMeta;
      return { ok: true, fallbackRevision: nextFallbackRev, workspaceEpoch: nextMeta.workspaceEpoch };
    });

    if (!lockRes.ok) {
      return {
        ok: false,
        conflict: lockRes.reason === 'lock-timeout',
        reason: lockRes.reason === 'lock-timeout' ? 'lock-timeout' : 'write-failed',
        phase: lockRes.phase,
        safeToRetry: lockRes.safeToRetry,
        message: lockRes.message,
      };
    }
    return lockRes.value;
  }

  /**
   * Full workspace replacement.
   * - IndexedDB: strictly atomic single-transaction Replace; increments workspaceEpoch.
   * - localStorage fallback: best-effort non-atomic Replace inside Web Lock with preflight
   *   advisory threshold + delta headroom probe + rollback + replace-partial-error recovery.
   */
  async replaceWorkspace(input: ReplaceWorkspaceInput): Promise<EntityWriteResult<WorkspaceSnapshot>> {
    const blocked = this.checkWriteAllowed();
    if (blocked) return blocked;

    if (this.backend === 'indexeddb') {
      const now = new Date().toISOString();
      const db = await this.openDatabase();
      let outcome: EntityWriteResult<WorkspaceSnapshot> | null = null;
      let nextMirrorMeta: StorageMeta | null = null;

      const tx = db.transaction([...ALL_STORE_NAMES], 'readwrite');
      const metaStore = tx.objectStore('meta');
      const tombStore = tx.objectStore('tombstones');

      const metaReq = metaStore.get(WORKSPACE_META_KEY);
      metaReq.onsuccess = () => {
        const currentMeta = metaReq.result as IdbWorkspaceMeta | undefined;
        const liveEpoch = currentMeta?.workspaceEpoch ?? 1;
        const liveRev = currentMeta?.idbRevision ?? 0;
        if (liveEpoch !== input.expectedWorkspaceEpoch || liveRev !== input.expectedRevision) {
          outcome = {
            ok: false,
            conflict: true,
            reason: 'workspace-replaced',
            message: 'Workspace changed in another tab. Refresh the backup preview before replacing.',
          };
          tx.abort();
          return;
        }

        const tombReq = tombStore.getAll();
        tombReq.onsuccess = () => {
          const priorTombstones = new Map<string, number>();
          for (const t of (tombReq.result as DeletionTombstone[]) ?? []) {
            priorTombstones.set(t.key, t.deletedRev);
          }

          const nextSnapshot: WorkspaceSnapshot = makeEmptySnapshot();
          for (const storeName of ENTITY_STORE_NAMES) {
            const store = tx.objectStore(storeName);
            store.clear();
            const items = input.snapshot[storeName] as unknown as VersionedEntity[];
            const savedItems: VersionedEntity[] = [];
            for (const item of items) {
              const oldDeletedRev = priorTombstones.get(tombKey(storeName, item.id)) ?? 0;
              const nextRec: VersionedEntity = {
                ...item,
                rev: Math.max(item.rev ?? 0, oldDeletedRev) + 1,
                gen: createEntityGen(),
              };
              store.put(nextRec);
              savedItems.push(nextRec);
            }
            (nextSnapshot[storeName] as unknown as VersionedEntity[]) = savedItems;
          }

          tombStore.clear();
          const nextEpoch = liveEpoch + 1;
          const nextIdbRev = liveRev + 1;
          const nextIdbMeta: IdbWorkspaceMeta = {
            ...(currentMeta ?? { ...this.meta, key: WORKSPACE_META_KEY }),
            key: WORKSPACE_META_KEY,
            schemaVersion: 2,
            activeBackend: 'indexeddb',
            workspaceEpoch: nextEpoch,
            idbRevision: nextIdbRev,
            lastIdbWriteAt: now,
            lastIdbSummary: computeWorkspaceSummary(nextSnapshot),
          };
          metaStore.put(nextIdbMeta);
          nextMirrorMeta = nextIdbMeta;
          outcome = {
            ok: true,
            record: nextSnapshot,
            idbRevision: nextIdbRev,
            workspaceEpoch: nextEpoch,
          };
        };
      };

      try {
        await waitTx(tx);
        if (nextMirrorMeta) {
          const { key: _k, ...plain } = nextMirrorMeta as IdbWorkspaceMeta;
          this.mirrorIdbMetaBestEffort(plain);
        }
        if (input.replaceSettings && input.settings) {
          storage.saveSettings(input.settings);
        }
        return outcome!;
      } catch (err) {
        const failedOutcome = outcome as EntityWriteResult<WorkspaceSnapshot> | null;
        if (failedOutcome && !failedOutcome.ok) return failedOutcome;
        return {
          ok: false,
          conflict: false,
          reason: 'write-failed',
          message: isQuotaError(err)
            ? 'Browser storage quota exceeded during Replace. Your existing workspace is unchanged.'
            : `Replace failed: ${errorMessage(err, 'transaction aborted')}. Existing workspace unchanged.`,
        };
      }
    }

    // localStorage fallback best-effort non-atomic Replace inside Web Lock
    const lockRes = await this.withFallbackLock<EntityWriteResult<WorkspaceSnapshot>>(async () => {
      const liveMeta = getStorageMeta();
      if (
        liveMeta.workspaceEpoch !== input.expectedWorkspaceEpoch ||
        liveMeta.fallbackRevision !== input.expectedRevision
      ) {
        return {
          ok: false,
          conflict: true,
          reason: 'workspace-replaced',
          message: 'Workspace changed in another tab. Refresh the preview before replacing.',
        };
      }

      const nextSnapshot: WorkspaceSnapshot = {
        documents: input.snapshot.documents.map((d) => ({ ...d, rev: (d.rev ?? 0) + 1, gen: createEntityGen() })),
        conversations: input.snapshot.conversations.map((c) => ({ ...c, rev: (c.rev ?? 0) + 1, gen: createEntityGen() })),
        insights: input.snapshot.insights.map((i) => ({ ...i, rev: (i.rev ?? 0) + 1, gen: createEntityGen() })),
        connections: input.snapshot.connections.map((c) => ({ ...c, rev: (c.rev ?? 0) + 1, gen: createEntityGen() })),
        quizzes: input.snapshot.quizzes.map((q) => ({ ...q, rev: (q.rev ?? 0) + 1, gen: createEntityGen() })),
      };

      const targetEntries: Record<string, string> = {};
      for (const storeName of ENTITY_STORE_NAMES) {
        targetEntries[STORAGE_KEYS[storeName]] = JSON.stringify(nextSnapshot[storeName]);
      }
      targetEntries[TOMBSTONES_KEY] = JSON.stringify({});
      if (input.replaceSettings && input.settings) {
        targetEntries[STORAGE_KEYS.settings] = JSON.stringify(input.settings);
      }

      const incomingBytes = estimateSerializedUtf16Bytes(targetEntries);
      const otherBytes = estimateOtherLocalStorageUtf16Bytes();
      const currentAppBytes = storage.estimateUsageBytes();

      if (!input.overrideAdvisoryLimit && incomingBytes + otherBytes > FALLBACK_ADVISORY_REPLACE_BYTES) {
        return {
          ok: false,
          conflict: false,
          reason: 'write-failed',
          message:
            'Estimated backup size exceeds the advisory UTF-16 heuristic for browser fallback storage. Switch to a browser with IndexedDB enabled or use a smaller backup.',
        };
      }

      const probe = probeBestEffortLocalStorageHeadroom(incomingBytes - currentAppBytes);
      if (!probe.ok) {
        return {
          ok: false,
          conflict: false,
          reason: 'write-failed',
          message: probe.error ?? 'Best-effort storage check failed.',
        };
      }

      const snapshotBefore = safeReadRawSnapshot();
      const writtenKeys: string[] = [];

      // Order shrinking keys first to minimize peak usage
      const orderedEntries = Object.entries(targetEntries).sort(([ka, va], [kb, vb]) => {
        const deltaA = (va.length - (snapshotBefore[ka]?.length ?? 0)) * 2;
        const deltaB = (vb.length - (snapshotBefore[kb]?.length ?? 0)) * 2;
        return deltaA - deltaB;
      });

      const nextEpoch = liveMeta.workspaceEpoch + 1;
      const nextFallbackRev = liveMeta.fallbackRevision + 1;
      const nextMeta: StorageMeta = {
        ...liveMeta,
        workspaceEpoch: nextEpoch,
        fallbackRevision: nextFallbackRev,
        fallbackPendingSync: true,
        lastFallbackWriteAt: new Date().toISOString(),
      };

      try {
        for (const [key, value] of orderedEntries) {
          window.localStorage.setItem(key, value);
          writtenKeys.push(key);
          if (window.localStorage.getItem(key) !== value) {
            throw new Error(`Write verification failed for ${key}`);
          }
        }
        const mSaved = saveStorageMeta(nextMeta);
        if (!mSaved.ok) throw new Error(mSaved.error);
      } catch (err) {
        const partialRestore: Record<string, string | null> = {};
        for (const wk of writtenKeys) {
          partialRestore[wk] = snapshotBefore[wk] ?? null;
        }
        partialRestore[STORAGE_META_KEY] = snapshotBefore[STORAGE_META_KEY] ?? null;
        const rb = restoreRawSnapshot(partialRestore);
        if (!rb.ok) {
          this.recoverySnapshot = snapshotBefore;
          this.mode = 'replace-partial-error';
          return {
            ok: false,
            conflict: false,
            reason: 'rollback-failed',
            phase: 'acquired',
            message:
              'Browser storage ran out of space during Replace and rollback could not restore all keys. Do not close this tab before downloading your recovery backup.',
          };
        }
        return {
          ok: false,
          conflict: false,
          reason: 'write-failed',
          phase: 'acquired',
          message: isQuotaError(err)
            ? 'Replace failed (storage full). Your previous workspace was restored.'
            : `Replace failed: ${errorMessage(err, 'write error')}. Your previous workspace was restored.`,
        };
      }

      this.meta = nextMeta;
      return {
        ok: true,
        record: nextSnapshot,
        fallbackRevision: nextFallbackRev,
        workspaceEpoch: nextEpoch,
      };
    });

    if (!lockRes.ok) {
      return {
        ok: false,
        conflict: lockRes.reason === 'lock-timeout',
        reason: lockRes.reason === 'lock-timeout' ? 'lock-timeout' : 'write-failed',
        phase: lockRes.phase,
        safeToRetry: lockRes.safeToRetry,
        message: lockRes.message,
      };
    }
    return lockRes.value;
  }

  /**
   * Clears all 5 entity stores and tombstones, incrementing workspaceEpoch so stale tabs
   * cannot resurrect old records.
   */
  async clearAll(input: ClearAllInput): Promise<EntityWriteResult<void>> {
    const blocked = this.checkWriteAllowed();
    if (blocked) return blocked;

    if (this.backend === 'indexeddb') {
      const now = new Date().toISOString();
      const db = await this.openDatabase();
      let outcome: EntityWriteResult<void> | null = null;
      let nextMirrorMeta: StorageMeta | null = null;

      const tx = db.transaction([...ALL_STORE_NAMES], 'readwrite');
      const metaStore = tx.objectStore('meta');
      const metaReq = metaStore.get(WORKSPACE_META_KEY);
      metaReq.onsuccess = () => {
        const currentMeta = metaReq.result as IdbWorkspaceMeta | undefined;
        const liveEpoch = currentMeta?.workspaceEpoch ?? 1;
        const liveRev = currentMeta?.idbRevision ?? 0;
        if (liveEpoch !== input.expectedWorkspaceEpoch || liveRev !== input.expectedRevision) {
          outcome = {
            ok: false,
            conflict: true,
            reason: 'workspace-replaced',
            message: 'Workspace changed in another tab. Reload before clearing all data.',
          };
          tx.abort();
          return;
        }
        for (const storeName of ENTITY_STORE_NAMES) {
          tx.objectStore(storeName).clear();
        }
        tx.objectStore('tombstones').clear();
        const nextEpoch = liveEpoch + 1;
        const nextIdbRev = liveRev + 1;
        const nextIdbMeta: IdbWorkspaceMeta = {
          ...(currentMeta ?? { ...this.meta, key: WORKSPACE_META_KEY }),
          key: WORKSPACE_META_KEY,
          schemaVersion: 2,
          activeBackend: 'indexeddb',
          workspaceEpoch: nextEpoch,
          idbRevision: nextIdbRev,
          lastIdbWriteAt: now,
          lastIdbSummary: { documents: 0, conversations: 0, insights: 0, connections: 0, quizzes: 0 },
          v1BackupRetained: input.alsoClearLegacyKeys ? false : hasLegacyDataKeys(),
        };
        metaStore.put(nextIdbMeta);
        nextMirrorMeta = nextIdbMeta;
        outcome = { ok: true, idbRevision: nextIdbRev, workspaceEpoch: nextEpoch };
      };

      try {
        await waitTx(tx);
        if (input.alsoClearLegacyKeys) {
          clearLegacyDataKeys();
          clearTombstonesKey();
        }
        if (nextMirrorMeta) {
          const { key: _k, ...plain } = nextMirrorMeta as IdbWorkspaceMeta;
          this.mirrorIdbMetaBestEffort(plain);
        }
        return outcome!;
      } catch (err) {
        const failedOutcome = outcome as EntityWriteResult<void> | null;
        if (failedOutcome && !failedOutcome.ok) return failedOutcome;
        return {
          ok: false,
          conflict: false,
          reason: 'write-failed',
          message: `Clear failed: ${errorMessage(err, 'transaction aborted')}.`,
        };
      }
    }

    const lockRes = await this.withFallbackLock<EntityWriteResult<void>>(async () => {
      const liveMeta = getStorageMeta();
      if (
        liveMeta.workspaceEpoch !== input.expectedWorkspaceEpoch ||
        liveMeta.fallbackRevision !== input.expectedRevision
      ) {
        return {
          ok: false,
          conflict: true,
          reason: 'workspace-replaced',
          message: 'Workspace changed in another tab. Reload before clearing.',
        };
      }
      clearLegacyDataKeys();
      clearTombstonesKey();
      const nextEpoch = liveMeta.workspaceEpoch + 1;
      const nextFallbackRev = liveMeta.fallbackRevision + 1;
      const nextMeta: StorageMeta = {
        ...liveMeta,
        workspaceEpoch: nextEpoch,
        fallbackRevision: nextFallbackRev,
        fallbackPendingSync: true,
        v1BackupRetained: false,
        lastFallbackWriteAt: new Date().toISOString(),
      };
      saveStorageMeta(nextMeta);
      this.meta = nextMeta;
      return { ok: true, fallbackRevision: nextFallbackRev, workspaceEpoch: nextEpoch };
    });

    if (!lockRes.ok) {
      return {
        ok: false,
        conflict: lockRes.reason === 'lock-timeout',
        reason: lockRes.reason === 'lock-timeout' ? 'lock-timeout' : 'write-failed',
        phase: lockRes.phase,
        safeToRetry: lockRes.safeToRetry,
        message: lockRes.message,
      };
    }
    return lockRes.value;
  }

  /**
   * Explicitly removes the frozen legacy localStorage copy after migration (user action only).
   */
  async removeLegacyBackupCopy(): Promise<{ ok: boolean; error?: string }> {
    if (this.backend !== 'indexeddb' || this.meta.schemaVersion !== 2) {
      return {
        ok: false,
        error: 'Legacy backup copy can only be removed after verified migration to IndexedDB.',
      };
    }
    clearLegacyDataKeys();
    const nextMeta: StorageMeta = {
      ...this.meta,
      v1BackupRetained: false,
      v1SnapshotAt: undefined,
    };
    const saved = saveStorageMeta(nextMeta);
    this.meta = nextMeta;
    return saved;
  }

  // Convenience export of entity store names for tests/callers
  static readonly ENTITY_STORES = ENTITY_STORE_NAMES;
}

export const workspaceRepo = new WorkspaceRepository();
