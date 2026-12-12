// One live reconciliation run, end to end:
//
//   1. strict corpus load (manifest, digest, coverage of first/middle/last)
//   2. ONE Savant inference carrying the complete corpus - the decisive step
//   3. deterministic verification of the structured proposal
//   4. the same task over a limited-context retrieval baseline, for comparison
//   5. the verified action through the gateway approval flow, with receipts
//      (one approved, one declined - the declined one must change nothing)
//
// Results are recorded under runs/ as JSON: usage, elapsed time, checks and
// the raw answers. Offline replay of a recorded run: replay.ts.
//
//   npm run contextmax:reconcile
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSavant } from '../savant.ts';
import { runChangeAction, initialState, type ChangeActionArgs } from './action.ts';
import { chunkDocuments, documentsForBaseline, selectForRetrieval, RETRIEVAL_BUDGET_TOKENS } from './baseline.ts';
import { loadCorpusStrict } from './loader.ts';
import { parseProposal } from './proposal.ts';
import type { CorpusManifest } from './generate.ts';
import { baselineSystemPrompt, systemPrompt, userQuestion } from './task.ts';
import { verifyProposal, type Verification } from './verify.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const RUNS_DIR = path.join(here, 'runs');

function printVerification(label: string, verification: Verification): void {
  console.log(`  ${label}: ${verification.factsPassed}/${verification.factsTotal} fact checks, citation accuracy ${verification.citationAccuracy}, citation recall ${verification.citationRecall}`);
  for (const check of verification.checks) {
    console.log(`    ${check.pass ? 'PASS' : 'FAIL'} ${check.id} - ${check.detail}`);
  }
}

function tokenCount(usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }): string {
  if (usage.prompt_tokens === undefined) return 'usage not reported';
  return `${usage.prompt_tokens.toLocaleString('en-US')} prompt + ${(usage.completion_tokens ?? 0).toLocaleString('en-US')} completion tokens (measured)`;
}

