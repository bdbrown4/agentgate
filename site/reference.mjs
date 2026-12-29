// Build the API reference from the package export map and fresh .d.ts files.
// Emit to memory so the Pages job never depends on a checked-in dist directory.
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { build } from './ui.mjs';

const modules = {
  ucp: ['Universal Commerce Protocol', 'Serve the shopping profile, catalog and optional merchant operations on dedicated routes.', 'ucp', 'createUcpGateway'],
  core: ['Core SDK', 'Create a gateway, register tools, and configure authentication and discovery.', 'concepts', 'createAgentGateway'],
  testing: ['Contract tests', 'Check ranked search results, effects, retries and recovery across routes in an isolated fixture.', 'contract-testing', 'runReadOnlyContract'],
  transactions: ['Transaction journal', 'Claim a business effect once across protocols and recover the original outcome by lookup.', 'transactions', 'TransactionJournal'],
  baseline: ['Doctor baselines', 'Capture an MCP contract and compare it with a reviewed snapshot for the same caller.', 'release-review', 'captureBaseline'],
  governance: ['Governance reports', 'Inspect registered policy privately and compare releases without running application code in the reviewer.', 'release-review', 'buildGovernanceReport'],
  federation: ['Federation', 'Expose selected tools and skills from trusted upstream services.', 'federation', 'createFederatedGateway'],
  efficiency: ['Response efficiency', 'Measure result sizes and offer a compact representation of public data.', 'efficiency', 'selectResponse'],
  markdown: ['Markdown', 'Negotiate a public Markdown response and report its estimated token count.', 'storefront', 'markdownPage'],
  webmcp: ['WebMCP', 'Load browser tools, manage their lifecycle, and extend the current page.', 'webmcp', 'loadWebMcp'],
  forms: ['Form attributes', 'Describe form fields to browser agents and preserve human submission.', 'webmcp', 'webMcpForm'],
  'catalog-markup': ['Catalog markup', 'Generate JSON-LD for a product or a menu from your own public data.', 'storefront', 'catalogProductJsonLd'],
  signals: ['Content signals', 'Declare preferences for search, AI input, and model training.', 'storefront', 'contentSignalHeaders'],
  traffic: ['Traffic counters', 'Measure HTTP traffic and MCP operation outcomes by UTC hour.', 'mcp-analytics', 'createMcpAnalytics'],
  'public-documents': ['Public documents', 'Serve selected discovery files with their own origin and content policies.', 'public-documents', 'publicDocumentHandler'],
  node: ['Node.js adapter', 'Connect the gateway to a Node HTTP server and stream responses.', 'node', 'nodeHandler'],
  express: ['Express adapter', 'Mount the gateway on an Express or Connect application.', 'express', 'expressMiddleware'],
  next: ['Next.js adapter', 'Serve the gateway through App Router route handlers.', 'next', 'nextHandlers'],
  'state/redis': ['Redis store', 'Share state through an existing Redis client and isolate keys by prefix.', 'multi-instance', 'createRedisStore'],
  'state/postgres': ['PostgreSQL store', 'Persist shared state using your PostgreSQL client or pool.', 'multi-instance', 'createPostgresStore'],
  'state/sqlite': ['SQLite store', 'Persist state using a SQLite database you open and manage.', 'multi-instance', 'createSqliteStore'],
  payments: ['Payments', 'Explore payment contracts, sandbox methods, spending limits, ACP, AP2, and MPP.', 'payments', 'PaymentsEngine'],
};

// Sections in the large entry points. Membership comes from the source file
// behind each re-export, so new symbols appear in their own topic automatically.
const sections = {
  'Gateway and configuration': ['config-reference', 'gateway', 'types'],
  'Tool registry': ['extending', 'registry'],
  'MCP tools, resources and prompts': ['mcp', 'surfaces/mcp'],
  'A2A messages and tasks': ['a2a', 'surfaces/a2a', 'a2a-reply'],
  'WebMCP and forms': ['webmcp', 'surfaces/webmcp', 'forms'],
  'Discovery and server cards': ['discovery', 'discovery', 'surfaces/ai-catalog', 'surfaces/media-types'],
  'Public guides': ['guides', 'surfaces/guides', 'surfaces/llms-txt'],
  'Public documents': ['public-documents', 'public-documents'],
  'Storefronts and content': ['storefront', 'markdown', 'catalog-markup', 'signals', 'traffic'],
  'Universal Commerce Protocol': ['ucp', 'ucp/index', 'ucp/operations', 'ucp/profiles', 'ucp/commerce', 'ucp/catalog'],
  'Authentication and rate limits': ['authentication', 'oauth', 'middleware', 'auth/jwt', 'auth/introspection'],
  'Approvals and tool policy': ['permissions', 'approval', 'policy'],
  'Operations': ['operations', 'operations'],
  'State stores': ['multi-instance', 'state'],
  'OpenAPI': ['openapi', 'importers/openapi'],
  'Validation': ['validation', 'validate'],
  'Response efficiency': ['efficiency', 'efficiency', 'response-format'],
  Doctor: ['doctor', 'doctor', 'doctor-assessments'],
  'Release review': ['release-review', 'baseline', 'governance', 'governance-format', 'federation/inventory'],
  'HTTP adapters': ['fetch', 'adapters/node', 'adapters/express', 'adapters/next'],
  'Engine and routes': ['payments', 'payments/engine', 'payments/surface'],
  'Amounts and scopes': ['payments', 'payments/money'],
  'Merchant contracts': ['payments', 'payments/contracts'],
  'Spending limits': ['payments', 'payments/budget'],
  'Sandbox methods': ['payments', 'payments/sandbox'],
  'Agentic Commerce Protocol': ['payments', 'payments/acp'],
  'Agent Payments Protocol': ['payments', 'payments/ap2'],
  'Machine Payments Protocol': ['payments', 'payments/mpp'],
};

const sectionOf = file => Object.keys(sections).find(s => sections[s].slice(1).includes(file));
const maturity = (file, name) => {
  if (name === 'planFederation') return 'Preview';
  if (file === 'ucp' || file.startsWith('ucp/')) return 'Experimental';
  if (/^(baseline|governance|federation\/inventory)/.test(file)) return 'Preview';
  if (file === 'payments' || file.startsWith('payments/')) return 'Experimental';
  if (['forms', 'webmcp', 'surfaces/webmcp'].includes(file)) return 'Preview';
  if (file.startsWith('federation') || ['surfaces/a2a', 'a2a-reply'].includes(file)) return 'Supported';
  return 'Stable';
};

