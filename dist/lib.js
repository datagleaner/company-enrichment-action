'use strict';
// Zero-dependency helpers for the Company Enrichment action (Node 20, stdlib only).

const API_BASE = 'https://api.apify.com/v2';
const SOURCE_TAG = 'gh-action';
const DOMAIN_ACTOR = 'datagleaner~company-domain-finder';
const CONTACT_ACTOR = 'datagleaner~website-contact-details-scraper';
const HARD_MAX_ROWS = 1000;
const DOMAIN_PRICE_USD = 0.001;
const DOMAIN_START_USD = 0.0005;

/** RFC 4180 style parser: quoted fields, doubled quotes, CRLF or LF. Returns an array of string arrays. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const src = text.replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      rows.push(row); row = [];
    } else field += c;
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row); }
  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

function csvCell(value) {
  const s = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function writeCsv(rows) {
  return rows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
}

/** A missing or non-numeric limit falls back to the default; the result is always within 1..HARD_MAX_ROWS. */
function effectiveMaxRows(value, fallback = 100) {
  const n = Number.parseInt(String(value ?? ''), 10);
  const base = Number.isFinite(n) && n > 0 ? n : fallback;
  return Math.min(Math.max(base, 1), HARD_MAX_ROWS);
}

function parseCharge(value, fallback = 1.0) {
  const n = Number.parseFloat(String(value ?? ''));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Index of the column by header name (case-insensitive) or 1-based number; -1 when absent. */
function findColumn(header, column) {
  const want = String(column).trim().toLowerCase();
  const byName = header.findIndex((h) => String(h).trim().toLowerCase() === want);
  if (byName >= 0) return byName;
  if (/^\d+$/.test(want) && Number(want) >= 1 && Number(want) <= header.length) return Number(want) - 1;
  return -1;
}

/** Splits the table into header, data rows (capped) and the number of rows dropped by the cap. */
function readTable(text, column, maxRows) {
  const all = parseCsv(text);
  if (all.length === 0) throw new Error('The input CSV is empty.');
  const header = all[0];
  const col = findColumn(header, column);
  if (col < 0) throw new Error(`Column "${column}" was not found in the CSV header.`);
  const data = all.slice(1);
  return { header, col, rows: data.slice(0, maxRows), dropped: Math.max(0, data.length - maxRows) };
}

function buildDomainInput(names) {
  return { companies: names, source: SOURCE_TAG };
}

function buildContactInput(websites) {
  return { websites, source: SOURCE_TAG };
}

/** Per-run cap on the Apify charge. In "both" mode the domain run gets its worst case and contacts get the rest. */
function splitCharge(mode, rows, maxChargeUsd) {
  if (mode === 'domains') return { domains: maxChargeUsd, contacts: 0 };
  if (mode === 'contacts') return { domains: 0, contacts: maxChargeUsd };
  const domains = Math.min(maxChargeUsd / 2, Math.max(0.01, Math.ceil((rows * DOMAIN_PRICE_USD + DOMAIN_START_USD) * 100) / 100));
  return { domains, contacts: Math.max(0.01, maxChargeUsd - domains) };
}

function runRequest(actor, input, maxChargeUsd, token) {
  return {
    url: `${API_BASE}/acts/${actor}/runs?maxTotalChargeUsd=${encodeURIComponent(maxChargeUsd)}`,
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(input),
    },
  };
}

function redact(text, token) {
  const s = String(text);
  return token ? s.split(token).join('***') : s;
}

function hostOf(value) {
  const t = String(value ?? '').trim();
  if (!t) return '';
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
}

function normalizeWebsite(value) {
  const t = String(value ?? '').trim();
  if (!t) return '';
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`;
}

function listText(entry) {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object') return String(entry.email ?? entry.phone ?? entry.number ?? entry.address ?? entry.value ?? '');
  return '';
}

const DOMAIN_COLUMNS = ['dg_website', 'dg_domain_confidence'];
const CONTACT_COLUMNS = ['dg_best_email', 'dg_emails', 'dg_phones', 'dg_contact_page', 'dg_status'];

function domainCells(row) {
  if (!row || row.found === false || !row.website) return ['', row && row.confidence != null ? String(row.confidence) : ''];
  return [row.website, row.confidence != null ? String(row.confidence) : ''];
}

function contactCells(row) {
  if (!row) return ['', '', '', '', 'not_run'];
  const emails = (Array.isArray(row.emails) ? row.emails : []).map(listText).filter(Boolean);
  const phones = (Array.isArray(row.phones) ? row.phones : []).map(listText).filter(Boolean);
  return [row.bestEmail || '', emails.join('; '), phones.join('; '), row.contactPageUrl || '', row.status || row.failureReason || ''];
}

/** Index dataset rows by the host they describe, so a reordered or partial dataset still lines up. */
function indexByHost(items, fields) {
  const map = new Map();
  for (const item of items) {
    for (const f of fields) {
      const h = hostOf(item && item[f]);
      if (h && !map.has(h)) { map.set(h, item); break; }
    }
  }
  return map;
}

module.exports = {
  API_BASE, SOURCE_TAG, DOMAIN_ACTOR, CONTACT_ACTOR, HARD_MAX_ROWS,
  DOMAIN_COLUMNS, CONTACT_COLUMNS,
  parseCsv, writeCsv, csvCell, effectiveMaxRows, parseCharge, findColumn, readTable,
  buildDomainInput, buildContactInput, splitCharge, runRequest, redact, hostOf, normalizeWebsite,
  domainCells, contactCells, indexByHost,
};
