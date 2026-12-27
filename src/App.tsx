import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Download,
  GraduationCap,
  Layers,
  LayoutDashboard,
  Loader2,
  Menu,
  MessageSquare,
  Moon,
  Network,
  RefreshCw,
  Settings,
  Sparkles,
  Sun,
  Upload,
  X,
} from 'lucide-react';
import type {
  AppSettings,
  ChatConversation,
  ConnectionsAnalysis,
  DocumentDeletionMode,
  DocumentInsights,
  FlashcardDeck,
  HealthStatus,
  KnowledgeDocument,
  NavSection,
  QuizRecord,
  TheorySession,
  WorkspaceBackup,
} from './types';
import { formatBytes, storage } from './lib/storage';
import { WorkspaceRepository, type ConnectionEvent } from './lib/persistence';
import {
  WorkspaceController,
  type BackupImportPreview,
  type MergeCommitResult,
  type ValidBackupImportPreview,
  type WorkspaceControllerState,
} from './lib/workspaceController';
import type { MergeDecisions } from './lib/backupSchema';
import { checkBackendHealth } from './lib/api';
import { SAMPLE_DOCUMENTS } from './data/sampleWorkspace';
import { MemoraLogo } from './components/MemoraLogo';
import { ErrorBanner } from './components/ErrorBanner';
import { DocumentUploadModal } from './components/DocumentUploadModal';
import { DocumentPreviewDrawer } from './components/DocumentPreviewDrawer';
import { DashboardView } from './components/DashboardView';
import { LibraryView } from './components/LibraryView';
import { ChatView } from './components/ChatView';
import { ConnectionsView } from './components/ConnectionsView';
import { InsightsView } from './components/InsightsView';
import { QuizView } from './components/QuizView';
import { FlashcardsView } from './components/FlashcardsView';
import { SettingsView } from './components/SettingsView';

const NAV_ITEMS: Array<{ id: NavSection; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'library', label: 'Knowledge Library', icon: BookOpen },
  { id: 'chat', label: 'AI Chat', icon: MessageSquare },
  { id: 'connections', label: 'Discover Connections', icon: Network },
  { id: 'insights', label: 'AI Insights', icon: Sparkles },
  { id: 'quiz', label: 'Knowledge Quiz', icon: GraduationCap },
  { id: 'flashcards', label: 'Flashcards', icon: Layers },
  { id: 'settings', label: 'Settings', icon: Settings },
];

const SECTION_META: Record<NavSection, { title: string; subtitle: string }> = {
  dashboard: { title: 'Dashboard', subtitle: 'Overview of your knowledge library' },
  library: { title: 'Knowledge Library', subtitle: 'Upload, search, and read your sources' },
  chat: { title: 'AI Chat', subtitle: 'Grounded multi-document Q&A with citations' },
  connections: {
    title: 'Discover Connections',
    subtitle: 'Cross-document concepts, bridges, and contradictions',
  },
  insights: { title: 'AI Insights', subtitle: 'Summaries, takeaways, and key terminology' },
  quiz: { title: 'Knowledge Quiz', subtitle: 'Active recall tests grounded in your documents' },
  flashcards: {
    title: 'Quick Revision',
    subtitle: 'Flip through Q&A flashcards grounded in your documents',
  },
  settings: { title: 'Settings', subtitle: 'Theme, sample workspace, and local data' },
};