async function main(): Promise<void> {
  const manifest: CorpusManifest = JSON.parse(await readFile(path.join(here, 'corpus.manifest.json'), 'utf8'));

  // 1. Load and prove coverage.
  const corpus = await loadCorpusStrict({ corpusDir: path.join(here, 'corpus'), manifest });
  const docPaths = new Set(corpus.documents.map((doc) => doc.path));
  console.log(`Corpus: ${corpus.documents.length} documents, ${corpus.chars.toLocaleString('en-US')} chars (~${corpus.approxTokens.toLocaleString('en-US')} tokens, estimate)`);
  console.log(`Digest: sha256:${corpus.digest}`);
  console.log(`Allowlist: ${manifest.allowlist.join(', ')}; excluded: ${corpus.excluded.length ? corpus.excluded.map((entry) => `${entry.path} (${entry.reason})`).join(', ') : 'none'}`);
  const probes = [corpus.documents[0], corpus.documents[Math.floor(corpus.documents.length / 2)], corpus.documents[corpus.documents.length - 1]];
  console.log(`Coverage: first=${probes[0]?.path} middle=${probes[1]?.path} last=${probes[2]?.path} - all present exactly once`);

  const savant = createSavant({ reasoningEffort: 'low', maxTokens: 8000 });
  const baseUrl = (process.env.SUBQ_BASE_URL ?? 'https://api.subq.ai/v1').replace(/\/+$/, '');
  const route = `${baseUrl}/chat/completions`;
  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const question = userQuestion();
  // A sanitized description of each request - hashes and sizes, never the key
  // or the prompt text itself.
  const requestManifest = (systemText: string) => ({
    model: savant.model,
    route,
    reasoning_effort: 'low',
    max_tokens: 12000,
    messages: [
      { role: 'system', chars: systemText.length, sha256: createHash('sha256').update(systemText).digest('hex') },
      { role: 'user', chars: question.length, sha256: createHash('sha256').update(question).digest('hex') },
    ],
    corpus_digest: `sha256:${corpus.digest}`,
  });

  // 2. The decisive step: ONE request with the complete corpus.
  console.log(`\nDecisive step: one request to ${savant.model} via ${route}`);
  const started = Date.now();
  const decisiveSystem = systemPrompt(corpus.text);
  const answer = await savant.complete({ system: decisiveSystem, user: question, maxTokens: 12000 });
  const elapsedMs = Date.now() - started;
  console.log(`  ${elapsedMs} ms, ${tokenCount(answer.usage)}`);

  // 3. Verify deterministically.
  const parsed = parseProposal(answer.answer);
  const savantVerification = parsed.ok ? verifyProposal(parsed.proposal, docPaths) : null;
  console.log('\nVerification of the full-context proposal:');
  if (!parsed.ok) {
    console.log(`  parse failed: ${parsed.error}`);
  } else {
    printVerification('savant', savantVerification!);
  }

  // 4. The retrieval baseline on the identical task and output contract.
  const chunks = chunkDocuments(documentsForBaseline(corpus.documents));
  const retrieval = selectForRetrieval(chunks, question);
  console.log(`\nRetrieval baseline: ${retrieval.chunks.length} chunks, ${retrieval.chars.toLocaleString('en-US')} chars (~${retrieval.approxTokens.toLocaleString('en-US')} tokens, estimate) of a ${RETRIEVAL_BUDGET_TOKENS.toLocaleString('en-US')} token budget from ${chunks.length} chunks`);
  const baselineStarted = Date.now();
  const baselineSystem = baselineSystemPrompt(retrieval.text);
  const baselineAnswer = await savant.complete({
    system: baselineSystem,
    user: question,
    maxTokens: 12000,
  });
  const baselineElapsedMs = Date.now() - baselineStarted;
  console.log(`  ${baselineElapsedMs} ms, ${tokenCount(baselineAnswer.usage)}`);
  const baselineParsed = parseProposal(baselineAnswer.answer);
  const baselineVerification = baselineParsed.ok ? verifyProposal(baselineParsed.proposal, docPaths) : null;
  console.log('Verification of the retrieval proposal:');
  if (!baselineParsed.ok) {
    console.log(`  parse failed: ${baselineParsed.error}`);
  } else {
    printVerification('baseline', baselineVerification!);
  }

  // 5. The action - only the verified proposal is submitted.
  await mkdir(RUNS_DIR, { recursive: true });
  const statePath = path.join(RUNS_DIR, 'state.json');
  const declinedStatePath = path.join(RUNS_DIR, 'state-declined.json');
  const receiptsPath = path.join(RUNS_DIR, 'receipts.ndjson');
  await rm(receiptsPath, { force: true });
  await writeFile(statePath, JSON.stringify(initialState(), null, 2), 'utf8');
  await writeFile(declinedStatePath, JSON.stringify(initialState(), null, 2), 'utf8');

  let actionArgs: ChangeActionArgs | null = null;
  if (parsed.ok && savantVerification && savantVerification.factsPassed === savantVerification.factsTotal && parsed.proposal.pricing && parsed.proposal.approved_dates) {
    actionArgs = {
      reservation_id: 'R-1042',
      new_start: parsed.proposal.approved_dates.start,
      new_end: parsed.proposal.approved_dates.end,
      kayaks: parsed.proposal.kayaks ?? 0,
      adjusted_total: parsed.proposal.pricing.adjusted_total,
      goodwill_credit: parsed.proposal.pricing.goodwill_credit,
    };
  }

  const approved = actionArgs
    ? await runChangeAction({ args: actionArgs, managerDecision: 'approve', verified: true, statePath, receiptsPath })
    : { status: 'blocked' as const, reason: 'no fully verified proposal to submit' };
  const declined = actionArgs
    ? await runChangeAction({ args: actionArgs, managerDecision: 'deny', verified: true, statePath: declinedStatePath, receiptsPath })
    : { status: 'blocked' as const, reason: 'no fully verified proposal to submit' };
  const declinedStateAfter = JSON.parse(await readFile(declinedStatePath, 'utf8'));
  const declinedUnchanged = JSON.stringify(declinedStateAfter) === JSON.stringify(initialState());

  console.log('\nAction through the gateway approval flow:');
  console.log(`  approved path: ${approved.status}${approved.receipt ? ` - receipt ${approved.receipt.receipt_id}, executed=${approved.receipt.executed}` : ` (${approved.reason})`}`);
  console.log(`  declined path: ${declined.status}${declined.receipt ? ` - receipt ${declined.receipt.receipt_id}, executed=${declined.receipt.executed}` : ` (${declined.reason})`}`);
  console.log(`  declined action left the reservation unchanged: ${declinedUnchanged}`);

  // 6. Record the run.
  const record = {
    run_id: runId,
    at: new Date().toISOString(),
    model: savant.model,
    api_route: route,
    corpus: {
      document_count: corpus.documents.length,
      chars: corpus.chars,
      approx_tokens_estimate: corpus.approxTokens,
      digest: `sha256:${corpus.digest}`,
      allowlist: manifest.allowlist,
      excluded: corpus.excluded,
      coverage: { first: probes[0]?.path, middle: probes[1]?.path, last: probes[2]?.path },
    },
    request_count: { decisive: 1, baseline: 1 },
    request_manifest: { decisive: requestManifest(decisiveSystem), baseline: requestManifest(baselineSystem) },
    savant: {
      elapsed_ms: elapsedMs,
      usage: answer.usage,
      answer: answer.answer,
      parsed: parsed.ok,
      parse_error: parsed.ok ? undefined : parsed.error,
      verification: savantVerification,
    },
    baseline: {
      budget_tokens: RETRIEVAL_BUDGET_TOKENS,
      chunks_selected: retrieval.chunks.length,
      chars: retrieval.chars,
      approx_tokens_estimate: retrieval.approxTokens,
      skipped_over_budget: retrieval.skipped,
      elapsed_ms: baselineElapsedMs,
      usage: baselineAnswer.usage,
      answer: baselineAnswer.answer,
      parsed: baselineParsed.ok,
      parse_error: baselineParsed.ok ? undefined : baselineParsed.error,
      verification: baselineVerification,
    },
    action: {
      approved: { status: approved.status, receipt: approved.receipt },
      declined: { status: declined.status, receipt: declined.receipt, state_unchanged: declinedUnchanged },
    },
    outcome: {
      savant_facts: savantVerification ? `${savantVerification.factsPassed}/${savantVerification.factsTotal}` : 'unparsed',
      baseline_facts: baselineVerification ? `${baselineVerification.factsPassed}/${baselineVerification.factsTotal}` : 'unparsed',
    },
  };
  const runPath = path.join(RUNS_DIR, `${runId}.json`);
  await writeFile(runPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  console.log(`\nRecorded: ${path.relative(here, runPath)}`);
  console.log(`Outcome: Savant ${record.outcome.savant_facts} facts; baseline ${record.outcome.baseline_facts} facts`);
}

await main();
