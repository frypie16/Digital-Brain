/* Digital brain: app logic.
   A classic script (not a module) so the app also opens straight from a file.
   Sections: config, helpers, storage, Gemini, prompt and parsing, 3D graph,
   focus and selection, panels, ingest, settings and backups, events, boot. */
(() => {
'use strict';

/* ---------- Config ---------- */
const STORE_KEY = 'digital-brain:v1';
const GEMINI_STORE = 'digital-brain:gemini';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
// Free-tier text models as of November 2026. The connection test adds whatever else the key can see.
const MODELS = [
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash, best parsing' },
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite, built for volume' },
  { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash-Lite' },
];
const LIB = {
  three: 'https://esm.sh/three@0.170.0',
  graph: 'https://esm.sh/3d-force-graph@1.77.0?deps=three@0.170.0',
  bloom: 'https://esm.sh/three@0.170.0/examples/jsm/postprocessing/UnrealBloomPass.js',
};
const PALETTE = ['#7FB8FF', '#FFB38A', '#F28FB5', '#7EE3C8', '#E8D27A', '#B9A3FF',
  '#9BD47A', '#FF8F7A', '#7AD4F0', '#D9A3E0', '#C7B38A', '#8FA3FF'];
const NEUTRAL = '#A9AECB';
const STARTER_THEMES = [
  { id: 'work', name: 'Work', description: 'My job, colleagues, and professional ideas' },
  { id: 'side-projects', name: 'Side projects', description: 'Things I build on my own time' },
  { id: 'artwork', name: 'Artwork', description: 'Art I make or want to make' },
  { id: 'creative-tech', name: 'Creative tech experiments', description: 'Code, AI, and tools used creatively' },
  { id: 'travel', name: 'Travel', description: 'Places, trips, and what they spark' },
];
const SOURCE_LABELS = { 'apple-notes': 'Apple Notes', notion: 'Notion', other: 'Imported notes' };
const STATUSES = [['seed', 'Seed'], ['exploring', 'Exploring'], ['made', 'Made it'], ['parked', 'Parked']];
const KINDS = ['idea', 'question', 'goal', 'plan', 'project', 'observation', 'feeling'];
const LINK_TYPES = ['builds-on', 'answers', 'contrasts', 'related'];
const SAMPLE_TRANSCRIPT = `Okay so, shower thoughts, recording. Um. First thing, the quarterly report at work, why am I still copy-pasting numbers into the layout by hand? The numbers could just flow into the template and I only fix the words. That would give me back like a week every quarter.

Second, I keep thinking about an installation where you walk through a tunnel and the light shifts like you're moving away from the sun. Like, Earth light, then Mars light, then this dim Jupiter light. And plants growing along the walls under each spectrum. Could pair it with sound that thins out the further you go.

Wait, that connects to something, I read that astronauts lose track of time without a day cycle. What if the installation also messes with your sense of time? Like the clocks run slower the further you walk.

Random, but I want to go back to Japan in spring. The tiny design museums in Tokyo. Maybe do a sketchbook just of signage.

Also, question. Why do I only get ideas in the shower? Is it the white noise, or that I can't hold my phone? Maybe I should build a little white-noise thing that records me. Ha, that's literally this project.

Last thing, I want to make one small creative coding piece every week, even if it's ugly. Like a public log. Okay. That's it.`;

// JSON Schema Gemini fills in when it parses a session (structured output).
const PARSE_SCHEMA = {
  type: 'object',
  properties: {
    session: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Evocative session title, at most 6 words' },
        summary: { type: 'string', description: 'Two sentences on what the session covered' },
        mood: { type: 'string', description: 'One to three words' },
        wildness: { type: 'integer', minimum: 1, maximum: 10, description: '1 is one calm train of thought, 10 is bouncing between unrelated worlds' },
        wildness_reason: { type: 'string', description: 'One line explaining the wildness score' },
      },
      required: ['title', 'summary', 'mood', 'wildness', 'wildness_reason'],
    },
    new_themes: {
      type: 'array', maxItems: 3,
      description: 'Only for areas several thoughts orbit that the theme list does not cover. Usually empty.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'kebab-case id' },
          name: { type: 'string' },
          description: { type: 'string', description: 'What belongs in this theme' },
          why: { type: 'string', description: 'Why it deserves its own theme' },
        },
        required: ['id', 'name', 'description', 'why'],
      },
    },
    thoughts: {
      type: 'array', minItems: 1,
      items: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: 'Local id for this session: n1, n2, n3, and so on' },
          title: { type: 'string', description: 'At most 8 words' },
          text: { type: 'string', description: '1 to 3 sentences in first person, in the speaker\'s own voice' },
          quote: { type: 'string', description: 'Short verbatim quote from the transcript, at most 20 words' },
          kind: { type: 'string', enum: KINDS },
          themes: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string' }, description: 'Theme ids, most relevant first' },
          actionable: { type: 'boolean', description: 'True if this is something the speaker could act on' },
        },
        required: ['ref', 'title', 'text', 'quote', 'kind', 'themes', 'actionable'],
      },
    },
    links: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          from: { type: 'string', description: 'A ref from this session' },
          to: { type: 'string', description: 'Another ref from this session, or an existing thought id' },
          type: { type: 'string', enum: LINK_TYPES },
          why: { type: 'string', description: 'Short reason' },
        },
        required: ['from', 'to', 'type', 'why'],
      },
    },
  },
  required: ['session', 'new_themes', 'thoughts', 'links'],
};
const TEST_SCHEMA = {
  type: 'object',
  properties: { ok: { type: 'boolean' }, greeting: { type: 'string', description: 'One short sentence' } },
  required: ['ok', 'greeting'],
};

