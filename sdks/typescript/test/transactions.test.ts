import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { MemoryStore } from '../src/state.ts';
import { hashArguments } from '../src/approval.ts';
import { TransactionJournal, transactionClaim, TransactionError, type TransactionIntent } from '../src/transactions.ts';
import { runTransactionContract, TransactionContractFailure, type TransactionContract } from '../src/testing.ts';

const intent: TransactionIntent = {
  merchant: 'shop', subject: 'buyer', purchaseId: 'sale-1', effect: 'capture',
  termsHash: hashArguments({ items:[{ id:'loaf', sliced:true, quantity:2 }], currency:'USD', minor:2000 }),
};
const allow = () => true;
const success = () => ({ status:'succeeded' as const, reference:'receipt' });
const key = 'transactions:v1:' + transactionClaim(intent, 'mcp').key;

test('a lost insert acknowledgement cannot dispatch, even when a new worker takes over', async () => {
  let count = 0;
  const db = new MemoryStore();
  const store = {
    get: db.get.bind(db),
    compareAndSet: db.compareAndSet.bind(db),
    async add<T>(id: string, value: T) {
      await db.add(id, value);
      throw Error('private storage failure');
    },
  };
  const dispatch = () => { count++; return success(); };
  await assert.rejects(new TransactionJournal(store).execute(intent, 'acp', allow, dispatch),
    { name:'TransactionError', message:'Transaction store' });
  const worker = new TransactionJournal(db);
  assert.equal((await worker.execute(intent, 'mcp', allow, dispatch)).status, 'running');
  assert.equal((await worker.recover(intent, allow, () => ({status:'unknown'}))).status, 'running');
  assert.equal(count, 0);
  assert.throws(() => new TransactionJournal({get:db.get.bind(db)}), TransactionError);
});

test('lost completion acknowledgement before and after persistence leaves exactly one dispatch', async () => {
  for (const persisted of [false, true]) {
    const db = new MemoryStore();
    const journal = new TransactionJournal({
      get: db.get.bind(db), add: db.add.bind(db),
      async compareAndSet<T>(id: string, before: T, after: T) {
        if (persisted) await db.compareAndSet(id, before, after);
        throw Error('private storage failure');
      },
    });
    let dispatches = 0, lookups = 0;
    const capture = () => { dispatches++; return success(); };
    await assert.rejects(journal.execute(intent, 'acp', allow, capture), {code:'store'});
    const fresh = new TransactionJournal(db);
    const replay = await fresh.execute(intent, 'ucp', allow, capture);
    assert.equal(replay.status, persisted ? 'succeeded' : 'running');
    const recovered = await fresh.recover(intent, allow, ctx => {
      lookups++;
      assert.deepEqual(ctx, {route:'acp', key:replay.key});
      return success();
    });
    assert.equal(recovered.reference, 'receipt');
    assert.equal(dispatches, 1);
    assert.equal(lookups, persisted ? 0 : 1);
  }
});

test('competing reconciliation never overwrites terminal evidence', async () => {
  for (const resolution of ['same','different','unknown'] as const) {
    const db = new MemoryStore();
    const gateway = new TransactionJournal(db);
    let start!: () => void, finish!: () => void;
    const started = new Promise<void>(r => { start = r; });
    const done = new Promise<void>(r => { finish = r; });
    const stale = gateway.execute(intent, 'store', allow, async () => {
      start();
      await done;
      if (resolution === 'unknown') throw Error('private provider response');
      return { ...success(), reference:resolution === 'same' ? 'receipt' : 'other' };
    });
    await started;
    const row = await gateway.recover(intent, allow, success);
    finish();
    if (resolution === 'different') await assert.rejects(stale, {code:'inconsistent'});
    else assert.deepEqual(await stale, row);
    assert.equal((await gateway.inspect(intent, allow)).reference, 'receipt');
  }
});

test('authorization precedes storage and the bound intent is captured before asynchronous callbacks', async () => {
  const db = new MemoryStore();
  const gateway = new TransactionJournal(db);
  const draft = {...intent};
  const row = await gateway.execute(draft, 'web', async () => { draft.subject = 'mallory'; return true; }, success);
  assert.deepEqual(row, await gateway.inspect(intent, allow));
  await assert.rejects(gateway.inspect(draft, allow), {code:'conflict'});
  await assert.rejects(gateway.recover(draft, () => { throw Error('private auth'); }, success), {code:'forbidden'});
  await assert.rejects(gateway.execute(intent, 'ucp', () => 'true' as any, success), {code:'forbidden'});
  row.status = 'unknown';
  assert.equal((await gateway.inspect(intent, allow)).status, 'succeeded');
  const saved = JSON.stringify(await db.get(key));
  for (const secret of [intent.subject, intent.termsHash, intent.purchaseId]) assert.ok(!saved.includes(secret));
});

test('unknown and malformed processor outcomes stay unresolved until affirmative evidence', async () => {
  for (const bad of [{status:'succeeded'}, {status:'succeeded',reference:'bad ref'},
    {status:'cancelled',reference:'unexpected'}, null, {status:'nonsense'}]) {
    const gateway = new TransactionJournal(new MemoryStore());
    assert.equal((await gateway.execute(intent, 'http', allow, () => bad as any)).status, 'unknown');
    assert.equal((await gateway.recover(intent, allow, () => bad as any)).status, 'unknown');
    assert.equal((await gateway.execute(intent, 'other', allow, success)).status, 'unknown');
    assert.equal((await gateway.recover(intent, allow, success)).status, 'succeeded');
  }
});

test('the runner drains concurrent writes and checks independent state even after adapter failure', async () => {
  let attempts = 0, complete = 0;
  const spec: TransactionContract = {
    scenario:'race', routes:['mcp','acp'], before:{charges:0}, after:{charges:1}, reference:'receipt',
    observe: () => ({charges:complete}),
    async invoke(route, step) {
      if (step === 'denied') return {status:'forbidden'};
      attempts++;
      if (route === 'mcp') throw Error('private socket error');
      await new Promise(r => setImmediate(r));
      complete++;
      return success();
    },
  };
  await assert.rejects(runTransactionContract(spec), (e: unknown) =>
    e instanceof TransactionContractFailure && e.message === 'Transaction contract failed: execute/invoke' && !e.cause);
  assert.equal(attempts,2);
  assert.equal(complete,1);
});
