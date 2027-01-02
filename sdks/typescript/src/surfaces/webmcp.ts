import type { AgentGateway } from '../gateway.ts';
import { serializeJsonLd } from '../catalog-markup.ts';
import { anonymousPrincipal } from '../middleware.ts';
import { text, type GatewayOptions } from '../types.ts';
import { webMcpManager, type WebMcpBridge, type WebMcpOptions, type WebMcpToolInfo } from '../webmcp.ts';
import { readWebMcpResponse } from '../webmcp-response.ts';
import { toolJsonSchema } from './mcp-listings.ts';

// Sent as JavaScript. Pass dependencies explicitly so the script works in
// classic script tags, without a module loader or a browser global registry.
async function start(
  manager: NonNullable<ReturnType<typeof webMcpManager>>,
  read: typeof readWebMcpResponse,
  endpoint: string,
  tools: WebMcpToolInfo[],
  transport: NonNullable<GatewayOptions['webMcp']>,
  { signal, allow, extend }: WebMcpOptions,
): Promise<void> {
  if (signal.aborted) return;
  const enabled = tools.filter(tool => !allow || allow.includes(tool.name));
  const has = (name: string) => enabled.some(tool => tool.name === name);
  const modern = typeof window !== 'undefined' && manager === (window as Window & { toolManager?: unknown }).toolManager;
  const active = (other?: AbortSignal) => other && signal !== other ? AbortSignal.any([signal, other]) : signal;

  const call: WebMcpBridge['call'] = async (name, args, other) => {
    if (!has(name)) throw new Error('Unavailable WebMCP tool');
    const requestSignal = active(other);
    requestSignal.throwIfAborted();
    const id = crypto.randomUUID();
    const res = await fetch(endpoint, {
      method: 'POST', signal: requestSignal, credentials: transport.credentials ?? 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args ?? {} } }),
    });
    const { result, error } = await read(res, id, requestSignal);
    requestSignal.throwIfAborted();
    if (error) {
      if (transport.result === 'structured') throw new Error(error.message ?? 'Tool failed');
      return { content: [{ type: 'text', text: error.message ?? 'Tool failed' }], isError: true };
    }
    if (!res.ok || !result || typeof result !== 'object') throw new Error('Invalid MCP result');
    if (transport.result !== 'structured') return result;
    if (result.isError) throw new Error(result.content?.[0]?.text || 'Tool failed');
    const output = result.structuredContent;
    if (!output || typeof output !== 'object' || Array.isArray(output)) throw new Error('Expected structured MCP result');
    return output;
  };

  const register: WebMcpBridge['register'] = async (info, run) => {
    if (signal.aborted) return;
    const { name, title, description, inputSchema, outputSchema, annotations } = info;
    const naturalLanguageProperties = modern ? {
      title, description, inputSchema, outputSchema: outputSchema ?? { type: 'object' },
      // Preserve page-supplied hints. Only an explicit read has an unambiguous mapping.
      annotations: annotations?.readOnlyHint === true && !('effectHint' in annotations)
        ? { ...annotations, effectHint: 'none' } : annotations,
    } : undefined;
    await manager.registerTool({
      name, title, description, inputSchema, annotations, naturalLanguageProperties,
      ...(outputSchema && { outputSchema }),
      async execute(args = {}, options) {
        const execution = active(options?.signal);
        execution.throwIfAborted();
        return run(args, execution);
      },
    }, { signal });
    // Older modelContext implementations require explicit unregistration.
    if (!modern && manager.unregisterTool) {
      const remove = () => { try { manager.unregisterTool!(name); } catch { /* Already removed. */ } };
      if (signal.aborted) remove();
      else signal.addEventListener('abort', remove, { once: true });
    }
  };
  await Promise.allSettled(enabled.map(tool => register(tool, (args, execution) => call(tool.name, args, execution))));
  if (!signal.aborted) await extend?.({ has, call, register });
}

/** Only publicly callable tools are embedded, never a request's principal or a page's cart. */
export function webMcpScript(gateway: AgentGateway): string {
  const tools = gateway.visibleTools(anonymousPrincipal()).map(tool => ({
    name: tool.name, title: tool.title, description: tool.description || tool.title || tool.name,
    inputSchema: toolJsonSchema(tool.inputSchema, gateway.options.mcp?.jsonSchema),
    // Raw mode returns the full MCP envelope, not just structuredContent.
    ...(gateway.options.webMcp?.result === 'structured' && tool.outputSchema && { outputSchema: tool.outputSchema }),
    // Other MCP hints have no direct WebMCP equivalent.
    ...(tool.annotations?.readOnlyHint !== undefined && { annotations: { readOnlyHint: tool.annotations.readOnlyHint } }),
  }));
  const transport = gateway.options.webMcp;
  const config = { credentials: transport?.credentials, result: transport?.result };
  return `/* Generated by agentgate. Registers this site's tools with WebMCP. */
(() => {
  const manager = (${webMcpManager.toString()})();
  if (!manager) return;
  const mount = (options) => (${start.toString()})(manager, ${readWebMcpResponse.toString()},
    ${JSON.stringify(gateway.path('/mcp')).replace(/</g, '\\u003c')}, ${serializeJsonLd(tools)}, ${serializeJsonLd(config)}, options);
  const script = document.currentScript;
  if (script?.dataset?.agentgateManaged === 'true') {
    script.agentGateStart = mount;
    return;
  }
  const ready = mount({ signal: new AbortController().signal });
  try { manager.waitForToolsUntil?.(ready); } catch {}
})();
`;
}

export function mountWebMcp(gateway: AgentGateway): void {
  gateway.document(gateway.path('/webmcp.js'), () => text(webMcpScript(gateway), 'text/javascript; charset=utf-8'));
}
