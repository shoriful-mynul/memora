import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyGeminiError,
  generateStructuredJson,
  redactSensitiveValues,
  runWithDedupe,
  validateServerConfig,
} from './server/gemini.ts';
import {
  buildBoundedContext,
  buildChatLearningModeInstruction,
  buildDocumentsFingerprint,
  chatRequestSchema,
  connectionsRequestSchema,
  CONTEXT_LIMITS,
  dedupeCitations,
  dedupeDocuments,
  flashcardsRequestSchema,
  insightsRequestSchema,
  quizRequestSchema,
  sanitizeFlashcards,
  sanitizeQuizQuestions,
  sanitizeTheoryEvaluation,
  sanitizeTheoryQuestions,
  theoryEvaluateRequestSchema,
  theoryQuestionsRequestSchema,
} from './server/validation.ts';
import {
  buildDifficultyGuidance,
  dedupeQuizQuestions,
  normalizeQuizDifficulty,
  planQuizBatches,
} from './src/lib/quizBatch.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

const app = express();

app.disable('x-powered-by');
app.use(express.json({ limit: '4mb' }));

// Security headers for API and HTML responses
app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

function sendValidationError(res: Response, issues: Array<{ path: PropertyKey[]; message: string }>) {
  const first = issues[0];
  res.status(400).json({
    error: {
      code: 'VALIDATION_ERROR',
      message: first?.message || 'Invalid request payload.',
      details: issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    },
  });
}

function sendAiError(res: Response, err: unknown) {
  const classified = classifyGeminiError(err);
  res.status(classified.status).json({
    error: {
      code: classified.code,
      message: redactSensitiveValues(classified.message),
      retryable: classified.retryable,
    },
  });
}

// Health check endpoint (always works even if Gemini is unavailable; never exposes secrets)
app.get('/api/health', (_req: Request, res: Response) => {
  const config = validateServerConfig();
  res.json({
    status: 'ok',
    aiConfigured: config.apiKeyConfigured,
    model: config.model.model,
    modelSource: config.model.source,
    modelConfigValid: config.model.valid,
    configWarning: config.model.warning ?? undefined,
    timestamp: new Date().toISOString(),
    limits: CONTEXT_LIMITS,
  });
});

