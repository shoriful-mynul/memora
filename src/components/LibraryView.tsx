import React, { useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpDown,
  CheckCircle2,
  Eye,
  FileText,
  Loader2,
  MessageSquare,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  DocumentDeletionMode,
  KnowledgeDocument,
  WorkspaceSnapshot,
} from '../types';
import { analyzeDocumentImpact } from '../lib/documentCleanup';
import { searchDocumentsLocally } from '../lib/search';
import { extractDocumentFromFile, MAX_FILE_SIZE_BYTES } from '../lib/fileExtractor';
import { formatBytes, formatRelativeDate } from '../lib/storage';

type SourceFilter = 'all' | 'uploaded' | 'sample' | 'pdf' | 'txt';
type SortOption = 'newest' | 'oldest' | 'title' | 'words' | 'size';

export interface DeleteDocumentOptions {
  removeSingleDocInsights?: boolean;
  includeCompletedQuizzes?: boolean;
}

interface LibraryViewProps {
  documents: KnowledgeDocument[];
  snapshot?: WorkspaceSnapshot;
  isReadOnly?: boolean;
  onDocumentsAdded: (docs: KnowledgeDocument[]) => void;
  onDeleteDocument: (
    docId: string,
    mode?: DocumentDeletionMode,
    options?: DeleteDocumentOptions
  ) => void;
  onPreviewDocument: (doc: KnowledgeDocument, pageNumber?: number) => void;
  onAskAbout: (doc: KnowledgeDocument) => void;
  onGenerateInsights: (doc: KnowledgeDocument) => void;
  onRestoreSampleWorkspace: () => void;
}

