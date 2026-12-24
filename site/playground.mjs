import { icon } from './ui.mjs';
const tabs = [
  ['mcp', 'braces', 'MCP'],
  ['a2a', 'messages-square', 'A2A'],
  ['discovery', 'compass', 'Discovery'],
  ['compare', 'chart-no-axes-column', 'Compare sizes'],
  ['config', 'sliders-horizontal', 'Configure'],
];
const copy = (id, name) => `<button type="button" class="pg-icon" data-pg-copy="${id}" aria-label="Copy ${name}" title="Copy ${name}">${icon('copy')}${icon('check')}</button>`;
const title = 'Protocol playground';
const description = 'Run requests against a sample catalog, inspect discovery documents and compare response sizes.';
const html = `<div class="pg-shell" data-pg-root>
  <div class="pg-intro">
    <div><h1>${title}</h1><p>${description}</p></div>
    <span class="pg-local">${icon('laptop')} Runs in your browser</span>
  </div>
  <nav class="pg-tabs" role="tablist" aria-label="Playground modes">
    ${tabs.map(([id, glyph, label], i) => `<button type="button" id="${id}" role="tab" aria-controls="pg-panel" aria-selected="${i === 0}" tabindex="${i ? '-1' : '0'}">${icon(glyph)}${label}</button>`).join('')}
  </nav>
  <noscript>Enable JavaScript for local execution, or read the <a href="../examples/catalog/">catalog example</a>.</noscript>
  <section id="pg-panel" class="pg-panel" role="tabpanel" aria-labelledby="mcp" tabindex="0">
    <div class="pg-toolbar">
      <div class="pg-presets">
        <div id="pg-choice">
          <label for="pg-preset" id="pg-label">Example</label>
          <select id="pg-preset"><option>Loading examples…</option></select>${icon('chevron-down')}
        </div>
        <div class="pg-route" id="pg-route"><b id="pg-method">POST</b><code id="pg-path">/mcp</code></div>
      </div>
      <div class="pg-actions">
        <button type="button" id="pg-reset" class="pg-secondary" title="Restore this example">${icon('rotate-ccw')} Reset</button>
        <button type="button" id="pg-run" class="pg-primary" disabled>${icon('play')} <span id="pg-run-label">Run request</span></button>
      </div>
    </div>
    <div class="pg-grid">
      <div class="pg-pane">
        <div class="pg-heading">
          <h2 id="pg-left-label">Request</h2>
          <span id="pg-left-meta" class="pg-meta">JSON</span>
          ${copy('pg-input','request')}
        </div>
        <div class="pg-edit" id="pg-edit">
          <div id="pg-lines" aria-hidden="true">1</div>
          <textarea id="pg-input" rows="16" spellcheck="false" autocapitalize="off" autocomplete="off" maxlength="32000"
            aria-labelledby="pg-left-label" aria-describedby="pg-note" wrap="off"></textarea>
        </div>
        <div class="pg-choices" id="pg-docs" hidden></div>
        <form class="pg-fields" id="pg-form" hidden>
          <label>Site name<input name="name" required maxlength="60" autocomplete="off"></label>
          <label>HTTPS origin<input type="url" name="url" required maxlength="200" autocomplete="off" spellcheck="false"></label>
          <label>Tool name<input name="tool" pattern="[a-z][a-z0-9_]{0,63}" required maxlength="64" autocomplete="off" spellcheck="false" title="Start with a lowercase letter. Use lowercase letters, numbers and underscores."></label>
          <label class="pg-check"><input name="guides" type="checkbox"> Generate public guides</label>
          <label class="pg-check"><input name="structured" type="checkbox"> Require structured WebMCP results</label>
        </form>
        <div id="pg-stats" class="pg-stats" hidden></div>
        <div class="pg-bar">
          <span id="pg-left-foot">Edit the JSON to try another request.</span>
          <kbd id="pg-key">Ctrl ↵</kbd>
        </div>
      </div>
      <div class="pg-pane">
        <div class="pg-heading">
          <h2 id="pg-right-label">Response</h2>
          <span id="pg-status" class="pg-meta" role="status">Loading SDK…</span>
          ${copy('pg-code','response')}
        </div>
        <pre class="pg-view" tabindex="0" aria-labelledby="pg-right-label"><code id="pg-code"></code></pre>
        <div class="pg-bar">
          <span id="pg-right-foot">The SDK runs with sample data in this tab.</span>
          <button id="pg-details-toggle" type="button" aria-controls="pg-headers" aria-expanded="false">Headers ${icon('chevron-down')}</button>
        </div>
      </div>
    </div>
    <div class="pg-headers" id="pg-headers" hidden>
      <div><h3>Request headers</h3><pre id="pg-request-headers" tabindex="0"></pre></div>
      <div><h3>Response headers</h3><pre id="pg-response-headers" tabindex="0"></pre></div>
    </div>
  </section>
  <div class="pg-explainer">
    <p id="pg-note">This runs the TypeScript gateway in memory. No requests go to a merchant or model. <a href="../docs/languages/">Try the SDKs in your language</a>.</p>
    <a id="pg-guide" href="../docs/mcp/">MCP guide</a>
  </div>
  <div class="pg-sr" role="status" id="pg-copy-note"></div>
</div>`;

const markdown = `# ${title}

${description}

[Open the playground](/playground/) in a browser with JavaScript enabled. Calls run
against a local AgentGate instance with a read-only catalog. Inputs and
results stay in the tab. On the published site, a successful run you start
sends only the event name \`playground_run\` to our counter. We keep daily
totals for up to 90 days and honor Do Not Track and Global Privacy Control.
Hosting providers may keep separate request logs.

## MCP

Edit the request and choose **Run request** or press Ctrl+Enter (Cmd+Enter
on macOS). The [MCP examples](/playground/#mcp) cover tool calls, listing tools,
initialization, discovery and an invalid argument. Open **Headers** for
transport details. The default tool accepts a name fragment such as
\`mug\`, \`lamp\` or \`bag\`.

\`\`\`json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "search_products",
    "arguments": { "query": "mug", "responseMode": "compact" }
  }
}
\`\`\`

[How MCP requests work](/docs/mcp/)

## A2A

In [A2A](/playground/#a2a), send the same search term with JSON, text or both
outputs. The handler reads the first text part as a name fragment.
\`configuration.acceptedOutputModes\` controls reply parts. The HTTP Accept
header selects transport framing. [A2A guide](/docs/a2a/)

## Discovery

[Preview documents](/playground/#discovery) for the gateway configuration in this
tab. The connection card describes the transport. The tool card describes
what this anonymous caller can access. [Discovery guide](/docs/discovery/)

## Compare sizes

[Compare full and compact results](/playground/#compare) for the same catalog query.
AgentGate removes fields marked \`x-agentgate-compact: omit\` in the output
schema when the caller requests compact mode. Byte counts include the MCP
result and its compatibility text, excluding transport and JSON-RPC fields.
Token estimates use four bytes per token. [Catalog example](/examples/catalog/)

## Configure

[Configure the gateway](/playground/#config) to change the sample name, HTTPS origin,
tool name, public guides and WebMCP result format. The preview updates the
other tabs. The URL only supplies metadata. Copy the generated TypeScript
and [mount the gateway](/docs/quickstart/) to serve it. The tool and
skill are public and must only return public data. Reload to discard changes.
`;
export const playground = { path: 'playground/', title, description, html, markdown };