// Grounded multi-document chat
app.post('/api/chat', async (req: Request, res: Response) => {
  const parsed = chatRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    sendValidationError(res, parsed.error.issues);
    return;
  }

  const { question, documents: rawDocuments, history, responseStyle, learningMode } = parsed.data;
  const documents = dedupeDocuments(rawDocuments);
  if (documents.length === 0) {
    sendValidationError(res, [{ path: ['documents'], message: 'Selected documents contain no readable text.' }]);
    return;
  }
  const bounded = buildBoundedContext(documents, question);

  const styleGuidance =
    responseStyle === 'concise'
      ? 'Keep the answer crisp, focused, and easy to scan (2 to 4 short sentences or concise bullets).'
      : responseStyle === 'detailed'
        ? 'Provide a thorough, well-structured explanation with clear headings or bullet points and nuanced comparisons across documents.'
        : 'Provide a clear, balanced, well-structured answer that synthesizes relevant details accurately without unnecessary fluff.';

  const learningModeGuidance = buildChatLearningModeInstruction(learningMode);

  const historyText =
    history.length > 0
      ? history
          .map((m) => `${m.role === 'user' ? 'User' : 'Memora'}: ${m.content.slice(0, 1200)}`)
          .join('\n')
      : 'None';

  const systemInstruction = [
    'You are Memora, a personal knowledge intelligence system.',
    'Answer ONLY using facts present in the provided source documents.',
    'NEVER invent information, cite documents that are not provided, or use outside knowledge to fill gaps.',
    'If the answer is not available in the provided documents, set "grounded" to false and explicitly state in "answer" that the provided documents do not contain enough information to answer the question, optionally noting what related topics are present.',
    'When grounded is true, cite exact document IDs, document titles, page numbers, and short verbatim excerpts in the "citations" array, and reference sources naturally in the answer text using [Document Title, p. X].',
    styleGuidance,
    learningModeGuidance,
  ]
    .filter(Boolean)
    .join(' ');

  const input = [
    '=== SOURCE DOCUMENTS ===',
    bounded.contextText,
    '=== RECENT CONVERSATION ===',
    historyText,
    '=== CURRENT QUESTION ===',
    question,
  ].join('\n\n');

  const schema = {
    type: 'object',
    properties: {
      answer: {
        type: 'string',
        description: 'Well-formatted Markdown answer strictly grounded in the documents.',
      },
      grounded: {
        type: 'boolean',
        description: 'True if the provided documents contain the answer; false otherwise.',
      },
      citations: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            documentId: { type: 'string' },
            documentTitle: { type: 'string' },
            pageNumber: { type: 'integer' },
            excerpt: {
              type: 'string',
              description: 'Short verbatim quote (max 220 characters) supporting the answer.',
            },
            reason: {
              type: 'string',
              description: 'Brief 1-sentence note explaining how this source supports the answer.',
            },
          },
          required: ['documentId', 'documentTitle', 'pageNumber', 'excerpt', 'reason'],
        },
      },
      followUpSuggestions: {
        type: 'array',
        items: { type: 'string' },
        description: 'Up to 3 helpful follow-up questions answerable from the documents.',
      },
    },
    required: ['answer', 'grounded', 'citations', 'followUpSuggestions'],
  };

  try {
    const normalizedHistory = history.map((m) => ({
      role: m.role,
      content: m.content.trim().slice(0, 1200),
    }));
    const sortedDocIds = documents.map((d) => d.id).sort();
    const docFingerprint = buildDocumentsFingerprint(documents);
    const validDocMap = new Map(documents.map((d) => [d.id, d]));
    const result = await runWithDedupe(
      'chat',
      {
        question: question.trim().replace(/\s+/g, ' '),
        docIds: sortedDocIds,
        docFingerprint,
        responseStyle,
        learningMode,
        history: normalizedHistory,
      },
      () => generateStructuredJson<{
        answer: string;
        grounded: boolean;
        citations: Array<{
          documentId: string;
          documentTitle: string;
          pageNumber: number;
          excerpt: string;
          reason: string;
        }>;
        followUpSuggestions: string[];
      }>({ systemInstruction, input, schema })
    );

    // Filter citations strictly to documents that actually exist in the request and collapse duplicates
    const verifiedCitations = dedupeCitations(
      (result.data.citations ?? [])
        .filter((c) => {
          if (validDocMap.has(c.documentId)) return true;
          return documents.some((d) => d.title.toLowerCase() === c.documentTitle.toLowerCase());
        })
        .map((c) => {
          const matched =
            validDocMap.get(c.documentId) ??
            documents.find((d) => d.title.toLowerCase() === c.documentTitle.toLowerCase())!;
          const maxPage = matched.pages.reduce((m, p) => Math.max(m, p.pageNumber), 1);
          return {
            documentId: matched.id,
            documentTitle: matched.title,
            pageNumber: Math.max(1, Math.min(Math.round(c.pageNumber || 1), maxPage)),
            excerpt: (c.excerpt || '').slice(0, 280),
            reason: (c.reason || '').slice(0, 240),
          };
        })
    ).slice(0, 8);

    res.json({
      answer: result.data.answer,
      grounded: Boolean(result.data.grounded),
      citations: verifiedCitations,
      followUpSuggestions: (result.data.followUpSuggestions ?? []).slice(0, 3),
      contextTruncated: bounded.truncated,
      model: result.model,
    });
  } catch (err) {
    sendAiError(res, err);
  }
});

