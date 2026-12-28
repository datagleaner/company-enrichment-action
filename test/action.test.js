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

test('both mode refuses a cap too small for two runs and never exceeds the others', () => {
  for (const cap of [0.001, 0.01, 0.015, 0.0199]) assert.throws(() => L.splitCharge('both', 5, cap), /at least 0\.02.*Nothing was run/);
  for (const cap of [0.02, 0.021, 0.03, 0.3, 1]) {
    for (const rows of [1, 9, 25, 1000]) {
      const s = L.splitCharge('both', rows, cap);
      assert.ok(s.domains + s.contacts <= cap + 1e-12 && s.domains >= 0.01 && s.contacts >= 0.01);
    }
  }
  assert.strictEqual(L.splitCharge('contacts', 5, 0.01).contacts, 0.01);
});

test('a charge cap that is not an amount above 0 is refused, not replaced by the default', () => {
  for (const bad of ['0', '-1', '$0.01', '0,50', 'abc']) assert.throws(() => L.parseCharge(bad), /max-charge-usd/);
  assert.strictEqual(L.parseCharge('0.015'), 0.015);
});

test('a refused cap starts no run', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-'));
  const inp = path.join(dir, 'in.csv');
  fs.writeFileSync(inp, 'company\nStripe\n');
  const calls = [];
  const env = { 'INPUT_APIFY-TOKEN': TOKEN, 'INPUT_INPUT-CSV': inp, 'INPUT_OUTPUT-CSV': path.join(dir, 'o.csv'), INPUT_MODE: 'both', 'INPUT_MAX-CHARGE-USD': '0.01' };
  await assert.rejects(run(env, fakeFetch(calls), async () => {}, () => {}), /at least 0\.02/);
  assert.strictEqual(calls.length, 0);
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

function runWith({ contactRows = [], domainRows = [], status = 'SUCCEEDED', pollFailures = 0, startThrows = false }, env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-'));
  const inp = path.join(dir, 'in.csv');
  const outp = path.join(dir, 'out.csv');
  fs.writeFileSync(inp, env.csv);
  const logs = [];
  const calls = [];
  const json = (b) => ({ ok: true, status: 200, text: async () => JSON.stringify(b) });
  const fetchImpl = async (url, init) => {
    calls.push(init.method || 'GET');
    if (init.method === 'POST') {
      if (startThrows) throw new TypeError('fetch failed');
      const id = url.includes('company-domain-finder') ? 'd' : 'c';
      return json({ data: { id, status: 'RUNNING', defaultDatasetId: id } });
    }
    if (pollFailures-- > 0) return { ok: false, status: 502, text: async () => 'Bad gateway' };
    if (url.includes('/actor-runs/')) return json({ data: { id: url.slice(-1), status, defaultDatasetId: url.slice(-1) } });
    return json(url.includes('/datasets/d/') ? domainRows : contactRows);
  };
  const input = { 'INPUT_APIFY-TOKEN': TOKEN, 'INPUT_INPUT-CSV': inp, 'INPUT_OUTPUT-CSV': outp, INPUT_MODE: env.mode, INPUT_COLUMN: env.column };
  return run(input, fetchImpl, async () => {}, (m) => logs.push(m)).then((stats) => ({ stats, logs, calls, csv: L.parseCsv(fs.readFileSync(outp, 'utf8')) }));
}

const SITE = { website: 'https://a.com', status: 'ok', bestEmail: 'hi@a.com', emails: [{ value: 'hi@a.com' }], phones: [{ value: '+4930' }], socials: { linkedin: [{ url: 'https://www.linkedin.com/company/a' }], twitter: [] } };
const SITES = { csv: 'website\na.com\nb.com\n', mode: 'contacts', column: 'website' };

test('social links reach the CSV', async () => {
  const { csv } = await runWith({ contactRows: [SITE] }, SITES);
  assert.strictEqual(csv[1][csv[0].indexOf('dg_socials')], 'https://www.linkedin.com/company/a');
});

test('a list cut by the charge cap marks its rows and warns', async () => {
  const { csv, logs, stats } = await runWith({ contactRows: [SITE] }, SITES);
  assert.strictEqual(csv[2][csv[0].indexOf('dg_status')], 'not_processed');
  assert.strictEqual(stats.unprocessed, 1);
  assert.ok(logs.some((m) => /^::warning::1 of 2.*max-charge-usd.*view\/runs\/c/.test(m)));
});

test('a name that was not looked up differs from a name without a website', async () => {
  const domainRows = [{ input: 'Nope', found: false }, { input: 'Down', found: false, error: 'PagesUnreachable' }];
  const { csv } = await runWith({ domainRows }, { csv: 'company\nNope\nDown\nLate\n', mode: 'domains', column: 'company' });
  assert.deepStrictEqual(csv.slice(1).map((r) => r[csv[0].indexOf('dg_domain_status')]), ['not_found', 'error', 'not_processed']);
});

test('results that were paid for are kept when the run times out', async () => {
  const { csv } = await runWith({ contactRows: [SITE], status: 'TIMED-OUT' }, SITES);
  assert.strictEqual(csv[1][csv[0].indexOf('dg_best_email')], 'hi@a.com');
  await assert.rejects(runWith({ status: 'FAILED' }, SITES), /FAILED.*view\/runs\/c/);
});

test('a failed status check is retried without a second run', async () => {
  const { calls } = await runWith({ contactRows: [SITE], pollFailures: 3 }, SITES);
  assert.strictEqual(calls.filter((m) => m === 'POST').length, 1);
  await assert.rejects(runWith({ pollFailures: 99 }, SITES), /502.*view\/runs\/c/);
  await assert.rejects(runWith({ startThrows: true }, SITES), /may have started/);
});

test('the action runs on a Node version GitHub still offers', () => {
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'action.yml'), 'utf8'), /using: 'node24'/);
});

test('repeated rows and branch pages are sent once and every row gets the result; emails are never sent', async () => {
  assert.deepStrictEqual(
    L.sitesToSend(['chain.com/locations/a', 'http://www.chain.com', 'https://chain.com/b', 'redirect.com', 'info@mail.com', 'sites.google.com/view/x', 'sites.google.com/view/y'].map(L.normalizeWebsite)),
    ['http://www.chain.com', 'https://redirect.com', 'https://sites.google.com/view/x', 'https://sites.google.com/view/y'],
  );
  const rows = [
    { website: 'https://chain.com', domain: 'chain.com', status: 'ok', bestEmail: 'hi@chain.com' },
    { website: 'https://redirect.com', domain: 'moved.com', status: 'ok', bestEmail: 'hi@moved.com' },
  ];
  const { csv } = await runWith({ contactRows: rows }, { csv: 'website\nchain.com\nhttps://www.chain.com/\nchain.com/locations/a\nredirect.com\n', mode: 'contacts', column: 'website' });
  const best = csv[0].indexOf('dg_best_email');
  assert.deepStrictEqual(csv.slice(1).map((r) => r[best]), ['hi@chain.com', 'hi@chain.com', 'hi@chain.com', 'hi@moved.com']);
});
