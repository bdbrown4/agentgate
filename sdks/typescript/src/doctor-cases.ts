import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { isRecord } from './doctor-tools.ts';
import { stdioToolName } from './doctor-stdio-tools.ts';
import { parseJsonObject } from './strict-json.ts';
import { searchExpectation, type SearchExpectation } from './search-quality.ts';

type JsonObject = Record<string, unknown>;
export type DoctorCase = {
  tool: string;
  arguments: JsonObject;
  expect: { textIncludes?: string; structuredContent?: JsonObject; search?: SearchExpectation };
};

function safeValues(value: unknown): boolean {
  // An integer ID rounded by JSON.parse could send the call to a different record.
  if (typeof value === 'number') return !Number.isInteger(value) || Number.isSafeInteger(value);
  if (Array.isArray(value)) return value.every(safeValues);
  return !isRecord(value) || Object.keys(value).every(key =>
    key !== '__proto__' && key !== 'constructor' && key !== 'prototype' && safeValues(value[key]));
}

function validCase(value: unknown): value is DoctorCase {
  if (!isRecord(value) || Object.keys(value).length !== 3 ||
      typeof value.tool !== 'string' || !stdioToolName.test(value.tool) ||
      !isRecord(value.arguments) || !isRecord(value.expect)) return false;
  const { textIncludes, structuredContent } = value.expect;
  if (Object.hasOwn(value.expect, 'search')) {
    return Object.keys(value.expect).length === 1 && searchExpectation(value.expect.search);
  }
  return Object.keys(value.expect).every(key => key === 'textIncludes' || key === 'structuredContent') &&
    (textIncludes !== undefined || structuredContent !== undefined) &&
    (textIncludes === undefined || (typeof textIncludes === 'string' && !!textIncludes.trim())) &&
    (structuredContent === undefined || (isRecord(structuredContent) && Object.keys(structuredContent).length > 0));
}

/** Read the entire plan before starting a server. Never echo paths, syntax errors or case values. */
export async function readLocalPlan(file: string, maxBytes: number) {
  try {
    if (!file || file === '-' || /^(?:[a-z][a-z0-9+.-]*:\/\/|[\\/]{2})/i.test(file) || /[\x00-\x1f]/.test(file) ||
        !(await lstat(file)).isFile()) throw new Error();
    const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > maxBytes) throw new Error();
      const bytes = Buffer.alloc(stat.size + 1);
      let size = 0;
      while (size < bytes.length) {
        const { bytesRead } = await handle.read(bytes, size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size !== stat.size) throw new Error();
      // The strict wire reader rejects duplicate members, invalid UTF-8,
      // non-finite numbers and nesting beyond 48 levels before traversal.
      return parseJsonObject(bytes.subarray(0, size));
    } finally {
      await handle.close();
    }
  } catch {
    throw new Error('Invalid Doctor case file.');
  }
}

export async function readDoctorCases(file: string): Promise<DoctorCase[]> {
  const plan = await readLocalPlan(file, 64 * 1024);
  if (Object.keys(plan).length !== 1 || !Array.isArray(plan.cases) ||
      plan.cases.length < 1 || plan.cases.length > 20 || !safeValues(plan) ||
      !plan.cases.every(validCase)) throw new Error('Invalid Doctor case file.');
  const search = !!plan.cases[0].expect.search;
  if (plan.cases.some(c => !!c.expect.search !== search)) throw new Error('Invalid Doctor case file.');
  return plan.cases;
}

function validPart(part: unknown) {
  if (!isRecord(part)) return false;
  switch (part.type) {
    case 'text': return typeof part.text === 'string';
    case 'image':
    case 'audio': return typeof part.data === 'string' && typeof part.mimeType === 'string';
    case 'resource_link': return typeof part.uri === 'string' && typeof part.name === 'string';
    case 'resource': return isRecord(part.resource) && typeof part.resource.uri === 'string' &&
      (typeof part.resource.text === 'string' || typeof part.resource.blob === 'string');
    default: return false;
  }
}

/** Match literal data only. The caller receives a fixed verdict, never the tool output. */
export function matchDoctorCase(test: DoctorCase, result: JsonObject, modern = false) {
  if (result.isError === true) return 'tool error';
  if (result.error !== undefined || (result.isError !== undefined && result.isError !== false) ||
      (result.resultType !== undefined && result.resultType !== 'complete') ||
      !Array.isArray(result.content) || !result.content.every(validPart) ||
      // MCP 2026 permits other JSON values alongside text content.
      (!modern && result.structuredContent !== undefined && !isRecord(result.structuredContent))) return 'invalid result';
  const { textIncludes, structuredContent } = test.expect;
  if (textIncludes !== undefined && !result.content.some(part =>
    part.type === 'text' && part.text.includes(textIncludes))) return 'text mismatch';
  if (structuredContent !== undefined && !isDeepStrictEqual(result.structuredContent, structuredContent)) {
    return 'structured mismatch';
  }
  return 'pass';
}