const code = value => '`' + value + '`';
const block = value => ['```ts', value, '```'].join('\n');
const nameCompare = (a, b) => a.name.localeCompare(b.name, 'en');
const guideUrl = slug => slug === 'doctor' ? '/doctor/' : '/docs/' + slug + '/';
const moduleSlug = key => key === '.' ? 'core' : key.slice(2);
const modulePath = slug => 'reference/' + slug + '/';
const link = entry => '[' + code(entry.name) + '](/' + entry.path + ')';
const moduleLink = slug => '[' + modules[slug][0] + '](/' + modulePath(slug) + ')';
const files = source => source.fileName.replaceAll('\\', '/').replace(/\.d\.ts$|\.ts$/, '');
const flatten = s => s.replace(/\s+/g, ' ').trim();
const articleText = s => flatten(s).replace(/`[^`]+`|<([^>]+)>/g, (v, tag) => tag ? '&lt;' + tag + '&gt;' : v);
const tableText = s => articleText(s).replaceAll('|', '\\|');

function compile(root, pkg) {
  const config = ts.getParsedCommandLineOfConfigFile(path.join(root, 'sdks/typescript/tsconfig.build.json'),
    { declaration: true, emitDeclarationOnly: true, stripInternal: true }, {
      ...ts.sys, onUnRecoverableConfigFileDiagnostic(d) { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')); },
    });
  const program = ts.createProgram(config.fileNames, config.options);
  const checker = program.getTypeChecker();
  const emitted = new Map();
  const result = program.emit(undefined, (file, body, bom, onError, sources) => {
    if (!file.endsWith('.d.ts')) return;
    const source = ts.createSourceFile(files(sources[0]) + '.d.ts', body, ts.ScriptTarget.Latest, true);
    const symbols = new Map();
    for (const node of source.statements) {
      const names = ts.isVariableStatement(node) ? node.declarationList.declarations : [node];
      for (const part of names) {
        if (!part.name) continue;
        const name = part.name.getText();
        if (!symbols.has(name)) symbols.set(name, []);
        symbols.get(name).push(node);
      }
    }
    emitted.set(files(sources[0]), symbols);
  });
  const errors = [...config.errors, ...result.diagnostics];
  if (result.emitSkipped || errors.length) throw new Error(ts.formatDiagnostics(errors, {
    getCanonicalFileName: x => x, getCurrentDirectory: () => root, getNewLine: () => '\n',
  }));

  const entries = new Map();
  const byModule = new Map();
  const support = new Map();
  const sourceRoot = path.join(root, 'sdks/typescript/src').replaceAll('\\', '/');
  for (const [file, names] of emitted) {
    for (const [name, nodes] of names) {
      if (!nodes.every(n => ts.isTypeAliasDeclaration(n) || ts.isInterfaceDeclaration(n))) continue;
      if (!support.has(name)) support.set(name, new Map());
      support.get(name).set(file, nodes);
    }
  }
  for (const [subpath, entrypoint] of Object.entries(pkg.exports)) {
    const slug = moduleSlug(subpath);
    if (!modules[slug]) throw new Error('Add an API reference overview for ' + subpath);
    const filename = path.resolve(root, 'sdks/typescript', entrypoint.types);
    const relative = path.relative(config.options.outDir, filename).replace(/\.d\.ts$/, '.ts');
    const source = program.getSourceFile(path.join(config.options.rootDir, relative));
    if (!source) throw new Error('Cannot resolve ' + entrypoint.types + ' under src/');
    const members = [];
    for (const alias of checker.getExportsOfModule(checker.getSymbolAtLocation(source))) {
      const symbol = alias.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(alias) : alias;
      const name = alias.getName();
      const location = symbol.declarations?.[0];
      if (!location) throw new Error('No declaration for ' + name + ' in ' + subpath);
      const sf = location.getSourceFile();
      const file = files(sf);
      const nameInFile = symbol.getName();
      const nodes = emitted.get(file)?.get(nameInFile);
      if (!nodes?.length) throw new Error('No emitted signature for ' + name + ' in ' + file);
      const previous = entries.get(name);
      if (previous && previous.nodes !== nodes) throw new Error('Ambiguous public export ' + name);
      if (!previous) {
        const line = sf.getLineAndCharacterOfPosition(location.getStart(sf)).line + 1;
        const moduleFile = path.posix.relative(sourceRoot, file);
        const docs = ts.displayPartsToString(symbol.getDocumentationComment(checker));
        const item = { name, file: moduleFile, nodes, docs, line, imports: [] };
        entries.set(name, item);
        support.get(nameInFile)?.delete(file);
      }
      const entry = entries.get(name);
      entry.imports.push(slug);
      members.push(entry);
    }
    if (!members.length) throw new Error('No public exports for ' + subpath);
    byModule.set(slug, members);
  }
  return { entries, byModule, support };
}

const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
function publicNode(node) {
  if (!ts.isClassDeclaration(node)) return node;
  const members = node.members.filter(m => !m.modifiers?.some(mod =>
    mod.kind === ts.SyntaxKind.PrivateKeyword || mod.kind === ts.SyntaxKind.ProtectedKeyword)
    && !ts.isPrivateIdentifier(m.name ?? m));
  return ts.factory.updateClassDeclaration(node, node.modifiers, node.name, node.typeParameters,
    node.heritageClauses, members);
}

// Keep signatures from the compiler, including overloads and inferred returns.
// Private source-tree import paths don't work for npm consumers. Present those
// types by name and link to their exported pages separately.
function signature(node, source = node.getSourceFile()) {
  return printer.printNode(ts.EmitHint.Unspecified, node, source)
    .replace(/import\(["']\.[^"']*["']\)\./g, '')
    .replace(/^( +)/gm, spaces => ' '.repeat(Math.floor(spaces.length / 2)));
}

function typeNames(nodes) {
  const names = new Set();
  function visit(node) {
    if (ts.isTypeReferenceNode(node)) names.add(node.typeName.getText());
    if (ts.isTypeQueryNode(node)) names.add(node.exprName.getText());
    if (ts.isExpressionWithTypeArguments(node)) names.add(node.expression.getText());
    if (ts.isImportTypeNode(node) && node.qualifier) names.add(node.qualifier.getText());
    ts.forEachChild(node, visit);
  }
  nodes.forEach(visit);
  return names;
}

function kind(node) {
  if (ts.isFunctionDeclaration(node)) return 'Function';
  if (ts.isInterfaceDeclaration(node)) return 'Interface';
  if (ts.isClassDeclaration(node)) return 'Class';
  if (ts.isTypeAliasDeclaration(node)) return 'Type';
  if (ts.isVariableStatement(node)) return 'Constant';
  throw new Error('Unrecognized public declaration ' + ts.SyntaxKind[node.kind]);
}

function importCode(entry, pkg, slug) {
  const specifier = pkg.name + (slug === 'core' ? '' : '/' + slug);
  const type = ['Interface', 'Type'].includes(entry.kind) ? 'type ' : '';
  return "import " + type + "{ " + entry.name + " } from '" + specifier + "';";
}

function docsFor(member) {
  const comments = member.jsDoc?.map(doc => ts.getTextOfJSDocComment(doc.comment)).filter(Boolean) ?? [];
  const deprecated = ts.getJSDocDeprecatedTag(member);
  if (deprecated) comments.push('Deprecated. ' + (ts.getTextOfJSDocComment(deprecated.comment) || ''));
  return comments.join(' ');
}

// Supplement missing field descriptions and distinguish viewing an approval
// from submitting a decision, which the old field comment did not cover.
const fieldHelp = {
  'GatewayOptions.site': 'Required. The name and public URL used in generated links and discovery documents.',
  'GatewayOptions.access.requireExplicitPolicy': 'Defaults to true. Declare each tool public or assign at least one scope.',
  'ApprovalOptions.authenticateApprover': 'Authenticate a human to view and decide requests. Without this callback the link can open the page, but decisions are refused by default.',
  'McpTool.name': 'Unique identifier clients pass to tools/call.',
  'McpTool.inputSchema': 'Describe an object of arguments and validate them before your handler runs.',
  'McpTool.handler': 'Return a tool result, either directly or through a promise. Check record ownership against the principal in the context.',
  'McpTool.scopes': 'Specify the permissions required on the authenticated principal.',
  'McpTool.public': 'Set to true on an unscoped tool to allow anonymous calls when gateway authentication is optional. Declared scopes still apply.',
};

function fieldNotes(node, owner, parent = '') {
  const result = [];
  const members = node.members ?? node.type?.members;
  if (!members) return result;
  for (const member of members) {
    const name = parent + (member.name?.getText() ?? (ts.isConstructorDeclaration(member) ? 'constructor' : ''));
    const comment = fieldHelp[owner + '.' + name] ?? docsFor(member);
    if (name && comment) {
      const label = name + (member.questionToken ? '?' : '') + (member.parameters ? '()' : '');
      result.push('- ' + code(label) + ' — ' + articleText(comment));
    }
    if (member.type && ts.isTypeLiteralNode(member.type)) result.push(...fieldNotes(member.type, owner, name + '.'));
  }
  return result;
}

function declare(entry, api) {
  const { entries, support } = api;
  const nodes = entry.nodes.map(publicNode);
  entry.kind = kind(nodes[0]);
  entry.signature = nodes.map((n, i) => signature(n, entry.nodes[i].getSourceFile())).join('\n');
  entry.notes = nodes.flatMap(n => fieldNotes(n, entry.name));
  entry.related = new Set();
  entry.usedBy = entry.usedBy ?? new Set();
  entry.support = new Map();
  const visit = declarations => {
    for (const name of typeNames(declarations)) {
      if (name === entry.name || entry.support.has(name)) continue;
      const sources = support.get(name);
      const local = sources?.get(files(ts.getOriginalNode(declarations[0]).getSourceFile()));
      const exported = entries.get(name);
      if (exported && !local) {
        entry.related.add(exported);
        (exported.usedBy ??= new Set()).add(entry);
      } else if (sources?.size) {
        if (!local && sources.size > 1) throw new Error('Ambiguous supporting type ' + name);
        const types = local ?? sources.values().next().value;
        entry.support.set(name, types.map(n => signature(n).replace(/^export /, '')).join('\n'));
        visit(types);
      }
    }
  };
  visit(nodes);
}

const overview = {
  SpendBudget: 'Reserve spending capacity, release unused holds, and reconcile earlier reservations.',
  BudgetOptions: 'Configure a spending ledger, currency limits, time source, and policy for unlisted currencies.',
  BudgetExceededError: 'Handle a requested reservation that exceeds the configured spending limits.',
  SpendLimit: 'Set per-operation and time-window limits for a currency in minor units.',
  Reservation: 'Track the amount held for one principal and operation, including its expiry.',
  ReservationState: 'Distinguish a held reservation from a settled or released one.',
  PaymentsEngine: 'Coordinate policy, approval, dispatch, receipts, and reconciliation for a payment operation.',
  PaymentsEngineOptions: 'Connect merchant adapters, persistent records, approval checks, budgets, and mandate verification.',
  PayInput: 'Identify the principal, merchant, priced items, exact total, and idempotency key for one attempt.',
  PaymentOutcome: 'Handle paid, pending approval, uncertain, declined, and failed payment results.',
  PaymentsSurface: 'Resolve authoritative unit prices, totals, and the pricing revision for a quote.',
  PaymentsSurfaceOptions: 'Choose the engine, price source, merchant name, and optional MCP payment tool.',
  mountPayments: 'Register payment HTTP endpoints and the optional payment tool on a gateway.',
  SandboxMethod: 'Simulate processor dispatches and inspect a local ledger to test retry and recovery behavior.',
  SandboxBehavior: 'Choose a simulated capture, dropped response, or failure for a sandbox dispatch.',
  SandboxLedgerEntry: 'Inspect the idempotency key, operation, amount, payee, and status of a simulated dispatch.',
  ACP_SNAPSHOT: 'Identify the ACP revision implemented by this release.',
  ACP_SUPPORTED_VERSIONS: 'Inspect the list of ACP revisions accepted by this checkout implementation.',
  AcpLineItem: 'Describe one priced checkout line, its item identifier, quantity, and unit amount.',
  InvalidQuote: 'Signal a customer-correctable quote problem. Its message can appear in the HTTP 400 response.',
  AcpFulfillmentSelection: 'Use the selected option ID, fulfillment type and assigned item IDs when calculating checkout totals.',
  AcpMerchantHost: 'Implement pricing, fulfillment, token redemption, and order creation in your merchant application.',
  AcpOrder: 'Describe the merchant order returned after checkout completion.',
  AcpPaymentHandler: 'Advertise a payment handler the merchant accepts for checkout.',
  AcpSession: 'Track ACP checkout state, priced line items, payment details, and available next steps.',
  AcpSurface: 'Load and save checkout session records with the configured ACP store.',
  AcpSurfaceOptions: 'Connect the merchant and payments engine, then set checkout expiry and idempotency limits.',
  AcpTotals: 'Provide the merchant subtotal, tax, shipping, discounts, and final checkout amount.',
  mountAcp: 'Register checkout and order routes backed by the merchant and payments engine.',
  AP2_HASH_ALG: 'Identify the digest algorithm used when binding mandates to checkout terms.',
  AP2_VERSIONS: 'Inspect the schema IDs for open and closed checkout and payment mandates.',
  Ap2Error: 'Distinguish mandate, credential, mode, expiry, and receipt failures by error code.',
  Ap2Merchant: 'Identify the merchant expected by the mandate verifier.',
  Ap2Verifier: 'Check checkout and payment mandates against their expected terms and verify signed receipts.',
  Ap2VerifierOptions: 'Set merchant identity, trusted keys, credential provider, receipt signing, and clock tolerance.',
  CheckoutVerification: 'Read verified checkout claims, their hash, the delegation mode, and the verification receipt.',
  PaymentVerification: 'Inspect the verified payee, amount, mandate binding, verifier, and receipt.',
  MandateVerifier: 'Supply a credential provider that verifies a payment mandate against payee, amount, and checkout hash.',
  Mpp: 'Issue challenges, verify credentials, and track fulfillment outcomes for paid requests.',
  MPP_DRAFT: 'Identify the HTTP payment authentication draft implemented by this release.',
  MPP_MCP_BINDING: 'Identify the draft used to carry payment challenges over MCP.',
  MppChallenge: 'Describe the payment challenge, including its method, intent, request, and optional expiry.',
  MppCredential: 'Carry a challenge and method-specific evidence back to the verifier.',
  MppError: 'Handle a payment protocol error by its code and optional receipt.',
  MppOptions: 'Set the challenge key, realm, methods, storage backend, and expiry behavior.',
  MppReceipt: 'Record a successful verification with a method, timestamp, and reference.',
  MppResourceOptions: 'Configure a paid URL or MCP tool, its price, delivery handler, and failure policy.',
  MppVerification: 'Inspect the verified challenge, receipt, and any recovery claim before fulfillment.',
  serializeChallenge: 'Format a challenge as a Payment authentication header value.',
  parseChallenge: 'Parse an HTTP Payment challenge and check its required parameters.',
  encodeCredential: 'Serialize a payment credential as base64url-encoded JSON.',
  decodeCredential: 'Read a base64url-encoded credential before verifying the underlying evidence.',
  encodeReceipt: 'Serialize a successful verification receipt as base64url-encoded JSON.',
  mountMpp: 'Register a paid HTTP resource and its optional MCP tool.',
  MoneyFormat: 'Describe a currency code, its decimal precision, and its optional network.',
  Money: 'Represent an exact, nonnegative amount in the minor units of its format.',
  money: 'Build a monetary amount from an integer number of minor units and a format.',
  moneyFormat: 'Validate the currency code, decimal precision, and optional network of a monetary value.',
  PaymentAction: 'Name an operation covered by a payment scope, from reading a quote to issuing a refund.',
  paymentScope: 'Get the required scope name for one payment action.',
  PaymentHost: 'Provide the pricing, payment, mandate, or receipt adapters used by the merchant.',
  PaymentReceipt: 'Describe a payment outcome without exposing provider credentials or the original mandate.',
  AdapterCapabilities: 'Declare adapter identity, supported revisions, available operations, and simulation mode.',
  buildMcpConnectionCard: 'Describe how a client connects to the MCP endpoint and which protocol revisions it can use.',
  buildMcpServerCard: 'List the tools, prompts, and resources visible to the caller in an MCP tool card.',
  mcpServerCardUrl: 'Resolve the connection card URL from the configured override or the MCP endpoint.',
  MCP_SERVER_CARD_TYPE: 'Media type for MCP server cards.',
  AI_CATALOG_TYPE: 'Media type for an AI Catalog document.',
  A2A_AGENT_CARD_TYPE: 'Media type for an A2A agent card.',
  DiscoveryLinks: 'Read the public URLs for the discovery documents and services enabled on a gateway.',
  DiscoveryLinkOptions: 'Choose absolute URLs or provide page-specific overrides when generating links.',
  DiscoveryPage: 'Advertise the Markdown version of a public page and override externally visible addresses.',
  LinkEntry: 'Represent one HTTP link with a URL, relation, media type, and optional title.',
  AgentNoticeOptions: 'Customize the heading, site name, CSS class, and links in an agent notice.',
  agentDiscoveryHeaders: 'Add discovery links and content negotiation metadata to existing response headers.',
  agentHeadTags: 'Generate HTML discovery links for the head of a public page.',
  catalogLinkTag: 'Generate a link element pointing to the public AI Catalog.',
  PublicDescription: 'Inspect the public services, tools, and host-provided facts used to render guides.',
  PublicDescriptionOptions: 'Supply additional public facts for a generated guide.',
  PublicGuideFact: 'Provide a heading and body for a fact the host wants to publish.',
  PublicGuideTool: 'Describe a tool that an unauthenticated agent can discover in the public guide.',
  escapeHtml: 'Escape text before inserting it into HTML.',
  renderLlmsTxt: 'Render a Markdown map of the public site for llms.txt.',
  PublicDocument: 'Select a public document by a fixed name, excluding the caller-specific tool card.',
  PublicDocumentOptions: 'Choose discovery files, trusted origins, content signals, and an optional renderer.',
  publicDocumentHandler: 'Create a Fetch handler for a selected list of public discovery documents.',
  AgentSurface: 'Identify a discovery document, MCP request, A2A request, or Markdown response in a counter.',
  McpAnalytics: 'Read a detached snapshot of MCP operation totals for this gateway instance.',
  McpAnalyticsOptions: 'Choose a UTC retention window, a source classifier and a host-owned increment callback.',
  McpCount: 'One fixed-label MCP operation increment or an hourly total.',
  McpSource: 'Group unattributed requests separately from known monitor, test and referral hints.',
  McpOutcome: 'Distinguish successful, failed, pending and cancelled MCP operations.',
  ContractProtocol: 'Identify the entry point exercised by a read-only contract.',
  ContractStage: 'Locate a contract failure without logging the input, raw response or state snapshot.',
  assessSearchQuality: 'Compare captured search results with required IDs and negative controls. Returns a redacted report without invoking a tool.',
  SearchCase: 'Record the query, expected IDs, ranked result IDs and optional relevance constraints for one search.',
  SearchIssue: 'Identify empty, incomplete, unrelated, duplicate or poorly ranked search results and failed negative controls.',
  SearchQuality: 'Review aggregate search outcomes and one-based case numbers without query text or result IDs.',
  TransactionIntent: 'Bind one merchant purchase and effect to its subject and approved terms digest.',
  TransactionContext: 'Identify the original route and stable provider key for dispatch or lookup.',
  TransactionResolution: 'Report a verified receipt, definitive failure, cancellation or an unresolved outcome.',
  TransactionRecord: 'Inspect the original adapter, claim binding, status and opaque receipt.',
  TransactionCode: 'Classify invalid input, refusal, conflict, absent state, store failure or contradictory evidence.',
  TransactionAction: 'Dispatch one effect or look up an earlier outcome using the original provider key.',
  TransactionAuthorization: 'Check the current caller and approved terms on every request, including retries.',
  TransactionError: 'Handle a journal error by its fixed code.',
  TransactionJournal: 'Atomically admit one dispatch per effect and resolve ambiguity with a read-only lookup.',
  TransactionStore: 'Provide get, insert-if-absent and compare-and-set on shared durable state.',
  transactionClaim: 'Build the proposed record for a conditional insert inside a host database transaction.',
  TransactionContract: 'Supply isolated adapters, expected effects and an independent state observer.',
  TransactionScenario: 'Select a race, lost reply, failure or cancellation.',
  TransactionReply: 'Normalize a verified business outcome and optional receipt for comparison.',
  TransactionStep: 'Select denial, execution, retry, altered terms or recovery in a fixture.',
  TransactionContractFailure: 'Find the failed transaction step and stage without returning private payloads.',
  runTransactionContract: 'Race routes or recover a lost reply, then verify replay, conflict and access checks.',
  ReadOnlyContract: 'Provide an isolated fixture, browser callback, expected result and state observer.',
  runReadOnlyContract: 'Run one read-only scenario through MCP, WebMCP and A2A with a shared expectation and independent state checks.',
  createMcpAnalytics: 'Create opt-in counters for MCP negotiation, tool lists and calls in your own monitoring system.',
  AgentCount: 'Report requests for an hour grouped by surface, method, and outcome.',
  AgentCounterOptions: 'Configure the path prefix, retention period, and callback for traffic counts.',
  CountOptions: 'Identify a Markdown response or supply the original request for counting.',
  createAgentCounter: 'Record aggregate request counts in memory and read a snapshot.',
  documentPaths: 'Map the fixed discovery document labels used by traffic counters to URL paths.',
  MarkdownOptions: 'Preserve host headers and choose how to count Markdown tokens.',
  MarkdownPageOptions: 'Render Markdown for a request, optionally falling through to the next handler.',
  markdownPage: 'Serve Markdown when requested and allow the host to handle other representations.',
  prefersMarkdown: 'Check whether the Accept header favors a Markdown representation.',
  contentSignal: 'Format the selected host preferences as a Content-Signal header value.',
  contentSignalHeaders: 'Add content preferences to a copy of the headers, preserving an existing policy.',
  CatalogPickup: 'Describe a pickup window for a product in the public catalog.',
  CatalogProduct: 'Supply public facts such as SKU, price, availability, description, and pickup details.',
  catalogMenuJsonLd: 'Build a Schema.org menu from a business profile and its public products.',
  DoctorAssessments: 'Compare machine-readable discovery, text-only discoverability and MCP connection readiness for one endpoint.',
  DoctorCheck: 'Inspect a check ID, result, observation, and suggested remediation.',
  DoctorCheckStatus: 'Distinguish a passing check, warning, failure, or skipped check.',
  DoctorHandshake: 'Record the negotiated MCP method, protocol revision, server name, and session behavior.',
  DoctorOptions: 'Set probe limits, expected tools, discovery requirements, and redirect policies.',
  DoctorReport: 'Review the three MCP assessments, detailed checks, handshake results, tool names and probe duration.',
  DoctorSummary: 'Count checks by status for one Doctor run.',
  DoctorSurface: 'Name a protocol or discovery surface for a Doctor configuration.',
  probeSite: 'Inspect a deployed site and compare advertised MCP contracts without calling a business tool.',
  formatDoctorReport: 'Format the MCP assessments and detailed checks for terminal output.',
  BaselineOptions: 'Choose a caller profile, deadline and optional credential with an exact endpoint pin.',
  DoctorBaseline: 'Store a private MCP contract with server identity, protocol, per-field fingerprints and annotation hints.',
  BaselineComparison: 'Inspect a comparison decision, reason and changed contract fields for the approved profile.',
  BaselineError: 'Distinguish a blocked capture from a run with insufficient evidence.',
  GovernanceOptions: 'Label a deployment and release, with optional business declarations and activity counts.',
  GovernanceActivity: 'Describe the observation window, collection coverage and aggregate event counts.',
  GovernanceDeclaration: 'Record an operator assertion about a tool’s effect, consent step and independent test reference.',
  GovernanceReport: 'Review registered access, approval rules, consistency and optional observations for one gateway.',
  FederationInventoryOptions: 'Label a deployment and supply optional review metadata keyed by protocol and namespace.',
  FederationInventoryMetadata: 'Record ownership, review status, dates, data classification and provider credential status.',
  FederationInventory: 'Read a private snapshot or aggregate counts for one federation startup attempt.',
  FederationInventoryReport: 'Inspect a validated plan or startup record for the deployment’s configured sources.',
  FederationInventorySource: 'Review one upstream destination fingerprint, protocol evidence, selected operations and last observations.',
  FederationInventoryOperation: 'Identify an imported tool or skill and its local access, approval and annotation declarations.',
  FederationInventoryDiff: 'Check comparison coverage, incomplete imports and changes by source and operation.',
  createFederationInventory: 'Create a passive, process-local recorder for one upcoming federation startup.',
  compareFederationInventories: 'Compare selected operations, declared policies and observed contracts for the same deployment.',
  EfficiencyOptions: 'Choose a maximum byte count for a result under review.',
  EfficiencyReport: 'Inspect byte cost, estimated tokens, repeated content, and recommendations.',
  selectResponse: 'Return the full result by default or apply a compact projection when requested.',
  ResponseMode: 'Select the default full representation or request a compact result.',
  WebMcpFieldOptions: 'Describe a form input to browser agents and optionally provide a display title.',
  webMcpForm: 'Generate declarative WebMCP attributes for a form and its named controls.',
  WebMcpBridge: 'Call an existing gateway tool or register a page-local browser tool.',
  webMcpManager: 'Look up the WebMCP tool manager exposed by the current browser.',
  WebMcpOptions: 'Set the page lifecycle signal, tool allowlist, and optional extension callback.',
  WebMcpToolInfo: 'Provide the name, description, schemas, and hints of a browser tool.',
  webMcpScript: 'Generate a browser registration script for publicly callable tools.',
  NodeAdapterOptions: 'Control how the Node adapter treats proxy headers when creating a Fetch request.',
  NextFunction: 'Pass control or an error to the next middleware in the Express chain.',
  NextRouteHandlers: 'Type the HTTP method handlers exported from a Next.js App Router route.',
  nextHandlers: 'Adapt a gateway to HTTP method exports for a Next.js App Router route.',
  expressMiddleware: 'Turn a gateway into Express or Connect middleware.',
  nodeHandler: 'Create a Node HTTP request listener backed by a gateway.',
  toWebRequest: 'Convert a Node HTTP request into a Fetch Request.',
  FederatedA2A: 'Select the A2A skills, card URL, revision, and local access policy for one upstream.',
  FederatedAccess: 'Declare public access or specify the scopes required to access an imported service.',
  FederatedMcp: 'Choose the MCP revision and the tools, access rules, and approvals for one upstream.',
  FederationControls: 'Configure allowed origins, a switch for outbound traffic, and an event callback.',
  FederationOptions: 'List the upstream MCP servers and A2A services to import and the controls they share.',
  FederationEvent: 'Observe an upstream exchange or a skipped startup using a namespace and outcome.',
  FederationSource: 'Configure a trusted upstream URL, namespace, credentials, and timeout on the host.',
  createRedisStore: 'Use an existing Redis client as a shared gateway state store.',
  RedisStoreOptions: 'Choose the Redis key prefix that isolates this gateway’s state.',
  createPostgresStore: 'Use a PostgreSQL client or pool as a shared gateway state store.',
  PostgresStoreOptions: 'Choose the PostgreSQL table used for gateway state.',
  createSqliteStore: 'Store state in an open SQLite database supplied by the host.',
  SqliteStoreOptions: 'Choose the SQLite table used for gateway state.',
  defineConfig: 'Get TypeScript checks and completions while authoring a gateway configuration.',
  resolveOptions: 'Apply gateway defaults, normalize the base path, and select a state store.',
  ResolvedOptions: 'Inspect the effective site, routes, authentication settings, and state store after defaults are applied.',
  SiteInfo: 'Set the site name, canonical public URL, and description that agents see.',
  ConfigurationError: 'Catch invalid settings when creating a gateway or registering a tool.',
  PluginApi: 'Register tools, resources, prompts, and skills under a plugin owner and optional namespace.',
  GatewayPlugin: 'Group related registrations into a named setup function for the gateway.',
  Registry: 'Keep a live collection of registrations indexed by key and tracked by owner.',
  RegistryConflictError: 'Identify a duplicate registration before it can shadow an existing entry.',
  ToolProvider: 'Read the tools currently in the registry without exposing its registration methods.',
  ToolContext: 'Read the authenticated principal, request, cancellation signal, and progress callback in a tool handler.',
  OnEvent: 'Receive a structured audit event from the gateway.',
  json: 'Create a JSON response with an optional status code and headers.',
  text: 'Create a text response and optionally specify the content type.',
  StandardSchemaV1: 'Describe a schema that supplies its own Standard Schema validation function.',
  StandardSchemaProps: 'Identify the schema vendor, validation routine, and optional input and output types.',
  StandardSchemaIssue: 'Report a validation message and the optional path to the invalid field.',
  StandardSchemaResult: 'Return the validated value or a list of issues from a Standard Schema validator.',
  InputSchema: 'Choose JSON Schema or a Standard Schema validator for a tool input.',
  InferToolArgs: 'Infer validated handler arguments from a Standard Schema output type.',
  isStandardSchema: 'Narrow an unknown schema value to the Standard Schema interface.',
  JsonSchema: 'Describe the accepted input fields and the structure of tool results.',
  ApiKey: 'Associate a secret key with a display name and the scopes it grants.',
  AuthOptions: 'Select identity providers, accepted audiences, and authentication requirements for protocol requests.',
  authenticate: 'Resolve a request to a principal using the configured keys, OAuth server, or bearer-token authenticators.',
  Authenticator: 'Provide an identity resolver that can accept a request or defer to the next resolver.',
  IntrospectionAuthenticatorOptions: 'Configure token introspection, client authentication, and the claims required by the host.',
  JwtAuthenticatorOptions: 'Configure issuer, audience, verification keys, and accepted signature algorithms.',
  OAuthServer: 'Register OAuth clients, issue authorization codes and tokens, and verify access tokens.',
  OAuthOptions: 'Set OAuth storage, consent, expiration, issuer, and client registration rules.',
  RegisteredClient: 'Describe a registered OAuth client and its permitted redirect destinations.',
  AuthorizeRequest: 'Review the client, redirect URI, requested scopes, and incoming request before granting consent.',
  RateLimitOptions: 'Set a request quota, window duration, optional shared counters, and proxy policy.',
  RateLimiter: 'Count requests per client in a fixed window and enforce the configured quota.',
  CorsOptions: 'Set allowed browser origins and private-network preflight behavior.',
  MemoryStore: 'Keep gateway state in process memory for the lifetime of one instance.',
  StateStore: 'Implement the asynchronous storage operations used by approvals, shared counters, and other gateway state.',
  ApprovalGate: 'Open, inspect, decide, and revoke approvals bound to a principal and tool arguments.',
  ApprovalOptions: 'Define which operations need approval, who can decide, and how an approval request is delivered.',
  ApprovalOutcome: 'Distinguish approved, denied, and pending requests before running a tool.',
  ApprovalRecord: 'Track requested terms, expiry, decision status, and the identity of the approver.',
  ApprovalChannel: 'Deliver a pending request through a host integration and optionally return a tool result.',
  hashArguments: 'Hash a deterministic JSON representation of the arguments to match an approval to a request.',
  ToolPolicy: 'Evaluate rules against a tool and principal, pause access, or consume a limited grant.',
  PolicyRule: 'Match a tool or read operation and constrain a decision by scopes, expiry, or usage limits.',
  PolicyOptions: 'Choose the fallback effect, clock, and read-only classification for policy decisions.',
  PolicyEffect: 'Allow a tool, deny it, or ask for a decision.',
  PolicyDecision: 'Inspect the effect, reason, and matching rule behind a tool policy decision.',
  policyPresets: 'Build rules for read access, repeated approval, one-time use, time limits, or denial.',
  OperationJournal: 'Record an operation from its first attempt through success, failure, or reconciliation.',
  BeginOperationInput: 'Bind an operation to a tool, arguments, principal, and optional idempotency settings.',
  OperationRecord: 'Inspect the status, attempt count, timestamps, and result reference for a journal entry.',
  OperationStatus: 'Describe the current stage of a recorded operation, including uncertain outcomes.',
  OperationConflictError: 'Catch an operation ID that conflicts with an existing journal entry.',
  OperationTransitionError: 'Catch an attempt to move an operation into an invalid next state.',
  RetryOutcome: 'Check whether a retry is allowed, why, and which operation record it applies to.',
  OpenApiDocument: 'Supply the server definitions, paths, and reusable components of an OpenAPI document.',
  OpenApiImportOptions: 'Choose operations, names, upstream credentials, and local access policies when importing an API.',
  OpenApiOperation: 'Describe the metadata, parameters, body, and responses for an imported operation.',
  OpenApiParameter: 'Describe an OpenAPI parameter, its location, and its validation schema.',
  importOpenApiTools: 'Convert selected operations from an OpenAPI document into MCP tools.',
  McpHandlers: 'Configure server metadata, allowed hosts, protocol versions, tools, resources, and prompts.',
  McpToolResult: 'Return content or an error from a tool call and include structured data where appropriate.',
  McpPrompt: 'Offer a named prompt template that turns arguments into a sequence of messages.',
  McpResource: 'Provide a named URI and a reader that returns its contents to MCP clients.',
  McpToolAnnotations: 'Give clients hints about read access, destructive actions, idempotency, and external effects.',
  A2AHandlers: 'Implement message processing, task lookup, and cancellation for an A2A service.',
  A2ARequestContext: 'Inspect the caller, requested output modes, and abort signal for an A2A request.',
  A2ATask: 'Represent a task and track its progress for an A2A client.',
  AgentCard: 'Describe a service, its available skills, and the input and output modes advertised to A2A 0.3 clients.',
  AgentSkill: 'Publish a named A2A skill with its description, tags, and examples.',
  buildAgentCard: 'Build the A2A 0.3 agent card from gateway settings and a list of skills.',
  TaskState: 'Track whether an A2A task needs input, is still running, or has reached a final state.',
  MemoryTaskStore: 'Keep A2A tasks in memory for one process.',
  createStateTaskStore: 'Share A2A task records across instances using a configured state store.',
  a2aReplyParts: 'Return A2A text, structured data, or both to match the requested output modes.',
  createAgentGateway: 'Create a Fetch gateway and mount the discovery documents and protocol routes enabled in its configuration.',
  GatewayOptions: 'Choose the site identity, protocols, tools, authentication, state stores, and access rules for a gateway.',
  GatewayHooks: 'Inspect or replace a tool result before or after its handler runs.',
  AgentGateway: 'Handle Fetch requests, register plugins and tools, and check what a principal can call.',
  McpTool: 'Define a tool name, input and output schemas, access policy, and handler.',
};

function describe(entry) {
  const docs = flatten(entry.docs);
  if (overview[entry.name]) return overview[entry.name];
  const summary = docs.match(/^.{1,205}?[.!?](?=\s|$)/)?.[0] ?? docs;
  if (!summary || summary.length > 210) throw new Error('Write an API summary for ' + entry.name);
  return summary;
}

// Put examples before long declarations. These snippets follow the import
// above them and are type-checked against the package's source entry points.
const examples = {
  assessSearchQuality: `const quality = assessSearchQuality({
  cases: [
    { query: 'sourdough bread', expectedIds: ['loaf'], resultIds: ['loaf'] },
    { query: 'sourdough starter', expectedIds: [], resultIds: [] },
  ],
});
if (quality.failed) throw new Error('Review the search fixture.');`,
  createAgentGateway: `const gateway = createAgentGateway({
  site: { name: 'Inventory', url: 'https://api.example.com' },
});
const response = await gateway.handle(new Request('https://api.example.com/health'));
console.log(response.status); // 200`,
  GatewayOptions: `const options: GatewayOptions = {
  site: { name: 'Inventory', url: 'https://api.example.com' },
  rateLimit: { max: 60, windowMs: 60_000 },
  mcp: { serverInfo: { name: 'inventory', version: '1.0.0' } },
};`,
  McpTool: `const tool: McpTool = {
  name: 'opening_hours',
  description: 'Read the weekday opening hours.',
  public: true,
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
  handler: () => ({ content: [{ type: 'text', text: 'Monday to Friday, 9–5 ET' }] }),
};`,
  a2aReplyParts: `const parts = a2aReplyParts({ inStock: true }, ['application/json']);
// [{ kind: 'data', data: { inStock: true } }]`,
  a2aReplyModes: `const modes = a2aReplyModes(['text/plain']);
// { text: true, data: false, supported: true }`,
  catalogProductJsonLd: `const data = catalogProductJsonLd(
  { name: 'Tools', url: 'https://tools.example', currency: 'USD' },
  {
    sku: 'ruler-12', name: 'Steel ruler', price: '12.00', inventory: 5,
    description: '12 inches, marked in inches and millimeters.',
    url: 'https://tools.example/ruler',
  },
);
console.log(data.offers.price); // '12.00'`,
  probeSite: `// Replace the example URL with your deployment.
const report = await probeSite('https://shop.example', { frontDoor: true });
const { machineReadable, textOnly, connection } = report.assessments;
console.log(machineReadable.signals, textOnly.html, textOnly.markdown, connection.outcome);
if (textOnly.status === 'warn') console.log(textOnly.guidance);
console.log(report.summary, report.toolCalls);`,
  captureBaseline: `const candidate = await captureBaseline('https://shop.example/', { profile: 'public' });
console.log(candidate.tools.length); // Review before promoting the candidate.`,
  compareBaseline: `declare const approved: unknown; // Reviewed JSON from a trusted revision.
const decision = await compareBaseline('https://shop.example/', approved, { profile: 'public' });
if (decision.status !== 'pass') throw new Error(decision.reason);`,
  buildGovernanceReport: `declare const gateway: import('@bdbrown4/agentgate').AgentGateway;
const report = buildGovernanceReport(gateway, { deployment: 'shop', release: 'r42' });
// Save the full report in private storage.
console.log(report.policy.tools.length);`,
  planFederation: `const plan = planFederation(
  { site: { name: 'Shop', url: 'https://shop.example' } },
  { mcp: [{ namespace: 'stock', url: 'https://supplier.example/mcp',
    tools: { lookup: { public: true } } }] },
  { deployment: 'shop' },
);
console.log(plan.status); // 'planned', no upstream request`,
  selectResponse: `const result = { id: 'A1', inStock: true, images: ['hero.jpg'] };
const compact = selectResponse(result, 'compact', ({ id, inStock }) => ({ id, inStock }));
// { id: 'A1', inStock: true }`,
  webMcpForm: `const { form, field } = webMcpForm({
  name: 'search_items', description: 'Search the current catalog.',
});
const query = field('q', { description: 'Item name or SKU.' });
// Spread form on the form element and query on its input.`,
  validateJsonSchema: `const schema = { type: 'string', minLength: 2 };
console.log(validateJsonSchema(schema, 'ok')); // null`,
  analyzeToolResult: `const check = analyzeToolResult({ sku: 'A1' }, { maxBytes: 128 });
console.log(check.overBudget); // false`,
};

