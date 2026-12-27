import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Check,
  FileText,
  History,
  Loader2,
  Plus,
  Send,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type {
  ChatConversation,
  ChatMessage,
  Citation,
  KnowledgeDocument,
  LearningMode,
  ResponseStyle,
} from '../types';
import { askKnowledgeChat, ApiError } from '../lib/api';
import { createId, formatRelativeDate } from '../lib/storage';
import { SAMPLE_QUESTIONS } from '../data/sampleWorkspace';
import { MarkdownRenderer } from './MarkdownRenderer';
import { ErrorBanner } from './ErrorBanner';

interface ChatViewProps {
  documents: KnowledgeDocument[];
  conversations: ChatConversation[];
  activeConversationId: string | null;
  selectedDocIds: string[];
  responseStyle: ResponseStyle;
  pendingPrompt: string | null;
  onConsumePendingPrompt: () => void;
  onSetActiveConversation: (id: string | null) => void;
  onSetSelectedDocIds: (ids: string[]) => void;
  onUpsertConversation: (conversation: ChatConversation) => void;
  onDeleteConversation: (id: string) => void;
  onOpenDocumentAtPage: (docId: string, pageNumber: number) => void;
  onOpenUpload: () => void;
}

const LEARNING_MODE_OPTIONS: Array<{
  id: LearningMode;
  label: string;
  hint: string;
}> = [
  { id: 'standard', label: 'Standard', hint: 'Balanced source-grounded answers' },
  {
    id: 'explain-simply',
    label: 'Explain Simply',
    hint: 'Beginner-friendly language with examples',
  },
  {
    id: 'socratic',
    label: 'Socratic Tutor',
    hint: 'Guides you with hints & questions before revealing the answer',
  },
  {
    id: 'exam-prep',
    label: 'Exam Prep',
    hint: 'Concise, structured exam-ready points',
  },
];

const LEARNING_MODE_LABEL: Record<LearningMode, string> = {
  standard: 'Standard',
  'explain-simply': 'Explain Simply',
  socratic: 'Socratic Tutor',
  'exam-prep': 'Exam Prep',
};

