import React from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

interface MarkdownRendererProps {
  content: string;
  className?: string;
}

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = ({ content, className = '' }) => {
  return (
    <div
      className={`text-[15px] leading-[1.68] text-[#1F2937] dark:text-[#E5E7EB] space-y-3 break-words ${className}`}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          p: ({ children }) => <p className="leading-[1.68]">{children}</p>,
          ul: ({ children }) => <ul className="list-disc pl-5 space-y-1.5">{children}</ul>,
          ol: ({ children }) => <ol className="list-decimal pl-5 space-y-1.5">{children}</ol>,
          li: ({ children }) => <li className="leading-[1.6]">{children}</li>,
          h1: ({ children }) => (
            <h3 className="font-display text-lg font-bold text-[#111827] dark:text-white pt-1">
              {children}
            </h3>
          ),
          h2: ({ children }) => (
            <h3 className="font-display text-base font-bold text-[#111827] dark:text-white pt-1">
              {children}
            </h3>
          ),
          h3: ({ children }) => (
            <h4 className="font-display text-[15px] font-semibold text-[#111827] dark:text-white pt-1">
              {children}
            </h4>
          ),
          strong: ({ children }) => (
            <strong className="font-semibold text-[#111827] dark:text-white">{children}</strong>
          ),
          code: ({ children }) => (
            <code className="font-mono text-[13px] px-1.5 py-0.5 rounded bg-[#EFEFF8] dark:bg-[#232F46] text-[#4C3FD9] dark:text-[#C4BAFF]">
              {children}
            </code>
          ),
          blockquote: ({ children }) => (
            <blockquote className="pl-3.5 py-1 border border-[#E5E7F0] dark:border-[#263248] rounded-lg bg-[#F7F7FB] dark:bg-[#111827]/60 text-[#4B5563] dark:text-[#CBD5E1]">
              {children}
            </blockquote>
          ),
          a: ({ href, children }) => {
            const safeHref =
              href && (href.startsWith('https://') || href.startsWith('http://')) ? href : undefined;
            if (!safeHref) return <span>{children}</span>;
            return (
              <a
                href={safeHref}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[#7667F8] dark:text-[#A99CFF] underline underline-offset-2 hover:opacity-80"
              >
                {children}
              </a>
            );
          },
          table: ({ children }) => (
            <div className="overflow-x-auto my-2">
              <table className="w-full text-sm border-collapse border border-[#E5E7F0] dark:border-[#263248]">
                {children}
              </table>
            </div>
          ),
          th: ({ children }) => (
            <th className="text-left font-semibold px-3 py-2 bg-[#F3F3FA] dark:bg-[#1E293B] border border-[#E5E7F0] dark:border-[#263248]">
              {children}
            </th>
          ),
          td: ({ children }) => (
            <td className="px-3 py-2 border border-[#E5E7F0] dark:border-[#263248]">{children}</td>
          ),
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
};
