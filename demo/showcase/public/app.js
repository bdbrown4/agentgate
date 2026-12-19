// Storefront logic for the agentgate showcase.
// Catalog chat streams replies. Restock reports use A2A and quotes open the MCP playground.

// Same-origin requests reach the Node server or the Pages in-browser gateway.

const state = {
  products: [],
  cart: JSON.parse(localStorage.getItem('mks-cart') ?? '{}'),
  query: '',
  category: null,
};

const $ = (id) => document.getElementById(id);
const money = (n) => '$' + n.toFixed(2);
const saveCart = () => localStorage.setItem('mks-cart', JSON.stringify(state.cart));

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value);
  }
  for (const child of children) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  return node;
}

// ── Catalog ────────────────────────────────────────────

// Reuse the initial HTML and its images when filtering or refreshing stock.
const cards = new Map();
for (const card of $('grid').querySelectorAll('article[data-id]')) {
  const id = card.dataset.id;
  cards.set(id, card);
  card.querySelector('button').addEventListener('click', () => addToCart(id));
  const image = card.querySelector('img');
  const fallback = () => {
    const name = card.querySelector('h3').textContent;
    image.replaceWith(name.split(/\s+/).slice(0, 2).map(w => w[0]).join('').toUpperCase());
  };
  if (image.complete) {
    if (!image.naturalWidth) fallback();
  } else {
    image.style.visibility = 'hidden';
    image.addEventListener('load', () => { image.style.visibility = ''; }, { once: true });
    image.addEventListener('error', fallback, { once: true });
  }
}

async function loadProducts() {
  const res = await fetch('/api/products');
  const firstLoad = !state.products.length;
  state.products = (await res.json()).products;
  if (firstLoad && !$('search').value) {
    const params = new URLSearchParams(location.search);
    const product = state.products.find(p => p.id === params.get('product'));
    $('search').value = product?.name ?? params.get('query') ?? '';
  }
  state.query = $('search').value.trim();
  for (const p of state.products) {
    const card = cards.get(p.id);
    const stock = card.querySelector('.stock');
    stock.textContent = `${p.stock} in stock`;
    stock.classList.toggle('low', p.stock <= 10);
    card.querySelector('button').disabled = p.stock < 1;
  }
  renderChips();
  renderGrid();
}

function visible() {
  const q = state.query.toLowerCase();
  return state.products.filter((p) =>
    (!state.category || p.category === state.category) &&
    (!q || p.name.toLowerCase().includes(q) || p.category.toLowerCase().includes(q) || p.blurb.toLowerCase().includes(q)));
}

function renderChips() {
  const categories = [...new Set(state.products.map((p) => p.category))];
  const chips = $('chips');
  chips.replaceChildren();
  const all = el('button', { class: 'chip' + (state.category ? '' : ' on') }, 'All');
  all.addEventListener('click', () => { state.category = null; renderChips(); renderGrid(); });
  chips.append(all);
  for (const category of categories) {
    const chip = el('button', { class: 'chip' + (state.category === category ? ' on' : '') }, category);
    chip.addEventListener('click', () => { state.category = state.category === category ? null : category; renderChips(); renderGrid(); });
    chips.append(chip);
  }
}

function renderGrid() {
  if (!state.products.length) return;
  const items = visible();
  $('resultCount').textContent = `${items.length} of ${state.products.length} products`;
  const grid = $('grid');
  if (!items.length) grid.replaceChildren(el('div', { class: 'empty' }, 'Nothing matches that search.'));
  else if (grid.childElementCount !== items.length || items.some((p, i) => grid.children[i] !== cards.get(p.id))) {
    grid.replaceChildren(...items.map(p => cards.get(p.id)));
  }
}

