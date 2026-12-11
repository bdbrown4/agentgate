// Ask questions against a whole corpus from the command line.
//
//   CORPUS_ROOTS="C:/dev/bens-blog/src/content/blog,C:/dev/portfolio-site/src" \
//     npm run contextmax:ask -- "What have I written about agents?"
//
// Each question is ONE Savant request carrying every document - the
// printed token count is what the model actually saw.
import { corpusSummary, loadCorpus, type CorpusRoot } from './corpus.ts';
import { createSavant } from './savant.ts';

const questions = process.argv.slice(2).filter((arg) => !arg.startsWith('-'));

const rawRoots = process.env.CORPUS_ROOTS ?? '.';
const roots: CorpusRoot[] = rawRoots
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean)
  .map((entry) => {
    const [dir, extensions] = entry.split('|');
    return { path: dir, extensions: extensions ? extensions.split(/[;:]/).map((ext) => (ext.startsWith('.') ? ext : `.${ext}`)) : undefined };
  });

const corpus = await loadCorpus(roots);
console.log(`Corpus: ${corpusSummary(corpus)}`);
console.log(`Roots:  ${corpus.roots.join(', ')}`);

if (!questions.length) {
  console.log('Usage: npm run contextmax:ask -- "question" ["another question"]');
  process.exit(0);
}

const savant = createSavant();
console.log(`Model:  ${savant.model} (one request per question, whole corpus each time)\n`);

for (const question of questions) {
  const started = Date.now();
  const result = await savant.ask({ corpus, question });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`Q: ${question}`);
  console.log(result.answer);
  console.log(
    `   [${result.documents} documents, prompt ${result.usage.prompt_tokens?.toLocaleString('en-US') ?? '?'} tokens, completion ${result.usage.completion_tokens ?? '?'}, ${seconds}s]\n`,
  );
}
