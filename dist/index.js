'use strict';
const fs = require('node:fs');
const L = require('./lib.js');

const POLL_MS = 5000;
const MAX_WAIT_MS = 5 * 60 * 60 * 1000;
const RETRY_DELAYS_MS = [2000, 4000, 8000, 16000, 30000];
const RUNS_PAGE = 'https://console.apify.com/actors/runs';
const ACTIVE = ['READY', 'RUNNING', 'TIMING-OUT', 'ABORTING'];

function input(env, name, fallback = '') {
  const v = env[`INPUT_${name.toUpperCase()}`];
  return v === undefined || String(v).trim() === '' ? fallback : String(v).trim();
}

async function apifyOnce(fetchImpl, url, init, token) {
  try {
    const res = await fetchImpl(url, init);
    const text = await res.text();
    if (res.ok) return { body: text ? JSON.parse(text) : {} };
    return { status: res.status, message: L.redact(`Apify API ${res.status}: ${text.slice(0, 300)}`, token) };
  } catch (e) {
    return { status: 0, message: L.redact(`Apify could not be reached (${(e && e.message) || e})`, token) };
  }
}

const gaveNoAnswer = (status) => status === 0 || status >= 500;

async function apify(fetchImpl, url, init, token, sleep, mayRetry, advice) {
  for (let i = 0; ; i++) {
    const got = await apifyOnce(fetchImpl, url, init, token);
    if (got.body !== undefined) return got.body;
    if (i >= RETRY_DELAYS_MS.length || !mayRetry(got.status)) throw new Error([got.message, advice(got.status)].filter(Boolean).join('. '));
    await sleep(RETRY_DELAYS_MS[i]);
  }
}

async function runActor(fetchImpl, actor, actorInput, maxChargeUsd, token, sleep) {
  const req = L.runRequest(actor, actorInput, maxChargeUsd, token);
  const started = await apify(fetchImpl, req.url, req.init, token, sleep, (s) => s === 429, (s) => (gaveNoAnswer(s)
    ? `The run may have started all the same: look at ${RUNS_PAGE} before you run this workflow again, so you do not pay twice` : ''));
  let run = started.data;
  const runUrl = `https://console.apify.com/view/runs/${run.id}`;
  const auth = { headers: { Authorization: `Bearer ${token}` } };
  const read = (path) => apify(fetchImpl, `${L.API_BASE}${path}`, auth, token, sleep, (s) => gaveNoAnswer(s) || s === 408 || s === 429,
    () => `The run was started and may still be working and billing; its results are at ${runUrl}`);
  const deadline = Date.now() + MAX_WAIT_MS;
  while (ACTIVE.includes(run.status)) {
    if (Date.now() > deadline) throw new Error(`The run did not finish in time; its results are at ${runUrl}`);
    await sleep(POLL_MS);
    run = (await read(`/actor-runs/${run.id}`)).data;
  }
  const items = await read(`/datasets/${run.defaultDatasetId}/items?clean=true&format=json`);
  const rows = Array.isArray(items) ? items : [];
  if (run.status !== 'SUCCEEDED' && !rows.length) throw new Error(`The run ended as ${run.status} without results: ${runUrl}`);
  return { items: rows, run, runUrl };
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
    `| Rows not processed | ${stats.unprocessed} |`,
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
  const runUrls = [];
  if (mode === 'domains' || mode === 'both') {
    const names = values.filter(Boolean);
    if (names.length) {
      const { items, runUrl } = await runActor(fetchImpl, L.DOMAIN_ACTOR, L.buildDomainInput(names), split.domains, token, sleep);
      runUrls.push(runUrl);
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
      const { items, runUrl } = await runActor(fetchImpl, L.CONTACT_ACTOR, L.buildContactInput(sites), split.contacts, token, sleep);
      runUrls.push(runUrl);
      contactIndex = L.indexByHost(items, ['website', 'url', 'domain', 'originalStartUrl']);
    }
  }

  const header = [...table.header];
  if (mode !== 'contacts') header.push(...L.DOMAIN_COLUMNS);
  if (mode !== 'domains') header.push(...L.CONTACT_COLUMNS, 'dg_socials');
  if (mode !== 'contacts') header.push('dg_domain_status');
  let emails = 0;
  let unprocessed = 0;
  const out = [header];
  table.rows.forEach((r, i) => {
    const row = [...r];
    while (row.length < table.header.length) row.push('');
    if (mode !== 'contacts') row.push(...L.domainCells(domainRows[i]));
    if (mode !== 'domains') {
      const c = contactIndex.get(L.hostOf(websites[i]));
      if (c && c.bestEmail) emails++;
      row.push(...L.contactCells(websites[i], c), L.socialsCell(c));
    }
    if (mode !== 'contacts') row.push(L.domainStatus(values[i], domainRows[i]));
    if (row.includes('not_processed')) unprocessed++;
    out.push(row);
  });
  fs.writeFileSync(outputPath, L.writeCsv(out));

  const stats = { mode, rows: table.rows.length, dropped: table.dropped, websites: websites.filter(Boolean).length, emails, unprocessed, cap, output: outputPath };
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, summaryTable(stats));
  if (env.GITHUB_OUTPUT) {
    fs.appendFileSync(env.GITHUB_OUTPUT, `output-csv=${outputPath}\nrows=${stats.rows}\nwebsites-found=${stats.websites}\nemails-found=${stats.emails}\nrows-not-processed=${stats.unprocessed}\n`);
  }
  if (unprocessed > 0) {
    log(`::warning::${unprocessed} of ${stats.rows} row(s) have no result and say not_processed, usually because the run reached max-charge-usd (${cap}). Raise it and run those rows again. Runs: ${runUrls.join(' ')}`);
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
