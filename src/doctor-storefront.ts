import type { DoctorCheck } from './doctor.ts';
import { readableText, visibleText } from './doctor-text.ts';
import { webMcpForm } from './forms.ts';
import { isRecord } from './doctor-tools.ts';

/** Only public, bounded evidence. Neither page contents nor form values go into the report. */
export interface StorefrontMarkdown { body?: string; problem?: string }

const normalize = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim();
const types = (value: unknown) => Array.isArray(value) ? value : [value];
const term = (value: unknown) => typeof value === 'string' ? value.replace(/^https?:\/\/schema\.org\//i, '') : '';
const availability = new Set(['InStock', 'OutOfStock', 'BackOrder', 'Discontinued', 'InStoreOnly',
  'LimitedAvailability', 'OnlineOnly', 'PreOrder', 'PreSale', 'SoldOut', 'Reserved']);

function completeOffer(offer: unknown) {
  if (!isRecord(offer)) return false;
  const price = offer.price;
  return types(offer['@type']).some(value => term(value) === 'Offer') &&
    (typeof price === 'number' || (typeof price === 'string' && /^\d+(?:\.\d+)?$/.test(price))) &&
    Number.isFinite(Number(price)) && Number(price) >= 0 &&
    typeof offer.priceCurrency === 'string' && /^[A-Z]{3}$/.test(offer.priceCurrency) &&
    availability.has(term(offer.availability));
}

function readCatalog(scripts: string[]) {
  let invalid = 0, products = 0, named = 0, offers = 0;
  const names = new Set<string>();
  for (const script of scripts) {
    const end = script.indexOf('>');
    if (end < 0 || !/^<script\s/i.test(script)) continue;
    const mime = /\stype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(script.slice(0, end));
    if (!mime || normalize(mime[1] ?? mime[2] ?? mime[3]).split(';')[0] !== 'application/ld+json') continue;
    const pending: unknown[] = [];
    try {
      const close = script.lastIndexOf('<');
      if (close <= end || !/^<\/script\s*>$/i.test(script.slice(close))) { invalid++; continue; }
      pending.push(JSON.parse(script.slice(end + 1, close)));
    } catch { invalid++; continue; }
    // Visit @graph, lists, menus and embedded items without resolving @id or @context URLs.
    while (pending.length) {
      const node = pending.pop();
      if (Array.isArray(node) || isRecord(node)) {
        const children = Array.isArray(node) ? node : Object.values(node);
        for (let i = children.length - 1; i >= 0; i--) {
          if (children[i] && typeof children[i] === 'object') pending.push(children[i]);
        }
      }
      if (!isRecord(node) || !types(node['@type']).some(t => ['Product', 'MenuItem'].includes(term(t)))) continue;
      products++;
      const name = typeof node.name === 'string' ? normalize(node.name) : '';
      if (name) {
        named++;
        // Bound the number of whole-page substring searches even on a huge catalog.
        if (names.size < 25) names.add(name);
      }
      const list = types(node.offers);
      if (list.length && list.every(completeOffer)) offers++;
    }
  }
  return { invalid, products, named, offers, names: [...names] };
}

function readPage(html: string) {
  let forms = 0, complete = 0, automatic = 0;
  const seen = new Set<string>();
  let form: { described: boolean; fields: number; submit: boolean } | undefined;
  const text = visibleText(html, undefined, (name, attrs) => {
    if (name === 'form') {
      form = undefined;
      if (!attrs.has('toolname') && !attrs.has('tooldescription')) return;
      forms++;
      if (attrs.has('toolautosubmit')) automatic++;
      const tool = attrs.get('toolname') ?? '';
      const { form: binding } = webMcpForm({ name: tool, description: attrs.get('tooldescription') ?? '' });
      form = { described: !!binding.toolname && !seen.has(tool), fields: 0, submit: false };
      seen.add(tool);
    } else if (name === '/form') {
      if (form?.described && form.fields && form.submit) complete++;
      form = undefined;
    } else if (form && !attrs.has('disabled')) {
      const type = attrs.get('type')?.toLowerCase();
      if ((name === 'button' && (!type || type === 'submit')) || (name === 'input' && type === 'submit')) {
        form.submit = true;
      } else if (name === 'select' || name === 'textarea' ||
        (name === 'input' && !['hidden', 'button', 'reset', 'image'].includes(type ?? ''))) {
        form.fields++;
        if (!attrs.get('name')?.trim() || !attrs.get('toolparamdescription')?.trim()) form.described = false;
      }
    }
  });
  return { text: normalize(text), forms, complete, automatic };
}

// Keep punctuation in product names while separating words so "Ham" cannot
// match "Champagne". Treat product text literally, including regex syntax.
const tokens = (s: string) => ' ' + normalize(s.replace(/([^\p{L}\p{M}\p{N}\s])/gu, ' $1 ')) + ' ';

export function storefrontChecks(html: string, scripts: string[], markdown?: StorefrontMarkdown): DoctorCheck[] {
  const { invalid, products, named, offers, names } = readCatalog(scripts);
  const { text, forms, complete, automatic } = readPage(html);
  const count = (body: string) => {
    const words = tokens(body);
    return names.filter(name => words.includes(tokens(name))).length;
  };
  const matches = count(text);
  const mdMatches = markdown?.body ? count(readableText(markdown.body, 'markdown')) : 0;
  const checkout = /\b(?:before (?:you )?check ?out|check ?out (?:requires?|requirements|prerequisites)|to check out|before (?:you )?(?:place|placing) (?:an |your )?order)\b.{0,240}\b(?:cart|account|sign in|log in|stock|e-?mail|address|payment|pickup|delivery|shipping|confirm|review|minimum)\b/.test(text);
  const checks: DoctorCheck[] = [];
  function check(id: string, title: string, status: DoctorCheck['status'], observed: string, remediation: string) {
    checks.push({ id: 'storefront.' + id, title, status, observed, ...(status !== 'pass' && { remediation }) });
  }
  check('catalog', 'Initial product JSON-LD', invalid ? 'fail' : products && named === products ? 'pass' : 'warn',
    named + '/' + products + ' products or menu items named, ' + invalid + ' malformed JSON-LD blocks',
    'Include valid application/ld+json with named Product or MenuItem entries in the HTML response.');
  check('offers', 'Product offers', !products ? 'skip' : offers === products ? 'pass' : 'warn',
    offers + '/' + products + ' items have complete inline offers',
    'Publish Offer data with a nonnegative price, three-letter currency and Schema.org availability.');
  check('text', 'Product names in plain HTML', !names.length ? 'skip' : matches === names.length ? 'pass' : 'warn',
    matches + '/' + names.length + ' sampled names found in initial page text',
    'Render product names in the HTML body before scripts run.');
  check('markdown', 'Linked Markdown catalog', markdown?.problem ? 'fail' : !markdown ? 'warn' :
    !names.length ? 'skip' : mdMatches === names.length ? 'pass' : 'warn',
    markdown?.problem ?? (markdown ? mdMatches + '/' + names.length + ' sampled names found in Markdown' : 'no Markdown alternate'),
    'Link a readable text/markdown alternate containing the same product names as the HTML catalog.');
  check('checkout', 'Checkout prerequisites in plain HTML', checkout ? 'pass' : 'warn',
    checkout ? 'found an English checkout instruction' : 'no matching English checkout instruction',
    'Explain what shoppers need before checkout in visible text, for example “Before checkout, choose a pickup date.”');
  check('webmcp', 'Declarative WebMCP forms', forms && complete === forms && !automatic ? 'pass' : 'warn',
    complete + '/' + forms + ' forms described with a submit control, ' + automatic + ' with toolautosubmit',
    'Use unique tool names, describe the form and its named fields, include a submit control and review automatic submission.');
  return checks;
}
