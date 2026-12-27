import type {
  AppSettings,
  ChatConversation,
  ConnectionsAnalysis,
  DeletionTombstone,
  DocumentInsights,
  EntityStoreName,
  KnowledgeDocument,
  QuizRecord,
  StorageMeta,
  WorkspaceBackup,
  WorkspaceSnapshot,
  WorkspaceSummaryCounts,
} from '../types';

export const STORAGE_KEYS = {
  documents: 'memora_documents_v1',
  conversations: 'memora_conversations_v1',
  insights: 'memora_insights_v1',
  connections: 'memora_connections_v1',
  quizzes: 'memora_quizzes_v1',
  settings: 'memora_settings_v1',
} as const;

export const LEGACY_DATA_KEYS = [
  STORAGE_KEYS.documents,
  STORAGE_KEYS.conversations,
  STORAGE_KEYS.insights,
  STORAGE_KEYS.connections,
  STORAGE_KEYS.quizzes,
] as const;

export const STORAGE_META_KEY = 'memora_storage_meta_v1';
export const TOMBSTONES_KEY = 'memora_tombstones_v1';
const QUOTA_PROBE_KEY = 'memora_quota_probe_tmp';

/**
 * Advisory UTF-16 heuristic used to reduce mid-write failures in localStorage fallback mode.
 * NOT a universal browser-safe limit (some browsers/private modes allow less or more).
 */
export const FALLBACK_ADVISORY_REPLACE_BYTES = 4 * 1024 * 1024;
export const FALLBACK_MAX_TOMBSTONES = 500;

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'light',
  responseStyle: 'balanced',
  sampleDismissed: false,
};

export function createDefaultStorageMeta(): StorageMeta {
  return {
    schemaVersion: 1,
    activeBackend: 'localstorage-fallback',
    workspaceEpoch: 1,
    idbRevision: 0,
    fallbackRevision: 0,
    fallbackPendingSync: false,
    v1BackupRetained: hasLegacyDataKeys(),
  };
}

