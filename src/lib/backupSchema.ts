import { z } from 'zod';
import type {
  AppSettings,
  BackupIntegrity,
  ChatConversation,
  ConnectionsAnalysis,
  DeletionTombstone,
  DocumentInsights,
  EntityStoreName,
  KnowledgeDocument,
  QuizRecord,
  WorkspaceBackup,
  WorkspaceSnapshot,
} from '../types';
import { computeSha256Hex, createEntityGen, createId, DEFAULT_SETTINGS } from './storage';

export const CURRENT_BACKUP_VERSION = 2;
export const MIN_SUPPORTED_BACKUP_VERSION = 1;

const ENTITY_STORES: readonly EntityStoreName[] = [
  'documents',
  'conversations',
  'insights',
  'connections',
  'quizzes',
] as const;

const documentPageSchema = z
  .object({
    pageNumber: z.number().int().min(1),
    text: z.string(),
  })
  .loose();

const knowledgeDocumentSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1),
    fileName: z.string().min(1),
    fileType: z.enum(['pdf', 'txt']),
    sizeBytes: z.number().finite().nonnegative(),
    wordCount: z.number().finite().nonnegative(),
    pageCount: z.number().int().nonnegative(),
    pages: z.array(documentPageSchema),
    uploadedAt: z.string().min(1),
    isSample: z.boolean(),
    category: z.string(),
    excerpt: z.string(),
    truncated: z.boolean().optional(),
    archived: z.boolean().optional(),
    rev: z.number().int().nonnegative().optional(),
    gen: z.string().min(1).optional(),
  })
  .loose();

const citationSchema = z
  .object({
    documentId: z.string().min(1),
    documentTitle: z.string(),
    pageNumber: z.number().int().min(1),
    excerpt: z.string(),
    reason: z.string(),
  })
  .loose();

const chatMessageSchema = z
  .object({
    id: z.string().min(1),
    role: z.enum(['user', 'assistant']),
    content: z.string(),
    createdAt: z.string().min(1),
    grounded: z.boolean().optional(),
    citations: z.array(citationSchema).optional(),
    followUpSuggestions: z.array(z.string()).optional(),
    model: z.string().optional(),
    contextTruncated: z.boolean().optional(),
    error: z.string().optional(),
    isSamplePreview: z.boolean().optional(),
  })
  .loose();

const chatConversationSchema = z
  .object({
    id: z.string().min(1),
    title: z.string(),
    docIds: z.array(z.string()),
    messages: z.array(chatMessageSchema),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
    rev: z.number().int().nonnegative().optional(),
    gen: z.string().min(1).optional(),
  })
  .loose();

const documentInsightsSchema = z
  .object({
    id: z.string().min(1),
    scope: z.enum(['document', 'workspace']),
    targetKey: z.string().min(1),
    targetTitle: z.string(),
    docIds: z.array(z.string()),
    summary: z.string(),
    keyTakeaways: z.array(z.string()),
    importantConcepts: z.array(
      z
        .object({
          name: z.string(),
          explanation: z.string(),
          sourceTitle: z.string(),
        })
        .loose()
    ),
    actionableInsights: z.array(
      z
        .object({
          title: z.string(),
          action: z.string(),
          rationale: z.string(),
        })
        .loose()
    ),
    terminology: z.array(
      z
        .object({
          term: z.string(),
          definition: z.string(),
          sourceTitle: z.string(),
        })
        .loose()
    ),
    model: z.string(),
    generatedAt: z.string().min(1),
    contextTruncated: z.boolean().optional(),
    rev: z.number().int().nonnegative().optional(),
    gen: z.string().min(1).optional(),
  })
  .loose();

const connectionsAnalysisSchema = z
  .object({
    id: z.string().min(1),
    docIds: z.array(z.string()),
    docTitles: z.array(z.string()),
    overview: z.string(),
    relatedConcepts: z.array(z.any()),
    similarities: z.array(z.any()),
    differences: z.array(z.any()),
    topicConnections: z.array(z.any()),
    contradictions: z.array(z.any()),
    nodes: z.array(z.any()),
    edges: z.array(z.any()),
    model: z.string(),
    generatedAt: z.string().min(1),
    contextTruncated: z.boolean().optional(),
    rev: z.number().int().nonnegative().optional(),
    gen: z.string().min(1).optional(),
  })
  .loose();

