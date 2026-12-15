// Checkout demo - accessible payment states against the local sandbox.
// No real money: the server runs the real payments engine with sandbox methods.
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  // The static demo (GitHub Pages) has no backend of its own; it talks to
  // the public deployment of this same showcase when one is configured.
  const API_BASE = (() => {
    const host = location.hostname;
    if (host === 'localhost' || host === '127.0.0.1' || host.endsWith('.ts.net')) return '';
    return 'https://desktop-47ngaff-1.tailf6d0bf.ts.net';
  })();

  const product = $('product');
  const productImg = $('productImg');
  const quantity = $('quantity');
  const consent = $('consent');
  const payBtn = $('payBtn');
  const cancelBtn = $('cancelBtn');
  const quoteDl = $('quoteDl');
  const quoteTotal = $('quoteTotal');
  const quoteRevision = $('quoteRevision');
  const quoteNote = $('quoteNote');
  const consentAmount = $('consentAmount');
  const payHint = $('payHint');
  const statusPanel = $('statusPanel');
  const statusTitle = $('statusTitle');
  const statusSub = $('statusSub');
  const statusText = $('statusText');
  const statusActions = $('statusActions');
  const receiptPanel = $('receiptPanel');
  const receiptTitle = $('receiptTitle');
  const receiptDl = $('receiptDl');
  const historyWrap = $('historyWrap');
  const historyEmpty = $('historyEmpty');
  const historyBody = $('historyBody');
  const form = $('checkoutForm');

  const state = { quote: null, busy: false, operationId: null, idempotencyKey: null };

  const scenario = () => document.querySelector('input[name="scenario"]:checked').value;

  function money(m) {
    const { code, decimals } = m.format ?? {};
    return (m.minor / 10 ** decimals).toLocaleString(undefined, { style: 'currency', currency: code });
  }

  function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function clearStatus() {
    statusActions.replaceChildren();
    receiptPanel.hidden = true;
  }

  // ── Quote ──────────────────────────────────────────────────────
  async function loadQuote() {
    state.quote = null;
    updatePayState();
    const ttl = scenario() === 'expired' ? 1 : 60;
    const res = await fetch(`${API_BASE}/api/checkout/preview?product=${encodeURIComponent(product.value)}&quantity=${quantity.value}&ttl=${ttl}`);
    if (!res.ok) {
      quoteTotal.textContent = '-';
      quoteRevision.textContent = '-';
      return;
    }
    state.quote = await res.json();
    state.idempotencyKey = null;
    quoteTotal.textContent = money(state.quote.total);
    quoteRevision.textContent = `#${state.quote.revision}`;
    consentAmount.textContent = money(state.quote.total);
    if (scenario() === 'expired') {
      quoteNote.textContent = 'This quote expires in one second. Pay after it expires to see the refusal - then review again.';
    } else {
      quoteNote.textContent = 'Quotes are short-lived: if the order or the price changes you review again before paying.';
    }
    updatePayState();
  }

  function updatePayState() {
    payBtn.disabled = state.busy || !state.quote || !consent.checked;
    if (state.busy) payHint.textContent = 'Working...';
    else if (!state.quote) payHint.textContent = 'Loading the quote...';
    else if (!consent.checked) payHint.textContent = 'Tick the consent box to enable payment.';
    else payHint.textContent = 'Ready. Pay now submits the approved amount.';
  }

  // ── Status region ─────────────────────────────────────────────
  function showStatus({ title, sub = '', text, tone = 'info', actions = [] }) {
    statusPanel.hidden = false;
    statusTitle.textContent = title;
    statusTitle.className = tone === 'bad' ? 'status-bad' : tone === 'good' ? 'status-good' : '';
    statusSub.textContent = sub;
    statusText.textContent = text;
    statusActions.replaceChildren(...actions);
    statusTitle.focus();
  }

  function actionButton(label, onClick, kind = 'btn') {
    const b = el('button', label, kind);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }

  // ── Receipt ──────────────────────────────────────────────────
  function showReceipt(receipt) {
    receiptPanel.hidden = false;
    receiptDl.replaceChildren();
    const rows = [
      ['Status', receipt.status],
      ['Payee', receipt.payee],
      ['Amount', money(receipt.total)],
      ['When', new Date(receipt.at).toLocaleString()],
      ['What happens next', receipt.nextAction],
      ['Operation', receipt.operationId],
      ['Support reference', receipt.supportReference],
    ];
    for (const [k, v] of rows) {
      receiptDl.append(el('dt', k), el('dd', String(v)));
    }
    receiptTitle.focus();
  }

  // ── History ─────────────────────────────────────────────────
  async function loadHistory() {
    const res = await fetch(API_BASE + '/api/checkout/history');
    const { receipts } = await res.json();
    historyBody.replaceChildren();
    historyEmpty.hidden = receipts.length > 0;
    historyWrap.hidden = receipts.length === 0;
    for (const r of [...receipts].reverse()) {
      const tr = document.createElement('tr');
      tr.append(
        el('td', new Date(r.at).toLocaleTimeString()),
        el('td', r.payee),
        el('td', money(r.total)),
        el('td', r.status),
        el('td', r.supportReference, 'mono'),
      );
      historyBody.append(tr);
    }
  }

  // ── Pay ─────────────────────────────────────────────────────
  async function pay() {
    if (!state.quote || state.busy) return;
    if (!consent.checked) {
      showStatus({
        title: 'Consent is required',
        sub: 'nothing was charged',
        text: 'Tick "I approve this payment" before paying. Focus moved back to the checkbox.',
        tone: 'bad',
      });
      consent.focus();
      return;
    }
    state.busy = true;
    form.setAttribute('aria-busy', 'true');
    updatePayState();
    clearStatus();
    showStatus({ title: 'Processing payment', sub: 'please wait', text: `Charging ${money(state.quote.total)} to the sandbox. Do not close this page.` });
    try {
      const res = await fetch(API_BASE + '/api/checkout/pay', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          product: product.value,
          quantity: Number(quantity.value),
          expectedRevision: state.quote.revision,
          expiresAt: state.quote.expiresAt,
          scenario: scenario(),
          idempotencyKey: (state.idempotencyKey ??= crypto.randomUUID()),
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        if (body.error === 'quote-changed' || body.error === 'quote-expired') {
          showStatus({
            title: body.error === 'quote-expired' ? 'This quote expired' : 'The order changed',
            sub: 'nothing was charged',
            text: `${body.note} Your consent applied to the old total, so it does not carry over.`,
            tone: 'bad',
            actions: [actionButton('Review the new total', () => { clearStatus(); loadQuote(); product.focus(); }, 'btn green')],
          });
        } else {
          showStatus({ title: 'The payment could not start', sub: 'nothing was charged', text: body.error ?? 'Unknown error.', tone: 'bad' });
        }
        return;
      }
      handleOutcome(body);
    } catch {
      showStatus({ title: 'The payment could not start', sub: 'nothing was charged', text: 'The server did not answer. Check that it is running, then try again.', tone: 'bad' });
    } finally {
      state.busy = false;
      form.removeAttribute('aria-busy');
      updatePayState();
    }
  }

  function handleOutcome(outcome) {
    if (outcome.result === 'paid' || outcome.result === 'already-paid') {
      showStatus({
        title: outcome.result === 'paid' ? 'Payment complete' : 'Payment was already complete',
        sub: 'receipt below',
        text: 'The sandbox captured the payment. The receipt is safe to share.',
        tone: 'good',
      });
      showReceipt(outcome.receipt);
      loadHistory();
      resetAfterPayment();
      return;
    }
    if (outcome.result === 'needs-reconcile') {
      state.operationId = outcome.operationId;
      showStatus({
        title: 'We could not confirm this payment',
        sub: 'the provider dropped the connection',
        text: `${outcome.note} The payment may or may not have gone through. Reconcile checks the provider before you retry - never pay twice.`,
        tone: 'bad',
        actions: [actionButton('Reconcile this payment', reconcile, 'btn green')],
      });
      return;
    }
    if (outcome.result === 'declined') {
      showStatus({
        title: 'Payment declined',
        sub: 'nothing was charged',
        text: outcome.note,
        tone: 'bad',
        actions: [actionButton('Try again', () => { clearStatus(); loadQuote(); consent.checked = false; updatePayState(); consent.focus(); })],
      });
      return;
    }
    if (outcome.result === 'needs-approval') {
      showStatus({
        title: 'A human must approve this payment',
        sub: 'nothing was charged yet',
        text: `Approval ${outcome.approvalId} is pending. In this demo no approver is configured, so the payment stops here.`,
        tone: 'bad',
      });
      return;
    }
    showStatus({
      title: outcome.definitive ? 'Payment failed' : 'Payment failed - check before retrying',
      sub: outcome.definitive ? 'nothing was charged' : 'the outcome is unknown',
      text: outcome.note,
      tone: 'bad',
    });
  }

  async function reconcile() {
    if (!state.operationId) return;
    const res = await fetch(`${API_BASE}/api/checkout/reconcile/${encodeURIComponent(state.operationId)}`, { method: 'POST' });
    const body = await res.json();
    if (body.result === 'succeeded' && body.receipt) {
      showStatus({ title: 'Reconciled - the payment went through once', sub: 'receipt below', text: body.note, tone: 'good' });
      showReceipt(body.receipt);
      loadHistory();
    } else {
      showStatus({
        title: body.result === 'still-unknown' ? 'Still unknown' : 'Reconciled - the payment did not go through',
        sub: 'no double charge',
        text: `${body.note} Safe to pay again only after this answer.`,
        tone: body.result === 'still-unknown' ? 'bad' : 'info',
        actions: body.result === 'still-unknown' ? [actionButton('Check again', reconcile, 'btn green')] : [],
      });
    }
  }

  function resetAfterPayment() {
    consent.checked = false;
    state.idempotencyKey = null;
    updatePayState();
  }

  // ── Wiring ───────────────────────────────────────────────────
  form.addEventListener('submit', (event) => { event.preventDefault(); pay(); });
  consent.addEventListener('change', updatePayState);
  cancelBtn.addEventListener('click', () => {
    consent.checked = false;
    clearStatus();
    updatePayState();
    showStatus({ title: 'Payment cancelled', sub: 'nothing was charged', text: 'You withdrew consent before paying. The order is still in your cart.' });
  });
  function updateProductImage() {
    const option = product.selectedOptions[0];
    if (productImg && option?.dataset.img) productImg.src = option.dataset.img;
    const name = document.getElementById('productName');
    if (name && option) name.textContent = option.textContent;
  }

  product.addEventListener('change', () => { updateProductImage(); loadQuote(); });
  quantity.addEventListener('change', () => {
    const value = Math.max(1, Math.min(5, Number(quantity.value) || 1));
    quantity.value = String(value);
    loadQuote();
  });
  for (const radio of document.querySelectorAll('input[name="scenario"]')) {
    radio.addEventListener('change', () => { clearStatus(); loadQuote(); });
  }

  quoteDl.setAttribute('aria-live', 'polite');
  updateProductImage();
  loadQuote();
  loadHistory();
})();
