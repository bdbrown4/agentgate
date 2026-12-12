# Contributing to AgentGate

Thanks for helping. AgentGate is a small, dependency-free gateway: the bar for
a change is that it makes the agent-facing surfaces more correct, more
observable or more compatible without adding a runtime dependency.

## Setup

```bash
git clone https://github.com/bdbrown4/agentgate
cd agentgate
npm ci                 # Node 22+
npm test               # unit tests
npm run typecheck
npm run build
```

Some tests need services (they skip when the environment variables are unset):

```bash
# Redis and PostgreSQL, e.g. from docker
export AGENTGATE_TEST_REDIS_URL=redis://127.0.0.1:6379
export AGENTGATE_TEST_POSTGRES_URL=postgres://user:***@127.0.0.1:5432/postgres
npm test
```

## What to work on

- Bugs: open an issue with the version, the surface (MCP, A2A, llms.txt, ...)
  and a minimal reproduction.
- Protocol support: read `docs/compatibility.md` first - it records what is
  served, what is verified and with which client.
- Extension points: the conformance kit (`examples/extension/conformance/`)
  is the contract for `StateStore` adapters.

## Ground rules

- **Zero runtime dependencies** in the core. SDKs belong in devDependencies
  (tests) or examples.
- **Fail closed.** If authorization state is unavailable, refuse the call and
  write nothing.
- **Never log secrets.** Key values, tokens and approval codes stay out of
  output, errors and events.
- **Keep the tests real.** No mocks where a real client or service can run;
  a passing test must mean the surface answered.
- **Small commits**, each one green: `npm test && npm run typecheck`.

## Pull requests

1. Fork, branch from `main`, make the change.
2. Add or update tests - a behavior change without a test is not done.
3. Update docs when the public surface changes (`README.md`, `docs/`,
   `CHANGELOG.md` under "Unreleased").
4. Open the PR using the template; say what you ran.

Maintainers review for correctness, compatibility with the supported protocol
versions, and the ground rules above. See `GOVERNANCE.md` for how decisions are
made.
