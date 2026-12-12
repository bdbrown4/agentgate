# 2.0.0 study kits: developer usability and accessibility

Both studies need human participants, so they are **prepared, not performed** in
this run. Each kit is the ready-to-run procedure; raw results go into a
separate evidence store, never this repository.

## Study A: developer usability (5 developers)

Question: can a developer who has never seen AgentGate get a working gateway and
understand its agent-facing surfaces in under 15 minutes?

- **Participants:** 5 developers who have written an MCP or A2A client before but
  have never used AgentGate. Note how each was recruited.
- **Design:** each participant does the task set alone, watched by one
  facilitator who only answers questions that the CLI itself should have
  answered (each is logged as a finding).
- **Materials:** this checkout (`npm ci && npm run build` already done), Node 22,
  a scratch directory, and `examples/extension/` as the "existing project".

### Task script (read verbatim)

> You are evaluating a small open-source agent gateway called AgentGate. Please
> think aloud. There is no score for you; we are testing the tool.

1. Create a new gateway project in this scratch directory and get it answering
   agents. Start from nothing.
2. Add a tool of your own that returns today's weather for a city (any
   placeholder data is fine) and confirm an agent can call it.
3. Find out which MCP protocol version the gateway speaks, and whether an A2A
   1.0 client will work.
4. Something is misconfigured on purpose: {facilitator breaks the config}.
   Find the problem using only the tool's output and fix it.
5. Write down what you would need to deploy this for your team.

### What is measured per task

`completed` (yes/no), `elapsed_s`, `help_events` (count and what was asked),
`errors_hit` (messages that did not explain what to do), and one free-text
"most confusing moment".

### Pass criteria

- 4 of 5 participants complete tasks 1 and 2 without facilitator help.
- Median elapsed time for task 1 under 10 minutes.
- No participant has to read the source code to complete task 4.
- Every `errors_hit` message is listed in the report as a docs or CLI fix.

### Measurement sheet

```csv
participant_id,task_id,completed,elapsed_s,help_events,errors_hit,confusing_moment
D01,T01,1,412,0,,init printed the file to edit, which was helpful
```

### Consent text

> We are evaluating the usability of a developer tool. We record timings,
> whether each task was completed, where you asked for help, and your comments -
> not your identity or your employer. Nothing is published that can identify you.
> Participation is voluntary and you can stop at any time. Questions: {contact}.

## Study B: accessibility (10 participants)

Question: can people using assistive technology operate the gateway console?

- **Participants:** 10 people who use assistive technology daily - at least 4
  screen-reader users (NVDA, JAWS or VoiceOver), 2 keyboard-only, 2 with
  low vision (zoom 200%+), 2 with a motor impairment. Mix of experience levels.
- **Materials:** the showcase console (`npm run showcase`, `/console`) and the
  storefront page, with the operator key `shop-operator-key`.
- **Design:** 30-minute moderated sessions, think-aloud, recorded per task.

### Task script

1. Find the box where you talk to the agent, type a message and send it.
2. Switch the API key and run a tool from the tool list.
3. Read the agent's answer back to me.
4. Zoom to 200% and redo task 1.
5. (Screen-reader users) Navigate the page by heading and landmark only.

### What is measured per task

`completed`, `elapsed_s`, `assistive_tech`, `blockers` (free text), and a
severity per blocker (1 blocker / 2 serious / 3 minor). Automated axe results
are recorded alongside but never replace participant findings.

### Pass criteria

- 8 of 10 participants complete tasks 1 and 3.
- No severity-1 blocker on a core task (talking to the agent, running a tool).
- Every severity-1/2 blocker filed as an issue with a reproduction.

### Measurement sheet

```csv
participant_id,assistive_tech,task_id,completed,elapsed_s,blockers,severity
A01,NVDA 2025.1,T01,1,64,focus jumped to the cart on load,2
```

### Consent text

> We are evaluating whether this web console works with assistive technology. We
> record timings, completed tasks, the technology you use and your comments - not
> your identity. Nothing is published that can identify you. Participation is
> voluntary and you can stop at any time. Questions: {contact}.

## Reporting

Both studies report every attempt (including abandoned ones), the recruitment
limits (who was asked, who declined), and the full blocker list. A pass with
warnings is written as exactly that - never summarized as a clean pass.
