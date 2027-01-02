# Release review

Your shop still lists one public tool, `hours`. A staff-only refund tool just lost its human approval requirement. Would your release check catch that?

All five SDKs provide three opt-in checks. Use the [native Doctor guide](native-doctor.md#capture-and-compare-a-contract) to compare a baseline across languages, the [SDK reference](language-reference.md) to find the host report API and the [native federation guide](native-federation.md) to inspect an import plan.

| Question | Evidence | Where it runs |
| --- | --- | --- |
| What changed for this caller? | A Doctor baseline compares the current MCP contract with an approved copy. | Outside any compatible MCP site |
| Who gained access or lost an approval step? | A governance report records the host's registered rules. | Inside an initialized AgentGate gateway, then offline |
| Which upstream operations will this release expose? | A federation plan shows the intended selections. A startup inventory records what loaded. | Before and during federation startup |

All three are **preview** features. The gateway adds no public reporting routes. Store artifacts in a private directory outside your site's public assets. Operation names, scopes, server paths and fingerprints can reveal sensitive details even without credentials.

## Try the example

From a checkout of the [AgentGate repo](https://github.com/bdbrown4/agentgate), run the [release review example](https://github.com/bdbrown4/agentgate/blob/main/examples/release-review/review.mjs).

```sh
npm ci
npm run build
node examples/release-review/review.mjs
```

The example starts a local shop on loopback. The public check passes, the private comparison catches the missing refund approval, and a supplier plan flags a new reservation operation. The example makes zero business tool calls and never contacts the supplier.

## Compare one caller's MCP contract

[Doctor](doctor.md) checks whether today's discovery documents agree with the live server. A baseline also checks what changed since a reviewer last accepted the contract. If both the card and the server change the same hint, the baseline still catches it.

Pin the CLI in your review job. Replace the example site with its canonical URL including any base path.

```sh
npm install --save-dev --save-exact @bdbrown4/agentgate@4.4.0
npx @bdbrown4/agentgate baseline capture https://shop.example/ --profile public --out candidate.json
```

Capture performs discovery, negotiates MCP and reads the complete tool listing. It creates a new file and refuses to replace an existing one. On Windows, restrict access to the containing directory. Capture grants no approval.

1. Review the candidate against the server's actual tool definitions and the intended change. Keep human-readable contracts in restricted storage if you need field-level schema details.
2. Approve that exact artifact separately, for example as `approved.json` on a protected branch of a private repository.
3. In CI, read the approved file from the trusted base revision. A proposed change must never choose its own reference or supply the credentials used to evaluate it.
4. Compare the same target and profile. Promote a replacement only after review.

```sh
npx @bdbrown4/agentgate baseline compare https://shop.example/ --profile public --against approved.json --json
```

| Status | Exit | Release decision |
| --- | --- | --- |
| `pass` | 0 | The observed contract matches this profile's baseline. |
| `review` | 1 | Inspect changes to tools, hints, schemas, wording, server version or negotiated protocol. A protocol change needs review before a detailed comparison. |
| `blocked` | 1 | Resolve a changed endpoint, server identity or failed required check before proceeding. |
| `inconclusive` | 2 | Fix the input, caller profile, login or incomplete observation and retry. Keep the approved copy. |

Require a successful command **and** JSON with `kind: "agentgate-baseline-comparison"`, `schemaVersion: 1`, `status: "pass"` and `toolCalls: 0`. Treat missing output and unknown versions as insufficient evidence. A complete empty list can represent a real removal. Interrupted pagination cannot.

For an authenticated view, ask your CI secret manager to populate `SHOP_AUTH` with one complete `Authorization: Bearer …` or `X-API-Key: …` header. Pin the exact endpoint **before** capture. Comparison reads the pin from the approved file.

```sh
npx @bdbrown4/agentgate baseline capture https://shop.example/ --profile staff --endpoint https://shop.example/mcp --header-env SHOP_AUTH --out staff-candidate.json
npx @bdbrown4/agentgate baseline compare https://shop.example/ --profile staff --header-env SHOP_AUTH --against staff-approved.json --json
```

Use same-origin HTTPS or loopback HTTP with fixed paths and no redirects, query strings, credentials or fragments in the URL. Credential forwarding is limited to the fixed tool card and pinned MCP endpoint. Keep the profile label bound to a controlled identity in CI. The label and header type alone cannot prove which user signed in.

If the site runs under `/shop/`, use the trailing slash and advertise `/shop/.well-known/mcp-server-card.json` for that view. The origin-root fallback card receives no staff header and may disagree with the signed-in listing. Both commands accept `--timeout` in milliseconds per request (default 5,000). Doctor's overall 30-second budget and 512 KiB response limit still apply.

The SDK equivalents are `captureBaseline(siteUrl, options)` and `compareBaseline(siteUrl, approved, options)` from `@bdbrown4/agentgate/baseline`. Capture rejects with a `BaselineError` if evidence is insufficient or blocked. Comparison returns a decision with field names and, for changed Boolean hints, before and after values. A missing hint differs from an explicit `false`.

The artifact records the client version, server's declared name and version, negotiated protocol and per-field fingerprints of schemas, titles, descriptions and instructions. The registry version stays unknown because capture makes no registry request. Tool order, object key order and set-like ordering are ignored while positional arrays are preserved. The artifact excludes raw contract bodies and session IDs. A digest can flag a changed schema without reconstructing it. Tests of the actual handler still matter.

## Compare private access and approvals

Build a report in trusted application code **after** plugin registration and federation startup. Keep the deployment label stable across releases. Use short, non-sensitive labels for releases and test references.

```ts
import { writeFile } from 'node:fs/promises';
import type { AgentGateway } from '@bdbrown4/agentgate';
import { buildGovernanceReport } from '@bdbrown4/agentgate/governance';

export async function recordPolicy(gateway: AgentGateway) {
  const report = buildGovernanceReport(gateway, {
    deployment: 'shop-prod',
    release: 'r42',
    declarations: [{
      tool: 'prepare_checkout', effect: 'write',
      consent: 'external', testRef: 'checkout-preview',
    }],
  });
  await writeFile('policy-r42.json', JSON.stringify(report), {
    flag: 'wx', mode: 0o600,
  });
}
```

In this shop, preparing a checkout creates a private preview. The shopper later approves payment with the payment provider. The declaration points a reviewer to a separate test. It cannot prove payment, consent or an absence of side effects.

The private report records registration owners, [scope policies](permissions.md), mandatory and conditional approvals, authentication settings, selected browser and quota settings, and whether registered policies remain consistent. Dynamic approval matchers stay unevaluated. Resources and prompts have optional scopes. Tools require an explicit access declaration by default.

Review JSON offline without importing the application configuration.

```sh
npx @bdbrown4/agentgate governance summary policy-r42.json
npx @bdbrown4/agentgate governance diff policy-r41.json policy-r42.json
```

The commands accept local JSON reports up to 4 MiB and return redacted counts. Exit 0 means consistent evidence with no detected policy difference for a diff. Exit 1 flags changes or inconsistent registrations. Exit 2 indicates invalid inputs, including a deployment mismatch. Inspect private originals to identify the specific affected tools. The SDK offers `summarizeGovernanceReport` and `compareGovernanceReports` from the same entry point. Comparisons ignore timestamps, release labels and activity.

### Optional activity counts

Create a counter before starting the gateway. Pass `counter.onEvent` to the gateway's `onEvent` hook, or call it alongside your existing hook. Include `activity: counter.snapshot()` when building the report.

```ts
import { createGovernanceCounter } from '@bdbrown4/agentgate/governance';
const counter = createGovernanceCounter();
```

The counter records a window of request, tool call, A2A message and approval events for one worker. It retains counts only. Missing coverage and a zero count have different meanings. A successful event alone cannot prove execution or settlement. Aggregate across workers separately if your review requires fleet coverage.

## Review federated operations before connecting

Use the same trusted gateway options and [federation configuration](federation.md) you intend to deploy. The plan validates the import selections locally, without contacting peers, reading credentials or polling a live switch.

```ts
import type { GatewayOptions } from '@bdbrown4/agentgate';
import {
  compareFederationInventories, planFederation,
  type FederationInventoryReport, type FederationOptions,
} from '@bdbrown4/agentgate/federation';

export const review = {
  deployment: 'shop-prod',
  metadata: {
    'mcp:stock': {
      owner: 'supply-team', reviewRef: 'PR-42',
      reviewedAt: '2026-12-19T00:00:00Z', dataClass: 'internal',
    },
  },
};
export function checkPlan(
  options: GatewayOptions,
  federation: FederationOptions,
  approvedPlan: FederationInventoryReport,
) {
  const plan = planFederation(options, federation, review);
  const diff = compareFederationInventories(approvedPlan, plan);
  if (diff.incomplete || diff.reviewRequired) {
    throw new Error('Review selected upstream operations before startup');
  }
  return plan;
}
```

Use keys such as `mcp:stock` or `a2a:delivery`. Review destination fingerprints, selected names, local access, scopes and approval rules together. A namespace can be reused for a different destination.

Ownership, review dates, expiry and credential status are host declarations. Both `reviewStatus` and `credentialStatus` default to `unknown`. Metadata-only changes are informational. The host enforces review deadlines and decides whether to proceed.

### Record what actually loaded

After `checkPlan` succeeds, pass the same options, federation configuration and `review` metadata to the startup function. Create a new recorder for **each** startup attempt. Once local validation has succeeded, retain the outcome even if the host falls back to a local gateway. Only `createFederatedGateway` initiates the configured connections.

```ts
import type { GatewayOptions } from '@bdbrown4/agentgate';
import {
  compareFederationInventories, createFederatedGateway, createFederationInventory,
  type FederationInventoryOptions, type FederationInventoryReport, type FederationOptions,
} from '@bdbrown4/agentgate/federation';

export async function startReviewedGateway(
  options: GatewayOptions,
  federation: FederationOptions,
  review: FederationInventoryOptions,
  approvedImports: FederationInventoryReport,
) {
  const inventory = createFederationInventory(review);
  const gateway = await createFederatedGateway(options, { ...federation, inventory });
  const recordedPlan = inventory.plan(); // Exact validated plan for this attempt
  const imported = inventory.snapshot(); // Private report
  const totals = inventory.summary();    // Counts and startup status
  const changes = compareFederationInventories(approvedImports, imported);
  if (changes.coverage !== 'imports' || changes.incomplete || changes.reviewRequired) {
    throw new Error('Review startup imports before routing traffic');
  }
  return { gateway, recordedPlan, imported, totals };
}
```

Compare plans with plans, then compare startup inventories with previously reviewed startup inventories. Comparing a plan to an inventory checks declarations only and returns `coverage: 'plan'`. Preserve a failed startup snapshot in the host's error handler when available. A disabled or failed attempt leaves different evidence from a successful startup with no configured sources.

The inventory separates configured protocol, negotiated or advertised protocol, self-reported software version, and the selected contract fingerprint. Reads never reconnect or evaluate a switch. A last exchange is a timestamped observation. It cannot establish current health.

To retire a dependency, stop dispatch, remove its configured imports, rebuild affected workers, verify that the names disappeared and confirm credential revocation with the provider. Record each step separately. The existing live switch affects all sources, leaves imported names visible and cannot recall in-flight work. A pause leaves credential status unknown unless the operator supplies evidence.

## Scope of the evidence

This workflow draws on Japan's Digital Agency [DS-930, section 2.3.3](https://www.digital.go.jp/assets/contents/node/basic_page/field_ref_resources/e2a06143-ed29-4f1d-9c31-0f06fca67afc/d6556305/20261217_resources_standard_guidelines_guideline_01.pdf#page=73). Your team owns procurement, network controls, retention, approvals and independent verification. The reports make no certification claim.
