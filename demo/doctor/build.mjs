// Bundle only the service entry and the local modules it imports at runtime.
// The internal published-site probe is built from this checkout alongside the CLI.
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const here = realpathSync(fileURLToPath(new URL('.', import.meta.url)));
const project = join(here, 'out', 'doctor');
const entry = 'demo/doctor/api.js';
const modules = new Map();

function collect(id) {
  if (modules.has(id)) return;
  if (!/^(?:sdks\/typescript\/src\/(?:[\w-]+\/)*|demo\/doctor\/)[\w-]+\.js$/.test(id)) {
    throw new Error('Unexpected Doctor module path ' + id);
  }

  // Preserve the relative paths used by the app. Reuse the SDK's normal tsc
  // output and compile only the additional, unpublished service files here.
  let js;
  if (id.startsWith('sdks/typescript/src/')) {
    js = readFileSync(join(here, '../../sdks/typescript/dist', id.slice('sdks/typescript/src/'.length)), 'utf8');
  } else {
    const source = join(here, '../..', id.replace(/\.js$/, '.ts'));
    const result = ts.transpileModule(readFileSync(source, 'utf8'), {
      fileName: source, reportDiagnostics: true,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
        verbatimModuleSyntax: true, rewriteRelativeImportExtensions: true,
      },
    });
    if (result.diagnostics?.length) {
      throw new Error(source + ' ' + ts.flattenDiagnosticMessageText(result.diagnostics[0].messageText, '\n'));
    }
    js = result.outputText;
  }
  modules.set(id, js);

  // Traverse executable imports, including import() and re-exports. Fail the
  // build if a new dependency cannot be packaged without runtime resolution.
  const ast = ts.createSourceFile(id, js, ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS);
  function visit(node) {
    let specifier;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) specifier = node.arguments[0];
    if (specifier) {
      if (!ts.isStringLiteralLike(specifier)) throw new Error('Non-literal import in ' + id);
      const name = specifier.text;
      if (isBuiltin(name)) return;
      if (!/^\.{1,2}\//.test(name)) throw new Error('External dependency ' + name + ' in ' + id);
      collect(posix.join(posix.dirname(id), name));
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
}
collect(entry);

// This directory is disposable. Keep deployment links and settings elsewhere.
mkdirSync(project, { recursive: true });
if (realpathSync(project) !== project || existsSync(join(project, '.vercel'))) {
  throw new Error('Expected an unlinked build directory at ' + project);
}
rmSync(project, { recursive: true });
for (const file of ['package.json', 'vercel.json', 'public/robots.txt']) {
  mkdirSync(dirname(join(project, file)), { recursive: true });
  copyFileSync(join(here, 'deploy', file), join(project, file));
}
for (const [id, js] of modules) {
  const file = join(project, id);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, js);
}
mkdirSync(join(project, 'api'));
writeFileSync(join(project, 'api/index.js'), "export { default } from '../" + entry + "';\n");
console.log('Built demo/doctor/out/doctor with ' + modules.size + ' modules and no runtime dependencies.');