const quizQuestionSchema = z
  .object({
    id: z.string().min(1),
    question: z.string(),
    options: z.array(z.string()).min(2),
    correctIndex: z.number().int().nonnegative(),
    explanation: z.string(),
    sourceDocTitle: z.string(),
    sourcePage: z.number().int().min(1),
  })
  .loose();

const quizRecordSchema = z
  .object({
    id: z.string().min(1),
    title: z.string(),
    docIds: z.array(z.string()),
    docTitles: z.array(z.string()),
    difficulty: z.enum([
      'easy',
      'medium',
      'hard',
      'mixed',
      'foundational',
      'intermediate',
      'advanced',
    ]),
    questions: z.array(quizQuestionSchema),
    answers: z.record(z.string(), z.number().int().nonnegative()),
    completed: z.boolean(),
    score: z.number().finite().nonnegative(),
    model: z.string(),
    generatedAt: z.string().min(1),
    completedAt: z.string().optional(),
    rev: z.number().int().nonnegative().optional(),
    gen: z.string().min(1).optional(),
  })
  .loose();

const appSettingsSchema = z
  .object({
    theme: z.enum(['light', 'dark', 'system']).optional(),
    responseStyle: z.enum(['concise', 'balanced', 'detailed']).optional(),
    sampleDismissed: z.boolean().optional(),
  })
  .loose();

const backupIntegritySchema = z.object({
  algorithm: z.literal('SHA-256'),
  checksum: z.string().min(16),
});

const workspaceBackupBaseSchema = z
  .object({
    version: z.number().int().min(1).optional(),
    exportedAt: z.string().optional(),
    documents: z.array(knowledgeDocumentSchema),
    conversations: z.array(chatConversationSchema).optional(),
    insights: z.array(documentInsightsSchema).optional(),
    connections: z.array(connectionsAnalysisSchema).optional(),
    quizzes: z.array(quizRecordSchema).optional(),
    settings: appSettingsSchema.optional(),
    integrity: backupIntegritySchema.optional(),
  })
  .loose();

/**
 * Deterministic canonical JSON serialization with sorted object keys.
 * Ensures checksums and equality checks are invariant to key order.
 */
export function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`).join(',')}}`;
}

function stripIntegrity(backup: WorkspaceBackup): Omit<WorkspaceBackup, 'integrity'> {
  const { integrity: _ignored, ...rest } = backup;
  return rest;
}

function stripOccFields<T extends { rev?: number; gen?: string }>(record: T): Omit<T, 'rev' | 'gen'> {
  const { rev: _r, gen: _g, ...rest } = record;
  return rest;
}

export async function computeBackupChecksum(
  payload: Omit<WorkspaceBackup, 'integrity'>
): Promise<BackupIntegrity | undefined> {
  const hex = await computeSha256Hex(canonicalStringify(payload));
  if (!hex) return undefined;
  return { algorithm: 'SHA-256', checksum: hex };
}

export interface IntegrityCheckResult {
  status: 'valid' | 'mismatch' | 'absent' | 'unavailable';
  expected?: string;
  actual?: string;
}

export async function verifyBackupIntegrity(backup: WorkspaceBackup): Promise<IntegrityCheckResult> {
  if (!backup.integrity) {
    return { status: 'absent' };
  }
  const actual = await computeSha256Hex(canonicalStringify(stripIntegrity(backup)));
  if (!actual) {
    return { status: 'unavailable', expected: backup.integrity.checksum };
  }
  if (actual === backup.integrity.checksum) {
    return { status: 'valid', expected: backup.integrity.checksum, actual };
  }
  return { status: 'mismatch', expected: backup.integrity.checksum, actual };
}

/**
 * Builds a version 2 backup containing live records only (no tombstones).
 */
