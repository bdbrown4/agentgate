import type { DoctorCheckStatus, DoctorHandshake } from './doctor.ts';

interface Assessment {
  status: DoctorCheckStatus;
  summary: string;
  guidance?: string;
}

type Signal = 'head-metadata' | 'http-header' | 'ai-catalog' | 'server-card';
type Pointer = 'url' | 'path' | 'link' | 'none' | 'skip' | 'unavailable';
type Outcome = 'ready' | 'unauthorized' | 'forbidden' | 'handshake-failed' | 'listing-failed'
  | 'disabled' | 'off-origin' | 'no-endpoint' | 'no-tools' | 'incomplete';

/** Advisory views of one MCP probe. They never add checks or change the exit code. */
export interface DoctorAssessments {
  /** Explicit machine-readable routes to the server. Guessed paths are excluded. */
  machineReadable: Assessment & { signals: Signal[] };
  /** What survives in text, separately for each representation. */
  textOnly: Assessment & { html: Pointer; markdown: Pointer; llmsTxt: Pointer };
  /** What the current caller could verify over MCP. */
  connection: Assessment & { outcome: Outcome };
  /** Limits of this measurement, independent of the three results. */
  clientNote: string;
}

export interface McpEvidence {
  signals: Signal[];
  hasEndpoint: boolean;
  html: Pointer;
  markdown: Pointer;
  llmsTxt: Pointer;
  blocked?: boolean;
  denied?: 401 | 403;
  noTools?: 'skip' | 'fail';
}

const signalNames: Record<Signal, string> = {
  'head-metadata': 'HTML head', 'http-header': 'HTTP Link',
  'ai-catalog': 'linked AI Catalog', 'server-card': 'linked server card',
};

const pointerNames: Record<Pointer, string> = {
  url: 'absolute URL', path: 'relative path', link: 'link target only',
  none: 'no endpoint', skip: 'not checked', unavailable: 'unavailable',
};

function textAssessment({ html, markdown, llmsTxt }: McpEvidence): DoctorAssessments['textOnly'] {
  const visible = html === 'url' || markdown === 'url';
  const summary = `HTML: ${pointerNames[html]}, Markdown: ${pointerNames[markdown]}, llms.txt: ${pointerNames[llmsTxt]}.`;
  return {
    html, markdown, llmsTxt, summary,
    status: visible ? 'pass' : 'warn',
    ...(!visible && {
      guidance: 'Print the full MCP URL in homepage text or Markdown. Readers can discard link targets.'
        + (markdown === 'skip' ? ' Use --front-door to check negotiated Markdown.' : ''),
    }),
  };
}

function connectionAssessment(
  evidence: McpEvidence, handshake: DoctorHandshake | undefined, listed: boolean, count: number,
): DoctorAssessments['connection'] {
  if (evidence.blocked) return {
    status: 'skip', outcome: 'off-origin', summary: 'The advertised remote is outside the allowed origin.',
    guidance: 'Confirm the intended server origin before allowing cross-origin probes.',
  };
  if (handshake && listed) return {
    status: 'pass', outcome: 'ready',
    summary: `${handshake.method} and tools/list succeeded for this caller (${count} ${count === 1 ? 'tool' : 'tools'}).`,
  };
  if (handshake && evidence.noTools) return {
    status: evidence.noTools, outcome: 'no-tools',
    summary: 'The server answered the handshake without declaring a tools capability. Doctor skipped tools/list.',
  };
  const listing = Boolean(handshake);
  const stage = listing ? 'tools/list' : 'The MCP handshake';
  if (evidence.denied) return {
    status: 'fail', outcome: evidence.denied === 401 ? 'unauthorized' : 'forbidden',
    summary: `${stage} did not complete. The server returned HTTP ${evidence.denied}.`,
    guidance: 'Check the intended access policy and retry with authorized credentials if required.',
  };
  return {
    status: 'fail', outcome: listing ? 'listing-failed' : 'handshake-failed',
    summary: `${stage} failed for this caller.`,
    guidance: listing ? 'Check the tools/list response and pagination.' : 'Check the endpoint and supported MCP versions.',
  };
}

// Derive results only from structured evidence. Never copy page content, request
// headers, remote error messages, or URLs containing credentials into this view.
export function assessMcp(
  evidence: McpEvidence, disabled: boolean, incomplete: boolean, handshake: DoctorHandshake | undefined,
  listed: boolean, count: number,
): DoctorAssessments {
  const { signals } = evidence;
  const outcome = disabled ? 'disabled' : incomplete ? 'incomplete' : 'no-endpoint';
  const skip = { status: 'skip', summary: disabled ? 'MCP checks disabled.'
    : incomplete ? 'The homepage could not be read.' : 'No MCP endpoint to verify.' } as const;
  const noTarget = disabled || incomplete || !evidence.hasEndpoint;
  const machineReadable: DoctorAssessments['machineReadable'] = disabled || incomplete ? { ...skip, signals }
    : signals.length ? {
      status: 'pass', signals, summary: 'MCP advertised via ' + signals.map(key => signalNames[key]).join(', ') + '.',
    } : {
      status: 'warn', signals, summary: 'No explicit metadata or linked card identifies the MCP server.',
      guidance: 'Publish rel="mcp" in the HTML head or HTTP Link header, or link an AI Catalog with a connection card.',
    };
  return {
    machineReadable,
    textOnly: noTarget ? { ...skip, html: 'skip', markdown: 'skip', llmsTxt: 'skip' } : textAssessment(evidence),
    connection: noTarget ? { ...skip, outcome } : connectionAssessment(evidence, handshake, listed, count),
    clientNote: 'Clients decide which servers to offer or use. A user or administrator may need to configure or approve the connection.',
  };
}
