import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webMcpForm } from '../src/forms.ts';
import { productForm } from './fixtures/storefront.ts';

const options = { name: 'add_oat_loaf', description: 'Review the basket form.' };
const field = { title: 'Quantity', description: 'Number of loaves.' };

test('declarative form exposes named controls for human review, without executable code', () => {
  const input = { ...options, toolautosubmit: true, onclick: 'unexpected' };
  const bindings = webMcpForm(input);
  assert.deepEqual(bindings.form, { toolname: options.name, tooldescription: options.description });
  const control = bindings.field('quantity', field);
  const literalName: 'quantity' = control.name;
  assert.deepEqual(control, { name: literalName, toolparamtitle: field.title, toolparamdescription: field.description });
  assert.deepEqual(bindings.field('sliced', { description: 'Slice the bread.' }), {
    name: 'sliced', toolparamdescription: 'Slice the bread.',
  });
  const html = productForm();
  assert.match(html, /<input type="number" min="1" max="4" step="1" required name="quantity"/);
  assert.match(html, /<input type="checkbox" name="sliced"/);
  assert.match(html, /<button type="submit">Add to basket<\/button>/);
  assert.doesNotMatch(html, /toolautosubmit|<script|onclick|onsubmit/i);
});

test('unavailable or conflicting tools leave the host form and field names alone', () => {
  for (const config of [
    { enabled: false }, { name: 'bad name' }, { name: '' }, { description: ' ' },
    { reservedNames: new Set([options.name]) }, { reservedNames: options.name },
  ]) {
    const disabled = webMcpForm({ ...options, ...config });
    assert.deepEqual(disabled.form, {});
    assert.deepEqual(disabled.field('quantity', field), { name: 'quantity' });
  }
  const ordinary = productForm(false);
  assert.equal(ordinary, productForm(true, ['ping', options.name]));
  assert.doesNotMatch(ordinary, /toolname|tooldescription|toolparam/);
  assert.match(ordinary, /name="quantity"/);
  assert.match(ordinary, /name="sliced"/);
  assert.match(ordinary, /<form action="\/basket" method="post"/);
  assert.equal(productForm(true, ['ping']), productForm());
});