/* ---------- Helpers ---------- */
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = p => `${p}-${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-3)}`;
const slugify = s => String(s ?? '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'theme';
const trunc = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s; };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const rand = s => (Math.random() - 0.5) * 2 * s;
const todayISO = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
const idOf = x => (x && typeof x === 'object') ? x.id : x;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
const darkMQ = matchMedia('(prefers-color-scheme: dark)');
const isMobile = () => matchMedia('(max-width: 760px)').matches;
const isDark = () => {
  const t = document.documentElement.dataset.theme;
  return t === 'dark' || (t !== 'light' && darkMQ.matches);
};
const cssVar = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const NUM_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const numWord = n => n < 10 ? NUM_WORDS[n] : n.toLocaleString('en-US');
const count = (n, word) => `${n < 10 ? NUM_WORDS[n] : n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
function fmtDate(iso, opts = { month: 'long', day: 'numeric', year: 'numeric' }) {
  if (!iso) return '';
  const d = new Date(iso.length <= 10 ? iso + 'T12:00:00' : iso);
  return isNaN(d) ? iso : d.toLocaleDateString('en-US', opts);
}
function hexToRgb(h) {
  h = String(h).replace('#', '');
  if (h.length === 3) h = h.split('').map(c => c + c).join('');
  const n = parseInt(h, 16) || 0;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const rgbToHex = (r, g, b) => '#' + [r, g, b].map(v => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, '0')).join('');
function mix(a, b, t) { const A = hexToRgb(a), B = hexToRgb(b); return rgbToHex(...A.map((v, i) => v + (B[i] - v) * t)); }
function hslHex(h, s, l) {
  s /= 100; l /= 100;
  const k = n => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
  const f = n => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return rgbToHex(255 * f(0), 255 * f(8), 255 * f(4));
}
// Pastels glow on the night sky; on the light atlas they get inked down for contrast.
const displayColor = hex => isDark() ? hex : mix(hex, '#1B1F3A', 0.38);

let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}
async function copyText(text, fallbackBox) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    if (!fallbackBox) return false;
    fallbackBox.hidden = false; fallbackBox.value = text; fallbackBox.focus(); fallbackBox.select();
    try { return document.execCommand('copy'); } catch { return false; }
  }
}

/* ---------- State and storage ---------- */
let brain = null;
let Graph = null, THREE = null, bloomPass = null, dust = null, glowTexture = null;
const objById = new Map();
const nodeCache = new Map();
const ui = { focus: null, selected: null, showSessions: true, pending: null, draftThemes: [], welcomeThemes: [] };

function normalizeBrain(b) {
  if (!b || !Array.isArray(b.themes) || !Array.isArray(b.thoughts)) {
    throw new Error("This file doesn't look like a digital brain backup.");
  }
  return {
    schema: 1,
    name: b.name || 'My brain',
    themes: b.themes, sessions: b.sessions || [], thoughts: b.thoughts, links: b.links || [],
    createdAt: b.createdAt || new Date().toISOString(), updatedAt: b.updatedAt,
  };
}
function load() {
  try { const raw = localStorage.getItem(STORE_KEY); return raw ? normalizeBrain(JSON.parse(raw)) : null; }
  catch { return null; }
}
function save() {
  brain.updatedAt = new Date().toISOString();
  try { localStorage.setItem(STORE_KEY, JSON.stringify(brain)); }
  catch { toast("This browser couldn't save. Use Save backup to keep a copy."); }
}

const themeById = id => brain.themes.find(t => t.id === id);
const thoughtById = id => brain.thoughts.find(t => t.id === id);
const sessionById = id => brain.sessions.find(s => s.id === id);
const themeColor = id => themeById(id)?.color || NEUTRAL;
function freeColor(extraUsed = []) {
  const used = new Set([...brain.themes.map(t => t.color.toLowerCase()), ...extraUsed.map(c => c.toLowerCase())]);
  return PALETTE.find(c => !used.has(c.toLowerCase())) || hslHex(Math.floor(Math.random() * 360), 70, 74);
}
function themeCounts() {
  const c = {};
  for (const t of brain.thoughts) for (const id of t.themes || []) c[id] = (c[id] || 0) + 1;
  return c;
}
function relatedIds(tid) {
  return brain.links.filter(l => l.source === tid || l.target === tid).map(l => l.source === tid ? l.target : l.source);
}

/* ---------- Gemini ---------- */
// The key lives apart from the brain, so backups never carry it.
const gemini = { settings: loadGemini(), available: [], lastReport: null };

function loadGemini() {
  let s = null;
  try { s = JSON.parse(localStorage.getItem(GEMINI_STORE) || 'null') || JSON.parse(sessionStorage.getItem(GEMINI_STORE) || 'null'); } catch {}
  s = s || {};
  return {
    key: s.key || '', model: s.model || MODELS[0].id, remember: s.remember !== false,
    format: s.format || 'responseFormat', authMode: s.authMode || 'header', lastTest: s.lastTest || null,
  };
}
function saveGemini() {
  const s = gemini.settings;
  try {
    localStorage.removeItem(GEMINI_STORE); sessionStorage.removeItem(GEMINI_STORE);
    (s.remember ? localStorage : sessionStorage).setItem(GEMINI_STORE, JSON.stringify(s));
  } catch {}
}

class GeminiError extends Error {
  constructor(kind, message, extra = {}) { super(message); this.kind = kind; Object.assign(this, extra); }
}

function toGeminiError(status, data) {
  const err = (data && data.error) || {};
  const msg = err.message || `HTTP ${status}`;
  const extra = { status, detail: msg };
  // 429s say how long to wait and whether the daily or the per-minute limit was hit.
  const info = Array.isArray(err.details) ? err.details : [];
  const delay = info.map(d => d && d.retryDelay).find(Boolean);
  if (delay) extra.retryAfter = parseFloat(String(delay)) || undefined;
  if (/PerDay/i.test(JSON.stringify(info)) || /per day/i.test(msg)) extra.daily = true;
  if (status === 400 && /api key/i.test(msg)) return new GeminiError('key', "Gemini didn't accept this API key. Check that you copied the whole key.", extra);
  if (status === 401 || status === 403) return new GeminiError('permission', 'Gemini refused this key. It may be unrestricted, blocked, or lack access to the Gemini API.', extra);
  if (status === 404) return new GeminiError('model', "This model isn't available to your key. Pick another model and test again.", extra);
  if (status === 429) return new GeminiError('quota', "Gemini's free quota for this model is used up for now. Wait a while or switch model.", extra);
  if (status >= 500) return new GeminiError('overloaded', 'Gemini is busy right now. Try again in a minute.', extra);
  if (status === 400) return new GeminiError('request', 'Gemini rejected the request.', extra);
  return new GeminiError('other', `Gemini returned an error (HTTP ${status}).`, extra);
}

async function geminiFetch(path, { method = 'GET', body, timeout = 90000, authMode = gemini.settings.authMode } = {}) {
  const key = gemini.settings.key.trim();
  if (!key) throw new GeminiError('nokey', 'Add your Gemini API key first.');
  // Header auth is the documented way; the query-string fallback avoids a custom header if a page blocks it.
  let url = `${GEMINI_BASE}/${path}`;
  const headers = {};
  if (authMode === 'query') url += `${url.includes('?') ? '&' : '?'}key=${encodeURIComponent(key)}`;
  else headers['x-goog-api-key'] = key;
  if (body) headers['Content-Type'] = 'application/json';

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  let res;
  try {
    res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: ctrl.signal });
  } catch (e) {
    if (e.name === 'AbortError') throw new GeminiError('timeout', 'Gemini took too long to answer. Try again, or try a lighter model.');
    throw new GeminiError('network', navigator.onLine === false
      ? "You're offline. Connect and try again."
      : "The browser couldn't reach Gemini from this page. The request was blocked (often CORS) or a network filter is in the way.");
  } finally { clearTimeout(timer); }
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok) throw toGeminiError(res.status, data);
  return data;
}

function parseJsonText(text) {
  const s = String(text || '').trim();
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) throw new GeminiError('format', "The reply had no JSON in it. Try again.");
  try { return JSON.parse(s.slice(a, b + 1)); }
  catch { throw new GeminiError('format', "The reply wasn't valid JSON. Try again."); }
}

function readJsonReply(data) {
  if (data?.promptFeedback?.blockReason) throw new GeminiError('blocked', `Gemini blocked this request (${data.promptFeedback.blockReason}).`);
  const c = data?.candidates?.[0];
  if (!c) throw new GeminiError('empty', 'Gemini sent back an empty reply. Try again.');
  const text = (c.content?.parts || []).filter(p => !p.thought && typeof p.text === 'string').map(p => p.text).join('');
  if (!text.trim()) {
    if (c.finishReason === 'SAFETY') throw new GeminiError('blocked', "Gemini's safety filters stopped this reply.");
    throw new GeminiError('empty', `Gemini sent back no text (${c.finishReason || 'no reason given'}).`);
  }
  if (c.finishReason === 'MAX_TOKENS') throw new GeminiError('truncated', 'Gemini ran out of room mid-reply. Split the transcript in two and parse each half.');
  return parseJsonText(text);
}

// generateContent with JSON output. The current REST field is generationConfig.responseFormat;
// if the API rejects it, retry once with the older responseMimeType + responseJsonSchema pair.
async function geminiGenerate(prompt, schema, { model = gemini.settings.model, timeout } = {}) {
  const bodyFor = fmt => ({
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: fmt === 'legacy'
      ? { responseMimeType: 'application/json', responseJsonSchema: schema }
      : { responseFormat: { text: { mimeType: 'APPLICATION_JSON', schema } } },
  });
  const path = `models/${encodeURIComponent(model)}:generateContent`;
  let fmt = gemini.settings.format;
  let data;
  try {
    data = await geminiFetch(path, { method: 'POST', body: bodyFor(fmt), timeout });
  } catch (e) {
    if (e.kind !== 'request' || !/responseFormat|response_format|responseJsonSchema|response_json_schema|Unknown name|Invalid JSON payload/i.test(e.detail || '')) throw e;
    fmt = fmt === 'legacy' ? 'responseFormat' : 'legacy';
    data = await geminiFetch(path, { method: 'POST', body: bodyFor(fmt), timeout });
  }
  if (fmt !== gemini.settings.format) { gemini.settings.format = fmt; saveGemini(); }
  return readJsonReply(data);
}

// Connection test: answers "does the Gemini API accept calls straight from this page?"
async function runGeminiTest() {
  const list = $('#gm-results');
  const model = gemini.settings.model;
  const rows = [
    ['reach', 'Reach Gemini from this page'],
    ['key', 'Key accepted'],
    ['model', `Model available: ${model}`],
    ['json', 'Structured JSON reply'],
  ];
  list.hidden = false;
  list.innerHTML = rows.map(([id, label]) =>
    `<li data-check="${id}" class="pending"><span class="ic" aria-hidden="true"></span><span><b>${esc(label)}</b><small></small></span></li>`).join('');
  const report = {
    app: 'digital-brain', when: new Date().toISOString(),
    page: location.protocol === 'file:' ? 'file (opened from disk)' : location.origin,
    model, browser: navigator.userAgent, results: {},
  };
  const mark = (id, state, note = '') => {
    const li = list.querySelector(`[data-check="${id}"]`);
    li.className = state; li.querySelector('small').textContent = note;
    if (state !== 'running') report.results[id] = { state, note };
  };
  const skipRest = ids => ids.forEach(id => mark(id, 'skip', 'Not checked'));

  // Steps 1 and 2: list models. A network error here means the page can't reach the API at all.
  mark('reach', 'running', 'Checking…');
  let listData = null;
  for (const mode of ['header', 'query']) {
    try {
      listData = await geminiFetch('models?pageSize=200', { authMode: mode, timeout: 20000 });
      gemini.settings.authMode = mode;
      break;
    } catch (e) {
      if (e.kind === 'network' && mode === 'header') continue;
      if (e.kind === 'network' || e.kind === 'timeout') {
        mark('reach', 'fail', e.message); skipRest(['key', 'model', 'json']);
        return finishTest(false, report);
      }
      mark('reach', 'ok', 'Connected');
      mark('key', 'fail', `${e.message}${e.detail ? ` Gemini says: ${trunc(e.detail, 180)}` : ''}`);
      skipRest(['model', 'json']);
      return finishTest(false, report);
    }
  }
  report.authMode = gemini.settings.authMode;
  mark('reach', 'ok', gemini.settings.authMode === 'query' ? 'Connected (key sent in the URL)' : 'Connected');
  mark('key', 'ok', 'Accepted');

  // Step 3: is the chosen model in the key's list?
  gemini.available = (listData?.models || [])
    .filter(m => !Array.isArray(m.supportedGenerationMethods) || m.supportedGenerationMethods.includes('generateContent'))
    .map(m => String(m.name || '').replace(/^models\//, '')).filter(Boolean);
  fillModelSelect();
  if (!gemini.available.length) mark('model', 'warn', 'Gemini sent no model list, so the next step tries it directly');
  else if (gemini.available.includes(model)) mark('model', 'ok', 'Listed for your key');
  else mark('model', 'warn', "Not in your key's list, so the next step tries it directly");

  // Step 4: a tiny structured request, the same kind the parser makes.
  mark('json', 'running', 'Asking for a tiny JSON reply…');
  const t0 = performance.now();
  try {
    const out = await geminiGenerate(
      'Connection test for a personal "digital brain" app. Set ok to true and write a one-sentence greeting.',
      TEST_SCHEMA, { timeout: 45000 });
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    report.format = gemini.settings.format;
    if (out && typeof out.greeting === 'string') mark('json', 'ok', `"${trunc(out.greeting, 90)}" (${secs} s)`);
    else mark('json', 'warn', 'JSON came back, but not in the expected shape');
    return finishTest(true, report);
  } catch (e) {
    if (e.kind === 'model') mark('model', 'fail', e.message);
    mark('json', 'fail', `${e.message}${e.detail ? ` Gemini says: ${trunc(e.detail, 180)}` : ''}`);
    return finishTest(false, report);
  }
}
function finishTest(ok, report) {
  gemini.settings.lastTest = { ok, at: new Date().toISOString() };
  saveGemini();
  gemini.lastReport = report;
  $('#gm-report-row').hidden = false;
  renderGeminiStatus();
  toast(ok ? 'Gemini is connected.' : 'The test found a problem. The list shows where.');
  return ok;
}

function fillModelSelect() {
  const sel = $('#gm-model');
  const cur = gemini.settings.model;
  const textModels = (gemini.available || []).filter(id => /^gemini-/.test(id) && !/(tts|image|live|embed|transcribe|omni|banana|robotics|audio)/i.test(id));
  const ids = [...new Set([...MODELS.map(m => m.id), ...textModels])];
  if (!ids.includes(cur)) ids.unshift(cur);
  sel.innerHTML = ids.map(id => {
    const known = MODELS.find(m => m.id === id);
    return `<option value="${esc(id)}"${id === cur ? ' selected' : ''}>${esc(known ? known.label : id)}</option>`;
  }).join('');
}

function renderGeminiStatus() {
  const s = gemini.settings;
  const state = !s.key ? 'off' : !s.lastTest ? 'unknown' : s.lastTest.ok ? 'ok' : 'fail';
  $('#gemini-dot').dataset.state = state;
  $('#gemini-label').textContent = state === 'off' ? 'Connect Gemini' : 'Gemini';
  $('#gemini-btn').setAttribute('aria-label', {
    off: 'Connect Gemini', ok: 'Gemini: connected', fail: 'Gemini: last test failed', unknown: 'Gemini: not tested yet',
  }[state]);
  const hasKey = !!s.key;
  $('#parse-btn').textContent = hasKey ? 'Parse with Gemini' : 'Connect Gemini first';
  $('#parse-hint').textContent = hasKey
    ? 'Gemini splits the transcript into thoughts and links them to the rest of your brain.'
    : 'Connect your Gemini key to parse in one click, or use the manual route below.';
}

function openGemini() {
  const s = gemini.settings;
  $('#gm-key').value = s.key;
  $('#gm-key').type = 'password';
  $('[data-action="toggle-key"]').textContent = 'Show';
  $('[data-action="toggle-key"]').setAttribute('aria-pressed', 'false');
  $('#gm-remember').checked = s.remember;
  fillModelSelect();
  $('#gemini').showModal();
  if (!s.key) $('#gm-key').focus();
}

async function saveAndTestGemini() {
  const key = $('#gm-key').value.trim();
  if (!key) { toast('Paste your Gemini API key first.'); $('#gm-key').focus(); return; }
  Object.assign(gemini.settings, {
    key, model: $('#gm-model').value || MODELS[0].id, remember: $('#gm-remember').checked, lastTest: null,
  });
  saveGemini();
  renderGeminiStatus();
  const btn = $('#gm-test-btn');
  btn.disabled = true; btn.textContent = 'Testing…';
  try { await runGeminiTest(); }
  finally { btn.disabled = false; btn.textContent = 'Save and test'; }
}

function forgetGemini() {
  Object.assign(gemini.settings, { key: '', lastTest: null, authMode: 'header' });
  saveGemini();
  try { localStorage.removeItem(GEMINI_STORE); sessionStorage.removeItem(GEMINI_STORE); } catch {}
  $('#gm-key').value = '';
  $('#gm-results').hidden = true; $('#gm-report-row').hidden = true;
  renderGeminiStatus();
  toast('Key removed from this browser.');
}

/* ---------- Prompt and parsing ---------- */
function buildPrompt(transcript, date, title, { manual = false } = {}) {
  const themes = brain.themes.map(t => `- ${t.id}: ${t.name}${t.description ? ` (${t.description})` : ''}`).join('\n');
  const recent = brain.thoughts.slice(-400);
  const index = recent.length
    ? recent.map(t => `${t.id} | ${trunc(t.title, 70)} | ${(t.themes || []).join(', ')}`).join('\n')
    : '(none yet, this is my first session)';
  const shape = manual ? `