export async function buildVersionedBackup(
  snapshot: WorkspaceSnapshot,
  settings: AppSettings,
  exportedAt: string = new Date().toISOString()
): Promise<WorkspaceBackup> {
  const basePayload: Omit<WorkspaceBackup, 'integrity'> = {
    version: CURRENT_BACKUP_VERSION,
    exportedAt,
    documents: snapshot.documents,
    conversations: snapshot.conversations,
    insights: snapshot.insights,
    connections: snapshot.connections,
    quizzes: snapshot.quizzes,
    settings,
  };
  const integrity = await computeBackupChecksum(basePayload);
  return integrity ? { ...basePayload, integrity } : basePayload;
}

export interface DuplicateIdIssue {
  storeName: EntityStoreName;
  id: string;
  count: number;
}

export interface ParseBackupOptions {
  strictIntegrity?: boolean;
  strictDuplicateIds?: boolean;
}

export type BackupValidationErrorCode =
  | 'invalid-json'
  | 'invalid-shape'
  | 'unsupported-version'
  | 'schema-invalid'
  | 'duplicate-ids'
  | 'integrity-mismatch';

export interface ValidatedBackupResult {
  ok: true;
  backup: WorkspaceBackup;
  sourceVersion: number;
  upgradedFromV1: boolean;
  integrity: IntegrityCheckResult;
  duplicateIds: DuplicateIdIssue[];
  warnings: string[];
}

export interface InvalidBackupResult {
  ok: false;
  code: BackupValidationErrorCode;
  error: string;
  details?: string[];
  duplicateIds?: DuplicateIdIssue[];
  integrity?: IntegrityCheckResult;
}

export type BackupParseResult = ValidatedBackupResult | InvalidBackupResult;

function findDuplicateIds(
  items: Array<{ id: string }>,
  storeName: EntityStoreName
): DuplicateIdIssue[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    counts.set(item.id, (counts.get(item.id) ?? 0) + 1);
  }
  const issues: DuplicateIdIssue[] = [];
  for (const [id, count] of counts.entries()) {
    if (count > 1) {
      issues.push({ storeName, id, count });
    }
  }
  return issues;
}

function normalizeUniqueById<T extends { id: string; rev?: number; gen?: string }>(
  items: T[],
  warnings: string[],
  label: string
): T[] {
  const map = new Map<string, T>();
  let duplicates = 0;
  for (const item of items) {
    if (map.has(item.id)) {
      duplicates += 1;
    }
    map.set(item.id, {
      ...item,
      rev: item.rev ?? 1,
    });
  }
  if (duplicates > 0) {
    warnings.push(`Removed ${duplicates} duplicate ${label} ${duplicates === 1 ? 'entry' : 'entries'} with matching IDs.`);
  }
  return Array.from(map.values());
}

/**
 * Parses, validates, checks version compatibility, verifies checksum, detects duplicate IDs,
 * and normalizes v1/v2 backups. Pass strict options during user import so invalid checksums
 * and duplicate IDs reject before any workspace modification occurs.
 */
