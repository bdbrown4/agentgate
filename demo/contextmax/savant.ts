// A minimal SubQ Savant client that answers a question from a WHOLE corpus
// in one request - no chunking, no retrieval, no tool loop.
//
// The key is read from the environment and never logged, echoed or put in
// an error message.
import type { Corpus } from './corpus.ts';

export interface SavantOptions {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  /** Cap on the reply. Default 3000. */
  maxTokens?: number;
  /** 'low' keeps reasoning short so the reply fits the cap. Default 'low'. */
  reasoningEffort?: 'low' | 'medium' | 'high';
  timeoutMs?: number;
}

export interface SavantUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface SavantAnswer {
  answer: string;
  model: string;
  usage: SavantUsage;
  /** Documents the model saw in this request - always the whole corpus. */
  documents: number;
}

export interface SavantClient {
  model: string;
  /** One request with an arbitrary system+user prompt. */
  complete(input: { system: string; user: string; maxTokens?: number }): Promise<SavantAnswer>;
  ask(input: { corpus: Corpus; question: string; maxTokens?: number }): Promise<SavantAnswer>;
}

const SYSTEM = [
  'You answer questions about a corpus of documents.',
  'The COMPLETE corpus is included below - every document, unabridged. Nothing was filtered, chunked or retrieved.',
  'Answer from the corpus only. When you use a document, name it by its path.',
  'If the answer spans several documents, synthesize across all of them before answering.',
  'If the corpus does not contain the answer, say so plainly instead of guessing.',
].join(' ');

export function createSavant(options: SavantOptions = {}): SavantClient {
  const apiKey = options.apiKey ?? process.env.SUBQ_API_KEY ?? '';
  const baseUrl = (options.baseUrl ?? process.env.SUBQ_BASE_URL ?? 'https://api.subq.ai/v1').replace(/\/+$/, '');
  const model = options.model ?? process.env.SUBQ_MODEL ?? 'subq-savant-1.4';
  const maxTokens = options.maxTokens ?? 3000;
  const reasoningEffort = options.reasoningEffort ?? 'low';
  const timeoutMs = options.timeoutMs ?? 300_000;

  return {
    model,
    async complete({ system, user, maxTokens: perCall }) {
      if (!apiKey) throw new Error('SUBQ_API_KEY is not set');
      if (!user.trim()) throw new Error('user message is required');

      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
          reasoning_effort: reasoningEffort,
          max_tokens: Math.min(perCall ?? maxTokens, maxTokens),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        // Deliberately opaque: no upstream body, no headers, no key material.
        await response.body?.cancel();
        throw new Error(`Savant request failed (${response.status})`);
      }

      const payload = (await response.json()) as {
        model?: string;
        choices?: { message?: { content?: string | null } }[];
        usage?: SavantUsage;
      };
      const answer = payload.choices?.[0]?.message?.content ?? '';
      return { answer: answer.trim(), model: payload.model ?? model, usage: payload.usage ?? {}, documents: 0 };
    },
    async ask({ corpus, question, maxTokens: perCall }) {
      // ONE request, carrying the entire corpus. That is the whole point:
      // the input is the full text, not a search result.
      const result = await this.complete({
        system: `${SYSTEM}\n\n${corpus.text}`,
        user: question,
        maxTokens: perCall,
      });
      return { ...result, documents: corpus.documents.length };
    },
  };
}