// AI Insights (single document or whole workspace)
app.post('/api/insights', async (req: Request, res: Response) => {
  const parsed = insightsRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    sendValidationError(res, parsed.error.issues);
    return;
  }

  const { documents: rawDocuments, scope } = parsed.data;
  const documents = dedupeDocuments(rawDocuments);
  if (documents.length === 0) {
    sendValidationError(res, [{ path: ['documents'], message: 'Selected documents contain no readable text.' }]);
    return;
  }
  const bounded = buildBoundedContext(documents, '');

  const systemInstruction = [
    'You are Memora, a personal knowledge intelligence system.',
    'Analyze the provided source material and produce clear, accurate, grounded insights.',
    'Extract only information supported by the documents. Never fabricate statistics, quotes, or claims.',
    'Produce concise, high-signal executive clarity: a tight summary, 4 to 6 key takeaways, 4 to 6 important concepts, 3 to 5 concrete actionable insights, and 4 to 8 key terminology definitions.',
  ].join(' ');

  const input = [
    `Scope: ${scope === 'workspace' ? 'Multi-document workspace synthesis' : `Single document (${documents[0].title})`}`,
    '=== SOURCE DOCUMENTS ===',
    bounded.contextText,
  ].join('\n\n');

  const schema = {
    type: 'object',
    properties: {
      summary: {
        type: 'string',
        description: 'A crisp 2 to 4 sentence synthesis of the document(s).',
      },
      keyTakeaways: {
        type: 'array',
        items: { type: 'string' },
      },
      importantConcepts: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            explanation: { type: 'string' },
            sourceTitle: { type: 'string' },
          },
          required: ['name', 'explanation', 'sourceTitle'],
        },
      },
      actionableInsights: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            action: { type: 'string' },
            rationale: { type: 'string' },
          },
          required: ['title', 'action', 'rationale'],
        },
      },
      terminology: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            term: { type: 'string' },
            definition: { type: 'string' },
            sourceTitle: { type: 'string' },
          },
          required: ['term', 'definition', 'sourceTitle'],
        },
      },
    },
    required: ['summary', 'keyTakeaways', 'importantConcepts', 'actionableInsights', 'terminology'],
  };

  try {
    const result = await runWithDedupe(
      'insights',
      {
        scope,
        docIds: documents.map((d) => d.id).sort(),
        docFingerprint: buildDocumentsFingerprint(documents),
      },
      () =>
        generateStructuredJson<{
          summary: string;
          keyTakeaways: string[];
          importantConcepts: Array<{ name: string; explanation: string; sourceTitle: string }>;
          actionableInsights: Array<{ title: string; action: string; rationale: string }>;
          terminology: Array<{ term: string; definition: string; sourceTitle: string }>;
        }>({ systemInstruction, input, schema })
    );

    res.json({
      ...result.data,
      contextTruncated: bounded.truncated,
      model: result.model,
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    sendAiError(res, err);
  }
});

// Knowledge Connections (cross-document analysis + visual graph data)
app.post('/api/connections', async (req: Request, res: Response) => {
  const parsed = connectionsRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    sendValidationError(res, parsed.error.issues);
    return;
  }

  const { documents: rawDocuments } = parsed.data;
  const documents = dedupeDocuments(rawDocuments);
  if (documents.length < 2) {
    sendValidationError(res, [{ path: ['documents'], message: 'Select at least two distinct documents with readable text to discover connections.' }]);
    return;
  }
  const bounded = buildBoundedContext(documents, '');

  const systemInstruction = [
    'You are Memora, a personal knowledge intelligence system specializing in cross-document synthesis.',
    'Analyze the relationships strictly across the provided documents.',
    'Identify genuine related concepts, similarities, differences, topic bridges, and potential contradictions or tensions (if any exist—do not invent fake contradictions if none are supported).',
    'Also produce a clean graph structure: "nodes" containing every provided document (type: "document") and 4 to 8 key bridging concepts (type: "concept"), plus "edges" linking documents and concepts with relationship types ("shared", "supports", "extends", "contrasts").',
    'Every node ID must be concise and alphanumeric with hyphens. Every edge source and target must match an existing node ID.',
  ].join(' ');

  const docCatalog = documents.map((d) => `- ID: "${d.id}" | Title: "${d.title}"`).join('\n');

  const input = [
    '=== DOCUMENT CATALOG ===',
    docCatalog,
    '=== SOURCE DOCUMENTS ===',
    bounded.contextText,
  ].join('\n\n');

  const schema = {
    type: 'object',
    properties: {
      overview: { type: 'string' },
      relatedConcepts: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            concept: { type: 'string' },
            description: { type: 'string' },
            documentTitles: { type: 'array', items: { type: 'string' } },
          },
          required: ['concept', 'description', 'documentTitles'],
        },
      },
      similarities: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            detail: { type: 'string' },
            documentTitles: { type: 'array', items: { type: 'string' } },
          },
          required: ['title', 'detail', 'documentTitles'],
        },
      },
      differences: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            detail: { type: 'string' },
            documentTitles: { type: 'array', items: { type: 'string' } },
          },
          required: ['title', 'detail', 'documentTitles'],
        },
      },
      topicConnections: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            fromDocument: { type: 'string' },
            toDocument: { type: 'string' },
            bridgeTopic: { type: 'string' },
            explanation: { type: 'string' },
          },
          required: ['fromDocument', 'toDocument', 'bridgeTopic', 'explanation'],
        },
      },
      contradictions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            topic: { type: 'string' },
            positionA: { type: 'string' },
            sourceA: { type: 'string' },
            positionB: { type: 'string' },
            sourceB: { type: 'string' },
            note: { type: 'string' },
          },
          required: ['topic', 'positionA', 'sourceA', 'positionB', 'sourceB', 'note'],
        },
      },
      nodes: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            label: { type: 'string' },
            type: { type: 'string', enum: ['document', 'concept'] },
            documentId: { type: 'string' },
            summary: { type: 'string' },
          },
          required: ['id', 'label', 'type', 'summary'],
        },
      },
      edges: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            source: { type: 'string' },
            target: { type: 'string' },
            label: { type: 'string' },
            kind: { type: 'string', enum: ['shared', 'supports', 'extends', 'contrasts'] },
          },
          required: ['source', 'target', 'label', 'kind'],
        },
      },
    },
    required: [
      'overview',
      'relatedConcepts',
      'similarities',
      'differences',
      'topicConnections',
      'contradictions',
      'nodes',
      'edges',
    ],
  };

  try {
    const result = await runWithDedupe(
      'connections',
      {
        docIds: documents.map((d) => d.id).sort(),
        docFingerprint: buildDocumentsFingerprint(documents),
      },
      () =>
        generateStructuredJson<{
          overview: string;
          relatedConcepts: Array<{ concept: string; description: string; documentTitles: string[] }>;
          similarities: Array<{ title: string; detail: string; documentTitles: string[] }>;
          differences: Array<{ title: string; detail: string; documentTitles: string[] }>;
          topicConnections: Array<{
            fromDocument: string;
            toDocument: string;
            bridgeTopic: string;
            explanation: string;
          }>;
          contradictions: Array<{
            topic: string;
            positionA: string;
            sourceA: string;
            positionB: string;
            sourceB: string;
            note: string;
          }>;
          nodes: Array<{
            id: string;
            label: string;
            type: 'document' | 'concept';
            documentId?: string;
            summary: string;
          }>;
          edges: Array<{
            source: string;
            target: string;
            label: string;
            kind: 'shared' | 'supports' | 'extends' | 'contrasts';
          }>;
        }>({ systemInstruction, input, schema })
    );

    // Ensure all graph nodes are valid & edges reference existing nodes
    const nodeIds = new Set(result.data.nodes.map((n) => n.id));
    const safeEdges = result.data.edges.filter(
      (e) => nodeIds.has(e.source) && nodeIds.has(e.target) && e.source !== e.target
    );

    res.json({
      ...result.data,
      edges: safeEdges,
      contextTruncated: bounded.truncated,
      model: result.model,
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    sendAiError(res, err);
  }
});

