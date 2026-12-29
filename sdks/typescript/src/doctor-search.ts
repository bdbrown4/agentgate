import { readLocalPlan } from './doctor-cases.ts';
import { assessSearchQuality, formatQuality, type SearchCase } from './search-quality.ts';

export async function runSearchDoctor(args: string[]) {
  try {
    if (!args[0] || args[0].startsWith('-') || args.length > 2 || (args.length === 2 && args[1] !== '--json')) throw new Error();
    const plan = await readLocalPlan(args[0], 1024 * 1024);
    const searchQuality = assessSearchQuality(plan as { cases: SearchCase[] });
    const ok = searchQuality.failed === 0;
    const report = { schemaVersion: 1, tool: 'agentgate-doctor', transport: 'offline', toolCalls: 0,
      ok, assessments: { searchQuality } };
    process.stdout.write((args.length === 2 ? JSON.stringify(report) : formatQuality(searchQuality)) + '\n');
    return ok ? 0 : 1;
  } catch {
    process.stderr.write('Invalid search quality plan. Use --search-quality FILE [--json] with a local JSON file up to 1 MiB.\n');
    return 2;
  }
}