function filterCatalog() { state.query = $('search').value.trim(); renderGrid(); }
$('search').addEventListener('input', filterCatalog);
$('catalogSearch').addEventListener('submit', event => { event.preventDefault(); filterCatalog(); });
document.addEventListener('keydown', (event) => {
  if (event.key === '/' && !event.target.closest?.('input, textarea, [contenteditable]')) { event.preventDefault(); $('search').focus(); }
});

// ── Cart ──────────────────────────────────────────────

function addToCart(id) {
  state.cart[id] = (state.cart[id] ?? 0) + 1;
  saveCart();
  renderCart();
  openCart();
}

function renderCart() {
  const count = Object.values(state.cart).reduce((a, b) => a + b, 0);
  $('cartCount').textContent = String(count);
  $('checkout').disabled = count === 0;
  const lines = $('cartLines');
  lines.replaceChildren();
  let total = 0;
  for (const [id, qty] of Object.entries(state.cart)) {
    const p = state.products.find((x) => x.id === id);
    if (!p) continue;
    total += p.price * qty;
    lines.append(el('div', { class: 'cart-line' },
      el('span', { class: 'name' }, p.name),
      el('span', { class: 'meta' }, `${money(p.price)} / ${p.unit}`),
      el('div', { class: 'qty' },
        el('button', { 'aria-label': `Remove one ${p.name}`, onclick: () => changeQty(id, -1) }, '\u2212'),
        el('span', {}, String(qty)),
        el('button', { 'aria-label': `Add one ${p.name}`, onclick: () => changeQty(id, 1) }, '+'),
      ),
    ));
  }
  if (!Object.keys(state.cart).length) lines.append(el('div', { class: 'empty' }, 'Your cart is empty.'));
  $('cartTotal').textContent = money(total);
}

function changeQty(id, delta) {
  const next = (state.cart[id] ?? 0) + delta;
  if (next <= 0) delete state.cart[id]; else state.cart[id] = next;
  saveCart();
  renderCart();
}

function openCart() { $('cartDrawer').classList.add('open'); $('backdrop').classList.add('open'); }
function closeCart() { $('cartDrawer').classList.remove('open'); $('backdrop').classList.remove('open'); }
$('cartButton').addEventListener('click', openCart);
$('closeCart').addEventListener('click', closeCart);
$('backdrop').addEventListener('click', closeCart);

$('checkout').addEventListener('click', async () => {
  const email = $('checkoutEmail').value.trim();
  const note = $('checkoutNote');
  note.textContent = '';
  const res = await fetch('/api/orders', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, items: Object.entries(state.cart).map(([id, qty]) => ({ id, qty })) }),
  });
  const body = await res.json();
  if (!res.ok) { note.textContent = body.error ?? 'Order failed.'; return; }
  state.cart = {};
  saveCart();
  renderCart();
  await loadProducts();
  closeCart();
  note.textContent = `Order ${body.order.id} placed - ${money(body.order.total)}, ETA ${body.order.eta}.`;
  $('orderEmail').value = email;
  lookupOrders();
});

// ── Orders ────────────────────────────────────────────

async function lookupOrders() {
  const id = $('orderId').value.trim();
  const email = $('orderEmail').value.trim();
  const list = $('ordersList');
  if (!id || !email) { list.replaceChildren(el('div', { class: 'empty' }, 'Enter the order number and the email you ordered with.')); return; }
  const res = await fetch(`/api/orders?id=${encodeURIComponent(id)}&email=${encodeURIComponent(email)}`);
  const body = await res.json();
  list.replaceChildren();
  if (!res.ok) { list.append(el('div', { class: 'empty' }, body.error ?? 'Lookup failed.')); return; }
  const order = body.order;
  list.append(el('div', { class: 'order-card' },
    el('div', { class: 'row1' }, el('span', { class: 'id' }, order.id), el('span', { class: 'pill ' + order.status }, order.status)),
    el('div', { class: 'meta' }, `${order.items.length} line${order.items.length > 1 ? 's' : ''} - ${money(order.total)} - placed ${order.createdAt} - ETA ${order.eta}`),
  ));
}
$('orderLookup').addEventListener('click', lookupOrders);
$('orderEmail').addEventListener('keydown', (event) => { if (event.key === 'Enter') lookupOrders(); });