// Knowledge Quiz generator (supports 3, 5, 7, 10, 20, 30, 50 with batched dedupe & honest partial status)
app.post('/api/quiz', async (req: Request, res: Response) => {
  const parsed = quizRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    sendValidationError(res, parsed.error.issues);
    return;
  }

  const {
    documents: rawDocuments,
    questionCount,
    difficulty,
    excludeQuestions,
    batchIndex,
    totalBatches,
  } = parsed.data;
  const documents = dedupeDocuments(rawDocuments);
  if (documents.length === 0) {
    sendValidationError(res, [{ path: ['documents'], message: 'Selected documents contain no readable text.' }]);
    return;
  }
  const bounded = buildBoundedContext(documents, '');
  const canonicalDifficulty = normalizeQuizDifficulty(difficulty);
  const difficultyGuidance = buildDifficultyGuidance(difficulty, 'mcq');
  const docFingerprint = buildDocumentsFingerprint(documents);
  const sortedDocIds = documents.map((d) => d.id).sort();

  const schema = {
    type: 'object',
    properties: {
      title: { type: 'string' },
      questions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            question: { type: 'string' },
            options: {
              type: 'array',
              items: { type: 'string' },
            },
            correctIndex: { type: 'integer' },
            explanation: { type: 'string' },
            hint: {
              type: 'string',
              description: 'Optional short guiding hint that nudges thinking without giving away the answer.',
            },
            sourceDocTitle: { type: 'string' },
            sourcePage: { type: 'integer' },
          },
          required: ['question', 'options', 'correctIndex', 'explanation', 'sourceDocTitle', 'sourcePage'],
        },
      },
    },
    required: ['title', 'questions'],
  };

  const generateBatch = async (
    targetCount: number,
    avoidList: string[],
    currentBatchNum: number,
    plannedTotalBatches: number,
    retryTag = 0
  ) => {
    const avoidSection =
      avoidList.length > 0
        ? [
            '=== QUESTIONS ALREADY USED (DO NOT REPEAT OR PARAPHRASE) ===',
            avoidList
              .slice(-45)
              .map((q, i) => `${i + 1}. ${q.slice(0, 220)}`)
              .join('\n'),
          ].join('\n')
        : '';

    const systemInstruction = [
      'You are Memora, a personal knowledge intelligence system creating comprehension quizzes.',
      `Generate exactly ${targetCount} unique multiple-choice questions at a ${canonicalDifficulty} difficulty level.`,
      difficultyGuidance,
      'Every question, correct answer, hint, and explanation must be strictly grounded in the provided documents.',
      'Each question must have exactly 4 distinct, plausible answer options, a 0-based "correctIndex" (0, 1, 2, or 3), a clear concise explanation, an optional short "hint" that does not reveal the answer, and the exact "sourceDocTitle" and "sourcePage" number.',
      'Cover diverse concepts and pages across the provided documents. Never repeat or slightly rephrase any previously used question.',
      'Vary correctIndex across the questions so answers are well distributed.',
    ].join(' ');

    const batchLabel =
      plannedTotalBatches > 1
        ? `Batch ${currentBatchNum} of ${plannedTotalBatches}: generate ${targetCount} distinct ${canonicalDifficulty} multiple-choice questions.`
        : `Generate ${targetCount} distinct ${canonicalDifficulty} multiple-choice questions.`;

    const input = [
      '=== SOURCE DOCUMENTS ===',
      bounded.contextText,
      avoidSection,
      batchLabel,
    ]
      .filter(Boolean)
      .join('\n\n');

    const payload = {
      docIds: sortedDocIds,
      docFingerprint,
      targetCount,
      difficulty: canonicalDifficulty,
      batchNum: currentBatchNum,
      totalBatches: plannedTotalBatches,
      avoidCount: avoidList.length,
      retryTag,
    };

    const runCall = () =>
      generateStructuredJson<{
        title: string;
        questions: Array<{
          question: string;
          options: string[];
          correctIndex: number;
          explanation: string;
          hint?: string;
          sourceDocTitle: string;
          sourcePage: number;
        }>;
      }>({ systemInstruction, input, schema });

    return retryTag === 0 ? runWithDedupe('quiz-batch', payload, runCall) : runCall();
  };

  try {
    const batchSizes = planQuizBatches(questionCount, 10);
    const effectiveTotalBatches = totalBatches ?? batchSizes.length;
    const acceptedQuestions: Array<{
      id: string;
      question: string;
      options: string[];
      correctIndex: number;
      explanation: string;
      hint?: string;
      sourceDocTitle: string;
      sourcePage: number;
    }> = [];
    const excludeTexts: string[] = [...excludeQuestions];
    let quizTitle = '';
    let usedModel = '';
    let failedBatches = 0;
    const warnings: string[] = [];
    let lastBatchError: unknown = null;

    for (let i = 0; i < batchSizes.length; i += 1) {
      const targetSize = batchSizes[i];
      const currentBatchNum = batchIndex ?? i + 1;

      try {
        const resBatch = await generateBatch(
          targetSize,
          excludeTexts,
          currentBatchNum,
          effectiveTotalBatches,
          0
        );
        if (!quizTitle && resBatch.data.title?.trim()) {
          quizTitle = resBatch.data.title.trim();
        }
        usedModel = resBatch.model || usedModel;

        const sanitized = sanitizeQuizQuestions(resBatch.data.questions ?? [], documents, targetSize + 4);
        const { unique } = dedupeQuizQuestions(
          sanitized,
          excludeTexts,
          targetSize,
          acceptedQuestions.length + 1
        );
        for (const q of unique) {
          acceptedQuestions.push(q);
          excludeTexts.push(q.question);
        }

        // Single top-up attempt if a batch returned fewer unique questions than requested
        const deficit = targetSize - unique.length;
        if (deficit > 0) {
          try {
            const topUp = await generateBatch(
              deficit,
              excludeTexts,
              currentBatchNum,
              effectiveTotalBatches,
              1
            );
            const topUpSanitized = sanitizeQuizQuestions(topUp.data.questions ?? [], documents, deficit + 2);
            const { unique: extra } = dedupeQuizQuestions(
              topUpSanitized,
              excludeTexts,
              deficit,
              acceptedQuestions.length + 1
            );
            for (const q of extra) {
              acceptedQuestions.push(q);
              excludeTexts.push(q.question);
            }
          } catch {
            // Keep what already succeeded; partial warning handled below
          }
        }
      } catch (batchErr) {
        failedBatches += 1;
        lastBatchError = batchErr;
        warnings.push(`Batch ${currentBatchNum} could not be generated.`);
      }
    }

    if (acceptedQuestions.length === 0) {
      if (lastBatchError) {
        sendAiError(res, lastBatchError);
        return;
      }
      res.status(502).json({
        error: {
          code: 'AI_EMPTY_RESPONSE',
          message: 'Could not generate quiz questions from the selected documents. Please try again.',
          retryable: true,
        },
      });
      return;
    }

    const generatedCount = acceptedQuestions.length;
    const complete = generatedCount === questionCount;
    const partial = generatedCount < questionCount;
    if (partial && warnings.length === 0) {
      warnings.push(
        `Generated ${generatedCount} of ${questionCount} unique questions from the selected material.`
      );
    }

    res.json({
      title: quizTitle || 'Knowledge Check',
      difficulty,
      questions: acceptedQuestions,
      requestedCount: questionCount,
      generatedCount,
      complete,
      partial,
      failedBatches,
      warnings,
      contextTruncated: bounded.truncated,
      model: usedModel || 'gemini',
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    sendAiError(res, err);
  }
});

