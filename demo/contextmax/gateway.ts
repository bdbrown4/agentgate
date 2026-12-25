// The whole-corpus agent gateway: MCP tools and an A2A agent that answer
// from the ENTIRE corpus in a single Savant request - no retrieval.
import { createAgentGateway } from '../../sdks/typescript/src/index.ts';
import { corpusSummary, type Corpus } from './corpus.ts';
import type { SavantClient } from './savant.ts';

export interface ContextmaxOptions {
  corpus: Corpus;
  savant?: SavantClient | null;
  origin?: string;
}

export function createContextmaxGateway({ corpus, savant, origin = 'http://localhost:8792' }: ContextmaxOptions) {
  const ask = async (question: string) => {
    if (!savant) {
      return { ok: false as const, error: 'No model configured. Set SUBQ_API_KEY to answer from the corpus.' };
    }
    const result = await savant.ask({ corpus, question });
    return { ok: true as const, result };
  };

  return createAgentGateway({
    site: {
      name: 'Whole-Corpus Agent',
      url: origin,
      description:
        'An agent gateway that answers from an entire corpus in one context window - every document in every request, no chunking and no retrieval.',
    },
    auth: { required: false, keys: [], oauth: {} },
    rateLimit: { windowMs: 60_000, max: 20 },
    cors: { origins: ['*'] },
    mcp: {
      serverInfo: { name: 'whole-corpus', version: '1.0.0' },
      tools: [
        {
          name: 'ask_corpus',
          public: true,
          description:
            'Ask a question about this site or repository. The COMPLETE corpus is sent to the model in one request - nothing is retrieved or filtered first, so answers can span every document.',
          inputSchema: {
            type: 'object',
            properties: { question: { type: 'string', description: 'What you want to know.' } },
            required: ['question'],
          },
          handler: async ({ question }: { question: string }) => {
            const outcome = await ask(question);
            if (!outcome.ok) return { content: [{ type: 'text', text: outcome.error }], isError: true };
            const { answer, model, usage, documents } = outcome.result;
            return {
              content: [{ type: 'text', text: answer }],
              structuredContent: { answer, model, usage, documents },
            };
          },
        },
        {
          name: 'corpus_stats',
          public: true,
          description: 'What the model sees on every question: the document count and size of the whole corpus.',
          inputSchema: { type: 'object', properties: {} },
          handler: async () => ({
            content: [{ type: 'text', text: corpusSummary(corpus) }],
            structuredContent: {
              documents: corpus.documents.length,
              chars: corpus.chars,
              approxTokens: corpus.approxTokens,
              paths: corpus.documents.map((doc) => doc.path),
            },
          }),
        },
      ],
      resources: [
        {
          uri: 'corpus://manifest',
          name: 'Corpus manifest',
          description: 'Every document in the corpus with its size.',
          mimeType: 'application/json',
          read: () => ({
            contents: [
              {
                uri: 'corpus://manifest',
                mimeType: 'application/json',
                text: JSON.stringify(
                  { documents: corpus.documents.map((doc) => ({ path: doc.path, chars: doc.chars })), chars: corpus.chars, approxTokens: corpus.approxTokens },
                  null,
                  2,
                ),
              },
            ],
          }),
        },
      ],
    },
    a2a: {
      skills: [
        {
          id: 'corpus-qa',
          name: 'Whole-corpus Q&A',
          description: 'Answer questions that span every document at once, because every document is in context.',
          tags: ['whole-context', 'no-retrieval'],
          examples: ['How do the auth options differ across docs?', 'Where is the rate limiter implemented and who calls it?'],
        },
      ],
      onMessage: async (message) => {
        const text = message.parts
          .filter((part) => part.kind === 'text')
          .map((part) => part.text ?? '')
          .join(' ')
          .trim();
        const outcome = await ask(text || 'Summarize this corpus.');
        const reply = outcome.ok ? outcome.result.answer : outcome.error;
        return { kind: 'message', messageId: crypto.randomUUID(), role: 'agent', parts: [{ kind: 'text', text: reply }] };
      },
    },
  });
}
