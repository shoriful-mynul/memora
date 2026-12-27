import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { DocumentPage, FileType, KnowledgeDocument } from '../types';
import { createId } from './storage';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export const MAX_FILE_SIZE_BYTES = 15 * 1024 * 1024; // 15 MB
const MAX_EXTRACTED_CHARS = 220_000;
const TXT_CHUNK_SIZE = 1_800;

function countWords(text: string): number {
  return text
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

function cleanTitleFromFilename(fileName: string): string {
  return fileName.replace(/\.(pdf|txt|md)$/i, '').replace(/[_-]+/g, ' ').trim() || fileName;
}

function detectFileType(file: File): FileType | null {
  const lower = file.name.toLowerCase();
  if (file.type === 'application/pdf' || lower.endsWith('.pdf')) return 'pdf';
  if (
    file.type === 'text/plain' ||
    file.type === 'text/markdown' ||
    lower.endsWith('.txt') ||
    lower.endsWith('.md')
  ) {
    return 'txt';
  }
  return null;
}

function chunkTextIntoPages(text: string): DocumentPage[] {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  const paragraphs = normalized.split(/\n{2,}/);
  const pages: DocumentPage[] = [];
  let buffer = '';

  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) continue;

    if (buffer.length > 0 && buffer.length + trimmed.length + 2 > TXT_CHUNK_SIZE) {
      pages.push({ pageNumber: pages.length + 1, text: buffer });
      buffer = '';
    }

    if (trimmed.length > TXT_CHUNK_SIZE) {
      for (let i = 0; i < trimmed.length; i += TXT_CHUNK_SIZE) {
        const slice = trimmed.slice(i, i + TXT_CHUNK_SIZE).trim();
        if (slice) {
          pages.push({ pageNumber: pages.length + 1, text: slice });
        }
      }
    } else {
      buffer = buffer ? `${buffer}\n\n${trimmed}` : trimmed;
    }
  }

  if (buffer.trim()) {
    pages.push({ pageNumber: pages.length + 1, text: buffer.trim() });
  }

  return pages;
}

async function extractPdfPages(
  file: File,
  onProgress?: (label: string, percent: number) => void
): Promise<{ pages: DocumentPage[]; truncated: boolean }> {
  onProgress?.('Loading PDF document', 10);
  const buffer = await file.arrayBuffer();

  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
  });

  const pdf = await loadingTask.promise;
  const totalPages = pdf.numPages;
  const pages: DocumentPage[] = [];
  let totalChars = 0;
  let truncated = false;

  try {
    for (let pageNum = 1; pageNum <= totalPages; pageNum += 1) {
      const percent = 15 + Math.round((pageNum / totalPages) * 80);
      onProgress?.(`Extracting page ${pageNum} of ${totalPages}`, percent);

      const page = await pdf.getPage(pageNum);
      const textContent = await page.getTextContent();

      const lines: string[] = [];
      let currentLine = '';
      let lastY: number | null = null;

      for (const item of textContent.items) {
        if (!('str' in item)) continue;
        const textItem = item as { str: string; transform?: number[]; hasEOL?: boolean };
        const y = textItem.transform ? textItem.transform[5] : null;

        if (lastY !== null && y !== null && Math.abs(y - lastY) > 6) {
          if (currentLine.trim()) lines.push(currentLine.trim());
          currentLine = textItem.str;
        } else {
          currentLine = currentLine ? `${currentLine} ${textItem.str}` : textItem.str;
        }
        if (textItem.hasEOL && currentLine.trim()) {
          lines.push(currentLine.trim());
          currentLine = '';
        }
        lastY = y;
      }

      if (currentLine.trim()) lines.push(currentLine.trim());
      const cleaned = lines
        .join('\n')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();

      if (cleaned) {
        if (totalChars + cleaned.length > MAX_EXTRACTED_CHARS) {
          const remaining = MAX_EXTRACTED_CHARS - totalChars;
          if (remaining > 200) {
            pages.push({ pageNumber: pageNum, text: cleaned.slice(0, remaining) });
          }
          truncated = true;
          break;
        }
        pages.push({ pageNumber: pageNum, text: cleaned });
        totalChars += cleaned.length;
      }
    }
  } finally {
    await loadingTask.destroy();
  }

  return { pages, truncated };
}

export async function extractDocumentFromFile(
  file: File,
  onProgress?: (label: string, percent: number) => void
): Promise<KnowledgeDocument> {
  const fileType = detectFileType(file);
  if (!fileType) {
    throw new Error('Unsupported file type. Please upload a PDF (.pdf) or text (.txt) file.');
  }

  if (file.size === 0) {
    throw new Error('This file is empty. Please choose a file with readable text.');
  }

  if (file.size > MAX_FILE_SIZE_BYTES) {
    throw new Error('This file exceeds the 15 MB limit. Please upload a smaller document.');
  }

  let pages: DocumentPage[] = [];
  let truncated = false;

  if (fileType === 'pdf') {
    const result = await extractPdfPages(file, onProgress);
    pages = result.pages;
    truncated = result.truncated;
  } else {
    onProgress?.('Reading text file', 40);
    const rawText = await file.text();
    const bounded = rawText.length > MAX_EXTRACTED_CHARS ? rawText.slice(0, MAX_EXTRACTED_CHARS) : rawText;
    truncated = rawText.length > MAX_EXTRACTED_CHARS;
    onProgress?.('Structuring sections', 80);
    pages = chunkTextIntoPages(bounded);
  }

  if (pages.length === 0) {
    throw new Error(
      fileType === 'pdf'
        ? 'No selectable text was found in this PDF. It may be scanned or image-only.'
        : 'No readable text content was found in this file.'
    );
  }

  const fullText = pages.map((p) => p.text).join('\n');
  const wordCount = countWords(fullText);
  const excerpt = fullText.replace(/\s+/g, ' ').trim().slice(0, 220);

  onProgress?.('Saving to library', 100);

  return {
    id: createId('doc'),
    title: cleanTitleFromFilename(file.name),
    fileName: file.name,
    fileType,
    sizeBytes: file.size,
    wordCount,
    pageCount: pages.length,
    pages,
    uploadedAt: new Date().toISOString(),
    isSample: false,
    category: fileType === 'pdf' ? 'Document' : 'Notes',
    excerpt,
    truncated,
  };
}
