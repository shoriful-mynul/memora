import type {
  ChatConversation,
  ConnectionsAnalysis,
  DocumentDeletionImpact,
  DocumentDeletionMode,
  DocumentInsights,
  EntityStoreName,
  QuizRecord,
  WorkspaceSnapshot,
} from '../types';

export interface CleanupUpdateOp<T = unknown> {
  storeName: EntityStoreName;
  record: T;
  expectedRev: number;
  expectedGen?: string;
}

export interface CleanupDeleteOp {
  storeName: EntityStoreName;
  id: string;
  expectedRev: number;
  expectedGen?: string;
}

export interface DocumentCleanupPlan {
  mode: DocumentDeletionMode;
  documentId: string;
  updates: CleanupUpdateOp[];
  deletes: CleanupDeleteOp[];
  impact: DocumentDeletionImpact;
}

/**
 * Analyzes how deleting a document affects conversations, insights, connections, and quizzes.
 * Used for clear pre-deletion impact previews without modifying state.
 */
export function analyzeDocumentImpact(
  docId: string,
  state: WorkspaceSnapshot
): DocumentDeletionImpact {
  const doc = state.documents.find((d) => d.id === docId);

  const conversationCount = state.conversations.filter(
    (c) =>
      c.docIds.includes(docId) ||
      c.messages.some((m) => m.citations?.some((cit) => cit.documentId === docId))
  ).length;

  let singleDocInsightCount = 0;
  let multiDocInsightCount = 0;
  for (const insight of state.insights) {
    if (!insight.docIds.includes(docId)) continue;
    if (insight.docIds.length <= 1) {
      singleDocInsightCount += 1;
    } else {
      multiDocInsightCount += 1;
    }
  }

  let connectionCount = 0;
  let connectionsDroppedOnDetach = 0;
  for (const conn of state.connections) {
    if (!conn.docIds.includes(docId)) continue;
    connectionCount += 1;
    const remaining = conn.docIds.filter((id) => id !== docId);
    if (remaining.length < 2) {
      connectionsDroppedOnDetach += 1;
    }
  }

  const linkedQuizzes = state.quizzes.filter((q) => q.docIds.includes(docId));
  const completedQuizCount = linkedQuizzes.filter((q) => q.completed).length;
  const incompleteQuizCount = linkedQuizzes.length - completedQuizCount;

  return {
    documentId: docId,
    documentTitle: doc?.title ?? 'Document',
    conversationCount,
    singleDocInsightCount,
    multiDocInsightCount,
    connectionCount,
    connectionsDroppedOnDetach,
    quizCount: linkedQuizzes.length,
    completedQuizCount,
    incompleteQuizCount,
  };
}

/**
 * Default safe deletion plan: preserves historical conversations, citations, and all quizzes
 * (especially completed learning records). Removes orphaned single-doc insights optionally,
 * strips docId from multi-doc connections (dropping only if fewer than 2 docs remain),
 * and strips docId from active docIds lists without deleting historical excerpts.
 */
