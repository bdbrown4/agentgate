// Embedded in the generated classic script as well. Do not close over imports.
export function webMcpManager() {
    if (typeof document === 'undefined')
        return;
    const modern = typeof window === 'undefined' ? undefined : window.toolManager;
    const current = document.modelContext;
    const legacy = typeof navigator === 'undefined' ? undefined : navigator.modelContext;
    return [modern, current, legacy].find(api => typeof api?.registerTool === 'function');
}
/**
 * Load the gateway's classic script once per page lifecycle. A managed script
 * only provides a start function on its own element. Even a late response on
 * a page that has been left cannot auto-register or pollute another page.
 */
export function loadWebMcp({ src = '/webmcp.js', ...options }) {
    const manager = webMcpManager();
    const { signal } = options;
    if (!manager || signal.aborted)
        return Promise.resolve();
    const url = new URL(src, location.href);
    if (url.origin !== location.origin)
        return Promise.reject(new Error('WebMCP script must be same-origin'));
    const script = document.createElement('script');
    script.src = url.href;
    script.dataset.agentgateManaged = 'true';
    const ready = new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => {
            script.onload = script.onerror = null;
            script.remove();
            resolve();
        }, { once: true });
        script.onerror = () => reject(new Error('Could not load WebMCP script'));
        script.onload = () => {
            if (!script.agentGateStart)
                return reject(new Error('Expected an AgentGate WebMCP script'));
            resolve(script.agentGateStart(options));
        };
        document.head.appendChild(script);
    });
    try {
        manager.waitForToolsUntil?.(ready);
    }
    catch { /* Optional experimental API. */ }
    return ready;
}