// Theory Practice — question generator (never includes model answers before student submission)
app.post('/api/theory/questions', async (req: Request, res: Response) => {
  const parsed = theoryQuestionsRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    sendValidationError(res, parsed.error.issues);
    return;
  }

  const { documents: rawDocuments, questionCount, questionType, difficulty } = parsed.data;
  const documents = dedupeDocuments(rawDocuments);
  if (documents.length === 0) {
    sendValidationError(res, [{ path: ['documents'], message: 'Selected documents contain no readable text.' }]);
    return;
  }
  const bounded = buildBoundedContext(documents, '');
  const canonicalDifficulty = normalizeQuizDifficulty(difficulty);
  const difficultyGuidance = buildDifficultyGuidance(difficulty, 'theory');

  const typeInstruction =
    questionType === 'short-answer'
      ? 'Every question must have type "short-answer" (4 marks each), testing concise conceptual explanations or definitions.'
      : questionType === 'long-answer'
        ? 'Every question must have type "long-answer" (10 marks each), testing structured explanation, comparison, analysis, or synthesis.'
        : 'Include a balanced mix of "short-answer" (4 marks) and "long-answer" (10 marks) questions.';

  const systemInstruction = [
    'You are Memora, a personal knowledge intelligence system creating exam-style theory questions.',
    `Generate exactly ${questionCount} open-ended descriptive questions strictly grounded in the provided documents.`,
    difficultyGuidance,
    typeInstruction,
    'Do NOT include model answers or answer keys in your response.',
    'For each question include a short "expectedDepthHint" describing expected response length/focus (without revealing the answer), exact "documentId", "sourceDocTitle", and "sourcePage".',
  ].join(' ');

  const docCatalog = documents.map((d) => `- ID: "${d.id}" | Title: "${d.title}"`).join('\n');
  const input = [
    '=== DOCUMENT CATALOG ===',
    docCatalog,
    '=== SOURCE DOCUMENTS ===',
    bounded.contextText,
    `Generate ${questionCount} ${questionType} theory questions at ${canonicalDifficulty} difficulty.`,
  ].join('\n\n');

  const schema = {
    type: 'object',
    properties: {
      title: { type: 'string' },
      questions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['short-answer', 'long-answer'] },
            question: { type: 'string' },
            maxMarks: { type: 'integer' },
            expectedDepthHint: { type: 'string' },
            documentId: { type: 'string' },
            sourceDocTitle: { type: 'string' },
            sourcePage: { type: 'integer' },
          },
          required: ['type', 'question', 'maxMarks', 'expectedDepthHint', 'documentId', 'sourceDocTitle', 'sourcePage'],
        },
      },
    },
    required: ['title', 'questions'],
  };

  try {
    const result = await runWithDedupe(
      'theory-questions',
      {
        docIds: documents.map((d) => d.id).sort(),
        docFingerprint: buildDocumentsFingerprint(documents),
        questionCount,
        questionType,
        difficulty: canonicalDifficulty,
      },
      () =>
        generateStructuredJson<{
          title: string;
          questions: Array<{
            type: string;
            question: string;
            maxMarks: number;
            expectedDepthHint: string;
            documentId: string;
            sourceDocTitle: string;
            sourcePage: number;
          }>;
        }>({ systemInstruction, input, schema })
    );

    const questions = sanitizeTheoryQuestions(
      result.data.questions ?? [],
      documents,
      questionType,
      questionCount
    );

    if (questions.length === 0) {
      res.status(502).json({
        error: {
          code: 'AI_EMPTY_RESPONSE',
          message: 'Could not generate theory questions from the selected documents. Please try again.',
          retryable: true,
        },
      });
      return;
    }

    res.json({
      title: result.data.title || 'Theory Practice Set',
      difficulty,
      questionType,
      questions,
      contextTruncated: bounded.truncated,
      model: result.model,
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    sendAiError(res, err);
  }
});

