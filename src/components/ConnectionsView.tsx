import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Loader2,
  Network,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import type { ConnectionNode, ConnectionsAnalysis, KnowledgeDocument } from '../types';
import { analyzeConnectionsApi, ApiError } from '../lib/api';
import { createId, formatRelativeDate } from '../lib/storage';
import { ErrorBanner } from './ErrorBanner';

type AnalysisTab =
  | 'concepts'
  | 'similarities'
  | 'differences'
  | 'bridges'
  | 'contradictions';

interface ConnectionsViewProps {
  documents: KnowledgeDocument[];
  analyses: ConnectionsAnalysis[];
  onSaveAnalysis: (analysis: ConnectionsAnalysis) => void;
  onOpenUpload: () => void;
  onPreviewDocument: (docId: string) => void;
}

interface NodePosition {
  x: number;
  y: number;
}

const SVG_W = 860;
const SVG_H = 440;

function computeInitialPositions(nodes: ConnectionNode[]): Record<string, NodePosition> {
  const docNodes = nodes.filter((n) => n.type === 'document');
  const conceptNodes = nodes.filter((n) => n.type === 'concept');
  const cx = SVG_W / 2;
  const cy = SVG_H / 2;
  const positions: Record<string, NodePosition> = {};

  docNodes.forEach((node, i) => {
    const angle = (i / Math.max(1, docNodes.length)) * Math.PI * 2 - Math.PI / 2;
    const rx = Math.min(310, 180 + docNodes.length * 24);
    const ry = 152;
    positions[node.id] = {
      x: cx + Math.cos(angle) * rx,
      y: cy + Math.sin(angle) * ry,
    };
  });

  conceptNodes.forEach((node, i) => {
    const angle = (i / Math.max(1, conceptNodes.length)) * Math.PI * 2 - Math.PI / 4;
    const rx = conceptNodes.length === 1 ? 0 : 128;
    const ry = conceptNodes.length === 1 ? 0 : 72;
    positions[node.id] = {
      x: cx + Math.cos(angle) * rx,
      y: cy + Math.sin(angle) * ry,
    };
  });

  return positions;
}