Reply with ONLY valid JSON: no prose, no code fences. Use exactly this shape:
{
  "session": { "title": "evocative title, max 6 words", "summary": "2 sentences", "mood": "1 to 3 words", "wildness": 7, "wildness_reason": "one line" },
  "new_themes": [ { "id": "kebab-case-id", "name": "Name", "description": "what belongs here", "why": "why this deserves a theme" } ],
  "thoughts": [ { "ref": "n1", "title": "...", "text": "...", "quote": "...", "kind": "${KINDS.join(' | ')}", "themes": ["theme-id"], "actionable": true } ],
  "links": [ { "from": "n1", "to": "n2 or an existing id like t-abc123", "type": "${LINK_TYPES.join(' | ')}", "why": "short reason" } ]
}` : '';
  return `You are helping me build my "digital brain", a personal knowledge graph of my ideas. Below is an unfiltered voice transcript of my thoughts (a "shower thought" session). Parse it into the graph.

What to do
1. Split the transcript into distinct thoughts. One thought is one idea, question, goal, plan, observation, or feeling. Merge repeats and drop filler. Most sessions have 3 to 15 thoughts.
2. Write each thought in first person, in my voice: a short title (max 8 words) and 1 to 3 sentences that capture what I meant, not a summary of what I said. Add a short verbatim quote (max 20 words) that carries the energy. If I switched languages, keep the quote in the original language.
3. Give each thought 1 to 3 themes from my theme list, most relevant first. If several thoughts clearly orbit an area my list doesn't cover, propose a new theme (max 3 per session) and use its id. Don't propose themes for one-off topics.
4. Link thoughts that genuinely connect: to each other, and to my existing thoughts listed below. Use "builds-on" (develops an earlier idea), "answers" (resolves a question), "contrasts" (pulls the other way), or "related". Don't link thoughts just because they share a theme; themes already connect those.
5. Rate how wild the session was from 1 (one calm train of thought) to 10 (bouncing between unrelated worlds), with a one-line reason.

My themes (id: name)
${themes}

My existing thoughts (id | title | themes)
${index}

Transcript${date ? ` (${date})` : ''}${title ? `, "${title}"` : ''}
"""
${transcript.trim()}
"""${shape}`;
}

function normalizeResult(o, { allowEmpty = false } = {}) {
  if (!o || typeof o !== 'object') throw new Error("The reply wasn't a JSON object.");
  const warnings = [];
  const thoughts = (Array.isArray(o.thoughts) ? o.thoughts : []).filter(t => t && (t.title || t.text)).map((t, i) => ({
    ref: String(t.ref || t.id || `n${i + 1}`),
    title: trunc(String(t.title || t.text).trim(), 90),
    text: String(t.text || t.title || '').trim(),
    quote: String(t.quote || '').trim(),
    kind: KINDS.includes(String(t.kind).toLowerCase()) ? String(t.kind).toLowerCase() : 'idea',
    themes: (Array.isArray(t.themes) ? t.themes : [t.themes]).filter(Boolean).map(String),
    actionable: !!t.actionable,
  }));
  if (!thoughts.length && !allowEmpty) throw new Error('The reply has no thoughts in it. Try again, or check the transcript.');

  const known = new Set(brain.themes.map(t => t.id));
  const byName = new Map(brain.themes.map(t => [t.name.toLowerCase(), t.id]));
  const seenNew = new Set();
  const newThemes = (Array.isArray(o.new_themes) ? o.new_themes : []).map(t => ({
    id: slugify(t.id || t.name), name: String(t.name || t.id || '').trim(),
    description: String(t.description || '').trim(), why: String(t.why || '').trim(),
  })).filter(t => {
    if (!t.name || known.has(t.id) || byName.has(t.name.toLowerCase()) || seenNew.has(t.id)) return false;
    seenNew.add(t.id); return true;
  });
  const proposed = new Set(newThemes.map(t => t.id));

  thoughts.forEach(t => {
    t.themes = [...new Set(t.themes.map(x => {
      const s = slugify(x);
      if (known.has(x)) return x;
      if (known.has(s)) return s;
      if (byName.has(x.toLowerCase())) return byName.get(x.toLowerCase());
      if (proposed.has(s)) return s;
      warnings.push(`Dropped an unknown theme: "${x}".`);
      return null;
    }).filter(Boolean))];
  });

  const refs = new Set(thoughts.map(t => t.ref)), existing = new Set(brain.thoughts.map(t => t.id));
  const links = (Array.isArray(o.links) ? o.links : []).map(l => ({
    from: String(l.from || l.source || ''), to: String(l.to || l.target || ''),
    type: LINK_TYPES.includes(l.type) ? l.type : 'related', why: String(l.why || '').trim(),
  })).filter(l => {
    const ok = (refs.has(l.from) || existing.has(l.from)) && (refs.has(l.to) || existing.has(l.to)) && l.from !== l.to;
    if (!ok) warnings.push(`Skipped a link to a thought that doesn't exist (${l.from} to ${l.to}).`);
    return ok;
  });

  const s = o.session || {};
  return {
    session: {
      title: String(s.title || '').trim(), summary: String(s.summary || '').trim(), mood: String(s.mood || '').trim(),
      wildness: clamp(Math.round(Number(s.wildness) || 0), 0, 10),
      wildnessReason: String(s.wildness_reason || s.wildnessReason || '').trim(),
    },
    newThemes, thoughts, links, warnings: [...new Set(warnings)],
  };
}

/* ---------- 3D graph ---------- */
// Library sources, tried in order. The glow (bloom) is optional: if it can't load, the brain still shows.
const PROBES = [['esm.sh', 'https://esm.sh/'], ['jsDelivr', 'https://cdn.jsdelivr.net/'], ['Google Fonts', 'https://fonts.googleapis.com/']];
const gfx = { details: null };

