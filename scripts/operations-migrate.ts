// The operations-journal migration for the exclusive cutover from 2.0.1.
// The implementation ships in the package (src/operations-migrate.ts) and is
// what consumers run as `npx @bdbrown4/agentgate operations-migrate ...`; this is the
// same command for a source checkout:
//
//   node --experimental-strip-types scripts/operations-migrate.ts --store sqlite --file operations.db --to op
//   ... --to legacy   # rollback: refused (exit 3) once this version created a payment
//   ... --apply       # actually write
import { runOperationsMigrate } from '../sdks/typescript/src/operations-migrate.ts';

process.exitCode = await runOperationsMigrate(process.argv.slice(2));