export function detachDocumentReferences(
  docId: string,
  state: WorkspaceSnapshot,
  options: { removeSingleDocInsights?: boolean } = {}
): DocumentCleanupPlan {
  const removeSingleDocInsights = options.removeSingleDocInsights ?? true;
  const impact = analyzeDocumentImpact(docId, state);
  const updates: CleanupUpdateOp[] = [];
  const deletes: CleanupDeleteOp[] = [];

  const targetDoc = state.documents.find((d) => d.id === docId);
  if (targetDoc) {
    deletes.push({
      storeName: 'documents',
      id: targetDoc.id,
      expectedRev: targetDoc.rev ?? 0,
      expectedGen: targetDoc.gen,
    });
  }

  // Conversations: preserve messages and historical citations; detach docId from active scope list.
  for (const conv of state.conversations) {
    if (!conv.docIds.includes(docId)) continue;
    const nextConv: ChatConversation = {
      ...conv,
      docIds: conv.docIds.filter((id) => id !== docId),
    };
    updates.push({
      storeName: 'conversations',
      record: nextConv,
      expectedRev: conv.rev ?? 0,
      expectedGen: conv.gen,
    });
  }

  // Insights: remove single-doc orphaned insights (by default); keep multi-doc insights detached.
  for (const insight of state.insights) {
    if (!insight.docIds.includes(docId)) continue;
    if (insight.docIds.length <= 1 && removeSingleDocInsights) {
      deletes.push({
        storeName: 'insights',
        id: insight.id,
        expectedRev: insight.rev ?? 0,
        expectedGen: insight.gen,
      });
    } else if (insight.docIds.length > 1) {
      const nextInsight: DocumentInsights = {
        ...insight,
        docIds: insight.docIds.filter((id) => id !== docId),
      };
      updates.push({
        storeName: 'insights',
        record: nextInsight,
        expectedRev: insight.rev ?? 0,
        expectedGen: insight.gen,
      });
    }
  }

  // Connections: remove docId node and incident edges; drop only if fewer than 2 docs remain.
  for (const conn of state.connections) {
    if (!conn.docIds.includes(docId)) continue;
    const remainingDocIds = conn.docIds.filter((id) => id !== docId);
    if (remainingDocIds.length < 2) {
      deletes.push({
        storeName: 'connections',
        id: conn.id,
        expectedRev: conn.rev ?? 0,
        expectedGen: conn.gen,
      });
    } else {
      const removedNodeIds = new Set(
        conn.nodes.filter((n) => n.documentId === docId).map((n) => n.id)
      );
      const nextConn: ConnectionsAnalysis = {
        ...conn,
        docIds: remainingDocIds,
        docTitles: conn.docTitles.filter((title) => title !== targetDoc?.title),
        nodes: conn.nodes.filter((n) => !removedNodeIds.has(n.id)),
        edges: conn.edges.filter(
          (e) => !removedNodeIds.has(e.source) && !removedNodeIds.has(e.target)
        ),
      };
      updates.push({
        storeName: 'connections',
        record: nextConn,
        expectedRev: conn.rev ?? 0,
        expectedGen: conn.gen,
      });
    }
  }

  // Quizzes: preserve ALL historical quizzes, questions, scores, and answers.
  // Only detach docId from active docIds reference list while keeping docTitles/sourceDocTitle intact.
  for (const quiz of state.quizzes) {
    if (!quiz.docIds.includes(docId)) continue;
    const nextQuiz: QuizRecord = {
      ...quiz,
      docIds: quiz.docIds.filter((id) => id !== docId),
    };
    updates.push({
      storeName: 'quizzes',
      record: nextQuiz,
      expectedRev: quiz.rev ?? 0,
      expectedGen: quiz.gen,
    });
  }

  return {
    mode: 'detach',
    documentId: docId,
    updates,
    deletes,
    impact,
  };
}

/**
 * Explicit purge plan: deletes linked insights, single/affected connections, conversations
 * that only referenced this document, and incomplete quizzes. Completed quizzes are STILL
 * preserved by default unless includeCompletedQuizzes is explicitly true.
 */
export function purgeDocumentLinkedData(
  docId: string,
  state: WorkspaceSnapshot,
  options: { includeCompletedQuizzes?: boolean } = {}
): DocumentCleanupPlan {
  const includeCompletedQuizzes = options.includeCompletedQuizzes ?? false;
  const impact = analyzeDocumentImpact(docId, state);
  const updates: CleanupUpdateOp[] = [];
  const deletes: CleanupDeleteOp[] = [];

  const targetDoc = state.documents.find((d) => d.id === docId);
  if (targetDoc) {
    deletes.push({
      storeName: 'documents',
      id: targetDoc.id,
      expectedRev: targetDoc.rev ?? 0,
      expectedGen: targetDoc.gen,
    });
  }

  for (const conv of state.conversations) {
    if (!conv.docIds.includes(docId)) continue;
    if (conv.docIds.length <= 1) {
      deletes.push({
        storeName: 'conversations',
        id: conv.id,
        expectedRev: conv.rev ?? 0,
        expectedGen: conv.gen,
      });
    } else {
      updates.push({
        storeName: 'conversations',
        record: { ...conv, docIds: conv.docIds.filter((id) => id !== docId) },
        expectedRev: conv.rev ?? 0,
        expectedGen: conv.gen,
      });
    }
  }

  for (const insight of state.insights) {
    if (!insight.docIds.includes(docId)) continue;
    deletes.push({
      storeName: 'insights',
      id: insight.id,
      expectedRev: insight.rev ?? 0,
      expectedGen: insight.gen,
    });
  }

  for (const conn of state.connections) {
    if (!conn.docIds.includes(docId)) continue;
    deletes.push({
      storeName: 'connections',
      id: conn.id,
      expectedRev: conn.rev ?? 0,
      expectedGen: conn.gen,
    });
  }

  for (const quiz of state.quizzes) {
    if (!quiz.docIds.includes(docId)) continue;
    const onlyThisDoc = quiz.docIds.length <= 1;
    if (onlyThisDoc && (!quiz.completed || includeCompletedQuizzes)) {
      deletes.push({
        storeName: 'quizzes',
        id: quiz.id,
        expectedRev: quiz.rev ?? 0,
        expectedGen: quiz.gen,
      });
    } else {
      updates.push({
        storeName: 'quizzes',
        record: { ...quiz, docIds: quiz.docIds.filter((id) => id !== docId) },
        expectedRev: quiz.rev ?? 0,
        expectedGen: quiz.gen,
      });
    }
  }

  return {
    mode: 'purge',
    documentId: docId,
    updates,
    deletes,
    impact,
  };
}
