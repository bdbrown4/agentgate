/**
 * Doctor discovery comparison: one fixture site, probed several ways.
 *
 *   no helpers         - nothing on the homepage (the pre-helper site)
 *   shipped helpers    - agentDiscoveryHeaders + agentHeadTags + agentNotice
 *   hand-written links - the fixture's own anchors for every destination
 *   catalog remotes    - no homepage MCP link; the AI Catalog points at a
 *                        remotes[] connection card
 *
 * Only the shipped-helpers row exercises what the SDK actually emits; the
 * hand-written row is an upper bound a host could reach by writing every link
 * itself. Run with: npm run doctor:comparison [-- --save <dir>]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startDoctorSite } from '../sdks/typescript/test/fixtures/doctor-site.ts';
import type { DoctorSiteOptions } from '../sdks/typescript/test/fixtures/doctor-site.ts';
import { probeSite } from '../sdks/typescript/src/doctor.ts';

const MODES: ReadonlyArray<readonly [label: string, slug: string, options: DoctorSiteOptions]> = [
  ['no helpers', 'no-helpers', { homepageMode: 'off' }],
  ['shipped helpers', 'shipped-helpers', { homepageMode: 'helpers' }],
  ['hand-written links', 'hand-written-links', { homepageMode: 'manual' }],
  ['catalog remotes', 'catalog-remotes', { mcpHomepageLink: false, mcpCard: { layout: 'remotes' } }],
];

const saveIndex = process.argv.indexOf('--save');
const saveDir = saveIndex === -1 ? undefined : resolve(process.argv[saveIndex + 1] ?? '.');
if (saveDir) mkdirSync(saveDir, { recursive: true });

const rows: string[] = [];
for (const [label, slug, options] of MODES) {
  const site = await startDoctorSite(options);
  try {
    const report = await probeSite(site.url);
    const { summary } = report;
    rows.push(`| ${label} | ${summary.pass} | ${summary.warn} | ${summary.fail} | ${site.toolCalls} |`);
    for (const check of report.checks.filter((entry) => entry.status === 'fail')) {
      console.error(`${label}: fail ${check.id}: ${check.observed ?? ''} ${check.expected ?? ''}`.trim());
    }
    if (saveDir) {
      // The port is ephemeral, so the saved report is normalized like the Doctor baseline.
      const normalized = JSON.parse(
        JSON.stringify(report).replaceAll(`127.0.0.1:${new URL(site.url).port}`, '127.0.0.1:PORT'),
      );
      writeFileSync(resolve(saveDir, `doctor-${slug}.json`), `${JSON.stringify(normalized, null, 2)}\n`);
    }
  } finally {
    await site.close();
  }
}

console.log('| homepage | pass | warn | fail | business tool calls |');
console.log('| --- | --- | --- | --- | --- |');
for (const row of rows) console.log(row);
