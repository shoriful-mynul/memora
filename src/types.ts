export type NavSection =
  | 'dashboard'
  | 'library'
  | 'chat'
  | 'connections'
  | 'insights'
  | 'quiz'
  | 'flashcards'
  | 'settings';

export type FileType = 'pdf' | 'txt';

export interface DocumentPage {
  pageNumber: number;
  text: string;
}

export interface KnowledgeDocument {
  id: string;
  title: string;
  fileName: string;
  fileType: FileType;
  sizeBytes: number;
  wordCount: number;
  pageCount: number;
  pages: DocumentPage[];
  uploadedAt: string;
  isSample: boolean;
  category: string;
  excerpt: string;
  truncated?: boolean;
  archived?: boolean;
  rev?: number;
  gen?: string;
}

export interface Citation {
  documentId: string;
  documentTitle: string;
  pageNumber: number;
  excerpt: string;
  reason: string;
}

export type LearningMode = 'standard' | 'explain-simply' | 'socratic' | 'exam-prep';

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  grounded?: boolean;
  citations?: Citation[];
  followUpSuggestions?: string[];
  model?: string;
  contextTruncated?: boolean;
  error?: string;
  isSamplePreview?: boolean;
  learningMode?: LearningMode;
}

export interface ChatConversation {
  id: string;
  title: string;
  docIds: string[];
  messages: ChatMessage[];
  createdAt: string;
  updatedAt: string;
  rev?: number;
  gen?: string;
}

export interface ConceptItem {
  name: string;
  explanation: string;
  sourceTitle: string;
}

export interface ActionableInsight {
  title: string;
  action: string;
  rationale: string;
}

export interface TerminologyItem {
  term: string;
  definition: string;
  sourceTitle: string;
}

export interface DocumentInsights {
  id: string;
  scope: 'document' | 'workspace';
  targetKey: string;
  targetTitle: string;
  docIds: string[];
  summary: string;
  keyTakeaways: string[];
  importantConcepts: ConceptItem[];
  actionableInsights: ActionableInsight[];
  terminology: TerminologyItem[];
  model: string;
  generatedAt: string;
  contextTruncated?: boolean;
  rev?: number;
  gen?: string;
}

export interface ConnectionNode {
  id: string;
  label: string;
  type: 'document' | 'concept';
  documentId?: string;
  summary: string;
}

export interface ConnectionEdge {
  source: string;
  target: string;
  label: string;
  kind: 'shared' | 'supports' | 'extends' | 'contrasts';
}

export interface RelatedConcept {
  concept: string;
  description: string;
  documentTitles: string[];
}

export interface ComparativeItem {
  title: string;
  detail: string;
  documentTitles: string[];
}

export interface TopicConnection {
  fromDocument: string;
  toDocument: string;
  bridgeTopic: string;
  explanation: string;
}

export interface ContradictionItem {
  topic: string;
  positionA: string;
  sourceA: string;
  positionB: string;
  sourceB: string;
  note: string;
}

export interface ConnectionsAnalysis {
  id: string;
  docIds: string[];
  docTitles: string[];
  overview: string;
  relatedConcepts: RelatedConcept[];
  similarities: ComparativeItem[];
  differences: ComparativeItem[];
  topicConnections: TopicConnection[];
  contradictions: ContradictionItem[];
  nodes: ConnectionNode[];
  edges: ConnectionEdge[];
  model: string;
  generatedAt: string;
  contextTruncated?: boolean;
  rev?: number;
  gen?: string;
}

export interface QuizQuestion {
  id: string;
  question: string;
  options: string[];
  correctIndex: number;
  explanation: string;
  hint?: string;
  sourceDocTitle: string;
  sourcePage: number;
}

export type QuizDifficulty =
  | 'easy'
  | 'medium'
  | 'hard'
  | 'mixed'
  | 'foundational'
  | 'intermediate'
  | 'advanced';

export interface QuizRecord {
  id: string;
  title: string;
  docIds: string[];
  docTitles: string[];
  difficulty: QuizDifficulty;
  questions: QuizQuestion[];
  answers: Record<string, number>;
  completed: boolean;
  score: number;
  model: string;
  generatedAt: string;
  completedAt?: string;
  requestedCount?: number;
  partial?: boolean;
  generationWarning?: string;
  rev?: number;
  gen?: string;
}

export type TheoryQuestionType = 'short-answer' | 'long-answer';
export type TheoryQuestionTypeOption = TheoryQuestionType | 'mixed';

export interface TheoryQuestion {
  id: string;
  type: TheoryQuestionType;
  question: string;
  maxMarks: number;
  expectedDepthHint: string;
  documentId?: string;
  sourceDocTitle: string;
  sourcePage: number;
}

export interface TheorySourceReference {
  documentId: string;
  documentTitle: string;
  pageNumber: number;
  excerpt?: string;
}

export interface TheoryEvaluation {
  score: number;
  maxMarks: number;
  percentage: number;
  conceptualAccuracy: number;
  relevance: number;
  completeness: number;
  strengths: string[];
  gapsAndErrors: string[];
  improvements: string[];
  modelAnswer: string;
  sourceReferences: TheorySourceReference[];
  disclaimer: string;
  isOfficialGrade: false;
  model: string;
  evaluatedAt: string;
}

export interface TheorySubmission {
  draftAnswer: string;
  submittedAnswer?: string;
  evaluation?: TheoryEvaluation;
}

