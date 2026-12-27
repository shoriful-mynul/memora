import React, { useRef, useState } from 'react';
import { CheckCircle2, FileText, Loader2, Upload, X, AlertCircle } from 'lucide-react';
import { extractDocumentFromFile, MAX_FILE_SIZE_BYTES } from '../lib/fileExtractor';
import { formatBytes } from '../lib/storage';
import type { KnowledgeDocument } from '../types';

interface UploadItemState {
  id: string;
  fileName: string;
  sizeBytes: number;
  status: 'extracting' | 'done' | 'error';
  stage: string;
  progress: number;
  error?: string;
}

interface DocumentUploadModalProps {
  open: boolean;
  onClose: () => void;
  onDocumentsAdded: (docs: KnowledgeDocument[]) => void;
}

export const DocumentUploadModal: React.FC<DocumentUploadModalProps> = ({
  open,
  onClose,
  onDocumentsAdded,
}) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [items, setItems] = useState<UploadItemState[]>([]);
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  const processFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0 || busy) return;

    setBusy(true);
    const added: KnowledgeDocument[] = [];

    for (const file of files) {
      const itemId = `${file.name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setItems((prev) => [
        {
          id: itemId,
          fileName: file.name,
          sizeBytes: file.size,
          status: 'extracting',
          stage: 'Preparing file',
          progress: 5,
        },
        ...prev,
      ]);

      try {
        const doc = await extractDocumentFromFile(file, (label, percent) => {
          setItems((prev) =>
            prev.map((entry) =>
              entry.id === itemId ? { ...entry, stage: label, progress: percent } : entry
            )
          );
        });
        added.push(doc);
        setItems((prev) =>
          prev.map((entry) =>
            entry.id === itemId
              ? {
                  ...entry,
                  status: 'done',
                  progress: 100,
                  stage: doc.truncated
                    ? `Extracted ${doc.pageCount} pages (size limit applied)`
                    : `Extracted ${doc.pageCount} ${doc.pageCount === 1 ? 'page' : 'pages'} · ${doc.wordCount.toLocaleString()} words`,
                }
              : entry
          )
        );
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Unable to extract text from this file.';
        setItems((prev) =>
          prev.map((entry) =>
            entry.id === itemId
              ? { ...entry, status: 'error', stage: 'Failed', progress: 0, error: message }
              : entry
          )
        );
      }
    }

    if (added.length > 0) {
      onDocumentsAdded(added);
    }
    setBusy(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      void processFiles(e.dataTransfer.files);
    }
  };

  const handleClose = () => {
    if (busy) return;
    setItems([]);
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#111827]/50 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="upload-modal-title"
      onClick={handleClose}
    >
      <div
        className="w-full max-w-xl rounded-2xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-6 sm:p-7 space-y-5 animate-enter"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <h2
              id="upload-modal-title"
              className="font-display text-xl font-bold text-[#111827] dark:text-white"
            >
              Upload documents
            </h2>
            <p className="text-sm text-[#5B6478] dark:text-[#9CA3B5]">
              Add PDF or TXT files. Text is extracted directly in your browser and saved locally.
            </p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            disabled={busy}
            aria-label="Close upload dialog"
            className="p-2 rounded-lg text-[#5B6478] hover:text-[#111827] dark:text-[#9CA3B5] dark:hover:text-white hover:bg-[#F3F3FA] dark:hover:bg-[#232F46] transition-colors cursor-pointer disabled:opacity-40"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
          onClick={() => !busy && inputRef.current?.click()}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if ((e.key === 'Enter' || e.key === ' ') && !busy) {
              e.preventDefault();
              inputRef.current?.click();
            }
          }}
          className={`rounded-xl border border-dashed px-6 py-10 text-center transition-colors cursor-pointer ${
            dragging
              ? 'border-[#7667F8] bg-[#7667F8]/8'
              : 'border-[#CBD0E1] dark:border-[#334155] bg-[#F7F7FB] dark:bg-[#111827]/60 hover:border-[#7667F8]/70'
          }`}
        >
          <input
            ref={inputRef}
            type="file"
            accept=".pdf,.txt,.md,application/pdf,text/plain"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files) {
                void processFiles(e.target.files);
                e.target.value = '';
              }
            }}
          />
          <div className="mx-auto w-11 h-11 rounded-xl bg-[#7667F8]/12 text-[#7667F8] dark:text-[#A99CFF] flex items-center justify-center mb-3">
            <Upload className="w-5 h-5" />
          </div>
          <p className="text-sm font-semibold text-[#111827] dark:text-white">
            Drop PDF or TXT files here, or click to browse
          </p>
          <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] mt-1.5">
            Supports PDF and TXT · Up to {formatBytes(MAX_FILE_SIZE_BYTES)} per file
          </p>
        </div>

        {items.length > 0 && (
          <div className="space-y-2.5 max-h-56 overflow-y-auto pr-1">
            {items.map((item) => (
              <div
                key={item.id}
                className="flex items-start gap-3 py-2.5 border-b border-[#EFEFF6] dark:border-[#243044] last:border-b-0"
              >
                <div className="mt-0.5 shrink-0">
                  {item.status === 'extracting' && (
                    <Loader2 className="w-4 h-4 text-[#7667F8] animate-spin" />
                  )}
                  {item.status === 'done' && (
                    <CheckCircle2 className="w-4 h-4 text-[#16A34A] dark:text-[#74DCC3]" />
                  )}
                  {item.status === 'error' && (
                    <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400" />
                  )}
                </div>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-medium text-[#111827] dark:text-white truncate flex items-center gap-1.5">
                      <FileText className="w-3.5 h-3.5 shrink-0 text-[#5B6478] dark:text-[#9CA3B5]" />
                      <span className="truncate">{item.fileName}</span>
                    </p>
                    <span className="text-xs text-[#5B6478] dark:text-[#9CA3B5] font-mono tabular-nums shrink-0">
                      {formatBytes(item.sizeBytes)}
                    </span>
                  </div>
                  <p
                    className={`text-xs ${
                      item.status === 'error'
                        ? 'text-rose-600 dark:text-rose-400'
                        : 'text-[#5B6478] dark:text-[#9CA3B5]'
                    }`}
                  >
                    {item.error || item.stage}
                  </p>
                  {item.status === 'extracting' && (
                    <div className="h-1 w-full rounded-full bg-[#E5E7F0] dark:bg-[#263248] overflow-hidden">
                      <div
                        className="h-full bg-[#7667F8] transition-all duration-150"
                        style={{ width: `${item.progress}%` }}
                      />
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="flex items-center justify-end gap-3 pt-1">
          <button
            type="button"
            onClick={handleClose}
            disabled={busy}
            className="px-4 py-2 text-sm font-medium rounded-lg border border-[#E5E7F0] dark:border-[#263248] text-[#111827] dark:text-white hover:bg-[#F3F3FA] dark:hover:bg-[#232F46] transition-colors cursor-pointer disabled:opacity-40 whitespace-nowrap"
          >
            {items.some((i) => i.status === 'done') ? 'Done' : 'Cancel'}
          </button>
        </div>
      </div>
    </div>
  );
};
