## What this changes

<!-- One paragraph. Link the issue when there is one. -->

## Surface

- [ ] MCP
- [ ] A2A
- [ ] llms.txt / AI catalog / WebMCP
- [ ] approvals / auth / StateStore
- [ ] CLI / docs / examples
- [ ] none (internal)

## How I verified it

<!-- Paste the commands you ran and their result. "npm test" alone is not enough for a protocol change - say which client or service exercised it. -->

```bash
npm test
npm run typecheck
```

## Checklist

- [ ] Tests added or updated for the behavior change
- [ ] `CHANGELOG.md` updated under Unreleased
- [ ] Docs updated when the public surface changed
- [ ] No new runtime dependency
- [ ] No secrets, tokens or personal data in the diff or logs