const errText = e => String((e && e.message) || e || 'Unknown error');
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what} took longer than ${ms / 1000} s`)), ms))]);
function hasWebGL() {
  try { const c = document.createElement('canvas'); return !!(c.getContext('webgl2') || c.getContext('webgl')); }
  catch { return false; }
}
async function probe(url) {
  const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), 6000);
  try { await fetch(url, { mode: 'no-cors', cache: 'no-store', signal: ctrl.signal }); return true; }
  catch { return false; } finally { clearTimeout(t); }
}

async function loadFromEsmSh() {
  const [three, fg] = await withTimeout(Promise.all([import(LIB.three), import(LIB.graph)]), 30000, 'esm.sh');
  let bloom = null;
  try { bloom = (await withTimeout(import(LIB.bloom), 15000, 'The glow effect')).UnrealBloomPass || null; }
  catch (e) { console.warn('Glow effect unavailable; continuing without it.', e); }
  return { three, ForceGraph3D: fg.default, UnrealBloomPass: bloom };
}
async function loadFromJsDelivr() {
  const base = 'https://cdn.jsdelivr.net';
  const graphUrl = `${base}/npm/3d-force-graph@1.77.0/+esm`;
  let threeUrl = `${base}/npm/three@0.170.0/+esm`;
  try { // use the same three.js the graph library imports, so both share one copy
    const src = await withTimeout(fetch(graphUrl).then(r => r.text()), 20000, 'jsDelivr');
    const m = src.match(/["'](\/npm\/three@[\d.]+\/\+esm)["']/);
    if (m) threeUrl = base + m[1];
  } catch {}
  const [three, fg] = await withTimeout(Promise.all([import(threeUrl), import(graphUrl)]), 30000, 'jsDelivr');
  return { three, ForceGraph3D: fg.default, UnrealBloomPass: null };
}
const LIB_SOURCES = [['esm.sh', loadFromEsmSh], ['jsDelivr', loadFromJsDelivr]];

async function initGraph() {
  Graph = null; dust = null; bloomPass = null;
  $('#graph').innerHTML = '';
  $('#status-card').hidden = true;
  const msg = $('#status-msg');
  msg.textContent = 'Waking up your brain…'; msg.hidden = false;
  gfx.details = {
    app: 'digital-brain', when: new Date().toISOString(),
    page: location.protocol === 'file:' ? 'file (opened from disk)' : location.origin,
    browser: navigator.userAgent, webgl: hasWebGL(), tried: [], source: null, setupError: null, probes: {},
  };
  if (!gfx.details.webgl) return showGraphProblem('webgl');

  let libs = null;
  for (const [name, loader] of LIB_SOURCES) {
    try { libs = await loader(); gfx.details.source = name; break; }
    catch (e) { console.warn(`3D libraries from ${name} failed`, e); gfx.details.tried.push({ source: name, error: errText(e) }); }
  }
  if (!libs) return showGraphProblem('load');

  try {
    setupGraph(libs);
    msg.hidden = true;
    if (brain) updateGraph();
  } catch (e) {
    console.error(e);
    gfx.details.setupError = errText(e);
    Graph = null; $('#graph').innerHTML = '';
    showGraphProblem('setup');
  }
}

function setupGraph({ three, ForceGraph3D, UnrealBloomPass }) {
  THREE = three;
  const el = $('#graph');
  try { Graph = new ForceGraph3D(el, { controlType: 'orbit' }); }
  catch { Graph = ForceGraph3D({ controlType: 'orbit' })(el); }

  Graph
    .backgroundColor(cssVar('--sky'))
    .showNavInfo(false)
    .width(innerWidth).height(innerHeight)
    .nodeLabel(n => tooltip(n))
    .nodeThreeObject(n => makeNodeObject(n))
    .nodeVisibility(n => n.kind !== 'session' || ui.showSessions)
    .linkVisibility(l => linkVisible(l))
    .linkColor(l => linkColor(l))
    .linkOpacity(isDark() ? 0.3 : 0.42)
    .linkWidth(l => l.kind === 'related' ? 0.7 : 0)
    .linkDirectionalParticles(l => linkParticles(l))
    .linkDirectionalParticleWidth(1.8)
    .linkDirectionalParticleSpeed(0.0045)
    .linkDirectionalParticleColor(() => cssVar('--spark'))
    .onNodeClick(n => selectNode(n.id))
    .onNodeHover(n => { el.style.cursor = n ? 'pointer' : 'grab'; })
    .onBackgroundClick(() => { ui.selected = null; renderDetail(); setFocus(null, null, { fit: false }); });

  Graph.d3Force('link')
    .distance(l => l.kind === 'theme' ? (l.primary ? 55 : 95) : l.kind === 'session' ? 32 : 30)
    .strength(l => l.kind === 'theme' ? (l.primary ? 0.55 : 0.12) : l.kind === 'session' ? 0.22 : 0.45);
  Graph.d3Force('charge').strength(n => n.kind === 'theme' ? -340 : n.kind === 'session' ? -60 : -32);

  const controls = Graph.controls();
  if (controls) {
    controls.autoRotate = !reduceMotion.matches;
    controls.autoRotateSpeed = 0.35;
    let idle;
    controls.addEventListener('start', () => { controls.autoRotate = false; clearTimeout(idle); });
    controls.addEventListener('end', () => {
      clearTimeout(idle);
      idle = setTimeout(() => { controls.autoRotate = !reduceMotion.matches; }, 9000);
    });
  }

  if (UnrealBloomPass) {
    try {
      bloomPass = new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), 1.0, 0.55, 0.12);
      bloomPass.strength = isDark() ? 1.0 : 0;
      Graph.postProcessingComposer().addPass(bloomPass);
    } catch (e) { console.warn('Glow effect skipped.', e); bloomPass = null; }
  }

  addDust();
  Graph.cameraPosition({ x: 0, y: 40, z: 380 });
  requestAnimationFrame(tick);
}

async function showGraphProblem(kind) {
  $('#status-msg').hidden = true;
  const card = $('#status-card');
  card.hidden = false;
  card.innerHTML = '<h2 id="sc-title">The 3D view didn\'t start</h2><p class="hint">Checking what went wrong…</p>';
  if (kind !== 'webgl') {
    const res = await Promise.all(PROBES.map(async ([name, url]) => [name, await probe(url)]));
    res.forEach(([name, ok]) => { gfx.details.probes[name] = ok ? 'reachable' : 'blocked or offline'; });
  }
  const p = gfx.details.probes;
  const libsBlocked = p['esm.sh'] === 'blocked or offline' && p['jsDelivr'] === 'blocked or offline';
  let why;
  if (kind === 'webgl') why = "Your browser can't draw 3D graphics right now. In Chrome, open Settings > System, turn on \"Use graphics acceleration when available\", restart Chrome, and reload this page.";
  else if (kind === 'setup') why = `The libraries loaded, but the 3D view hit an error while starting: ${trunc(gfx.details.setupError, 240)}`;
  else if (libsBlocked) why = "This browser can't reach the sites that host the 3D libraries (esm.sh and jsDelivr). A VPN, content filter, or ad blocker is the usual cause. Turn it off for this page or try another network, then retry.";
  else why = "The libraries' sites are reachable, but the libraries didn't load. Retry once; if it keeps failing, copy the details below and share them.";
  const rows = kind === 'webgl' ? '' : `<ul class="checks">${Object.entries(p).map(([name, v]) =>
    `<li class="${v === 'reachable' ? 'ok' : 'fail'}"><span class="ic" aria-hidden="true"></span><span><b>${esc(name)}</b><small>${esc(v === 'reachable' ? 'Reachable' : 'Blocked or offline')}</small></span></li>`).join('')}</ul>`;
  const tried = gfx.details.tried.length
    ? `<details><summary>Technical details</summary><ul class="hint tech">${gfx.details.tried.map(t => `<li><b>${esc(t.source)}:</b> ${esc(trunc(t.error, 200))}</li>`).join('')}</ul></details>` : '';
  card.innerHTML = `<h2 id="sc-title">The 3D view didn't start</h2>
    <p class="hint why">${esc(why)}</p>${rows}${tried}
    <p class="hint fine">Your thoughts are safe. Everything except the 3D view still works.</p>
    <div class="row"><button class="btn primary" data-action="retry-3d">Try again</button>
    <button class="btn" data-action="copy-3d">Copy details</button></div>`;
}

function addDust() {
  const N = 1400, pos = new Float32Array(N * 3);
  for (let i = 0; i < N; i++) {
    const r = 700 + Math.random() * 900, u = Math.random() * 2 - 1, th = Math.random() * Math.PI * 2, s = Math.sqrt(1 - u * u);
    pos[i * 3] = r * s * Math.cos(th); pos[i * 3 + 1] = r * u; pos[i * 3 + 2] = r * s * Math.sin(th);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  dust = new THREE.Points(geo, new THREE.PointsMaterial({
    size: 2.2, color: cssVar('--ink'), transparent: true, opacity: isDark() ? 0.35 : 0.22, depthWrite: false,
  }));
  Graph.scene().add(dust);
}

function tick() {
  requestAnimationFrame(tick);
  if (reduceMotion.matches) return;
  for (const g of objById.values()) {
    const ring = g.userData.ring;
    if (ring) { ring.rotation.x += 0.004; ring.rotation.y += 0.006; }
  }
  if (dust) dust.rotation.y += 0.00012;
}

function glowTex() {
  if (glowTexture) return glowTexture;
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const x = c.getContext('2d'), g = x.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(0.25, 'rgba(255,255,255,0.45)'); g.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = g; x.fillRect(0, 0, 128, 128);
  glowTexture = new THREE.CanvasTexture(c);
  return glowTexture;
}

function textSprite(text, { px = 28, weight = 600, color, italic = false, worldH = 5 } = {}) {
  const scale = 2, c = document.createElement('canvas'), x = c.getContext('2d');
  const family = italic ? '"Newsreader", Georgia, serif' : '"Bricolage Grotesque", system-ui, sans-serif';
  const font = `${italic ? 'italic ' : ''}${weight} ${px * scale}px ${family}`;
  x.font = font;
  const w = Math.ceil(x.measureText(text).width) + px * scale, h = Math.ceil(px * scale * 1.6);
  c.width = w; c.height = h;
  x.font = font; x.fillStyle = color; x.textAlign = 'center'; x.textBaseline = 'middle';
  x.shadowColor = isDark() ? 'rgba(16,20,43,0.95)' : 'rgba(233,236,247,0.95)'; x.shadowBlur = 10 * scale;
  x.fillText(text, w / 2, h / 2);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, depthTest: false }));
  sprite.scale.set(worldH * w / h, worldH, 1);
  sprite.renderOrder = 10;
  return sprite;
}

function makeNodeObject(n) {
  const g = new THREE.Group(), mats = [], base = [], dark = isDark();
  const add = (obj, op) => { obj.material.transparent = true; mats.push(obj.material); base.push(op); g.add(obj); return obj; };
  let label = null;

  if (n.kind === 'theme') {
    const col = new THREE.Color(displayColor(n.color)), r = 5 + Math.sqrt(n.count || 0) * 1.5;
    add(new THREE.Mesh(new THREE.SphereGeometry(r, 32, 16), new THREE.MeshBasicMaterial({ color: col })), 0.95);
    const halo = new THREE.Sprite(new THREE.SpriteMaterial({
      map: glowTex(), color: col, depthWrite: false, blending: dark ? THREE.AdditiveBlending : THREE.NormalBlending,
    }));
    halo.scale.set(r * 7, r * 7, 1);
    add(halo, dark ? 0.5 : 0.25);
    label = textSprite(n.name, { px: 30, color: cssVar('--ink'), worldH: 7 });
    label.position.set(0, r + 7, 0);
    add(label, 1);
  } else if (n.kind === 'session') {
    const col = new THREE.Color(cssVar('--spark'));
    const ring = add(new THREE.Mesh(new THREE.TorusGeometry(4.2, 0.42, 10, 48), new THREE.MeshBasicMaterial({ color: col })), 0.95);
    g.userData.ring = ring;
    add(new THREE.Mesh(new THREE.SphereGeometry(1.2, 12, 8), new THREE.MeshBasicMaterial({ color: col })), 0.9);
    label = textSprite(n.label, { px: 24, weight: 500, color: cssVar('--spark'), worldH: 4.2 });
    label.position.set(0, 8, 0);
    add(label, 0.95);
  } else {
    const col = new THREE.Color(displayColor(n.color)), r = 1.5 + Math.min(2.5, (n.degree || 0) * 0.35);
    add(new THREE.Mesh(new THREE.SphereGeometry(r, 16, 12), new THREE.MeshBasicMaterial({ color: col })), 0.95);
    if (dark) {
      const halo = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex(), color: col, depthWrite: false, blending: THREE.AdditiveBlending }));
      halo.scale.set(r * 5, r * 5, 1);
      add(halo, 0.35);
    }
    g.userData.labelFactory = () => {
      const l = textSprite(trunc(n.name, 38), { px: 22, weight: 400, italic: true, color: cssVar('--ink'), worldH: 3.6 });
      l.position.set(0, r + 3.4, 0);
      return l;
    };
  }
  g.userData.mats = mats; g.userData.base = base; g.userData.label = label;
  objById.set(n.id, g);
  styleNode(n, g);
  return g;
}

function styleNode(n, g) {
  const f = ui.focus?.set, on = !f || f.has(n.id), sel = ui.selected === n.id;
  const wantLabel = sel || (!!f && on && f.size <= 80);
  if (!g.userData.label && g.userData.labelFactory && wantLabel) {
    const l = g.userData.label = g.userData.labelFactory();
    l.material.transparent = true; g.userData.mats.push(l.material); g.userData.base.push(1); g.add(l);
  }
  g.userData.mats.forEach((m, i) => { m.opacity = g.userData.base[i] * (on ? 1 : 0.06); });
  const label = g.userData.label;
  if (label) {
    if (n.kind === 'theme') label.visible = true;
    else if (n.kind === 'session') label.visible = on;
    else label.visible = wantLabel;
  }
  g.scale.setScalar(sel ? 1.5 : 1);
}

function applyFocus() {
  if (!Graph) return;
  for (const n of Graph.graphData().nodes) { const g = objById.get(n.id); if (g) styleNode(n, g); }
  Graph
    .nodeVisibility(n => n.kind !== 'session' || ui.showSessions)
    .linkVisibility(l => linkVisible(l))
    .linkDirectionalParticles(l => linkParticles(l));
}

function linkVisible(l) {
  if (l.kind === 'session' && !ui.showSessions) return false;
  const f = ui.focus?.set;
  return !f || (f.has(idOf(l.source)) && f.has(idOf(l.target)));
}
function linkColor(l) {
  if (l.kind === 'related') return cssVar('--spark');
  if (l.kind === 'session') return cssVar('--ink-dim');
  return displayColor(l.color || NEUTRAL);
}
function linkParticles(l) {
  if (reduceMotion.matches || !linkVisible(l)) return 0;
  if (!ui.focus) return l.kind === 'related' ? 1 : 0;
  return l.kind === 'related' ? 3 : l.kind === 'session' ? 2 : (l.primary ? 1 : 0);
}

function tooltip(n) {
  if (n.kind === 'theme') return `<b>${esc(n.name)}</b><br><span>${esc(count(n.count || 0, 'thought'))}</span>`;
  if (n.kind === 'session') {
    const s = sessionById(n.ref);
    return `<b>${esc(s?.title)}</b><br><span>${esc(fmtDate(s?.date))}</span>`;
  }
  const t = thoughtById(n.ref);
  return `<b>${esc(t?.title)}</b><br><span>${esc(trunc(t?.text, 140))}</span>`;
}

function buildGraphData(spawn = {}) {
  const counts = themeCounts(), degree = {};
  for (const l of brain.links) { degree[l.source] = (degree[l.source] || 0) + 1; degree[l.target] = (degree[l.target] || 0) + 1; }
  const nodes = [], links = [], live = new Set();
  const reuse = (id, props) => {
    let n = nodeCache.get(id);
    if (!n) {
      n = { id };
      Object.assign(n, spawn[id] || { x: rand(60), y: rand(60), z: rand(60) });
      nodeCache.set(id, n);
    }
    Object.assign(n, props);
    live.add(id); nodes.push(n);
    return n;
  };
  brain.themes.forEach(t => reuse('theme:' + t.id, { kind: 'theme', ref: t.id, name: t.name, color: t.color, count: counts[t.id] || 0 }));
  brain.sessions.forEach(s => reuse('session:' + s.id, {
    kind: 'session', ref: s.id, name: s.title,
    label: trunc(`${fmtDate(s.date, { month: 'short', day: 'numeric' })}  ${s.title}`, 34),
  }));
  brain.thoughts.forEach(t => {
    const themes = (t.themes || []).filter(id => themeById(id));
    reuse(t.id, { kind: 'thought', ref: t.id, name: t.title, color: themeColor(themes[0]), degree: degree[t.id] || 0 });
    themes.forEach((tid, i) => links.push({ source: t.id, target: 'theme:' + tid, kind: 'theme', primary: i === 0, color: themeColor(tid) }));
    if (t.session && sessionById(t.session)) links.push({ source: t.id, target: 'session:' + t.session, kind: 'session' });
  });
  brain.links.forEach(l => {
    if (live.has(l.source) && live.has(l.target)) links.push({ source: l.source, target: l.target, kind: 'related', type: l.type });
  });
  for (const id of [...nodeCache.keys()]) if (!live.has(id)) { nodeCache.delete(id); objById.delete(id); }
  return { nodes, links };
}

function updateGraph(spawn) {
  if (!Graph || !brain) return;
  const data = buildGraphData(spawn);
  Graph.nodeThreeObject(n => makeNodeObject(n)); // a fresh accessor rebuilds every node object
  Graph.graphData(data);
  applyFocus();
}

function flyTo(n) {
  if (!Graph || n.x == null) return;
  const d = 75, h = Math.hypot(n.x, n.y, n.z) || 1, r = 1 + d / h;
  Graph.cameraPosition({ x: n.x * r, y: n.y * r, z: n.z * r }, { x: n.x, y: n.y, z: n.z }, 1100);
}

function applyScheme() {
  if (!Graph) return;
  Graph.backgroundColor(cssVar('--sky')).linkOpacity(isDark() ? 0.3 : 0.42);
  if (bloomPass) bloomPass.strength = isDark() ? 1.0 : 0;
  if (dust) { dust.material.color.set(cssVar('--ink')); dust.material.opacity = isDark() ? 0.35 : 0.22; }
  updateGraph();
}

/* ---------- Focus and selection ---------- */
function computeFocusSet(type, id) {
  const set = new Set();
  const addThought = t => { set.add(t.id); (t.themes || []).forEach(x => set.add('theme:' + x)); };
  if (type === 'session') {
    set.add('session:' + id);
    brain.thoughts.filter(t => t.session === id).forEach(t => {
      addThought(t);
      relatedIds(t.id).forEach(r => { const o = thoughtById(r); if (o) addThought(o); });
    });
  } else if (type === 'theme') {
    set.add('theme:' + id);
    brain.thoughts.filter(t => (t.themes || []).includes(id)).forEach(t => {
      set.add(t.id);
      if (t.session) set.add('session:' + t.session);
    });
  } else if (type === 'thought') {
    const t = thoughtById(id);
    if (t) {
      addThought(t);
      if (t.session) set.add('session:' + t.session);
      relatedIds(t.id).forEach(r => { const o = thoughtById(r); if (o) addThought(o); });
    }
  } else if (type === 'source') {
    brain.thoughts.filter(t => t.source === id).forEach(t => {
      addThought(t);
      relatedIds(t.id).forEach(r => { const o = thoughtById(r); if (o) addThought(o); });
    });
  } else if (type === 'search') {
    const q = id.toLowerCase();
    brain.thoughts.filter(t => [t.title, t.text, t.quote].join(' ').toLowerCase().includes(q)).forEach(addThought);
  }
  return set;
}

function setFocus(type, id, { fit = true } = {}) {
  ui.focus = type ? { type, id, set: computeFocusSet(type, id) } : null;
  applyFocus(); renderLayers(); renderLegend();
  if (Graph && fit && ui.focus && ui.focus.set.size) {
    setTimeout(() => Graph.zoomToFit(900, 80, n => !!ui.focus?.set.has(n.id)), 60);
  }
}

function selectNode(id) {
  if (id.startsWith('source:')) {
    ui.selected = null; setFocus('source', id.slice(7)); renderDetail();
    if (isMobile()) toggleLayers(false);
    return;
  }
  ui.selected = id;
  if (id.startsWith('theme:')) setFocus('theme', id.slice(6));
  else if (id.startsWith('session:')) setFocus('session', id.slice(8));
  else {
    setFocus('thought', id, { fit: false });
    const n = Graph?.graphData().nodes.find(x => x.id === id);
    if (n) flyTo(n);
  }
  renderDetail();
  if (isMobile()) toggleLayers(false);
}

function clearAll() {
  ui.selected = null;
  $('#search').value = ''; $('#search-note').hidden = true;
  renderDetail(); setFocus(null);
  if (Graph) Graph.zoomToFit(900, 60);
}

/* ---------- Panels ---------- */
function renderAll(spawn) {
  if (!brain) return;
  renderHeader(); renderLayers(); renderLegend(); renderDetail();
  updateGraph(spawn);
}

function renderHeader() {
  $('#brain-name').textContent = brain.name;
  document.title = `${brain.name}, a digital brain`;
  $('#brain-stats').textContent = brain.thoughts.length
    ? cap(`${count(brain.thoughts.length, 'thought')}, ${count(brain.sessions.length, 'session')}, ${count(brain.themes.length, 'theme')}`)
    : cap(`${count(brain.themes.length, 'theme')}, waiting for your first thoughts`);
}

const wildTicks = w => {
  w = clamp(Math.round(Number(w) || 0), 0, 10);
  return `<span class="ticks" role="img" aria-label="Wildness ${w} out of 10">${Array.from({ length: 10 }, (_, i) => `<i class="${i < w ? 'on' : ''}"></i>`).join('')}</span>`;
};

function renderLayers() {
  if (!brain) return;
  $('#layer-all').classList.toggle('active', !ui.focus);
  const srcCounts = {};
  brain.thoughts.forEach(t => { if (t.source && t.source !== 'shower') srcCounts[t.source] = (srcCounts[t.source] || 0) + 1; });
  const srcEntries = Object.entries(srcCounts);
  $('#source-head').hidden = $('#source-list').hidden = !srcEntries.length;
  $('#source-list').innerHTML = srcEntries.map(([id, n]) => {
    const active = ui.focus?.type === 'source' && ui.focus.id === id;
    return `<li><button class="session${active ? ' active' : ''}" data-action="select" data-id="source:${esc(id)}" aria-pressed="${active}">
      <span class="s-title">${esc(SOURCE_LABELS[id] || id)}</span>
      <span class="s-meta"><span>${esc(cap(count(n, 'thought')))}</span></span></button></li>`;
  }).join('');
  const list = $('#session-list');
  const sessions = [...brain.sessions].sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));
  if (!sessions.length) {
    list.innerHTML = `<li class="empty"><p>No sessions yet. Record a shower thought, paste the transcript, and watch it link into your brain.</p><button class="btn primary small" data-action="open-ingest">Add shower thoughts</button></li>`;
    return;
  }
  list.innerHTML = sessions.map(s => {
    const n = brain.thoughts.filter(t => t.session === s.id).length;
    const active = ui.focus?.type === 'session' && ui.focus.id === s.id;
    return `<li><button class="session${active ? ' active' : ''}" data-action="select" data-id="session:${esc(s.id)}" aria-pressed="${active}">
      <span class="s-date">${esc(fmtDate(s.date))}</span>
      <span class="s-title">${esc(s.title)}</span>
      <span class="s-meta">${wildTicks(s.wildness)}<span>${esc(count(n, 'thought'))}</span></span>
    </button></li>`;
  }).join('');
}

function renderLegend() {
  if (!brain) return;
  const c = themeCounts();
  $('#legend').innerHTML = brain.themes.map(t => {
    const active = ui.focus?.type === 'theme' && ui.focus.id === t.id;
    return `<button class="chip${active ? ' active' : ''}${t.core ? '' : ' emerging'}" data-action="select" data-id="theme:${esc(t.id)}" aria-pressed="${active}">
      <span class="dot" style="background:${esc(displayColor(t.color))}"></span>${esc(t.name)}<span class="count">${c[t.id] || 0}</span></button>`;
  }).join('');
}

function themeChips(ids) {
  return `<div class="chips">${(ids || []).filter(themeById).map(id => {
    const t = themeById(id);
    return `<button class="chip${t.core ? '' : ' emerging'}" data-action="select" data-id="theme:${esc(id)}"><span class="dot" style="background:${esc(displayColor(t.color))}"></span>${esc(t.name)}</button>`;
  }).join('')}</div>`;
}
const thoughtItem = (t, note) => `<li><button class="item" data-action="select" data-id="${esc(t.id)}"><b>${esc(t.title)}</b>${note ? `<small>${esc(note)}</small>` : ''}</button></li>`;

function renderDetail() {
  const el = $('#detail'), id = ui.selected;
  if (!id || !brain) { el.hidden = true; el.innerHTML = ''; return; }
  let html;
  if (id.startsWith('theme:')) html = themeDetail(id.slice(6));
  else if (id.startsWith('session:')) html = sessionDetail(id.slice(8));
  else html = thoughtDetail(id);
  el.innerHTML = `<button class="close" data-action="close-detail" aria-label="Close">×</button>${html}`;
  el.hidden = false;
  el.scrollTop = 0;
}

function thoughtDetail(tid) {
  const t = thoughtById(tid);
  if (!t) return '<p class="hint">This thought was removed.</p>';
  const s = sessionById(t.session);
  const rel = brain.links.filter(l => l.source === t.id || l.target === t.id)
    .map(l => ({ other: thoughtById(l.source === t.id ? l.target : l.source), l })).filter(x => x.other);
  return `
    <h2 class="d-title">${esc(t.title)}</h2>
    <div class="d-meta"><span>${esc(t.kind || 'thought')}</span>
      <label class="sr" for="status-${esc(t.id)}">Status</label>
      <select id="status-${esc(t.id)}" data-action="set-status" data-id="${esc(t.id)}">
        ${STATUSES.map(([v, l]) => `<option value="${v}"${(t.status || 'seed') === v ? ' selected' : ''}>${l}</option>`).join('')}
      </select>
    </div>
    <p class="d-text">${esc(t.text)}</p>
    ${t.quote ? `<blockquote>"${esc(t.quote)}"</blockquote>` : ''}
    ${themeChips(t.themes)}
    ${s ? `<h3>From the session</h3><ul class="item-list"><li><button class="item" data-action="select" data-id="session:${esc(s.id)}"><b>${esc(s.title)}</b><small>${esc(fmtDate(s.date))}</small></button></li></ul>` : (t.source && t.source !== 'shower' ? `<h3>From your notes</h3><p class="hint">${esc(SOURCE_LABELS[t.source] || t.source)}${t.sourceTitle ? `: ${esc(t.sourceTitle)}` : ''}</p>` : '')}
    <h3>${rel.length ? 'Connected thoughts' : 'No direct connections yet'}</h3>
    <ul class="item-list">${rel.map(({ other, l }) => thoughtItem(other, [l.type, l.why].filter(Boolean).join(': '))).join('')}</ul>
    <div class="d-footer"><button class="btn danger small" data-action="delete-thought" data-id="${esc(t.id)}">Delete thought</button></div>`;
}

function sessionDetail(sid) {
  const s = sessionById(sid);
  if (!s) return '<p class="hint">This session was removed.</p>';
  const ts = brain.thoughts.filter(t => t.session === sid);
  const touched = [...new Set(ts.flatMap(t => t.themes || []))].filter(themeById);
  const outward = new Set(ts.flatMap(t => relatedIds(t.id)).filter(id => thoughtById(id)?.session !== sid)).size;
  return `
    <h2 class="d-title">${esc(s.title)}</h2>
    <div class="d-meta"><span>${esc(fmtDate(s.date))}</span>${s.mood ? `<span>${esc(s.mood)}</span>` : ''}</div>
    ${s.summary ? `<p class="d-text">${esc(s.summary)}</p>` : ''}
    <h3>How wild it went</h3>
    <div class="d-meta">${wildTicks(s.wildness)}<span>${esc(String(s.wildness || 0))} of 10</span></div>
    ${s.wildnessReason ? `<p class="hint">${esc(s.wildnessReason)}</p>` : ''}
    <p class="hint" style="margin-top:8px">Touched ${touched.length} of ${brain.themes.length} themes, ${outward ? `with ${esc(count(outward, 'link'))} back into older thoughts` : 'with no links back into older thoughts yet'}.</p>
    <h3>Themes</h3>${themeChips(touched)}
    <h3>${esc(cap(count(ts.length, 'thought')))}</h3>
    <ul class="item-list">${ts.map(t => thoughtItem(t, t.kind)).join('')}</ul>
    ${s.transcript ? `<details><summary>Raw transcript</summary><p class="transcript">${esc(s.transcript)}</p></details>` : ''}
    ${s.parsedBy ? `<p class="hint fine" style="margin-top:14px">Parsed by ${esc(s.parsedBy === 'manual' ? 'hand (manual route)' : s.parsedBy)}</p>` : ''}
    <div class="d-footer"><button class="btn danger small" data-action="delete-session" data-id="${esc(s.id)}">Delete session</button></div>`;
}

function themeDetail(id) {
  const t = themeById(id);
  if (!t) return '<p class="hint">This theme was removed.</p>';
  const ts = brain.thoughts.filter(x => (x.themes || []).includes(id)).reverse();
  return `
    <h2 class="d-title">${esc(t.name)}</h2>
    <div class="d-meta"><span class="dot" style="width:10px;height:10px;border-radius:50%;background:${esc(displayColor(t.color))}"></span>
      <span>${t.core ? 'Core theme' : 'Emerging theme'}</span><span>${esc(count(ts.length, 'thought'))}</span></div>
    ${t.description ? `<p class="d-text">${esc(t.description)}</p>` : ''}
    <ul class="item-list">${ts.map(x => thoughtItem(x, sessionById(x.session)?.title)).join('') || '<li class="hint">Nothing here yet.</li>'}</ul>
    <div class="d-footer"><button class="btn small" data-action="open-settings">Edit themes</button></div>`;
}

function toggleLayers(force) {
  const open = force ?? !document.body.classList.contains('layers-open');
  document.body.classList.toggle('layers-open', open);
  $('[data-action="toggle-layers"]').setAttribute('aria-expanded', String(open));
}

/* ---------- Ingest ---------- */
function setStep(n) {
  document.querySelectorAll('#ingest .step').forEach(el => {
    const s = Number(el.dataset.step);
    el.classList.toggle('done', s < n);
    el.classList.toggle('current', s === n);
  });
}

function currentTranscript() {
  const tr = $('#in-transcript').value.trim();
  if (tr.length < 20) { toast('Paste a transcript first.'); $('#in-transcript').focus(); return null; }
  return tr;
}

async function parseWithGemini() {
  if (!gemini.settings.key) { openGemini(); return; }
  const tr = currentTranscript();
  if (!tr) return;
  const btn = $('#parse-btn'), st = $('#parse-status'), err = $('#parse-error');
  err.hidden = true; btn.disabled = true; st.hidden = false;
  const t0 = Date.now();
  st.textContent = 'Reading your thoughts…';
  const timer = setInterval(() => { st.textContent = `Reading your thoughts… ${Math.round((Date.now() - t0) / 1000)} s`; }, 1000);
  try {
    const prompt = buildPrompt(tr, $('#in-date').value, $('#in-title').value.trim());
    const raw = await geminiGenerate(prompt, PARSE_SCHEMA);
    showPreview(raw, gemini.settings.model);
  } catch (e) {
    console.error(e);
    const fallback = ['quota', 'network', 'overloaded', 'permission', 'model'].includes(e.kind);
    err.textContent = `${e.message}${e.detail && e.kind === 'request' ? ` Gemini says: ${trunc(e.detail, 200)}` : ''}${fallback ? ' The manual route below still works.' : ''}`;
    err.hidden = false;
    if (fallback) $('#manual').open = true;
  } finally {
    clearInterval(timer); btn.disabled = false; st.hidden = true;
  }
}

async function copyPrompt() {
  const tr = currentTranscript();
  if (!tr) return;
  const p = buildPrompt(tr, $('#in-date').value, $('#in-title').value.trim(), { manual: true });
  const box = $('#in-prompt');
  box.value = p;
  const ok = await copyText(p, box);
  toast(ok ? 'Prompt copied. Paste it into any AI chat.' : 'Copy the prompt from the box.');
}

function previewManual() {
  const err = $('#parse-error');
  err.hidden = true;
  try { showPreview(parseJsonText($('#in-reply').value), 'manual'); }
  catch (e) { err.textContent = `${e.message} Ask the chat to return only the JSON, then paste it again.`; err.hidden = false; }
}

function showPreview(raw, parsedBy) {
  const r = normalizeResult(raw);
  r.parsedBy = parsedBy;
  ui.pending = r;
  const pv = $('#in-preview');
  pv.innerHTML = renderPreview(r);
  pv.classList.remove('hint');
  $('#commit-btn').disabled = false;
  setStep(3);
  $('#commit-btn').scrollIntoView({ behavior: reduceMotion.matches ? 'auto' : 'smooth', block: 'nearest' });
}

function renderPreview(r) {
  const used = [];
  r.newThemes.forEach(t => { t.color = freeColor(used); used.push(t.color); });
  const colorOf = id => r.newThemes.find(t => t.id === id)?.color || themeColor(id);
  const refs = new Set(r.thoughts.map(t => t.ref));
  const toOld = r.links.filter(l => !refs.has(l.from) || !refs.has(l.to)).length;
  return `
    <div class="pv-head">
      <h4>${esc($('#in-title').value.trim() || r.session.title || 'Shower thoughts')}</h4>
      <div class="d-meta" style="margin:0">${wildTicks(r.session.wildness)}<span>Wildness ${r.session.wildness} of 10${r.session.mood ? `, ${esc(r.session.mood)}` : ''}</span></div>
      ${r.session.summary ? `<p>${esc(r.session.summary)}</p>` : ''}
    </div>
    ${r.newThemes.length ? `<fieldset class="pv-themes"><legend>New themes Gemini noticed</legend>
      ${r.newThemes.map((t, i) => `<label class="check"><input type="checkbox" id="nt-${i}" checked>
        <span><span class="pv-dots"><i style="background:${esc(displayColor(t.color))}"></i></span> ${esc(t.name)}<small>${esc(t.why || t.description)}</small></span></label>`).join('')}
    </fieldset>` : ''}
    <ul class="pv-thoughts">${r.thoughts.map(t => `<li>
      <span class="pv-dots">${(t.themes.length ? t.themes : ['?']).map(id => `<i style="background:${esc(displayColor(colorOf(id)))}"></i>`).join('')}</span>
      <span>${esc(t.title)}</span><span class="pv-kind">${esc(t.kind)}</span></li>`).join('')}</ul>
    <p class="hint">${esc(cap(count(r.thoughts.length, 'thought')))} and ${esc(count(r.links.length, 'connection'))}${toOld ? `, ${esc(numWord(toOld))} of them into thoughts already in your brain` : ''}.</p>
    ${r.warnings.length ? `<details><summary>${esc(cap(count(r.warnings.length, 'thing')))} got cleaned up</summary><ul class="hint">${r.warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul></details>` : ''}`;
}

function spawnPositions(sid, thoughtIds) {
  const pos = {};
  const hubs = brain.thoughts.filter(t => thoughtIds.includes(t.id))
    .map(t => nodeCache.get('theme:' + (t.themes || [])[0])).filter(n => n && n.x != null);
  const c = hubs.length
    ? hubs.reduce((a, n) => ({ x: a.x + n.x / hubs.length, y: a.y + n.y / hubs.length, z: a.z + n.z / hubs.length }), { x: 0, y: 0, z: 0 })
    : { x: 0, y: 0, z: 0 };
  const sp = { x: c.x + rand(40), y: c.y + rand(40), z: c.z + rand(40) };
  pos['session:' + sid] = sp;
  thoughtIds.forEach(id => { pos[id] = { x: sp.x + rand(5), y: sp.y + rand(5), z: sp.z + rand(5) }; });
  return pos;
}

function commit() {
  const r = ui.pending;
  if (!r) return;
  const now = new Date().toISOString();
  r.newThemes.forEach((t, i) => {
    if ($(`#nt-${i}`)?.checked) brain.themes.push({ id: t.id, name: t.name, color: t.color, description: t.description, core: false, createdAt: now });
  });
  const known = new Set(brain.themes.map(t => t.id));
  const sid = uid('s'), map = {};
  const fresh = r.thoughts.map(t => {
    const id = uid('t'); map[t.ref] = id;
    return {
      id, title: t.title, text: t.text, quote: t.quote, kind: t.kind, themes: t.themes.filter(x => known.has(x)),
      session: sid, source: 'shower', status: 'seed', actionable: t.actionable, createdAt: now,
    };
  });
  brain.thoughts.push(...fresh);
  const seen = new Set(brain.links.map(l => [l.source, l.target].sort().join('|')));
  r.links.forEach(l => {
    const a = map[l.from] || l.from, b = map[l.to] || l.to, k = [a, b].sort().join('|');
    if (a === b || seen.has(k)) return;
    seen.add(k);
    brain.links.push({ source: a, target: b, type: l.type, why: l.why, session: sid });
  });
  brain.sessions.push({
    id: sid, title: $('#in-title').value.trim() || r.session.title || 'Shower thoughts',
    date: $('#in-date').value || todayISO(), summary: r.session.summary, mood: r.session.mood,
    wildness: r.session.wildness, wildnessReason: r.session.wildnessReason, parsedBy: r.parsedBy,
    transcript: $('#in-keep').checked ? $('#in-transcript').value.trim() : '', createdAt: now,
  });
  save();
  const spawn = spawnPositions(sid, fresh.map(t => t.id));
  $('#ingest').close();
  resetIngest();
  renderAll(spawn);
  toast(`Added ${count(fresh.length, 'thought')} to your brain.`);
  setTimeout(() => selectNode('session:' + sid), 800);
}

