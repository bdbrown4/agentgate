// Optional real-browser check. Playwright serializes this function into the local
// example page. Keep the browser's Tool handles in that page throughout.
export async function exerciseNativeWebMcp({ feature, standalone }) {
  const draft = feature === 'WebMCPv2';
  const legacy = feature === 'WebMCPTesting';
  const page = new AbortController();
  const observer = new AbortController();
  const context = draft ? null : document.modelContext ?? (legacy ? navigator.modelContext : null);
  // Early previews registered with navigator but exposed inspection only via
  // this testing API. Application code never calls the testing API.
  const testing = legacy && !context?.getTools ? navigator.modelContextTesting : null;
  const check = (ok, message) => { if (!ok) throw Error(feature + ': ' + message); };
  if (draft) {
    check(typeof window.toolManager?.registerTool === 'function' &&
      typeof window.ToolSource === 'function', 'ToolManager and ToolSource required');
  } else {
    check(!window.toolManager?.registerTool && typeof context?.registerTool === 'function',
      'modelContext registration required');
    check(testing ? typeof testing.listTools === 'function' && typeof testing.executeTool === 'function'
      : typeof context.getTools === 'function' && typeof context.executeTool === 'function',
      'modelContext invocation required');
  }

  const source = draft ? new ToolSource(window, { signal: observer.signal }) : null;
  let reads = 0;
  async function registerManaged() {
    const { loadWebMcp } = await import('/webmcp.mjs');
    await loadWebMcp({
      signal: page.signal, allow: ['quote_cart', 'stock'],
      async extend({ register }) {
        const tool = { description: 'Test only', inputSchema: { type: 'object' } };
        await register({
          ...tool, name: 'read', annotations: { readOnlyHint: true },
          outputSchema: { type: 'object', properties: { count: { type: 'integer' } } },
        }, () => ({ count: ++reads }));
        await register({ ...tool, name: 'edit', annotations: { readOnlyHint: false } }, () => ({}));
        await register({ ...tool, name: 'no_hint' }, () => ({}));
        if (draft) {
          await register({ ...tool, name: 'caution', annotations: {
            readOnlyHint: true, effectHint: 'unknown', outputTrustHint: 'untrusted',
          } }, () => ({}));
        }
      },
    });
  }
  try {
    if (!standalone) await registerManaged();
    const expected = standalone ? 'quote_cart' : (draft ? 'caution,' : '') + 'edit,no_hint,quote_cart,read';
    const names = tools => tools.map(t => t.name).sort().join(',');
    if (source) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('Timed out waiting for WebMCP tools')), 5000);
        const ready = () => {
          if (names(source.tools) !== expected) return;
          clearTimeout(timer);
          source.removeEventListener('change', ready);
          resolve();
        };
        source.addEventListener('change', ready, { signal: observer.signal });
        ready();
      });
    }
    const listTools = () => testing ? testing.listTools() : context.getTools();
    const tools = source ? source.tools : await listTools();
    check(names(tools) === expected, 'Unexpected public or page-local tools');
    const get = name => tools.find(t => t.name === name);
    const quote = get('quote_cart'), read = get('read');
    if (!legacy) {
      check(quote.outputSchema?.anyOf?.length === 2 &&
        quote.outputSchema.anyOf.every(s => s.properties.totalCents.type === 'integer'), 'Quote schema');
      if (!standalone) check(read.outputSchema?.properties?.count?.type === 'integer', 'Page tool schema');
    }
    // The first testing API only lists the name, description and input schema.
    if (!testing) {
      for (const t of standalone ? [quote] : [quote, read]) {
        check(draft ? t.annotations?.effectHint === 'none' : t.annotations?.readOnlyHint === true, 'Read hint');
      }
      if (draft && !standalone) {
        const hints = get('caution').annotations;
        check(hints.effectHint === 'unknown' && hints.outputTrustHint === 'untrusted', 'Explicit page hints');
      }
      for (const t of standalone ? [] : [get('edit'), get('no_hint')]) {
        check(draft ? (t.annotations?.effectHint ?? 'unknown') === 'unknown' : !t.annotations?.readOnlyHint,
          'No read inference for an edit or a missing hint');
      }
    }
    const call = async (tool, input) => {
      if (source) return tool.execute(input);
      const args = legacy ? JSON.stringify(input) : input;
      const result = testing ? await testing.executeTool(tool.name, args) : await context.executeTool(tool, args);
      return typeof result === 'string' ? JSON.parse(result) : result;
    };
    for (const responseMode of ['full', 'compact']) {
      const result = await call(quote, { quantity: 2, sliced: true, responseMode });
      check(result.totalCents === 2000 && result.currency === 'USD' && result.sliced === true, 'Quote result');
      check(Object.hasOwn(result, 'detail') === (responseMode === 'full'), 'Quote variant');
    }
    const api = testing ? 'navigator (modelContextTesting)' : draft ? 'ToolSource'
      : context === document.modelContext ? 'document' : 'navigator';
    if (standalone) return api;
    check((await call(read, {})).count === 1, 'Page tool result');
    page.abort();
    // Some previews retain stale entries. Neither path may reach the application.
    for (const tool of [read, quote]) {
      let rejected = false;
      try { await call(tool, tool === quote ? { quantity: 2, sliced: true } : {}); }
      catch { rejected = true; }
      check(rejected, 'Stale call should fail');
    }
    check(reads === 1, 'Stale local call reached the handler');
    if (legacy) check(!(await listTools()).length, 'Old modelContext cleanup');
    return api;
  } finally {
    page.abort();
    observer.abort();
  }
}
