// The shop agent's brain: a small tool-using chat loop over an
// OpenAI-compatible inference API (SubQ Savant by default).
//
// It runs anywhere the gateway runs - under Node on the server, or in
// the browser on the static build - because it only needs fetch. The
// caller supplies the key: the server reads SUBQ_API_KEY from its
// environment, the static build asks the visitor for their own key and
// keeps it in their browser. The key never ships in the artifact.

export interface ChatToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  run: (args: Record<string, unknown>) => Promise<string>;
}

/** One round-trip to the model: messages in, one assistant message out. */
export type InferFn = (messages: ChatMessage[], tools: ToolSpec[], onToken?: (token: string) => void) => Promise<ChatMessage>;

export interface SubQOptions {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  maxTokens?: number;
  effort?: 'low' | 'high' | 'max';
}

/** An InferFn backed by SubQ's OpenAI-compatible Chat Completions API. */
export function subqInfer(options: SubQOptions): InferFn {
  const baseUrl = (options.baseUrl ?? 'https://api.subq.ai/v1').replace(/\/+$/, '');
  const model = options.model ?? 'subq-savant-1.4';
  return async (messages, tools, onToken) => {
    const body: Record<string, unknown> = {
      model,
      messages: messages.map((m) => ({
        role: m.role,
        content: m.content,
        ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
        ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
      })),
      // Savant always reasons; low keeps a shop chat snappy.
      reasoning_effort: options.effort ?? 'low',
      max_tokens: options.maxTokens ?? 700,
    };
    if (onToken) body.stream = true;
    if (tools.length) {
      body.tools = tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${options.apiKey}` },
      body: JSON.stringify(body),
    });
    if (onToken && res.ok && res.body) return readStream(res, onToken);
    const payload = (await res.json().catch(() => ({}))) as {
      error?: { message?: string } | string;
      choices?: { message?: ChatMessage }[];
    };
    if (!res.ok) {
      const message = typeof payload.error === 'string' ? payload.error : payload.error?.message;
      const error = new Error(`subq ${res.status}: ${message ?? res.statusText}`) as Error & { status?: number; retryAfterMs?: number };
      error.status = res.status;
      const retry = Number(res.headers.get('retry-after'));
      if (retry > 0) error.retryAfterMs = retry * 1000;
      throw error;
    }
    const message = payload.choices?.[0]?.message;
    if (!message) throw new Error('subq returned no message');
    return message;
  };
}

/** Read an OpenAI-compatible SSE stream, reporting tokens as they land. */
async function readStream(res: Response, onToken: (token: string) => void): Promise<ChatMessage> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  const toolCalls: ChatToolCall[] = [];

  const handle = (data: string): void => {
    if (data === '[DONE]') return;
    let frame: { choices?: { delta?: { content?: string | null; tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[] } }[] };
    try {
      frame = JSON.parse(data);
    } catch {
      return;
    }
    const delta = frame.choices?.[0]?.delta;
    if (!delta) return;
    if (delta.content) {
      content += delta.content;
      onToken(delta.content);
    }
    for (const part of delta.tool_calls ?? []) {
      const index = part.index ?? 0;
      const call = (toolCalls[index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
      if (part.id) call.id = part.id;
      if (part.function?.name) call.function.name += part.function.name;
      if (part.function?.arguments) call.function.arguments += part.function.arguments;
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let split: number;
    while ((split = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, split).trimEnd();
      buffer = buffer.slice(split + 1);
      if (line.startsWith('data:')) handle(line.slice(5).trim());
    }
  }
  if (buffer.startsWith('data:')) handle(buffer.slice(5).trim());

  const message: ChatMessage = { role: 'assistant', content: content || null };
  if (toolCalls.length) message.tool_calls = toolCalls.filter((call) => call.function.name);
  return message;
}

export interface BrainOptions {
  infer: InferFn;
  tools?: ToolSpec[];
  system: string;
  /** Inference budget. Every model round-trip counts, tool rounds included. */
  rateLimit?: { windowMs?: number; max?: number };
  maxToolRounds?: number;
  maxHistory?: number;
  /** Cap on total characters of remembered history per conversation. */
  maxHistoryChars?: number;
}

export interface BrainReply {
  text: string;
  /** True when the reply is a rate-limit notice, not an answer. */
  limited?: boolean;
  retryAfterMs?: number;
  /** Names of the tools the model chose to call, in order. */
  toolCalls?: string[];
}

export interface BrainLimit {
  max: number;
  used: number;
  remaining: number;
  resetAt: number;
}

/**
 * A chat agent with tool use, short-term memory per conversation and a
 * fixed-window inference budget. One model round-trip is one unit; a
 * reply that calls two tools costs three.
 */
export class ShopBrain {
  private readonly infer: InferFn;
  private readonly tools: ToolSpec[];
  private readonly system: string;
  private readonly windowMs: number;
  private readonly max: number;
  private readonly maxToolRounds: number;
  private readonly maxHistory: number;
  private readonly maxHistoryChars: number;
  private readonly history = new Map<string, ChatMessage[]>();
  private window = { count: 0, resetAt: 0 };

  constructor(options: BrainOptions) {
    this.infer = options.infer;
    this.tools = options.tools ?? [];
    this.system = options.system;
    this.windowMs = options.rateLimit?.windowMs ?? 60_000;
    this.max = options.rateLimit?.max ?? 8;
    this.maxToolRounds = options.maxToolRounds ?? 4;
    this.maxHistory = options.maxHistory ?? 12;
    this.maxHistoryChars = options.maxHistoryChars ?? 6000;
  }

  /** Current inference budget for the panel and the chat UI. */
  limit(): BrainLimit {
    const now = Date.now();
    if (this.window.resetAt <= now) return { max: this.max, used: 0, remaining: this.max, resetAt: now };
    return { max: this.max, used: this.window.count, remaining: Math.max(0, this.max - this.window.count), resetAt: this.window.resetAt };
  }

  private spend(): { ok: true } | { ok: false; retryAfterMs: number } {
    const now = Date.now();
    if (this.window.resetAt <= now) this.window = { count: 0, resetAt: now + this.windowMs };
    this.window.count += 1;
    if (this.window.count > this.max) return { ok: false, retryAfterMs: Math.max(0, this.window.resetAt - now) };
    return { ok: true };
  }

  private remember(contextId: string, user: string, assistant: string): void {
    const list = this.history.get(contextId) ?? [];
    list.push({ role: 'user', content: user }, { role: 'assistant', content: assistant });
    while (list.length > this.maxHistory) list.shift();
    // Bound the re-sent history by characters too: long turns would otherwise
    // be replayed on every later call in the conversation.
    const chars = () => list.reduce((n, m) => n + (m.content ?? '').length, 0);
    while (chars() > this.maxHistoryChars && list.length > 2) list.shift();
    this.history.delete(contextId);
    this.history.set(contextId, list);
    // Bound memory: forget the oldest conversations first.
    while (this.history.size > 50) this.history.delete(this.history.keys().next().value as string);
  }

  async reply(contextId: string, text: string, onToken?: (token: string) => void): Promise<BrainReply> {
    const first = this.spend();
    if (!first.ok) {
      return { limited: true, retryAfterMs: first.retryAfterMs, text: limitedText(first.retryAfterMs) };
    }

    const messages: ChatMessage[] = [
      { role: 'system', content: this.system },
      ...(this.history.get(contextId) ?? []),
      { role: 'user', content: text },
    ];
    const toolCalls: string[] = [];

    try {
      for (let round = 0; round <= this.maxToolRounds; round++) {
        const message = await this.infer(messages, this.tools, onToken);
        messages.push(message);
        const calls = message.tool_calls ?? [];
        if (!calls.length) {
          const answer = message.content?.trim() || '(no answer)';
          this.remember(contextId, text, answer);
          return { text: answer, toolCalls };
        }
        for (const call of calls) {
          const tool = this.tools.find((t) => t.name === call.function.name);
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(call.function.arguments || '{}');
          } catch {
            // Leave args empty; the tool will say what it needs.
          }
          let output: string;
          if (!tool) output = `Unknown tool ${call.function.name}.`;
          else {
            toolCalls.push(tool.name);
            try {
              output = await tool.run(args);
            } catch (err) {
              output = `Tool ${tool.name} failed: ${err instanceof Error ? err.message : String(err)}`;
            }
          }
          messages.push({ role: 'tool', content: output, tool_call_id: call.id });
        }
        const next = this.spend();
        if (!next.ok) {
          const partial = 'I used my whole request budget for this minute mid-thought. Try again in a moment.';
          this.remember(contextId, text, partial);
          return { limited: true, retryAfterMs: next.retryAfterMs, text: limitedText(next.retryAfterMs), toolCalls };
        }
      }
      const stopped = 'I went a few rounds with the tools without settling on an answer. Could you narrow the question?';
      this.remember(contextId, text, stopped);
      return { text: stopped, toolCalls };
    } catch (err) {
      const e = err as Error & { status?: number; retryAfterMs?: number };
      if (e.status === 429) {
        const retry = e.retryAfterMs ?? 20_000;
        return { limited: true, retryAfterMs: retry, text: `The inference API is rate limiting me. Try again in ${Math.ceil(retry / 1000)}s.` };
      }
      if (e.status === 401) return { text: 'The SubQ API key was rejected (401). Check the key and try again.' };
      // Log the detail here; never hand the upstream error body to the browser.
      console.error('[showcase] model call failed:', e.message);
      return { text: 'The model call failed - try again in a moment.' };
    }
  }
}

function limitedText(retryAfterMs: number): string {
  return `I am rate limited - my inference budget for this minute is spent. Try again in ${Math.max(1, Math.ceil(retryAfterMs / 1000))}s.`;
}