// Theory Practice — indicative answer evaluation
app.post('/api/theory/evaluate', async (req: Request, res: Response) => {
  const parsed = theoryEvaluateRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    sendValidationError(res, parsed.error.issues);
    return;
  }

  const { documents: rawDocuments, question, studentAnswer, difficulty } = parsed.data;
  const documents = dedupeDocuments(rawDocuments);
  if (documents.length === 0) {
    sendValidationError(res, [{ path: ['documents'], message: 'Selected documents contain no readable text.' }]);
    return;
  }

  const bounded = buildBoundedContext(documents, question.question);
  const canonicalDifficulty = normalizeQuizDifficulty(difficulty);
  const maxMarks = question.maxMarks ?? (question.type === 'long-answer' ? 10 : 4);

  const systemInstruction = [
    'You are Memora, providing constructive, indicative self-assessment feedback on a student’s written theory answer.',
    'Evaluate strictly using the provided source documents. Never invent facts not in the documents.',
    `Assess a ${question.type} response worth ${maxMarks} marks at ${canonicalDifficulty} difficulty across: conceptual accuracy (0-100), relevance (0-100), completeness (0-100), and important missing concepts.`,
    'Return fair indicative feedback: "score" (0 to maxMarks), "strengths" (what the student got right), "gapsAndErrors" (what is missing or incorrect), "improvements" (specific ways to improve), a clear grounded "modelAnswer", and verified "sourceReferences".',
    'Be encouraging, specific, and accurate. Remember this is study practice feedback, not official academic grading.',
  ].join(' ');

  const docCatalog = documents.map((d) => `- ID: "${d.id}" | Title: "${d.title}"`).join('\n');
  const input = [
    '=== DOCUMENT CATALOG ===',
    docCatalog,
    '=== SOURCE DOCUMENTS ===',
    bounded.contextText,
    `=== QUESTION (${question.type}, ${maxMarks} marks, ${canonicalDifficulty}) ===`,
    question.question,
    '=== STUDENT ANSWER ===',
    studentAnswer,
  ].join('\n\n');

  const schema = {
    type: 'object',
    properties: {
      score: { type: 'number' },
      conceptualAccuracy: { type: 'integer' },
      relevance: { type: 'integer' },
      completeness: { type: 'integer' },
      strengths: { type: 'array', items: { type: 'string' } },
      gapsAndErrors: { type: 'array', items: { type: 'string' } },
      improvements: { type: 'array', items: { type: 'string' } },
      modelAnswer: { type: 'string' },
      sourceReferences: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            documentId: { type: 'string' },
            documentTitle: { type: 'string' },
            pageNumber: { type: 'integer' },
            excerpt: { type: 'string' },
          },
          required: ['documentId', 'documentTitle', 'pageNumber'],
        },
      },
    },
    required: [
      'score',
      'conceptualAccuracy',
      'relevance',
      'completeness',
      'strengths',
      'gapsAndErrors',
      'improvements',
      'modelAnswer',
      'sourceReferences',
    ],
  };

  try {
    const result = await generateStructuredJson<{
      score: number;
      conceptualAccuracy: number;
      relevance: number;
      completeness: number;
      strengths: string[];
      gapsAndErrors: string[];
      improvements: string[];
      modelAnswer: string;
      sourceReferences: Array<{
        documentId: string;
        documentTitle: string;
        pageNumber: number;
        excerpt?: string;
      }>;
    }>({ systemInstruction, input, schema });

    const sanitized = sanitizeTheoryEvaluation(result.data, documents, maxMarks);
    res.json({
      ...sanitized,
      model: result.model,
      evaluatedAt: new Date().toISOString(),
    });
  } catch (err) {
    sendAiError(res, err);
  }
});