export const ChatView: React.FC<ChatViewProps> = ({
  documents,
  conversations,
  activeConversationId,
  selectedDocIds,
  responseStyle,
  pendingPrompt,
  onConsumePendingPrompt,
  onSetActiveConversation,
  onSetSelectedDocIds,
  onUpsertConversation,
  onDeleteConversation,
  onOpenDocumentAtPage,
  onOpenUpload,
}) => {
  const [input, setInput] = useState('');
  const [learningMode, setLearningMode] = useState<LearningMode>('standard');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeCitations, setActiveCitations] = useState<Citation[]>([]);
  const [activeCitationLabel, setActiveCitationLabel] = useState<string>('Sources');
  const [showHistoryMobile, setShowHistoryMobile] = useState(false);
  const [showSourcesMobile, setShowSourcesMobile] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  const activeConversation = useMemo(
    () => conversations.find((c) => c.id === activeConversationId) ?? null,
    [conversations, activeConversationId]
  );

  // Scoped documents default to all if none explicitly narrowed
  const effectiveDocs = useMemo(() => {
    if (selectedDocIds.length === 0) return documents;
    const filtered = documents.filter((d) => selectedDocIds.includes(d.id));
    return filtered.length > 0 ? filtered : documents;
  }, [documents, selectedDocIds]);

  // Keep citations panel synced to latest assistant message in active conversation
  useEffect(() => {
    if (!activeConversation) {
      setActiveCitations([]);
      return;
    }
    const lastAssistant = [...activeConversation.messages]
      .reverse()
      .find((m) => m.role === 'assistant' && m.citations && m.citations.length > 0);
    if (lastAssistant?.citations) {
      setActiveCitations(lastAssistant.citations);
      setActiveCitationLabel('Sources from latest answer');
    } else {
      setActiveCitations([]);
    }
  }, [activeConversation?.id, activeConversation?.messages.length]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [activeConversation?.messages.length, loading]);

  const sendQuestion = async (rawQuestion: string) => {
    const question = rawQuestion.trim();
    if (!question || loading) return;
    if (effectiveDocs.length === 0) {
      setError('Upload or select at least one document before asking a question.');
      return;
    }

    setError(null);
    setInput('');
    setLoading(true);

    const now = new Date().toISOString();
    const userMessage: ChatMessage = {
      id: createId('msg'),
      role: 'user',
      content: question,
      createdAt: now,
    };

    const baseConversation: ChatConversation = activeConversation
      ? {
          ...activeConversation,
          docIds: effectiveDocs.map((d) => d.id),
          messages: [...activeConversation.messages, userMessage],
          updatedAt: now,
        }
      : {
          id: createId('conv'),
          title: question.length > 64 ? `${question.slice(0, 61)}…` : question,
          docIds: effectiveDocs.map((d) => d.id),
          messages: [userMessage],
          createdAt: now,
          updatedAt: now,
        };

    onSetActiveConversation(baseConversation.id);
    onUpsertConversation(baseConversation);

    const historyForApi = baseConversation.messages
      .slice(0, -1)
      .filter((m) => !m.error)
      .slice(-8)
      .map((m) => ({ role: m.role, content: m.content }));

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const response = await askKnowledgeChat({
        question,
        documents: effectiveDocs,
        history: historyForApi,
        responseStyle,
        learningMode,
        signal: controller.signal,
      });

      const assistantMessage: ChatMessage = {
        id: createId('msg'),
        role: 'assistant',
        content: response.answer,
        createdAt: new Date().toISOString(),
        grounded: response.grounded,
        citations: response.citations,
        followUpSuggestions: response.followUpSuggestions,
        model: response.model,
        contextTruncated: response.contextTruncated,
        learningMode: learningMode !== 'standard' ? learningMode : undefined,
      };

      onUpsertConversation({
        ...baseConversation,
        messages: [...baseConversation.messages, assistantMessage],
        updatedAt: assistantMessage.createdAt,
      });

      setActiveCitations(response.citations);
      setActiveCitationLabel('Sources from latest answer');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'ABORTED') {
        setError('Request stopped.');
      } else {
        const message =
          err instanceof Error
            ? err.message
            : 'Memora AI is temporarily unavailable. Document previews and local search continue to work.';
        setError(message);
        const errMessage: ChatMessage = {
          id: createId('msg'),
          role: 'assistant',
          content: message,
          createdAt: new Date().toISOString(),
          error: message,
        };
        onUpsertConversation({
          ...baseConversation,
          messages: [...baseConversation.messages, errMessage],
          updatedAt: errMessage.createdAt,
        });
      }
    } finally {
      abortRef.current = null;
      setLoading(false);
    }
  };

  useEffect(() => {
    if (pendingPrompt && !loading && documents.length > 0) {
      const prompt = pendingPrompt;
      onConsumePendingPrompt();
      void sendQuestion(prompt);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingPrompt, documents.length]);

  const toggleDocScope = (docId: string) => {
    if (selectedDocIds.length === 0) {
      // Currently "all"; clicking one narrows to just that doc
      onSetSelectedDocIds([docId]);
      return;
    }
    if (selectedDocIds.includes(docId)) {
      const next = selectedDocIds.filter((id) => id !== docId);
      onSetSelectedDocIds(next);
    } else {
      onSetSelectedDocIds([...selectedDocIds, docId]);
    }
  };

  const handleNewChat = () => {
    abortRef.current?.abort();
    onSetActiveConversation(null);
    setActiveCitations([]);
    setError(null);
    setShowHistoryMobile(false);
  };

  const lastFollowUps = useMemo(() => {
    if (!activeConversation) return [];
    const last = [...activeConversation.messages].reverse().find((m) => m.role === 'assistant');
    return last?.followUpSuggestions ?? [];
  }, [activeConversation]);

  const hasSampleDocs = effectiveDocs.some((d) => d.isSample);

  return (
    <div className="h-[calc(100vh-8.5rem)] min-h-[560px] flex gap-4 relative animate-enter">
      {/* History Sidebar (desktop) */}
      <aside className="hidden xl:flex flex-col w-60 shrink-0 rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] overflow-hidden">
        <div className="p-3.5 border-b border-[#E5E7F0] dark:border-[#263248]">
          <button
            type="button"
            onClick={handleNewChat}
            className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 text-xs font-semibold rounded-lg bg-[#7667F8] text-white hover:bg-[#6556EC] transition-colors cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            New conversation
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {conversations.length === 0 ? (
            <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] p-3 leading-relaxed">
              Your conversation history will be saved here.
            </p>
          ) : (
            [...conversations]
              .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
              .map((conv) => (
                <div
                  key={conv.id}
                  className={`group flex items-start justify-between gap-1 rounded-lg px-2.5 py-2 transition-colors ${
                    conv.id === activeConversationId
                      ? 'bg-[#7667F8]/10 text-[#111827] dark:text-white'
                      : 'text-[#4B5563] dark:text-[#CBD5E1] hover:bg-[#F3F3FA] dark:hover:bg-[#232F46]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onSetActiveConversation(conv.id)}
                    className="min-w-0 flex-1 text-left cursor-pointer"
                  >
                    <p className="text-xs font-medium truncate">{conv.title}</p>
                    <p className="text-[11px] text-[#5B6478] dark:text-[#9CA3B5] mt-0.5 tabular-nums">
                      {formatRelativeDate(conv.updatedAt)}
                    </p>
                  </button>
                  <button
                    type="button"
                    onClick={() => onDeleteConversation(conv.id)}
                    aria-label={`Delete conversation ${conv.title}`}
                    className="opacity-0 group-hover:opacity-100 p-1 text-[#5B6478] hover:text-rose-600 dark:hover:text-rose-400 cursor-pointer transition-opacity"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))
          )}
        </div>
      </aside>

      {/* Main Chat Canvas */}
      <div className="flex-1 min-w-0 flex flex-col rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] overflow-hidden">
        {/* Scope toolbar */}
        <div className="px-4 py-3 border-b border-[#E5E7F0] dark:border-[#263248] bg-[#FAFAFD] dark:bg-[#141C2B] flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0 flex-1 flex-wrap">
            <span className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5] shrink-0">
              Scope:
            </span>
            <button
              type="button"
              onClick={() => onSetSelectedDocIds([])}
              className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                selectedDocIds.length === 0
                  ? 'bg-[#7667F8] text-white'
                  : 'bg-[#ECECF4] dark:bg-[#232F46] text-[#4B5563] dark:text-[#CBD5E1] hover:text-[#111827] dark:hover:text-white'
              }`}
            >
              All ({documents.length})
            </button>
            {documents.map((doc) => {
              const active = selectedDocIds.includes(doc.id);
              return (
                <button
                  key={doc.id}
                  type="button"
                  onClick={() => toggleDocScope(doc.id)}
                  title={doc.title}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer max-w-[180px] ${
                    active
                      ? 'bg-[#7667F8]/14 text-[#4C3FD9] dark:text-[#C4BAFF] border border-[#7667F8]/40'
                      : 'bg-[#ECECF4] dark:bg-[#232F46] text-[#4B5563] dark:text-[#CBD5E1] hover:text-[#111827] dark:hover:text-white border border-transparent'
                  }`}
                >
                  {active && <Check className="w-3 h-3 shrink-0" />}
                  <span className="truncate">{doc.title}</span>
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setShowHistoryMobile(true)}
              className="xl:hidden inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#E5E7F0] dark:border-[#263248] text-[#111827] dark:text-white cursor-pointer"
            >
              <History className="w-3.5 h-3.5" />
              History
            </button>
            <button
              type="button"
              onClick={() => setShowSourcesMobile(true)}
              className="lg:hidden inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#E5E7F0] dark:border-[#263248] text-[#111827] dark:text-white cursor-pointer tabular-nums"
            >
              <BookOpen className="w-3.5 h-3.5" />
              Sources ({activeCitations.length})
            </button>
          </div>
          {/* Learning Mode selector */}
          <div className="w-full pt-2 mt-1 border-t border-[#EFEFF6] dark:border-[#243044] flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Learning mode">
              <span className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5] mr-1">
                Mode:
              </span>
              {LEARNING_MODE_OPTIONS.map((opt) => {
                const active = learningMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={active}
                    title={opt.hint}
                    onClick={() => setLearningMode(opt.id)}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                      active
                        ? 'bg-[#7667F8] text-white'
                        : 'bg-[#ECECF4] dark:bg-[#232F46] text-[#4B5563] dark:text-[#CBD5E1] hover:text-[#111827] dark:hover:text-white'
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
            {learningMode !== 'standard' && (
              <span className="text-[11px] text-[#5B4CE6] dark:text-[#C4BAFF]">
                {LEARNING_MODE_OPTIONS.find((m) => m.id === learningMode)?.hint}
              </span>
            )}
          </div>
        </div>

        {/* Messages thread */}
        <div className="flex-1 overflow-y-auto px-5 sm:px-7 py-6 space-y-6">
          {documents.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center space-y-3 py-12">
              <FileText className="w-9 h-9 text-[#A99CFF]" />
              <div className="space-y-1">
                <h2 className="font-display text-lg font-bold text-[#111827] dark:text-white">
                  Upload a document to start chatting
                </h2>
                <p className="text-sm text-[#5B6478] dark:text-[#9CA3B5] max-w-md">
                  Every answer in Memora is grounded strictly in your uploaded PDF or TXT documents
                  with page citations.
                </p>
              </div>
              <button
                type="button"
                onClick={onOpenUpload}
                className="px-4 py-2 text-sm font-medium rounded-lg bg-[#7667F8] text-white hover:bg-[#6556EC] cursor-pointer"
              >
                Upload document
              </button>
            </div>
          ) : !activeConversation || activeConversation.messages.length === 0 ? (
            <div className="max-w-2xl mx-auto py-8 space-y-6">
              <div className="space-y-2">
                <p className="text-xs font-medium text-[#7667F8] dark:text-[#A99CFF]">
                  Grounded multi-document chat
                </p>
                <h2 className="font-display text-2xl font-bold text-[#111827] dark:text-white text-balance">
                  Ask across {effectiveDocs.length}{' '}
                  {effectiveDocs.length === 1 ? 'document' : 'documents'}
                </h2>
                <p className="text-sm text-[#5B6478] dark:text-[#9CA3B5] leading-relaxed">
                  Memora cites source documents and page numbers for every answer. If an answer is
                  not present in your documents, Memora tells you explicitly.
                </p>
              </div>

              <div className="space-y-2">
                <p className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5]">
                  {hasSampleDocs ? 'Example questions for this workspace' : 'Try asking'}
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {(hasSampleDocs
                    ? SAMPLE_QUESTIONS
                    : [
                        'What are the central arguments across my selected documents?',
                        'Compare the key recommendations between these sources.',
                        'List the most important concepts and where they appear.',
                        'Are there any tensions or differing viewpoints here?',
                      ]
                  ).map((q) => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => void sendQuestion(q)}
                      className="text-left p-3.5 rounded-xl border border-[#E5E7F0] dark:border-[#263248] hover:border-[#7667F8] bg-[#FAFAFD] dark:bg-[#141C2B] text-sm text-[#1F2937] dark:text-[#E5E7EB] leading-snug transition-colors cursor-pointer"
                    >
                      {q}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div className="max-w-3xl mx-auto space-y-6">
              {activeConversation.messages.map((msg) => (
                <div
                  key={msg.id}
                  className={msg.role === 'user' ? 'flex justify-end' : 'space-y-2.5'}
                >
                  {msg.role === 'user' ? (
                    <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-[#7667F8] text-white px-4 py-3 text-[15px] leading-relaxed">
                      {msg.content}
                    </div>
                  ) : msg.error ? (
                    <ErrorBanner title="Could not generate answer" message={msg.error} />
                  ) : (
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                        <span className="font-semibold text-[#111827] dark:text-white">
                          Memora
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>
                          {msg.grounded === false
                            ? 'Not found in selected sources'
                            : 'Grounded in sources'}
                        </span>
                        {msg.learningMode && msg.learningMode !== 'standard' && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-medium text-[#5B4CE6] dark:text-[#C4BAFF]">
                              {LEARNING_MODE_LABEL[msg.learningMode]}
                            </span>
                          </>
                        )}
                        {msg.citations && msg.citations.length > 0 && (
                          <>
                            <span aria-hidden="true">·</span>
                            <button
                              type="button"
                              onClick={() => {
                                setActiveCitations(msg.citations || []);
                                setActiveCitationLabel('Sources for selected answer');
                                setShowSourcesMobile(true);
                              }}
                              className="text-[#7667F8] dark:text-[#A99CFF] hover:underline cursor-pointer tabular-nums"
                            >
                              {msg.citations.length}{' '}
                              {msg.citations.length === 1 ? 'citation' : 'citations'}
                            </button>
                          </>
                        )}
                      </div>

                      {msg.grounded === false && (
                        <div className="inline-flex items-center gap-2 text-xs text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/25 rounded-lg px-3 py-1.5">
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                          The selected documents did not contain enough information to answer this
                          directly.
                        </div>
                      )}

                      <MarkdownRenderer content={msg.content} />

                      {msg.contextTruncated && (
                        <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                          Note: Long source documents were trimmed to the most relevant passages to
                          fit context limits.
                        </p>
                      )}

                      {msg.citations && msg.citations.length > 0 && (
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          {msg.citations.map((cit, i) => (
                            <button
                              key={`${cit.documentId}-${cit.pageNumber}-${i}`}
                              type="button"
                              onClick={() => onOpenDocumentAtPage(cit.documentId, cit.pageNumber)}
                              className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded-md bg-[#F3F3FA] dark:bg-[#232F46] text-[#1F2937] dark:text-[#E5E7EB] hover:bg-[#7667F8]/14 hover:text-[#4C3FD9] dark:hover:text-[#C4BAFF] transition-colors cursor-pointer max-w-xs"
                            >
                              <FileText className="w-3 h-3 shrink-0" />
                              <span className="truncate">{cit.documentTitle}</span>
                              <span className="font-mono text-[11px] opacity-75 shrink-0">
                                p.{cit.pageNumber}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}

              {loading && (
                <div className="flex items-center gap-2.5 text-sm text-[#5B6478] dark:text-[#9CA3B5]">
                  <Loader2 className="w-4 h-4 animate-spin text-[#7667F8]" />
                  <span>Reading selected documents and verifying citations…</span>
                </div>
              )}

              {!loading && lastFollowUps.length > 0 && (
                <div className="pt-2 space-y-2 border-t border-[#EFEFF6] dark:border-[#243044]">
                  <p className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5]">
                    Follow-up questions
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {lastFollowUps.map((fq) => (
                      <button
                        key={fq}
                        type="button"
                        onClick={() => void sendQuestion(fq)}
                        className="px-3 py-1.5 text-xs rounded-lg border border-[#E5E7F0] dark:border-[#263248] hover:border-[#7667F8] text-[#1F2937] dark:text-[#E5E7EB] text-left cursor-pointer transition-colors"
                      >
                        {fq}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div ref={messagesEndRef} />
            </div>
          )}
        </div>

        {/* Error strip above composer */}
        {error && !activeConversation?.messages.some((m) => m.error === error) && (
          <div className="px-4 pb-2">
            <ErrorBanner message={error} onDismiss={() => setError(null)} />
          </div>
        )}

        {/* Composer */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void sendQuestion(input);
          }}
          className="p-4 border-t border-[#E5E7F0] dark:border-[#263248] bg-[#FAFAFD] dark:bg-[#141C2B]"
        >
          <div className="flex items-end gap-2.5">
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void sendQuestion(input);
                }
              }}
              rows={2}
              maxLength={2000}
              disabled={documents.length === 0 || loading}
              placeholder={
                documents.length === 0
                  ? 'Upload a document first…'
                  : `Ask a question across ${effectiveDocs.length} ${effectiveDocs.length === 1 ? 'document' : 'documents'}…`
              }
              className="flex-1 resize-none rounded-xl border border-[#E5E7F0] dark:border-[#263248] bg-white dark:bg-[#182132] px-4 py-2.5 text-sm text-[#111827] dark:text-white placeholder:text-[#8A92A5] disabled:opacity-60"
            />
            {loading ? (
              <button
                type="button"
                onClick={() => abortRef.current?.abort()}
                className="h-[42px] px-4 rounded-xl border border-[#E5E7F0] dark:border-[#263248] bg-white dark:bg-[#182132] text-[#111827] dark:text-white hover:border-rose-500 inline-flex items-center gap-1.5 text-sm font-medium cursor-pointer shrink-0"
              >
                <Square className="w-3.5 h-3.5 fill-current" />
                Stop
              </button>
            ) : (
              <button
                type="submit"
                disabled={!input.trim() || documents.length === 0}
                className="h-[42px] px-4 rounded-xl bg-[#7667F8] text-white hover:bg-[#6556EC] inline-flex items-center gap-1.5 text-sm font-medium cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shrink-0 transition-colors"
              >
                <Send className="w-4 h-4" />
                Ask
              </button>
            )}
          </div>
          <p className="text-[11px] text-[#5B6478] dark:text-[#9CA3B5] mt-2 flex items-center justify-between gap-2">
            <span>Enter to send · Shift+Enter for a new line</span>
            <span className="font-mono tabular-nums">{input.length}/2000</span>
          </p>
        </form>
      </div>

      {/* Citations Panel (desktop) */}
      <aside className="hidden lg:flex flex-col w-72 shrink-0 rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] overflow-hidden">
        <div className="px-4 py-3.5 border-b border-[#E5E7F0] dark:border-[#263248]">
          <h3 className="font-display text-sm font-semibold text-[#111827] dark:text-white">
            Citation panel
          </h3>
          <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] mt-0.5">{activeCitationLabel}</p>
        </div>
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {activeCitations.length === 0 ? (
            <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] leading-relaxed">
              Source references, page numbers, and verbatim excerpts supporting each AI answer will
              appear here.
            </p>
          ) : (
            activeCitations.map((cit, i) => (
              <div
                key={`${cit.documentId}-${cit.pageNumber}-${i}`}
                className="pb-4 border-b border-[#EFEFF6] dark:border-[#243044] last:border-b-0 space-y-1.5"
              >
                <button
                  type="button"
                  onClick={() => onOpenDocumentAtPage(cit.documentId, cit.pageNumber)}
                  className="text-left text-xs font-semibold text-[#7667F8] dark:text-[#A99CFF] hover:underline cursor-pointer flex items-start gap-1.5"
                >
                  <FileText className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>
                    {cit.documentTitle} · p. {cit.pageNumber}
                  </span>
                </button>
                {cit.excerpt && (
                  <p className="text-xs text-[#1F2937] dark:text-[#E5E7EB] leading-relaxed italic">
                    “{cit.excerpt}”
                  </p>
                )}
                {cit.reason && (
                  <p className="text-[11px] text-[#5B6478] dark:text-[#9CA3B5] leading-relaxed">
                    {cit.reason}
                  </p>
                )}
              </div>
            ))
          )}
        </div>
      </aside>

      {/* Mobile History Drawer */}
      {showHistoryMobile && (
        <div
          className="fixed inset-0 z-50 xl:hidden bg-[#111827]/45 backdrop-blur-xs flex"
          onClick={() => setShowHistoryMobile(false)}
        >
          <div
            className="w-72 max-w-[85vw] bg-white dark:bg-[#182132] h-full flex flex-col p-4 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="font-display text-sm font-semibold">Conversations</h3>
              <button
                type="button"
                onClick={() => setShowHistoryMobile(false)}
                className="p-1.5 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <button
              type="button"
              onClick={handleNewChat}
              className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 text-xs font-semibold rounded-lg bg-[#7667F8] text-white cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              New conversation
            </button>
            <div className="flex-1 overflow-y-auto space-y-1">
              {conversations.map((conv) => (
                <button
                  key={conv.id}
                  type="button"
                  onClick={() => {
                    onSetActiveConversation(conv.id);
                    setShowHistoryMobile(false);
                  }}
                  className={`w-full text-left px-3 py-2 rounded-lg text-xs cursor-pointer ${
                    conv.id === activeConversationId
                      ? 'bg-[#7667F8]/10 text-[#111827] dark:text-white font-medium'
                      : 'text-[#5B6478] dark:text-[#9CA3B5]'
                  }`}
                >
                  <p className="truncate">{conv.title}</p>
                  <p className="text-[11px] opacity-75">{formatRelativeDate(conv.updatedAt)}</p>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Mobile Sources Drawer */}
      {showSourcesMobile && (
        <div
          className="fixed inset-0 z-50 lg:hidden bg-[#111827]/45 backdrop-blur-xs flex justify-end"
          onClick={() => setShowSourcesMobile(false)}
        >
          <div
            className="w-80 max-w-[90vw] bg-white dark:bg-[#182132] h-full flex flex-col p-4 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[#E5E7F0] dark:border-[#263248] pb-3">
              <h3 className="font-display text-sm font-semibold">Citations</h3>
              <button
                type="button"
                onClick={() => setShowSourcesMobile(false)}
                className="p-1.5 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto space-y-4">
              {activeCitations.length === 0 ? (
                <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                  No citations for this message yet.
                </p>
              ) : (
                activeCitations.map((cit, i) => (
                  <div key={i} className="space-y-1.5 pb-3 border-b border-[#EFEFF6] dark:border-[#243044]">
                    <button
                      type="button"
                      onClick={() => {
                        setShowSourcesMobile(false);
                        onOpenDocumentAtPage(cit.documentId, cit.pageNumber);
                      }}
                      className="text-left text-xs font-semibold text-[#7667F8] dark:text-[#A99CFF] cursor-pointer"
                    >
                      {cit.documentTitle} · p. {cit.pageNumber}
                    </button>
                    {cit.excerpt && <p className="text-xs italic opacity-90">“{cit.excerpt}”</p>}
                    {cit.reason && <p className="text-[11px] opacity-75">{cit.reason}</p>}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
