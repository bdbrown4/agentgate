type Args = Record<string, unknown>;

export interface WebMcpToolInfo {
  name: string;
  title?: string;
  description: string;
  inputSchema: Args;
  /** Schema of the value returned by execute, when known. */
  outputSchema?: Args;
  annotations?: { readOnlyHint?: boolean };
}

export interface WebMcpBridge {
  /** Only names from the anonymous manifest allowed on this page. */
  has(name: string): boolean;
  call<T = unknown>(name: string, args: Args, signal?: AbortSignal): Promise<T>;
  register(info: WebMcpToolInfo, execute: (args: Args, signal: AbortSignal) => unknown): Promise<void>;
}

export interface WebMcpOptions {
  /** Aborting removes the script, requests unregistration, blocks stale calls and cancels pending fetches. */
  signal: AbortSignal;
  /** A subset of the public remote tools. An empty array permits none. */
  allow?: readonly string[];
  /** Register tools that require local page state here. */
  extend?: (bridge: WebMcpBridge) => void | Promise<void>;
}

interface Manager {
  registerTool(tool: WebMcpToolInfo & {
    naturalLanguageProperties?: Omit<WebMcpToolInfo, 'name'> & { outputSchema: Args };
    execute(args?: Args, options?: { signal?: AbortSignal }): Promise<unknown>;
  }, options: { signal: AbortSignal }): void | Promise<void>;
  unregisterTool?(name: string): void;
  waitForToolsUntil?(promise: Promise<void>): void;
}

// Embedded in the generated classic script as well. Do not close over imports.
export function webMcpManager(): Manager | undefined {
  if (typeof document === 'undefined') return;
  const modern = typeof window === 'undefined' ? undefined : (window as Window & { toolManager?: Manager }).toolManager;
  const current = (document as Document & { modelContext?: Manager }).modelContext;
  const legacy = typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { modelContext?: Manager }).modelContext;
  return [modern, current, legacy].find(api => typeof api?.registerTool === 'function');
}

/**
 * Load the gateway's classic script once per page lifecycle. A managed script
 * only provides a start function on its own element. Even a late response on
 * a page that has been left cannot auto-register or pollute another page.
 */
export function loadWebMcp({ src = '/webmcp.js', ...options }: WebMcpOptions & { src?: string }): Promise<void> {
  const manager = webMcpManager();
  const { signal } = options;
  if (!manager || signal.aborted) return Promise.resolve();
  const url = new URL(src, location.href);
  if (url.origin !== location.origin) return Promise.reject(new Error('WebMCP script must be same-origin'));
  const script = document.createElement('script') as HTMLScriptElement & {
    agentGateStart?: (options: WebMcpOptions) => Promise<void>;
  };
  script.src = url.href;
  script.dataset.agentgateManaged = 'true';
  const ready = new Promise<void>((resolve, reject) => {
    signal.addEventListener('abort', () => {
      script.onload = script.onerror = null;
      script.remove();
      resolve();
    }, { once: true });
    script.onerror = () => reject(new Error('Could not load WebMCP script'));
    script.onload = () => {
      if (!script.agentGateStart) return reject(new Error('Expected an AgentGate WebMCP script'));
      resolve(script.agentGateStart(options));
    };
    document.head.appendChild(script);
  });
  try { manager.waitForToolsUntil?.(ready); } catch { /* Optional experimental API. */ }
  return ready;
}
