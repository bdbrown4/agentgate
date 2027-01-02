# AgentGate documentation site

The [public site](https://bdbrown4.github.io/agentgate/) is a static GitHub Pages project. All five implementations live in [sdks/](../sdks/README.md). The site reads the npm manifest, compiler options and source files from `sdks/typescript/`. The generated API reference covers TypeScript exports. The private `site/package.json` owns the Markdown compiler, syntax highlighting, fonts, icons and browser tests. No site dependency is installed by SDK consumers.

## Release labels

The version selector compares all five SDKs with the repository tag for
the TypeScript package version. Runtime sources, CLIs, bundled data and
package manifests count. Standalone guides, examples and test directories
are excluded. Tests inside a runtime source tree, such as Rust modules
under `src/`, count as source changes. A preview lists the SDKs that changed and links
to the newest tagged guides. The TypeScript API reference and its JSON
export track TypeScript separately, so a Python change alone keeps the
published TypeScript source links. The builder reads archived Markdown
without executing code from old tags. Search and the full-text export cover the current release.

## Preview a change

Use a checkout with release tags, Git and Node 22. Run these commands from the repository root.

```sh
npm ci
npm ci --prefix site
npm run pages:build
npm run pages:test
npm run pages:serve
```

Open http://127.0.0.1:4173/agentgate/. The prefix matters because this is a project site. The local server accepts only GET and HEAD. It serves the existing output. Rebuild after editing sources. For a copy or link check on a single page, use `node site/build.mjs` after a full build has produced the SDK and browser modules.

## Verify the examples

`npm run pages:test` runs three complementary checks.

- [Type-check the examples](guide-types-test.mjs) against the declarations
  built by `pages:build`. The test reads TypeScript and TSX from the guides
  and the two TypeScript-facing READMEs. It reconstructs the sample files
  in memory, checks the Express, React and YAML APIs, and uses bundler
  resolution for Next.js routes. Node examples must include their relative
  import extensions. Only two bakery excerpts need private application
  helpers and receive syntax checks alone. Errors name the Markdown block
  and the position in the assembled example.
- [Exercise the quickstart and framework guides](guides-test.mjs) with
  in-process requests, using the same configuration a reader copies.
- [Exercise server workflows](tutorials-test.mjs) with synthetic data.
  A changed quote needs fresh approval. A lost shipment response must
  never cause a second dispatch. The price-only key cannot pay.

The [Connect workflow](../.github/workflows/connect.yml) builds the
other SDKs and runs [their documented examples](../connect/doc-snippets.py)
against local packages. The [reference checks](../connect/RELEASING.md#repeat-the-checks-locally)
verify the names in the cross-language tables. CLI transcripts and
application-specific fragments also need a manual review. Document
where a reader gets any missing inputs.

## Verify the interactive site

```sh
npm exec --prefix site -- playwright install chromium
npm run pages:browser
npm run showcase:test
```

Windows uses installed Chrome. Other hosts use Playwright Chromium or installed Chrome when `AGENTGATE_DOCS_CHROME=1`. The browser suite launches its own temporary HTTP server and limits network requests to static files on that origin. It verifies keyboard navigation, clipboard results, theme persistence, archived docs, Doctor inputs, all five playground tabs, the relocated storefront and WebMCP tool contracts. To repeat the checks on the public deployment, use `npm run pages:browser -- --live`.

For native WebMCP tests use a compatible Chrome build. Set `AGENTGATE_DOCS_CHROME_PATH` to its executable when testing a separate installation. Each mode checks search results, Markdown and refusal of unlisted paths. The suite checks read-only hints where visible and output schemas in the two newer modes.

- `npm run pages:browser -- --native-legacy` exercises the early `navigator.modelContext` or `document.modelContext` with JSON text inputs. In Chrome 146 only, the fixture used `navigator.modelContextTesting` to inspect names and invoke tools. Use an isolated local test browser for historical builds.
- `npm run pages:browser -- --native` enables `WebMCP` and expects `document.modelContext` with object inputs and output schemas.
- `npm run pages:browser -- --native-v2` enables `WebMCPv2` and expects `ToolSource`.

These runs exercise the documentation site's own tools. See [the compatibility matrix](../docs/compatibility.md#webmcp-browser-results) for results from the five SDKs.

To regenerate the social preview after a branding change, run `node site/browser-check.mjs --preview`. This writes `site/assets/share.png` from the local homepage. Review the image before committing it.

## Add or update a page

Stage new pages and linked files before running `npm run pages:test`. The
[link check](links-test.mjs) compares paths with Git's case-sensitive file
list and checks Markdown headings. Links to this project's Pages site are
checked against the local build. Run a separate manual check for external
sites and for older documents preserved under `docs/archive/`.

- Author a new guide under `site/guides/` and register its path and section in `site/guides.mjs`. Start with an H1 title. Link to site pages with a project-relative path such as `/docs/quickstart/`. The builder supplies the GitHub Pages prefix.
- Register each top-level technical guide from `docs/` in `site/content.mjs` with a title, description and sidebar group. `docs/README.md` is the repository index. `npm run pages:test` checks that each guide has HTML, Markdown, search and `llms.txt` entries. Keep the full link label and destination on one line so the builder can resolve the link in both formats. Links to other source files go to GitHub.
- The TypeScript compiler builds the reference from the package export map and declarations. When adding an SDK entry point, update the module introductions in `site/reference.mjs` and add an example. The reference tests validate import coverage and declarations.
- The version selector uses the working tree for current docs and reads Markdown from five preceding minor release lines when the Git tags are available. The archives contain guides that shipped in those tags. Historical source is never executed. Search and the full-text export cover the current release.
- Keep sample data local. `site/assets/playground.js` shares a browser-compiled SDK with the demo. The configuration builder serializes validated inputs to TypeScript. The page never runs code pasted by a visitor.

## Release and discovery

The Pages workflow validates pull requests. Each push to main rebuilds the reference, guides, archived pages and demo, runs the tests and deploys the generated `site/out/` to Pages. Only the deploy job has Pages write access. Publication to npm and GitHub Packages is separate.

Every article has a sibling `index.md` and a canonical HTML URL. The site also publishes `llms.txt`, `llms-full.txt`, `agents.md`, `api.json`, `.well-known/ai-catalog.json`, a sitemap and two read-only WebMCP tools. GitHub Pages is static. The explicit Markdown paths work without negotiated HTTP headers.

The current Doctor page contacts the [separate service](../demo/doctor/README.md) only when a visitor runs a check. Typing and building a CLI command stay local. The browser suite intercepts the exact check URL with fixtures. Run the live example on the published Pages origin to verify the full delivery path.

## Usage counts

On the published [Pages site](https://bdbrown4.github.io/agentgate/), [counts.js](assets/counts.js) sends a plain-text event name to the [catalog service](../demo/hosted/README.md) at `/count`. The service keeps daily totals for up to 90 days. Hosting providers may retain separate request logs. Each page that participates includes a **Usage counts and privacy** disclosure in the footer.

- `docs_view` counts each visible load of the homepage, current guides, examples, reference or changelog once. The demo, Doctor, playground, archives and error pages are excluded from page counts.
- `playground_run` counts a successful Run request, Compare, Refresh or keyboard run. Comparing two responses counts once. Automatic examples, tab changes, edits, configuration previews, resets and errors are excluded.

The counter omits credentials and referrers and uses no cookies, storage or visitor IDs. Page paths, searches, settings, inputs and results stay out of the request body. Do Not Track, Global Privacy Control and WebDriver sessions suppress counts. Hidden or prerendered pages wait until visible. Delivery is best effort with no retries. These totals measure activity, so repeated visits count again and blockers can reduce coverage.
