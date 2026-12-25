// The consequential action: moving the reservation.
//
// A model answer can never execute this. The flow is:
//
//   verified proposal ──► gateway approval gate ──► human decision ──► handler ──► receipt
//
// The approval is created through the SAME ApprovalGate the agent gateway
// uses for MCP tools (gateway.approvals), it is bound to the exact arguments
// (a hash) and a quote revision, it is single-use, and the reservation state
// only changes when a granted approval is consumed. A denied request leaves
// the state untouched - that is checked and recorded too.
import { mkdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { createAgentGateway, type Principal } from '../../../sdks/typescript/src/index.ts';

export interface ChangeActionArgs {
  reservation_id: string;
  new_start: string;
  new_end: string;
  kayaks: number;
  adjusted_total: number;
  goodwill_credit: 'applied' | 'forfeited' | 'preserved';
}

export interface ReservationState {
  reservation_id: string;
  customer: string;
  start: string;
  end: string;
  kayaks: number;
  balance_due: number;
  goodwill_credit: string;
  revision: number;
}

export interface Receipt {
  receipt_id: string;
  at: string;
  action: 'change_reservation';
  argsHash: string;
  approvalId: string;
  decision: 'approved' | 'denied';
  approver: string;
  executed: boolean;
  state_before: ReservationState;
  state_after: ReservationState;
}

export interface ActionOutcome {
  status: 'executed' | 'declined' | 'blocked';
  reason?: string;
  approvalUrl?: string;
  receipt?: Receipt;
}

const PRINCIPAL: Principal = { id: 'clerk:desk-1', name: 'Dock desk clerk', scopes: ['reservations:write'], anonymous: false };
const MANAGER = { id: 'mgr:boateng', name: 'K. Boateng', scopes: ['approvals:admin'], anonymous: false };

/** The handler that performs the change. Only called after an approval is consumed. */
async function executeChange(state: ReservationState, args: ChangeActionArgs, revision: number): Promise<ReservationState> {
  return {
    ...state,
    start: args.new_start,
    end: args.new_end,
    kayaks: args.kayaks,
    balance_due: args.adjusted_total,
    goodwill_credit: args.goodwill_credit === 'forfeited' ? 'forfeited by modification' : args.goodwill_credit,
    revision: revision + 1,
  };
}

export async function runChangeAction(options: {
  args: ChangeActionArgs;
  /** What the manager decides when they open the approval page. */
  managerDecision: 'approve' | 'deny';
  /** Whether the deterministic verifier accepted the proposal. */
  verified: boolean;
  statePath: string;
  receiptsPath: string;
  origin?: string;
}): Promise<ActionOutcome> {
  if (!options.verified) {
    // A proposal that fails verification is never submitted for approval.
    return { status: 'blocked', reason: 'the proposal failed deterministic verification' };
  }

  const state: ReservationState = JSON.parse(await readFile(options.statePath, 'utf8'));
  const revision = `quote-${state.revision}`;

  const gateway = createAgentGateway({
    site: { name: 'Cedar & Pine dock desk', url: options.origin ?? 'http://localhost:8793' },
    auth: { required: false, keys: [], oauth: {} },
    mcp: { serverInfo: { name: 'dock-desk', version: '2.0.0' }, tools: [] },
    approvals: {
      require: ['change_reservation'],
      describe: (tool, args) => {
        const a = args as ChangeActionArgs;
        return `${tool}: move ${a.reservation_id} to ${a.new_start}..${a.new_end} for ${a.kayaks} kayak(s); balance due $${a.adjusted_total.toFixed(2)}; goodwill credit ${a.goodwill_credit}.`;
      },
    },
  });
  const gate = gateway.approvals;
  if (!gate) throw new Error('approvals were not configured');

  const first = await gate.check(PRINCIPAL, 'change_reservation', options.args, { revision });
  if (first.kind !== 'pending') {
    return { status: 'blocked', reason: `unexpected approval state on first check: ${first.kind}` };
  }

  const decided = await gate.decide(first.id, options.managerDecision, MANAGER);
  if (!decided) return { status: 'blocked', reason: 'the manager decision was not recorded' };

  const second = await gate.check(PRINCIPAL, 'change_reservation', options.args, { revision });
  const at = new Date().toISOString();
  const argsHash = (decided as { argsHash?: string }).argsHash ?? '';

  if (second.kind === 'denied') {
    const receipt: Receipt = {
      receipt_id: `rcpt-${first.id.slice(0, 10)}`,
      at,
      action: 'change_reservation',
      argsHash,
      approvalId: first.id,
      decision: 'denied',
      approver: MANAGER.name,
      executed: false,
      state_before: state,
      state_after: state,
    };
    await appendFile(options.receiptsPath, `${JSON.stringify(receipt)}\n`, 'utf8');
    return { status: 'declined', approvalUrl: first.url, receipt };
  }
  if (second.kind !== 'approved') {
    return { status: 'blocked', reason: `unexpected approval state after the decision: ${second.kind}` };
  }

  const next = await executeChange(state, options.args, state.revision);
  await mkdir(path.dirname(options.statePath), { recursive: true });
  await writeFile(options.statePath, JSON.stringify(next, null, 2), 'utf8');

  const receipt: Receipt = {
    receipt_id: `rcpt-${first.id.slice(0, 10)}`,
    at,
    action: 'change_reservation',
    argsHash,
    approvalId: first.id,
    decision: 'approved',
    approver: MANAGER.name,
    executed: true,
    state_before: state,
    state_after: next,
  };
  await appendFile(options.receiptsPath, `${JSON.stringify(receipt)}\n`, 'utf8');
  return { status: 'executed', approvalUrl: first.url, receipt };
}

/** The reservation as it stands before any action - the demo state file. */
export function initialState(): ReservationState {
  return {
    reservation_id: 'R-1042',
    customer: 'Dana Whitfield',
    start: '2027-07-18',
    end: '2027-07-20',
    kayaks: 2,
    balance_due: 514.08,
    goodwill_credit: 'attached ($60)',
    revision: 1,
  };
}