// Some leading JSDoc in the sources describes the file or contains historical
// import examples. Use the specific summary above for those declarations.
const fileNotes = new Set(['StandardSchemaIssue', 'nextHandlers', 'NodeAdapterOptions', 'DoctorCheckStatus',
  'DiscoveryLinks', 'PublicGuideTool', 'AgentGateway', 'StateStore', 'authenticate']);

function usageNotes(entry) {
  if (entry.name === 'StateStore') return 'Store JSON-serializable values. Approvals, counters, OAuth state and A2A tasks can use shared storage. MCP sessions remain local and need [sticky routing](/docs/multi-instance/) across instances.';
  if (entry.name === 'authenticate') return 'The gateway checks static keys, built-in OAuth tokens, the host verifier, then additional authenticators. Anonymous callers receive no scopes. See [authentication](/docs/authentication/) for the required access policy.';
  if (fileNotes.has(entry.name)) return '';
  let docs = flatten(entry.docs);
  if (docs.startsWith(entry.description)) docs = docs.slice(entry.description.length).trim();
  else if (docs.length < 95) return '';
  return articleText(docs);
}

function symbolPage(entry, pkg, version) {
  const { name, description, imports, file } = entry;
  const slug = imports[0];
  const section = name === 'planFederation' ? 'Release review' : sectionOf(file);
  const guide = entry.file.startsWith('adapters/') ? entry.file.split('/')[1]
    : section ? sections[section][0] : modules[slug][2];
  const source = 'https://github.com/bdbrown4/agentgate/blob/' + build.ref + '/sdks/typescript/src/' + file + '.ts#L' + entry.line;
  const content = [
    '# ' + name, articleText(description),
    [entry.kind, '[View source](' + source + ')', '[Read the guide](' + guideUrl(guide) + ')'].join(' · '),
    '## Import', block(importCode(entry, pkg, slug)),
  ];
  for (const alternate of imports.slice(1)) {
    content.push('You can also use the dedicated entry point.', block(importCode(entry, pkg, alternate)));
  }
  const notes = usageNotes(entry);
  if (notes) content.push('## Usage', notes);
  if (examples[name]) content.push('## Example', block(examples[name]));
  content.push('## ' + (entry.kind === 'Function' ? 'Signature' : 'Declaration'), block(entry.signature));
  if (entry.notes.length) content.push('## ' + (entry.kind === 'Class' ? 'Member notes' : 'Field notes'), entry.notes.join('\n'));
  if (entry.support.size) content.push('## Supporting types',
    'These definitions describe values in the signature. They have no separate import from this entry point.',
    block([...entry.support.values()].join('\n\n')));
  if (entry.related.size) content.push('## References', [...entry.related].sort(nameCompare).map(link).join(' · '));
  if (entry.usedBy.size) content.push('## Used by', [...entry.usedBy].sort(nameCompare).map(link).join(' · '));
  content.push('## Learn more', imports.map(moduleLink).join(' · ') + ' · [All entry points](/reference/)');
  return {
    path: entry.path, title: name, description, markdown: content.join('\n\n') + '\n',
    group: 'API reference', module: slug, symbol: name, kind: entry.kind, maturity: maturity(file, name),
    sidebar: false, keywords: imports.concat(section || [], entry.kind).join(' '),
    signature: entry.signature, sourceUrl: source,
  };
}