export async function parseAndValidateBackup(
  rawJson: string,
  options: ParseBackupOptions = {}
): Promise<BackupParseResult> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return {
      ok: false,
      code: 'invalid-json',
      error: 'The selected file is not valid JSON. Choose an exported Memora backup file.',
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      code: 'invalid-shape',
      error: 'This file does not look like a valid Memora workspace backup.',
    };
  }

  const versionCandidate = (parsed as { version?: unknown }).version;
  if (versionCandidate !== undefined) {
    if (
      typeof versionCandidate !== 'number' ||
      !Number.isInteger(versionCandidate) ||
      !Number.isFinite(versionCandidate)
    ) {
      return {
        ok: false,
        code: 'unsupported-version',
        error: `Invalid backup version (${String(versionCandidate)}). Expected version 1 or 2.`,
      };
    }
    if (versionCandidate > CURRENT_BACKUP_VERSION) {
      return {
        ok: false,
        code: 'unsupported-version',
        error: `This backup was created by a newer version of Memora (v${versionCandidate}). This version supports backups up to v${CURRENT_BACKUP_VERSION}.`,
      };
    }
    if (versionCandidate < MIN_SUPPORTED_BACKUP_VERSION) {
      return {
        ok: false,
        code: 'unsupported-version',
        error: `Unsupported backup version (v${versionCandidate}). Expected version 1 or 2.`,
      };
    }
  }

  const result = workspaceBackupBaseSchema.safeParse(parsed);
  if (!result.success) {
    const details = result.error.issues.slice(0, 8).map((issue) => {
      const path = issue.path.map(String).join('.') || 'root';
      return `${path}: ${issue.message}`;
    });
    return {
      ok: false,
      code: 'schema-invalid',
      error: `Backup validation failed: ${details[0] ?? 'invalid structure.'}`,
      details,
    };
  }

  const data = result.data;
  const sourceVersion = data.version ?? 1;
  const warnings: string[] = [];

  // Compute integrity check against raw parsed structure BEFORE normalizing defaults
  const rawForChecksum = parsed as WorkspaceBackup;
  const integrity = await verifyBackupIntegrity(rawForChecksum);
  if (integrity.status === 'mismatch') {
    if (options.strictIntegrity) {
      return {
        ok: false,
        code: 'integrity-mismatch',
        error:
          'Integrity verification failed: the SHA-256 checksum does not match this backup content. The file may have been modified or corrupted.',
        details: [
          `Expected SHA-256: ${integrity.expected ?? 'unknown'}`,
          `Computed SHA-256: ${integrity.actual ?? 'unknown'}`,
        ],
        integrity,
      };
    }
    warnings.push(
      'Integrity checksum mismatch: this backup file may have been edited or partially corrupted.'
    );
  } else if (integrity.status === 'unavailable') {
    warnings.push(
      'Checksum verification is unavailable in this browser context. Review the preview before importing.'
    );
  } else if (sourceVersion >= 2 && integrity.status === 'absent') {
    warnings.push('This v2 backup does not include an integrity checksum.');
  }

  // Detect duplicate IDs across all 5 entity stores
  const duplicateIds: DuplicateIdIssue[] = [
    ...findDuplicateIds(data.documents, 'documents'),
    ...findDuplicateIds(data.conversations ?? [], 'conversations'),
    ...findDuplicateIds(data.insights ?? [], 'insights'),
    ...findDuplicateIds(data.connections ?? [], 'connections'),
    ...findDuplicateIds(data.quizzes ?? [], 'quizzes'),
  ];

  if (duplicateIds.length > 0 && options.strictDuplicateIds) {
    const details = duplicateIds
      .slice(0, 8)
      .map((d) => `${d.storeName}: "${d.id}" appears ${d.count} times`);
    const first = duplicateIds[0];
    return {
      ok: false,
      code: 'duplicate-ids',
      error: `Duplicate record ID detected in ${first.storeName} ("${first.id}" appears ${first.count} times). Remove duplicate entries before importing.`,
      details,
      duplicateIds,
    };
  }

  const upgradedFromV1 = sourceVersion === 1;
  const normalizedSettings: AppSettings = {
    theme: data.settings?.theme ?? DEFAULT_SETTINGS.theme,
    responseStyle: data.settings?.responseStyle ?? DEFAULT_SETTINGS.responseStyle,
    sampleDismissed: data.settings?.sampleDismissed ?? DEFAULT_SETTINGS.sampleDismissed,
  };

  const backup: WorkspaceBackup = {
    version: CURRENT_BACKUP_VERSION,
    exportedAt: data.exportedAt ?? new Date().toISOString(),
    documents: normalizeUniqueById(data.documents as KnowledgeDocument[], warnings, 'document'),
    conversations: normalizeUniqueById(
      (data.conversations ?? []) as ChatConversation[],
      warnings,
      'conversation'
    ),
    insights: normalizeUniqueById((data.insights ?? []) as DocumentInsights[], warnings, 'insight'),
    connections: normalizeUniqueById(
      (data.connections ?? []) as ConnectionsAnalysis[],
      warnings,
      'connection'
    ),
    quizzes: normalizeUniqueById((data.quizzes ?? []) as QuizRecord[], warnings, 'quiz'),
    settings: normalizedSettings,
    integrity: data.integrity,
  };

  return {
    ok: true,
    backup,
    sourceVersion,
    upgradedFromV1,
    integrity,
    duplicateIds,
    warnings,
  };
}