function downloadJsonText(json: string, filename: string): void {
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export default function App() {
  const [activeSection, setActiveSection] = useState<NavSection>('dashboard');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);

  const [settings, setSettings] = useState<AppSettings>(() => storage.getSettings());
  const [connectionNotice, setConnectionNotice] = useState<string | null>(null);
  const [storageWarning, setStorageWarning] = useState<string | null>(null);
  const [storageUsageBytes, setStorageUsageBytes] = useState<number>(() =>
    storage.estimateUsageBytes()
  );

  // Singleton repository + controller (created once per app instance)
  const controllerRef = useRef<WorkspaceController | null>(null);
  if (!controllerRef.current) {
    const repo = new WorkspaceRepository({
      onConnectionEvent: (event: ConnectionEvent) => {
        if (event.type !== 'external-storage-change') {
          setConnectionNotice(event.message);
        }
      },
    });
    controllerRef.current = new WorkspaceController(repo);
  }
  const controller = controllerRef.current;

  const [workspace, setWorkspace] = useState<WorkspaceControllerState>(() =>
    controller.getState()
  );

  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [chatDocIds, setChatDocIds] = useState<string[]>([]);
  const [pendingChatPrompt, setPendingChatPrompt] = useState<string | null>(null);
  const [preselectedInsightDocId, setPreselectedInsightDocId] = useState<string | null>(null);
  const [activeFlashcardDeck, setActiveFlashcardDeck] = useState<FlashcardDeck | null>(null);
  const [activeTheorySession, setActiveTheorySession] = useState<TheorySession | null>(null);

  const [previewTarget, setPreviewTarget] = useState<{
    doc: KnowledgeDocument;
    pageNumber: number;
  } | null>(null);

  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [checkingHealth, setCheckingHealth] = useState(false);

  const hydratedInitStartedRef = useRef(false);

  // Subscribe to WorkspaceController state updates
  useEffect(() => {
    const unsubscribe = controller.subscribe((next) => {
      setWorkspace(next);
    });
    return unsubscribe;
  }, [controller]);

  // Safe async hydration (runs once; prevents premature empty-state autosave)
  useEffect(() => {
    if (hydratedInitStartedRef.current) return;
    hydratedInitStartedRef.current = true;
    void controller.hydrate(settings, SAMPLE_DOCUMENTS);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller]);

  // Cross-tab storage event listener (defense-in-depth)
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      controller.handleExternalStorageEvent(event);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [controller]);

  // Refresh approximate storage readout when workspace snapshot changes
  useEffect(() => {
    if (!workspace.hydrated) return;
    const estimateLocal = () => {
      try {
        return JSON.stringify(workspace.snapshot).length * 2;
      } catch {
        return storage.estimateUsageBytes();
      }
    };
    setStorageUsageBytes(estimateLocal());
  }, [workspace.hydrated, workspace.snapshot]);

  // Sync light / dark / system theme class on <html>
  useEffect(() => {
    const root = document.documentElement;
    const apply = () => {
      const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
      const shouldDark =
        settings.theme === 'dark' || (settings.theme === 'system' && prefersDark);
      root.classList.toggle('dark', shouldDark);
    };
    apply();
    if (settings.theme === 'system' && window.matchMedia) {
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      mq.addEventListener('change', apply);
      return () => mq.removeEventListener('change', apply);
    }
    return undefined;
  }, [settings.theme]);

  // Persist lightweight UI settings synchronously for instant theme restoration
  useEffect(() => {
    const result = storage.saveSettings(settings);
    if (!result.ok && result.error) {
      setStorageWarning(result.error);
    }
  }, [settings]);

  const refreshHealth = useCallback(async () => {
    setCheckingHealth(true);
    const status = await checkBackendHealth();
    setHealth(status);
    setCheckingHealth(false);
  }, []);

  useEffect(() => {
    void refreshHealth();
  }, [refreshHealth]);

  const { documents, conversations, insights, connections, quizzes } = workspace.snapshot;
  const isReadOnlyMode =
    !workspace.hydrated ||
    workspace.mode === 'recovery-readonly' ||
    workspace.mode === 'fallback-readonly-no-locks' ||
    workspace.mode === 'replace-partial-error';

  const handleNavigate = (section: NavSection) => {
    setActiveSection(section);
    setMobileNavOpen(false);
  };

  const handleDocumentsAdded = (added: KnowledgeDocument[]) => {
    void controller.addDocuments(added);
  };

  const handleDeleteDocument = (
    docId: string,
    mode: DocumentDeletionMode = 'detach',
    options?: { removeSingleDocInsights?: boolean; includeCompletedQuizzes?: boolean }
  ) => {
    void controller.deleteDocument(docId, mode, options).then((res) => {
      if (res.ok) {
        setChatDocIds((prev) => prev.filter((id) => id !== docId));
        if (previewTarget?.doc.id === docId) {
          setPreviewTarget(null);
        }
      }
    });
  };

  const handleRestoreSampleWorkspace = () => {
    void controller.restoreSampleWorkspace(SAMPLE_DOCUMENTS).then((ok) => {
      if (ok) {
        setSettings((prev) => ({ ...prev, sampleDismissed: false }));
      }
    });
  };

  const handleRemoveSampleDocuments = () => {
    void controller.removeSampleDocuments().then((ok) => {
      if (ok) {
        setSettings((prev) => ({ ...prev, sampleDismissed: true }));
        setChatDocIds((prev) => prev.filter((id) => !SAMPLE_DOCUMENTS.some((s) => s.id === id)));
        if (previewTarget && SAMPLE_DOCUMENTS.some((s) => s.id === previewTarget.doc.id)) {
          setPreviewTarget(null);
        }
      }
    });
  };

  const handleUpsertConversation = (conversation: ChatConversation) => {
    void controller.upsertConversation(conversation);
  };

  const handleDeleteConversation = (id: string) => {
    void controller.deleteConversation(id).then((res) => {
      if (res.ok && activeConversationId === id) {
        setActiveConversationId(null);
      }
    });
  };

  const handleSaveInsight = (insight: DocumentInsights) => {
    void controller.saveInsight(insight);
  };

  const handleSaveAnalysis = (analysis: ConnectionsAnalysis) => {
    void controller.saveConnection(analysis);
  };

  const handleUpsertQuiz = (quiz: QuizRecord) => {
    void controller.upsertQuiz(quiz);
  };

  const handleDeleteQuiz = (quizId: string) => {
    void controller.deleteQuiz(quizId);
  };

  const handleAskAboutDoc = (doc: KnowledgeDocument) => {
    setPreviewTarget(null);
    setChatDocIds([doc.id]);
    setActiveConversationId(null);
    setActiveSection('chat');
  };

  const handleGenerateInsightsForDoc = (doc: KnowledgeDocument) => {
    setPreviewTarget(null);
    setPreselectedInsightDocId(doc.id);
    setActiveSection('insights');
  };

  const handleOpenDocumentAtPage = (docId: string, pageNumber = 1) => {
    const found = documents.find((d) => d.id === docId);
    if (found) {
      setPreviewTarget({ doc: found, pageNumber });
    } else {
      setStorageWarning(
        'This cited document is no longer in your library. Historical citation details and excerpts remain preserved in your conversation.'
      );
    }
  };

  const handleExportBackupV2 = async (): Promise<WorkspaceBackup> =>
    controller.buildV2Backup(settings);

  const handleExportBackupV1 = (): WorkspaceBackup => controller.buildSyncBackup(settings);

  const handleInspectBackup = (rawJson: string): Promise<BackupImportPreview> =>
    controller.inspectBackupJson(rawJson, settings);

  const handleApplyMerge = async (
    preview: ValidBackupImportPreview,
    decisions: MergeDecisions
  ): Promise<MergeCommitResult> => {
    const res = await controller.applyBackupMerge(preview, settings, decisions);
    if (res.ok && res.nextSettings.sampleDismissed !== settings.sampleDismissed) {
      setSettings(res.nextSettings);
    }
    return res;
  };

  const handleApplyReplace = async (
    preview: ValidBackupImportPreview,
    replaceSettings: boolean
  ) => {
    const res = await controller.importBackupReplace(preview.backup, replaceSettings, {
      workspaceEpoch: preview.previewEpoch,
      revision: preview.previewRevision,
    });
    if (res.ok) {
      if (replaceSettings && preview.backup.settings) {
        setSettings(preview.backup.settings);
      }
      setActiveConversationId(null);
      setChatDocIds([]);
      setPreviewTarget(null);
      setActiveFlashcardDeck(null);
      setActiveTheorySession(null);
    }
    return res;
  };

  const handleClearAllData = () => {
    void controller.clearAllData().then((res) => {
      if (res.ok) {
        setSettings((prev) => ({ ...prev, sampleDismissed: true }));
        setActiveConversationId(null);
        setChatDocIds([]);
        setPreviewTarget(null);
        setActiveFlashcardDeck(null);
        setActiveTheorySession(null);
      }
    });
  };

  const handleDownloadRecoveryBackup = () => {
    const json = controller.buildRecoveryExportJson();
    if (!json) {
      setStorageWarning('No local recovery snapshot is available to export.');
      return;
    }
    const prefix =
      workspace.mode === 'recovery-readonly'
        ? 'memora-legacy-snapshot'
        : 'memora-recovery-backup';
    downloadJsonText(json, `${prefix}-${new Date().toISOString().slice(0, 10)}.json`);
  };

  const toggleThemeQuick = () => {
    const isDark = document.documentElement.classList.contains('dark');
    setSettings((prev) => ({ ...prev, theme: isDark ? 'light' : 'dark' }));
  };

  const hasSampleDocs = useMemo(() => documents.some((d) => d.isSample), [documents]);
  const meta = SECTION_META[activeSection];

  const renderSidebarNav = () => (
    <div className="flex flex-col h-full">
      <div className="px-5 h-16 flex items-center justify-between border-b border-[#E5E7F0] dark:border-[#263248] shrink-0">
        <button
          type="button"
          onClick={() => handleNavigate('dashboard')}
          className="cursor-pointer focus-visible:outline-none"
          aria-label="Go to Memora dashboard"
        >
          <MemoraLogo />
        </button>
        <button
          type="button"
          onClick={() => setMobileNavOpen(false)}
          aria-label="Close navigation menu"
          className="lg:hidden p-1.5 rounded-md text-[#5B6478] hover:text-[#111827] dark:text-[#9CA3B5] dark:hover:text-white cursor-pointer"
        >
          <X className="w-5 h-5" />
        </button>
      </div>

      <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-1" aria-label="Main navigation">
        {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
          const active = activeSection === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => handleNavigate(id)}
              aria-current={active ? 'page' : undefined}
              className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors cursor-pointer whitespace-nowrap ${
                active
                  ? 'bg-[#7667F8]/12 text-[#5B4CE6] dark:bg-[#7667F8]/20 dark:text-[#C4BAFF]'
                  : 'text-[#4B5563] dark:text-[#CBD5E1] hover:bg-[#EFEFF6] dark:hover:bg-[#1E293B] hover:text-[#111827] dark:hover:text-white'
              }`}
            >
              <Icon className="w-4.5 h-4.5 shrink-0" />
              <span className="truncate">{label}</span>
            </button>
          );
        })}
      </nav>

      <div className="px-5 py-4 border-t border-[#E5E7F0] dark:border-[#263248] text-xs text-[#5B6478] dark:text-[#9CA3B5] space-y-1">
        <p className="font-medium text-[#111827] dark:text-white">
          {!workspace.hydrated
            ? 'Loading workspace…'
            : hasSampleDocs && documents.every((d) => d.isSample)
              ? 'Sample workspace active'
              : `${documents.length} ${documents.length === 1 ? 'document' : 'documents'} saved`}
        </p>
        <p className="leading-snug">Remember more. Understand better.</p>
      </div>
    </div>
  );

  const summary = workspace.meta.lastIdbSummary;

  return (
    <div className="min-h-screen flex bg-[#F7F7FB] dark:bg-[#111827] text-[#111827] dark:text-[#F3F4F6]">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:block w-[252px] shrink-0 bg-white dark:bg-[#182132] border-r border-[#E5E7F0] dark:border-[#263248] sticky top-0 h-screen">
        {renderSidebarNav()}
      </aside>

      {/* Mobile Sidebar Drawer */}
      {mobileNavOpen && (
        <div
          className="fixed inset-0 z-50 lg:hidden bg-[#111827]/50 backdrop-blur-xs flex"
          onClick={() => setMobileNavOpen(false)}
        >
          <aside
            className="w-[268px] max-w-[85vw] bg-white dark:bg-[#182132] h-full border-r border-[#E5E7F0] dark:border-[#263248]"
            onClick={(e) => e.stopPropagation()}
          >
            {renderSidebarNav()}
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Bar */}
        <header className="sticky top-0 z-30 h-16 px-4 sm:px-6 lg:px-8 bg-[#F7F7FB]/90 dark:bg-[#111827]/90 backdrop-blur-md border-b border-[#E5E7F0] dark:border-[#263248] flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden p-2 -ml-2 rounded-lg text-[#4B5563] dark:text-[#CBD5E1] hover:bg-[#ECECF4] dark:hover:bg-[#1E293B] cursor-pointer shrink-0"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="min-w-0">
              <p className="font-display text-[17px] font-bold text-[#111827] dark:text-white truncate">
                {meta.title}
              </p>
              <p className="hidden sm:block text-xs text-[#5B6478] dark:text-[#9CA3B5] truncate">
                {meta.subtitle}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={toggleThemeQuick}
              aria-label="Toggle light or dark theme"
              className="p-2 rounded-lg border border-[#E5E7F0] dark:border-[#263248] bg-white dark:bg-[#182132] text-[#4B5563] dark:text-[#CBD5E1] hover:border-[#7667F8] transition-colors cursor-pointer shrink-0"
            >
              <Sun className="w-4 h-4 hidden dark:block" />
              <Moon className="w-4 h-4 block dark:hidden" />
            </button>
            <button
              type="button"
              onClick={() => setUploadOpen(true)}
              disabled={isReadOnlyMode}
              className="inline-flex items-center gap-2 px-3.5 py-2 text-xs sm:text-sm font-medium rounded-lg bg-[#7667F8] text-white hover:bg-[#6556EC] transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Upload className="w-4 h-4" />
              <span className="hidden sm:inline">Upload</span>
            </button>
          </div>
        </header>

        {/* Scrollable Workspace Content */}
        <main className="flex-1 px-4 sm:px-6 lg:px-8 py-6 max-w-[1360px] w-full mx-auto space-y-5">
          {/* Persistence recovery & degraded banners */}
          {workspace.hydrated && workspace.mode === 'recovery-readonly' && (
            <div className="rounded-xl border border-amber-300 bg-amber-50 dark:border-amber-500/35 dark:bg-amber-500/10 p-4 space-y-3 text-sm text-amber-950 dark:text-amber-100">
              <div className="space-y-1">
                <p className="font-semibold">Read-only recovery mode</p>
                <p className="text-xs leading-relaxed">
                  {workspace.recoveryMessage ||
                    'IndexedDB is currently unavailable after a previous upgrade. Your latest data has not been overwritten.'}
                </p>
                {summary && (
                  <p className="text-xs opacity-90 tabular-nums">
                    Last recorded IndexedDB workspace: {summary.documents} documents,{' '}
                    {summary.conversations} chats, {summary.quizzes} quizzes
                    {workspace.meta.lastIdbWriteAt
                      ? ` (updated ${new Date(workspace.meta.lastIdbWriteAt).toLocaleString()})`
                      : ''}
                    .
                  </p>
                )}
                {workspace.meta.v1BackupRetained && (
                  <p className="text-xs opacity-90">
                    An older frozen legacy backup is retained
                    {workspace.meta.v1SnapshotAt
                      ? ` from ${new Date(workspace.meta.v1SnapshotAt).toLocaleString()}`
                      : ''}
                    . It may be missing newer changes.
                  </p>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void controller.hydrate(settings, SAMPLE_DOCUMENTS)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-amber-700 text-white hover:bg-amber-800 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Retry opening storage
                </button>
                {workspace.meta.v1BackupRetained && (
                  <>
                    <button
                      type="button"
                      onClick={() => controller.viewFrozenLegacySnapshotReadOnly()}
                      className="px-3 py-1.5 text-xs font-medium rounded-lg border border-amber-400 dark:border-amber-500/40 hover:bg-amber-100 dark:hover:bg-amber-500/20 cursor-pointer"
                    >
                      View frozen snapshot (read-only)
                    </button>
                    <button
                      type="button"
                      onClick={handleDownloadRecoveryBackup}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-amber-400 dark:border-amber-500/40 hover:bg-amber-100 dark:hover:bg-amber-500/20 cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5" />
                      Export frozen snapshot
                    </button>
                  </>
                )}
              </div>
            </div>
          )}

          {workspace.hydrated && workspace.mode === 'fallback-readonly-no-locks' && (
            <ErrorBanner
              tone="warning"
              title="Persistent edits disabled (read-only)"
              message={
                workspace.recoveryMessage ||
                'This browser context does not support safe multi-tab locking. You can view, search, and export backups safely.'
              }
            />
          )}

          {workspace.hydrated && workspace.mode === 'replace-partial-error' && (
            <div className="rounded-xl border border-rose-300 bg-rose-50 dark:border-rose-500/35 dark:bg-rose-500/10 p-4 space-y-3 text-sm text-rose-950 dark:text-rose-100">
              <div className="space-y-1">
                <p className="font-semibold">Storage recovery required</p>
                <p className="text-xs leading-relaxed">
                  Browser storage ran out of space during Replace and rollback could not restore all
                  keys. Automatic saves are paused. Do not close this tab before downloading your
                  recovery backup.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleDownloadRecoveryBackup}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-rose-600 text-white hover:bg-rose-700 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  Download recovery backup
                </button>
                <button
                  type="button"
                  onClick={() => void controller.retryPartialReplaceRollback()}
                  className="px-3 py-1.5 text-xs font-medium rounded-lg border border-rose-400 dark:border-rose-500/40 hover:bg-rose-100 dark:hover:bg-rose-500/20 cursor-pointer"
                >
                  Retry rollback
                </button>
              </div>
            </div>
          )}

          {workspace.conflict && (
            <div className="rounded-xl border border-amber-300 bg-amber-50 dark:border-amber-500/30 dark:bg-amber-500/10 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-sm text-amber-950 dark:text-amber-100">
              <div className="space-y-0.5">
                <p className="font-semibold">Sync conflict prevented overwrite</p>
                <p className="text-xs">{workspace.conflict.message}</p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void controller.reloadFromRepo()}
                  className="px-3 py-1.5 text-xs font-medium rounded-lg bg-amber-700 text-white hover:bg-amber-800 cursor-pointer whitespace-nowrap"
                >
                  Reload latest
                </button>
                <button
                  type="button"
                  onClick={() => controller.clearConflict()}
                  className="px-2.5 py-1.5 text-xs font-medium rounded-lg hover:bg-amber-100 dark:hover:bg-amber-500/20 cursor-pointer"
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {connectionNotice && (
            <ErrorBanner
              tone="warning"
              title="Storage notice"
              message={connectionNotice}
              onDismiss={() => setConnectionNotice(null)}
            />
          )}

          {(workspace.error || storageWarning) && !workspace.conflict && (
            <ErrorBanner
              tone="warning"
              title="Storage notice"
              message={workspace.error || storageWarning || ''}
              onDismiss={() => {
                controller.clearError();
                setStorageWarning(null);
              }}
            />
          )}

          {workspace.notice && (
            <ErrorBanner
              tone="warning"
              title="Workspace notice"
              message={workspace.notice}
              onDismiss={() => controller.clearNotice()}
            />
          )}

          {!workspace.hydrated ? (
            <div className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] py-20 px-6 flex flex-col items-center justify-center gap-3 text-center">
              <Loader2 className="w-6 h-6 animate-spin text-[#7667F8]" />
              <p className="font-display text-base font-semibold text-[#111827] dark:text-white">
                Loading your workspace…
              </p>
              <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                Verifying local storage integrity before enabling edits.
              </p>
            </div>
          ) : (
            <>
              {health &&
                !health.aiConfigured &&
                (activeSection === 'chat' ||
                  activeSection === 'insights' ||
                  activeSection === 'connections' ||
                  activeSection === 'quiz' ||
                  activeSection === 'flashcards') && (
                  <ErrorBanner
                    tone="warning"
                    title="AI service temporarily unavailable"
                    message="Document uploads, previews, and local keyword search continue to work normally. AI generation will resume once the server AI service is available."
                    onRetry={() => void refreshHealth()}
                  />
                )}

              {activeSection === 'dashboard' && (
                <DashboardView
                  documents={documents}
                  conversations={conversations}
                  insights={insights}
                  quizzes={quizzes}
                  onNavigate={handleNavigate}
                  onOpenUpload={() => {
                    if (!isReadOnlyMode) setUploadOpen(true);
                  }}
                  onPreviewDocument={(doc) => setPreviewTarget({ doc, pageNumber: 1 })}
                  onOpenConversation={(id) => {
                    setActiveConversationId(id);
                    setActiveSection('chat');
                  }}
                  onAskPrompt={(prompt) => {
                    setActiveConversationId(null);
                    setChatDocIds([]);
                    setPendingChatPrompt(prompt);
                    setActiveSection('chat');
                  }}
                />
              )}

              {activeSection === 'library' && (
                <LibraryView
                  documents={documents}
                  snapshot={workspace.snapshot}
                  isReadOnly={isReadOnlyMode}
                  onDocumentsAdded={handleDocumentsAdded}
                  onDeleteDocument={handleDeleteDocument}
                  onPreviewDocument={(doc, pageNumber = 1) =>
                    setPreviewTarget({ doc, pageNumber })
                  }
                  onAskAbout={handleAskAboutDoc}
                  onGenerateInsights={handleGenerateInsightsForDoc}
                  onRestoreSampleWorkspace={handleRestoreSampleWorkspace}
                />
              )}

              {activeSection === 'chat' && (
                <ChatView
                  documents={documents}
                  conversations={conversations}
                  activeConversationId={activeConversationId}
                  selectedDocIds={chatDocIds}
                  responseStyle={settings.responseStyle}
                  pendingPrompt={pendingChatPrompt}
                  onConsumePendingPrompt={() => setPendingChatPrompt(null)}
                  onSetActiveConversation={setActiveConversationId}
                  onSetSelectedDocIds={setChatDocIds}
                  onUpsertConversation={handleUpsertConversation}
                  onDeleteConversation={handleDeleteConversation}
                  onOpenDocumentAtPage={handleOpenDocumentAtPage}
                  onOpenUpload={() => {
                    if (!isReadOnlyMode) setUploadOpen(true);
                  }}
                />
              )}

              {activeSection === 'connections' && (
                <ConnectionsView
                  documents={documents}
                  analyses={connections}
                  onSaveAnalysis={handleSaveAnalysis}
                  onOpenUpload={() => {
                    if (!isReadOnlyMode) setUploadOpen(true);
                  }}
                  onPreviewDocument={(docId) => handleOpenDocumentAtPage(docId, 1)}
                />
              )}

              {activeSection === 'insights' && (
                <InsightsView
                  documents={documents}
                  insights={insights}
                  preselectedDocId={preselectedInsightDocId}
                  onConsumePreselectedDoc={() => setPreselectedInsightDocId(null)}
                  onSaveInsight={handleSaveInsight}
                  onOpenUpload={() => {
                    if (!isReadOnlyMode) setUploadOpen(true);
                  }}
                  onPreviewDocument={(docId) => handleOpenDocumentAtPage(docId, 1)}
                />
              )}

              {activeSection === 'quiz' && (
                <QuizView
                  documents={documents}
                  quizzes={quizzes}
                  theorySession={activeTheorySession}
                  onTheorySessionChange={setActiveTheorySession}
                  onUpsertQuiz={handleUpsertQuiz}
                  onDeleteQuiz={handleDeleteQuiz}
                  onOpenDocumentAtPage={handleOpenDocumentAtPage}
                  onOpenUpload={() => {
                    if (!isReadOnlyMode) setUploadOpen(true);
                  }}
                />
              )}

              {activeSection === 'flashcards' && (
                <FlashcardsView
                  documents={documents}
                  deck={activeFlashcardDeck}
                  onDeckGenerated={setActiveFlashcardDeck}
                  onOpenDocumentAtPage={handleOpenDocumentAtPage}
                  onOpenUpload={() => {
                    if (!isReadOnlyMode) setUploadOpen(true);
                  }}
                  isReadOnly={isReadOnlyMode}
                />
              )}

              {activeSection === 'settings' && (
                <SettingsView
                  settings={settings}
                  health={health}
                  checkingHealth={checkingHealth}
                  storageUsageBytes={storageUsageBytes}
                  hasSampleDocs={hasSampleDocs}
                  documentCount={documents.length}
                  persistenceMode={workspace.mode}
                  persistenceBackend={workspace.backend}
                  isReadOnly={isReadOnlyMode}
                  onUpdateSettings={setSettings}
                  onRefreshHealth={() => void refreshHealth()}
                  onRestoreSampleWorkspace={handleRestoreSampleWorkspace}
                  onRemoveSampleDocuments={handleRemoveSampleDocuments}
                  onExportBackupV2={handleExportBackupV2}
                  onExportBackupV1={handleExportBackupV1}
                  onInspectBackup={handleInspectBackup}
                  onApplyMerge={handleApplyMerge}
                  onApplyReplace={handleApplyReplace}
                  onClearAllData={handleClearAllData}
                />
              )}
            </>
          )}
        </main>
      </div>

      {/* Upload Modal */}
      <DocumentUploadModal
        open={uploadOpen && !isReadOnlyMode}
        onClose={() => setUploadOpen(false)}
        onDocumentsAdded={handleDocumentsAdded}
      />

      {/* Document Reader Drawer */}
      <DocumentPreviewDrawer
        document={previewTarget?.doc ?? null}
        initialPage={previewTarget?.pageNumber ?? 1}
        onClose={() => setPreviewTarget(null)}
        onAskAbout={handleAskAboutDoc}
        onGenerateInsights={handleGenerateInsightsForDoc}
      />
    </div>
  );
}
