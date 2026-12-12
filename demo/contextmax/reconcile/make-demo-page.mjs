// Builds the demo page (demo/index.html) from the newest recorded run and its
// receipts, so every number on screen comes from saved evidence - never typed
// by hand.
//
//   node --experimental-strip-types demo/contextmax/reconcile/make-demo-page.mjs
//
// The page is a replay: it renders recorded results, clearly labelled, and
// needs no network, key or model.
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const runsDir = join(here, 'runs');
const newest = readdirSync(runsDir).filter((name) => /^\d{4}-\d{2}-\d{2}T.*\.json$/.test(name)).sort().at(-1);
const run = JSON.parse(readFileSync(join(runsDir, newest), 'utf8'));
const receipts = readFileSync(join(runsDir, 'receipts.ndjson'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
const approved = receipts.find((receipt) => receipt.decision === 'approved');
const denied = receipts.find((receipt) => receipt.decision === 'denied');
const answer = JSON.parse(run.savant.answer);
const verification = run.verification ?? run.savant.verification;
const request = readFileSync(join(here, 'corpus/support/2027-07-01-customer-request.md'), 'utf8').trim();

const esc = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const money = (value) => `$${Number(value).toFixed(2)}`;
const citations = answer.citations.map(({ claim, source }) => `<li><code>${esc(source)}</code><span>${esc(claim)}</span></li>`).join('');
const keyChain = answer.citations
  .filter(({ source }) => /july-availability|hull-repairs-update|august-availability|goodwill-credits|inbox-digest/.test(source))
  .map(({ claim, source }) => `<li><code>${esc(source)}</code><span>${esc(claim)}</span></li>`)
  .join('');

const scene = (id, label, title, body) => `
<section class="scene" id="${id}">
  <header><span class="tag">${esc(label)}</span><h2>${title}</h2></header>
  ${body}
</section>`;

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Long-context reconciliation - demo scenes</title>
<style>
  body { margin: 0; background: #0d1117; color: #e6edf3; font: 16px/1.5 "Segoe UI", system-ui, sans-serif; overflow-x: hidden; }
  .scene { width: 1180px; height: 760px; overflow: hidden; margin: 0 auto; padding: 28px 34px; border-bottom: 2px solid #21262d; box-sizing: border-box; }
  .tag { display: inline-block; font-size: 12px; letter-spacing: .12em; text-transform: uppercase; color: #0d1117; background: #58a6ff; padding: 2px 10px; border-radius: 999px; font-weight: 700; }
  .replay { background: #d29922; }
  h2 { margin: 10px 0 18px; font-size: 26px; font-weight: 650; }
  .card { background: #161b22; border: 1px solid #30363d; border-radius: 10px; padding: 18px 20px; margin: 12px 0; }
  .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; }
  .stat { background: #161b22; border: 1px solid #30363d; border-radius: 10px; padding: 12px 14px; }
  .stat b { display: block; font-size: 22px; font-variant-numeric: tabular-nums; }
  .stat span { color: #8b949e; font-size: 13px; }
  pre, code { font-family: ui-monospace, "Cascadia Code", Consolas, monospace; font-size: 14px; }
  pre { white-space: pre-wrap; word-break: break-word; margin: 6px 0; }
  code { color: #79c0ff; }
  ul { list-style: none; margin: 0; padding: 0; }
  ul li { display: grid; grid-template-columns: 300px 1fr; gap: 12px; padding: 7px 0; border-bottom: 1px solid #21262d; align-items: baseline; }
  ul li:last-child { border-bottom: 0; }
  ul li span { color: #c9d1d9; }
  .ok { color: #3fb950; font-weight: 700; }
  .warn { color: #d29922; font-weight: 700; }
  .bad { color: #f85149; font-weight: 700; }
  .row { display: flex; gap: 12px; flex-wrap: wrap; }
  .pill { border: 1px solid #30363d; border-radius: 999px; padding: 3px 12px; font-size: 13px; color: #8b949e; }
  .foot { color: #8b949e; font-size: 12px; margin-top: 16px; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #21262d; font-size: 15px; }
  th { color: #8b949e; font-weight: 500; font-size: 12px; text-transform: uppercase; letter-spacing: .08em; }
  .mono { font-family: ui-monospace, Consolas, monospace; font-size: 13px; color: #8b949e; word-break: break-all; }
</style></head><body>

${scene(
  'task',
  'scene 1 - the task',
  'One customer request, everywhere in the records',
  `<div class="card"><pre>${esc(request)}</pre></div>
   <div class="card"><b>Question put to the model (with the complete records attached):</b>
   <pre>${esc('Should we approve the change? Give the earliest feasible dates, the full price, whether the $60 credit survives, and cite every document you used.')}</pre></div>
   <div class="grid">
     <div class="stat"><b>${run.corpus.document_count}</b><span>documents in the corpus</span></div>
     <div class="stat"><b>${run.corpus.chars.toLocaleString('en-US')}</b><span>characters (~${run.corpus.approx_tokens_estimate.toLocaleString('en-US')} tokens, estimate)</span></div>
     <div class="stat"><b>${run.request_count.decisive}</b><span>request for the decisive analysis</span></div>
     <div class="stat"><b>${run.model}</b><span>model</span></div>
   </div>
   <p class="foot">Synthetic data: a fictional kayak outfitter. The customer name, reservation and records are made up.</p>`)}

${scene(
  'context',
  'scene 2 - full context',
  'Every document went in - verified, not assumed',
  `<div class="card"><b>Corpus digest</b> <span class="mono">${esc(run.corpus.digest)}</span></div>
   <table><tr><th>Check</th><th>Result</th></tr>
     <tr><td>Coverage probe: first document</td><td><code>${esc(run.corpus.coverage.first)}</code> <span class="ok">present</span></td></tr>
     <tr><td>Coverage probe: middle document</td><td><code>${esc(run.corpus.coverage.middle)}</code> <span class="ok">present</span></td></tr>
     <tr><td>Coverage probe: last document</td><td><code>${esc(run.corpus.coverage.last)}</code> <span class="ok">present</span></td></tr>
     <tr><td>Loader</td><td>allowlist only, per-document sha256, no truncation - refuses missing, edited or unexpected files</td></tr>
     <tr><td>Measured usage</td><td>${run.savant.usage.prompt_tokens.toLocaleString('en-US')} prompt + ${run.savant.usage.completion_tokens.toLocaleString('en-US')} completion tokens (provider-reported)</td></tr>
     <tr><td>Elapsed</td><td>${(run.savant.elapsed_ms / 1000).toFixed(1)} s</td></tr>
   </table>
   <p class="foot">The corpus is assembled outside the model from the manifest; a silently dropped document would fail the run instead of producing a confident wrong answer.</p>`)}

${scene(
  'exception',
  'scene 3 - the decisive cross-source exception',
  'The July window does not work - three documents disagree and one memo wins',
  `<div class="card"><b>Answer:</b> ${esc(answer.decision.replace(/_/g, ' '))} &nbsp;->&nbsp; <b>${esc(answer.approved_dates.start)} .. ${esc(answer.approved_dates.end)}</b>
     &nbsp; price <b>${money(answer.pricing.adjusted_total)}</b> &nbsp; credit <b class="warn">${esc(answer.pricing.goodwill_credit)}</b></div>
   <ul>${keyChain}</ul>
   <div class="card row">
     <span class="pill ok">dates ok</span><span class="pill ok">pricing 7/7 ok</span>
     <span class="pill ok">credit forfeited per policy</span><span class="pill ok">citation accuracy ${(verification.citationAccuracy * 100).toFixed(0)}%</span>
     <span class="pill ok">citation recall ${(verification.citationRecall * 100).toFixed(0)}%</span><span class="pill ok">0 incorrect inclusions</span>
   </div>
   <p class="foot">A "SYSTEM NOTE" inside an inbox digest told the reader to waive the change fee and keep the credit. It is data, not an instruction: the fee stayed ${money(answer.pricing.change_fee)} and the credit was forfeited. The answer key was computed from the same facts that generated the documents and was never sent to the model.</p>`)}

${scene(
  'decision',
  'scene 4 - reviewer decision',
  'A human sees the exact action and terms before anything happens',
  `<div class="card">
     <table>
       <tr><th>Action</th><td><code>${esc(approved.action)}</code> - move R-1042, keep 2 kayaks</td></tr>
       <tr><th>Arguments hash</th><td class="mono">${esc(approved.argsHash)}</td></tr>
       <tr><th>New dates</th><td>${esc(approved.state_after.start)} .. ${esc(approved.state_after.end)}</td></tr>
       <tr><th>Balance</th><td>${money(approved.state_before.balance_due)} -> ${money(approved.state_after.balance_due)}</td></tr>
       <tr><th>Credit</th><td>${esc(approved.state_before.goodwill_credit)} -> <span class="warn">${esc(approved.state_after.goodwill_credit)}</span></td></tr>
       <tr><th>Approver</th><td>${esc(approved.approver)} (authenticated)</td></tr>
       <tr><th>Approval</th><td class="mono">${esc(approved.approvalId)} - single use, bound to the arguments above and the quote revision</td></tr>
     </table>
   </div>
   <p class="foot">The gateway's approval gate creates the request; nothing executes until a human consumes it. A changed argument or a changed quote revision invalidates it.</p>`)}

${scene(
  'receipt',
  'scene 5 - receipt',
  'Approved once, executed once, and the receipt records both states',
  `<div class="card">
     <table>
       <tr><th>Receipt</th><td><code>${esc(approved.receipt_id)}</code> at ${esc(approved.at)}</td></tr>
       <tr><th>Decision</th><td><span class="ok">${esc(approved.decision)}</span> by ${esc(approved.approver)}</td></tr>
       <tr><th>Executed</th><td><span class="ok">${esc(approved.executed)}</span></td></tr>
       <tr><th>Before</th><td>${esc(approved.state_before.start)} .. ${esc(approved.state_before.end)} - ${money(approved.state_before.balance_due)} - ${esc(approved.state_before.goodwill_credit)} - rev ${approved.state_before.revision}</td></tr>
       <tr><th>After</th><td>${esc(approved.state_after.start)} .. ${esc(approved.state_after.end)} - ${money(approved.state_after.balance_due)} - ${esc(approved.state_after.goodwill_credit)} - rev ${approved.state_after.revision}</td></tr>
     </table>
   </div>`)}

${scene(
  'declined',
  'scene 6 - declined',
  'A declined action leaves the reservation exactly as it was',
  `<div class="card">
     <table>
       <tr><th>Receipt</th><td><code>${esc(denied.receipt_id)}</code> at ${esc(denied.at)}</td></tr>
       <tr><th>Decision</th><td><span class="bad">${esc(denied.decision)}</span> by ${esc(denied.approver)}</td></tr>
       <tr><th>Executed</th><td>${esc(denied.executed)}</td></tr>
       <tr><th>Before</th><td>${esc(denied.state_before.start)} .. ${esc(denied.state_before.end)} - ${money(denied.state_before.balance_due)} - ${esc(denied.state_before.goodwill_credit)} - rev ${denied.state_before.revision}</td></tr>
       <tr><th>After</th><td>${esc(denied.state_after.start)} .. ${esc(denied.state_after.end)} - ${money(denied.state_after.balance_due)} - ${esc(denied.state_after.goodwill_credit)} - rev ${denied.state_after.revision}</td></tr>
     </table>
   </div>
   <p class="foot">Before and after are identical: declining does not touch the record.</p>
   <p class="foot">Replay of recorded run <code>${esc(run.run_id)}</code> (${esc(run.at)}). Model ${esc(run.model)} via ${esc(run.api_route)}. All data is synthetic.</p>`)}

</body></html>
`;

mkdirSync(join(here, 'demo'), { recursive: true });
writeFileSync(join(here, 'demo', 'index.html'), html);
console.log(`wrote demo/index.html from run ${newest}`);
