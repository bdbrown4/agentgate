import type { AgentGateway } from '../gateway.ts';
import { stableStringify, type ApprovalGate, type ApprovalOutcome } from '../approval.ts';
import type { McpOutcome } from '../mcp-analytics.ts';
import { isStandardSchema, type ApprovalNotice, type InputSchema } from '../types.ts';
import { validateJsonSchema, validateOutputSchema, type JsonSchema } from '../validate.ts';
import { objectValue } from '../json-object.ts';
import { error, type McpMessage } from './mcp-http.ts';
import type { McpTool, McpToolResult } from './mcp.ts';

type Outcomes = WeakMap<Response, McpOutcome>;
type Respond = (result: Record<string, unknown>) => Response;

interface ToolCall {
  gateway: AgentGateway;
  message: McpMessage;
  params: Record<string, unknown>;
  id: string | number | null;
  name: string;
  tool: McpTool<InputSchema>;
  format: ReturnType<AgentGateway['compactFormat']>;
  compact: boolean;
  signal: AbortSignal;
  respond: Respond;
  audit: (ok: boolean, cancelled?: boolean) => void;
  outcomes?: Outcomes;
}

function stopped(): Response {
  return new Response(null, { status: 202 });
}

function formatIssuePath(path: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>): string {
  return path
    .map((segment) =>
      String(typeof segment === 'object' && segment !== null && 'key' in segment ? segment.key : segment),
    )
    .join('.');
}

/** Validate tool arguments against either kind of schema; returns the parsed value on success. */
async function validateToolArguments(
  schema: InputSchema,
  args: unknown,
  jsonValidator: (schema: JsonSchema, value: unknown) => string | null = validateJsonSchema,
): Promise<{ ok: true; value: unknown } | { ok: false; message: string }> {
  if (isStandardSchema(schema)) {
    const outcome = await schema['~standard'].validate(args);
    if (outcome.issues) {
      const message = outcome.issues
        .map((issue) =>
          issue.path?.length ? `${formatIssuePath(issue.path)}: ${issue.message}` : issue.message,
        )
        .join('; ');
      return { ok: false, message };
    }
    return { ok: true, value: outcome.value };
  }
  const problem = jsonValidator(schema, args);
  return problem ? { ok: false, message: problem } : { ok: true, value: args };
}

// ── MRTR approval continuations (MCP 2026-07-28) ────────────────────
// The requestState is an opaque single-use token; the record behind it
// binds the retry to one principal, tool and argument set. It is NOT an
// authorization: on retry the approval store is re-read, and only a human
// decision recorded there can let the call proceed.
const MRTR_TTL_SECONDS = 600;
const mrtrKey = (token: string) => `mcp:mrtr:${token}`;
const argsFingerprint = (args: unknown) => stableStringify(args ?? {});

interface MrtrRecord {
  principal: string;
  tool: string;
  args: string;
  approvalId: string;
}

async function mintRequestState(
  gateway: AgentGateway,
  principal: string,
  tool: string,
  args: unknown,
  approvalId: string,
): Promise<string | undefined> {
  const store = gateway.options.state;
  if (!store) return undefined;
  const token = crypto.randomUUID();
  await store.set<MrtrRecord>(
    mrtrKey(token),
    { principal, tool, args: argsFingerprint(args), approvalId },
    MRTR_TTL_SECONDS,
  );
  return token;
}

async function redeemRequestState(gateway: AgentGateway, token: unknown): Promise<MrtrRecord | undefined> {
  const store = gateway.options.state;
  if (!store || typeof token !== 'string' || !token) return undefined;
  return store.take<MrtrRecord>(mrtrKey(token));
}

// Re-check after asynchronous work. A plugin can replace a tool while its
// input is being parsed, an approval is pending, or a hook is running.
function checkCurrent(call: ToolCall): Response | undefined {
  const {
    signal,
    gateway,
    tool,
    name,
    id,
    message: { principal },
    audit,
    respond,
  } = call;
  if (signal.aborted) return stopped();
  if (gateway.registry.tools.get(name) !== tool) return error(id, -32602, `Unknown tool: ${name}`);
  try {
    gateway.assertToolPolicyUnchanged(tool);
  } catch (err) {
    audit(false);
    const text =
      gateway.options.exposeErrors && err instanceof Error
        ? err.message
        : 'Tool policy changed after registration; refusing to run it';
    return respond({ content: [{ type: 'text', text }], isError: true });
  }
  if (!gateway.decideToolCall(principal, tool).allowed) return error(id, -32602, `Unknown tool: ${name}`);
}