// Quick Revision / Flashcards generator
app.post('/api/flashcards', async (req: Request, res: Response) => {
  const parsed = flashcardsRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    sendValidationError(res, parsed.error.issues);
    return;
  }

  const { documents: rawDocuments, cardCount } = parsed.data;
  const documents = dedupeDocuments(rawDocuments);
  if (documents.length === 0) {
    sendValidationError(res, [{ path: ['documents'], message: 'Selected documents contain no readable text.' }]);
    return;
  }
  const bounded = buildBoundedContext(documents, '');

  const systemInstruction = [
    'You are Memora, a personal knowledge intelligence system creating concise study flashcards.',
    `Generate exactly ${cardCount} concise question-and-answer flashcards covering key concepts across the provided documents.`,
    'Every flashcard must be strictly grounded in the provided documents. Never invent facts.',
    'Keep "front" a short, crisp active-recall prompt or question (1 sentence). Keep "back" a clear, concise answer (1 to 3 short sentences).',
    'Include the exact "documentId", "sourceDocTitle", and "sourcePage" number for each card.',
  ].join(' ');

  const docCatalog = documents.map((d) => `- ID: "${d.id}" | Title: "${d.title}"`).join('\n');
  const input = [
    '=== DOCUMENT CATALOG ===',
    docCatalog,
    '=== SOURCE DOCUMENTS ===',
    bounded.contextText,
    `Generate ${cardCount} concise Q&A flashcards.`,
  ].join('\n\n');

  const schema = {
    type: 'object',
    properties: {
      title: { type: 'string' },
      cards: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            front: { type: 'string' },
            back: { type: 'string' },
            documentId: { type: 'string' },
            sourceDocTitle: { type: 'string' },
            sourcePage: { type: 'integer' },
          },
          required: ['front', 'back', 'documentId', 'sourceDocTitle', 'sourcePage'],
        },
      },
    },
    required: ['title', 'cards'],
  };

  try {
    const result = await runWithDedupe(
      'flashcards',
      {
        docIds: documents.map((d) => d.id).sort(),
        docFingerprint: buildDocumentsFingerprint(documents),
        cardCount,
      },
      () =>
        generateStructuredJson<{
          title: string;
          cards: Array<{
            front: string;
            back: string;
            documentId: string;
            sourceDocTitle: string;
            sourcePage: number;
          }>;
        }>({ systemInstruction, input, schema })
    );

    const cards = sanitizeFlashcards(result.data.cards ?? [], documents, cardCount);
    if (cards.length === 0) {
      res.status(502).json({
        error: {
          code: 'AI_EMPTY_RESPONSE',
          message: 'Could not generate flashcards from the selected documents. Please try again.',
          retryable: true,
        },
      });
      return;
    }

    res.json({
      title: result.data.title || 'Quick Revision Deck',
      cards,
      contextTruncated: bounded.truncated,
      model: result.model,
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    sendAiError(res, err);
  }
});

