const el = id => document.getElementById(id);
const form = el('dr-form'), input = el('dr-url'), progress = el('dr-progress');
const extra = el('dr-extra'), error = el('dr-error'), submit = el('dr-submit');
const example = el('dr-demo'), stop = el('dr-stop');
const rows = [...document.querySelectorAll('[data-view]')];
const labels = {pass:'Passed', warn:'Review', fail:'Failed', skip:'Skipped'};
const details = {
  'front-door.links': ['HTML and HTTP links agree','Check the Markdown alternate, Link and Vary headers on GET and HEAD.'],
  'front-door.markdown': ['Markdown negotiation','Serve text/markdown on GET and HEAD with Vary: Accept.'],
  'catalog.entries': ['AI catalog entries','Check the linked catalog for a nonempty entries array.'],
  'mcp.connection-card': ['Connection card consistency','Compare the advertised endpoint and protocol versions with the server.'],
  'mcp.handshake': ['MCP handshake','Verify the advertised URL and the MCP versions your server accepts.'],
  'mcp.tools-list': ['Complete tool listing','Check the response format and pagination of tools/list.'],
  'mcp.tool-card-matches': ['Tool card matches the listing','Compare the public names, schemas and annotations.'],
};
const errors = {
  address:'Use a public HTTPS domain or page, such as example.com/shop/. Leave out credentials, ports and query strings.',
  html:'Enter the URL of an HTML page. An MCP endpoint or JSON document cannot be used as the starting page.',
  redirect:'The page redirects. Open it in a browser, then paste the final HTTPS page address.',
  unavailable:'Doctor could not read that page. Check that it serves public HTML with a 200 response, or try the CLI.',
  limit:'This site needs more requests than the hosted check allows. Run Doctor locally for a complete report.',
  timeout:'The check timed out. Try again, or use the CLI with a longer time budget.',
  offline:'The Doctor service could not complete this check. Try again, or build a private CLI command below.',
};
let controller, current;

