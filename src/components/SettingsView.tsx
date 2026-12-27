import React, { useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Download,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  AppSettings,
  EntityStoreName,
  EntityWriteResult,
  HealthStatus,
  PersistenceBackend,
  PersistenceMode,
  ResponseStyle,
  ThemePreference,
  WorkspaceBackup,
  WorkspaceSnapshot,
} from '../types';
import {
  buildMergePlan,
  type LiveConflictDirection,
  type LiveConflictResolution,
  type MergeDecisions,
  type TombstoneConflictResolution,
} from '../lib/backupSchema';
import type {
  BackupImportPreview,
  MergeCommitResult,
  ValidBackupImportPreview,
} from '../lib/workspaceController';
import { formatBytes } from '../lib/storage';

interface SettingsViewProps {
  settings: AppSettings;
  health: HealthStatus | null;
  checkingHealth: boolean;
  storageUsageBytes: number;
  hasSampleDocs: boolean;
  documentCount: number;
  persistenceMode: PersistenceMode;
  persistenceBackend: PersistenceBackend;
  isReadOnly: boolean;
  onUpdateSettings: (next: AppSettings) => void;
  onRefreshHealth: () => void;
  onRestoreSampleWorkspace: () => void;
  onRemoveSampleDocuments: () => void;
  onExportBackupV2: () => Promise<WorkspaceBackup>;
  onExportBackupV1: () => WorkspaceBackup;
  onInspectBackup: (rawJson: string) => Promise<BackupImportPreview>;
  onApplyMerge: (
    preview: ValidBackupImportPreview,
    decisions: MergeDecisions
  ) => Promise<MergeCommitResult>;
  onApplyReplace: (
    preview: ValidBackupImportPreview,
    replaceSettings: boolean
  ) => Promise<EntityWriteResult<WorkspaceSnapshot>>;
  onClearAllData: () => void;
}

const STORE_LABELS: Record<EntityStoreName, string> = {
  documents: 'Document',
  conversations: 'Chat',
  insights: 'Insight',
  connections: 'Connection',
  quizzes: 'Quiz',
};

const DIRECTION_LABELS: Record<LiveConflictDirection, string> = {
  'incoming-older': 'Backup is older',
  'incoming-newer': 'Backup is newer',
  diverged: 'Diverged copy',
};

function formatShortDate(iso?: string): string {
  if (!iso) return 'Unknown date';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return 'Unknown date';
  return new Date(ms).toLocaleString();
}

