// Check examples readers copy from Markdown against the declarations from pages:build.
// Nothing is written to the repository or executed by this compiler pass.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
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

// Files that import each other must have the same layout readers create.
// Next.js resolves extensionless imports through its bundler. Node examples
// still need explicit extensions, so we compile those separately.
function prepareExamples(examples) {
  function place(name, file) {
    const entry = examples.find(example => example.name === name);
    assert.ok(entry, 'Missing example ' + name);
    if (file) entry.file = file;
    return entry;
  }

  const quickstart = place('site/guides/quickstart.md block 1', 'library/agentgate.config.ts');
  place('site/guides/fetch.md block 1', 'library/handle.ts');
  const next = place('site/guides/next.md block 1', 'next/agentgate.config.ts');
  next.code = quickstart.code.split('export const gateway')[0] + next.code;
  place('site/guides/next.md block 2', 'next/app/agent/[...path]/route.ts');

  place('README.md block 2', 'shop/agentgate.config.ts');
  const express = place('README.md block 3', 'shop/express.ts');
  express.code = "import express from 'express';\nconst app = express();\n" + express.code;
  place('README.md block 4', 'shop/app/agent/[...path]/route.ts');
  place('README.md block 5', 'shop/server.ts');
  place('docs/guides.md block 2', 'discovery/gateway.ts');
  place('docs/guides.md block 5', 'discovery/route.ts');

  for (const page of ['storefront', 'ucp']) {
    const first = place('docs/' + page + '.md block 1');
    const continuation = place('docs/' + page + '.md block 2');
    continuation.code = first.code + '\n' + continuation.code;
  }

  // Only the bakery excerpts rely on private application helpers. Check
  // their identity so an edit cannot silently exempt a different example.
  for (const page of ['README.md', 'docs/rustbelt-bakehouse.md']) {
    const bakery = place(page + ' block 1');
    assert.match(bakery.code, /'quote_cart'/, bakery.name);
    assert.match(bakery.code, /await quoteCart\(args\)/, bakery.name);
    bakery.syntaxOnly = true;
  }
}

function checkExamples(virtual, resolution) {
  const options = {
    target: ts.ScriptTarget.ES2022, ...resolution,
    moduleDetection: ts.ModuleDetectionKind.Force, strict: true,
    allowImportingTsExtensions: true, noEmit: true, types: ['node'], jsx: ts.JsxEmit.ReactJSX,
  };
  const host = ts.createCompilerHost(options);
  const { readFile, fileExists, directoryExists } = host;
  const directories = new Set([...virtual.keys()].map(dirname));
  host.directoryExists = dir => directories.has(resolve(dir)) || directoryExists(dir);
  host.readFile = (file, ...args) => virtual.get(resolve(file))?.code ?? readFile(file, ...args);
  host.fileExists = file => virtual.has(resolve(file)) || fileExists(file);

  const nextRoutes = options.moduleResolution === ts.ModuleResolutionKind.Bundler;
  const files = [...virtual.keys()].filter(file => virtual.get(file).file.endsWith('/route.ts') === nextRoutes);
  const program = ts.createProgram(files, options, host);
  const errors = [...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics()];
  for (const file of files) {
    const example = virtual.get(file);
    const source = program.getSourceFile(file);
    assert.ok(source, example.name);
    errors.push(...program.getSyntacticDiagnostics(source));
    if (!example.syntaxOnly) errors.push(...program.getSemanticDiagnostics(source));
  }
  if (errors.length) {
    // Positions refer to assembled files. Name the source block a contributor can edit.
    const messages = errors.map(error => {
      const example = error.file && virtual.get(resolve(error.file.fileName));
      const detail = ts.formatDiagnostics([error], host).trim();
      return example ? example.name + ' — ' + detail : detail;
    });
    assert.fail(messages.join('\n'));
  }
}

test('TypeScript examples resolve the SDK, their local files and real framework declarations', t => {
  const files = ['README.md', 'sdks/typescript/README.md', ...markdown('docs'), ...markdown('site/guides')];
  const examples = files.flatMap(snippets);
  prepareExamples(examples);
  const virtual = new Map();
  for (const [i, example] of examples.entries()) {
    example.file ??= 'library/guide-' + i + '.' + example.language;
    const file = resolve(root, 'site', example.file);
    assert.ok(!virtual.has(file), 'Duplicate example path ' + file);
    virtual.set(file, example);
  }
  checkExamples(virtual, { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext });
  checkExamples(virtual, { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler });
  const parsed = examples.filter(example => example.syntaxOnly).length;
  t.diagnostic((examples.length - parsed) + ' type-checked, ' + parsed + ' bakery excerpts parsed only');
});
