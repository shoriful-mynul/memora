import React from 'react';
import {
  ArrowUpRight,
  BookOpen,
  FileText,
  GraduationCap,
  MessageSquare,
  Network,
  Sparkles,
  Upload,
} from 'lucide-react';
import type {
  ChatConversation,
  DocumentInsights,
  KnowledgeDocument,
  NavSection,
  QuizRecord,
} from '../types';
import { formatRelativeDate } from '../lib/storage';
import { SAMPLE_QUESTIONS } from '../data/sampleWorkspace';

interface DashboardViewProps {
  documents: KnowledgeDocument[];
  conversations: ChatConversation[];
  insights: DocumentInsights[];
  quizzes: QuizRecord[];
  onNavigate: (section: NavSection) => void;
  onOpenUpload: () => void;
  onPreviewDocument: (doc: KnowledgeDocument) => void;
  onOpenConversation: (conversationId: string) => void;
  onAskPrompt: (prompt: string) => void;
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  documents,
  conversations,
  insights,
  quizzes,
  onNavigate,
  onOpenUpload,
  onPreviewDocument,
  onOpenConversation,
  onAskPrompt,
}) => {
  const uploadedCount = documents.filter((d) => !d.isSample).length;
  const sampleCount = documents.filter((d) => d.isSample).length;
  const totalPages = documents.reduce((sum, d) => sum + d.pageCount, 0);
  const totalWords = documents.reduce((sum, d) => sum + d.wordCount, 0);
  const completedQuizzes = quizzes.filter((q) => q.completed);
  const avgScore =
    completedQuizzes.length > 0
      ? Math.round(
          completedQuizzes.reduce((sum, q) => sum + (q.score / Math.max(1, q.questions.length)) * 100, 0) /
            completedQuizzes.length
        )
      : null;

  const recentDocs = [...documents]
    .sort((a, b) => new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime())
    .slice(0, 4);

  const recentConversations = [...conversations]
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
    .slice(0, 4);

  const latestInsight = [...insights].sort(
    (a, b) => new Date(b.generatedAt).getTime() - new Date(a.generatedAt).getTime()
  )[0];

  const hasSampleOnly = documents.length > 0 && uploadedCount === 0;

  return (
    <div className="space-y-8 animate-enter">
      {/* Header introduction */}
      <section className="flex flex-col lg:flex-row lg:items-end justify-between gap-6 pb-6 border-b border-[#E5E7F0] dark:border-[#263248]">
        <div className="space-y-2 max-w-2xl">
          <p className="text-sm font-medium text-[#7667F8] dark:text-[#A99CFF]">
            Remember more. Understand better.
          </p>
          <h1 className="font-display text-3xl sm:text-[34px] font-bold tracking-tight text-[#111827] dark:text-white leading-[1.18] text-balance">
            Your personal knowledge workspace
          </h1>
          <p className="text-[15px] text-[#5B6478] dark:text-[#9CA3B5] leading-relaxed">
            {hasSampleOnly
              ? 'You are exploring the sample workspace. Upload your own PDF or TXT files anytime, or test AI Chat, Connections, Insights, and Quiz right away.'
              : documents.length === 0
                ? 'Upload PDF or TXT documents to start asking grounded questions, discovering connections, and generating quizzes.'
                : 'Search across your library, synthesize answers with page citations, and uncover ideas linking your documents.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={() => onNavigate('chat')}
            className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] bg-white dark:bg-[#182132] text-[#111827] dark:text-white hover:border-[#7667F8] transition-colors cursor-pointer whitespace-nowrap"
          >
            <MessageSquare className="w-4 h-4 text-[#7667F8] dark:text-[#A99CFF]" />
            Ask AI Chat
          </button>
          <button
            type="button"
            onClick={onOpenUpload}
            className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg bg-[#7667F8] text-white hover:bg-[#6556EC] transition-colors cursor-pointer whitespace-nowrap"
          >
            <Upload className="w-4 h-4" />
            Upload document
          </button>
        </div>
      </section>

      {/* 4-column tabular KPI row */}
      <section
        aria-label="Workspace overview"
        className="grid grid-cols-2 lg:grid-cols-4 gap-4"
      >
        <div className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-5 space-y-1.5">
          <p className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5]">Total documents</p>
          <p className="font-display text-3xl font-bold text-[#111827] dark:text-white tabular-nums">
            {documents.length}
          </p>
          <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] tabular-nums">
            {uploadedCount} uploaded · {sampleCount} sample
          </p>
        </div>

        <div className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-5 space-y-1.5">
          <p className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5]">Indexed content</p>
          <p className="font-display text-3xl font-bold text-[#111827] dark:text-white tabular-nums">
            {totalPages}
          </p>
          <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] tabular-nums">
            pages · {totalWords.toLocaleString()} words
          </p>
        </div>

        <div className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-5 space-y-1.5">
          <p className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5]">Conversations</p>
          <p className="font-display text-3xl font-bold text-[#111827] dark:text-white tabular-nums">
            {conversations.length}
          </p>
          <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] tabular-nums">
            {insights.length} saved insights
          </p>
        </div>

        <div className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-5 space-y-1.5">
          <p className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5]">Quiz performance</p>
          <p className="font-display text-3xl font-bold text-[#111827] dark:text-white tabular-nums">
            {avgScore !== null ? `${avgScore}%` : '—'}
          </p>
          <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] tabular-nums">
            {completedQuizzes.length} completed {completedQuizzes.length === 1 ? 'quiz' : 'quizzes'}
          </p>
        </div>
      </section>

      {/* Quick Actions */}
      <section className="space-y-3">
        <h2 className="font-display text-base font-semibold text-[#111827] dark:text-white">
          Quick actions
        </h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <button
            type="button"
            onClick={onOpenUpload}
            className="group text-left rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-4 hover:border-[#7667F8] transition-colors cursor-pointer space-y-2"
          >
            <div className="flex items-center justify-between">
              <Upload className="w-4.5 h-4.5 text-[#7667F8] dark:text-[#A99CFF]" />
              <ArrowUpRight className="w-4 h-4 text-[#8A92A5] group-hover:text-[#7667F8] transition-colors" />
            </div>
            <div>
              <p className="text-sm font-semibold text-[#111827] dark:text-white">Add sources</p>
              <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] mt-0.5">
                Import PDF or TXT files
              </p>
            </div>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('connections')}
            className="group text-left rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-4 hover:border-[#7667F8] transition-colors cursor-pointer space-y-2"
          >
            <div className="flex items-center justify-between">
              <Network className="w-4.5 h-4.5 text-[#7667F8] dark:text-[#A99CFF]" />
              <ArrowUpRight className="w-4 h-4 text-[#8A92A5] group-hover:text-[#7667F8] transition-colors" />
            </div>
            <div>
              <p className="text-sm font-semibold text-[#111827] dark:text-white">Map connections</p>
              <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] mt-0.5">
                Find themes and tensions
              </p>
            </div>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('insights')}
            className="group text-left rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-4 hover:border-[#7667F8] transition-colors cursor-pointer space-y-2"
          >
            <div className="flex items-center justify-between">
              <Sparkles className="w-4.5 h-4.5 text-[#7667F8] dark:text-[#A99CFF]" />
              <ArrowUpRight className="w-4 h-4 text-[#8A92A5] group-hover:text-[#7667F8] transition-colors" />
            </div>
            <div>
              <p className="text-sm font-semibold text-[#111827] dark:text-white">Generate insights</p>
              <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] mt-0.5">
                Summaries and key terms
              </p>
            </div>
          </button>

          <button
            type="button"
            onClick={() => onNavigate('quiz')}
            className="group text-left rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-4 hover:border-[#7667F8] transition-colors cursor-pointer space-y-2"
          >
            <div className="flex items-center justify-between">
              <GraduationCap className="w-4.5 h-4.5 text-[#7667F8] dark:text-[#A99CFF]" />
              <ArrowUpRight className="w-4 h-4 text-[#8A92A5] group-hover:text-[#7667F8] transition-colors" />
            </div>
            <div>
              <p className="text-sm font-semibold text-[#111827] dark:text-white">Test retention</p>
              <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] mt-0.5">
                Create a grounded quiz
              </p>
            </div>
          </button>
        </div>
      </section>

      {/* Main two-column grid: Recent Documents + Recent Conversations */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section className="lg:col-span-7 rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-6 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-display text-base font-semibold text-[#111827] dark:text-white">
              Recent documents
            </h2>
            <button
              type="button"
              onClick={() => onNavigate('library')}
              className="text-xs font-medium text-[#7667F8] dark:text-[#A99CFF] hover:underline cursor-pointer whitespace-nowrap"
            >
              View library
            </button>
          </div>

          {recentDocs.length === 0 ? (
            <div className="py-8 text-center space-y-3">
              <BookOpen className="w-8 h-8 mx-auto text-[#A99CFF]" />
              <p className="text-sm text-[#5B6478] dark:text-[#9CA3B5]">
                No documents in your library yet.
              </p>
              <button
                type="button"
                onClick={onOpenUpload}
                className="px-4 py-2 text-sm font-medium rounded-lg bg-[#7667F8] text-white hover:bg-[#6556EC] transition-colors cursor-pointer"
              >
                Upload first document
              </button>
            </div>
          ) : (
            <div className="divide-y divide-[#EFEFF6] dark:divide-[#243044]">
              {recentDocs.map((doc) => (
                <button
                  key={doc.id}
                  type="button"
                  onClick={() => onPreviewDocument(doc)}
                  className="w-full py-3.5 first:pt-1 last:pb-0 text-left flex items-start gap-3.5 hover:opacity-80 transition-opacity cursor-pointer"
                >
                  <div className="w-9 h-9 rounded-lg bg-[#F3F3FA] dark:bg-[#232F46] text-[#7667F8] dark:text-[#A99CFF] flex items-center justify-center shrink-0 mt-0.5">
                    <FileText className="w-4 h-4" />
                  </div>
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="text-sm font-semibold text-[#111827] dark:text-white truncate">
                      {doc.title}
                    </p>
                    <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] flex flex-wrap items-center gap-1.5">
                      <span>{doc.isSample ? 'Sample' : 'Uploaded'}</span>
                      <span aria-hidden="true">·</span>
                      <span>{doc.fileType.toUpperCase()}</span>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">{doc.pageCount} pages</span>
                      <span aria-hidden="true">·</span>
                      <span>{doc.category}</span>
                      <span aria-hidden="true">·</span>
                      <span>{formatRelativeDate(doc.uploadedAt)}</span>
                    </p>
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>

        <section className="lg:col-span-5 rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-6 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-display text-base font-semibold text-[#111827] dark:text-white">
              {recentConversations.length > 0 ? 'Recent conversations' : 'Suggested questions'}
            </h2>
            <button
              type="button"
              onClick={() => onNavigate('chat')}
              className="text-xs font-medium text-[#7667F8] dark:text-[#A99CFF] hover:underline cursor-pointer whitespace-nowrap"
            >
              Open chat
            </button>
          </div>

          {recentConversations.length > 0 ? (
            <div className="divide-y divide-[#EFEFF6] dark:divide-[#243044]">
              {recentConversations.map((conv) => (
                <button
                  key={conv.id}
                  type="button"
                  onClick={() => onOpenConversation(conv.id)}
                  className="w-full py-3.5 first:pt-1 last:pb-0 text-left space-y-1 hover:opacity-80 transition-opacity cursor-pointer"
                >
                  <p className="text-sm font-medium text-[#111827] dark:text-white truncate">
                    {conv.title}
                  </p>
                  <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] tabular-nums">
                    {conv.messages.length} messages · {formatRelativeDate(conv.updatedAt)}
                  </p>
                </button>
              ))}
            </div>
          ) : (
            <div className="divide-y divide-[#EFEFF6] dark:divide-[#243044]">
              {(documents.length > 0 ? SAMPLE_QUESTIONS.slice(0, 3) : [
                'Summarize the main arguments across my uploaded documents.',
                'What concepts appear in more than one document?',
              ]).map((question) => (
                <button
                  key={question}
                  type="button"
                  disabled={documents.length === 0}
                  onClick={() => onAskPrompt(question)}
                  className="w-full py-3 first:pt-1 last:pb-0 text-left text-sm text-[#1F2937] dark:text-[#E5E7EB] hover:text-[#7667F8] dark:hover:text-[#A99CFF] transition-colors flex items-start justify-between gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <span className="leading-snug">{question}</span>
                  <ArrowUpRight className="w-4 h-4 shrink-0 text-[#8A92A5] mt-0.5" />
                </button>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Latest Knowledge Insight */}
      <section className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-semibold text-[#111827] dark:text-white">
              Knowledge insights
            </h2>
            {latestInsight && (
              <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] mt-0.5">
                Generated with Gemini · {latestInsight.targetTitle} ·{' '}
                {formatRelativeDate(latestInsight.generatedAt)}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={() => onNavigate('insights')}
            className="text-xs font-medium text-[#7667F8] dark:text-[#A99CFF] hover:underline cursor-pointer whitespace-nowrap"
          >
            {latestInsight ? 'Explore all insights' : 'Generate insights'}
          </button>
        </div>

        {latestInsight ? (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 pt-1">
            <div className="lg:col-span-7 space-y-2">
              <p className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5]">Summary</p>
              <p className="text-sm leading-relaxed text-[#1F2937] dark:text-[#E5E7EB]">
                {latestInsight.summary}
              </p>
            </div>
            <div className="lg:col-span-5 space-y-2">
              <p className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5]">
                Top takeaways
              </p>
              <ul className="space-y-1.5 text-sm text-[#1F2937] dark:text-[#E5E7EB] list-disc pl-4">
                {latestInsight.keyTakeaways.slice(0, 3).map((item, i) => (
                  <li key={i} className="leading-snug">
                    {item}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        ) : (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pt-1">
            <p className="text-sm text-[#5B6478] dark:text-[#9CA3B5] max-w-xl leading-relaxed">
              Generate real AI-powered summaries, key concepts, actionable takeaways, and glossaries
              grounded in your documents. Results are saved here automatically.
            </p>
            <button
              type="button"
              onClick={() => onNavigate('insights')}
              disabled={documents.length === 0}
              className="px-4 py-2 text-sm font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] hover:border-[#7667F8] text-[#111827] dark:text-white transition-colors cursor-pointer whitespace-nowrap disabled:opacity-40"
            >
              Open AI Insights
            </button>
          </div>
        )}
      </section>
    </div>
  );
};