// JSON 404 handler for unknown API routes
app.use('/api', (_req: Request, res: Response) => {
  res.status(404).json({
    error: {
      code: 'NOT_FOUND',
      message: 'The requested API endpoint does not exist.',
    },
  });
});

// Malformed JSON body error handler
app.use((err: Error & { status?: number }, _req: Request, res: Response, next: NextFunction) => {
  if (err && err.status === 400 && 'body' in err) {
    res.status(400).json({
      error: {
        code: 'INVALID_JSON',
        message: 'The request body contains invalid JSON.',
      },
    });
    return;
  }
  next(err);
});

async function startServer() {
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR !== 'true',
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      const indexFile = path.resolve(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found. Run npm run build first.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    const config = validateServerConfig();
    console.log(
      `Memora server listening on http://localhost:${PORT} (model: ${config.model.model}, source: ${config.model.source}, apiKeyConfigured: ${config.apiKeyConfigured})`
    );
    if (!config.apiKeyConfigured) {
      console.warn('Memora config warning: GEMINI_API_KEY is missing or still set to placeholder.');
    }
    if (!config.model.valid && config.model.warning) {
      console.warn(`Memora config warning: ${config.model.warning}`);
    }
  });
}

startServer().catch((err) => {
  console.error('Failed to start Memora server:', err);
  process.exit(1);
});
