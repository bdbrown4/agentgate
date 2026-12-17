/** Message parts for AgentGate's A2A handler. The gateway converts these to the caller's revision. */
export type A2AReplyPart = { kind: 'text'; text: string } | { kind: 'data'; data: object };

/** Check the requested A2A output modes before performing work for a message. */
export function a2aReplyModes(acceptedOutputModes?: readonly string[]) {
  const modes = new Set(acceptedOutputModes?.map(mode => mode.split(';', 1)[0].trim().toLowerCase()));
  const all = !modes.size || modes.has('*/*');
  const text = all || modes.has('text/plain') || modes.has('text/*');
  const data = all || modes.has('application/json') || modes.has('application/*');
  return { text, data, supported: text || data };
}

/**
 * Supply a public JSON object for success, or a safe string for an error.
 * Keep JSON text first for existing readers unless the caller requests data alone.
 */
export function a2aReplyParts(value: object | string, acceptedOutputModes?: readonly string[]): A2AReplyPart[] {
  const { text, data, supported } = a2aReplyModes(acceptedOutputModes);
  if (typeof value === 'string') {
    return data && !text ? [{ kind: 'data', data: { error: value } }] : [{ kind: 'text', text: value }];
  }
  if (!supported) return [{ kind: 'text', text: 'Please request text/plain or application/json.' }];
  const parts: A2AReplyPart[] = [];
  if (text) parts.push({ kind: 'text', text: JSON.stringify(value) });
  if (data) parts.push({ kind: 'data', data: value });
  return parts;
}
