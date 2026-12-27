import type { KnowledgeDocument } from '../types';

const SAMPLE_TIMESTAMP = '2026-12-20T09:30:00.000Z';

function wordCount(pages: Array<{ text: string }>): number {
  return pages
    .map((p) => p.text)
    .join(' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

const doc1Pages = [
  {
    pageNumber: 1,
    text: `Cognitive Load & Deep Retention: Evidence-Based Study Patterns

Effective personal learning depends on balancing three distinct components of cognitive load described in instructional psychology: intrinsic load (the inherent complexity of the material), extraneous load (distractions caused by poor formatting or fragmented tools), and germane load (the productive mental effort used to build lasting schemas).

When learners juggle multiple browser tabs, unstructured PDF highlights, and notification feeds simultaneously, extraneous load quickly crowds out working memory. Working memory can reliably hold only about four meaningful chunks of new information at once. Simplifying the reading surface and keeping source context visible directly reduces wasted cognitive bandwidth.`,
  },
  {
    pageNumber: 2,
    text: `Retrieval Practice and Spaced Repetition

Passive re-reading and indiscriminate highlighting produce an illusion of competence: material looks familiar in the moment, yet fades rapidly over the following week. By contrast, active retrieval practice—forcing the brain to reconstruct an answer from memory before consulting the text—produces substantially stronger long-term retention.

Spaced repetition schedules review sessions at expanding intervals (for example: 1 day, 3 days, 7 days, and 21 days) just before forgetting occurs. Empirical trials summarized in this brief indicate that focused 20-minute micro-sessions spread across multiple days consistently outperform single 90-minute study blocks for factual recall and terminology mastery.`,
  },
  {
    pageNumber: 3,
    text: `Dual Coding and Elaborative Interrogation

Combining concise verbal explanations with visual spatial representations—such as concept maps, comparison tables, or node-and-edge diagrams—activates complementary processing pathways, a phenomenon known as dual coding.

Elaborative interrogation further strengthens retention by prompting learners to ask "why" a claim holds and "how" it connects to previously stored ideas. Rather than collecting isolated summaries, durable understanding emerges when every new concept is linked to at least two existing mental models and tested through short self-quizzes.`,
  },
];

const doc2Pages = [
  {
    pageNumber: 1,
    text: `Attention Architecture in Remote Knowledge Work

Modern distributed teams face a structural tension between responsiveness and depth. Average chat-heavy teams interrupt focused work every 11 minutes, and observational studies of software and research workers suggest it takes roughly 23 minutes to fully rebuild mental context after a substantive task switch.

This hidden tax—known as attention residue—means that even a brief glance at an urgent message leaves part of working memory anchored to the previous thread. Teams that default to synchronous availability unintentionally fragment the cognitive space required for original synthesis and architectural thinking.`,
  },
  {
    pageNumber: 2,
    text: `The Case for Extended Uninterrupted Blocks

To perform high-leverage conceptual synthesis, writing, or complex systems design, this report recommends protecting continuous 90-to-120-minute maker blocks free from messaging and meetings. Shorter 20-to-30-minute intervals, while useful for triage, administrative checklists, or quick fact checks, rarely provide enough runway to load intricate mental models and explore novel connections across disciplines.

Asynchronous documentation replaces status meetings with durable written artifacts. When context lives in searchable briefs rather than ephemeral chat channels, teammates can respond during scheduled batch windows twice per day.`,
  },
  {
    pageNumber: 3,
    text: `Designing Calm Digital Workspaces

Physical environments shape attention, and digital interfaces act as the architecture of remote work. A calm workspace enforces three principles: progressive disclosure (hiding secondary controls until needed), single-focus reading surfaces, and predictable notification batching.

Organizations that adopted two weekly meeting-free mornings paired with written decision memos reported higher perceived focus and fewer rework cycles during quarterly reviews. Crucially, the benefit comes not from removing collaboration, but from separating collaborative discovery from solitary integration.`,
  },
];

const doc3Pages = [
  {
    pageNumber: 1,
    text: `Personal Knowledge Graphs: A Practical Field Guide

Traditional hierarchical folders force every note into a single rigid location, even when an idea belongs equally to psychology, product design, and writing. A personal knowledge graph replaces strict folders with atomic notes linked by explicit relationships.

An atomic note captures one clear idea in your own words, titled with a crisp statement rather than a vague topic label. For example, "Spaced retrieval slows forgetting" is more reusable than "Memory notes." Atomic structure makes ideas easy to recombine across future projects without rereading an entire 40-page source document.`,
  },
  {
    pageNumber: 2,
    text: `Emergent Structure vs. Premature Taxonomy

One of the most common mistakes in personal knowledge management is designing an elaborate tagging system before gathering enough notes. Premature taxonomy encourages perfectionism and creates brittle categories that break as research interests evolve.

A healthier approach lets structure emerge organically from links and clusters. Start with lightweight broad areas, link related notes whenever a genuine similarity or contrast appears, and create index notes (often called maps of content) only after five or more notes gravitate around the same theme. Collect fewer raw clippings; prioritize synthesis over hoarding.`,
  },
  {
    pageNumber: 3,
    text: `Maintaining Signal Over Time

Knowledge repositories degrade when they become passive storage warehouses. Three simple habits preserve long-term clarity: write a brief two-sentence summary in your own words whenever adding a source, explicitly note contradictions between sources instead of ignoring them, and schedule a monthly pruning pass to connect orphaned documents or archive obsolete drafts.

Bidirectional links allow you to see both what a note references and which later ideas cite it, turning old reading notes into an active conversation across time.`,
  },
];

const doc4Pages = [
  {
    pageNumber: 1,
    text: `AI-Assisted Research Workflows: Grounding and Trust

Large language models can dramatically accelerate cross-document reading, drafting summaries, and surfacing unexpected conceptual bridges. However, fluent prose does not guarantee factual accuracy. Without explicit grounding in source material, models risk generating plausible-sounding fabrications or blending outside assumptions with project-specific facts.

Trustworthy AI research systems follow a strict verification contract: every factual claim should be anchored to a named source document, page reference, and verbatim excerpt. When source material does not contain an answer, the assistant must transparently report the gap rather than improvising.`,
  },
  {
    pageNumber: 2,
    text: `Active Questioning vs. Passive Summarization

While automated summaries provide a fast orientation map, relying exclusively on machine-generated bullet lists can weaken personal comprehension. Research teams achieve better outcomes when they use AI to challenge assumptions, compare competing arguments across papers, and generate diagnostic self-test questions.

In a human-in-the-loop workflow, the researcher remains responsible for final judgment, evaluating conflicting evidence, and deciding which insights enter their durable knowledge graph. AI accelerates discovery and comparison; human reflection consolidates understanding.`,
  },
  {
    pageNumber: 3,
    text: `Hybrid Discovery: Keyword Precision and Semantic Connections

Pure keyword search remains indispensable for locating exact terminology, author names, dates, and quoted clauses. It is fast, predictable, and functions reliably offline. Yet keyword search alone misses conceptual parallels when two authors describe the same mechanism with different vocabulary—for instance, "extraneous cognitive load" in education literature and "attention residue" in workplace research.

Pairing reliable offline keyword lookup with grounded semantic analysis across documents creates a resilient research environment: even when online intelligence features are temporarily paused, readers can still access, search, and verify every underlying source.`,
  },
];

export const SAMPLE_DOCUMENTS: KnowledgeDocument[] = [
  {
    id: 'sample-cognitive-load',
    title: 'Cognitive Load & Deep Retention',
    fileName: 'Cognitive_Load_and_Deep_Retention.pdf',
    fileType: 'pdf',
    sizeBytes: 412_800,
    wordCount: wordCount(doc1Pages),
    pageCount: doc1Pages.length,
    pages: doc1Pages,
    uploadedAt: SAMPLE_TIMESTAMP,
    isSample: true,
    category: 'Learning Science',
    excerpt:
      'Explores intrinsic, extraneous, and germane cognitive load, retrieval practice, dual coding, and why focused 20-minute micro-sessions outperform single 90-minute blocks for factual recall.',
  },
  {
    id: 'sample-attention-architecture',
    title: 'Attention Architecture in Remote Work',
    fileName: 'Attention_Architecture_in_Remote_Work.pdf',
    fileType: 'pdf',
    sizeBytes: 389_120,
    wordCount: wordCount(doc2Pages),
    pageCount: doc2Pages.length,
    pages: doc2Pages,
    uploadedAt: '2026-12-21T14:15:00.000Z',
    isSample: true,
    category: 'Workplace Research',
    excerpt:
      'Examines attention residue, task-switching recovery costs, asynchronous memos, and why conceptual synthesis calls for uninterrupted 90-to-120-minute maker blocks.',
  },
  {
    id: 'sample-knowledge-graphs',
    title: 'Personal Knowledge Graphs Guide',
    fileName: 'Personal_Knowledge_Graphs_Guide.txt',
    fileType: 'txt',
    sizeBytes: 18_400,
    wordCount: wordCount(doc3Pages),
    pageCount: doc3Pages.length,
    pages: doc3Pages,
    uploadedAt: '2026-12-22T11:05:00.000Z',
    isSample: true,
    category: 'Knowledge Systems',
    excerpt:
      'Practical guide to atomic notes, bidirectional links, emergent structure versus premature taxonomy, and habits for keeping a personal repository high-signal.',
  },
  {
    id: 'sample-ai-workflows',
    title: 'AI-Assisted Research Workflows',
    fileName: 'AI_Assisted_Research_Workflows.pdf',
    fileType: 'pdf',
    sizeBytes: 458_240,
    wordCount: wordCount(doc4Pages),
    pageCount: doc4Pages.length,
    pages: doc4Pages,
    uploadedAt: '2026-12-23T16:40:00.000Z',
    isSample: true,
    category: 'AI Methodology',
    excerpt:
      'Covers grounded citation verification, human-in-the-loop reflection, active questioning vs. passive summarization, and combining keyword search with semantic discovery.',
  },
];

export const SAMPLE_QUESTIONS: string[] = [
  'How do the documents disagree on the ideal length of a focused work or study block?',
  'What connects "extraneous cognitive load" and "attention residue" across these sources?',
  'What habits prevent a personal knowledge repository from becoming passive storage?',
  'Why does AI-Assisted Research Workflows recommend pairing keyword search with semantic analysis?',
];
