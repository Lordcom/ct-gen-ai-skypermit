#!/usr/bin/env node
// render-coverage.mjs — draws <name>.coverage.html next to <name>.design.json.
// No AI, no dependencies: plain Node (>= 18).
//
// Usage: node render-coverage.mjs <path/to/name.design.json>
//
// Sections of the page:
//   1. Number line per numeric parameter: EP classes as bands, BV boundaries, BV points.
//   2. State × action table (or the not_applicable reason).
//   3. Quote → element → test table, and the unknowns list.
//
// Numbers in design.json are free text ("14 хв", "за 3 години до …", "−1 хв"), so they are
// extracted heuristically. The number line is schematic: key values are spaced evenly, so
// 14/15/16 stay readable next to 240. Anything that cannot be placed is listed, never dropped.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, basename, join, resolve } from 'node:path';

// ---------- input ----------
const input = process.argv[2];
if (!input) {
  console.error('Usage: node render-coverage.mjs <path/to/name.design.json>');
  process.exit(1);
}
const designPath = resolve(input);
if (!existsSync(designPath)) {
  console.error(`File not found: ${designPath}`);
  process.exit(1);
}
let d;
try {
  d = JSON.parse(readFileSync(designPath, 'utf8'));
} catch (e) {
  console.error(`Not valid JSON: ${designPath}\n${e.message}`);
  process.exit(1);
}
const name = basename(designPath).replace(/\.design\.json$/i, '').replace(/\.json$/i, '');
const outPath = join(dirname(designPath), `${name}.coverage.html`);

const EP = Array.isArray(d.equivalence_classes) ? d.equivalence_classes : [];
const BV = Array.isArray(d.boundary_values) ? d.boundary_values : [];
const STx = d.state_transitions && typeof d.state_transitions === 'object' ? d.state_transitions : {};
const ST = Array.isArray(STx.matrix) ? STx.matrix : [];
const TESTS = Array.isArray(d.tests) ? d.tests : [];
const UNK = Array.isArray(d.unknowns) ? d.unknowns : [];