export interface TheorySession {
  id: string;
  title: string;
  docIds: string[];
  difficulty: QuizDifficulty;
  questionType: TheoryQuestionTypeOption;
  questions: TheoryQuestion[];
  submissions: Record<string, TheorySubmission>;
  model: string;
  generatedAt: string;
  contextTruncated?: boolean;
}

export interface FlashcardItem {
  id: string;
  front: string;
  back: string;
  documentId?: string;
  sourceDocTitle: string;
  sourcePage: number;
}

export interface FlashcardDeck {
  id: string;
  title: string;
  docIds: string[];
  cards: FlashcardItem[];
  model: string;
  generatedAt: string;
  contextTruncated?: boolean;
}

export type ThemePreference = 'light' | 'dark' | 'system';
export type ResponseStyle = 'concise' | 'balanced' | 'detailed';

export interface AppSettings {
  theme: ThemePreference;
  responseStyle: ResponseStyle;
  sampleDismissed: boolean;
}

export interface HealthStatus {
  status: 'ok' | 'unreachable';
  aiConfigured: boolean;
  model: string;
  modelSource?: 'default' | 'env' | 'fallback';
  modelConfigValid?: boolean;
  configWarning?: string;
  timestamp: string;
  limits?: {
    maxDocumentsPerRequest: number;
    maxPagesPerDocument: number;
    maxCharsPerPage: number;
    maxTotalContextChars: number;
    maxQuestionChars: number;
    maxDocumentSizeBytes: number;
  };
}

export interface BackupIntegrity {
  algorithm: 'SHA-256';
  checksum: string;
}

export interface WorkspaceBackup {
  version: number;
  exportedAt: string;
  documents: KnowledgeDocument[];
  conversations: ChatConversation[];
  insights: DocumentInsights[];
  connections: ConnectionsAnalysis[];
  quizzes: QuizRecord[];
  settings: AppSettings;
  integrity?: BackupIntegrity;
}

export type EntityStoreName =
  | 'documents'
  | 'conversations'
  | 'insights'
  | 'connections'
  | 'quizzes';

export interface DeletionTombstone {
  key: string;
  storeName: EntityStoreName;
  id: string;
  deletedRev: number;
  deletedAt: string;
}

export type PersistenceBackend = 'indexeddb' | 'localstorage-fallback';

export type PersistenceMode =
  | 'indexeddb'
  | 'localstorage-fallback'
  | 'recovery-readonly'
  | 'fallback-readonly-no-locks'
  | 'replace-partial-error';

export interface WorkspaceSummaryCounts {
  documents: number;
  conversations: number;
  insights: number;
  connections: number;
  quizzes: number;
}

export interface WorkspaceSnapshot {
  documents: KnowledgeDocument[];
  conversations: ChatConversation[];
  insights: DocumentInsights[];
  connections: ConnectionsAnalysis[];
  quizzes: QuizRecord[];
}

export interface StorageMeta {
  schemaVersion: 1 | 2;
  activeBackend: PersistenceBackend;
  workspaceEpoch: number;
  idbRevision: number;
  fallbackRevision: number;
  fallbackPendingSync: boolean;
  v1BackupRetained: boolean;
  v1SnapshotAt?: string;
  migratedAt?: string;
  lastIdbWriteAt?: string;
  lastIdbSummary?: WorkspaceSummaryCounts;
  lastFallbackWriteAt?: string;
  lastSyncCompletedAt?: string;
  lastSyncError?: string;
  lastSyncAttemptAt?: string;
}

export interface StorageStatusInfo {
  mode: PersistenceMode;
  backend: PersistenceBackend;
  schemaVersion: 1 | 2;
  workspaceEpoch: number;
  idbRevision: number;
  fallbackRevision: number;
  usageBytes: number;
  quotaBytes?: number;
  usageIsEstimate: boolean;
  v1BackupRetained: boolean;
  v1SnapshotAt?: string;
  lastIdbWriteAt?: string;
  lastIdbSummary?: WorkspaceSummaryCounts;
  lastSyncError?: string;
  webLocksAvailable: boolean;
  broadcastChannelAvailable: boolean;
}

export type MutationMode = 'create' | 'update';

export type EntityConflictReason =
  | 'stale-revision'
  | 'deleted'
  | 'missing-or-deleted'
  | 'already-exists'
  | 'recreated-instance'
  | 'workspace-replaced'
  | 'lock-timeout'
  | 'readonly-mode'
  | 'write-failed'
  | 'rollback-failed';

export type EntityWriteResult<T> =
  | {
      ok: true;
      record?: T;
      noop?: boolean;
      alreadyDeleted?: boolean;
      deletedRev?: number;
      deletedAt?: string;
      idbRevision?: number;
      fallbackRevision?: number;
      workspaceEpoch?: number;
    }
  | {
      ok: false;
      conflict: boolean;
      reason: EntityConflictReason;
      message: string;
      phase?: 'acquiring' | 'acquired' | 'completed';
      safeToRetry?: boolean;
      latestRecord?: T;
      deletedRev?: number;
      deletedAt?: string;
    };

export type DocumentDeletionMode = 'detach' | 'purge';

export interface DocumentDeletionImpact {
  documentId: string;
  documentTitle: string;
  conversationCount: number;
  singleDocInsightCount: number;
  multiDocInsightCount: number;
  connectionCount: number;
  connectionsDroppedOnDetach: number;
  quizCount: number;
  completedQuizCount: number;
  incompleteQuizCount: number;
}

