// Installed-package consumer. The provider counter increments before an injected lost reply.
export async function transaction(require, store, c) {
  const {TransactionJournal, TransactionError} = require('@bdbrown4/agentgate/transactions');
  const {runTransactionContract, TransactionContractFailure} = require('@bdbrown4/agentgate/testing');
  let journal = new TransactionJournal(store), dispatches = 0, lookups = 0, seen;
  async function invoke(route, step) {
    const intent = {...c.intent};
    if (step === 'altered') intent.termsHash = 'b'.repeat(64);
    const permit = () => c.allow !== false && (step !== 'denied' || c.fault === 'bypass');
    const provider = async context => {
      seen = context;
      if (step === 'recover') lookups++;
      else {
        dispatches++;
        if (c.fault === 'extra') dispatches++;
        await new Promise(resolve => setTimeout(resolve, 3));
        if (c.scenario === 'recovery' || c.outcome === 'lost') throw Error('private provider failure');
      }
      const status = c.outcome ?? (['failed', 'cancelled'].includes(c.scenario) ? c.scenario : 'succeeded');
      return status === 'succeeded' ? {status, reference: 'receipt'} : {status};
    };
    try {
      const row = step === 'recover' ? await journal.recover(intent, permit, provider)
        : step === 'inspect' ? await journal.inspect(intent, permit)
        : await journal.execute(intent, route, permit, provider);
      if (!c.scenario) return row;
      if (c.fault === 'transport' && step === 'retry') throw Error('private socket error');
      if (c.fault === 'pending' && step === 'execute') return {status:'running'};
      return {status:row.status, reference:row.reference};
    } catch (error) {
      if (!(error instanceof TransactionError)) throw error;
      return {status:error.code};
    }
  }
  if (!c.scenario) return {result: await invoke(c.route, c.action), dispatches, lookups, seen:seen ?? null};
  try {
    return await runTransactionContract({...c, invoke, observe: () => ({dispatches,lookups}),
      restart: () => {
        if (c.fault === 'restart') throw Error('private startup error');
        journal = new TransactionJournal(store);
      }});
  } catch (err) {
    if (err instanceof TransactionContractFailure) return err.message;
    throw err;
  }
}
