// Storefront logic for the agentgate showcase.
// The agent chat talks to the same A2A endpoint an outside agent would.

// The static demo (GitHub Pages) has no backend of its own; it talks to
// the public deployment of this same showcase when that is reachable, and
// falls back to the browser-held model key when it is not.
const API_BASE = (() => {
  const host = location.hostname;
  if (host === 'localhost' || host === '127.0.0.1' || host.endsWith('.ts.net')) return '';
  return 'https://desktop-47ngaff-1.tailf6d0bf.ts.net';
})();
const api = (path) => `${API_BASE}${path}`;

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

async function loadProducts() {
  const res = await fetch(api('/api/products'));
  state.products = (await res.json()).products;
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
  const items = visible();
  $('resultCount').textContent = `${items.length} of ${state.products.length} products`;
  const grid = $('grid');
  grid.replaceChildren();
  for (const p of items) {
    const monogram = p.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
    const stock = el('span', { class: 'stock' + (p.stock <= 10 ? ' low' : '') }, `${p.stock} in stock`);
    const card = el('article', { class: 'product', 'data-category': p.category },
      el('div', { class: 'product-tile', 'aria-hidden': 'true' }, monogram),
      el('div', { class: 'product-body' },
        el('span', { class: 'product-cat' }, p.category),
        el('h3', {}, p.name),
        el('p', { class: 'blurb' }, p.blurb),
        stock,
        el('div', { class: 'product-foot' },
          el('span', { class: 'price' }, money(p.price), el('span', {}, ` / ${p.unit}`)),
          el('button', { class: 'btn small', onclick: () => addToCart(p.id) }, 'Add to cart'),
        ),
      ),
    );
    grid.append(card);
  }
  if (!items.length) grid.append(el('div', { class: 'empty' }, 'Nothing matches that search.'));
}

$('search').addEventListener('input', (event) => { state.query = event.target.value; renderGrid(); });
document.addEventListener('keydown', (event) => {
  if (event.key === '/' && document.activeElement !== $('search')) { event.preventDefault(); $('search').focus(); }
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
  const res = await fetch(api('/api/orders'), {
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
  const email = $('orderEmail').value.trim();
  const list = $('ordersList');
  if (!email) { list.replaceChildren(el('div', { class: 'empty' }, 'Enter the email you ordered with.')); return; }
  const res = await fetch(api(`/api/orders?email=${encodeURIComponent(email)}`));
  const { orders } = await res.json();
  list.replaceChildren();
  if (!orders.length) { list.append(el('div', { class: 'empty' }, 'No orders for that email yet.')); return; }
  for (const order of orders) {
    list.append(el('div', { class: 'order-card' },
      el('div', { class: 'row1' }, el('span', { class: 'id' }, order.id), el('span', { class: 'pill ' + order.status }, order.status)),
      el('div', { class: 'meta' }, `${order.items.length} line${order.items.length > 1 ? 's' : ''} - ${money(order.total)} - placed ${order.createdAt} - ETA ${order.eta}`),
    ));
  }
}
$('orderLookup').addEventListener('click', lookupOrders);
$('orderEmail').addEventListener('keydown', (event) => { if (event.key === 'Enter') lookupOrders(); });

// ── Agent chat (A2A) ─────────────────────────────────

$('chatFab').addEventListener('click', () => $('chat').classList.toggle('open'));
$('closeChat').addEventListener('click', () => $('chat').classList.remove('open'));

function chatLine(kind, text) {
  const node = el('div', { class: 'msg ' + kind }, text);
  $('chatLog').append(node);
  $('chatLog').scrollTop = $('chatLog').scrollHeight;
  return node;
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
    const res = await fetch(api('/api/chat-status'));
    status = await res.json();
    if (!res.ok) throw new Error(status?.error ?? res.statusText);
  } catch {
    // No backend reachable: fall back to a browser-held key, keyword replies without one.
    $('chatMode').textContent = 'Keyword replies - backend unreachable, add a model key for smart answers';
    if (API_BASE) {
      const link = document.createElement('a');
      link.href = API_BASE + '/';
      link.textContent = ' Open the live deployment';
      link.style.cssText = 'display:inline-block;margin-top:6px;color:#b45309;text-decoration:underline;';
      $('chatMode').after(link);
    }
    $('chatKeyToggle').hidden = false;
    return { smart: false, managed: false };
  }
  const budget = status.limit ? ` - ${status.limit.max} requests/min` : '';
  $('chatMode').textContent = status.smart ? `Smart replies - ${status.model}${budget}` : 'Keyword replies - add a model key for smart answers';
  $('chatKeyToggle').hidden = status.managed;
  if (status.managed) $('chatKeyRow').hidden = true;
  return status;
}

$('chatKeyToggle').addEventListener('click', () => { $('chatKeyRow').hidden = !$('chatKeyRow').hidden; });
$('chatKeySave').addEventListener('click', async () => {
  const key = $('chatKey').value.trim();
  const res = await fetch(api('/api/chat-key'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key, remember: $('chatRemember').checked }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) { $('chatKeyNote').textContent = body.error ?? 'Could not save the key.'; return; }
  $('chatKey').value = '';
  $('chatKeyRow').hidden = true;
  $('chatKeyNote').textContent = $('chatRemember').checked ? 'Key saved on this device.' : 'Key saved for this browser session.';
  refreshChatMode();
});
$('chatKeyClear').addEventListener('click', async () => {
  await fetch(api('/api/chat-key'), { method: 'DELETE' });
  $('chatKeyNote').textContent = 'Key cleared.';
  refreshChatMode();
});

// Plain chat streams token-by-token from /api/chat when the server offers
// it; /report and anything else goes through A2A as before.
async function streamChatText(text) {
  let res;
  try {
    res = await fetch(api('/api/chat'), {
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
  chatLine('user', text);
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

loadProducts().then(renderCart);
refreshChatMode();
