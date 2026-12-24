'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const L = require('../dist/lib.js');
const { run } = require('../dist/index.js');

const TOKEN = 'apify_api_SECRETTOKEN123';

test('csv round trip keeps quotes, commas and newlines', () => {
  const rows = [['company', 'note'], ['Acme, Inc', 'say "hi"'], ['B', 'a\nb']];
  assert.deepStrictEqual(L.parseCsv(L.writeCsv(rows)), rows);
});

test('csv parser handles CRLF and BOM', () => {
  assert.deepStrictEqual(L.parseCsv('﻿a,b\r\n1,2\r\n'), [['a', 'b'], ['1', '2']]);
});

test('row cap defaults to 100 and never exceeds 1000', () => {
  assert.strictEqual(L.effectiveMaxRows(undefined), 100);
  assert.strictEqual(L.effectiveMaxRows('50'), 50);
  assert.strictEqual(L.effectiveMaxRows('999999'), 1000);
  assert.strictEqual(L.effectiveMaxRows('-3'), 100);
});

test('readTable caps rows and reports the dropped count', () => {
  const csv = 'company\n' + Array.from({ length: 5 }, (_, i) => `C${i}`).join('\n') + '\n';
  const t = L.readTable(csv, 'Company', 3);
  assert.strictEqual(t.rows.length, 3);
  assert.strictEqual(t.dropped, 2);
  assert.throws(() => L.readTable(csv, 'missing', 3), /not found/);
});

test('payloads carry the source tag and the request carries the charge cap', () => {
  assert.deepStrictEqual(L.buildDomainInput(['Stripe']), { companies: ['Stripe'], source: 'gh-action' });
  assert.deepStrictEqual(L.buildContactInput(['a.com']), { websites: ['a.com'], source: 'gh-action' });
  const req = L.runRequest(L.DOMAIN_ACTOR, L.buildDomainInput(['x']), 0.5, TOKEN);
  assert.match(req.url, /maxTotalChargeUsd=0\.5$/);
  assert.ok(!req.url.includes(TOKEN));
  assert.strictEqual(JSON.parse(req.init.body).source, 'gh-action');
});

test('both mode never splits above the total cap', () => {
  const s = L.splitCharge('both', 1000, 1.0);
  assert.ok(s.domains + s.contacts <= 1.0 + 1e-9);
});

test('the domain cap covers every row plus the start fee', () => {
  for (const rows of [1, 9, 10, 100, 1000]) {
    assert.ok(L.splitCharge('both', rows, 10).domains >= rows * 0.001 + 0.0005);
  }
});

function fakeFetch(calls) {
  return async (url, init) => {
    calls.push({ url, init });
    const u = String(url);
    const json = (b) => ({ ok: true, status: 200, text: async () => JSON.stringify(b) });
    if (u.includes('/acts/') && u.includes('company-domain-finder')) return json({ data: { id: 'r1', status: 'SUCCEEDED', defaultDatasetId: 'd1' } });
    if (u.includes('/acts/')) return json({ data: { id: 'r2', status: 'SUCCEEDED', defaultDatasetId: 'd2' } });
    if (u.includes('/datasets/d1/')) return json([{ input: 'Stripe', found: true, website: 'https://stripe.com/', confidence: 0.95 }]);
    if (u.includes('/datasets/d2/')) return json([{ website: 'https://stripe.com/', bestEmail: 'info@stripe.com', emails: [{ email: 'info@stripe.com' }], status: 'ok' }]);
    return { ok: false, status: 404, text: async () => `not found ${TOKEN}` };
  };
}

test('end to end: output has no token, masks it, and requests are capped and tagged', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-'));
  const inp = path.join(dir, 'in.csv');
  const outp = path.join(dir, 'out.csv');
  const summary = path.join(dir, 'summary.md');
  fs.writeFileSync(inp, 'company\nStripe\n');
  const logs = [];
  const calls = [];
  const env = { 'INPUT_APIFY-TOKEN': TOKEN, 'INPUT_INPUT-CSV': inp, 'INPUT_OUTPUT-CSV': outp, INPUT_MODE: 'both', INPUT_COLUMN: 'company', 'INPUT_MAX-ROWS': '5000', 'INPUT_MAX-CHARGE-USD': '0.5', GITHUB_STEP_SUMMARY: summary };
  const stats = await run(env, fakeFetch(calls), async () => {}, (m) => logs.push(m));
  assert.strictEqual(stats.rows, 1);
  const csv = fs.readFileSync(outp, 'utf8');
  assert.match(csv, /info@stripe\.com/);
  assert.ok(logs[0].startsWith('::add-mask::'));
  for (const text of [csv, fs.readFileSync(summary, 'utf8'), ...logs.slice(1)]) assert.ok(!text.includes(TOKEN));
  for (const c of calls) {
    assert.ok(!String(c.url).includes(TOKEN));
    if (c.init.method === 'POST') {
      assert.match(c.url, /maxTotalChargeUsd=/);
      assert.strictEqual(JSON.parse(c.init.body).source, 'gh-action');
    }
  }
});

test('API errors are redacted before they reach the caller', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-'));
  const inp = path.join(dir, 'in.csv');
  fs.writeFileSync(inp, 'company\nStripe\n');
  const env = { 'INPUT_APIFY-TOKEN': TOKEN, 'INPUT_INPUT-CSV': inp, 'INPUT_OUTPUT-CSV': path.join(dir, 'o.csv') };
  const bad = async () => ({ ok: false, status: 401, text: async () => `bad ${TOKEN}` });
  await assert.rejects(run(env, bad, async () => {}, () => {}), (e) => !e.message.includes(TOKEN) && /401/.test(e.message));
});