function modulePage(slug, entries, pkg) {
  const [title, description, guide, example] = modules[slug];
  const specifier = pkg.name + (slug === 'core' ? '' : '/' + slug);
  const content = ['# ' + title, description, code(specifier) + ' · ' + entries.length + ' exports · [Read the guide](' + guideUrl(guide) + ')',
    block(importCode(entries.find(e => e.name === example), pkg, slug))];
  const list = (heading, members) => {
    if (!members.length) return;
    content.push('## ' + heading, ['| Export | Kind | Purpose |', '| --- | --- | --- |', ...members.sort(nameCompare).map(item =>
      '| ' + link(item) + ' | ' + item.kind + ' | ' + tableText(item.description) + ' |')].join('\n'));
  };
  if (slug === 'core' || slug === 'payments') {
    for (const section of Object.keys(sections)) list(section, entries.filter(e => sectionOf(e.file) === section));
    list('Other exports', entries.filter(e => !sectionOf(e.file)));
  } else list('Exports', entries);
  return { path: modulePath(slug), title, description, markdown: content.join('\n\n') + '\n',
    group: 'API reference', module: slug, maturity: slug === 'core' ? undefined : maturity(slug),
    keywords: specifier + ' ' + entries.map(e => e.name).join(' ') };
}

function indexPage({ entries, byModule }, pkg, version) {
  const title = 'API reference';
  const description = 'Browse ' + entries.size + ' public exports across ' + byModule.size + ' package entry points in the AgentGate TypeScript SDK ' + version + '.';
  const tasks = [
    ['Create a gateway', 'createAgentGateway', 'GatewayOptions'],
    ['Register a tool', 'McpTool', 'ToolContext', 'McpToolResult'],
    ['Publish discovery links', 'agentHeadTags', 'agentDiscoveryHeaders'],
    ['Require permission', 'AuthOptions', 'ApprovalOptions', 'ToolPolicy'],
    ['Handle messages', 'A2AHandlers', 'a2aReplyParts'],
    ['Inspect a deployment', 'probeSite', 'DoctorReport'],
    ['Review a release', 'compareBaseline', 'buildGovernanceReport', 'planFederation'],
  ];
  const content = ['# ' + title, description,
    'For Python, .NET, Go or Rust, [choose your SDK](/docs/languages/) or see the [native Doctor APIs](/docs/native-doctor/#use-the-library).',
    '## Start with a task', tasks.map(([task, ...names]) =>
      '- **' + task + '** — ' + names.map(name => link(entries.get(name))).join(' · ')).join('\n'),
    '## Package entry points',
    'Install ' + code(pkg.name) + ' once. Import a subpath directly when you only need its helpers.',
    ['| Entry point | Exports | Purpose |', '| --- | --- | --- |',
      ...Object.entries(modules).filter(([key]) => byModule.has(key)).map(([key, [, desc]]) =>
        '| [' + code(key === 'core' ? pkg.name : '/' + key) + '](/' + modulePath(key) + ') | ' + byModule.get(key).length + ' | ' + desc + ' |')].join('\n'),
    '## Reading the reference',
    'Signatures come from the TypeScript compiler. A question mark marks an optional field or parameter. The same declaration can appear under several import paths and counts once toward the total.',
    'Check the [support policy](/docs/support/) and [compatibility matrix](/docs/compatibility/) before choosing a protocol revision.'];
  return { path: 'reference/', title, description, source: 'site/reference.mjs', markdown: content.join('\n\n') + '\n', group: 'API reference' };
}