function toolReply(call: ToolCall, value: McpToolResult): Response {
  const { tool, respond } = call;
  // Some MCP clients validate any structuredContent against outputSchema,
  // even on failures. Keep machine-readable error details outside success data.
  if (!tool.outputSchema || !value.isError || value.structuredContent === undefined) return respond(value);
  const { structuredContent, _meta, ...rest } = value;
  return respond({
    ...rest,
    _meta: { ...objectValue(_meta), 'io.github.bdbrown4.agentgate/errorData': structuredContent },
  });
}

async function checkApproval(
  call: ToolCall,
  args: unknown,
  gate: ApprovalGate,
): Promise<Response | undefined> {
  const {
    params,
    message: { principal, modern },
    gateway,
    tool,
    signal,
    audit,
    respond,
    id,
  } = call;
  // Modern continuation: requestState is single-use and bound to this
  // principal, tool and argument set. It is only a hint that a prompt
  // happened - the human's decision is re-read from the approval store.
  const requestState = modern ? await redeemRequestState(gateway, params.requestState) : undefined;
  if (signal.aborted) return stopped();
  if (modern && params.requestState !== undefined && !requestState) {
    return error(id, -32602, 'Unknown, expired or already-used requestState: retry the original call');
  }
  if (
    requestState &&
    (requestState.principal !== principal.id ||
      requestState.tool !== tool.name ||
      argsFingerprint(JSON.parse(requestState.args)) !== argsFingerprint(args))
  ) {
    return error(id, -32602, 'requestState does not match this principal, tool and arguments');
  }
  const elicitation = modern ? objectValue(objectValue(params.inputResponses)?.approval) : undefined;
  if (elicitation?.action === 'decline' || elicitation?.action === 'cancel') {
    audit(false);
    return respond({
      content: [{ type: 'text', text: 'Approval declined: the call was not executed.' }],
      isError: true,
    });
  }
  const approval = await gate.check(principal, tool.name, args);
  if (approval.kind === 'approved') return;
  const refused = checkCurrent(call);
  if (refused) return refused;
  if (approval.kind === 'pending') {
    audit(false);
    return requestApproval(call, args, approval);
  }
  if (approval.kind === 'denied') {
    audit(false);
    const notice: ApprovalNotice = {
      id: approval.id,
      url: gate.url(approval.id),
      tool: tool.name,
      status: 'denied',
      channel: 'link',
    };
    return toolReply(call, {
      content: [{ type: 'text', text: 'Approval denied: a human rejected this call.' }],
      isError: true,
      structuredContent: { approval: notice },
    });
  }
}

type Pending = Extract<ApprovalOutcome, { kind: 'pending' }>;

async function requestApproval(call: ToolCall, args: unknown, approval: Pending): Promise<Response> {
  const {
    message: { principal, modern, clientCapabilities },
    gateway,
    tool,
    signal,
    respond,
    outcomes,
  } = call;
  if (modern && clientCapabilities.elicitation) {
    const nextState = await mintRequestState(gateway, principal.id, tool.name, args, approval.id);
    if (signal.aborted) return stopped();
    if (nextState) {
      return respond({
        resultType: 'input_required',
        inputRequests: {
          approval: {
            method: 'elicitation/create',
            params: {
              mode: 'form',
              message: `Approve ${tool.name}? It will run with your permissions. The human must decide at ${approval.url} - answering here alone does not authorize it. Arguments: ${argsFingerprint(args).slice(0, 300)}`,
              requestedSchema: {
                type: 'object',
                properties: { decision: { type: 'string', enum: ['approve', 'deny'], title: 'Decision' } },
                required: ['decision'],
              },
            },
          },
        },
        requestState: nextState,
      });
    }
  }
  const notice: ApprovalNotice = {
    id: approval.id,
    url: approval.url,
    tool: tool.name,
    status: 'pending',
    channel: 'link',
  };
  let delivered: McpToolResult | void = undefined;
  for (const channel of gateway.options.approvals?.channels ?? []) {
    try {
      delivered = await channel.deliver({
        id: approval.id,
        url: approval.url,
        tool: tool.name,
        principal,
        arguments: JSON.parse(argsFingerprint(args)),
      });
    } catch (err) {
      console.error(`[agentgate] approval channel ${channel.name} threw:`, err);
      delivered = undefined;
    }
    if (signal.aborted) return stopped();
    if (delivered) {
      notice.channel = channel.name;
      break;
    }
  }
  const base = delivered ?? {
    content: [
      { type: 'text', text: `Approval required: open ${approval.url} and approve, then retry this call.` },
    ],
    isError: true,
  };
  const structured = { ...(base.structuredContent as Record<string, unknown> | undefined), approval: notice };
  const pending = toolReply(call, {
    ...base,
    ...(tool.outputSchema && { isError: true }),
    structuredContent: structured,
  });
  outcomes?.set(pending, 'pending');
  return pending;
}