function normalize(text) {
  const raw = text.trim().split('#', 1)[0];
  if (!/^(?:https:\/\/)?[a-z0-9.-]+(?::443)?(?:\/[a-z0-9._~/-]*)?$/i.test(raw)) return;
  try {
    const url = new URL(/^https:\/\//i.test(raw) ? raw : 'https://' + raw);
    const host = url.hostname;
    if (!host.includes('.') || host.length>253 || url.href.length>512 || /^[0-9.]+$/.test(host) ||
        /(?:^|\.)(?:localhost|local|internal|arpa|invalid|test|example|onion)$/.test(host) ||
        host.split('.').some(s=>!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))) return;
    return url.href;
  } catch {}
}
function reset() {
  current = null;
  progress.textContent = 'What Doctor checks';
  error.hidden = extra.hidden = true;
  input.removeAttribute('aria-invalid');
  el('dr-feedback').textContent = '';
  extra.querySelector('details').open = false;
  for (const row of rows) {
    delete row.dataset.status;
    const body = row.querySelector('.dr-body');
    body.textContent = body.dataset.prompt;
    row.querySelector('.dr-fix').textContent = row.querySelector('.dr-badge').textContent = '';
  }
}
function busy(active) {
  input.readOnly = active;
  example.disabled = submit.hidden = active;
  stop.hidden = !active;
  form.setAttribute('aria-busy', String(active));
  if (active) progress.textContent = 'Checking ' + input.value + '…';
}
function message(text, invalid = false) {
  error.textContent = text;
  error.hidden = false;
  if (invalid) {
    input.setAttribute('aria-invalid','true');
    input.focus();
  }
}
function describe(view, assessment) {
  const {connection} = current.assessments;
  if (connection.outcome === 'no-endpoint') {
    if (view === 'machineReadable') return ['Doctor could not resolve an MCP address from this page.',
      'Publish a link with rel="mcp" in the initial HTML or HTTP Link header. If you use a linked AI catalog, check that its server card loads.'];
    if (view === 'textOnly') return ['Doctor needs a published endpoint to compare against the page text.'];
    return ['No server was selected. Doctor checks published addresses only.'];
  }
  if (view === 'connection') {
    if (connection.outcome === 'ready') {
      const n = current.tools;
      return ['The server listed ' + n + (n === 1 ? ' tool' : ' tools') + ' for an anonymous client.' +
        (current.protocol ? ' MCP ' + current.protocol + '.' : '')];
    }
    if (['unauthorized','forbidden'].includes(connection.outcome))
      return [assessment.summary, 'If the server requires sign-in, this may be intentional. Use the CLI to test authenticated access.'];
    if (connection.outcome === 'off-origin')
      return ['The advertised server is on another origin.', 'Verify that destination before checking it with the CLI.'];
  }
  return [assessment.summary, assessment.guidance];
}
function show(report, url) {
  if (report.version !== 1 || report.toolCalls !== 0 || !Array.isArray(report.checks) ||
      !rows.every(row => Object.hasOwn(labels,report.assessments[row.dataset.view].status))) throw Error();
  current = {...report, url};
  let passed = 0, skipped = 0;
  const summary = ['AgentGate Doctor · ' + url, report.checkedAt];
  for (const row of rows) {
    const key = row.dataset.view;
    const assessment = report.assessments[key], [description, fix] = describe(key,assessment);
    row.dataset.status = assessment.status;
    passed += Number(assessment.status === 'pass');
    skipped += Number(assessment.status === 'skip');
    row.querySelector('.dr-badge').textContent = labels[assessment.status];
    row.querySelector('.dr-body').textContent = description;
    row.querySelector('.dr-fix').textContent = fix || '';
    summary.push(row.querySelector('strong').textContent + ' — ' + labels[assessment.status] + '. ' + description);
    if (fix) summary.push(fix);
  }
  const heading = skipped ? [passed && passed+' passed', (3-passed-skipped) && (3-passed-skipped)+' to review', skipped+' skipped'].filter(Boolean).join(' · ') :
    passed + ' of 3 assessments passed';
  progress.textContent = heading + ' · ' + url;
  el('dr-next').hidden = report.assessments.machineReadable.status === 'pass';
  el('dr-meta').textContent = '0 tool calls · ' + (report.durationMs / 1000).toFixed(1) + ' s · AgentGate ' + report.agentgate;
  el('dr-note').textContent = 'A client may still need someone to approve or configure the connection.';
  const list = el('dr-checks');
  let issues = 0;
  list.replaceChildren();
  for (const check of report.checks) {
    if (!Object.hasOwn(details,check.id) || !Object.hasOwn(labels,check.status)) continue;
    const [label,hint] = details[check.id];
    const item = document.createElement('div'), badge = document.createElement('span');
    badge.className = 'dr-badge';
    item.dataset.status = check.status;
    badge.textContent = labels[check.status];
    item.append(label,badge);
    if (['warn','fail'].includes(check.status)) {
      issues++;
      summary.push(label + ' — ' + labels[check.status] + '. ' + hint);
      const guide = document.createElement('small');
      guide.textContent = hint;
      item.append(guide);
    }
    list.append(item);
  }
  extra.querySelector('summary').textContent = 'Technical checks' + (issues ? ' · ' + issues + ' to review' : '');
  extra.querySelector('details').open = issues > 0;
  extra.hidden = false;
  el('dr-copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText([...summary, '0 tool calls',location.origin+location.pathname].join('\n'));
      el('dr-feedback').textContent = 'Summary copied with the page URL.';
    } catch {
      el('dr-feedback').textContent = 'Clipboard unavailable. Select the report text or save the JSON file.';
    }
  };
}
function cancel() {
  controller?.abort();
  controller = null;
  busy(false);
  reset();
}
async function run() {
  if (controller) return;
  reset();
  const url = normalize(input.value);
  if (!url) return message(errors.address, true);
  input.value = url;
  const run = controller = new AbortController();
  const timer = setTimeout(()=>run.abort(), 17000);
  busy(true);
  try {
    const result = await fetch(form.dataset.endpoint, {
      method:'POST', headers:{'content-type':'application/json'},
      signal:run.signal, credentials:'omit', cache:'no-store', referrerPolicy:'no-referrer', redirect:'error',
      body:JSON.stringify({url,authorized:true}),
    });
    const data = await result.json();
    if (controller !== run) return;
    if (!result.ok) {
      if (result.status === 429) {
        const retry = Number(result.headers.get('retry-after')) || 60;
        message('Please wait ' + retry + ' seconds before trying again. The local CLI is also available below.');
      } else message(Object.hasOwn(errors,data.error) ? errors[data.error] : errors.offline);
      return;
    }
    show(data,url);
  } catch {
    if (controller === run) {
      reset();
      message(run.signal.aborted ? errors.timeout : errors.offline);
    }
  } finally {
    clearTimeout(timer);
    if (controller === run) {
      controller = null;
      busy(false);
      if (!current) progress.textContent = 'What Doctor checks';
    }
  }
}
form.onsubmit = event => { event.preventDefault(); void run(); };
input.oninput = reset;
example.onclick = () => { input.value = form.dataset.demo; void run(); };
stop.onclick = () => { cancel(); input.focus(); progress.textContent = 'Check cancelled'; };
el('dr-download').onclick = () => {
  if (!current) return;
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([JSON.stringify(current,null,2)+'\n'],{type:'application/json'}));
  link.download = 'agentgate-doctor-' + new URL(current.url).hostname + '.json';
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href), 1000);
};
el('dr-local').onclick = () => {
  const target = el('target');
  el('dr-cli').open = true;
  target.value = input.value;
  target.dispatchEvent(new Event('input',{bubbles:true}));
  target.focus();
};
window.addEventListener('pagehide',()=>{if (controller) cancel()});
el('live-doctor').hidden = false;
