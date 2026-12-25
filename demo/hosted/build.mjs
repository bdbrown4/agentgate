// Create a deployable project containing only the public catalog and published
// SDK. No storefront, test clients, development credentials or build tools.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import ts from 'typescript';

const here = fileURLToPath(new URL('.', import.meta.url));
const out = join(here, 'out', 'catalog');
const manifest = JSON.parse(readFileSync(join(here, 'deploy/package.json'), 'utf8'));
const sdk = '@bdbrown4/agentgate';
mkdirSync(join(out, 'api'), { recursive: true });
for (const file of ['package.json', 'package-lock.json', 'vercel.json']) {
  copyFileSync(join(here, 'deploy', file), join(out, file));
}
copyFileSync(join(here, 'deploy/entry.js'), join(out, 'api/index.js'));
for (const [source, file] of [['vercel', 'adapter'], ['counts', 'counts'], ['service', 'service'], ['home', 'home'], ['../showcase/catalog', 'catalog']]) {
  const input = readFileSync(join(here, source + '.ts'), 'utf8')
    .replaceAll("'../../sdks/typescript/src/index.ts'", "'" + sdk + "'")
    .replaceAll("'../showcase/catalog.ts'", "'./catalog.js'")
    .replaceAll("'./service.ts'", "'./service.js'")
    .replaceAll("'./counts.ts'", "'./counts.js'")
    .replaceAll("'./home.ts'", "'./home.js'");
  const built = ts.transpileModule(input, { compilerOptions: {
    module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, verbatimModuleSyntax: true,
  } });
  writeFileSync(join(out, file + '.js'), built.outputText);
}
console.log('Built demo/hosted/out/catalog using ' + sdk + '@' + manifest.dependencies[sdk]);