async function execute(call: ToolCall, args: unknown, startTimer: () => void): Promise<Response> {
  const {
    gateway,
    tool,
    signal,
    audit,
    id,
    message: { principal },
  } = call;
  let checked: Awaited<ReturnType<typeof validateToolArguments>>;
  try {
    checked = await validateToolArguments(tool.inputSchema, args, gateway.options.validator);
  } catch (err) {
    if (signal.aborted) return stopped();
    audit(false);
    return error(
      id,
      -32603,
      gateway.options.exposeErrors && err instanceof Error ? err.message : 'Internal error',
    );
  }
  const refused = checkCurrent(call);
  if (refused) return refused;
  if (!checked.ok) return error(id, -32602, `Invalid arguments for ${tool.name}: ${checked.message}`);
  const policy = gateway.registeredPolicy(tool);
  const gate = gateway.approvals;
  try {
    if (gate && (policy.requiresApproval || gate.isRequired(tool.name, principal))) {
      const decision = await checkApproval(call, checked.value, gate);
      if (decision) return decision;
      const changed = checkCurrent(call);
      if (changed) return changed;
    }
  } catch {
    // Checking the policy and exchanging single-use request state must
    // fail closed in the same response envelope, including an open SSE stream.
    if (signal.aborted) return stopped();
    audit(false);
    return call.respond({
      content: [
        { type: 'text', text: 'Approval service unavailable; the call was not executed. Try again later.' },
      ],
      isError: true,
    });
  }
  // The execution timeout covers the hooks and handler. Client cancellation
  // also applies during validation and approval, before this timer starts.
  startTimer();
  return invoke(call, checked.value);
}

async function invoke(call: ToolCall, args: unknown): Promise<Response> {
  const {
    gateway,
    tool,
    signal,
    params,
    audit,
    respond,
    message: { principal, request, progress },
  } = call;
  const hookCtx = { tool: tool.name, args, principal };
  const hookError = (err: unknown): Response => {
    audit(false);
    console.error(`[agentgate] hook for ${tool.name} threw:`, err);
    const text = gateway.options.exposeErrors && err instanceof Error ? err.message : 'Hook failed';
    return respond({ content: [{ type: 'text', text }], isError: true });
  };
  try {
    let early: McpToolResult | void;
    try {
      early = await gateway.options.hooks?.beforeToolCall?.(hookCtx);
    } catch (err) {
      return signal.aborted ? stopped() : hookError(err);
    }
    const refused = checkCurrent(call);
    if (refused) return refused;
    const out =
      early ??
      (await tool.handler(args, {
        principal,
        request,
        signal,
        meta: objectValue(params._meta),
        progress: (...args) => {
          if (!signal.aborted) progress?.(...args);
        },
      }));
    if (signal.aborted) return stopped();
    let final = out;
    try {
      final = (await gateway.options.hooks?.afterToolCall?.(hookCtx, final)) ?? final;
    } catch (err) {
      return signal.aborted ? stopped() : hookError(err);
    }
    if (signal.aborted) return stopped();
    return finish(call, final);
  } catch (err) {
    if (signal.aborted) return stopped();
    audit(false);
    console.error(`[agentgate] tool ${tool.name} threw:`, err);
    const text = gateway.options.exposeErrors && err instanceof Error ? err.message : 'Tool failed';
    return respond({ content: [{ type: 'text', text }], isError: true });
  }
}

function finish(call: ToolCall, final: McpToolResult): Response {
  const { gateway, tool, format, compact, audit, respond, id } = call;
  if (tool.outputSchema && !final.isError && !final.error) {
    // Check the actual JSON representation (e.g. omitted undefined fields
    // and serialized dates), including results supplied by either hook.
    const wire: McpToolResult = JSON.parse(JSON.stringify(final));
    const data = objectValue(wire.structuredContent);
    const invalidOutput = (reason: 'invalid' | 'limit') => {
      if (reason === 'limit')
        console.warn(`[agentgate] tool ${tool.name}: output validation exceeded its work limit`);
      const text =
        reason === 'limit'
          ? 'Tool result withheld because output validation exceeded its work limit.'
          : 'Tool result did not match its output schema.';
      audit(false);
      return respond({ isError: true, content: [{ type: 'text', text }] });
    };
    // Validate the full result even when the caller will see fewer fields.
    if (!data) return invalidOutput('invalid');
    const failure = validateOutputSchema(format?.full ?? tool.outputSchema, data, gateway.options.validator);
    if (failure) return invalidOutput(failure);
    if (format && compact) {
      const projected = format.project(data);
      const compactFailure = validateOutputSchema(format.schema, projected, gateway.options.validator);
      if (compactFailure) return invalidOutput(compactFailure);
      wire.structuredContent = projected;
      // A stale text copy or image attachment defeats the requested compact result.
      wire.content = [{ type: 'text', text: JSON.stringify(projected) }];
    }
    final = wire;
  }
  audit(!final.isError && !final.error);
  if (final.error) return error(id, final.error.code, final.error.message, final.error.data);
  return toolReply(call, final);
}