// ---------- helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = (s) => String(s ?? '').replace(/[−–—](?=\d)/g, (m, i, str) => (i === 0 || /[\s(=:]/.test(str[i - 1]) ? '-' : m));
const NUM = String.raw`[-+]?\d+(?:[.,]\d+)?`;
const toNum = (s) => parseFloat(String(s).replace(',', '.'));
const firstNum = (s) => {
  const m = norm(s).match(new RegExp(NUM));
  return m ? toNum(m[0]) : null;
};
const fmt = (n) => (Number.isInteger(n) ? String(n) : String(+n.toFixed(2)));
const short = (s, n = 60) => {
  const t = String(s ?? '');
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

// Which tests cover each element; which unknowns affect it.
const testsFor = new Map();
for (const t of TESTS) for (const id of t.covers || []) {
  if (!testsFor.has(id)) testsFor.set(id, []);
  testsFor.get(id).push(t);
}
const unknownsFor = new Map();
for (const u of UNK) for (const id of u.affects || []) {
  if (!unknownsFor.has(id)) unknownsFor.set(id, []);
  unknownsFor.get(id).push(u);
}

// Parse an EP class text into a numeric interval. Returns {from, to} (±Infinity for open ends) or null.
function parseClass(text) {
  const t = norm(text).toLowerCase();
  let m;
  // explicit range: 15–240, 6-10, 7..28, від 7 до 28
  if ((m = t.match(new RegExp(String.raw`(?:від\s*)?(${NUM})\s*(?:–|—|-|\.\.|до|to)\s*(${NUM})`)))) {
    const a = toNum(m[1]), b = toNum(m[2]);
    if (a <= b) return { from: a, to: b };
  }
  // "40 і більше", "5 or more", "10+"
  if ((m = t.match(new RegExp(String.raw`(${NUM})\s*(?:і більше|або більше|чи більше|or more|and more|\+(?!\d))`)))) return { from: toNum(m[1]), to: Infinity };
  // "не більше 5", "at most 28", "≤ 5", "up to 5"
  if ((m = t.match(new RegExp(String.raw`(?:не більше|не більш як|at most|no more than|up to|≤|<=)\s*(?:ніж\s*)?(?:за\s*)?(${NUM})`)))) return { from: -Infinity, to: toNum(m[1]) };
  // "не менше 7", "at least 7", "≥ 7"
  if ((m = t.match(new RegExp(String.raw`(?:не менше|не менш як|at least|no less than|≥|>=)\s*(?:ніж\s*)?(?:за\s*)?(${NUM})`)))) return { from: toNum(m[1]), to: Infinity };
  // "більше 240", "понад 240", "more than", "> 240", "більше ніж за 2 години"
  if ((m = t.match(new RegExp(String.raw`(?:більше|понад|більш як|more than|greater than|over|>)\s*(?:ніж\s*)?(?:за\s*)?(${NUM})`)))) return { from: toNum(m[1]), to: Infinity };
  // "менше 15", "less than", "< 15", "fewer than"
  if ((m = t.match(new RegExp(String.raw`(?:менше|менш як|less than|fewer than|under|<)\s*(?:ніж\s*)?(?:за\s*)?(${NUM})`)))) return { from: -Infinity, to: toNum(m[1]) };
  return null;
}

// ---------- 1. number lines ----------
const params = new Map(); // parameter -> {bvs:[], eps:[]}
const unplacedEP = [];
for (const b of BV) {
  const p = b.parameter ?? '(без параметра)';
  if (!params.has(p)) params.set(p, { bvs: [], eps: [] });
  params.get(p).bvs.push(b);
}
for (const e of EP) {
  const p = e.parameter ?? '(без параметра)';
  const range = parseClass(e.class);
  if (range) {
    if (!params.has(p)) params.set(p, { bvs: [], eps: [] });
    params.get(p).eps.push({ e, range });
  } else {
    unplacedEP.push(e);
  }
}

function numberLine(param, { bvs, eps }) {
  // Collect key values.
  const keys = new Set();
  const points = []; // {x:value, expected, bv, label, full}
  const boundaries = [];
  for (const b of bvs) {
    const vals = Array.isArray(b.values) ? b.values : [];
    vals.forEach((v, i) => {
      const n = firstNum(v.value);
      if (n === null) return;
      keys.add(n);
      points.push({ n, expected: v.expected, bv: b, full: v.value });
    });
    // The boundary is the middle value by the skill's rule; fall back to the boundary text.
    const mid = vals[1] ? firstNum(vals[1].value) : null;
    const bn = mid ?? firstNum(b.boundary);
    if (bn !== null) {
      keys.add(bn);
      boundaries.push({ n: bn, bv: b });
    }
  }
  for (const { e, range } of eps) {
    if (Number.isFinite(range.from)) keys.add(range.from);
    if (Number.isFinite(range.to)) keys.add(range.to);
    const r = firstNum(e.representative);
    if (r !== null) keys.add(r);
  }
  const sorted = [...keys].sort((a, b) => a - b);
  if (!sorted.length) return '';

  const W = 960, L = 30, R = W - 30, PAD = 70;
  const pos = (n) => {
    if (n === -Infinity) return L;
    if (n === Infinity) return R;
    const i = sorted.indexOf(n);
    if (sorted.length === 1) return (L + R) / 2;
    if (i >= 0) return L + PAD + (i * (R - L - 2 * PAD)) / (sorted.length - 1);
    // value between keys (e.g. representative not in keys) — interpolate
    let j = sorted.findIndex((k) => k > n);
    if (j <= 0) return j === 0 ? L + PAD / 2 : R - PAD / 2;
    const a = pos(sorted[j - 1]), b = pos(sorted[j]);
    return a + ((n - sorted[j - 1]) / (sorted[j] - sorted[j - 1])) * (b - a);
  };

  // Lanes for class bands, so overlapping classes do not hide each other.
  const lanes = [];
  const bands = eps
    .map(({ e, range }) => ({ e, x1: pos(range.from), x2: pos(range.to) }))
    .sort((a, b) => a.x1 - b.x1);
  for (const band of bands) {
    let lane = lanes.findIndex((end) => end <= band.x1 - 2);
    if (lane < 0) { lane = lanes.length; lanes.push(0); }
    lanes[lane] = band.x2;
    band.lane = lane;
  }
  const bandTop = 28, bandH = 22, bandGap = 6;
  const axisY = bandTop + Math.max(lanes.length, 1) * (bandH + bandGap) + 26;

  // Stack points with the same value.
  const stack = new Map();
  for (const p of points) {
    const k = String(p.n);
    p.k = stack.get(k) || 0;
    stack.set(k, p.k + 1);
  }
  const maxStack = Math.max(1, ...stack.values());
  const H = axisY + 34 + (maxStack - 1) * 16 + 30;

  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(param)}">`;
  // bands
  for (const b of bands) {
    const y = bandTop + b.lane * (bandH + bandGap);
    const w = Math.max(b.x2 - b.x1, 6);
    const cls = b.e.valid === true ? 'band valid' : b.e.valid === false ? 'band invalid' : 'band unknown';
    const tip = `${b.e.id}: ${b.e.class} — ${b.e.valid === true ? 'валідний' : b.e.valid === false ? 'невалідний' : '?'}; представник: ${b.e.representative ?? '—'}`;
    svg += `<a href="#el-${esc(b.e.id)}"><g><title>${esc(tip)}</title>`;
    svg += `<rect class="${cls}" x="${b.x1}" y="${y}" width="${w}" height="${bandH}" rx="4"/>`;
    svg += `<text class="band-label" x="${b.x1 + 6}" y="${y + 15}">${esc(b.e.id)} · ${esc(short(b.e.class, Math.max(6, Math.floor(w / 7) - 6)))}</text></g></a>`;
    if (Number.isFinite(b.x1) && b.x1 === L) svg += `<text class="arrow" x="${L - 4}" y="${y + 16}">◀</text>`;
    if (b.x2 === R) svg += `<text class="arrow" x="${R - 6}" y="${y + 16}">▶</text>`;
  }
  // axis
  svg += `<line class="axis" x1="${L}" y1="${axisY}" x2="${R}" y2="${axisY}"/>`;
  for (const k of sorted) {
    const x = pos(k);
    svg += `<line class="tick" x1="${x}" y1="${axisY - 4}" x2="${x}" y2="${axisY + 4}"/>`;
  }
  // boundaries
  for (const { n, bv } of boundaries) {
    const x = pos(n);
    const inc = bv.inclusive === true ? 'включна' : bv.inclusive === false ? 'невключна' : 'включність невідома';
    svg += `<a href="#el-${esc(bv.id)}"><g><title>${esc(`${bv.id}: межа ${bv.boundary} (${inc}), крок ${bv.step ?? '?'}`)}</title>`;
    svg += `<line class="boundary ${bv.inclusive === null || bv.inclusive === undefined ? 'unk' : ''}" x1="${x}" y1="${bandTop - 14}" x2="${x}" y2="${axisY + 6}"/>`;
    svg += `<text class="boundary-label" x="${x}" y="${bandTop - 18}" text-anchor="middle">${esc(bv.id)} ${bv.inclusive === true ? '[ ]' : bv.inclusive === false ? '( )' : '[?]'}</text></g></a>`;
  }
  // points
  for (const p of points) {
    const x = pos(p.n);
    const y = axisY + p.k * 16;
    const cls = ['valid', 'invalid', 'unknown'].includes(p.expected) ? p.expected : 'unknown';
    svg += `<a href="#el-${esc(p.bv.id)}"><g><title>${esc(`${p.bv.id}: ${p.full} → ${p.expected}`)}</title>`;
    svg += `<circle class="pt ${cls}" cx="${x}" cy="${y}" r="6"/>`;
    if (p.k === 0) svg += `<text class="tick-label" x="${x}" y="${axisY + 24 + (stack.get(String(p.n)) - 1) * 16}" text-anchor="middle">${esc(fmt(p.n))}</text>`;
    svg += `</g></a>`;
  }
  // tick labels for keys without points (class ends, representatives)
  const pointKeys = new Set(points.map((p) => p.n));
  for (const k of sorted) if (!pointKeys.has(k)) {
    svg += `<text class="tick-label muted" x="${pos(k)}" y="${axisY + 24}" text-anchor="middle">${esc(fmt(k))}</text>`;
  }
  svg += `</svg>`;

  const steps = [...new Set(bvs.map((b) => b.step).filter(Boolean))].join(', ');
  return `<figure class="line">
    <figcaption><strong>${esc(param)}</strong>${steps ? ` <span class="muted">· крок: ${esc(steps)}</span>` : ''}</figcaption>
    <div class="svg-wrap">${svg}</div>
  </figure>`;
}