function resetIngest() {
  ['#in-title', '#in-transcript', '#in-reply', '#in-prompt'].forEach(s => { $(s).value = ''; });
  $('#in-prompt').hidden = true;
  $('#in-date').value = todayISO();
  $('#in-preview').innerHTML = 'Your parsed session shows up here.';
  $('#in-preview').classList.add('hint');
  $('#parse-error').hidden = true;
  $('#manual').open = false;
  $('#commit-btn').disabled = true;
  ui.pending = null;
  setStep(1);
}

/* ---------- Settings, welcome, backups ---------- */
function openSettings() {
  $('#set-name').value = brain.name;
  ui.draftThemes = brain.themes.map(t => ({ ...t }));
  renderThemeRows();
  $('#settings').showModal();
}
function readThemeRows() {
  document.querySelectorAll('#theme-rows .theme-row').forEach(row => {
    const t = ui.draftThemes.find(x => x.id === row.dataset.id);
    if (!t) return;
    t.color = row.querySelector('.t-color').value;
    t.name = row.querySelector('.t-name').value.trim() || t.name;
    t.description = row.querySelector('.t-desc').value.trim();
    t.core = row.querySelector('.t-core').checked;
  });
}
function renderThemeRows() {
  const c = themeCounts();
  $('#theme-rows').innerHTML = ui.draftThemes.map(t => `<li class="theme-row" data-id="${esc(t.id)}">
    <input type="color" class="t-color" value="${esc(/^#[0-9a-f]{6}$/i.test(t.color) ? t.color : NEUTRAL)}" aria-label="Color for ${esc(t.name)}">
    <input class="t-name" value="${esc(t.name)}" aria-label="Theme name">
    <input class="t-desc" value="${esc(t.description || '')}" placeholder="What belongs here" aria-label="Description for ${esc(t.name)}">
    <label class="check"><input type="checkbox" class="t-core"${t.core ? ' checked' : ''}> Core</label>
    <button class="close" data-action="remove-theme" data-id="${esc(t.id)}" aria-label="Remove ${esc(t.name)}${c[t.id] ? ` (used by ${c[t.id]})` : ''}">×</button>
  </li>`).join('');
}
function addDraftTheme() {
  readThemeRows();
  const name = $('#new-theme').value.trim();
  if (!name) return;
  let id = slugify(name), i = 2;
  while (ui.draftThemes.some(t => t.id === id)) id = `${slugify(name)}-${i++}`;
  const used = new Set(ui.draftThemes.map(t => t.color.toLowerCase()));
  const color = PALETTE.find(c => !used.has(c.toLowerCase())) || hslHex(Math.floor(Math.random() * 360), 70, 74);
  ui.draftThemes.push({ id, name, color, description: '', core: true, createdAt: new Date().toISOString() });
  $('#new-theme').value = '';
  renderThemeRows();
}
function saveSettings() {
  readThemeRows();
  const ids = new Set(ui.draftThemes.map(t => t.id));
  brain.name = $('#set-name').value.trim() || brain.name;
  brain.themes = ui.draftThemes;
  brain.thoughts.forEach(t => { t.themes = (t.themes || []).filter(id => ids.has(id)); });
  save();
  $('#settings').close();
  if (ui.focus?.type === 'theme' && !ids.has(ui.focus.id)) { ui.focus = null; ui.selected = null; }
  renderAll();
  toast('Changes saved.');
}