export function createToolCalls(gateway: AgentGateway, outcomes?: Outcomes) {
  // HTTP clients can reuse ids across independent connections. Cancel only
  // an unambiguous call, preserving the id's JSON type and the caller/session.
  const inflight = new Map<string, Set<AbortController>>();
  const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
  const inflightKey = (principalId: string, sessionId: string | undefined, id: string | number | null) =>
    JSON.stringify([principalId, sessionId, id]);

  async function withinCall(
    message: McpMessage,
    id: ToolCall['id'],
    timeoutMs: number,
    onInterrupt: (timedOut: boolean) => Response,
    run: (signal: AbortSignal, startTimer: () => void) => Promise<Response>,
  ): Promise<Response> {
    const { request, scope, principal, modern, sessionId } = message;
    const key = inflightKey(principal.id, modern ? undefined : sessionId, id);
    const controller = new AbortController();
    const { signal } = controller;
    const group = inflight.get(key) ?? new Set<AbortController>();
    group.add(controller);
    inflight.set(key, group);
    const disconnect = () => controller.abort('disconnect');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startTimer = () => {
      timer = setTimeout(() => controller.abort('timeout'), timeoutMs);
    };
    let interrupt!: () => void;
    const interrupted = new Promise<Response>((resolve) => {
      interrupt = () => resolve(onInterrupt(signal.reason === 'timeout'));
      signal.addEventListener('abort', interrupt, { once: true });
    });
    request.signal?.addEventListener('abort', disconnect, { once: true });
    scope?.addEventListener('abort', disconnect, { once: true });
    try {
      if (request.signal?.aborted || scope?.aborted) {
        disconnect();
        return await interrupted;
      }
      // A handler may ignore cancellation. Release the transport promptly,
      // and check signal.aborted before every subsequent stage of the call.
      return await Promise.race([interrupted, run(signal, startTimer)]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', interrupt);
      request.signal?.removeEventListener('abort', disconnect);
      scope?.removeEventListener('abort', disconnect);
      group.delete(controller);
      if (group.size === 0) inflight.delete(key);
    }
  }

  function cancel(message: McpMessage, requestId: string | number) {
    const { principal, sessionId, modern } = message;
    const group = inflight.get(inflightKey(principal.id, modern ? undefined : sessionId, requestId));
    if (group?.size === 1) group.values().next().value?.abort('cancelled');
  }

  function run(message: McpMessage, params: Record<string, unknown>, id: ToolCall['id'], respond: Respond) {
    const { principal } = message;
    const name = params.name;
    if (typeof name !== 'string') return error(id, -32602, `Unknown tool: ${String(name)}`);
    const tool = gateway.registry.tools.get(name);
    // Refuse hidden tools before parsing their arguments or response mode.
    if (!tool || !gateway.decideToolCall(principal, tool).allowed) {
      if (tool) gateway.emit({ type: 'tool_call', tool: tool.name, agent: principal.name, ok: false });
      return error(id, -32602, `Unknown tool: ${name}`);
    }

    let args: unknown = params.arguments ?? {};
    const format = gateway.compactFormat(tool);
    let compact = false;
    const input = objectValue(args);
    if (format && input && Object.hasOwn(input, 'responseMode')) {
      const { responseMode, ...businessArgs } = input;
      if (responseMode !== 'full' && responseMode !== 'compact') {
        return error(id, -32602, 'responseMode must be "full" or "compact".');
      }
      compact = responseMode === 'compact';
      args = businessArgs;
    }

    const timeoutMs = tool.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    let finished = false;
    const audit = (ok: boolean, cancelled = false) => {
      if (finished) return;
      finished = true;
      gateway.emit({
        type: 'tool_call',
        tool: tool.name,
        agent: principal.name,
        ok,
        ...(cancelled ? { cancelled } : {}),
      });
    };
    const onInterrupt = (timeout: boolean) => {
      audit(false, !timeout);
      if (!timeout) return new Response(null, { status: 202 });
      return respond({
        content: [{ type: 'text', text: `Tool timed out after ${timeoutMs}ms` }],
        isError: true,
      });
    };
    return withinCall(message, id, timeoutMs, onInterrupt, (signal, startTimer) =>
      execute(
        {
          gateway,
          message,
          params,
          id,
          name,
          tool,
          format,
          compact,
          signal,
          respond,
          audit,
          outcomes,
        },
        args,
        startTimer,
      ),
    );
  }

  return { run, cancel };
}