export const ConnectionsView: React.FC<ConnectionsViewProps> = ({
  documents,
  analyses,
  onSaveAnalysis,
  onOpenUpload,
  onPreviewDocument,
}) => {
  const [selectedDocIds, setSelectedDocIds] = useState<string[]>(() =>
    documents.slice(0, 10).map((d) => d.id)
  );
  const [activeTab, setActiveTab] = useState<AnalysisTab>('concepts');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [positions, setPositions] = useState<Record<string, NodePosition>>({});
  const draggingRef = useRef<{ id: string; offsetX: number; offsetY: number } | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setSelectedDocIds((prev) => {
      const valid = prev.filter((id) => documents.some((d) => d.id === id));
      if (valid.length >= 2) return valid;
      return documents.slice(0, 10).map((d) => d.id);
    });
  }, [documents]);

  const activeAnalysis = useMemo(() => {
    if (analyses.length === 0) return null;
    const sortedKey = [...selectedDocIds].sort().join('|');
    const exact = analyses.find((a) => [...a.docIds].sort().join('|') === sortedKey);
    return exact ?? analyses[0];
  }, [analyses, selectedDocIds]);

  useEffect(() => {
    if (activeAnalysis?.nodes) {
      setPositions(computeInitialPositions(activeAnalysis.nodes));
      setSelectedNodeId(activeAnalysis.nodes[0]?.id ?? null);
    }
  }, [activeAnalysis?.id]);

  const selectedDocs = useMemo(
    () => documents.filter((d) => selectedDocIds.includes(d.id)),
    [documents, selectedDocIds]
  );

  const toggleDoc = (docId: string) => {
    setSelectedDocIds((prev) =>
      prev.includes(docId) ? prev.filter((id) => id !== docId) : [...prev, docId]
    );
  };

  const handleAnalyze = async () => {
    if (loading || selectedDocs.length < 2) return;
    setError(null);
    setLoading(true);
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const response = await analyzeConnectionsApi({
        documents: selectedDocs,
        signal: controller.signal,
      });

      const saved: ConnectionsAnalysis = {
        id: createId('conn'),
        docIds: selectedDocs.map((d) => d.id),
        docTitles: selectedDocs.map((d) => d.title),
        ...response,
      };
      onSaveAnalysis(saved);
    } catch (err) {
      if (!(err instanceof ApiError && err.code === 'ABORTED')) {
        setError(
          err instanceof Error
            ? err.message
            : 'Unable to analyze document connections right now. Please try again.'
        );
      }
    } finally {
      abortRef.current = null;
      setLoading(false);
    }
  };

  const getSvgCoords = (clientX: number, clientY: number) => {
    const svg = svgRef.current;
    if (!svg) return { x: 0, y: 0 };
    const rect = svg.getBoundingClientRect();
    return {
      x: ((clientX - rect.left) / rect.width) * SVG_W,
      y: ((clientY - rect.top) / rect.height) * SVG_H,
    };
  };

  const selectedNode = useMemo(
    () => activeAnalysis?.nodes.find((n) => n.id === selectedNodeId) ?? null,
    [activeAnalysis, selectedNodeId]
  );

  const connectedEdges = useMemo(() => {
    if (!activeAnalysis || !selectedNodeId) return [];
    return activeAnalysis.edges.filter(
      (e) => e.source === selectedNodeId || e.target === selectedNodeId
    );
  }, [activeAnalysis, selectedNodeId]);

  if (documents.length < 2) {
    return (
      <div className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] py-16 px-6 text-center space-y-3 animate-enter">
        <Network className="w-9 h-9 mx-auto text-[#A99CFF]" />
        <h2 className="font-display text-lg font-bold text-[#111827] dark:text-white">
          Upload at least two documents
        </h2>
        <p className="text-sm text-[#5B6478] dark:text-[#9CA3B5] max-w-md mx-auto">
          Cross-document discovery finds shared ideas, similarities, differences, and potential
          contradictions between two or more sources.
        </p>
        <button
          type="button"
          onClick={onOpenUpload}
          className="px-4 py-2 text-sm font-medium rounded-lg bg-[#7667F8] text-white hover:bg-[#6556EC] cursor-pointer"
        >
          Upload documents
        </button>
      </div>
    );
  }

  const tabs: Array<{ id: AnalysisTab; label: string; count: number }> = activeAnalysis
    ? [
        { id: 'concepts', label: 'Related concepts', count: activeAnalysis.relatedConcepts.length },
        { id: 'similarities', label: 'Similarities', count: activeAnalysis.similarities.length },
        { id: 'differences', label: 'Differences', count: activeAnalysis.differences.length },
        { id: 'bridges', label: 'Connections', count: activeAnalysis.topicConnections.length },
        {
          id: 'contradictions',
          label: 'Contradictions',
          count: activeAnalysis.contradictions.length,
        },
      ]
    : [];

  return (
    <div className="space-y-6 animate-enter">
      {/* Selection Bar */}
      <section className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-base font-semibold text-[#111827] dark:text-white">
              Compare documents
            </h2>
            <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] mt-0.5 tabular-nums">
              {selectedDocIds.length} of {documents.length} selected (minimum 2)
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleAnalyze()}
            disabled={loading || selectedDocIds.length < 2}
            className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg bg-[#7667F8] text-white hover:bg-[#6556EC] transition-colors cursor-pointer disabled:opacity-40 whitespace-nowrap self-start sm:self-auto"
          >
            {loading ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                Mapping ideas…
              </>
            ) : activeAnalysis ? (
              <>
                <RefreshCw className="w-4 h-4" />
                Analyze connections
              </>
            ) : (
              <>
                <Network className="w-4 h-4" />
                Discover connections
              </>
            )}
          </button>
        </div>

        <div className="flex flex-wrap gap-2">
          {documents.map((doc) => {
            const active = selectedDocIds.includes(doc.id);
            return (
              <button
                key={doc.id}
                type="button"
                onClick={() => toggleDoc(doc.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg transition-colors cursor-pointer max-w-xs ${
                  active
                    ? 'bg-[#7667F8]/14 text-[#4C3FD9] dark:text-[#C4BAFF] border border-[#7667F8]/40'
                    : 'bg-[#F3F3FA] dark:bg-[#232F46] text-[#5B6478] dark:text-[#9CA3B5] border border-transparent hover:text-[#111827] dark:hover:text-white'
                }`}
              >
                {active && <Check className="w-3.5 h-3.5 shrink-0" />}
                <span className="truncate">{doc.title}</span>
              </button>
            );
          })}
        </div>
      </section>

      {error && (
        <ErrorBanner
          title="Could not analyze connections"
          message={error}
          onRetry={() => void handleAnalyze()}
          onDismiss={() => setError(null)}
        />
      )}

      {!activeAnalysis && !loading && (
        <div className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] py-16 px-6 text-center space-y-2.5">
          <Network className="w-8 h-8 mx-auto text-[#A99CFF]" />
          <h3 className="font-display text-base font-semibold text-[#111827] dark:text-white">
            Ready to map your knowledge graph
          </h3>
          <p className="text-sm text-[#5B6478] dark:text-[#9CA3B5] max-w-md mx-auto">
            Select two or more documents and click Discover connections to generate an interactive
            concept map and cross-document synthesis.
          </p>
        </div>
      )}

      {loading && !activeAnalysis && (
        <div className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] py-16 px-6 flex flex-col items-center justify-center gap-3 text-sm text-[#5B6478] dark:text-[#9CA3B5]">
          <Loader2 className="w-5 h-5 animate-spin text-[#7667F8]" />
          <span>Comparing arguments, shared ideas, and tensions across your documents…</span>
        </div>
      )}

      {activeAnalysis && (
        <div className="space-y-6">
          {/* Overview */}
          <section className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-5 space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-display text-sm font-semibold text-[#111827] dark:text-white">
                Synthesis overview
              </h3>
              <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                Generated with Gemini · {formatRelativeDate(activeAnalysis.generatedAt)}
              </p>
            </div>
            <p className="text-sm leading-relaxed text-[#1F2937] dark:text-[#E5E7EB]">
              {activeAnalysis.overview}
            </p>
          </section>

          {/* Visual Knowledge Map + Node Inspector */}
          <section className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-stretch">
            <div className="xl:col-span-8 rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-4 flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                <div className="flex items-center gap-4 text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-sm bg-[#7667F8]" />
                    Document
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-full bg-[#74DCC3]" />
                    Shared concept
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-4 border-t-2 border-dashed border-amber-500" />
                    Contrast / tension
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setPositions(computeInitialPositions(activeAnalysis.nodes))}
                  className="inline-flex items-center gap-1 text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5] hover:text-[#111827] dark:hover:text-white cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  Reset layout
                </button>
              </div>

              <div className="w-full overflow-x-auto rounded-lg bg-[#F7F7FB] dark:bg-[#111827] border border-[#EFEFF6] dark:border-[#243044]">
                <svg
                  ref={svgRef}
                  viewBox={`0 0 ${SVG_W} ${SVG_H}`}
                  className="w-full min-w-[600px] h-[380px] sm:h-[420px] select-none touch-none"
                  onPointerMove={(e) => {
                    if (!draggingRef.current) return;
                    const pt = getSvgCoords(e.clientX, e.clientY);
                    const { id, offsetX, offsetY } = draggingRef.current;
                    setPositions((prev) => ({
                      ...prev,
                      [id]: {
                        x: Math.max(70, Math.min(SVG_W - 70, pt.x - offsetX)),
                        y: Math.max(40, Math.min(SVG_H - 40, pt.y - offsetY)),
                      },
                    }));
                  }}
                  onPointerUp={() => {
                    draggingRef.current = null;
                  }}
                  onPointerLeave={() => {
                    draggingRef.current = null;
                  }}
                >
                  {/* Edges */}
                  {activeAnalysis.edges.map((edge, idx) => {
                    const p1 = positions[edge.source];
                    const p2 = positions[edge.target];
                    if (!p1 || !p2) return null;
                    const isHighlighted =
                      selectedNodeId === edge.source || selectedNodeId === edge.target;
                    const strokeColor =
                      edge.kind === 'contrasts'
                        ? '#D97706'
                        : edge.kind === 'supports'
                          ? '#74DCC3'
                          : isHighlighted
                            ? '#7667F8'
                            : '#9CA3AF';
                    return (
                      <line
                        key={idx}
                        x1={p1.x}
                        y1={p1.y}
                        x2={p2.x}
                        y2={p2.y}
                        stroke={strokeColor}
                        strokeWidth={isHighlighted ? 2.4 : 1.4}
                        strokeOpacity={selectedNodeId && !isHighlighted ? 0.25 : 0.78}
                        strokeDasharray={edge.kind === 'contrasts' ? '6 4' : undefined}
                      />
                    );
                  })}

                  {/* Nodes */}
                  {activeAnalysis.nodes.map((node) => {
                    const pos = positions[node.id];
                    if (!pos) return null;
                    const isDoc = node.type === 'document';
                    const isSelected = selectedNodeId === node.id;
                    const shortLabel =
                      node.label.length > 22 ? `${node.label.slice(0, 20)}…` : node.label;

                    return (
                      <g
                        key={node.id}
                        transform={`translate(${pos.x}, ${pos.y})`}
                        className="cursor-grab active:cursor-grabbing"
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          const pt = getSvgCoords(e.clientX, e.clientY);
                          draggingRef.current = {
                            id: node.id,
                            offsetX: pt.x - pos.x,
                            offsetY: pt.y - pos.y,
                          };
                          setSelectedNodeId(node.id);
                        }}
                      >
                        {isDoc ? (
                          <>
                            <rect
                              x={-76}
                              y={-22}
                              width={152}
                              height={44}
                              rx={10}
                              fill={isSelected ? '#7667F8' : '#FFFFFF'}
                              className={isSelected ? '' : 'dark:fill-[#1E293B]'}
                              stroke={isSelected ? '#5B4CE6' : '#7667F8'}
                              strokeWidth={isSelected ? 2.5 : 1.5}
                            />
                            <text
                              textAnchor="middle"
                              dominantBaseline="middle"
                              fontSize="11.5"
                              fontWeight="600"
                              fill={isSelected ? '#FFFFFF' : '#111827'}
                              className={isSelected ? '' : 'dark:fill-[#F3F4F6]'}
                            >
                              {shortLabel}
                            </text>
                          </>
                        ) : (
                          <>
                            <rect
                              x={-62}
                              y={-17}
                              width={124}
                              height={34}
                              rx={17}
                              fill={isSelected ? '#74DCC3' : '#ECFAF6'}
                              className={isSelected ? '' : 'dark:fill-[#163433]'}
                              stroke="#74DCC3"
                              strokeWidth={isSelected ? 2.5 : 1.5}
                            />
                            <text
                              textAnchor="middle"
                              dominantBaseline="middle"
                              fontSize="11"
                              fontWeight="600"
                              fill="#0F3A33"
                              className={isSelected ? '' : 'dark:fill-[#C8F5EA]'}
                            >
                              {shortLabel}
                            </text>
                          </>
                        )}
                      </g>
                    );
                  })}
                </svg>
              </div>
              <p className="text-[11px] text-[#5B6478] dark:text-[#9CA3B5] px-1">
                Tip: Drag nodes to rearrange the map. Click any node to inspect its connections.
              </p>
            </div>

            {/* Inspector */}
            <aside className="xl:col-span-4 rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] p-5 flex flex-col gap-4">
              {selectedNode ? (
                <>
                  <div className="space-y-1.5 border-b border-[#EFEFF6] dark:border-[#243044] pb-3.5">
                    <p className="text-xs font-medium text-[#7667F8] dark:text-[#A99CFF]">
                      {selectedNode.type === 'document' ? 'Document node' : 'Concept node'}
                    </p>
                    <h3 className="font-display text-base font-bold text-[#111827] dark:text-white leading-snug">
                      {selectedNode.label}
                    </h3>
                    <p className="text-sm text-[#4B5563] dark:text-[#CBD5E1] leading-relaxed">
                      {selectedNode.summary}
                    </p>
                    {selectedNode.documentId &&
                      documents.some((d) => d.id === selectedNode.documentId) && (
                        <button
                          type="button"
                          onClick={() => onPreviewDocument(selectedNode.documentId!)}
                          className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-[#7667F8] dark:text-[#A99CFF] hover:underline cursor-pointer"
                        >
                          Open document <ArrowRight className="w-3.5 h-3.5" />
                        </button>
                      )}
                  </div>

                  <div className="space-y-2.5 flex-1">
                    <p className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5] tabular-nums">
                      Direct links ({connectedEdges.length})
                    </p>
                    {connectedEdges.length === 0 ? (
                      <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                        No direct edges linked to this node.
                      </p>
                    ) : (
                      <div className="space-y-2.5">
                        {connectedEdges.map((edge, idx) => {
                          const otherId =
                            edge.source === selectedNode.id ? edge.target : edge.source;
                          const other = activeAnalysis.nodes.find((n) => n.id === otherId);
                          if (!other) return null;
                          return (
                            <button
                              key={idx}
                              type="button"
                              onClick={() => setSelectedNodeId(other.id)}
                              className="w-full text-left pb-2.5 border-b border-[#EFEFF6] dark:border-[#243044] last:border-b-0 hover:opacity-80 cursor-pointer space-y-0.5"
                            >
                              <p className="text-xs font-semibold text-[#111827] dark:text-white">
                                {other.label}
                              </p>
                              <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                                {edge.kind === 'contrasts' ? 'Tension: ' : `${edge.kind}: `}
                                {edge.label}
                              </p>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <p className="text-sm text-[#5B6478] dark:text-[#9CA3B5]">
                  Select a node in the knowledge map to inspect its summary and relationships.
                </p>
              )}
            </aside>
          </section>

          {/* Structured Analysis Tabs */}
          <section className="rounded-xl bg-white dark:bg-[#182132] border border-[#E5E7F0] dark:border-[#263248] overflow-hidden">
            <div className="px-4 py-3 border-b border-[#E5E7F0] dark:border-[#263248] overflow-x-auto">
              <div role="tablist" className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#ECECF4] dark:bg-[#111827]">
                {tabs.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={activeTab === tab.id}
                    onClick={() => setActiveTab(tab.id)}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap tabular-nums ${
                      activeTab === tab.id
                        ? 'bg-white dark:bg-[#182132] text-[#111827] dark:text-white shadow-xs'
                        : 'text-[#5B6478] dark:text-[#9CA3B5] hover:text-[#111827] dark:hover:text-white'
                    }`}
                  >
                    {tab.label} ({tab.count})
                  </button>
                ))}
              </div>
            </div>

            <div className="p-6">
              {activeTab === 'concepts' && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  {activeAnalysis.relatedConcepts.map((item, i) => (
                    <div
                      key={i}
                      className="pb-4 border-b border-[#EFEFF6] dark:border-[#243044] md:border-b-0 space-y-1.5"
                    >
                      <h4 className="font-display text-sm font-bold text-[#111827] dark:text-white">
                        {item.concept}
                      </h4>
                      <p className="text-sm text-[#4B5563] dark:text-[#CBD5E1] leading-relaxed">
                        {item.description}
                      </p>
                      <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                        Appears in: {item.documentTitles.join(' · ')}
                      </p>
                    </div>
                  ))}
                </div>
              )}

              {activeTab === 'similarities' && (
                <div className="divide-y divide-[#EFEFF6] dark:divide-[#243044]">
                  {activeAnalysis.similarities.map((item, i) => (
                    <div key={i} className="py-4 first:pt-0 last:pb-0 space-y-1.5">
                      <h4 className="font-display text-sm font-bold text-[#111827] dark:text-white">
                        {item.title}
                      </h4>
                      <p className="text-sm text-[#4B5563] dark:text-[#CBD5E1] leading-relaxed">
                        {item.detail}
                      </p>
                      <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                        Sources: {item.documentTitles.join(' · ')}
                      </p>
                    </div>
                  ))}
                </div>
              )}

              {activeTab === 'differences' && (
                <div className="divide-y divide-[#EFEFF6] dark:divide-[#243044]">
                  {activeAnalysis.differences.map((item, i) => (
                    <div key={i} className="py-4 first:pt-0 last:pb-0 space-y-1.5">
                      <h4 className="font-display text-sm font-bold text-[#111827] dark:text-white">
                        {item.title}
                      </h4>
                      <p className="text-sm text-[#4B5563] dark:text-[#CBD5E1] leading-relaxed">
                        {item.detail}
                      </p>
                      <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5]">
                        Sources: {item.documentTitles.join(' · ')}
                      </p>
                    </div>
                  ))}
                </div>
              )}

              {activeTab === 'bridges' && (
                <div className="divide-y divide-[#EFEFF6] dark:divide-[#243044]">
                  {activeAnalysis.topicConnections.map((item, i) => (
                    <div key={i} className="py-4 first:pt-0 last:pb-0 space-y-1.5">
                      <p className="text-xs font-medium text-[#7667F8] dark:text-[#A99CFF]">
                        {item.fromDocument} → {item.toDocument}
                      </p>
                      <h4 className="font-display text-sm font-bold text-[#111827] dark:text-white">
                        {item.bridgeTopic}
                      </h4>
                      <p className="text-sm text-[#4B5563] dark:text-[#CBD5E1] leading-relaxed">
                        {item.explanation}
                      </p>
                    </div>
                  ))}
                </div>
              )}

              {activeTab === 'contradictions' &&
                (activeAnalysis.contradictions.length === 0 ? (
                  <p className="text-sm text-[#5B6478] dark:text-[#9CA3B5]">
                    No direct contradictions were identified across the selected documents.
                  </p>
                ) : (
                  <div className="divide-y divide-[#EFEFF6] dark:divide-[#243044]">
                    {activeAnalysis.contradictions.map((item, i) => (
                      <div key={i} className="py-5 first:pt-0 last:pb-0 space-y-3">
                        <div className="flex items-center gap-2 text-amber-700 dark:text-amber-300">
                          <AlertTriangle className="w-4 h-4 shrink-0" />
                          <h4 className="font-display text-sm font-bold">{item.topic}</h4>
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-sm">
                          <div className="rounded-lg bg-[#F7F7FB] dark:bg-[#111827] p-3.5 space-y-1">
                            <p className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5]">
                              {item.sourceA}
                            </p>
                            <p className="text-[#1F2937] dark:text-[#E5E7EB] leading-relaxed">
                              {item.positionA}
                            </p>
                          </div>
                          <div className="rounded-lg bg-[#F7F7FB] dark:bg-[#111827] p-3.5 space-y-1">
                            <p className="text-xs font-medium text-[#5B6478] dark:text-[#9CA3B5]">
                              {item.sourceB}
                            </p>
                            <p className="text-[#1F2937] dark:text-[#E5E7EB] leading-relaxed">
                              {item.positionB}
                            </p>
                          </div>
                        </div>
                        <p className="text-xs text-[#5B6478] dark:text-[#9CA3B5] leading-relaxed">
                          {item.note}
                        </p>
                      </div>
                    ))}
                  </div>
                ))}
            </div>
          </section>
        </div>
      )}
    </div>
  );
};
