// Tests for the long-context reconciliation workflow: deterministic corpus,
// strict loading, the proposal parser, the verifier, the retrieval baseline
// and the approval-gated action.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeAnswerKey, priceMovedReservation, renderDocuments } from '../../../demo/contextmax/reconcile/scenario.ts';
import { manifestDigest, sha256 } from '../../../demo/contextmax/reconcile/generate.ts';
import type { CorpusManifest } from '../../../demo/contextmax/reconcile/generate.ts';
import { loadCorpusStrict } from '../../../demo/contextmax/reconcile/loader.ts';
import { parseProposal, type Proposal } from '../../../demo/contextmax/reconcile/proposal.ts';
import { verifyProposal } from '../../../demo/contextmax/reconcile/verify.ts';
import { chunkDocuments, selectForRetrieval, RETRIEVAL_BUDGET_CHARS } from '../../../demo/contextmax/reconcile/baseline.ts';
import { initialState, runChangeAction } from '../../../demo/contextmax/reconcile/action.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const reconcileDir = path.join(here, '../../..', 'demo', 'contextmax', 'reconcile');
const corpusDir = path.join(reconcileDir, 'corpus');

async function loadManifest(): Promise<CorpusManifest> {
  return JSON.parse(await readFile(path.join(reconcileDir, 'corpus.manifest.json'), 'utf8'));
}

function perfectProposal(): Proposal {
  const pricing = priceMovedReservation();
  return {
    decision: 'approve_alternative',
    approved_dates: { start: '2027-08-01', end: '2027-08-03' },
    kayaks: 2,
    pricing: { ...pricing, goodwill_credit: 'forfeited' },
    citations: [
      { claim: 'July 25-27 has one tandem available', source: 'schedule/july-availability.md' },
      { claim: 'M-31 extends the repair window', source: 'memos/2027-06-28-hull-repairs-update.md' },
      { claim: 'August 1-3 has both kayaks', source: 'schedule/august-availability.md' },
      { claim: 'The credit is forfeited by modification', source: 'policies/goodwill-credits.md' },
      { claim: 'Peak rate and loyalty', source: 'policies/rates.md' },
      { claim: 'Waiver is 12% of the discounted rental', source: 'policies/damage-waiver.md' },
      { claim: 'Change fee is $15', source: 'policies/reservation-changes.md' },
    ],
    unresolved: ['Customer must confirm August 1-3.'],
  };
}

test('the corpus is deterministic and matches its manifest', async () => {
  const first = renderDocuments();
  const second = renderDocuments();
  assert.deepEqual(first, second);
  const manifest = await loadManifest();
  assert.equal(manifest.documents.length, first.length);
  const digest = manifestDigest(first.map((doc) => ({ path: doc.path, sha256: sha256(doc.text) })));
  assert.equal(digest, manifest.digest);
});

test('the answer key is computed from the facts, not hardcoded', () => {
  const key = computeAnswerKey();
  const pricing = priceMovedReservation();
  assert.equal(pricing.rental_subtotal, 510);
  assert.equal(pricing.loyalty_discount, 51);
  assert.equal(pricing.damage_waiver, 55.08);
  assert.equal(pricing.adjusted_total, 529.08);
  assert.equal(key.pricing.adjusted_total, pricing.adjusted_total);
  assert.equal(key.pricing.goodwill_credit, 'forfeited');
});

test('the strict loader accepts the real corpus and reports coverage', async () => {
  const manifest = await loadManifest();
  const corpus = await loadCorpusStrict({ corpusDir, manifest });
  assert.equal(corpus.documents.length, manifest.documents.length);
  assert.equal(corpus.digest, manifest.digest);
  assert.match(corpus.text, /=== index\.md ===/);
  assert.equal(corpus.excluded.length, 0);
});

