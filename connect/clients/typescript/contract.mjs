// The TypeScript reference runs the installed tarball from npm pack.
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { env } from 'node:process';

const require = createRequire(resolve(env.AGENTGATE_TEST_INSTALL ?? 'connect/artifacts/installed', 'test.cjs'));
const sdk = require('@bdbrown4/agentgate');
const withState = backend => require('@bdbrown4/agentgate/state/' + backend);
let store, close;

async function open(kind, table) {
  await close?.();
  close = null;
  if (kind === 'memory') {
    store = new sdk.MemoryStore();
    close = () => store.dispose();
  } else if (kind === 'sqlite') {
    const db = new DatabaseSync(env.AGENTGATE_TEST_SQLITE);
    db.exec('PRAGMA busy_timeout=10000');
    close = () => db.close();
    store = withState(kind).createSqliteStore(db, {table});
  } else if (kind === 'redis') {
    const {createClient} = await import('redis');
    const db = await createClient({url: env.AGENTGATE_TEST_REDIS_URL}).connect();
    close = () => db.close();
    store = withState(kind).createRedisStore(db, {prefix: table + ':'});
  } else if (kind === 'postgres') {
    const {Pool} = await import('pg');
    const db = new Pool({connectionString: env.AGENTGATE_TEST_POSTGRES_URL, max:4});
    close = () => db.end();
    store = withState(kind).createPostgresStore(db, {table});
  } else throw Error('Unknown backend');
  return store.takeIsAtomic;
}

async function command(call) {
  const {op, key='', value, expected} = call;
  const ttl = call.ttlMs != null ? call.ttlMs / 1000 : undefined;
  switch (op) {
    case 'open': return open(call.store, call.namespace);
    case 'race': return Promise.all(Array.from({length: call.count}, () => command(call.request)));
    case 'get': case 'take': case 'delete': case 'list': return store[op](key);
    case 'set': case 'add': return store[op](key, value, ttl);
    case 'compare': return store.compareAndSet(key,expected,value,ttl);
    case 'incr': return store.incr(key,ttl);
    case 'clear': return store.clear();
    default: throw Error('Unknown command');
  }
}
try {
  for await (const line of createInterface({input:process.stdin, terminal:false})) {
    try {
      console.log(JSON.stringify({result: await command(JSON.parse(line)) ?? null}));
    } catch (error) {
      console.error(error);
      console.log(JSON.stringify({error:error.name}));
    }
  }
} finally {
  await close?.();
}
