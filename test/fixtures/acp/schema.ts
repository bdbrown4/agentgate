// ── Official ACP 2026-04-17 JSON Schema validation ──
// Vendored copy of the published schema (test/fixtures/acp/schema.agentic_checkout.json)
// compiled with Ajv 2020 + ajv-formats. Used by the ACP lifecycle tests so a
// response that drifts from the official contract fails the suite.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

type ValidateFn = ((data: unknown) => boolean) & { errors?: unknown[] | null };
interface AjvLike {
  addSchema(schema: unknown): void;
  compile(schema: unknown): ValidateFn;
  errorsText(errors?: unknown[] | null, options?: { separator?: string }): string;
}

// ajv and ajv-formats are CommonJS; require keeps the interop unambiguous.
const require = createRequire(import.meta.url);
const Ajv2020 = require('ajv/dist/2020') as new (options?: Record<string, unknown>) => AjvLike;
const addFormats = require('ajv-formats') as (ajv: AjvLike) => void;

const schema = JSON.parse(readFileSync(new URL('./schema.agentic_checkout.json', import.meta.url), 'utf8')) as { $id: string };

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
ajv.addSchema(schema);

export type AcpSchemaDef = 'CheckoutSession' | 'CheckoutSessionWithOrder';

const validators = new Map<AcpSchemaDef, ValidateFn>();

/** Throws with every schema error when `value` does not match the official definition. */
export const validateAcp = (value: unknown, def: AcpSchemaDef): void => {
  let validate = validators.get(def);
  if (!validate) {
    validate = ajv.compile({ $ref: `${schema.$id}#/$defs/${def}` });
    validators.set(def, validate);
  }
  if (!validate(value)) {
    throw new Error(`${def} does not match the official 2026-04-17 schema:\n${ajv.errorsText(validate.errors, { separator: '\n' })}`);
  }
};
