'use strict';
const fs = require('node:fs');
const L = require('./lib.js');

const POLL_MS = 5000;
const MAX_WAIT_MS = 25 * 60 * 1000;

function input(env, name, fallback = '') {
  const v = env[`INPUT_${name.toUpperCase()}`];
  return v === undefined || String(v).trim() === '' ? fallback : String(v).trim();
}

async function apify(fetchImpl, url, init, token) {
  const res = await fetchImpl(url, init);
  const text = await res.text();
  if (!res.ok) throw new Error(L.redact(`Apify API ${res.status}: ${text.slice(0, 300)}`, token));
  return text ? JSON.parse(text) : {};
}

/** Starts one Actor run with a charge cap, waits for it, and returns its dataset items. */
async function runActor(fetchImpl, actor, actorInput, maxChargeUsd, token, sleep) {
  const req = L.runRequest(actor, actorInput, maxChargeUsd, token);
  let run = (await apify(fetchImpl, req.url, req.init, token)).data;
  const auth = { headers: { Authorization: `Bearer ${token}` } };
  const deadline = Date.now() + MAX_WAIT_MS;
  while (['READY', 'RUNNING', 'TIMING-OUT', 'ABORTING'].includes(run.status)) {
    if (Date.now() > deadline) throw new Error(`Run ${run.id} did not finish in time; check it in your Apify Console.`);
    await sleep(POLL_MS);
    run = (await apify(fetchImpl, `${L.API_BASE}/actor-runs/${run.id}`, auth, token)).data;
  }
  if (run.status !== 'SUCCEEDED') throw new Error(`Run ${run.id} ended with status ${run.status}.`);
  const items = await apify(fetchImpl, `${L.API_BASE}/datasets/${run.defaultDatasetId}/items?clean=true&format=json`, auth, token);
  return { items: Array.isArray(items) ? items : [], run };
}

function summaryTable(stats) {
  return [
    '### Company enrichment',
    '',
    '| Item | Value |',
    '| --- | --- |',
    `| Mode | ${stats.mode} |`,
    `| Rows processed | ${stats.rows} |`,
    `| Rows dropped by max-rows | ${stats.dropped} |`,
    `| Websites found | ${stats.websites} |`,
    `| Sites with an email | ${stats.emails} |`,
    `| Charge cap (USD) | ${stats.cap.toFixed(2)} |`,
    `| Output | ${stats.output} |`,
    '',
    'Billed by Apify on your own account. Company-level fields only.',
    '',
  ].join('\n');
}

async function run(env = process.env, fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log) {
  const token = input(env, 'apify-token');
  if (!token) throw new Error('apify-token is required (use secrets.APIFY_TOKEN).');
  log(`::add-mask::${token}`);

  const mode = input(env, 'mode', 'domains');
  if (!['domains', 'contacts', 'both'].includes(mode)) throw new Error('mode must be domains, contacts or both.');
  const inputPath = input(env, 'input-csv');
  const outputPath = input(env, 'output-csv', 'enriched.csv');
  const column = input(env, 'column', mode === 'contacts' ? 'website' : 'company');
  if (!inputPath) throw new Error('input-csv is required.');
  const maxRows = L.effectiveMaxRows(input(env, 'max-rows', '100'));
  const cap = L.parseCharge(input(env, 'max-charge-usd', '1.00'));

  const table = L.readTable(fs.readFileSync(inputPath, 'utf8'), column, maxRows);
  const values = table.rows.map((r) => String(r[table.col] ?? '').trim());
  const split = L.splitCharge(mode, values.length, cap);

  let websites = values.map(() => '');
  let domainRows = values.map(() => null);
  if (mode === 'domains' || mode === 'both') {
    const names = values.filter(Boolean);
    if (names.length) {
      const { items } = await runActor(fetchImpl, L.DOMAIN_ACTOR, L.buildDomainInput(names), split.domains, token, sleep);
      const byInput = new Map();
      items.forEach((it) => { if (it && it.input != null && !byInput.has(String(it.input).trim().toLowerCase())) byInput.set(String(it.input).trim().toLowerCase(), it); });
      domainRows = values.map((v) => byInput.get(v.toLowerCase()) || null);
      websites = domainRows.map((r) => (r && r.found !== false && r.website ? r.website : ''));
    }
  } else {
    websites = values.map(L.normalizeWebsite);
  }

  let contactIndex = new Map();
  if (mode === 'contacts' || mode === 'both') {
    const sites = [...new Set(websites.filter(Boolean))];
    if (sites.length) {
      const { items } = await runActor(fetchImpl, L.CONTACT_ACTOR, L.buildContactInput(sites), split.contacts, token, sleep);
      contactIndex = L.indexByHost(items, ['website', 'url', 'domain', 'originalStartUrl']);
    }
  }

  const header = [...table.header];
  if (mode !== 'contacts') header.push(...L.DOMAIN_COLUMNS);
  if (mode !== 'domains') header.push(...L.CONTACT_COLUMNS);
  let emails = 0;
  const out = [header];
  table.rows.forEach((r, i) => {
    const row = [...r];
    while (row.length < table.header.length) row.push('');
    if (mode !== 'contacts') row.push(...L.domainCells(domainRows[i]));
    if (mode !== 'domains') {
      const c = contactIndex.get(L.hostOf(websites[i]));
      if (c && c.bestEmail) emails++;
      row.push(...L.contactCells(websites[i] ? c : null));
    }
    out.push(row);
  });
  fs.writeFileSync(outputPath, L.writeCsv(out));

  const stats = { mode, rows: table.rows.length, dropped: table.dropped, websites: websites.filter(Boolean).length, emails, cap, output: outputPath };
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, summaryTable(stats));
  if (env.GITHUB_OUTPUT) {
    fs.appendFileSync(env.GITHUB_OUTPUT, `output-csv=${outputPath}\nrows=${stats.rows}\nwebsites-found=${stats.websites}\nemails-found=${stats.emails}\n`);
  }
  if (table.dropped > 0) log(`::warning::${table.dropped} row(s) beyond max-rows (${maxRows}) were not processed.`);
  log(`Wrote ${outputPath}: ${stats.rows} rows, ${stats.websites} websites, ${stats.emails} sites with an email.`);
  return stats;
}

module.exports = { run, runActor, summaryTable };

if (require.main === module) {
  run().catch((err) => {
    const token = input(process.env, 'apify-token');
    console.log(`::error::${L.redact(err && err.message ? err.message : err, token)}`);
    process.exit(1);
  });
}