// ── Agent chat (A2A) ─────────────────────────────────

$('chatFab').addEventListener('click', () => {
  if ($('chat').classList.toggle('open')) $('chatInput').focus();
});
$('closeChat').addEventListener('click', () => $('chat').classList.remove('open'));

function chatLine(kind, text) {
  const node = el('div', { class: 'msg ' + kind }, text);
  $('chatLog').append(node);
  $('chatLog').scrollTop = $('chatLog').scrollHeight;
  return node;
}

// Only pass catalog IDs and quantities to the console. Creating the quote
// still requires the operator's explicit tools/call with quotes:write.
function quoteLines(text, previous) {
  const request = text.toLowerCase().replace(/[?!.]+$/, '')
    .replace(/\b(can(?!\s+of\b)|could|may|i|you|please|get|give|me|have|a|the|quotes?|for|my)\b/g, ' ')
    .replace(/\s+/g, ' ').trim();
  if (request === 'cart' || (!request && Object.keys(state.cart).length)) {
    return Object.entries(state.cart).map(([id, qty]) => ({ product: state.products.find(p => p.id === id), qty }));
  }
  if (!request) {
    // Only use the last catalog reply. A quote preview may have its own
    // quantities, so never reinterpret it as a lookup for one unit.
    if (!previous?.classList.contains('agent') || previous.querySelector('.quote-link')) return [];
    const matches = state.products.filter(p => previous.textContent.includes(p.name));
    return matches.length === 1 ? [{ product: matches[0], qty: 1 }] : [];
  }
  // Accept one explicit product and an optional quantity. Use the cart for lists.
  const match = /^(?:(\d{1,4}) )?(?:([a-z]+) of )?([a-z][a-z -]*)$/.exec(request);
  if (!match) return [];
  const [, quantity, unit, item] = match;
  const term = item.replaceAll('-', ' ');
  const products = state.products.filter(p => {
    if (unit && unit !== p.unit && unit !== p.unit + (p.unit === 'box' ? 'es' : 's')) return false;
    if (p.id === item) return true;
    const name = ' ' + p.name.toLowerCase().replace(/[^a-z]+/g, ' ') + ' ';
    return name.includes(' ' + term + ' ') || (term.endsWith('s') && name.includes(' ' + term.slice(0, -1) + ' '));
  });
  return products.length === 1 ? [{ product: products[0], qty: Number(quantity ?? 1) }] : [];
}

function reviewQuote(text, previous) {
  const lines = quoteLines(text, previous);
  const params = new URLSearchParams({ tool: 'create_quote' });
  let message = 'Which items should I include? Try “quote 2 olive oils” or add items to the cart and type “quote my cart”.';
  if (lines.length && lines.every(({ product, qty }) => product && Number.isInteger(qty) && qty > 0 && qty <= 9999)) {
    params.set('items', lines.map(({ product, qty }) => product.id + ':' + qty).join(','));
    const summary = lines.map(({ product, qty }) => qty + ' × ' + product.name).join('\n');
    const total = lines.reduce((sum, { product, qty }) => sum + product.price * qty, 0);
    message = summary + '\nEstimated total ' + money(total) + '\n\nReview the quantities in the Agent Console and run the tool to create a quote. No order is placed.';
  }
  const node = chatLine('agent', message);
  node.append(el('a', { class: 'quote-link', href: 'console.html?' + params + '#mcp' },
    params.has('items') ? 'Review in Agent Console' : 'Enter items in Agent Console'));
  $('chatLog').scrollTop = $('chatLog').scrollHeight;
}

