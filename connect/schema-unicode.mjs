// The four parsers and matchers are native. This table supplies Unicode property
// aliases and scalar ranges only. No JS code or regex text is evaluated by them.
// Refresh with Node using Unicode 17.0. Put the two 17.0.0 UCD text files and
// Unicode license in connect/artifacts/unicode, then run this script. CI can
// compare all four embedded copies offline on any Node version.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const targets = ['python/src/agentgate_connect', 'dotnet/AgentGate.Connect', 'go/gateway', 'rust/src/gateway']
  .map(dir => new URL('../sdks/' + dir + '/unicode-17.json', import.meta.url));
const hash = text => createHash('sha256').update(text).digest('hex');

if (process.argv.includes('--check')) {
  for (const file of targets) {
    const bytes = readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
    if (hash(bytes) !== 'b3ffcc9c353400430606f068002bf45ad801df73dcc04f5263d25f8d46bff037') throw Error('Wrong property table at ' + file.pathname);
  }
} else {
  if (process.versions.unicode !== '17.0') throw Error('Regeneration requires a Unicode 17.0 build of Node');
  const source = (name, digest) => {
    const file = new URL('artifacts/unicode/' + name + '.txt', import.meta.url);
    const data = readFileSync(file);
    if (hash(data) !== digest) throw Error('Wrong Unicode input ' + name);
    return data.toString('utf8');
  };
  function rows(file, expected) {
    return source(file, expected).split('\n').map(line => line.split('#')[0].trim())
      .filter(Boolean).map(s => s.split(';').map(p => p.trim()));
  }
  const scalarRuns = [];
  for (const [lo, hi] of [[0, 0xd800], [0xe000, 0x110000]]) {
    let run = '';
    for (let i=lo; i<hi; i+=8192) {
      run += String.fromCodePoint(...Array.from({ length: Math.min(8192,hi-i) }, (_,j) => i+j));
    }
    scalarRuns.push(run);
  }
  const aliases = Object.create(null), ranges = [];
  const seen = new Map();
  function add(names) {
    let id;
    for (const name of names) {
      let matcher;
      try { matcher = new RegExp('\\p{' + name + '}+', 'gu'); } catch { continue; }
      if (id === undefined) {
        const edges = [];
        for (const run of scalarRuns) for (const [s] of run.matchAll(matcher)) {
          const end = s.length - (/[\uDC00-\uDFFF]/.test(s.at(-1)) ? 2 : 1);
          edges.push(s.codePointAt(0), s.codePointAt(end)+1);
        }
        const key = edges.join(',');
        if (!seen.has(key)) { seen.set(key, ranges.length); ranges.push(edges); }
        id = seen.get(key);
      }
      aliases[name] = id;
    }
  }
  for (const name of ['Any','ASCII','Assigned']) add([name]);
  for (const aliases of rows('PropertyAliases','4441f573caf952ffece1d7c892e7715bd7136dfc26f96eb6f268bf1e474715fb')) add(aliases);
  for (const [type,...values] of rows('PropertyValueAliases','64e9a5f76f7a1e8b5a47d6a1f9a26522a251208f5276bdfa1559dac7cf2e827a')) {
    if (type === 'gc') add(values.flatMap(v => [v,'gc='+v,'General_Category='+v]));
    if (type === 'sc') {
      add(values.flatMap(v => ['Script='+v,'sc='+v]));
      add(values.flatMap(v => ['Script_Extensions='+v,'scx='+v]));
    }
  }
  const license = source('license','e7a93b009565cfce55919a381437ac4db883e9da2126fa28b91d12732bc53d96');
  const table = { unicode: '17.0', source: 'https://www.unicode.org/Public/17.0.0/ucd/', license, aliases, ranges };
  const bytes = JSON.stringify(table) + '\n';
  console.log(Object.keys(aliases).length, 'property labels', ranges.length, 'unique sets', hash(bytes));
  for (const file of targets) writeFileSync(file, bytes);
}
