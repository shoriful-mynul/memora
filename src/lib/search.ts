import type { KnowledgeDocument } from '../types';

export interface SearchMatch {
  document: KnowledgeDocument;
  score: number;
  pageNumber: number | null;
  snippet: string;
  titleMatch: boolean;
}

function makeSnippet(text: string, queryLower: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const idx = flat.toLowerCase().indexOf(queryLower);
  if (idx === -1) return flat.slice(0, 180);
  const start = Math.max(0, idx - 65);
  const end = Math.min(flat.length, idx + queryLower.length + 115);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < flat.length ? '…' : '';
  return `${prefix}${flat.slice(start, end).trim()}${suffix}`;
}

export function searchDocumentsLocally(
  documents: KnowledgeDocument[],
  query: string
): SearchMatch[] {
  const trimmed = query.trim();
  if (!trimmed) {
    return documents.map((document) => ({
      document,
      score: 0,
      pageNumber: null,
      snippet: document.excerpt,
      titleMatch: false,
    }));
  }

  const queryLower = trimmed.toLowerCase();
  const terms = queryLower.split(/\s+/).filter((t) => t.length > 1);
  const results: SearchMatch[] = [];

  for (const doc of documents) {
    let score = 0;
    const titleLower = doc.title.toLowerCase();
    const categoryLower = doc.category.toLowerCase();
    const titleMatch = titleLower.includes(queryLower) || terms.every((t) => titleLower.includes(t));

    if (titleLower.includes(queryLower)) score += 12;
    if (categoryLower.includes(queryLower)) score += 4;
    for (const term of terms) {
      if (titleLower.includes(term)) score += 5;
      if (categoryLower.includes(term)) score += 2;
    }

    let bestPage: number | null = null;
    let bestPageScore = 0;
    let bestSnippet = doc.excerpt;

    for (const page of doc.pages) {
      const pageLower = page.text.toLowerCase();
      let pageScore = 0;
      if (pageLower.includes(queryLower)) pageScore += 10;
      for (const term of terms) {
        let pos = 0;
        let hits = 0;
        while ((pos = pageLower.indexOf(term, pos)) !== -1 && hits < 10) {
          hits += 1;
          pos += term.length;
        }
        pageScore += hits * 2;
      }

      if (pageScore > bestPageScore) {
        bestPageScore = pageScore;
        bestPage = page.pageNumber;
        bestSnippet = makeSnippet(page.text, pageLower.includes(queryLower) ? queryLower : terms[0] || queryLower);
      }
    }

    score += bestPageScore;

    if (score > 0) {
      results.push({
        document: doc,
        score,
        pageNumber: bestPage,
        snippet: bestSnippet,
        titleMatch,
      });
    }
  }

  return results.sort((a, b) => b.score - a.score);
}

export function findMatchesInDocument(
  doc: KnowledgeDocument,
  query: string
): Array<{ pageNumber: number; snippet: string }> {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [];
  const matches: Array<{ pageNumber: number; snippet: string }> = [];
  for (const page of doc.pages) {
    if (page.text.toLowerCase().includes(trimmed)) {
      matches.push({
        pageNumber: page.pageNumber,
        snippet: makeSnippet(page.text, trimmed),
      });
    }
  }
  return matches;
}