async function a2a(method, params) {
  const res = await fetch('/a2a', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method, params }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const retry = res.headers.get('retry-after');
    return { error: { code: res.status, message: `${body.message ?? res.statusText}${retry ? ` - retry in ${retry}s` : ''}` } };
  }
  return body;
}

// One conversation per browser session: the agent remembers it by contextId.
const chatContextId = (() => {
  const existing = sessionStorage.getItem('mks-chat-ctx');
  if (existing) return existing;
  const id = crypto.randomUUID();
  sessionStorage.setItem('mks-chat-ctx', id);
  return id;
})();

async function refreshChatMode() {
  let status;
  try {
    const res = await fetch('/api/chat-status');
    status = await res.json();
    if (!res.ok) throw new Error(status?.error ?? res.statusText);
  } catch {
    // No backend reachable: fall back to a browser-held key, keyword replies without one.
    $('chatMode').textContent = 'Keyword replies - backend unreachable';
    return { smart: false, managed: false };
  }
  const budget = status.limit ? ` - ${status.limit.max} requests/min` : '';
  $('chatMode').textContent = status.smart ? `Smart replies - ${status.model}${budget}` : 'Keyword search · Try a product name or /report';
  return status;
}

// Plain chat streams token-by-token from /api/chat when the server offers
// it; /report and anything else goes through A2A as before.
async function streamChatText(text) {
  let res;
  try {
    res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contextId: chatContextId, text }),
    });
  } catch {
    return false;
  }
  if (!res.ok || !res.body || !(res.headers.get('content-type') ?? '').includes('text/event-stream')) return false;
  const node = chatLine('agent', '');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let split;
    while ((split = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      const data = frame.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
      if (!data) continue;
      let evt;
      try { evt = JSON.parse(data); } catch { continue; }
      if (evt.token) node.textContent += evt.token;
      else if (evt.error) node.textContent += `${node.textContent ? '\n' : ''}error: ${evt.error}`;
      $('chatLog').scrollTop = $('chatLog').scrollHeight;
    }
  }
  if (!node.textContent) node.textContent = '(no reply)';
  return true;
}

$('chatForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = $('chatInput');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  const previous = $('chatLog').lastElementChild;
  chatLine('user', text);
  if (/\bquotes?\b/i.test(text)) {
    await catalogReady;
    reviewQuote(text, previous);
    return;
  }
  if (!/^\/report(\s|$)/i.test(text) && await streamChatText(text)) return;
  const pending = chatLine('sys', 'thinking...');
  const body = await a2a('message/send', { message: { role: 'user', messageId: crypto.randomUUID(), contextId: chatContextId, parts: [{ kind: 'text', text }] } });
  pending.remove();
  const result = body.result;
  if (body.error) { chatLine('sys', `error ${body.error.code}: ${body.error.message}`); return; }

  if (result?.kind === 'task') {
    chatLine('sys', `task ${result.id} - ${result.status.state}`);
    // Follow the persisted task until it finishes.
    for (let i = 0; i < 40; i++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const poll = await a2a('tasks/get', { id: result.id });
      const task = poll.result;
      if (!task) break;
      if (['completed', 'canceled', 'failed'].includes(task.status.state)) {
        chatLine('sys', `task ${task.status.state}`);
        const artifact = task.artifacts?.[0]?.parts?.[0]?.data;
        if (artifact) chatLine('agent', `Restock report (threshold ${artifact.threshold}): ${artifact.lowStock.map((p) => `${p.name} (${p.stock} left)`).join(', ') || 'nothing low'}`);
        break;
      }
      if (i === 0) chatLine('sys', task.status.message?.text ?? task.status.state);
    }
    return;
  }

  const textOut = result?.parts?.filter((p) => p.kind === 'text').map((p) => p.text).join('\n');
  chatLine('agent', textOut ?? JSON.stringify(result));
});

// ── Boot ─────────────────────────────────────────────

const catalogReady = loadProducts().then(renderCart);
refreshChatMode();