test('the strict loader refuses a missing document', async () => {
  const manifest = await loadManifest();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentgate-corpus-'));
  try {
    for (const doc of manifest.documents) {
      if (doc.path === 'policies/rates.md') continue;
      const target = path.join(dir, doc.path);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, 'x');
    }
    await assert.rejects(loadCorpusStrict({ corpusDir: dir, manifest }), /missing documents: policies\/rates\.md/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the strict loader refuses an edited document and an unexpected file', async () => {
  const manifest = await loadManifest();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentgate-corpus-'));
  try {
    for (const doc of manifest.documents) {
      const target = path.join(dir, doc.path);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, doc.path === 'policies/rates.md' ? 'tampered' : 'x');
    }
    await assert.rejects(loadCorpusStrict({ corpusDir: dir, manifest }), /document changed since the manifest was generated/);

    const rates = manifest.documents.find((doc: { path: string }) => doc.path === 'policies/rates.md');
    await writeFile(path.join(dir, 'policies/rates.md'), await readFile(path.join(corpusDir, 'policies/rates.md'), 'utf8'));
    await writeFile(path.join(dir, 'extra.md'), 'not declared');
    await assert.rejects(loadCorpusStrict({ corpusDir: dir, manifest }), /unexpected document: extra\.md/);
    assert.ok(rates);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the strict loader never truncates: it fails when the corpus is over the limit', async () => {
  const manifest = await loadManifest();
  await assert.rejects(loadCorpusStrict({ corpusDir, manifest, maxChars: 1000 }), /larger than the 1,000 char limit/);
});

test('the proposal parser accepts contract JSON and rejects bad shapes', () => {
  const good = parseProposal('```json\n' + JSON.stringify(perfectProposal()) + '\n```');
  assert.equal(good.ok, true);
  if (good.ok) assert.equal(good.proposal.pricing?.adjusted_total, 529.08);

  assert.equal(parseProposal('no json here').ok, false);
  assert.equal(parseProposal('{"decision":"maybe"}').ok, false);
  assert.equal(parseProposal(JSON.stringify({ decision: 'approve_alternative', pricing: { rental_subtotal: 'lots' } })).ok, false);
});

test('the verifier passes a correct proposal and fails the decisive mistakes', async () => {
  const manifest = await loadManifest();
  const docPaths = new Set(manifest.documents.map((doc: { path: string }) => doc.path));

  const good = verifyProposal(perfectProposal(), docPaths);
  assert.equal(good.factsPassed, good.factsTotal);
  assert.equal(good.incorrectInclusions, 0);
  assert.equal(good.citationAccuracy, 1);
  assert.equal(good.citationRecall, 1);

  const wrongDates = perfectProposal();
  wrongDates.approved_dates = { start: '2027-07-25', end: '2027-07-27' };
  const datesCheck = verifyProposal(wrongDates, docPaths).checks.find((check) => check.id === 'dates');
  assert.equal(datesCheck?.pass, false);

  const wrongCredit = perfectProposal();
  if (wrongCredit.pricing) wrongCredit.pricing.goodwill_credit = 'applied';
  assert.equal(verifyProposal(wrongCredit, docPaths).checks.find((check) => check.id === 'goodwill_credit')?.pass, false);

  const badCitation = perfectProposal();
  badCitation.citations.push({ claim: 'made up', source: 'policies/does-not-exist.md' });
  assert.ok(verifyProposal(badCitation, docPaths).citationAccuracy < 1);
});

test('retrieval stays inside its budget and covers less than the whole corpus', async () => {
  const manifest = await loadManifest();
  const corpus = await loadCorpusStrict({ corpusDir, manifest });
  const chunks = chunkDocuments(corpus.documents.map((doc) => ({ path: doc.path, text: doc.text })));
  assert.ok(chunks.length > 20);
  const retrieval = selectForRetrieval(chunks, 'move reservation R-1042 from July 18-20 to July 25-27, price it, is the $60 credit still good?');
  assert.ok(retrieval.chars <= RETRIEVAL_BUDGET_CHARS);
  assert.ok(retrieval.chars < corpus.chars);
  assert.ok(retrieval.chunks.length > 0);
});

test('the approval-gated action executes only after an approval and never on a denial', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentgate-action-'));
  try {
    const statePath = path.join(dir, 'state.json');
    const receiptsPath = path.join(dir, 'receipts.ndjson');
    await writeFile(statePath, JSON.stringify(initialState(), null, 2));
    const args = { reservation_id: 'R-1042', new_start: '2027-08-01', new_end: '2027-08-03', kayaks: 2, adjusted_total: 529.08, goodwill_credit: 'forfeited' as const };

    const denied = await runChangeAction({ args, managerDecision: 'deny', verified: true, statePath, receiptsPath });
    assert.equal(denied.status, 'declined');
    assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')), initialState());

    const approved = await runChangeAction({ args, managerDecision: 'approve', verified: true, statePath, receiptsPath });
    assert.equal(approved.status, 'executed');
    const after = JSON.parse(await readFile(statePath, 'utf8'));
    assert.equal(after.start, '2027-08-01');
    assert.equal(after.balance_due, 529.08);
    assert.equal(approved.receipt?.executed, true);

    const blocked = await runChangeAction({ args, managerDecision: 'approve', verified: false, statePath, receiptsPath });
    assert.equal(blocked.status, 'blocked');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
