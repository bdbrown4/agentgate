# P1 study kit: does AgentGate save merchants time on repeat quotes?

P1 is blocked on real businesses. This kit is the ready-to-run procedure; results go
into a separate evidence store, never this repository.

## Study plan

- **Segment first:** merchants who answer repeat quote requests (same catalog items,
  same customer questions, week after week). One segment only, so the comparison is
  apples to apples.
- **Design:** within-subject, paired tasks. Each business does the same task set twice -
  once with its existing workflow, once with AgentGate over a shared synthetic catalog -
  with the same catalog data and the same completion rules. Order is counterbalanced
  per business (half start with the baseline, half with AgentGate), and each business
  gets the same number of tasks in each arm.
- **Participants:** at least 5 independent businesses. Each contributes at least
  10 paired tasks (a pair = one task done both ways). Recruit for the segment, not for
  enthusiasm: note how each business was found.
- **Returning team:** a team that completes a real workflow in at least 3 of 4
  consecutive weeks. At least 4 teams must return for the gate to pass.
- **What is measured per attempt:** elapsed time to a correct quote, completion
  (success/failure), human help needed (count), corrections (count), unintended
  actions (count). Every attempt is recorded, including abandoned ones - completion
  rates include all attempts.
- **Primary result:** for each successful pair with positive baseline time,
  `reduction = (baseline time - assisted time) / baseline time`. Take each team's
  median across its pairs, then the median across the 5+ teams. Pass is 30% or more -
  and no lower overall completion rate and no more unintended actions than baseline.
- **Exclusions:** none. If a session is interrupted by something outside the study
  (laptop dies), record it, do not silently drop it, and report it.
- **Consent and data:** aggregate metrics only; raw customer records stay outside the
  repository. Consent text below. Report failures and selection limits (who was
  recruited, who declined) alongside the numbers.

## Task script (read to the participant, verbatim)

> You are going to answer {N} quote requests. Each round you get a customer message
> and the product catalog. Your job is to produce the correct quote - right items,
> right quantity, right price - as fast as you reasonably can. Do the first half the
> way you normally do it, and the second half using this assistant. You can ask me for
> help, but I will write it down when you do. There is no score for you personally;
> we are timing the tools, not you.

Per task, the researcher:

1. Hands over the customer message and catalog (identical across arms).
2. Starts the timer; stops it when the participant says the quote is ready.
3. Checks correctness against the answer key; if wrong, counts it as a failed
   attempt and lets the participant try again (time keeps running - record both).
4. Records human-help events, corrections and unintended actions (e.g. a quote
   sent or saved for the wrong customer, wrong currency, edited catalog).

## Consent text

> We are evaluating whether an assistant makes repeat quoting faster. We will record
> timings, whether each quote was correct, and how often you needed help - not your
> identity, not your customers' data. Nothing is published that can identify you or
> your business. Participation is voluntary and you can stop at any time; we will not
> use anything from a stopped session beyond noting it was abandoned. Questions:
> {contact}.

## Measurement sheet

One row per attempt (CSV template - the live sheet lives outside the repository):

```csv
team_id,task_id,arm,attempt_started_at,elapsed_s,completed,correct,human_help_count,corrections,unintended_actions,notes
B01,T01,baseline,2026-01-12T10:00:00Z,143,1,1,0,1,0,
B01,T01,agentgate,2026-01-12T10:05:00Z,88,1,1,0,0,0,
B01,T02,baseline,2026-01-12T10:09:00Z,210,0,0,2,0,1,wrong customer on first save
```

Per-team summary sheet:

```csv
team_id,paired_tasks,completed_pairs,median_reduction,returned_weeks,notes
B01,10,9,0.34,3,
```

## Pass checklist

- [ ] 5+ independent businesses, 10+ paired tasks each
- [ ] 4+ teams returned (3 of 4 consecutive weeks)
- [ ] Median of team-level median reductions >= 30%
- [ ] Overall completion rate not lower than baseline
- [ ] Unintended actions not higher than baseline
- [ ] All attempts (including failures) counted; raw records outside the repository
