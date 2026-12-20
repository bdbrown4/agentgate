// Operator-only. Uses the catalog deployment’s Blob dependency in live mode only.
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const usage = 'Usage: node demo/hosted/report.mjs [--days 1..90] [--json] [--ledger <path>] [--input <path>]';
const fields = ['docs_view', 'playground_run', 'demo_discovery', 'demo_list', 'demo_tool'];
const maxWrites = 18; // Match dailyWriter in counts.ts without loading the deployment.
const utcDay = ms => new Date(ms).toISOString().slice(0, 10);
const validDate = date => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
  Number.isFinite(Date.parse(date)) && utcDay(Date.parse(date)) === date;
class ReportError extends Error {}

function options() {
  let values;
  try {
    ({ values } = parseArgs({ options: {
      days: { type: 'string', default: '7' }, ledger: { type: 'string' },
      input: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    } }));
  } catch {
    throw new ReportError(usage);
  }
  if (!/^(?:[1-9]|[1-8][0-9]|90)$/.test(values.days) || values.ledger === '' || values.input === '') throw new ReportError(usage);
  return { ...values, days: Number(values.days) };
}

// Only counts by day leave this function. Deduplicate over the whole ledger
// before selecting the report window, so a repeat never becomes a new project.
async function confirmations(path) {
  if (!path) return null;
  const invalid = new ReportError('Check the local ledger format and file permissions.');
  let entries;
  try {
    entries = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw invalid;
  }
  if (!Array.isArray(entries)) throw invalid;
  const first = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid;
    const { project, independent, confirmed, evidence } = entry;
    if (typeof project !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(project) ||
        (independent !== undefined && typeof independent !== 'boolean')) throw invalid;
    if (!independent || !['maintainer', 'public-source'].includes(evidence) || confirmed == null) continue;
    if (!validDate(confirmed)) throw invalid;
    if (!first.has(project) || confirmed < first.get(project)) first.set(project, confirmed);
  }
  const counts = new Map();
  for (const date of first.values()) counts.set(date, (counts.get(date) ?? 0) + 1);
  return counts;
}

async function counters(dates, input) {
  const records = new Map();
  const invalid = new ReportError('Invalid or duplicate daily adoption record.');
  function add(row, expectedDate) {
    if (!row || !validDate(row.date) || (expectedDate && row.date !== expectedDate) || records.has(row.date) ||
        ['writes', ...fields].some(key => !Number.isSafeInteger(row[key]) || row[key] < 0)) throw invalid;
    records.set(row.date, row);
  }
  if (input) {
    let rows;
    try {
      rows = JSON.parse(await readFile(input, 'utf8'));
    } catch {
      throw new ReportError('Could not read the offline daily records.');
    }
    if (!Array.isArray(rows)) throw invalid;
    for (const row of rows) add(row);
    return records;
  }

  if (!process.env.BLOB_READ_WRITE_TOKEN && !process.env.BLOB_STORE_ID) {
    throw new ReportError('Run with the catalog’s managed Blob environment or use --input.');
  }
  let get;
  try {
    const require = createRequire(new URL('./out/catalog/package.json', import.meta.url));
    const blob = await import(pathToFileURL(require.resolve('@vercel/blob')).href);
    get = blob.get ?? blob.default.get;
  } catch {
    throw new ReportError('Build the hosted catalog and run npm ci in demo/hosted/out/catalog.');
  }
  // One point read per requested UTC day. No store-wide scans or writes.
  for (const date of dates) {
    let row;
    try {
      const blob = await get('ag/daily/' + date + '.json', {
        access: 'private', useCache: false, abortSignal: AbortSignal.timeout(5_000),
      });
      if (blob === null) continue;
      if (blob.statusCode !== 200 || !blob.stream) throw invalid;
      row = await new Response(blob.stream).json();
    } catch {
      // Storage errors may include the token, request URL or raw response.
      throw new ReportError('Could not read private adoption records. Check storage access and retry.');
    }
    add(row, date);
  }
  return records;
}

async function main() {
  const { help, days, ledger, json, input } = options();
  if (help) return console.log(usage);
  const now = Date.now();
  const dates = Array.from({ length: days }, (_, i) => utcDay(now - (days - 1 - i) * 86_400_000));
  const verified = await confirmations(ledger);
  const records = await counters(dates, input);
  const coverage = { observed: 0, limited: 0, unavailable: 0 };
  const totals = Object.fromEntries(fields.map(key => [key, null]));
  totals.independent_integrations = verified ? 0 : null;
  const daily = dates.map(date => {
    const row = records.get(date);
    const status = !row ? 'unavailable' : row.writes >= maxWrites ? 'limited' : 'observed';
    coverage[status]++;
    const day = { date, status, writes: row?.writes ?? null };
    for (const name of fields) {
      day[name] = row?.[name] ?? null;
      if (!row) continue;
      totals[name] = (totals[name] ?? 0) + day[name];
      if (!Number.isSafeInteger(totals[name])) throw new ReportError('Counter total exceeds safe integer range.');
    }
    day.independent_integrations = verified ? (verified.get(date) ?? 0) : null;
    if (verified) totals.independent_integrations += day.independent_integrations;
    return day;
  });
  const from = dates[0], through = dates.at(-1);
  if (json) return console.log(JSON.stringify({ from, through, days, coverage, totals, daily }));
  console.log('AgentGate adoption | ' + from + ' through ' + through + ' UTC (today is partial)');
  console.log('Recorded events can include repeats and automated requests. Integrations count first confirmations.');
  console.log('Limited days reached the ' + maxWrites + '-write cap. Unavailable days have no event counts.');
  for (const label of ['limited', 'unavailable']) {
    if (coverage[label]) console.log(label.padEnd(26), daily.filter(day => day.status === label).map(day => day.date).join(', '));
  }
  for (const [name, count] of Object.entries(totals)) console.log(name.padEnd(26), count ?? 'unknown');
}

main().catch(error => {
  console.error(error instanceof ReportError ? error.message : 'Unable to generate adoption report.');
  process.exitCode = 1;
});