let linesHtml = '';
for (const [p, v] of params) linesHtml += numberLine(p, v);
if (!linesHtml) linesHtml = `<p class="muted">Числових параметрів не знайдено.</p>`;
if (unplacedEP.length) {
  linesHtml += `<h3>Класи без числової шкали</h3>
  <p class="muted">Клас не задає числового діапазону (або скрипт не розібрав його текст), тому він тут, а не на шкалі.</p>
  <div class="table-wrap"><table><thead><tr><th>ID</th><th>Параметр</th><th>Клас</th><th>Валідний</th><th>Представник</th></tr></thead><tbody>
  ${unplacedEP.map((e) => `<tr><td><a href="#el-${esc(e.id)}">${esc(e.id)}</a></td><td>${esc(e.parameter)}</td><td>${esc(e.class)}</td><td>${validBadge(e.valid)}</td><td>${esc(e.representative ?? '—')}</td></tr>`).join('')}
  </tbody></table></div>`;
}

function validBadge(v) {
  if (v === true) return `<span class="badge valid">valid</span>`;
  if (v === false) return `<span class="badge invalid">invalid</span>`;
  return `<span class="badge unknown">?</span>`;
}

// ---------- 2. state × action ----------
let stHtml;
if (STx.not_applicable) {
  stHtml = `<p class="note">Таблиці переходів немає: ${esc(STx.not_applicable)}</p>`;
} else if (ST.length) {
  const states = Array.isArray(STx.states) && STx.states.length ? STx.states : [...new Set(ST.map((c) => c.from))];
  const actions = Array.isArray(STx.actions) && STx.actions.length ? STx.actions : [...new Set(ST.map((c) => c.action))];
  const cell = new Map(ST.map((c) => [`${c.from}\u0000${c.action}`, c]));
  const counts = ST.reduce((a, c) => ((a[c.result] = (a[c.result] || 0) + 1), a), {});
  let rows = '';
  for (const s of states) {
    rows += `<tr><th scope="row">${esc(s)}</th>`;
    for (const a of actions) {
      const c = cell.get(`${s}\u0000${a}`);
      if (!c) { rows += `<td class="cell missing" title="Клітинки немає в matrix">—</td>`; continue; }
      const r = ['legal', 'illegal', 'unknown'].includes(c.result) ? c.result : 'unknown';
      const mark = r === 'legal' ? `→ ${esc(c.to ?? '?')}` : r === 'illegal' ? '✕' : '?';
      const tests = (testsFor.get(c.id) || []).map((t) => t.id).join(', ') || 'немає тесту';
      const tip = [`${c.id}: ${s} × ${a} → ${r}${c.to ? ' (' + c.to + ')' : ''}`,
        c.quote ? `рядок ${c.quote.line}: ${c.quote.text}` : 'без цитати',
        c.guard ? `умова: ${c.guard.text}` : '', c.response ? `відповідь: ${c.response.text}` : '',
        `тести: ${tests}`].filter(Boolean).join('\n');
      rows += `<td class="cell ${r}${testsFor.has(c.id) ? '' : ' untested'}" title="${esc(tip)}"><a href="#el-${esc(c.id)}"><span class="mark">${mark}</span>${c.guard ? '<span class="flag" aria-label="умова">⚑</span>' : ''}${c.response ? '<span class="flag" aria-label="відповідь">↩</span>' : ''}<span class="cid">${esc(c.id)}</span></a></td>`;
    }
    rows += `</tr>`;
  }
  stHtml = `<p class="muted">legal ${counts.legal || 0} · illegal ${counts.illegal || 0} · unknown ${counts.unknown || 0}. ⚑ — перехід з умовою, ↩ — відповідь системи з цитатою. Наведіть на клітинку, щоб побачити цитату й тести.</p>
  <div class="table-wrap"><table class="st"><thead><tr><th>стан \\ дія</th>${actions.map((a) => `<th>${esc(a)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>`;
} else {
  stHtml = `<p class="muted">У design.json немає ні matrix, ні not_applicable.</p>`;
}

// ---------- 3. quote → element → test ----------
const elements = [
  ...EP.map((e) => ({ kind: 'EP', el: e, summary: `${e.parameter}: ${e.class}`, extra: validBadge(e.valid) })),
  ...BV.map((b) => ({ kind: 'BV', el: b, summary: `${b.parameter}: межа ${b.boundary}`, extra: (b.values || []).map((v) => `<span class="badge ${esc(v.expected)}">${esc(short(v.value, 24))}</span>`).join(' ') })),
  ...ST.map((c) => ({ kind: 'ST', el: c, summary: `${c.from} × ${c.action}`, extra: `<span class="badge ${esc(c.result)}">${esc(c.result)}${c.to ? ' → ' + esc(c.to) : ''}</span>` })),
];
// Group by quote so one spec line shows every element and test it backs.
const groups = new Map();
const addToGroup = (q, item) => {
  const key = q ? `${q.line}\u0000${q.text}` : '\u0000(без цитати)';
  if (!groups.has(key)) groups.set(key, { line: q?.line ?? Infinity, text: q?.text ?? null, items: [] });
  groups.get(key).items.push(item);
};
for (const item of elements) {
  addToGroup(item.el.quote, { ...item, role: '' });
  if (item.el.response?.quote) addToGroup(item.el.response.quote, { ...item, role: 'відповідь' });
  if (item.el.guard?.quote) addToGroup(item.el.guard.quote, { ...item, role: 'умова' });
}
const sortedGroups = [...groups.values()].sort((a, b) => a.line - b.line || String(a.text).localeCompare(String(b.text)));
let traceRows = '';
const anchored = new Set();
for (const g of sortedGroups) {
  g.items.forEach((it, i) => {
    const id = it.el.id;
    const anchor = !anchored.has(id) ? ` id="el-${esc(id)}"` : '';
    anchored.add(id);
    const tests = testsFor.get(id) || [];
    const unk = unknownsFor.get(id) || [];
    traceRows += `<tr${anchor}${tests.length ? '' : ' class="untested-row"'}>`;
    if (i === 0) traceRows += `<td rowspan="${g.items.length}" class="line-no">${g.line === Infinity ? '—' : esc(g.line)}</td><td rowspan="${g.items.length}" class="quote">${g.text === null ? '<span class="warn">без цитати</span>' : `<q>${esc(g.text)}</q>`}</td>`;
    traceRows += `<td><span class="kind ${it.kind}">${it.kind}</span> <strong>${esc(id)}</strong>${it.role ? ` <span class="muted">(${it.role})</span>` : ''}<div class="sum">${esc(it.summary)}</div><div>${it.extra}</div></td>`;
    traceRows += `<td>${tests.length ? tests.map((t) => `<span class="chip" title="${esc(t.title ?? (t.covers || []).join(', '))}">${esc(t.id)}</span>`).join(' ') : '<span class="warn">немає тесту</span>'}${unk.map((u) => ` <a class="chip q" href="#${esc(u.id)}" title="${esc(u.question)}">${esc(u.id)}</a>`).join('')}</td></tr>`;
  });
}

const unknownHtml = UNK.length
  ? `<ol class="unknowns">${UNK.map((u) => `<li id="${esc(u.id)}"><strong>${esc(u.id)}</strong> ${esc(u.question)}${(u.affects || []).length ? `<div class="muted">стосується: ${(u.affects || []).map((a) => `<a href="#el-${esc(a)}">${esc(a)}</a>`).join(', ')}</div>` : ''}</li>`).join('')}</ol>`
  : `<p class="muted">Відкритих питань немає.</p>`;

// ---------- summary ----------
const allIds = elements.map((x) => x.el.id);
const covered = allIds.filter((id) => testsFor.has(id)).length;
const quoteCount = elements.reduce((n, x) => n + (x.el.quote ? 1 : 0) + (x.el.response?.quote ? 1 : 0) + (x.el.guard?.quote ? 1 : 0), 0);
const card = (label, value, cls = '') => `<div class="card ${cls}"><div class="v">${value}</div><div class="l">${label}</div></div>`;

const html = `<!doctype html>
<html lang="uk">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Coverage: ${esc(name)}</title>
<style>
:root { --bg:#fbfbfa; --fg:#1d1d1b; --muted:#6b6b66; --line:#d9d8d3; --card:#ffffff;
  --valid:#2f8f5b; --valid-bg:#dff2e6; --invalid:#c2412d; --invalid-bg:#f9e1dc; --unknown:#a77b0a; --unknown-bg:#fbf0cf;
  --accent:#3559c7; --st-missing:#eeeeea; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {
  --bg:#171716; --fg:#ebeae6; --muted:#a3a29c; --line:#3a3936; --card:#21211f;
  --valid:#5fcb8b; --valid-bg:#1f3a2a; --invalid:#ef7d68; --invalid-bg:#45231d; --unknown:#e6b84a; --unknown-bg:#3d3214;
  --accent:#8aa4ff; --st-missing:#2a2a27; } }
:root[data-theme="dark"] { --bg:#171716; --fg:#ebeae6; --muted:#a3a29c; --line:#3a3936; --card:#21211f;
  --valid:#5fcb8b; --valid-bg:#1f3a2a; --invalid:#ef7d68; --invalid-bg:#45231d; --unknown:#e6b84a; --unknown-bg:#3d3214;
  --accent:#8aa4ff; --st-missing:#2a2a27; }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--fg); font:15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width:1100px; margin:0 auto; padding:24px 16px 64px; }
h1 { font-size:22px; margin:0 0 4px; } h2 { font-size:18px; margin:36px 0 10px; border-bottom:1px solid var(--line); padding-bottom:6px; }
h3 { font-size:15px; margin:20px 0 6px; }
a { color:var(--accent); text-decoration:none; } a:hover { text-decoration:underline; }
.muted { color:var(--muted); } .warn { color:var(--invalid); font-weight:600; }
.meta { color:var(--muted); margin-bottom:16px; word-break:break-all; }
.cards { display:grid; grid-template-columns:repeat(auto-fit,minmax(120px,1fr)); gap:10px; }
.card { background:var(--card); border:1px solid var(--line); border-radius:8px; padding:10px 12px; }
.card .v { font-size:22px; font-weight:650; } .card .l { color:var(--muted); font-size:13px; }
.card.bad .v { color:var(--invalid); } .card.good .v { color:var(--valid); }
.legend { display:flex; flex-wrap:wrap; gap:14px; margin:8px 0 4px; font-size:13px; color:var(--muted); }
.legend i { display:inline-block; width:12px; height:12px; border-radius:3px; vertical-align:-1px; margin-right:5px; }
figure.line { margin:14px 0; background:var(--card); border:1px solid var(--line); border-radius:8px; padding:10px 12px; }
figcaption { margin-bottom:4px; }
.svg-wrap { overflow-x:auto; } svg { width:100%; min-width:560px; height:auto; display:block; }
svg text { fill:var(--fg); font-size:12px; font-family:inherit; }
.axis { stroke:var(--fg); stroke-width:1.5; } .tick { stroke:var(--fg); }
.tick-label { font-weight:600; } .tick-label.muted { fill:var(--muted); font-weight:400; }
.band { stroke-width:1; } .band.valid { fill:var(--valid-bg); stroke:var(--valid); }
.band.invalid { fill:var(--invalid-bg); stroke:var(--invalid); } .band.unknown { fill:var(--unknown-bg); stroke:var(--unknown); }
.band-label { font-size:11px; } .arrow { fill:var(--muted); font-size:11px; }
.boundary { stroke:var(--accent); stroke-width:1.5; stroke-dasharray:4 3; } .boundary.unk { stroke:var(--unknown); }
.boundary-label { fill:var(--accent); font-size:11px; font-weight:600; }
.pt { stroke:var(--card); stroke-width:2; } .pt.valid { fill:var(--valid); } .pt.invalid { fill:var(--invalid); } .pt.unknown { fill:var(--unknown); }
.table-wrap { overflow-x:auto; }
table { border-collapse:collapse; width:100%; background:var(--card); }
th, td { border:1px solid var(--line); padding:6px 8px; text-align:left; vertical-align:top; }
thead th { position:sticky; top:0; background:var(--card); font-size:13px; }
table.st td, table.st th { text-align:center; white-space:nowrap; } table.st th[scope="row"] { text-align:left; }
.cell a { color:inherit; display:block; } .cell .cid { display:block; font-size:10px; color:var(--muted); }
.cell .mark { font-weight:600; } .cell .flag { margin-left:3px; }
.cell.legal { background:var(--valid-bg); color:var(--valid); } .cell.illegal { background:var(--invalid-bg); color:var(--invalid); }
.cell.unknown { background:var(--unknown-bg); color:var(--unknown); } .cell.missing { background:var(--st-missing); color:var(--muted); }
.cell.untested { outline:2px dashed var(--invalid); outline-offset:-3px; }
.badge { display:inline-block; font-size:11px; padding:1px 6px; border-radius:10px; border:1px solid; margin:2px 2px 0 0; }
.badge.valid, .badge.legal { color:var(--valid); background:var(--valid-bg); } .badge.invalid, .badge.illegal { color:var(--invalid); background:var(--invalid-bg); }
.badge.unknown { color:var(--unknown); background:var(--unknown-bg); }
.kind { font-size:11px; font-weight:700; padding:1px 5px; border-radius:4px; background:var(--line); }
.chip { display:inline-block; font-size:12px; padding:1px 7px; border-radius:10px; background:var(--line); margin:1px 0; }
.chip.q { background:var(--unknown-bg); color:var(--unknown); }
.line-no { font-variant-numeric:tabular-nums; color:var(--muted); width:52px; }
.quote { max-width:360px; } .quote q { font-family:ui-monospace, Consolas, monospace; font-size:12.5px; word-break:break-word; }
.sum { color:var(--muted); font-size:13px; }
tr.untested-row td:not([rowspan]) { background:var(--invalid-bg); }
.note { background:var(--card); border:1px solid var(--line); border-left:4px solid var(--muted); padding:10px 12px; border-radius:6px; }
ol.unknowns li { margin:8px 0; } ol.unknowns li:target { background:var(--unknown-bg); }
tr:target td { outline:2px solid var(--accent); outline-offset:-2px; }
</style>
</head>
<body>
<main>
<h1>Покриття тест-дизайну: ${esc(name)}</h1>
<div class="meta">Специфікація: ${esc(d.spec ?? '—')}${d.focus ? ` · фокус: ${esc(d.focus)}` : ''} · згенеровано ${esc(new Date().toISOString().slice(0, 16).replace('T', ' '))} UTC з ${esc(basename(designPath))}</div>
<div class="cards">
${card('класів EP', EP.length)}${card('меж BV', BV.length)}${card('клітинок ST', STx.not_applicable ? '—' : ST.length)}${card('тестів', TESTS.length)}
${card('покрито елементів', `${covered}/${allIds.length}`, covered === allIds.length ? 'good' : 'bad')}${card('цитат', quoteCount)}${card('відкритих питань', UNK.length, UNK.length ? 'bad' : '')}
</div>

<h2>1. Числові параметри</h2>
<div class="legend"><span><i style="background:var(--valid)"></i>valid</span><span><i style="background:var(--invalid)"></i>invalid</span><span><i style="background:var(--unknown)"></i>unknown</span>
<span>смуги — класи EP · точки — значення BV · пунктир — межа: [ ] включна, ( ) невключна, [?] невідомо</span></div>
<p class="muted">Шкала схематична: ключові значення розставлено рівномірно, а не в масштабі. ◀ ▶ — клас відкритий у той бік.</p>
${linesHtml}

<h2>2. Стан × дія</h2>
${stHtml}

<h2>3. Цитата → елемент → тест</h2>
<p class="muted">Згруповано за рядком специфікації. Рядки без тесту підсвічено. Жовті мітки — відкриті питання, що стосуються елемента.</p>
<div class="table-wrap"><table><thead><tr><th>Рядок</th><th>Цитата</th><th>Елемент</th><th>Тести</th></tr></thead><tbody>${traceRows || '<tr><td colspan="4" class="muted">Елементів немає.</td></tr>'}</tbody></table></div>

<h2>Відкриті питання (unknowns)</h2>
${unknownHtml}
</main>
</body>
</html>
`;

writeFileSync(outPath, html, 'utf8');
console.log(outPath);
