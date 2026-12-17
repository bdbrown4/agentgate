# Authentication

First decide who can connect. Then decide which operations each connected caller may use. Keep record-level checks in the application that owns the data.

## Choose an identity source

| Caller | Integration | What to plan for |
| --- | --- | --- |
| A trusted service you operate | `auth.keys` | Key storage, explicit scopes and rotation |
| A client with an access token from your identity provider | `jwtAuthenticator` or `introspectionAuthenticator` | Issuer, audience and scope mapping |
| A third-party client asking a person for delegated access | `auth.oauth` | Login, consent, code exchange and shared grant storage |
| A caller known to your existing backend | `auth.verify` | Stable identity, tenant and the exact privileges granted |

The default anonymous principal has no scopes. With `auth.required: true`, MCP and A2A require valid credentials even when a tool is declared public. Discovery remains accessible. With the default `false` you can combine an open hours lookup with a staff-only inventory lookup.

## Add a scoped tool

Import the [quickstart configuration](/docs/quickstart/) in a server module. Store a generated credential in the server environment. Keep it out of browser bundles and public examples.

```ts
import { createAgentGateway } from '@bdbrown4/agentgate';
import { library } from './agentgate.config.ts';

const key = process.env.LIBRARY_STAFF_KEY;
if (!key) throw new Error('Set LIBRARY_STAFF_KEY on the server');

export const gateway = createAgentGateway({
  ...library,
  auth: {
    keys: [{ name: 'desk-service', key, scopes: ['desk:read'] }],
  },
  rateLimit: { windowMs: 60_000, max: 60 },
  mcp: {
    ...library.mcp,
    tools: [
      ...(library.mcp?.tools ?? []),
      {
        name: 'desk_queue',
        description: 'Read the number of requests waiting for the service desk.',
        scopes: ['desk:read'],
        annotations: { readOnlyHint: true },
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        handler: () => ({
          content: [{ type: 'text', text: '3 requests waiting' }],
          structuredContent: { waiting: 3 },
        }),
      },
    ],
  },
});
```

Run this module’s gateway through your [server adapter](/docs/node/). Repeat the quickstart’s `tools/list` request anonymously and with a service credential. Only the latter list should include `desk_queue`. This shell command expects the calling service to have the matching environment value.

```sh
curl -sS http://127.0.0.1:3000/mcp \
  -H "Authorization: Bearer $LIBRARY_STAFF_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":4,"method":"tools/list","params":{}}'
```

Specify scopes on every key. Omitting the key’s scope list grants wildcard access. The scope list on a tool is a separate requirement. If you declare a protected tool without any identity source, the gateway fails at registration.

## Verify tokens from an existing issuer

Supply this object as the `auth` option in place of the API key example. Replace the example issuer, audience and key URL with values configured for your resource server.

```ts
import { jwtAuthenticator, type AuthOptions } from '@bdbrown4/agentgate';

const issuer = 'https://identity.example/';
export const auth: AuthOptions = {
  required: true,
  authorizationServer: issuer,
  authenticators: [jwtAuthenticator({
    issuer,
    audience: 'https://library.example/mcp',
    jwksUri: 'https://identity.example/keys',
    algorithms: ['RS256'],
    scopesClaim: 'scope',
  })],
};
```

`authorizationServer` advertises where clients obtain tokens. The authenticator verifies the token. Ensure the provider issues the exact audience and maps `desk:read` into the selected claim. A correct signature alone does not establish that the token was issued for this API. For opaque tokens, use the provider’s introspection flow.

## Issue delegated access with OAuth

Use the built-in server when your application can authenticate the person and collect consent. The callback checks the current session, client, redirect URI and requested scopes before returning a grant.

The built-in server derives its supported scopes from configured API keys. This example keeps the desk service from the previous section and adds delegated access. The staff key remains a valid server credential. Never pass it to the assistant or the browser.

```ts
import type { AuthOptions, AuthorizeRequest } from '@bdbrown4/agentgate';

type Consent = (input: AuthorizeRequest) => Promise<{ accountId: string } | false | Response>;

export function delegatedAuth(review: Consent, staffKey: string): AuthOptions {
  if (!staffKey) throw new Error('Set LIBRARY_STAFF_KEY on the server');
  return {
    required: true,
    keys: [{ name: 'desk-service', key: staffKey, scopes: ['desk:read'] }],
    oauth: {
      issuer: 'https://library.example',
      async onAuthorize(input) {
        if (input.scopes.length !== 1 || input.scopes[0] !== 'desk:read') {
          return false;
        }
        const decision = await review(input);
        if (decision instanceof Response) return decision;
        return decision ? { subject: decision.accountId, scopes: ['desk:read'] } : false;
      },
    },
  };
}
```

An application can return a `Response` to send the user to its login or consent UI. Preserve the original request safely, then evaluate consent again after the user returns. The client exchanges an approved authorization code using PKCE. Store grants in `auth.oauth.store` when the flow spans processes or restarts. See [OAuth state](/docs/oauth-state/).

This example issues access tokens only. For renewable grants, implement
`onRefresh` to recheck the authenticated account, client, consent and scopes.
When upgrading an existing service, first follow the [migration checklist](/docs/migration/).

## Test the boundaries

- List and invoke the protected tool with no key, an invalid key and an authorized key. Check for side effects as well as status codes.
- Test a valid identity that lacks `desk:read`. Tool visibility and direct invocation should enforce the same restriction.
- For account-specific operations, check the caller and tenant against the record. A display name is unsuitable as an ownership key.
- Keep public guides, audit events and error messages free of credentials. Configure proxy trust only after reviewing which headers your proxy replaces.

Continue with [permissions](/docs/permissions/), [data boundaries](/docs/data-boundaries/) and the [configuration reference](/docs/config-reference/).