// ============================================================================
// Non-Destructive Backup Merge Analysis & Planning
// ============================================================================

export type LiveConflictDirection = 'incoming-older' | 'incoming-newer' | 'diverged';

export type LiveConflictResolution = 'keep-local' | 'import-as-copy' | 'overwrite-local';
export type TombstoneConflictResolution = 'skip-deleted' | 'restore-as-copy' | 'restore-exact-id';

export interface LiveConflictItem<T = Record<string, unknown>> {
  storeName: EntityStoreName;
  id: string;
  label: string;
  direction: LiveConflictDirection;
  localRev: number;
  incomingRev: number;
  localGen?: string;
  localTimestamp?: string;
  incomingTimestamp?: string;
  localRecord: T;
  incomingRecord: T;
}

export interface TombstoneConflictItem<T = Record<string, unknown>> {
  storeName: EntityStoreName;
  id: string;
  label: string;
  deletedRev: number;
  deletedAt: string;
  incomingRecord: T;
}

export interface MergeStoreSummary {
  toAdd: number;
  identical: number;
  liveConflicts: number;
  tombstoneConflicts: number;
}

export interface MergeAnalysis {
  summaryByStore: Record<EntityStoreName, MergeStoreSummary>;
  totals: MergeStoreSummary;
  toAdd: WorkspaceSnapshot;
  liveConflicts: LiveConflictItem[];
  tombstoneConflicts: TombstoneConflictItem[];
}

export interface MergeDecisions {
  live?: Record<string, LiveConflictResolution>; // key: `${storeName}:${id}`
  tombstones?: Record<string, TombstoneConflictResolution>; // key: `${storeName}:${id}`
}

export interface MergeWriteOperation {
  storeName: EntityStoreName;
  mode: 'create' | 'update';
  record: Record<string, unknown> & { id: string; rev?: number; gen?: string };
  expectedRev?: number;
  expectedGen?: string;
  allowRecreateDeleted?: boolean;
  tombstoneKeyToRemove?: string;
}

export interface MergePlan {
  operations: MergeWriteOperation[];
  nextSettings: AppSettings;
  skippedCount: number;
  addedCount: number;
  overwrittenCount: number;
  restoredCount: number;
}

function getRecordLabel(storeName: EntityStoreName, record: Record<string, unknown>): string {
  if (storeName === 'insights') return String(record.targetTitle || record.id);
  if (storeName === 'connections') return String(record.overview || record.id).slice(0, 60);
  return String(record.title || record.id);
}

function getRecordTimestamp(storeName: EntityStoreName, record: Record<string, unknown>): string | undefined {
  switch (storeName) {
    case 'documents':
      return typeof record.uploadedAt === 'string' ? record.uploadedAt : undefined;
    case 'conversations':
      return typeof record.updatedAt === 'string' ? record.updatedAt : undefined;
    case 'insights':
    case 'connections':
      return typeof record.generatedAt === 'string' ? record.generatedAt : undefined;
    case 'quizzes':
      return typeof record.completedAt === 'string'
        ? record.completedAt
        : typeof record.generatedAt === 'string'
          ? record.generatedAt
          : undefined;
  }
}

function classifyDirection(
  storeName: EntityStoreName,
  localRecord: Record<string, unknown> & { rev?: number },
  incomingRecord: Record<string, unknown> & { rev?: number }
): LiveConflictDirection {
  const localRev = localRecord.rev ?? 0;
  const incomingRev = incomingRecord.rev ?? 0;
  const localTs = getRecordTimestamp(storeName, localRecord);
  const incomingTs = getRecordTimestamp(storeName, incomingRecord);
  const localMs = localTs ? Date.parse(localTs) : Number.NaN;
  const incomingMs = incomingTs ? Date.parse(incomingTs) : Number.NaN;

  if (incomingRev < localRev) {
    return 'incoming-older';
  }
  if (!Number.isNaN(localMs) && !Number.isNaN(incomingMs)) {
    if (incomingMs < localMs) return 'incoming-older';
    if (incomingMs > localMs && incomingRev >= localRev) return 'incoming-newer';
  }
  return 'diverged';
}