function openWelcome() {
  ui.welcomeThemes = STARTER_THEMES.map(t => ({ ...t }));
  renderWelcomeThemes();
  $('#welcome').showModal();
}
function renderWelcomeThemes() {
  $('#w-themes').innerHTML = ui.welcomeThemes.map((t, i) => `<span class="chip-edit">${esc(t.name)}
    <button data-action="welcome-remove" data-id="${i}" aria-label="Remove ${esc(t.name)}">×</button></span>`).join('');
}
function welcomeAdd() {
  const name = $('#w-new').value.trim();
  if (name && !ui.welcomeThemes.some(t => t.name.toLowerCase() === name.toLowerCase())) {
    let tid = slugify(name), i = 2;
    while (ui.welcomeThemes.some(t => t.id === tid)) tid = `${slugify(name)}-${i++}`;
    ui.welcomeThemes.push({ id: tid, name, description: '' });
    renderWelcomeThemes();
  }
  $('#w-new').value = ''; $('#w-new').focus();
}
function createBrain() {
  if (!ui.welcomeThemes.length) { toast('Add at least one theme to start.'); return; }
  const now = new Date().toISOString();
  brain = {
    schema: 1, name: $('#w-name').value.trim() || 'My brain', createdAt: now,
    themes: ui.welcomeThemes.map((t, i) => ({ ...t, color: PALETTE[i % PALETTE.length], core: true, createdAt: now })),
    sessions: [], thoughts: [], links: [],
  };
  save();
  $('#welcome').close();
  renderAll();
  if (!gemini.settings.key) setTimeout(openGemini, 350);
}

