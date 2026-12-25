/** Client libraries like pg emit asynchronous connection errors outside query promises. */
export function observeConnection(client: unknown, label: string): void {
  const emitter = client as {
    on?: (event: string, handler: () => void) => unknown;
    listenerCount?: (event: string) => number;
  };
  if (typeof emitter.on !== 'function' || emitter.listenerCount?.('error')) return;
  // Never print the URL, provider error message or connection credentials.
  emitter.on('error', () => console.warn('AgentGate ' + label + ' connection error'));
}