function downloadBackupFile(backup: WorkspaceBackup, filename: string): void {
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  settings,
  health,
  checkingHealth,
  storageUsageBytes,
  hasSampleDocs,
  documentCount,
  persistenceMode,
  persistenceBackend,
  isReadOnly,
  onUpdateSettings,
  onRefreshHealth,
  onRestoreSampleWorkspace,
  onRemoveSampleDocuments,
  onExportBackupV2,
  onExportBackupV1,
  onInspectBackup,
  onApplyMerge,
  onApplyReplace,
  onClearAllData,
}) => {
  const importRef = useRef<HTMLInputElement | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [exportingV2, setExportingV2] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [committing, setCommitting] = useState(false);

  const [notice, setNotice] = useState<{
    tone: 'success' | 'error' | 'warning';
    text: string;
    details?: string[];
  } | null>(null);

  const [rawBackupText, setRawBackupText] = useState<string | null>(null);
  const [selectedFileName, setSelectedFileName] = useState<string | null>(null);
  const [preview, setPreview] = useState<ValidBackupImportPreview | null>(null);
  const [importMode, setImportMode] = useState<'merge' | 'replace'>('merge');
  const [decisions, setDecisions] = useState<MergeDecisions>({});
  const [replaceSettings, setReplaceSettings] = useState(false);
  const [confirmReplaceChecked, setConfirmReplaceChecked] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const clearPreviewState = () => {
    setRawBackupText(null);
    setSelectedFileName(null);
    setPreview(null);
    setImportMode('merge');
    setDecisions({});
    setReplaceSettings(false);
    setConfirmReplaceChecked(false);
    setPreviewError(null);
  };

  const liveMergePlan = useMemo(() => {
    if (!preview) return null;
    return buildMergePlan(preview.analysis, settings, preview.backup, decisions);
  }, [preview, settings, decisions]);

  const handleExportV2 = async () => {
    setExportingV2(true);
    try {
      const backup = await onExportBackupV2();
      const dateStr = new Date().toISOString().slice(0, 10);
      downloadBackupFile(backup, `memora-backup-v2-${dateStr}.json`);
      const checksumSnippet = backup.integrity?.checksum
        ? `SHA-256: ${backup.integrity.checksum.slice(0, 12)}…`
        : 'checksum unavailable in this browser context';
      setNotice({
        tone: 'success',
        text: `Exported v2 backup (${backup.documents.length} docs, ${backup.conversations.length} chats, ${backup.insights.length} insights, ${backup.connections.length} connections, ${backup.quizzes.length} quizzes · ${checksumSnippet}).`,
      });
    } catch (err) {
      setNotice({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Unable to export v2 backup.',
      });
    } finally {
      setExportingV2(false);
    }
  };

  const handleExportV1 = () => {
    try {
      const backup = onExportBackupV1();
      const dateStr = new Date().toISOString().slice(0, 10);
      downloadBackupFile(backup, `memora-backup-v1-${dateStr}.json`);
      setNotice({
        tone: 'success',
        text: `Exported legacy v1 backup (${backup.documents.length} documents).`,
      });
    } catch (err) {
      setNotice({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Unable to export legacy backup.',
      });
    }
  };

  const runInspection = async (text: string, fileName: string) => {
    setInspecting(true);
    setPreviewError(null);
    setNotice(null);
    try {
      const res = await onInspectBackup(text);
      if (!res.ok) {
        setPreview(null);
        setRawBackupText(null);
        setSelectedFileName(null);
        setNotice({
          tone: 'error',
          text: res.error,
          details: res.details,
        });
        return;
      }
      setRawBackupText(text);
      setSelectedFileName(fileName);
      setPreview(res);
      setImportMode('merge');
      setDecisions({});
      setReplaceSettings(false);
      setConfirmReplaceChecked(false);
    } catch (err) {
      setPreview(null);
      setNotice({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Unable to inspect backup file.',
      });
    } finally {
      setInspecting(false);
    }
  };

  const handleFileSelected = async (file: File) => {
    try {
      const text = await file.text();
      await runInspection(text, file.name);
    } catch (err) {
      setNotice({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Unable to read selected backup file.',
      });
    }
  };

  const handleRefreshPreview = async () => {
    if (!rawBackupText || !selectedFileName) return;
    await runInspection(rawBackupText, selectedFileName);
  };

  const handleSetLiveDecision = (key: string, value: LiveConflictResolution) => {
    setDecisions((prev) => ({
      ...prev,
      live: {
        ...(prev.live ?? {}),
        [key]: value,
      },
    }));
  };

  const handleSetTombstoneDecision = (key: string, value: TombstoneConflictResolution) => {
    setDecisions((prev) => ({
      ...prev,
      tombstones: {
        ...(prev.tombstones ?? {}),
        [key]: value,
      },
    }));
  };

  const handleConfirmMerge = async () => {
    if (!preview || isReadOnly) return;
    setCommitting(true);
    setPreviewError(null);
    try {
      const res = await onApplyMerge(preview, decisions);
      if (!res.ok) {
        setPreviewError(res.error);
        return;
      }
      clearPreviewState();
      setNotice({
        tone: 'success',
        text: res.noop
          ? `Merge complete: no changes needed (${res.skippedCount} skipped).`
          : `Merge complete: ${res.addedCount} added, ${res.overwrittenCount} overwritten, ${res.restoredCount} restored, ${res.skippedCount} skipped.`,
      });
    } finally {
      setCommitting(false);
    }
  };

  const handleConfirmReplace = async () => {
    if (!preview || isReadOnly || !confirmReplaceChecked) return;
    if (preview.backend === 'localstorage-fallback' && preview.fallbackAdvisoryExceeded) {
      setPreviewError(
        'Estimated backup size exceeds the advisory UTF-16 heuristic for localStorage fallback. Use IndexedDB or a smaller backup.'
      );
      return;
    }
    setCommitting(true);
    setPreviewError(null);
    try {
      const res = await onApplyReplace(preview, replaceSettings);
      if (!res.ok) {
        setPreviewError(res.message);
        return;
      }
      const counts = preview.replaceSummary;
      clearPreviewState();
      setNotice({
        tone: 'success',
        text: `Workspace replaced: ${counts.documents} docs, ${counts.conversations} chats, ${counts.insights} insights, ${counts.connections} connections, ${counts.quizzes} quizzes restored (settings ${replaceSettings ? 'replaced' : 'preserved'}).`,
      });
    } finally {
      setCommitting(false);
    }
  };

  const integrityBadge = preview ? (() => {
    if (preview.upgradedFromV1) return 'Legacy v1 · upgraded to v2';
    switch (preview.integrity.status) {
      case 'valid':
        return 'v2 · SHA-256 verified';
      case 'absent':
        return 'v2 · no checksum present';
      case 'unavailable':
        return 'v2 · checksum unavailable';
      case 'mismatch':
        return 'v2 · checksum mismatch';
    }
  })() : '';

  const isFallbackBackend = persistenceBackend === 'localstorage-fallback';
  const modeLabel =
    persistenceMode === 'indexeddb'
      ? 'IndexedDB'
      : persistenceMode === 'localstorage-fallback'
        ? 'localStorage fallback'
        : persistenceMode === 'recovery-readonly'
          ? 'Recovery (read-only)'
          : persistenceMode === 'fallback-readonly-no-locks'
            ? 'Fallback (read-only, no locks)'
            : 'Partial-replace recovery';

  return (
    <div className="max-w-3xl space-y-6 animate-enter">
      {notice && (
        <div
          className={`rounded-xl border px-4 py-3 text-sm space-y-1.5 ${
            notice.tone === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900 dark:bg-[#74DCC3]/10 dark:border-[#74DCC3]/25 dark:text-[#74DCC3]'
              : notice.tone === 'warning'
                ? 'bg-amber-50 border-amber-200 text-amber-900 dark:bg-amber-500/10 dark:border-amber-500/25 dark:text-amber-200'
                : 'bg-rose-50 border-rose-200 text-rose-900 dark:bg-rose-500/10 dark:border-rose-500/25 dark:text-rose-200'
          }`}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5 min-w-0">
              {notice.tone === 'success' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              ) : notice.tone === 'warning' ? (
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              )}
              <span className="leading-snug">{notice.text}</span>
            </div>
            <button
              type="button"
              onClick={() => setNotice(null)}
              aria-label="Dismiss notice"
              className="p-0.5 rounded opacity-70 hover:opacity-100 cursor-pointer shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          {notice.details && notice.details.length > 0 && (
            <ul className="pl-6 list-disc space-y-0.5 text-xs opacity-90 font-mono break-all">
              {notice.details.map((detail, idx) => (
                <li key={idx}>{detail}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Appearance & Chat Preferences */}
      <section className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-6 space-y-6">
        <h2 className="font-display text-base font-semibold text-[#111827] dark:text-white">
          Preferences
        </h2>

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-5 border-b border-[#EFEFF6] dark:border-[#243044]">
          <div>
            <p className="text-sm font-medium text-[#111827] dark:text-white">Theme</p>
            <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] mt-0.5">
              Choose Cloud White (light), Midnight (dark), or follow your system preference.
            </p>
          </div>
          <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#ECECF4] dark:bg-[#111827] self-start sm:self-auto">
            {(['light', 'dark', 'system'] as ThemePreference[]).map((theme) => (
              <button
                key={theme}
                type="button"
                onClick={() => onUpdateSettings({ ...settings, theme })}
                className={`px-3 py-1.5 text-xs font-medium rounded-md capitalize transition-colors cursor-pointer whitespace-nowrap ${
                  settings.theme === theme
                    ? 'bg-white dark:bg-[#182132] text-[#111827] dark:text-white shadow-xs'
                    : 'text-[#5B6478] dark:text-[#9CA3B5] hover:text-[#111827] dark:hover:text-white'
                }`}
              >
                {theme}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <p className="text-sm font-medium text-[#111827] dark:text-white">
              Default answer style
            </p>
            <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] mt-0.5">
              Adjust how concise or detailed grounded AI Chat answers should be.
            </p>
          </div>
          <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#ECECF4] dark:bg-[#111827] self-start sm:self-auto">
            {(['concise', 'balanced', 'detailed'] as ResponseStyle[]).map((style) => (
              <button
                key={style}
                type="button"
                onClick={() => onUpdateSettings({ ...settings, responseStyle: style })}
                className={`px-3 py-1.5 text-xs font-medium rounded-md capitalize transition-colors cursor-pointer whitespace-nowrap ${
                  settings.responseStyle === style
                    ? 'bg-white dark:bg-[#182132] text-[#111827] dark:text-white shadow-xs'
                    : 'text-[#5B6478] dark:text-[#9CA3B5] hover:text-[#111827] dark:hover:text-white'
                }`}
              >
                {style}
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* Sample Workspace */}
      <section className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-6 space-y-4">
        <div className="space-y-1">
          <h2 className="font-display text-base font-semibold text-[#111827] dark:text-white">
            Sample workspace
          </h2>
          <p className="text-sm text-[#5B6478] dark:text-[#9CA3B5]">
            Includes four curated sample documents on learning science, attention, knowledge graphs,
            and AI research workflows so you can explore every feature immediately.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {!hasSampleDocs ? (
            <button
              type="button"
              disabled={isReadOnly}
              onClick={() => {
                onRestoreSampleWorkspace();
                setNotice({ tone: 'success', text: 'Sample workspace restored.' });
              }}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] hover:border-[#7667F8] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <RotateCcw className="w-4 h-4" />
              Load sample workspace
            </button>
          ) : (
            <button
              type="button"
              disabled={isReadOnly}
              onClick={() => {
                onRemoveSampleDocuments();
                setNotice({ tone: 'success', text: 'Sample documents removed.' });
              }}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] hover:border-rose-500 text-[#111827] dark:text-white cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Trash2 className="w-4 h-4" />
              Remove sample documents
            </button>
          )}
        </div>
      </section>

      {/* Server Service Check */}
      <section className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-6 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <h2 className="font-display text-base font-semibold text-[#111827] dark:text-white">
              Service health
            </h2>
            <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">
              Verifies the Memora backend server and runtime AI readiness.
            </p>
          </div>
          <button
            type="button"
            onClick={onRefreshHealth}
            disabled={checkingHealth}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] hover:border-[#7667F8] cursor-pointer disabled:opacity-50 whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${checkingHealth ? 'animate-spin' : ''}`} />
            Check health
          </button>
        </div>

        <dl className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-2 border-t border-[#EFEFF6] dark:border-[#243044] text-sm">
          <div>
            <dt className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">Backend server</dt>
            <dd className="font-medium text-[#111827] dark:text-white mt-0.5">
              {health?.status === 'ok' ? 'Reachable' : health ? 'Unavailable' : 'Checking…'}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">AI service</dt>
            <dd className="font-medium text-[#111827] dark:text-white mt-0.5">
              {health?.aiConfigured ? 'Ready' : health ? 'Temporarily unavailable' : 'Checking…'}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">Runtime model</dt>
            <dd className="font-mono text-xs text-[#111827] dark:text-white mt-1">
              {health?.model || '—'}
            </dd>
          </div>
        </dl>

        {health?.configWarning && (
          <p className="text-xs text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/25 rounded-lg px-3 py-2">
            {health.configWarning}
          </p>
        )}

        {health?.limits && (
          <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] tabular-nums">
            Limits: up to {health.limits.maxDocumentsPerRequest} documents per request ·{' '}
            {Math.round(health.limits.maxTotalContextChars / 1000)}k context characters ·{' '}
            {formatBytes(health.limits.maxDocumentSizeBytes)} max file size
          </p>
        )}
      </section>

      {/* Local Storage & Backups */}
      <section className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-6 space-y-5">
        <div className="space-y-1">
          <h2 className="font-display text-base font-semibold text-[#111827] dark:text-white">
            Local storage &amp; backups
          </h2>
          <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] tabular-nums">
            {documentCount} {documentCount === 1 ? 'document' : 'documents'} · approximately{' '}
            {formatBytes(storageUsageBytes)} used · storage mode: {modeLabel}
          </p>
          <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">
            v2 exports include all live records with a deterministic SHA-256 integrity checksum and
            exclude internal deletion markers. Both v1 and v2 backups can be imported safely.
          </p>
        </div>

        <input
          ref={importRef}
          type="file"
          accept="application/json,.json"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) {
              void handleFileSelected(file);
              e.target.value = '';
            }
          }}
        />

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={exportingV2}
            onClick={() => void handleExportV2()}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-[#7667F8] text-white hover:bg-[#6556EC] cursor-pointer disabled:opacity-50"
          >
            {exportingV2 ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Download className="w-4 h-4" />
            )}
            Export backup (v2)
          </button>

          <button
            type="button"
            onClick={handleExportV1}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] hover:border-[#7667F8] cursor-pointer"
          >
            Export legacy (v1)
          </button>

          <button
            type="button"
            disabled={isReadOnly || inspecting}
            onClick={() => importRef.current?.click()}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] hover:border-[#7667F8] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {inspecting ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Upload className="w-4 h-4" />
            )}
            Import backup
          </button>

          {confirmClear ? (
            <div className="inline-flex items-center gap-2">
              <button
                type="button"
                disabled={isReadOnly}
                onClick={() => {
                  onClearAllData();
                  setConfirmClear(false);
                  clearPreviewState();
                  setNotice({ tone: 'success', text: 'All local workspace data cleared.' });
                }}
                className="px-4 py-2 text-sm font-semibold rounded-lg bg-rose-600 text-white hover:bg-rose-700 cursor-pointer disabled:opacity-40"
              >
                Confirm clear all
              </button>
              <button
                type="button"
                onClick={() => setConfirmClear(false)}
                className="px-3 py-2 text-sm text-[#5B6478] hover:text-[#111827] dark:text-[#9CA3B5] dark:hover:text-white cursor-pointer"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={isReadOnly}
              onClick={() => setConfirmClear(true)}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-rose-200 dark:border-rose-500/30 text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-500/10 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Trash2 className="w-4 h-4" />
              Clear local data
            </button>
          )}
        </div>

        {isReadOnly && (
          <p className="text-xs text-amber-800 dark:text-amber-300">
            Backup export remains available in read-only mode. Imports and destructive actions are
            disabled until writable storage is restored.
          </p>
        )}

        {/* Validated Import Preview & Conflict Resolution */}
        {preview && (
          <div className="rounded-xl border border-[#D8DBF0] dark:border-[#33415C] bg-[#F7F7FB] dark:bg-[#111827] p-5 space-y-5">
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <ShieldCheck className="w-4 h-4 text-[#7667F8] shrink-0" />
                  <h3 className="font-display text-sm font-semibold text-[#111827] dark:text-white">
                    Backup preview
                  </h3>
                  <span className="text-xs font-mono text-[#5B6478] dark:text-[#9CA3B5]">
                    {integrityBadge}
                  </span>
                </div>
                <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] break-all">
                  {selectedFileName} · {formatBytes(preview.rawSizeBytes)} · Exported{' '}
                  {formatShortDate(preview.backup.exportedAt)}
                </p>
              </div>
              <button
                type="button"
                onClick={clearPreviewState}
                aria-label="Close backup preview"
                className="p-1 rounded-md text-[#5B6478] hover:text-[#111827] dark:text-[#9CA3B5] dark:hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {preview.warnings.length > 0 && (
              <div className="rounded-lg border border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 p-3 space-y-1 text-xs text-amber-900 dark:text-amber-200">
                {preview.warnings.map((w, idx) => (
                  <p key={idx}>{w}</p>
                ))}
              </div>
            )}

            {/* Import Mode Switcher */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-[#E5E7F0] dark:border-[#263248]">
              <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#ECECF4] dark:bg-[#182132] self-start">
                <button
                  type="button"
                  onClick={() => {
                    setImportMode('merge');
                    setPreviewError(null);
                  }}
                  className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                    importMode === 'merge'
                      ? 'bg-white dark:bg-[#111827] text-[#111827] dark:text-white shadow-xs'
                      : 'text-[#5B6478] dark:text-[#9CA3B5] hover:text-[#111827] dark:hover:text-white'
                  }`}
                >
                  Merge (non-destructive)
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setImportMode('replace');
                    setConfirmReplaceChecked(false);
                    setPreviewError(null);
                  }}
                  className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                    importMode === 'replace'
                      ? 'bg-rose-600 text-white shadow-xs'
                      : 'text-[#5B6478] dark:text-[#9CA3B5] hover:text-rose-600 dark:hover:text-rose-300'
                  }`}
                >
                  Replace workspace
                </button>
              </div>
              <button
                type="button"
                disabled={inspecting || committing}
                onClick={() => void handleRefreshPreview()}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-[#5B6478] hover:text-[#111827] dark:text-[#9CA3B5] dark:hover:text-white cursor-pointer self-start sm:self-auto"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${inspecting ? 'animate-spin' : ''}`} />
                Refresh preview
              </button>
            </div>

            {importMode === 'merge' && liveMergePlan && (
              <div className="space-y-4">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-center">
                  <div className="rounded-lg bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-3">
                    <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">To import</p>
                    <p className="font-display text-lg font-bold text-[#111827] dark:text-white tabular-nums mt-0.5">
                      {liveMergePlan.addedCount}
                    </p>
                  </div>
                  <div className="rounded-lg bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-3">
                    <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">Skipped</p>
                    <p className="font-display text-lg font-bold text-[#111827] dark:text-white tabular-nums mt-0.5">
                      {liveMergePlan.skippedCount}
                    </p>
                  </div>
                  <div className="rounded-lg bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-3">
                    <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">Overwrite</p>
                    <p className="font-display text-lg font-bold text-[#111827] dark:text-white tabular-nums mt-0.5">
                      {liveMergePlan.overwrittenCount}
                    </p>
                  </div>
                  <div className="rounded-lg bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-3">
                    <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">Restored</p>
                    <p className="font-display text-lg font-bold text-[#111827] dark:text-white tabular-nums mt-0.5">
                      {liveMergePlan.restoredCount}
                    </p>
                  </div>
                </div>

                {/* Live Record Conflicts */}
                {preview.analysis.liveConflicts.length > 0 && (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-xs font-semibold text-[#111827] dark:text-white">
                        Existing record conflicts ({preview.analysis.liveConflicts.length})
                      </p>
                      <button
                        type="button"
                        onClick={() => setDecisions((prev) => ({ ...prev, live: {} }))}
                        className="text-xs text-[#5B6478] hover:text-[#111827] dark:text-[#9CA3B5] dark:hover:text-white cursor-pointer"
                      >
                        Keep all local
                      </button>
                    </div>
                    <div className="max-h-56 overflow-y-auto space-y-2 pr-1">
                      {preview.analysis.liveConflicts.map((conflict) => {
                        const key = `${conflict.storeName}:${conflict.id}`;
                        const value: LiveConflictResolution =
                          decisions.live?.[key] ?? 'keep-local';
                        return (
                          <div
                            key={key}
                            className="rounded-lg bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                          >
                            <div className="min-w-0 space-y-0.5">
                              <p className="text-xs font-medium text-[#111827] dark:text-white truncate">
                                {STORE_LABELS[conflict.storeName]}: {conflict.label}
                              </p>
                              <p className="text-[11px] text-[#5B6478] dark:text-[#9CA3B5] tabular-nums">
                                {DIRECTION_LABELS[conflict.direction]} · local rev {conflict.localRev} vs
                                backup rev {conflict.incomingRev}
                              </p>
                              <p className="text-[11px] text-[#5B6478] dark:text-[#9CA3B5]">
                                Local: {formatShortDate(conflict.localTimestamp)} · Backup:{' '}
                                {formatShortDate(conflict.incomingTimestamp)}
                              </p>
                            </div>
                            <select
                              aria-label={`Resolution for ${conflict.label}`}
                              value={value}
                              onChange={(e) =>
                                handleSetLiveDecision(key, e.target.value as LiveConflictResolution)
                              }
                              className="text-xs rounded-md border border-[#E5E7F0] dark:border-[#263248] bg-[#F7F7FB] dark:bg-[#111827] text-[#111827] dark:text-white px-2.5 py-1.5 shrink-0 cursor-pointer"
                            >
                              <option value="keep-local">Keep local (default)</option>
                              <option value="import-as-copy">Import as new copy</option>
                              <option value="overwrite-local">Overwrite local</option>
                            </select>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Tombstone Conflicts */}
                {preview.analysis.tombstoneConflicts.length > 0 && (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-xs font-semibold text-[#111827] dark:text-white">
                        Locally deleted records ({preview.analysis.tombstoneConflicts.length})
                      </p>
                      <button
                        type="button"
                        onClick={() => setDecisions((prev) => ({ ...prev, tombstones: {} }))}
                        className="text-xs text-[#5B6478] hover:text-[#111827] dark:text-[#9CA3B5] dark:hover:text-white cursor-pointer"
                      >
                        Skip all deleted
                      </button>
                    </div>
                    <div className="max-h-56 overflow-y-auto space-y-2 pr-1">
                      {preview.analysis.tombstoneConflicts.map((item) => {
                        const key = `${item.storeName}:${item.id}`;
                        const value: TombstoneConflictResolution =
                          decisions.tombstones?.[key] ?? 'skip-deleted';
                        return (
                          <div
                            key={key}
                            className="rounded-lg bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                          >
                            <div className="min-w-0 space-y-0.5">
                              <p className="text-xs font-medium text-[#111827] dark:text-white truncate">
                                {STORE_LABELS[item.storeName]}: {item.label}
                              </p>
                              <p className="text-[11px] text-[#5B6478] dark:text-[#9CA3B5] tabular-nums">
                                Deleted locally at rev {item.deletedRev} ·{' '}
                                {formatShortDate(item.deletedAt)}
                              </p>
                            </div>
                            <select
                              aria-label={`Tombstone resolution for ${item.label}`}
                              value={value}
                              onChange={(e) =>
                                handleSetTombstoneDecision(
                                  key,
                                  e.target.value as TombstoneConflictResolution
                                )
                              }
                              className="text-xs rounded-md border border-[#E5E7F0] dark:border-[#263248] bg-[#F7F7FB] dark:bg-[#111827] text-[#111827] dark:text-white px-2.5 py-1.5 shrink-0 cursor-pointer"
                            >
                              <option value="skip-deleted">Skip deleted (default)</option>
                              <option value="restore-as-copy">Restore as new copy</option>
                              <option value="restore-exact-id">Restore original ID</option>
                            </select>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                  Theme and answer style preferences are preserved during Merge.
                  {preview.settingsWillChangeOnMerge
                    ? ' The sample-dismissed flag will be cleared because this backup adds user documents.'
                    : ''}{' '}
                  Revision and workspace epoch checks are verified again when you confirm.
                </p>

                {previewError && (
                  <div className="rounded-lg border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 p-3 text-xs text-rose-900 dark:text-rose-200">
                    {previewError}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <button
                    type="button"
                    disabled={committing || isReadOnly}
                    onClick={() => void handleConfirmMerge()}
                    className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-[#7667F8] text-white hover:bg-[#6556EC] cursor-pointer disabled:opacity-40"
                  >
                    {committing && <Loader2 className="w-4 h-4 animate-spin" />}
                    Apply merge
                  </button>
                  <button
                    type="button"
                    onClick={clearPreviewState}
                    className="px-3 py-2 text-sm text-[#5B6478] hover:text-[#111827] dark:text-[#9CA3B5] dark:hover:text-white cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {importMode === 'replace' && (
              <div className="space-y-4">
                <div className="rounded-lg border border-rose-300 dark:border-rose-500/35 bg-rose-50 dark:bg-rose-500/10 p-3.5 space-y-1.5 text-xs text-rose-950 dark:text-rose-100">
                  <p className="font-semibold">
                    Replace substitutes your entire current workspace.
                  </p>
                  <p>
                    Existing records not in this backup will be removed, local deletion history will
                    be cleared, and other open tabs will be blocked from overwriting the restored
                    workspace.
                  </p>
                  <p>
                    {isFallbackBackend
                      ? 'Storage note: localStorage fallback Replace is best-effort and not fully atomic. It writes shrinking keys first and attempts rollback if storage fills up.'
                      : 'Storage note: IndexedDB Replace runs in a single atomic transaction. If anything fails, your current workspace stays unchanged.'}
                  </p>
                </div>

                {preview.fallbackAdvisoryExceeded && (
                  <div className="rounded-lg border border-amber-300 dark:border-amber-500/35 bg-amber-50 dark:bg-amber-500/10 p-3 text-xs text-amber-950 dark:text-amber-100">
                    This backup exceeds the advisory UTF-16 heuristic (~4 MB) for browser
                    localStorage fallback. Switch to a browser context with IndexedDB enabled or
                    choose a smaller backup.
                  </div>
                )}

                <div className="overflow-x-auto">
                  <table className="w-full text-xs text-left border-collapse">
                    <thead>
                      <tr className="border-b border-[#E5E7F0] dark:border-[#263248] text-[#5B6478] dark:text-[#9CA3B5]">
                        <th className="py-1.5 pr-4 font-medium">Data type</th>
                        <th className="py-1.5 pr-4 font-medium tabular-nums">Current</th>
                        <th className="py-1.5 font-medium tabular-nums">Incoming backup</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#EFEFF6] dark:divide-[#243044] text-[#111827] dark:text-white tabular-nums">
                      {(
                        [
                          ['Documents', preview.currentSummary.documents, preview.replaceSummary.documents],
                          ['Conversations', preview.currentSummary.conversations, preview.replaceSummary.conversations],
                          ['Insights', preview.currentSummary.insights, preview.replaceSummary.insights],
                          ['Connections', preview.currentSummary.connections, preview.replaceSummary.connections],
                          ['Quizzes', preview.currentSummary.quizzes, preview.replaceSummary.quizzes],
                        ] as const
                      ).map(([label, current, incoming]) => (
                        <tr key={label}>
                          <td className="py-1.5 pr-4">{label}</td>
                          <td className="py-1.5 pr-4">{current}</td>
                          <td className="py-1.5 font-medium">{incoming}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="space-y-2.5 text-xs text-[#111827] dark:text-white">
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={replaceSettings}
                      onChange={(e) => setReplaceSettings(e.target.checked)}
                      className="mt-0.5 accent-[#7667F8]"
                    />
                    <span>
                      Also replace theme and answer style settings from this backup (otherwise keep
                      current preferences).
                    </span>
                  </label>
                  <label className="flex items-start gap-2 cursor-pointer font-medium">
                    <input
                      type="checkbox"
                      checked={confirmReplaceChecked}
                      onChange={(e) => setConfirmReplaceChecked(e.target.checked)}
                      className="mt-0.5 accent-rose-600"
                    />
                    <span>
                      I understand that Replace will substitute my current workspace with this
                      backup.
                    </span>
                  </label>
                </div>

                {previewError && (
                  <div className="rounded-lg border border-rose-200 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-500/10 p-3 text-xs text-rose-900 dark:text-rose-200">
                    {previewError}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <button
                    type="button"
                    disabled={
                      committing ||
                      isReadOnly ||
                      !confirmReplaceChecked ||
                      preview.fallbackAdvisoryExceeded
                    }
                    onClick={() => void handleConfirmReplace()}
                    className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg bg-rose-600 text-white hover:bg-rose-700 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {committing && <Loader2 className="w-4 h-4 animate-spin" />}
                    Confirm replace
                  </button>
                  <button
                    type="button"
                    onClick={clearPreviewState}
                    className="px-3 py-2 text-sm text-[#5B6478] hover:text-[#111827] dark:text-[#9CA3B5] dark:hover:text-white cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
};