function exportBrain() {
  if (!brain) return;
  // Only the brain goes in the file; the Gemini key is stored separately and stays out.
  const blob = new Blob([JSON.stringify(brain, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `digital-brain-${slugify(brain.name)}-${todayISO()}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  toast('Backup saved.');
}
async function importBrain(file) {
  try {
    const next = normalizeBrain(JSON.parse(await file.text()));
    if (brain && !confirm(`Replace "${brain.name}" with "${next.name}"? Your current brain in this browser will be overwritten.`)) return;
    brain = next;
    nodeCache.clear(); objById.clear();
    ui.focus = null; ui.selected = null;
    save();
    ['#welcome', '#settings'].forEach(s => { if ($(s).open) $(s).close(); });
    renderAll();
    toast('Backup loaded.');
  } catch (e) {
    toast(e.message || "That file couldn't be read.");
  }
}
function resetBrain() {
  if (!confirm(`Delete "${brain.name}" from this browser? Save a backup first if you might want it back.`)) return;
  localStorage.removeItem(STORE_KEY);
  window.BrainImport?.clearJob();
  brain = null; ui.focus = null; ui.selected = null;
  nodeCache.clear(); objById.clear();
  if (Graph) Graph.graphData({ nodes: [], links: [] });
  $('#settings').close();
  renderDetail();
  $('#legend').innerHTML = ''; $('#session-list').innerHTML = '';
  $('#brain-name').textContent = 'Digital brain'; $('#brain-stats').textContent = '';
  openWelcome();
}

function deleteThought(id) {
  const t = thoughtById(id);
  if (!t || !confirm(`Delete "${t.title}"?`)) return;
  brain.thoughts = brain.thoughts.filter(x => x.id !== id);
  brain.links = brain.links.filter(l => l.source !== id && l.target !== id);
  save();
  ui.selected = null; ui.focus = null;
  renderAll();
}
function deleteSession(id) {
  const s = sessionById(id);
  if (!s || !confirm(`Delete "${s.title}" and its thoughts?`)) return;
  const gone = new Set(brain.thoughts.filter(t => t.session === id).map(t => t.id));
  brain.thoughts = brain.thoughts.filter(t => !gone.has(t.id));
  brain.links = brain.links.filter(l => !gone.has(l.source) && !gone.has(l.target));
  brain.sessions = brain.sessions.filter(x => x.id !== id);
  save();
  ui.selected = null; ui.focus = null;
  renderAll();
}

/* ---------- Events ---------- */
const actions = {
  'open-ingest': () => {
    if (!brain) return;
    if (!$('#in-date').value) $('#in-date').value = todayISO();
    $('#ingest').showModal();
  },
  'open-gemini': openGemini,
  'open-import': () => (window.BrainImport ? window.BrainImport.open() : toast("The importer didn't load. Reload the page.")),
  'open-settings': () => { if (brain) openSettings(); },
  'close-dialog': b => b.closest('dialog').close(),
  'export': exportBrain,
  'import': () => $('#file').click(),
  'toggle-layers': () => toggleLayers(),
  'clear-focus': clearAll,
  'select': b => selectNode(b.dataset.id),
  'close-detail': () => { ui.selected = null; renderDetail(); applyFocus(); },
  'delete-thought': b => deleteThought(b.dataset.id),
  'delete-session': b => deleteSession(b.dataset.id),
  'use-sample': () => { $('#in-transcript').value = SAMPLE_TRANSCRIPT; setStep(2); },
  'parse': parseWithGemini,
  'copy-prompt': copyPrompt,
  'preview': previewManual,
  'commit': commit,
  'toggle-key': b => {
    const input = $('#gm-key'), show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    b.textContent = show ? 'Hide' : 'Show';
    b.setAttribute('aria-pressed', String(show));
  },
  'gemini-test': saveAndTestGemini,
  'gemini-forget': forgetGemini,
  'copy-report': async () => {
    if (!gemini.lastReport) return;
    const ok = await copyText(JSON.stringify(gemini.lastReport, null, 2));
    toast(ok ? 'Test report copied. It never includes your key.' : "This browser blocked copying.");
  },
  'add-theme': addDraftTheme,
  'remove-theme': b => {
    readThemeRows();
    ui.draftThemes = ui.draftThemes.filter(t => t.id !== b.dataset.id);
    renderThemeRows();
  },
  'save-settings': saveSettings,
  'reset-brain': resetBrain,
  'welcome-add': welcomeAdd,
  'welcome-remove': b => { ui.welcomeThemes.splice(Number(b.dataset.id), 1); renderWelcomeThemes(); },
  'create-brain': createBrain,
  // A failed module import is remembered until the page reloads, so retrying means reloading. Your brain is saved in the browser.
  'retry-3d': () => location.reload(),
  'copy-3d': async () => {
    const ok = await copyText(JSON.stringify(gfx.details, null, 2));
    toast(ok ? 'Details copied.' : 'This browser blocked copying.');
  },
};

document.addEventListener('click', e => {
  const b = e.target.closest('[data-action]');
  if (!b || b.tagName === 'SELECT') return;
  const fn = actions[b.dataset.action];
  if (fn) fn(b, e);
});

document.addEventListener('change', e => {
  const el = e.target;
  if (el.matches('[data-action="set-status"]')) {
    const t = thoughtById(el.dataset.id);
    if (t) { t.status = el.value; save(); toast(`Marked as ${el.options[el.selectedIndex].text.toLowerCase()}.`); }
  } else if (el.id === 'show-sessions') {
    ui.showSessions = el.checked; applyFocus();
  } else if (el.id === 'file' && el.files[0]) {
    importBrain(el.files[0]); el.value = '';
  }
});

$('#in-transcript').addEventListener('input', e => { if (e.target.value.trim().length >= 20) setStep(2); });
$('#new-theme').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addDraftTheme(); } });
$('#w-new').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); welcomeAdd(); } });
$('#gm-key').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); saveAndTestGemini(); } });
$('#welcome').addEventListener('cancel', e => { if (!brain) e.preventDefault(); });

let searchTimer;
$('#search').addEventListener('input', e => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    const q = e.target.value.trim(), note = $('#search-note');
    if (!brain) return;
    if (q.length < 2) { note.hidden = true; if (ui.focus?.type === 'search') setFocus(null); return; }
    setFocus('search', q);
    const n = [...ui.focus.set].filter(id => thoughtById(id)).length;
    note.textContent = n ? cap(`${count(n, 'thought')} match${n === 1 ? 'es' : ''}`) : 'No thoughts match yet.';
    note.hidden = false;
  }, 220);
});

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !document.querySelector('dialog[open]') && (ui.selected || ui.focus)) clearAll();
});

addEventListener('resize', () => {
  if (!Graph) return;
  Graph.width(innerWidth).height(innerHeight);
  bloomPass?.setSize(innerWidth, innerHeight);
});
darkMQ.addEventListener('change', () => { applyScheme(); renderLegend(); renderDetail(); });

function spawnNearThemes(thoughts) {
  const pos = {};
  thoughts.forEach(t => {
    const hub = nodeCache.get('theme:' + (t.themes || [])[0]);
    const c = hub && hub.x != null ? hub : { x: 0, y: 0, z: 0 };
    pos[t.id] = { x: c.x + rand(22), y: c.y + rand(22), z: c.z + rand(22) };
  });
  return pos;
}

// Shared with import.js, which is loaded after this file.
window.BrainApp = {
  $, esc, trunc, toast, count, cap, numWord, uid, clamp, copyText,
  KINDS, LINK_TYPES, MODELS, SOURCE_LABELS, PALETTE,
  get brain() { return brain; }, get gemini() { return gemini; },
  themeById, themeColor, displayColor, freeColor,
  save, renderAll, spawnNearThemes, openGemini, geminiGenerate, parseJsonText, normalizeResult,
};

/* ---------- Boot ---------- */
brain = load();
$('#in-date').value = todayISO();
fillModelSelect();
renderGeminiStatus();
if (brain) renderAll(); else openWelcome();
initGraph();
})();
