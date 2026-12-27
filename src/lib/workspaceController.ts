import type {
  AppSettings,
  ChatConversation,
  ConnectionsAnalysis,
  DeletionTombstone,
  DocumentDeletionMode,
  DocumentInsights,
  EntityConflictReason,
  EntityStoreName,
  EntityWriteResult,
  KnowledgeDocument,
  PersistenceBackend,
  PersistenceMode,
  QuizRecord,
  StorageMeta,
  WorkspaceBackup,
  WorkspaceSnapshot,
  WorkspaceSummaryCounts,
} from '../types';
import {
  detachDocumentReferences,
  purgeDocumentLinkedData,
  type DocumentCleanupPlan,
} from './documentCleanup';
import {
  analyzeBackupMerge,
  buildMergePlan,
  buildVersionedBackup,
  parseAndValidateBackup,
  resolveSettingsForMerge,
  type BackupValidationErrorCode,
  type IntegrityCheckResult,
  type MergeAnalysis,
  type MergeDecisions,
} from './backupSchema';
import {
  workspaceRepo,
  type ConnectionEvent,
  type InitResult,
  type WorkspaceRepository,
} from './persistence';
import {
  computeWorkspaceSummary,
  estimateOtherLocalStorageUtf16Bytes,
  estimateSerializedUtf16Bytes,
  FALLBACK_ADVISORY_REPLACE_BYTES,
  LEGACY_DATA_KEYS,
  safeReadRawSnapshot,
  storage,
  STORAGE_KEYS,
} from './storage';

export interface ValidBackupImportPreview {
  ok: true;
  backup: WorkspaceBackup;
  sourceVersion: number;
  upgradedFromV1: boolean;
  integrity: IntegrityCheckResult;
  warnings: string[];
  rawSizeBytes: number;
  analysis: MergeAnalysis;
  replaceSummary: WorkspaceSummaryCounts;
  currentSummary: WorkspaceSummaryCounts;
  previewEpoch: number;
  previewRevision: number;
  backend: PersistenceBackend;
  fallbackAdvisoryExceeded: boolean;
  estimatedStorageBytes: number;
  settingsWillChangeOnMerge: boolean;
}

export interface InvalidBackupImportPreview {
  ok: false;
  code: BackupValidationErrorCode;
  error: string;
  details?: string[];
  integrity?: IntegrityCheckResult;
}

export type BackupImportPreview = ValidBackupImportPreview | InvalidBackupImportPreview;

export type MergeCommitResult =
  | {
      ok: true;
      noop: boolean;
      addedCount: number;
      overwrittenCount: number;
      restoredCount: number;
      skippedCount: number;
      nextSettings: AppSettings;
    }
  | {
      ok: false;
      conflict: boolean;
      reason: EntityConflictReason;
      error: string;
    };

export interface WorkspaceConflictState {
  storeName?: EntityStoreName;
  entityId?: string;
  reason: EntityConflictReason;
  message: string;
  latestRecord?: unknown;
  deletedAt?: string;
}

export interface WorkspaceControllerState {
  hydrated: boolean;
  loading: boolean;
  mode: PersistenceMode;
  backend: PersistenceBackend;
  meta: StorageMeta;
  snapshot: WorkspaceSnapshot;
  tombstones: Record<string, DeletionTombstone>;
  recoveryReason?: InitResult['recoveryReason'];
  recoveryMessage?: string;
  error: string | null;
  notice: string | null;
  conflict: WorkspaceConflictState | null;
  webLocksAvailable: boolean;
  broadcastChannelAvailable: boolean;
}

function emptySnapshot(): WorkspaceSnapshot {
  return {
    documents: [],
    conversations: [],
    insights: [],
    connections: [],
    quizzes: [],
  };
}

function createInitialMeta(): StorageMeta {
  return {
    schemaVersion: 1,
    activeBackend: 'localstorage-fallback',
    workspaceEpoch: 1,
    idbRevision: 0,
    fallbackRevision: 0,
    fallbackPendingSync: false,
    v1BackupRetained: false,
  };
}

const MAX_SAVED_CONNECTIONS = 6;