export const LibraryView: React.FC<LibraryViewProps> = ({
  documents,
  snapshot,
  isReadOnly = false,
  onDocumentsAdded,
  onDeleteDocument,
  onPreviewDocument,
  onAskAbout,
  onGenerateInsights,
  onRestoreSampleWorkspace,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [filter, setFilter] = useState<SourceFilter>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [sortBy, setSortBy] = useState<SortOption>('newest');
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [deleteMode, setDeleteMode] = useState<DocumentDeletionMode>('detach');
  const [includeCompletedQuizzes, setIncludeCompletedQuizzes] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [uploadStatus, setUploadStatus] = useState<{
    state: 'idle' | 'working' | 'success' | 'error';
    message: string;
  }>({ state: 'idle', message: '' });

  const effectiveSnapshot = useMemo<WorkspaceSnapshot>(
    () =>
      snapshot ?? {
        documents,
        conversations: [],
        insights: [],
        connections: [],
        quizzes: [],
      },
    [snapshot, documents]
  );

  const filterCounts = useMemo(() => {
    let uploaded = 0;
    let sample = 0;
    let pdf = 0;
    let txt = 0;
    for (const doc of documents) {
      if (doc.isSample) sample += 1;
      else uploaded += 1;
      if (doc.fileType === 'pdf') pdf += 1;
      if (doc.fileType === 'txt') txt += 1;
    }
    return { all: documents.length, uploaded, sample, pdf, txt };
  }, [documents]);

  const categories = useMemo(() => {
    const unique = new Set<string>();
    for (const doc of documents) {
      const cat = doc.category?.trim();
      if (cat) unique.add(cat);
    }
    return Array.from(unique).sort((a, b) => a.localeCompare(b));
  }, [documents]);

  const activeCategory =
    categoryFilter !== 'all' && categories.includes(categoryFilter) ? categoryFilter : 'all';

  const filteredDocs = useMemo(() => {
    return documents.filter((doc) => {
      if (filter === 'uploaded' && doc.isSample) return false;
      if (filter === 'sample' && !doc.isSample) return false;
      if (filter === 'pdf' && doc.fileType !== 'pdf') return false;
      if (filter === 'txt' && doc.fileType !== 'txt') return false;
      if (activeCategory !== 'all' && doc.category?.trim() !== activeCategory) return false;
      return true;
    });
  }, [documents, filter, activeCategory]);

  const matches = useMemo(() => {
    const results = searchDocumentsLocally(filteredDocs, searchQuery);
    // Preserve relevance ordering while actively searching unless user picks a specific sort
    if (searchQuery.trim() && sortBy === 'newest') {
      return results;
    }
    const sorted = [...results];
    sorted.sort((a, b) => {
      switch (sortBy) {
        case 'oldest':
          return Date.parse(a.document.uploadedAt) - Date.parse(b.document.uploadedAt);
        case 'title':
          return a.document.title.localeCompare(b.document.title);
        case 'words':
          return b.document.wordCount - a.document.wordCount;
        case 'size':
          return b.document.sizeBytes - a.document.sizeBytes;
        case 'newest':
        default:
          return Date.parse(b.document.uploadedAt) - Date.parse(a.document.uploadedAt);
      }
    });
    return sorted;
  }, [filteredDocs, searchQuery, sortBy]);

  const linkedSummaryByDocId = useMemo(() => {
    const map = new Map<
      string,
      { conversations: number; quizzes: number; insights: number; connections: number }
    >();
    if (!snapshot) return map;
    for (const doc of documents) {
      const impact = analyzeDocumentImpact(doc.id, snapshot);
      const insights = impact.singleDocInsightCount + impact.multiDocInsightCount;
      if (
        impact.conversationCount > 0 ||
        impact.quizCount > 0 ||
        insights > 0 ||
        impact.connectionCount > 0
      ) {
        map.set(doc.id, {
          conversations: impact.conversationCount,
          quizzes: impact.quizCount,
          insights,
          connections: impact.connectionCount,
        });
      }
    }
    return map;
  }, [documents, snapshot]);

  const resetDeleteDialog = () => {
    setPendingDeleteId(null);
    setDeleteMode('detach');
    setIncludeCompletedQuizzes(false);
  };

  const openDeleteDialog = (docId: string) => {
    setPendingDeleteId(docId);
    setDeleteMode('detach');
    setIncludeCompletedQuizzes(false);
  };

  const handleConfirmDelete = (doc: KnowledgeDocument) => {
    if (isReadOnly) return;
    const mode = deleteMode;
    const opts: DeleteDocumentOptions =
      mode === 'purge'
        ? { includeCompletedQuizzes }
        : { removeSingleDocInsights: true };
    onDeleteDocument(doc.id, mode, opts);
    resetDeleteDialog();
    setUploadStatus({
      state: 'success',
      message:
        mode === 'purge'
          ? includeCompletedQuizzes
            ? `Removed “${doc.title}” and purged linked items including completed quizzes.`
            : `Removed “${doc.title}” and linked items. Completed quizzes remain preserved.`
          : `Removed “${doc.title}” from your library. Past conversations, citations, and quizzes remain preserved.`,
    });
  };

  const handleFiles = async (fileList: FileList | File[]) => {
    if (isReadOnly) return;
    const files = Array.from(fileList);
    if (files.length === 0) return;

    setUploadStatus({ state: 'working', message: `Processing ${files[0].name}…` });
    const added: KnowledgeDocument[] = [];
    const errors: string[] = [];

    for (const file of files) {
      try {
        const doc = await extractDocumentFromFile(file, (label) => {
          setUploadStatus({ state: 'working', message: `${file.name}: ${label}` });
        });
        added.push(doc);
      } catch (err) {
        errors.push(
          `${file.name}: ${err instanceof Error ? err.message : 'Unable to process file.'}`
        );
      }
    }

    if (added.length > 0) {
      onDocumentsAdded(added);
    }

    if (errors.length > 0) {
      setUploadStatus({
        state: 'error',
        message:
          added.length > 0
            ? `Added ${added.length} ${added.length === 1 ? 'document' : 'documents'}. ${errors[0]}`
            : errors[0],
      });
    } else if (added.length > 0) {
      setUploadStatus({
        state: 'success',
        message: `Added ${added.length} ${added.length === 1 ? 'document' : 'documents'} to your library.`,
      });
    }
  };

  const filters: Array<{ id: SourceFilter; label: string; count: number }> = [
    { id: 'all', label: 'All', count: filterCounts.all },
    { id: 'uploaded', label: 'Uploaded', count: filterCounts.uploaded },
    { id: 'sample', label: 'Sample', count: filterCounts.sample },
    { id: 'pdf', label: 'PDF', count: filterCounts.pdf },
    { id: 'txt', label: 'TXT', count: filterCounts.txt },
  ];

  const hasActiveFilters =
    Boolean(searchQuery.trim()) || filter !== 'all' || activeCategory !== 'all';

  return (
    <div className="space-y-6 animate-enter">
      {/* Inline drag-and-drop upload zone */}
      <section
        aria-label="Upload documents"
        onDragOver={(e) => {
          e.preventDefault();
          if (!isReadOnly) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          if (!isReadOnly && e.dataTransfer.files?.length) {
            void handleFiles(e.dataTransfer.files);
          }
        }}
        className={`rounded-xl border border-dashed p-5 sm:p-6 transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-4 ${
          dragging
            ? 'border-[#7667F8] bg-[#7667F8]/8'
            : 'border-[#CBD0E1] dark:border-[#334155] bg-white dark:bg-[#182132]'
        }`}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept=".pdf,.txt,.md,application/pdf,text/plain"
          multiple
          disabled={isReadOnly}
          className="hidden"
          onChange={(e) => {
            if (e.target.files) {
              void handleFiles(e.target.files);
              e.target.value = '';
            }
          }}
        />
        <div className="flex items-start gap-3.5 min-w-0">
          <div className="w-10 h-10 rounded-lg bg-[#7667F8]/12 text-[#7667F8] dark:text-[#A99CFF] flex items-center justify-center shrink-0">
            <Upload className="w-5 h-5" />
          </div>
          <div className="space-y-0.5 min-w-0">
            <h2 className="font-display text-base font-semibold text-[#111827] dark:text-white">
              Add PDF or TXT files
            </h2>
            <p className="text-sm text-[#5B6478] dark:text-[#9CA3B5]">
              {isReadOnly
                ? 'Uploads are paused while storage is in read-only mode. Preview, search, and export remain available.'
                : `Drag and drop documents here or browse your device. Up to ${formatBytes(MAX_FILE_SIZE_BYTES)} per file. Works offline.`}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={isReadOnly || uploadStatus.state === 'working'}
          className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg bg-[#7667F8] text-white hover:bg-[#6556EC] transition-colors cursor-pointer whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
        >
          {uploadStatus.state === 'working' && <Loader2 className="w-4 h-4 animate-spin" />}
          {uploadStatus.state === 'working' ? 'Processing…' : 'Choose files'}
        </button>
      </section>

      {/* Upload & deletion feedback strip */}
      {uploadStatus.state !== 'idle' && (
        <div
          role={uploadStatus.state === 'error' ? 'alert' : 'status'}
          aria-live="polite"
          className={`rounded-xl border px-4 py-3 flex items-start sm:items-center justify-between gap-3 text-sm ${
            uploadStatus.state === 'error'
              ? 'bg-rose-50 border-rose-200 text-rose-900 dark:bg-rose-500/10 dark:border-rose-500/25 dark:text-rose-200'
              : uploadStatus.state === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-900 dark:bg-[#74DCC3]/10 dark:border-[#74DCC3]/25 dark:text-[#74DCC3]'
                : 'bg-[#F3F3FA] border-[#E5E7F0] text-[#111827] dark:bg-[#1E293B] dark:border-[#263248] dark:text-white'
          }`}
        >
          <div className="flex items-start sm:items-center gap-2.5 min-w-0">
            {uploadStatus.state === 'working' && (
              <Loader2 className="w-4 h-4 animate-spin text-[#7667F8] shrink-0 mt-0.5 sm:mt-0" />
            )}
            {uploadStatus.state === 'success' && (
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 sm:mt-0" />
            )}
            {uploadStatus.state === 'error' && (
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 sm:mt-0" />
            )}
            <span className="leading-snug break-words">{uploadStatus.message}</span>
          </div>
          {uploadStatus.state !== 'working' && (
            <button
              type="button"
              onClick={() => setUploadStatus({ state: 'idle', message: '' })}
              aria-label="Dismiss notice"
              className="p-1 opacity-70 hover:opacity-100 cursor-pointer shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      )}

      {/* Search, Filter & Sort Toolbar */}
      <div className="space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="relative flex-1 max-w-md">
            <Search className="w-4 h-4 text-[#5B6478] dark:text-[#9CA3B5] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              aria-label="Search documents"
              placeholder="Search titles and document text (offline)…"
              className="w-full pl-10 pr-9 py-2 text-sm rounded-lg border border-[#E5E7F0] dark:border-[#263248] bg-white dark:bg-[#182132] text-[#111827] dark:text-white placeholder:text-[#8A92A5] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#7667F8]/40"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-[#5B6478] hover:text-[#111827] dark:text-[#9CA3B5] dark:hover:text-white cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {categories.length > 1 && (
              <label className="inline-flex items-center gap-1.5 text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                <span className="sr-only">Filter by category</span>
                <select
                  aria-label="Filter by category"
                  value={activeCategory}
                  onChange={(e) => setCategoryFilter(e.target.value)}
                  className="text-xs rounded-lg border border-[#E5E7F0] dark:border-[#263248] bg-white dark:bg-[#182132] text-[#111827] dark:text-white px-2.5 py-2 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#7667F8]/40"
                >
                  <option value="all">All categories</option>
                  {categories.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <label className="inline-flex items-center gap-1.5 text-xs text-[#5B6478] dark:text-[#9CA3B5]">
              <ArrowUpDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span className="sr-only">Sort documents</span>
              <select
                aria-label="Sort documents"
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as SortOption)}
                className="text-xs rounded-lg border border-[#E5E7F0] dark:border-[#263248] bg-white dark:bg-[#182132] text-[#111827] dark:text-white px-2.5 py-2 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#7667F8]/40"
              >
                <option value="newest">
                  {searchQuery.trim() ? 'Relevance' : 'Newest first'}
                </option>
                <option value="oldest">Oldest first</option>
                <option value="title">Title (A–Z)</option>
                <option value="words">Most words</option>
                <option value="size">Largest file</option>
              </select>
            </label>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div
            role="tablist"
            aria-label="Filter documents"
            className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#ECECF4] dark:bg-[#1E293B] overflow-x-auto max-w-full"
          >
            {filters.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={filter === item.id}
                onClick={() => setFilter(item.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap tabular-nums ${
                  filter === item.id
                    ? 'bg-white dark:bg-[#111827] text-[#111827] dark:text-white shadow-xs'
                    : 'text-[#5B6478] dark:text-[#9CA3B5] hover:text-[#111827] dark:hover:text-white'
                }`}
              >
                {item.label} <span className="opacity-65">({item.count})</span>
              </button>
            ))}
          </div>

          <div className="flex items-center gap-3 text-xs text-[#5B6478] dark:text-[#9CA3B5]">
            <p className="tabular-nums">
              Showing {matches.length} {matches.length === 1 ? 'document' : 'documents'}
              {searchQuery.trim() ? ` matching “${searchQuery.trim()}”` : ''}
            </p>
            {hasActiveFilters && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setFilter('all');
                  setCategoryFilter('all');
                }}
                className="text-[#7667F8] dark:text-[#A99CFF] hover:underline cursor-pointer whitespace-nowrap"
              >
                Reset
              </button>
            )}
            {documents.every((d) => !d.isSample) && !isReadOnly && (
              <button
                type="button"
                onClick={onRestoreSampleWorkspace}
                className="text-[#7667F8] dark:text-[#A99CFF] hover:underline cursor-pointer whitespace-nowrap"
              >
                Load sample workspace
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Document list */}
      {matches.length === 0 ? (
        <div className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] py-14 px-6 text-center space-y-3">
          <FileText className="w-8 h-8 mx-auto text-[#A99CFF]" aria-hidden="true" />
          <div className="space-y-1">
            <h3 className="font-display text-base font-semibold text-[#111827] dark:text-white">
              {documents.length === 0 ? 'Your library is empty' : 'No matching documents'}
            </h3>
            <p className="text-sm text-[#5B6478] dark:text-[#9CA3B5] max-w-md mx-auto">
              {documents.length === 0
                ? 'Upload a PDF or TXT file to extract its text and make it searchable, or load the sample workspace.'
                : 'Try adjusting your keyword search, category, or active filter.'}
            </p>
          </div>
          {documents.length === 0 ? (
            <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
              <button
                type="button"
                disabled={isReadOnly}
                onClick={() => fileInputRef.current?.click()}
                className="px-4 py-2 text-sm font-medium rounded-lg bg-[#7667F8] text-white hover:bg-[#6556EC] transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Upload document
              </button>
              <button
                type="button"
                disabled={isReadOnly}
                onClick={onRestoreSampleWorkspace}
                className="px-4 py-2 text-sm font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] text-[#111827] dark:text-white hover:border-[#7667F8] transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Load sample workspace
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setFilter('all');
                setCategoryFilter('all');
              }}
              className="px-4 py-2 text-sm font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] hover:border-[#7667F8] transition-colors cursor-pointer"
            >
              Reset search &amp; filters
            </button>
          )}
        </div>
      ) : (
        <div className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] divide-y divide-[#EFEFF6] dark:divide-[#243044]">
          {matches.map(({ document: doc, snippet, pageNumber }) => {
            const linked = linkedSummaryByDocId.get(doc.id);
            const isConfirmingDelete = pendingDeleteId === doc.id;
            const impact = isConfirmingDelete
              ? analyzeDocumentImpact(doc.id, effectiveSnapshot)
              : null;
            const linkedParts: string[] = [];
            if (linked) {
              if (linked.conversations > 0) {
                linkedParts.push(
                  `${linked.conversations} ${linked.conversations === 1 ? 'chat' : 'chats'}`
                );
              }
              if (linked.quizzes > 0) {
                linkedParts.push(
                  `${linked.quizzes} ${linked.quizzes === 1 ? 'quiz' : 'quizzes'}`
                );
              }
              if (linked.insights > 0) {
                linkedParts.push(
                  `${linked.insights} ${linked.insights === 1 ? 'insight' : 'insights'}`
                );
              }
              if (linked.connections > 0) {
                linkedParts.push(
                  `${linked.connections} ${linked.connections === 1 ? 'connection' : 'connections'}`
                );
              }
            }

            return (
              <article
                key={doc.id}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && isConfirmingDelete) {
                    resetDeleteDialog();
                  }
                }}
                className="p-5 sm:p-6 space-y-4 hover:bg-[#FAFAFD] dark:hover:bg-[#1C273B]/60 transition-colors"
              >
                <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="space-y-1">
                      <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                        <span
                          className={
                            doc.isSample
                              ? 'text-[#7667F8] dark:text-[#A99CFF] font-medium'
                              : ''
                          }
                        >
                          {doc.isSample ? 'Sample' : 'Uploaded'}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{doc.fileType.toUpperCase()}</span>
                        <span aria-hidden="true">·</span>
                        <span>{doc.category}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">
                          {doc.pageCount} {doc.pageCount === 1 ? 'page' : 'pages'}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">
                          {doc.wordCount.toLocaleString()} words
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{formatBytes(doc.sizeBytes)}</span>
                        <span aria-hidden="true">·</span>
                        <span>{formatRelativeDate(doc.uploadedAt)}</span>
                        {doc.truncated && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-amber-700 dark:text-amber-300 font-medium inline-flex items-center gap-1">
                              <AlertTriangle className="w-3 h-3" aria-hidden="true" />
                              Partial extract
                            </span>
                          </>
                        )}
                      </p>
                      <button
                        type="button"
                        onClick={() => onPreviewDocument(doc, pageNumber ?? 1)}
                        className="text-left font-display text-[17px] font-bold text-[#111827] dark:text-white hover:text-[#7667F8] dark:hover:text-[#A99CFF] transition-colors cursor-pointer break-words"
                      >
                        {doc.title}
                      </button>
                      {linkedParts.length > 0 && (
                        <p className="text-[11px] text-[#5B6478] dark:text-[#9CA3B5] tabular-nums">
                          Referenced by {linkedParts.join(' · ')}
                        </p>
                      )}
                    </div>

                    <p className="text-sm text-[#4B5563] dark:text-[#CBD5E1] leading-relaxed max-w-3xl break-words">
                      {pageNumber ? (
                        <span className="font-mono text-xs text-[#7667F8] dark:text-[#A99CFF] mr-2">
                          Match on p. {pageNumber}:
                        </span>
                      ) : null}
                      {snippet}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0 lg:pt-1">
                    <button
                      type="button"
                      onClick={() => onPreviewDocument(doc, pageNumber ?? 1)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] text-[#111827] dark:text-white hover:border-[#7667F8] transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                      Preview
                    </button>
                    <button
                      type="button"
                      onClick={() => onAskAbout(doc)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] text-[#111827] dark:text-white hover:border-[#7667F8] transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <MessageSquare
                        className="w-3.5 h-3.5 text-[#7667F8] dark:text-[#A99CFF]"
                        aria-hidden="true"
                      />
                      Ask AI
                    </button>
                    <button
                      type="button"
                      onClick={() => onGenerateInsights(doc)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] text-[#111827] dark:text-white hover:border-[#7667F8] transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <Sparkles
                        className="w-3.5 h-3.5 text-[#7667F8] dark:text-[#A99CFF]"
                        aria-hidden="true"
                      />
                      Insights
                    </button>

                    <button
                      type="button"
                      disabled={isReadOnly}
                      aria-expanded={isConfirmingDelete}
                      aria-label={`Delete ${doc.title}`}
                      onClick={() =>
                        isConfirmingDelete ? resetDeleteDialog() : openDeleteDialog(doc.id)
                      }
                      className={`p-1.5 rounded-lg transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                        isConfirmingDelete
                          ? 'text-rose-600 dark:text-rose-300 bg-rose-50 dark:bg-rose-500/15'
                          : 'text-[#5B6478] hover:text-rose-600 dark:text-[#9CA3B5] dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-500/10'
                      }`}
                    >
                      <Trash2 className="w-4 h-4" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                {/* Inline deletion impact & detach/purge confirmation */}
                {isConfirmingDelete && impact && (
                  <div
                    role="region"
                    aria-label={`Delete confirmation for ${doc.title}`}
                    className="rounded-lg border border-rose-200 dark:border-rose-500/30 bg-rose-50/70 dark:bg-rose-500/10 p-4 space-y-3 text-xs text-[#111827] dark:text-white"
                  >
                    <div className="space-y-1">
                      <p className="font-semibold text-rose-900 dark:text-rose-200">
                        Remove “{doc.title}”?
                      </p>
                      <p className="text-[#4B5563] dark:text-[#CBD5E1] tabular-nums">
                        {impact.conversationCount > 0 ||
                        impact.quizCount > 0 ||
                        impact.singleDocInsightCount > 0 ||
                        impact.multiDocInsightCount > 0 ||
                        impact.connectionCount > 0
                          ? `Linked items: ${impact.conversationCount} ${impact.conversationCount === 1 ? 'chat' : 'chats'}, ${impact.quizCount} ${impact.quizCount === 1 ? 'quiz' : 'quizzes'} (${impact.completedQuizCount} completed), ${impact.singleDocInsightCount + impact.multiDocInsightCount} insights, ${impact.connectionCount} connections.`
                          : 'No linked conversations, quizzes, insights, or connections reference this document.'}
                      </p>
                    </div>

                    {(impact.conversationCount > 0 ||
                      impact.quizCount > 0 ||
                      impact.connectionCount > 0) && (
                      <div className="space-y-2">
                        <label className="flex items-start gap-2 cursor-pointer">
                          <input
                            type="radio"
                            name={`delete-mode-${doc.id}`}
                            checked={deleteMode === 'detach'}
                            onChange={() => {
                              setDeleteMode('detach');
                              setIncludeCompletedQuizzes(false);
                            }}
                            className="mt-0.5 accent-[#7667F8]"
                          />
                          <span>
                            <strong>Detach &amp; keep history (recommended)</strong> — preserves
                            conversations, historical citations, and all quizzes. Single-document
                            insights are removed.
                            {impact.connectionsDroppedOnDetach > 0
                              ? ` ${impact.connectionsDroppedOnDetach} connection${impact.connectionsDroppedOnDetach === 1 ? '' : 's'} with fewer than 2 remaining documents will be dropped.`
                              : ''}
                          </span>
                        </label>
                        <label className="flex items-start gap-2 cursor-pointer">
                          <input
                            type="radio"
                            name={`delete-mode-${doc.id}`}
                            checked={deleteMode === 'purge'}
                            onChange={() => setDeleteMode('purge')}
                            className="mt-0.5 accent-rose-600"
                          />
                          <span>
                            <strong>Purge linked data</strong> — deletes single-document chats,
                            linked insights, connections, and incomplete quizzes.
                          </span>
                        </label>

                        {deleteMode === 'purge' && impact.completedQuizCount > 0 && (
                          <label className="flex items-start gap-2 pl-6 cursor-pointer text-rose-900 dark:text-rose-200">
                            <input
                              type="checkbox"
                              checked={includeCompletedQuizzes}
                              onChange={(e) => setIncludeCompletedQuizzes(e.target.checked)}
                              className="mt-0.5 accent-rose-600"
                            />
                            <span>
                              Also delete {impact.completedQuizCount} completed{' '}
                              {impact.completedQuizCount === 1 ? 'quiz' : 'quizzes'} created only
                              from this document.
                            </span>
                          </label>
                        )}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <button
                        type="button"
                        disabled={isReadOnly}
                        onClick={() => handleConfirmDelete(doc)}
                        className="px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-rose-600 text-white hover:bg-rose-700 cursor-pointer disabled:opacity-40 whitespace-nowrap"
                      >
                        {deleteMode === 'purge' ? 'Delete & purge linked' : 'Remove document'}
                      </button>
                      <button
                        type="button"
                        onClick={resetDeleteDialog}
                        className="px-3 py-1.5 text-xs font-medium rounded-lg text-[#4B5563] dark:text-[#CBD5E1] hover:text-[#111827] dark:hover:text-white cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
};