function safeRead<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function safeWrite<T>(key: string, value: T): { ok: boolean; error?: string } {
  try {
    const serialized = JSON.stringify(value);
    window.localStorage.setItem(key, serialized);
    return { ok: true };
  } catch (err) {
    const isQuota =
      err instanceof DOMException &&
      (err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED');
    return {
      ok: false,
      error: isQuota
        ? 'Browser storage is full. Consider removing unused documents or exporting your workspace.'
        : 'Unable to save data to browser storage.',
    };
  }
}

export function hasLegacyDataKeys(): boolean {
  try {
    return LEGACY_DATA_KEYS.some((key) => window.localStorage.getItem(key) !== null);
  } catch {
    return false;
  }
}

/**
 * Removes only the 5 legacy data keys. Never deletes settings or storage metadata.
 * Call only on explicit user action (e.g. "Remove legacy backup copy" or "Clear all").
 */
export function clearLegacyDataKeys(): void {
  try {
    for (const key of LEGACY_DATA_KEYS) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage removal errors in restricted environments
  }
}

export function getStorageMeta(): StorageMeta {
  const defaults = createDefaultStorageMeta();
  const stored = safeRead<Partial<StorageMeta>>(STORAGE_META_KEY, {});
  const schemaVersion: 1 | 2 = stored.schemaVersion === 2 ? 2 : 1;
  return {
    ...defaults,
    ...stored,
    schemaVersion,
    activeBackend:
      stored.activeBackend === 'indexeddb' ? 'indexeddb' : 'localstorage-fallback',
    workspaceEpoch:
      typeof stored.workspaceEpoch === 'number' && Number.isFinite(stored.workspaceEpoch) && stored.workspaceEpoch >= 1
        ? Math.floor(stored.workspaceEpoch)
        : 1,
    idbRevision:
      typeof stored.idbRevision === 'number' && Number.isFinite(stored.idbRevision) && stored.idbRevision >= 0
        ? Math.floor(stored.idbRevision)
        : 0,
    fallbackRevision:
      typeof stored.fallbackRevision === 'number' && Number.isFinite(stored.fallbackRevision) && stored.fallbackRevision >= 0
        ? Math.floor(stored.fallbackRevision)
        : 0,
    fallbackPendingSync: Boolean(stored.fallbackPendingSync),
    v1BackupRetained:
      typeof stored.v1BackupRetained === 'boolean'
        ? stored.v1BackupRetained
        : hasLegacyDataKeys(),
  };
}

export function saveStorageMeta(meta: StorageMeta): { ok: boolean; error?: string } {
  try {
    const serialized = JSON.stringify(meta);
    window.localStorage.setItem(STORAGE_META_KEY, serialized);
    if (window.localStorage.getItem(STORAGE_META_KEY) !== serialized) {
      return { ok: false, error: 'Storage metadata write verification failed.' };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: 'Unable to update storage metadata.' };
  }
}

export function pruneTombstonesMap(
  map: Record<string, DeletionTombstone>,
  maxEntries: number = FALLBACK_MAX_TOMBSTONES
): Record<string, DeletionTombstone> {
  const entries = Object.entries(map);
  if (entries.length <= maxEntries) return map;
  entries.sort((a, b) => Date.parse(b[1].deletedAt) - Date.parse(a[1].deletedAt));
  return Object.fromEntries(entries.slice(0, maxEntries));
}

export function getTombstonesMap(): Record<string, DeletionTombstone> {
  const raw = safeRead<Record<string, DeletionTombstone>>(TOMBSTONES_KEY, {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw;
}

export function saveTombstonesMap(
  map: Record<string, DeletionTombstone>
): { ok: boolean; error?: string } {
  const pruned = pruneTombstonesMap(map, FALLBACK_MAX_TOMBSTONES);
  try {
    const serialized = JSON.stringify(pruned);
    window.localStorage.setItem(TOMBSTONES_KEY, serialized);
    if (window.localStorage.getItem(TOMBSTONES_KEY) !== serialized) {
      return { ok: false, error: 'Tombstone metadata write verification failed.' };
    }
    return { ok: true };
  } catch (err) {
    const isQuota =
      err instanceof DOMException &&
      (err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED');
    return {
      ok: false,
      error: isQuota
        ? 'Browser storage is full while saving deletion metadata.'
        : 'Unable to save deletion metadata.',
    };
  }
}

export function clearTombstonesKey(): void {
  try {
    window.localStorage.removeItem(TOMBSTONES_KEY);
  } catch {
    // Ignore storage removal errors
  }
}

export function safeReadRawSnapshot(
  keys: readonly string[] = [...Object.values(STORAGE_KEYS), TOMBSTONES_KEY, STORAGE_META_KEY]
): Record<string, string | null> {
  const snapshot: Record<string, string | null> = {};
  for (const key of keys) {
    try {
      snapshot[key] = window.localStorage.getItem(key);
    } catch {
      snapshot[key] = null;
    }
  }
  return snapshot;
}

export function restoreRawSnapshot(snapshot: Record<string, string | null>): {
  ok: boolean;
  failedKeys: string[];
} {
  const failedKeys: string[] = [];
  for (const [key, value] of Object.entries(snapshot)) {
    try {
      if (value === null) {
        window.localStorage.removeItem(key);
        if (window.localStorage.getItem(key) !== null) {
          failedKeys.push(key);
        }
      } else {
        window.localStorage.setItem(key, value);
        if (window.localStorage.getItem(key) !== value) {
          failedKeys.push(key);
        }
      }
    } catch {
      failedKeys.push(key);
    }
  }
  return { ok: failedKeys.length === 0, failedKeys };
}

/**
 * Estimates UTF-16 byte footprint ((key.length + value.length) * 2) for a map of serialized strings.
 * Approximation only — does not account for browser internal storage overhead.
 */
export function estimateSerializedUtf16Bytes(entries: Record<string, string>): number {
  let total = 0;
  for (const [key, value] of Object.entries(entries)) {
    total += (key.length + value.length) * 2;
  }
  return total;
}

/**
 * Estimates UTF-16 byte footprint for non-Memora keys currently visible in window.localStorage.
 * Does not reflect IndexedDB usage, Cache API usage, or hidden browser caps.
 */
export function estimateOtherLocalStorageUtf16Bytes(): number {
  const memoraKeys = new Set<string>([
    ...Object.values(STORAGE_KEYS),
    STORAGE_META_KEY,
    TOMBSTONES_KEY,
    QUOTA_PROBE_KEY,
  ]);
  let total = 0;
  try {
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (!key || memoraKeys.has(key)) continue;
      const value = window.localStorage.getItem(key);
      if (value !== null) {
        total += (key.length + value.length) * 2;
      }
    }
  } catch {
    return 0;
  }
  return total;
}

/**
 * Best-effort preflight check that temporarily writes a probe string sized to deltaBytes
 * (plus a small safety margin) and immediately removes it. Passing this probe does NOT
 * guarantee a subsequent multi-key import will succeed.
 */
export function probeBestEffortLocalStorageHeadroom(deltaBytes: number): {
  ok: boolean;
  error?: string;
} {
  if (deltaBytes <= 0) return { ok: true };
  const charCount = Math.ceil((deltaBytes + 16 * 1024) / 2);
  try {
    window.localStorage.setItem(QUOTA_PROBE_KEY, 'p'.repeat(charCount));
    return { ok: true };
  } catch (err) {
    const isQuota =
      err instanceof DOMException &&
      (err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED');
    return {
      ok: false,
      error: isQuota
        ? 'Estimated browser fallback storage appears insufficient for this import.'
        : 'Unable to probe browser fallback storage capacity.',
    };
  } finally {
    try {
      window.localStorage.removeItem(QUOTA_PROBE_KEY);
    } catch {
      // Ignore cleanup failure
    }
  }
}

export function computeWorkspaceSummary(snapshot: WorkspaceSnapshot): WorkspaceSummaryCounts {
  return {
    documents: snapshot.documents.length,
    conversations: snapshot.conversations.length,
    insights: snapshot.insights.length,
    connections: snapshot.connections.length,
    quizzes: snapshot.quizzes.length,
  };
}

export interface StoreManifestEntry {
  storeName: EntityStoreName;
  count: number;
  ids: string[];
  fingerprint: string;
  algorithm: 'SHA-256' | 'structural-fnv1a';
}

export async function computeSha256Hex(input: string): Promise<string | null> {
  try {
    if (typeof crypto === 'undefined' || !crypto.subtle?.digest) {
      return null;
    }
    const encoded = new TextEncoder().encode(input);
    const buffer = await crypto.subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(buffer))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return null;
  }
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function recordSignature(
  storeName: EntityStoreName,
  record: { id: string; rev?: number; gen?: string }
): string {
  const r = record as Record<string, unknown>;
  const ts =
    storeName === 'documents'
      ? r.uploadedAt
      : storeName === 'conversations'
        ? r.updatedAt
        : storeName === 'quizzes'
          ? r.completedAt ?? r.generatedAt
          : r.generatedAt;
  const serializedLen = JSON.stringify(record).length;
  return `${record.id}|${record.rev ?? 0}|${record.gen ?? ''}|${String(ts ?? '')}|${serializedLen}`;
}

export async function computeStoreManifest(
  storeName: EntityStoreName,
  records: ReadonlyArray<{ id: string; rev?: number; gen?: string }>
): Promise<StoreManifestEntry> {
  const sorted = [...records].sort((a, b) => a.id.localeCompare(b.id));
  const ids = sorted.map((r) => r.id);
  const sigPayload = sorted.map((r) => recordSignature(storeName, r)).join('\n');
  const sha = await computeSha256Hex(sigPayload);
  return {
    storeName,
    count: ids.length,
    ids,
    fingerprint: sha ?? fnv1aHex(sigPayload),
    algorithm: sha ? 'SHA-256' : 'structural-fnv1a',
  };
}

export const storage = {
  getDocuments: (): KnowledgeDocument[] => safeRead<KnowledgeDocument[]>(STORAGE_KEYS.documents, []),
  saveDocuments: (docs: KnowledgeDocument[]) => safeWrite(STORAGE_KEYS.documents, docs),

  getConversations: (): ChatConversation[] =>
    safeRead<ChatConversation[]>(STORAGE_KEYS.conversations, []),
  saveConversations: (items: ChatConversation[]) => safeWrite(STORAGE_KEYS.conversations, items),

  getInsights: (): DocumentInsights[] => safeRead<DocumentInsights[]>(STORAGE_KEYS.insights, []),
  saveInsights: (items: DocumentInsights[]) => safeWrite(STORAGE_KEYS.insights, items),

  getConnections: (): ConnectionsAnalysis[] =>
    safeRead<ConnectionsAnalysis[]>(STORAGE_KEYS.connections, []),
  saveConnections: (items: ConnectionsAnalysis[]) => safeWrite(STORAGE_KEYS.connections, items),

  getQuizzes: (): QuizRecord[] => safeRead<QuizRecord[]>(STORAGE_KEYS.quizzes, []),
  saveQuizzes: (items: QuizRecord[]) => safeWrite(STORAGE_KEYS.quizzes, items),

  getSettings: (): AppSettings => {
    const stored = safeRead<Partial<AppSettings>>(STORAGE_KEYS.settings, {});
    return { ...DEFAULT_SETTINGS, ...stored };
  },
  saveSettings: (settings: AppSettings) => safeWrite(STORAGE_KEYS.settings, settings),

  estimateUsageBytes: (): number => {
    let total = 0;
    for (const key of Object.values(STORAGE_KEYS)) {
      try {
        const value = window.localStorage.getItem(key);
        if (value) total += value.length * 2; // UTF-16 byte estimate
      } catch {
        // Ignore
      }
    }
    return total;
  },

  clearAll: () => {
    try {
      for (const key of Object.values(STORAGE_KEYS)) {
        window.localStorage.removeItem(key);
      }
      window.localStorage.removeItem(TOMBSTONES_KEY);
    } catch {
      // Ignore
    }
  },

  buildBackup: (payload: Omit<WorkspaceBackup, 'version' | 'exportedAt'>): WorkspaceBackup => ({
    version: 1,
    exportedAt: new Date().toISOString(),
    ...payload,
  }),
};

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatRelativeDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Recently';
  const diffMs = Date.now() - date.getTime();
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return 'Just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

export function createId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID().slice(0, 12)}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createEntityGen(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().slice(0, 12);
  }
  return `g-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
