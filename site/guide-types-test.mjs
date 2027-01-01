// Check examples readers copy from Markdown against the declarations from pages:build.
// Nothing is written to the repository or executed by this compiler pass.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
function markdown(directory) {
  return readdirSync(resolve(root, directory))
    .filter(file => file.endsWith('.md'))
    .map(file => directory + '/' + file);
}

function snippets(page) {
  const source = readFileSync(resolve(root, page), 'utf8');
  return [...source.matchAll(/^```(tsx?)\r?\n([\s\S]*?)^```/gm)].map(([, language, code], index) => ({
    name: page + ' block ' + (index + 1), code, language,
  }));
}

// Application code, framework-specific imports and JSX need their host project.
// Keep parsing these excerpts, but don't supply fake SDK or framework types.
function needsHost({ name, language, code }) {
  return language === 'tsx' || /from ['"](express|yaml)['"]/.test(code)
    || /from ['"](@\/agentgate\.config|\.\.\/\.\.\/\.\.\/agentgate\.config|\.\/gateway)['"]/.test(code)
    || ['README.md block 1', 'README.md block 3', 'docs/rustbelt-bakehouse.md block 1'].includes(name);
}

test('TypeScript examples parse and standalone guides type-check against the SDK', t => {
  const files = ['README.md', 'sdks/typescript/README.md', ...markdown('docs'), ...markdown('site/guides')];
  const examples = files.flatMap(snippets);
  const named = name => {
    const example = examples.find(entry => entry.name === name);
    assert.ok(example, 'Missing example ' + name);
    return example;
  };

  // Recreate the file relationships described in the guides.
  const quickstart = named('site/guides/quickstart.md block 1');
  const fetchHandler = named('site/guides/fetch.md block 1');
  const next = named('site/guides/next.md block 1');
  next.code = quickstart.code.split('export const gateway')[0] + next.code;
  for (const page of ['storefront', 'ucp']) {
    const first = named('docs/' + page + '.md block 1');
    const continuation = named('docs/' + page + '.md block 2');
    continuation.code = first.code + '\n' + continuation.code;
  }

  const virtual = new Map();
  for (const [i, example] of examples.entries()) {
    const file = example === quickstart ? 'agentgate.config.ts'
      : example === fetchHandler ? 'handle.ts' : 'guide-' + i + '.' + example.language;
    virtual.set(resolve(root, 'site', file), example);
  }
  const options = {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
    moduleDetection: ts.ModuleDetectionKind.Force, strict: true, skipLibCheck: true,
    allowImportingTsExtensions: true, noEmit: true, types: ['node'], jsx: ts.JsxEmit.Preserve,
  };
  const host = ts.createCompilerHost(options);
  const { readFile, fileExists } = host;
  host.readFile = (file, ...args) => virtual.get(resolve(file))?.code ?? readFile(file, ...args);
  host.fileExists = file => virtual.has(resolve(file)) || fileExists(file);
  const program = ts.createProgram([...virtual.keys()], options, host);
  const errors = [...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics()];
  let checked = 0;
  for (const [file, example] of virtual) {
    const source = program.getSourceFile(file);
    assert.ok(source, example.name);
    errors.push(...program.getSyntacticDiagnostics(source));
    if (!needsHost(example)) {
      checked++;
      errors.push(...program.getSemanticDiagnostics(source));
    }
  }
  t.diagnostic(checked + ' type-checked, ' + (examples.length - checked) + ' host excerpts parsed only');
  const format = { ...host, getCurrentDirectory: () => root, getCanonicalFileName: file => virtual.get(resolve(root, file))?.name ?? file };
  assert.equal(errors.length, 0, ts.formatDiagnostics(errors, format));
});
