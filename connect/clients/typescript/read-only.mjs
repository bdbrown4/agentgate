// The fixture exposes state and an isolated browser driver only on loopback.
export async function readOnly({ runReadOnlyContract, ContractFailure }, c) {
  const origin = 'http://127.0.0.1:' + Number(c.port);
  async function post(path, body, headers = { 'Content-Type': 'application/json' }) {
    const response = await fetch(origin + path, {
      method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    return { status: response.status, body: await response.json() };
  }
  try {
    return await runReadOnlyContract({
      tool: 'quote_cart', input: c.input, expected: c.expected,
      observe: async () => (await post('/state', {})).body,
      exchange: request => post(request.path, request.body, request.headers),
      webMcp: async (name, input) => (await post('/browser', { name, input })).body,
      project: c.project ? ({ data, toolError }) => {
        if ((toolError ?? data?.error) === 'insufficient stock') return { unavailable: true };
        return data?.quote;
      } : undefined,
    });
  } catch (e) {
    if (!(e instanceof ContractFailure)) throw e;
    return e.message;
  }
}