function idPrefixForStore(storeName: EntityStoreName): string {
  switch (storeName) {
    case 'documents':
      return 'doc';
    case 'conversations':
      return 'chat';
    case 'insights':
      return 'ins';
    case 'connections':
      return 'conn';
    case 'quizzes':
      return 'quiz';
  }
}

/**
 * Analyzes a validated incoming backup against local live records and local tombstones.
 * Strictly non-destructive: defaults are always keep-local / skip-deleted.
 */
export function analyzeBackupMerge(
  incoming: WorkspaceBackup,
  local: WorkspaceSnapshot,
  localTombstones: Record<string, DeletionTombstone>
): MergeAnalysis {
  const summaryByStore: Record<EntityStoreName, MergeStoreSummary> = {
    documents: { toAdd: 0, identical: 0, liveConflicts: 0, tombstoneConflicts: 0 },
    conversations: { toAdd: 0, identical: 0, liveConflicts: 0, tombstoneConflicts: 0 },
    insights: { toAdd: 0, identical: 0, liveConflicts: 0, tombstoneConflicts: 0 },
    connections: { toAdd: 0, identical: 0, liveConflicts: 0, tombstoneConflicts: 0 },
    quizzes: { toAdd: 0, identical: 0, liveConflicts: 0, tombstoneConflicts: 0 },
  };
  const totals: MergeStoreSummary = {
    toAdd: 0,
    identical: 0,
    liveConflicts: 0,
    tombstoneConflicts: 0,
  };
  const toAdd: WorkspaceSnapshot = {
    documents: [],
    conversations: [],
    insights: [],
    connections: [],
    quizzes: [],
  };
  const liveConflicts: LiveConflictItem[] = [];
  const tombstoneConflicts: TombstoneConflictItem[] = [];

  for (const storeName of ENTITY_STORES) {
    const localItems = local[storeName] as unknown as Array<
      Record<string, unknown> & { id: string; rev?: number; gen?: string }
    >;
    const incomingItems = incoming[storeName] as unknown as Array<
      Record<string, unknown> & { id: string; rev?: number; gen?: string }
    >;
    const localMap = new Map(localItems.map((item) => [item.id, item]));
    const summary = summaryByStore[storeName];

    for (const incomingItem of incomingItems) {
      const localItem = localMap.get(incomingItem.id);
      if (localItem) {
        const samePayload =
          canonicalStringify(stripOccFields(localItem)) ===
          canonicalStringify(stripOccFields(incomingItem));
        if (samePayload) {
          summary.identical += 1;
          totals.identical += 1;
        } else {
          summary.liveConflicts += 1;
          totals.liveConflicts += 1;
          liveConflicts.push({
            storeName,
            id: incomingItem.id,
            label: getRecordLabel(storeName, localItem),
            direction: classifyDirection(storeName, localItem, incomingItem),
            localRev: localItem.rev ?? 0,
            incomingRev: incomingItem.rev ?? 0,
            localGen: localItem.gen,
            localTimestamp: getRecordTimestamp(storeName, localItem),
            incomingTimestamp: getRecordTimestamp(storeName, incomingItem),
            localRecord: localItem,
            incomingRecord: incomingItem,
          });
        }
        continue;
      }

      const tombstoneKey = `${storeName}:${incomingItem.id}`;
      const tombstone = localTombstones[tombstoneKey];
      if (tombstone) {
        summary.tombstoneConflicts += 1;
        totals.tombstoneConflicts += 1;
        tombstoneConflicts.push({
          storeName,
          id: incomingItem.id,
          label: getRecordLabel(storeName, incomingItem),
          deletedRev: tombstone.deletedRev,
          deletedAt: tombstone.deletedAt,
          incomingRecord: incomingItem,
        });
        continue;
      }

      summary.toAdd += 1;
      totals.toAdd += 1;
      (toAdd[storeName] as unknown as Array<Record<string, unknown>>).push(incomingItem);
    }
  }

  return {
    summaryByStore,
    totals,
    toAdd,
    liveConflicts,
    tombstoneConflicts,
  };
}

