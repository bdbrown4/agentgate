# P2 offer worksheet: managed AgentGate deployment and support

P2 is blocked on paying organizations. This worksheet fixes the offer and the cost
model now so that the first real invoice produces evidence in the required shape.
Real customer names, amounts paid and redacted documents live outside this repo.

## The one offer (test this, nothing else)

**Managed AgentGate deployment and support**: a hosted gateway instance (updates,
backups, monitoring) plus a support channel for one organization, on the
open-source gateway.

| Field | Value |
| --- | --- |
| Price | to be set once per org (state it on the first invoice; do not vary it per customer for the same scope) |
| Buyer role | the person who signs (e.g. engineering lead or ops director) - record it |
| One-time implementation | onboarding hours x rate (separate line item from recurring) |
| Recurring fee | per month, same scope for every customer |
| Onboarding hours | estimate, then record actual per org |
| Recurring support hours | estimate, then record actual per org per month |
| Support labor rate | disclose it here when first real invoice exists |
| Hosting cost | per instance per month |
| Model cost | per month, if any model calls are included |
| Payment terms | invoice period, net days |
| Other direct costs | list each one |

## Margin model

- Recurring revenue = monthly fees actually billed.
- Recurring direct costs = hosting + model + recurring support hours x disclosed rate.
- Recurring gross margin = `(recurring revenue - recurring direct costs) / recurring revenue`.
- One-time implementation revenue is reported separately and never counted in the
  recurring margin.

## Evidence ledger (fill from real invoices only)

| Org (code) | Signed on | One-time | Recurring/mo | Renewed | Cancelled | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| O1 | | | | | | |
| O2 | | | | | | |
| O3 | | | | | | |

Billing-period ledger (latest two periods must each show >= 60% recurring margin):

| Period | Recurring revenue | Hosting | Model | Support h | Support cost | Margin |
| --- | --- | --- | --- | --- | --- | --- |
| P1 | | | | | | |
| P2 | | | | | | |

## Pass checklist

- [ ] 3+ unrelated organizations paid for the same repeatable offer
- [ ] 2+ renewed after the first paid term
- [ ] Latest two complete billing periods each >= 60% recurring gross margin
- [ ] Cancellations and concentration risk documented
- [ ] Redacted evidence reviewed by the owner
- [ ] Interest, free trials and forecasts kept out of the numbers