export class WorkspaceController {
  private readonly repo: WorkspaceRepository;
  private state: WorkspaceControllerState;
  private listeners = new Set<(state: WorkspaceControllerState) => void>();
  private entityQueues = new Map<string, Promise<unknown>>();
  private onConnectionNotice?: (event: ConnectionEvent) => void;

  constructor(
    repo: WorkspaceRepository = workspaceRepo,
    options: { onConnectionNotice?: (event: ConnectionEvent) => void } = {}
  ) {
    this.repo = repo;
    this.onConnectionNotice = options.onConnectionNotice;
    this.state = {
      hydrated: false,
      loading: true,
      mode: repo.getMode(),
      backend: repo.getBackend(),
      meta: createInitialMeta(),
      snapshot: emptySnapshot(),
      tombstones: {},
      error: null,
      notice: null,
      conflict: null,
      webLocksAvailable: repo.getWebLocksAvailable(),
      broadcastChannelAvailable: repo.getBroadcastChannelAvailable(),
    };
  }

  subscribe(listener: (state: WorkspaceControllerState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getState(): WorkspaceControllerState {
    return this.state;
  }

  private setState(partial: Partial<WorkspaceControllerState>): void {
    this.state = { ...this.state, ...partial };
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  private enqueue<T>(queueKey: string, task: () => Promise<T>): Promise<T> {
    const prev = this.entityQueues.get(queueKey) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    this.entityQueues.set(queueKey, next);
    void next.finally(() => {
      if (this.entityQueues.get(queueKey) === next) {
        this.entityQueues.delete(queueKey);
      }
    });
    return next;
  }

  private handleWriteFailure(
    result: Extract<EntityWriteResult<unknown>, { ok: false }>,
    storeName?: EntityStoreName,
    entityId?: string
  ): void {
    const nextMode = this.repo.getMode();
    if (result.conflict) {
      this.setState({
        mode: nextMode,
        conflict: {
          storeName,
          entityId,
          reason: result.reason,
          message: result.message,
          latestRecord: result.latestRecord,
          deletedAt: result.deletedAt,
        },
        error: result.message,
      });
    } else {
      this.setState({
        mode: nextMode,
        error: result.message,
      });
    }
  }

  private syncMetaFromRepo(override?: {
    idbRevision?: number;
    fallbackRevision?: number;
    workspaceEpoch?: number;
  }): StorageMeta {
    const meta = this.repo.getMeta();
    return {
      ...meta,
      ...(override?.idbRevision !== undefined ? { idbRevision: override.idbRevision } : {}),
      ...(override?.fallbackRevision !== undefined ? { fallbackRevision: override.fallbackRevision } : {}),
      ...(override?.workspaceEpoch !== undefined ? { workspaceEpoch: override.workspaceEpoch } : {}),
    };
  }

  clearError(): void {
    this.setState({ error: null });
  }

  clearNotice(): void {
    this.setState({ notice: null });
  }

  clearConflict(): void {
    this.setState({ conflict: null });
  }

  /**
   * Initializes persistence before enabling mutations. Seeds sample documents ONLY
   * when writable, library is empty, sampleDismissed is false, and no sample tombstones exist.
   */
  async hydrate(
    settings: AppSettings,
    sampleDocuments: KnowledgeDocument[]
  ): Promise<WorkspaceControllerState> {
    this.setState({ loading: true, error: null });
    const res = await this.repo.init();

    let snapshot = res.snapshot;
    let meta = res.meta;
    const isWritable = res.mode === 'indexeddb' || res.mode === 'localstorage-fallback';

    if (
      isWritable &&
      snapshot.documents.length === 0 &&
      !settings.sampleDismissed &&
      sampleDocuments.length > 0
    ) {
      const hasAnySampleTombstone = sampleDocuments.some(
        (doc) => Boolean(res.tombstones[`documents:${doc.id}`])
      );
      if (!hasAnySampleTombstone) {
        const seededDocs: KnowledgeDocument[] = [];
        for (const sampleDoc of sampleDocuments) {
          const created = await this.repo.upsertEntity({
            storeName: 'documents',
            mode: 'create',
            record: sampleDoc,
            expectedWorkspaceEpoch: meta.workspaceEpoch,
          });
          if (created.ok && created.record) {
            seededDocs.push(created.record);
            meta = this.syncMetaFromRepo(created);
          }
        }
        if (seededDocs.length > 0) {
          snapshot = { ...snapshot, documents: seededDocs };
        }
      }
    }

    this.setState({
      hydrated: true,
      loading: false,
      mode: res.mode,
      backend: res.backend,
      meta,
      snapshot,
      tombstones: res.tombstones,
      recoveryReason: res.recoveryReason,
      recoveryMessage: res.message,
      webLocksAvailable: res.webLocksAvailable,
      broadcastChannelAvailable: res.broadcastChannelAvailable,
      error: null,
    });
    return this.state;
  }

  async reloadFromRepo(): Promise<WorkspaceControllerState> {
    const loaded = await this.repo.loadAll();
    this.setState({
      mode: this.repo.getMode(),
      backend: this.repo.getBackend(),
      meta: loaded.meta,
      snapshot: loaded.snapshot,
      tombstones: loaded.tombstones,
      conflict: null,
      error: null,
    });
    return this.state;
  }

  /**
   * Loads the frozen legacy v1 snapshot strictly into React memory (read-only) for inspection
   * during recovery-readonly mode without modifying storage.
   */
  viewFrozenLegacySnapshotReadOnly(): void {
    if (this.state.mode !== 'recovery-readonly') return;
    const legacySnapshot: WorkspaceSnapshot = {
      documents: storage.getDocuments(),
      conversations: storage.getConversations(),
      insights: storage.getInsights(),
      connections: storage.getConnections(),
      quizzes: storage.getQuizzes(),
    };
    this.setState({
      snapshot: legacySnapshot,
      notice:
        'Viewing older frozen legacy snapshot (read-only). Changes cannot be saved until IndexedDB is available again.',
    });
  }

  buildRecoveryExportJson(): string | null {
    const partial = this.repo.getPartialReplaceRecoverySnapshot();
    const raw =
      partial ??
      (this.state.meta.v1BackupRetained
        ? safeReadRawSnapshot([...LEGACY_DATA_KEYS, STORAGE_KEYS.settings])
        : null);
    if (!raw) return null;

    const safeParseList = (key: string): unknown[] => {
      const val = raw[key];
      if (!val) return [];
      try {
        const parsed: unknown = JSON.parse(val);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    };

    const rawSettings = raw[STORAGE_KEYS.settings];
    let settingsObj: AppSettings = storage.getSettings();
    if (rawSettings) {
      try {
        settingsObj = { ...settingsObj, ...(JSON.parse(rawSettings) as Partial<AppSettings>) };
      } catch {
        // Keep current settings
      }
    }

    return JSON.stringify(
      {
        version: 1,
        exportedAt: new Date().toISOString(),
        recoveryExport: true,
        documents: safeParseList(STORAGE_KEYS.documents),
        conversations: safeParseList(STORAGE_KEYS.conversations),
        insights: safeParseList(STORAGE_KEYS.insights),
        connections: safeParseList(STORAGE_KEYS.connections),
        quizzes: safeParseList(STORAGE_KEYS.quizzes),
        settings: settingsObj,
      },
      null,
      2
    );
  }

  async retryPartialReplaceRollback(): Promise<boolean> {
    const res = await this.repo.retryPartialReplaceRollback();
    if (!res.ok) {
      this.setState({
        error: `Rollback still incomplete for: ${res.failedKeys.join(', ')}. Free browser storage space or download the recovery backup.`,
      });
      return false;
    }
    await this.reloadFromRepo();
    this.setState({ notice: 'Previous workspace restored from recovery snapshot.' });
    return true;
  }

  handleExternalStorageEvent(event: StorageEvent): void {
    this.onConnectionNotice?.({ type: 'external-storage-change', key: event.key });
    if (this.state.mode === 'localstorage-fallback' && event.key?.startsWith('memora_')) {
      this.setState({
        notice: 'Another browser tab updated this workspace. Reload to avoid stale conflicts.',
      });
      return;
    }
    if (this.state.mode === 'indexeddb' && event.key === 'memora_storage_meta_v1' && event.newValue) {
      try {
        const parsed = JSON.parse(event.newValue) as Partial<StorageMeta>;
        if (
          typeof parsed.workspaceEpoch === 'number' &&
          parsed.workspaceEpoch > this.state.meta.workspaceEpoch
        ) {
          this.setState({
            conflict: {
              reason: 'workspace-replaced',
              message: 'This workspace was replaced or cleared in another tab. Reload to load the latest workspace.',
            },
            error: 'This workspace was replaced or cleared in another tab. Reload to load the latest workspace.',
          });
        }
      } catch {
        // Ignore malformed event payload
      }
    }
  }

  // -------------------------------------------------------------------------
  // Targeted Entity Mutations (update React state strictly after ok: true!)
  // -------------------------------------------------------------------------

  async addDocuments(docs: KnowledgeDocument[]): Promise<{ ok: boolean; added: KnowledgeDocument[] }> {
    const added: KnowledgeDocument[] = [];
    for (const doc of docs) {
      const res = await this.repo.upsertEntity({
        storeName: 'documents',
        mode: 'create',
        record: doc,
        expectedWorkspaceEpoch: this.state.meta.workspaceEpoch,
      });
      if (!res.ok || !res.record) {
        if (!res.ok) this.handleWriteFailure(res, 'documents', doc.id);
        return { ok: false, added };
      }
      added.push(res.record);
      this.setState({
        meta: this.syncMetaFromRepo(res),
        snapshot: {
          ...this.state.snapshot,
          documents: [res.record, ...this.state.snapshot.documents],
        },
      });
    }
    return { ok: true, added };
  }

  async updateDocument(doc: KnowledgeDocument): Promise<EntityWriteResult<KnowledgeDocument>> {
    return this.enqueue(`documents:${doc.id}`, async () => {
      const existing = this.state.snapshot.documents.find((d) => d.id === doc.id);
      const res = await this.repo.upsertEntity({
        storeName: 'documents',
        mode: 'update',
        record: doc,
        expectedWorkspaceEpoch: this.state.meta.workspaceEpoch,
        expectedRev: existing?.rev ?? doc.rev ?? 0,
        expectedGen: existing?.gen ?? doc.gen,
      });
      if (!res.ok || !res.record) {
        if (!res.ok) this.handleWriteFailure(res, 'documents', doc.id);
        return res;
      }
      this.setState({
        meta: this.syncMetaFromRepo(res),
        snapshot: {
          ...this.state.snapshot,
          documents: this.state.snapshot.documents.map((d) =>
            d.id === res.record!.id ? res.record! : d
          ),
        },
      });
      return res;
    });
  }

  async deleteDocument(
    docId: string,
    mode: DocumentDeletionMode = 'detach',
    options: { removeSingleDocInsights?: boolean; includeCompletedQuizzes?: boolean } = {}
  ): Promise<EntityWriteResult<void>> {
    const plan: DocumentCleanupPlan =
      mode === 'purge'
        ? purgeDocumentLinkedData(docId, this.state.snapshot, {
            includeCompletedQuizzes: options.includeCompletedQuizzes ?? false,
          })
        : detachDocumentReferences(docId, this.state.snapshot, {
            removeSingleDocInsights: options.removeSingleDocInsights ?? true,
          });

    const res = await this.repo.applyCleanupPlan(plan, this.state.meta.workspaceEpoch);
    if (!res.ok) {
      this.handleWriteFailure(res, 'documents', docId);
      return res;
    }

    const loaded = await this.repo.loadAll();
    this.setState({
      meta: loaded.meta,
      snapshot: loaded.snapshot,
      tombstones: loaded.tombstones,
      conflict: null,
    });
    return res;
  }

  async restoreSampleWorkspace(sampleDocuments: KnowledgeDocument[]): Promise<boolean> {
    const existingIds = new Set(this.state.snapshot.documents.map((d) => d.id));
    const missing = sampleDocuments.filter((s) => !existingIds.has(s.id));
    if (missing.length === 0) return true;

    let anySuccess = false;
    for (const doc of missing) {
      // Explicit intentional fixed-ID recreation path for sample documents
      const res = await this.repo.upsertEntity({
        storeName: 'documents',
        mode: 'create',
        record: doc,
        expectedWorkspaceEpoch: this.state.meta.workspaceEpoch,
        allowRecreateDeleted: true,
      });
      if (!res.ok || !res.record) {
        if (!res.ok) this.handleWriteFailure(res, 'documents', doc.id);
        return anySuccess;
      }
      anySuccess = true;
      const nextTombs = { ...this.state.tombstones };
      delete nextTombs[`documents:${doc.id}`];
      this.setState({
        meta: this.syncMetaFromRepo(res),
        tombstones: nextTombs,
        snapshot: {
          ...this.state.snapshot,
          documents: [...this.state.snapshot.documents, res.record],
        },
      });
    }
    return anySuccess;
  }

  async removeSampleDocuments(): Promise<boolean> {
    const sampleDocs = this.state.snapshot.documents.filter((d) => d.isSample);
    for (const doc of sampleDocs) {
      const res = await this.deleteDocument(doc.id, 'detach');
      if (!res.ok) return false;
    }
    return true;
  }

  async upsertConversation(
    conversation: ChatConversation
  ): Promise<EntityWriteResult<ChatConversation>> {
    return this.enqueue(`conversations:${conversation.id}`, async () => {
      const existing = this.state.snapshot.conversations.find((c) => c.id === conversation.id);
      const res = await this.repo.upsertEntity({
        storeName: 'conversations',
        mode: existing ? 'update' : 'create',
        record: existing ? { ...conversation, id: existing.id } : conversation,
        expectedWorkspaceEpoch: this.state.meta.workspaceEpoch,
        expectedRev: existing ? existing.rev ?? 0 : undefined,
        expectedGen: existing?.gen,
      });
      if (!res.ok || !res.record) {
        if (!res.ok) this.handleWriteFailure(res, 'conversations', conversation.id);
        return res;
      }
      const saved = res.record;
      const current = this.state.snapshot.conversations;
      const idx = current.findIndex((c) => c.id === saved.id);
      const nextList =
        idx === -1 ? [saved, ...current] : current.map((c, i) => (i === idx ? saved : c));
      this.setState({
        meta: this.syncMetaFromRepo(res),
        snapshot: { ...this.state.snapshot, conversations: nextList },
      });
      return res;
    });
  }

  async deleteConversation(id: string): Promise<EntityWriteResult<unknown>> {
    return this.enqueue(`conversations:${id}`, async () => {
      const existing = this.state.snapshot.conversations.find((c) => c.id === id);
      if (!existing) {
        return { ok: true, noop: true, alreadyDeleted: true };
      }
      const res = await this.repo.deleteEntity({
        storeName: 'conversations',
        id,
        expectedWorkspaceEpoch: this.state.meta.workspaceEpoch,
        expectedRev: existing.rev ?? 0,
        expectedGen: existing.gen,
      });
      if (!res.ok) {
        this.handleWriteFailure(res, 'conversations', id);
        return res;
      }
      const nextTombs = { ...this.state.tombstones };
      if (res.deletedRev !== undefined) {
        nextTombs[`conversations:${id}`] = {
          key: `conversations:${id}`,
          storeName: 'conversations',
          id,
          deletedRev: res.deletedRev,
          deletedAt: res.deletedAt ?? new Date().toISOString(),
        };
      }
      this.setState({
        meta: this.syncMetaFromRepo(res),
        tombstones: nextTombs,
        snapshot: {
          ...this.state.snapshot,
          conversations: this.state.snapshot.conversations.filter((c) => c.id !== id),
        },
      });
      return res;
    });
  }

  async saveInsight(insight: DocumentInsights): Promise<EntityWriteResult<DocumentInsights>> {
    return this.enqueue(`insights:${insight.targetKey}`, async () => {
      // Preserve single-record-per-targetKey atomically by updating existing record if present
      const existing = this.state.snapshot.insights.find(
        (i) => i.targetKey === insight.targetKey || i.id === insight.id
      );
      const res = await this.repo.upsertEntity({
        storeName: 'insights',
        mode: existing ? 'update' : 'create',
        record: existing ? { ...insight, id: existing.id } : insight,
        expectedWorkspaceEpoch: this.state.meta.workspaceEpoch,
        expectedRev: existing ? existing.rev ?? 0 : undefined,
        expectedGen: existing?.gen,
      });
      if (!res.ok || !res.record) {
        if (!res.ok) this.handleWriteFailure(res, 'insights', existing?.id ?? insight.id);
        return res;
      }
      const saved = res.record;
      const filtered = this.state.snapshot.insights.filter((i) => i.targetKey !== saved.targetKey);
      this.setState({
        meta: this.syncMetaFromRepo(res),
        snapshot: { ...this.state.snapshot, insights: [saved, ...filtered] },
      });
      return res;
    });
  }

  async saveConnection(
    analysis: ConnectionsAnalysis
  ): Promise<EntityWriteResult<ConnectionsAnalysis>> {
    return this.enqueue(`connections:${analysis.id}`, async () => {
      const res = await this.repo.upsertEntity({
        storeName: 'connections',
        mode: 'create',
        record: analysis,
        expectedWorkspaceEpoch: this.state.meta.workspaceEpoch,
      });
      if (!res.ok || !res.record) {
        if (!res.ok) this.handleWriteFailure(res, 'connections', analysis.id);
        return res;
      }
      let nextList = [res.record, ...this.state.snapshot.connections];
      let nextMeta = this.syncMetaFromRepo(res);
      const nextTombs = { ...this.state.tombstones };

      // Preserve existing 6-analysis cap via targeted deletes (never overwrites other tabs' records)
      if (nextList.length > MAX_SAVED_CONNECTIONS) {
        const toPrune = nextList.slice(MAX_SAVED_CONNECTIONS);
        nextList = nextList.slice(0, MAX_SAVED_CONNECTIONS);
        for (const old of toPrune) {
          const del = await this.repo.deleteEntity({
            storeName: 'connections',
            id: old.id,
            expectedWorkspaceEpoch: nextMeta.workspaceEpoch,
            expectedRev: old.rev ?? 0,
            expectedGen: old.gen,
          });
          if (del.ok) {
            nextMeta = this.syncMetaFromRepo(del);
            if (del.deletedRev !== undefined) {
              nextTombs[`connections:${old.id}`] = {
                key: `connections:${old.id}`,
                storeName: 'connections',
                id: old.id,
                deletedRev: del.deletedRev,
                deletedAt: del.deletedAt ?? new Date().toISOString(),
              };
            }
          }
        }
      }

      this.setState({
        meta: nextMeta,
        tombstones: nextTombs,
        snapshot: { ...this.state.snapshot, connections: nextList },
      });
      return res;
    });
  }

  async upsertQuiz(quiz: QuizRecord): Promise<EntityWriteResult<QuizRecord>> {
    return this.enqueue(`quizzes:${quiz.id}`, async () => {
      const existing = this.state.snapshot.quizzes.find((q) => q.id === quiz.id);
      const res = await this.repo.upsertEntity({
        storeName: 'quizzes',
        mode: existing ? 'update' : 'create',
        record: existing ? { ...quiz, id: existing.id } : quiz,
        expectedWorkspaceEpoch: this.state.meta.workspaceEpoch,
        expectedRev: existing ? existing.rev ?? 0 : undefined,
        expectedGen: existing?.gen,
      });
      if (!res.ok || !res.record) {
        if (!res.ok) this.handleWriteFailure(res, 'quizzes', quiz.id);
        return res;
      }
      const saved = res.record;
      const current = this.state.snapshot.quizzes;
      const idx = current.findIndex((q) => q.id === saved.id);
      const nextList =
        idx === -1 ? [saved, ...current] : current.map((q, i) => (i === idx ? saved : q));
      this.setState({
        meta: this.syncMetaFromRepo(res),
        snapshot: { ...this.state.snapshot, quizzes: nextList },
      });
      return res;
    });
  }

  async deleteQuiz(id: string): Promise<EntityWriteResult<unknown>> {
    return this.enqueue(`quizzes:${id}`, async () => {
      const existing = this.state.snapshot.quizzes.find((q) => q.id === id);
      if (!existing) {
        return { ok: true, noop: true, alreadyDeleted: true };
      }
      const res = await this.repo.deleteEntity({
        storeName: 'quizzes',
        id,
        expectedWorkspaceEpoch: this.state.meta.workspaceEpoch,
        expectedRev: existing.rev ?? 0,
        expectedGen: existing.gen,
      });
      if (!res.ok) {
        this.handleWriteFailure(res, 'quizzes', id);
        return res;
      }
      const nextTombs = { ...this.state.tombstones };
      if (res.deletedRev !== undefined) {
        nextTombs[`quizzes:${id}`] = {
          key: `quizzes:${id}`,
          storeName: 'quizzes',
          id,
          deletedRev: res.deletedRev,
          deletedAt: res.deletedAt ?? new Date().toISOString(),
        };
      }
      this.setState({
        meta: this.syncMetaFromRepo(res),
        tombstones: nextTombs,
        snapshot: {
          ...this.state.snapshot,
          quizzes: this.state.snapshot.quizzes.filter((q) => q.id !== id),
        },
      });
      return res;
    });
  }

  buildSyncBackup(settings: AppSettings): WorkspaceBackup {
    return storage.buildBackup({
      ...this.state.snapshot,
      settings,
    });
  }

  async buildV2Backup(settings: AppSettings): Promise<WorkspaceBackup> {
    return buildVersionedBackup(this.state.snapshot, settings);
  }

  async inspectBackupJson(
    rawJson: string,
    currentSettings: AppSettings = storage.getSettings()
  ): Promise<BackupImportPreview> {
    const rawSizeBytes = rawJson.length * 2;
    const parsed = await parseAndValidateBackup(rawJson, {
      strictIntegrity: true,
      strictDuplicateIds: true,
    });
    if (!parsed.ok) {
      return {
        ok: false,
        code: parsed.code,
        error: parsed.error,
        details: parsed.details,
        integrity: parsed.integrity,
      };
    }

    // Load live committed state when writable so Merge preview reflects true persisted data
    let liveMeta = this.state.meta;
    let liveSnapshot = this.state.snapshot;
    let liveTombstones = this.state.tombstones;
    if (
      this.state.hydrated &&
      (this.state.mode === 'indexeddb' || this.state.mode === 'localstorage-fallback')
    ) {
      const loaded = await this.repo.loadAll();
      liveMeta = loaded.meta;
      liveSnapshot = loaded.snapshot;
      liveTombstones = loaded.tombstones;
      this.setState({
        meta: liveMeta,
        snapshot: liveSnapshot,
        tombstones: liveTombstones,
      });
    }

    const analysis = analyzeBackupMerge(parsed.backup, liveSnapshot, liveTombstones);
    const replaceSummary = computeWorkspaceSummary(parsed.backup);
    const currentSummary = computeWorkspaceSummary(liveSnapshot);
    const backend = this.repo.getBackend();
    const previewRevision =
      backend === 'indexeddb' ? liveMeta.idbRevision : liveMeta.fallbackRevision;

    const estimatedStorageBytes = estimateSerializedUtf16Bytes({
      [STORAGE_KEYS.documents]: JSON.stringify(parsed.backup.documents),
      [STORAGE_KEYS.conversations]: JSON.stringify(parsed.backup.conversations),
      [STORAGE_KEYS.insights]: JSON.stringify(parsed.backup.insights),
      [STORAGE_KEYS.connections]: JSON.stringify(parsed.backup.connections),
      [STORAGE_KEYS.quizzes]: JSON.stringify(parsed.backup.quizzes),
    });
    const otherBytes =
      backend === 'localstorage-fallback' ? estimateOtherLocalStorageUtf16Bytes() : 0;
    const fallbackAdvisoryExceeded =
      backend === 'localstorage-fallback' &&
      estimatedStorageBytes + otherBytes > FALLBACK_ADVISORY_REPLACE_BYTES;

    const resolvedSettings = resolveSettingsForMerge(currentSettings, parsed.backup);
    const settingsWillChangeOnMerge =
      resolvedSettings.sampleDismissed !== currentSettings.sampleDismissed;

    return {
      ok: true,
      backup: parsed.backup,
      sourceVersion: parsed.sourceVersion,
      upgradedFromV1: parsed.upgradedFromV1,
      integrity: parsed.integrity,
      warnings: parsed.warnings,
      rawSizeBytes,
      analysis,
      replaceSummary,
      currentSummary,
      previewEpoch: liveMeta.workspaceEpoch,
      previewRevision,
      backend,
      fallbackAdvisoryExceeded,
      estimatedStorageBytes,
      settingsWillChangeOnMerge,
    };
  }

  async applyBackupMerge(
    preview: ValidBackupImportPreview,
    currentSettings: AppSettings,
    decisions: MergeDecisions = {}
  ): Promise<MergeCommitResult> {
    const plan = buildMergePlan(preview.analysis, currentSettings, preview.backup, decisions);
    const res = await this.repo.applyMergePlan(plan.operations, preview.previewEpoch);
    if (!res.ok) {
      this.handleWriteFailure(res);
      return {
        ok: false,
        conflict: res.conflict,
        reason: res.reason,
        error: res.message,
      };
    }

    const loaded = await this.repo.loadAll();
    this.setState({
      meta: loaded.meta,
      snapshot: loaded.snapshot,
      tombstones: loaded.tombstones,
      conflict: null,
      error: null,
    });

    return {
      ok: true,
      noop: Boolean(res.noop),
      addedCount: plan.addedCount,
      overwrittenCount: plan.overwrittenCount,
      restoredCount: plan.restoredCount,
      skippedCount: plan.skippedCount,
      nextSettings: plan.nextSettings,
    };
  }

  async importBackupReplace(
    backup: WorkspaceBackup,
    replaceSettings = false,
    expected?: { workspaceEpoch: number; revision: number }
  ): Promise<EntityWriteResult<WorkspaceSnapshot>> {
    const expectedEpoch = expected?.workspaceEpoch ?? this.state.meta.workspaceEpoch;
    const expectedRevision =
      expected?.revision ??
      (this.state.backend === 'indexeddb'
        ? this.state.meta.idbRevision
        : this.state.meta.fallbackRevision);

    const res = await this.repo.replaceWorkspace({
      snapshot: {
        documents: Array.isArray(backup.documents) ? backup.documents : [],
        conversations: Array.isArray(backup.conversations) ? backup.conversations : [],
        insights: Array.isArray(backup.insights) ? backup.insights : [],
        connections: Array.isArray(backup.connections) ? backup.connections : [],
        quizzes: Array.isArray(backup.quizzes) ? backup.quizzes : [],
      },
      settings: backup.settings,
      replaceSettings,
      expectedWorkspaceEpoch: expectedEpoch,
      expectedRevision,
    });

    if (!res.ok || !res.record) {
      if (!res.ok) this.handleWriteFailure(res);
      return res;
    }

    this.setState({
      meta: this.syncMetaFromRepo(res),
      snapshot: res.record,
      tombstones: {},
      conflict: null,
      error: null,
    });
    return res;
  }

  async clearAllData(): Promise<EntityWriteResult<void>> {
    const expectedRevision =
      this.state.backend === 'indexeddb'
        ? this.state.meta.idbRevision
        : this.state.meta.fallbackRevision;

    const res = await this.repo.clearAll({
      expectedWorkspaceEpoch: this.state.meta.workspaceEpoch,
      expectedRevision,
      alsoClearLegacyKeys: true,
    });

    if (!res.ok) {
      this.handleWriteFailure(res);
      return res;
    }

    this.setState({
      meta: this.syncMetaFromRepo(res),
      snapshot: emptySnapshot(),
      tombstones: {},
      conflict: null,
      error: null,
    });
    return res;
  }
}