/**
 * Resolves settings for Merge: keeps theme and answer style preferences untouched,
 * and clears sampleDismissed only when incoming includes non-sample user documents.
 */
export function resolveSettingsForMerge(
  localSettings: AppSettings,
  incoming: WorkspaceBackup
): AppSettings {
  const hasIncomingUserDocs = incoming.documents.some((d) => !d.isSample);
  if (hasIncomingUserDocs && localSettings.sampleDismissed) {
    return { ...localSettings, sampleDismissed: false };
  }
  return localSettings;
}

/**
 * Builds an explicit, OCC-safe list of write operations for a backup Merge.
 * Any live conflict or tombstone conflict without explicit opt-in is skipped.
 */
export function buildMergePlan(
  analysis: MergeAnalysis,
  localSettings: AppSettings,
  incoming: WorkspaceBackup,
  decisions: MergeDecisions = {}
): MergePlan {
  const operations: MergeWriteOperation[] = [];
  let addedCount = 0;
  let overwrittenCount = 0;
  let restoredCount = 0;
  let skippedCount = analysis.totals.identical;

  for (const storeName of ENTITY_STORES) {
    const newItems = analysis.toAdd[storeName] as unknown as Array<
      Record<string, unknown> & { id: string }
    >;
    for (const item of newItems) {
      operations.push({
        storeName,
        mode: 'create',
        record: {
          ...item,
          rev: 1,
          gen: createEntityGen(),
        },
      });
      addedCount += 1;
    }
  }

  for (const conflict of analysis.liveConflicts) {
    const key = `${conflict.storeName}:${conflict.id}`;
    const choice: LiveConflictResolution = decisions.live?.[key] ?? 'keep-local';

    if (choice === 'keep-local') {
      skippedCount += 1;
      continue;
    }

    if (choice === 'import-as-copy') {
      operations.push({
        storeName: conflict.storeName,
        mode: 'create',
        record: {
          ...conflict.incomingRecord,
          id: createId(idPrefixForStore(conflict.storeName)),
          rev: 1,
          gen: createEntityGen(),
        },
      });
      addedCount += 1;
      continue;
    }

    // Explicit overwrite-local: guarded by expectedRev + expectedGen
    operations.push({
      storeName: conflict.storeName,
      mode: 'update',
      record: {
        ...conflict.incomingRecord,
        id: conflict.id,
        rev: conflict.localRev + 1,
        gen: conflict.localGen ?? createEntityGen(),
      },
      expectedRev: conflict.localRev,
      expectedGen: conflict.localGen,
    });
    overwrittenCount += 1;
  }

  for (const tombConflict of analysis.tombstoneConflicts) {
    const key = `${tombConflict.storeName}:${tombConflict.id}`;
    const choice: TombstoneConflictResolution = decisions.tombstones?.[key] ?? 'skip-deleted';

    if (choice === 'skip-deleted') {
      skippedCount += 1;
      continue;
    }

    if (choice === 'restore-as-copy') {
      operations.push({
        storeName: tombConflict.storeName,
        mode: 'create',
        record: {
          ...tombConflict.incomingRecord,
          id: createId(idPrefixForStore(tombConflict.storeName)),
          rev: 1,
          gen: createEntityGen(),
        },
      });
      restoredCount += 1;
      continue;
    }

    // Explicit restore-exact-id: requires allowRecreateDeleted, monotonic rev, and fresh gen
    operations.push({
      storeName: tombConflict.storeName,
      mode: 'create',
      record: {
        ...tombConflict.incomingRecord,
        id: tombConflict.id,
        rev: tombConflict.deletedRev + 1,
        gen: createEntityGen(),
      },
      allowRecreateDeleted: true,
      tombstoneKeyToRemove: key,
    });
    restoredCount += 1;
  }

  return {
    operations,
    nextSettings: resolveSettingsForMerge(localSettings, incoming),
    skippedCount,
    addedCount,
    overwrittenCount,
    restoredCount,
  };
}