export function referencePages(root, version) {
  root = path.resolve(root);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'sdks/typescript/package.json'), 'utf8'));
  if (version !== pkg.version) throw new Error('Build the reference from the same release as the package');
  const api = compile(root, pkg);
  const { entries, byModule } = api;
  const slugs = new Set();
  for (const entry of entries.values()) {
    const slug = entry.imports[0];
    // TypeScript permits both Money and money. Windows filenames alias them.
    const collides = /^[A-Z]/.test(entry.name) && entries.has(entry.name[0].toLowerCase() + entry.name.slice(1));
    entry.path = modulePath(slug) + entry.name + (collides ? '-type' : '') + '/';
    if (slugs.has(entry.path.toLowerCase())) throw new Error('Duplicate route ' + entry.path);
    slugs.add(entry.path.toLowerCase());
    declare(entry, api);
    entry.description = describe(entry);
  }
  const pages = [indexPage(api, pkg, version)];
  for (const slug of Object.keys(modules)) {
    if (!byModule.has(slug)) continue;
    pages.push(modulePage(slug, byModule.get(slug), pkg));
    for (const entry of byModule.get(slug).filter(e => e.imports[0] === slug).sort(nameCompare)) {
      pages.push(symbolPage(entry, pkg, version));
    }
  }
  return pages;
}
