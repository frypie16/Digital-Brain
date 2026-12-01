/* Digital brain: notes importer.
   1. Read an exported notes folder (or .zip). Nothing is sent anywhere yet.
   2. Filter: untick notes you don't want in the brain (math, scratch, anything private).
   3. Parse the selected notes with Gemini in batches. Progress is saved in this browser
      (IndexedDB), so you can pause, close the tab, and resume later.
   Uses helpers that app.js exposes on window.BrainApp. */
(() => {
'use strict';
const App = window.BrainApp;
if (!App) return;
const { $, esc, trunc, toast, count, cap, numWord, uid } = App;

/* ---------- Config ---------- */
const FAST = typeof window.__IMPORT_FAST__ === 'number' ? window.__IMPORT_FAST__ : 1; // tests shrink every wait
const BATCH_SIZE = 15, BATCH_CHARS = 30000, NOTE_CHARS = 2000, STORE_CHARS = 6000, INDEX_CAP = 300;
const PACE_MS = 3500 * FAST;
const PREF_KEY = 'digital-brain:import-prefs';
const DEFAULT_WORDS = ['password', 'passcode', 'mot de passe', 'wachtwoord', 'iban', 'cvv', 'passport', 'ssn'];
const TEXT_EXT = /\.(txt|md|markdown)$/i;
const HIDDEN_PATH = /(^|\/)(\.[^/]*|__MACOSX)(\/|$)/;
const GENERIC_NAME = /^(notes?|text|content|index|untitled|new note|document|page)$/i;
const ALT_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];

// What Gemini fills in for each batch of notes (structured output).
const NOTES_SCHEMA = {
  type: 'object',
  properties: {
    notes: {
      type: 'array',
      description: 'One entry per note, in order, each exactly once',
      items: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: 'The note label from the prompt, such as n1' },
          keep: { type: 'boolean', description: 'False for scratch work with no lasting idea' },
          skip_reason: { type: 'string', description: 'Short reason if skipped, otherwise an empty string' },
          title: { type: 'string', description: 'At most 8 words; empty if skipped' },
          text: { type: 'string', description: '1 to 3 sentences in first person, in the writer\'s own voice; empty if skipped' },
          quote: { type: 'string', description: 'Short verbatim quote from the note, at most 20 words; empty if skipped' },
          kind: { type: 'string', enum: App.KINDS },
          themes: { type: 'array', maxItems: 3, items: { type: 'string' }, description: 'Theme ids, most relevant first; empty if skipped' },
          actionable: { type: 'boolean' },
        },
        required: ['ref', 'keep', 'skip_reason', 'title', 'text', 'quote', 'kind', 'themes', 'actionable'],
      },
    },
    new_themes: {
      type: 'array', maxItems: 3,
      description: 'Only when at least three notes orbit an area the theme list does not cover. Usually empty.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' }, why: { type: 'string' },
        },
        required: ['id', 'name', 'description', 'why'],
      },
    },
    links: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          from: { type: 'string', description: 'A note label from this batch' },
          to: { type: 'string', description: 'Another note label from this batch, or an existing thought id' },
          type: { type: 'string', enum: App.LINK_TYPES },
          why: { type: 'string' },
        },
        required: ['from', 'to', 'type', 'why'],
      },
    },
  },
  required: ['notes', 'new_themes', 'links'],
};

/* ---------- State ---------- */
const st = { stage: 'start', source: 'apple-notes', scan: null, scanning: null, error: '', filter: '', view: 'all', loading: false, loaded: false };
const run = { active: false, paused: false, current: null, wake: null, ticker: null };
const persist = { ok: true };
let job = null; // { id, source, createdAt, settings, notes: [...] }

const prefs = (() => {
  try { return { minChars: 30, words: DEFAULT_WORDS.join(', '), review: true, ...JSON.parse(localStorage.getItem(PREF_KEY) || '{}') }; }
  catch { return { minChars: 30, words: DEFAULT_WORDS.join(', '), review: true }; }
})();
const savePrefs = () => { try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch {} };

/* ---------- IndexedDB (saves progress and the notes still to parse) ---------- */
let dbp = null;
const idb = () => dbp ||= new Promise((resolve, reject) => {
  const r = indexedDB.open('digital-brain', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('meta'); r.result.createObjectStore('notes', { keyPath: 'key' }); };
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
const reqP = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const txDone = (t, fn) => new Promise((res, rej) => { fn(t); t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); });
async function metaGet(k) { const d = await idb(); return reqP(d.transaction('meta').objectStore('meta').get(k)); }
async function metaPut(k, v) { const d = await idb(); return txDone(d.transaction('meta', 'readwrite'), t => t.objectStore('meta').put(v, k)); }
async function notesAll() { const d = await idb(); return reqP(d.transaction('notes').objectStore('notes').getAll()); }
async function notesPut(list) { const d = await idb(); return txDone(d.transaction('notes', 'readwrite'), t => { const s = t.objectStore('notes'); list.forEach(n => s.put(n)); }); }
async function storeClear() { const d = await idb(); return txDone(d.transaction(['meta', 'notes'], 'readwrite'), t => { t.objectStore('meta').clear(); t.objectStore('notes').clear(); }); }
idb().catch(() => { persist.ok = false; });

const jobMeta = () => ({ id: job.id, source: job.source, createdAt: job.createdAt, settings: job.settings });
async function saveMeta() { if (persist.ok) try { await metaPut('job', jobMeta()); } catch { persist.ok = false; } }
async function saveNotes(list) { if (persist.ok) try { await notesPut(list); } catch { persist.ok = false; } }
async function loadJob() {
  try {
    const meta = await metaGet('job');
    if (!meta) return;
    const notes = (await notesAll()).filter(n => n.jobId === meta.id).sort((a, b) => a.order - b.order);
    job = { ...meta, notes };
  } catch { persist.ok = false; }
}
async function clearJob() { job = null; run.active = false; run.paused = false; run.current = null; stopTicker(); try { await storeClear(); } catch {} }

const tally = j => {
  const t = { total: j.notes.length, pending: 0, done: 0, skipped: 0, failed: 0 };
  j.notes.forEach(n => { t[n.status] = (t[n.status] || 0) + 1; });
  return t;
};

/* ---------- Reading files ---------- */
async function decodeBytes(buf) {
  const u = new Uint8Array(buf);
  if (u[0] === 0xFF && u[1] === 0xFE) return new TextDecoder('utf-16le').decode(u.subarray(2));
  if (u[0] === 0xFE && u[1] === 0xFF) return new TextDecoder('utf-16be').decode(u.subarray(2));
  return new TextDecoder('utf-8').decode(u[0] === 0xEF && u[1] === 0xBB && u[2] === 0xBF ? u.subarray(3) : u);
}
const cleanText = raw => String(raw).replace(/\uFEFF/g, '').replace(/\uFFFC/g, '').replace(/\r\n?/g, '\n')
  .replace(/[\u2028\u2029]/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

function collectFromFolder(files) {
  const items = []; let ignored = 0;
  for (const f of files) {
    const path = f.webkitRelativePath || f.name;
    if (HIDDEN_PATH.test(path)) continue;
    if (!TEXT_EXT.test(f.name)) { ignored++; continue; }
    items.push({ path, read: async () => decodeBytes(await f.arrayBuffer()) });
  }
  return { items, ignored };
}

async function collectFromZip(file) {
  const buf = await file.arrayBuffer(), dv = new DataView(buf), u8 = new Uint8Array(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("That doesn't look like a zip file.");
  const total = dv.getUint16(eocd + 10, true), cdOff = dv.getUint32(eocd + 16, true);
  if (total === 0xFFFF || cdOff === 0xFFFFFFFF) throw new Error('This zip is too big for the browser to open. Unzip it first and choose the folder instead.');
  const items = []; let ignored = 0, p = cdOff;
  for (let i = 0; i < total; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), elen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true), lho = dv.getUint32(p + 42, true);
    const name = new TextDecoder('utf-8').decode(u8.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + elen + clen;
    if (name.endsWith('/') || HIDDEN_PATH.test(name)) continue;
    if (!TEXT_EXT.test(name)) { ignored++; continue; }
    items.push({
      path: name,
      read: async () => {
        const ln = dv.getUint16(lho + 26, true), le = dv.getUint16(lho + 28, true);
        const data = new Uint8Array(buf, lho + 30 + ln + le, csize);
        if (method === 0) return decodeBytes(data);
        if (method !== 8) throw new Error('This zip uses a compression the browser cannot read. Unzip it and choose the folder instead.');
        const out = await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer();
        return decodeBytes(out);
      },
    });
  }
  return { items, ignored };
}

function deriveTitle(path, text) {
  const parts = path.split('/').filter(Boolean);
  const file = (parts.pop() || '').replace(/\.(txt|md|markdown)$/i, '');
  const folder = parts.pop() || '';
  const first = (text.split('\n').find(l => l.trim()) || '').replace(/^#+\s*/, '');
  const clean = s => String(s).replace(/\s+[0-9a-f]{32}$/i, '').replace(/_+/g, ' ').trim(); // Notion adds an ID to names
  for (const c of [file, folder, first]) {
    const t = clean(c);
    if (t && !GENERIC_NAME.test(t) && !/^[0-9a-f-]{8,}$/i.test(t) && !/^\d+$/.test(t)) return trunc(t, 90);
  }
  return 'Untitled note';
}
function fnv(s) { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(36); }
function looksNumeric(t) {
  if (t.length < 15) return false;
  const letters = (t.match(/\p{L}/gu) || []).length;
  const digits = (t.match(/\d/g) || []).length, syms = (t.match(/[=+\-*/^()<>%√∑∫π]/g) || []).length;
  return letters / t.length < 0.45 || (digits + syms) / t.length > 0.3;
}
const parseWords = s => String(s).split(/[,\n]/).map(w => w.trim().toLowerCase()).filter(Boolean);

function computeFlags(row, existing) {
  const f = [];
  if (row.copyOf) f.push(['copy', 'Same text as another note']);
  if (existing.has(row.key)) f.push(['dup', 'Already in your brain']);
  if (row.chars < prefs.minChars) f.push(['short', 'Very short']);
  if (looksNumeric(row.text)) f.push(['num', 'Mostly numbers']);
  const hit = parseWords(prefs.words).find(w => row.hay.includes(w));
  if (hit) f.push(['word', `Contains "${hit}"`]);
  return f;
}
const existingKeys = () => new Set(App.brain.thoughts.map(t => t.sourceKey).filter(Boolean));

async function scanItems(items, onProgress) {
  const existing = existingKeys(), rows = [], seen = new Map();
  let empty = 0, done = 0;
  const readOne = async it => {
    let text = '';
    try { text = cleanText(await it.read()); } catch { text = ''; }
    done++; if (done % 10 === 0 || done === items.length) onProgress(done, items.length);
    return { it, text };
  };
  const results = [];
  for (let i = 0; i < items.length; i += 16) results.push(...await Promise.all(items.slice(i, i + 16).map(readOne)));
  results.sort((a, b) => a.it.path.localeCompare(b.it.path));
  for (const { it, text } of results) {
    if (!text) { empty++; continue; }
    const title = deriveTitle(it.path, text);
    const baseKey = `${st.source}:${fnv(text)}-${text.length}`;
    const key = seen.has(baseKey) ? `${baseKey}~${fnv(it.path)}` : baseKey; // a copy needs its own storage key
    const row = { key, path: it.path, folder: it.path.split('/').slice(0, -1).slice(-2).join(' / '), title, text, chars: text.length, hay: (title + ' ' + text).toLowerCase(), manual: false };
    if (seen.has(baseKey)) row.copyOf = seen.get(baseKey); else seen.set(baseKey, it.path);
    row.flags = computeFlags(row, existing);
    row.checked = !row.flags.length;
    rows.push(row);
  }
  return { rows, empty };
}

/* ---------- Batches and prompt ---------- */
function nextBatch() {
  const out = []; let chars = 0;
  for (const n of job.notes) {
    if (n.status !== 'pending') continue;
    const c = Math.min(n.chars, NOTE_CHARS) + 40;
    if (out.length && (out.length >= job.settings.batchSize || chars + c > BATCH_CHARS)) break;
    out.push(n); chars += c;
  }
  return out;
}
function estimateBatches(rows) {
  let batches = 0, n = 0, chars = 0;
  for (const r of rows) {
    const c = Math.min(r.chars, NOTE_CHARS) + 40;
    if (n && (n >= BATCH_SIZE || chars + c > BATCH_CHARS)) { batches++; n = 0; chars = 0; }
    n++; chars += c;
  }
  return n ? batches + 1 : batches;
}

function buildNotesPrompt(batch, { manual = false } = {}) {
  const B = App.brain;
  const themes = B.themes.map(t => `- ${t.id}: ${t.name}${t.description ? ` (${t.description})` : ''}`).join('\n');
  const recent = B.thoughts.slice(-INDEX_CAP);
  const index = recent.length ? recent.map(t => `${t.id} | ${trunc(t.title, 70)} | ${(t.themes || []).join(', ')}`).join('\n') : '(none yet)';
  const notes = batch.map((n, i) => `[n${i + 1}] ${n.title}\n"""\n${n.text.length > NOTE_CHARS ? n.text.slice(0, NOTE_CHARS) + '\n[note continues, trimmed]' : n.text}\n"""`).join('\n\n');
  const shape = manual ? `

Reply with ONLY valid JSON: no prose, no code fences. Use exactly this shape:
{
  "notes": [ { "ref": "n1", "keep": true, "skip_reason": "", "title": "...", "text": "...", "quote": "...", "kind": "${App.KINDS.join(' | ')}", "themes": ["theme-id"], "actionable": true } ],
  "new_themes": [ { "id": "kebab-case-id", "name": "Name", "description": "what belongs here", "why": "why this deserves a theme" } ],
  "links": [ { "from": "n1", "to": "n2 or an existing id like t-abc123", "type": "${App.LINK_TYPES.join(' | ')}", "why": "short reason" } ]
}` : '';
  return `You are helping me build my "digital brain", a personal knowledge graph of my ideas. Below are notes exported from my notes app. Decide for EACH note whether it belongs in the graph, and turn the ones that do into thoughts.

What to do
1. Keep notes that hold my ideas, creative projects, goals, plans for things I want to make or do, questions I'm wondering about, observations, or feelings. Skip scratch notes with no lasting idea: math or calculations, shopping or packing lists, passwords, phone numbers or addresses, meeting logistics, text copied from elsewhere. When unsure, keep it.
2. For each kept note write one thought in first person, in my voice: a short title (max 8 words) and 1 to 3 sentences that capture the idea, not a description of the note. Add a short verbatim quote (max 20 words) from the note. If the note is in another language, keep the quote in that language.
3. Give each kept note 1 to 3 themes from my theme list, most relevant first. Propose a new theme (max 3) only when at least three notes in this batch clearly orbit an area my list doesn't cover.
4. Link notes that genuinely connect: to each other, and to my existing thoughts listed below. Use "builds-on" (develops an earlier idea), "answers" (resolves a question), "contrasts" (pulls the other way), or "related". Don't link notes just because they share a theme.
5. Include every note exactly once in "notes", in order. For a skipped note set keep to false, give a short skip_reason, and leave the other fields empty.

My themes (id: name)
${themes}

My existing thoughts (id | title | themes)
${index}

Notes
${notes}${shape}`;
}

/* ---------- Result handling ---------- */
function toResult(raw, batch) {
  if (!raw || typeof raw !== 'object') throw new Error("The reply wasn't a JSON object.");
  const byRef = new Map(batch.map((n, i) => [`n${i + 1}`, n]));
  const kept = [], skipped = [], seen = new Set();
  for (const e of Array.isArray(raw.notes) ? raw.notes : []) {
    const ref = String(e && e.ref), note = byRef.get(ref);
    if (!note || seen.has(ref)) continue;
    seen.add(ref);
    if (e.keep === false || !(e.title || e.text)) skipped.push({ note, reason: String(e.skip_reason || '').trim() || 'Not a lasting idea' });
    else kept.push({ ...e, ref });
  }
  const missing = batch.filter((n, i) => !seen.has(`n${i + 1}`));
  const r = App.normalizeResult({ thoughts: kept, new_themes: raw.new_themes, links: raw.links, session: {} }, { allowEmpty: true });
  const used = [];
  r.newThemes.forEach(t => { t.color = App.freeColor(used); used.push(t.color); });
  r.thoughts.forEach(t => { t.note = byRef.get(t.ref); });
  const noTheme = r.thoughts.filter(t => !t.themes.length).length;
  if (noTheme) r.warnings.push(`${count(noTheme, 'thought')} didn't match any theme and will float on their own.`);
  return { ...r, skipped, missing };
}

function commitResult(res, picks, themeOk) {
  const B = App.brain, now = new Date().toISOString(), changed = [];
  res.newThemes.forEach((t, i) => {
    if (themeOk[i]) B.themes.push({ id: t.id, name: t.name, color: t.color, description: t.description, core: false, createdAt: now });
  });
  const known = new Set(B.themes.map(t => t.id)), map = {}, fresh = [];
  res.thoughts.forEach(t => {
    if (!picks.has(t.ref)) { t.note.status = 'skipped'; t.note.reason = 'Left out by you'; changed.push(t.note); return; }
    const id = uid('t'); map[t.ref] = id;
    const th = {
      id, title: t.title, text: t.text, quote: t.quote, kind: t.kind, themes: t.themes.filter(x => known.has(x)),
      session: null, source: job.source, sourceTitle: t.note.title, sourceKey: t.note.key, importId: job.id,
      status: 'seed', actionable: t.actionable, createdAt: now,
    };
    B.thoughts.push(th); fresh.push(th);
    t.note.status = 'done'; t.note.thoughtId = id; t.note.reason = ''; changed.push(t.note);
  });
  const seenLinks = new Set(B.links.map(l => [l.source, l.target].sort().join('|')));
  const existing = new Set(B.thoughts.map(t => t.id));
  res.links.forEach(l => {
    const a = map[l.from] || (existing.has(l.from) ? l.from : null), b = map[l.to] || (existing.has(l.to) ? l.to : null);
    if (!a || !b || a === b) return;
    const k = [a, b].sort().join('|');
    if (seenLinks.has(k)) return;
    seenLinks.add(k);
    B.links.push({ source: a, target: b, type: l.type, why: l.why, import: job.id });
  });
  res.skipped.forEach(s => { s.note.status = 'skipped'; s.note.reason = s.reason; changed.push(s.note); });
  res.missing.forEach(n => { n.status = 'failed'; n.reason = 'Gemini returned nothing for this note'; changed.push(n); });
  App.save();
  saveNotes(changed);
  App.renderAll(App.spawnNearThemes(fresh));
  return fresh.length;
}

/* ---------- Running the import ---------- */
function sleep(ms) {
  return new Promise(res => {
    const t = setTimeout(done, ms);
    function done() { clearTimeout(t); if (run.wake === done) run.wake = null; res(); }
    run.wake = done;
  });
}
const pausedError = () => Object.assign(new Error('paused'), { kind: 'paused' });

async function waitFor(cur, secs, reason) {
  cur.status = 'waiting'; cur.wait = { until: Date.now() + secs * 1000 * FAST, reason };
  render();
  await sleep(secs * 1000 * FAST);
  if (run.paused) throw pausedError();
  cur.status = 'parsing'; cur.wait = null;
  render();
}

async function generateWithRetry(prompt, cur) {
  const model0 = App.gemini.settings.model;
  let model, busy = 0, minute = 0, format = 0;
  for (;;) {
    try { return await App.geminiGenerate(prompt, NOTES_SCHEMA, { model, timeout: 150000 }); }
    catch (e) {
      if (e.kind === 'paused') throw e;
      if (e.kind === 'overloaded' || e.kind === 'timeout' || e.kind === 'network') {
        busy++;
        const limit = e.kind === 'network' ? 2 : 4;
        if (busy === 3 && !model && e.kind !== 'network') {
          model = ALT_MODELS.find(m => m !== model0);
          await waitFor(cur, 2, `Gemini is busy with ${model0}. Switching to ${model}.`); continue;
        }
        if (busy > limit) throw e;
        await waitFor(cur, [6, 15, 30, 45][busy - 1], e.kind === 'overloaded' ? 'Gemini is busy.' : 'No answer from Gemini.'); continue;
      }
      if (e.kind === 'quota' && !e.daily && e.retryAfter && e.retryAfter <= 90 && minute < 3) {
        minute++;
        await waitFor(cur, Math.ceil(e.retryAfter) + 2, 'Per-minute limit reached.'); continue;
      }
      if ((e.kind === 'format' || e.kind === 'empty') && format < 1) { format++; continue; }
      throw e;
    }
  }
}

async function processNext() {
  if (!job) return;
  run.active = true;
  if (run.paused) { run.active = false; run.current = null; stopTicker(); render(); return; }
  const batch = nextBatch();
  if (!batch.length) { run.active = false; run.current = null; stopTicker(); render(); return; }
  const done = job.notes.filter(n => n.status !== 'pending').length;
  run.current = { batch, status: 'parsing', startedAt: Date.now(), range: [done + 1, done + batch.length] };
  startTicker(); render();
  try {
    const raw = await generateWithRetry(buildNotesPrompt(batch), run.current);
    afterParse(raw);
  } catch (e) { onParseError(e); }
}

function afterParse(raw) {
  const cur = run.current;
  try { cur.res = toResult(raw, cur.batch); }
  catch (e) { return onParseError(e); }
  cur.status = 'review';
  if (job.settings.review) { stopTicker(); render(); return; }
  commitCurrent(null, null);
}

async function commitCurrent(picks, themeOk) {
  const cur = run.current, res = cur.res;
  const refs = picks || new Set(res.thoughts.map(t => t.ref));
  const accepted = themeOk || res.newThemes.map(() => true);
  const n = commitResult(res, refs, accepted);
  run.current = null;
  toast(`Added ${count(n, 'thought')} from ${count(cur.batch.length, 'note')}.`);
  render();
  if (run.pauseAfter) { run.pauseAfter = false; run.paused = true; }
  if (job.settings.review) return processNext();
  await sleep(PACE_MS);
  processNext();
}

function onParseError(e) {
  const cur = run.current;
  if (!cur) return;
  stopTicker();
  if (e.kind === 'paused') { run.active = false; run.current = null; render(); return; }
  if (e.kind === 'truncated' && cur.batch.length > 3) {
    job.settings.batchSize = Math.max(3, Math.floor(cur.batch.length / 2));
    saveMeta(); run.current = null; toast('That batch was too long. Retrying with fewer notes.');
    return processNext();
  }
  cur.status = 'error';
  cur.error = {
    kind: e.kind || 'other',
    message: e.kind === 'quota' && e.daily
      ? "You've used today's free Gemini quota for this model. Your progress is saved. Resume tomorrow (the daily quota resets at midnight Pacific time), switch to another model, or use the manual route."
      : e.message || 'Something went wrong.',
    detail: e.detail && e.kind === 'request' ? trunc(e.detail, 220) : '',
    needsKey: ['key', 'permission', 'model', 'nokey'].includes(e.kind),
  };
  run.active = false;
  render();
}

function startTicker() {
  if (run.ticker) return;
  run.ticker = setInterval(() => {
    const cur = run.current;
    if (!cur) return;
    const el = $('#imp-elapsed'), w = $('#imp-wait');
    if (el) el.textContent = `${Math.round((Date.now() - cur.startedAt) / 1000)} s`;
    if (w && cur.wait) w.textContent = `${Math.max(0, Math.ceil((cur.wait.until - Date.now()) / 1000))} s`;
  }, 500);
}
function stopTicker() { clearInterval(run.ticker); run.ticker = null; }

function pauseRun() { run.paused = true; run.pauseAfter = false; if (run.wake) run.wake(); render(); }
function resumeRun() { run.paused = false; processNext(); }

/* ---------- Rendering ---------- */
const num = n => (n < 10 ? numWord(n) : n.toLocaleString('en-US'));
const plural = (n, one, many) => `${num(n)} ${n === 1 ? one : many}`;
const dots = (ids, colorOf) => `<span class="pv-dots">${(ids.length ? ids : ['?']).map(id => `<i style="background:${esc(App.displayColor(colorOf(id)))}"></i>`).join('')}</span>`;

function render() {
  const el = $('#imp-body');
  if (!el) return;
  if (st.loading) { el.innerHTML = '<p class="hint">Loading…</p>'; return; }
  if (st.stage === 'review' && st.scan) return renderReview(el);
  if (st.stage === 'run' && job) return renderRun(el);
  renderStart(el);
}

function renderStart(el) {
  const t = job ? tally(job) : null;
  const unfinished = job && (t.pending > 0 || t.failed > 0);
  const resume = job ? `<div class="imp-card"><h3>${unfinished ? 'You have an unfinished import' : 'Your last import'}</h3>
      <p class="hint">${esc(App.SOURCE_LABELS[job.source] || 'Notes')}: ${esc(num(t.done))} of ${esc(num(t.total))} notes added${t.pending ? `, ${esc(num(t.pending))} still to go` : ''}.</p>
      <div class="row"><button class="btn primary" data-imp="open-run">${t.pending ? 'Resume import' : 'See results'}</button>
      <button class="btn" data-imp="discard">Discard saved progress</button></div></div>` : '';
  el.innerHTML = `${resume}
    <p class="lede">Bring in your notes archive. You choose what goes in before anything is sent to Gemini.</p>
    <label>Where are these notes from?
      <select id="imp-source" class="field">
        ${Object.entries(App.SOURCE_LABELS).map(([id, label]) => `<option value="${id}"${st.source === id ? ' selected' : ''}>${esc(id === 'other' ? 'Other notes app' : label)}</option>`).join('')}
      </select></label>
    <div class="row">
      <button class="btn primary" data-imp="choose-folder"${st.scanning ? ' disabled' : ''}>Choose notes folder</button>
      <button class="btn" data-imp="choose-zip"${st.scanning ? ' disabled' : ''}>Choose a .zip file</button>
    </div>
    <p class="hint">Pick the folder that holds all your note folders. The importer reads .txt and .md files and ignores images and attachments. Reading happens on your computer; nothing is sent yet.</p>
    ${st.scanning ? `<p class="working" role="status" id="imp-scan">Reading notes… ${esc(st.scanning.done)} of ${esc(st.scanning.total)}</p>` : ''}
    ${st.error ? `<p class="error" role="alert">${esc(st.error)}</p>` : ''}
    ${persist.ok ? '' : '<p class="hint">This browser can\'t save import progress, so keep this tab open until the import finishes.</p>'}`;
}

const rowHidden = r => (st.filter && !r.hay.includes(st.filter))
  || (st.view === 'flagged' && !r.flags.length) || (st.view === 'ticked' && !r.checked) || (st.view === 'unticked' && r.checked);
function applyVisibility() {
  document.querySelectorAll('#imp-list .imp-row').forEach(li => {
    const r = st.scan.rows.find(x => x.key === li.dataset.key);
    li.hidden = !!r && rowHidden(r);
  });
}
function rowHtml(r) {
  return `<li class="imp-row" data-key="${esc(r.key)}"${rowHidden(r) ? ' hidden' : ''}>
    <label class="imp-main"><input type="checkbox" data-imp-check="${esc(r.key)}"${r.checked ? ' checked' : ''}><span class="imp-title">${esc(r.title)}</span></label>
    <span class="imp-meta">${esc(r.chars.toLocaleString('en-US'))} characters</span>${r.folder ? `<span class="imp-meta">in ${esc(r.folder)}</span>` : ''}
    ${r.flags.map(([id, label]) => `<span class="tag ${esc(id)}">${esc(label)}</span>`).join('')}
    <p class="imp-prev">${esc(trunc(r.text.replace(/\s+/g, ' '), 170))}</p></li>`;
}
function summaryText() {
  const rows = st.scan.rows, sel = rows.filter(r => r.checked).length, flagged = rows.filter(r => r.flags.length).length;
  const b = estimateBatches(rows.filter(r => r.checked));
  return `${cap(count(rows.length, 'note'))} found, ${num(sel)} selected${flagged ? `, ${num(flagged)} flagged` : ''}. ${sel ? `That's about ${plural(b, 'batch', 'batches')} of up to ${BATCH_SIZE} notes.` : 'Tick the notes you want to bring in.'}`;
}

function renderReview(el) {
  const sc = st.scan;
  el.innerHTML = `
    <p class="lede">Untick anything you don't want in your brain. Only ticked notes are sent to Gemini.</p>
    <p class="hint" id="imp-summary" aria-live="polite">${esc(summaryText())}</p>
    ${sc.ignored || sc.empty ? `<p class="hint fine">${sc.ignored ? `${esc(cap(plural(sc.ignored, 'other file', 'other files')))} (images and attachments) ${sc.ignored === 1 ? 'was' : 'were'} ignored. ` : ''}${sc.empty ? `${esc(cap(plural(sc.empty, 'empty note was', 'empty notes were')))} left out.` : ''}</p>` : ''}
    <div class="imp-tools">
      <label class="grow"><span class="sr">Search notes</span><input id="imp-filter" type="search" placeholder="Search these notes" value="${esc(st.filter)}" autocomplete="off"></label>
      <label><span class="sr">Show</span><select id="imp-view" class="field">
        ${[['all', 'Show all notes'], ['flagged', 'Flagged only'], ['ticked', 'Ticked only'], ['unticked', 'Unticked only']].map(([v, l]) => `<option value="${v}"${st.view === v ? ' selected' : ''}>${l}</option>`).join('')}
      </select></label>
      <button class="btn small" data-imp="select-shown">Tick shown</button>
      <button class="btn small" data-imp="deselect-shown">Untick shown</button>
    </div>
    <details class="imp-rules">
      <summary>Filter rules</summary>
      <div class="imp-rules-body">
        <label>Flag notes shorter than this many characters<input id="imp-min" type="number" min="0" max="500" value="${esc(prefs.minChars)}"></label>
        <label>Flag notes containing these words (separate with commas)<textarea id="imp-words" rows="2" class="code">${esc(prefs.words)}</textarea></label>
        <div><button class="btn small" data-imp="apply-rules">Apply rules</button> <span class="hint fine">Notes you ticked or unticked yourself keep your choice.</span></div>
      </div>
    </details>
    <ul class="imp-list" id="imp-list">${sc.rows.map(rowHtml).join('')}</ul>
    <label class="check"><input type="checkbox" id="imp-review"${prefs.review ? ' checked' : ''}> Review each batch before it's added (recommended)</label>
    <p class="hint fine">Ticked notes go to Gemini in batches. On the free tier, Google may use what you send to improve its products.</p>
    <div class="row between"><button class="btn" data-imp="back">Back</button><button class="btn primary" data-imp="start">Start import</button></div>`;
}

function renderRun(el) {
  const t = tally(job), cur = run.current;
  const processed = t.total - t.pending, pct = t.total ? Math.round(processed / t.total * 100) : 0;
  let body = '';
  if (cur && cur.status === 'parsing') {
    body = `<div class="imp-card"><p class="working" role="status">Reading notes ${esc(cur.range[0])} to ${esc(cur.range[1])}… <span id="imp-elapsed">0 s</span></p>
      <p class="hint">Gemini is turning these into thoughts and linking them to your brain.</p>
      <div><button class="btn small" data-imp="pause">Pause after this batch</button></div></div>`;
  } else if (cur && cur.status === 'waiting') {
    body = `<div class="imp-card"><p class="working" role="status">${esc(cur.wait.reason)} Trying again in <span id="imp-wait">${Math.max(0, Math.ceil((cur.wait.until - Date.now()) / 1000))} s</span>.</p>
      <div><button class="btn small" data-imp="pause">Pause</button></div></div>`;
  } else if (cur && cur.status === 'review') {
    body = reviewBatchHtml(cur);
  } else if (cur && cur.status === 'error') {
    body = errorHtml(cur);
  } else if (run.active) {
    body = '<div class="imp-card"><p class="working" role="status">Next batch coming up…</p><div><button class="btn small" data-imp="pause">Pause</button></div></div>';
  } else if (t.pending > 0) {
    body = `<div class="imp-card"><h3>${run.paused ? 'Import paused' : 'Ready to continue'}</h3>
      <p class="hint">${esc(cap(num(t.pending)))} ${t.pending === 1 ? 'note is' : 'notes are'} still to go. Progress is saved in this browser.</p>
      <div class="row"><button class="btn primary" data-imp="resume">Resume import</button></div></div>`;
  } else {
    body = summaryHtml(t);
  }
  el.innerHTML = `<div class="imp-progress">
      <div class="bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="Import progress"><i style="width:${pct}%"></i></div>
      <p class="hint">${esc(cap(num(processed)))} of ${esc(t.total.toLocaleString('en-US'))} notes processed: ${esc(num(t.done))} added, ${esc(num(t.skipped))} skipped, ${esc(num(t.failed))} failed.</p></div>
    ${body}
    ${persist.ok ? '' : '<p class="hint">This browser can\'t save import progress, so keep this tab open until the import finishes.</p>'}`;
}

function reviewBatchHtml(cur) {
  const r = cur.res, colorOf = id => (r.newThemes.find(t => t.id === id)?.color) || App.themeColor(id);
  return `<div class="imp-card"><h3>Review notes ${esc(cur.range[0])} to ${esc(cur.range[1])}</h3>
    <p class="hint">Untick anything you don't want in your brain.</p>
    ${r.newThemes.length ? `<fieldset class="pv-themes"><legend>New themes Gemini noticed</legend>${r.newThemes.map((t, i) => `<label class="check"><input type="checkbox" data-imp-theme="${i}" checked>
      <span><span class="pv-dots"><i style="background:${esc(App.displayColor(t.color))}"></i></span> ${esc(t.name)}<small>${esc(t.why || t.description)}</small></span></label>`).join('')}</fieldset>` : ''}
    <ul class="imp-thoughts">${r.thoughts.map(t => `<li><label class="check"><input type="checkbox" data-imp-pick="${esc(t.ref)}" checked>
      <span>${dots(t.themes, colorOf)} <b>${esc(t.title)}</b> <small>${esc(t.kind)}, from "${esc(trunc(t.note.title, 50))}"</small><span class="imp-text">${esc(t.text)}</span></span></label></li>`).join('')}</ul>
    ${r.skipped.length ? `<details><summary>${esc(cap(count(r.skipped.length, 'note')))} Gemini skipped</summary><ul class="hint tech">${r.skipped.map(s => `<li><b>${esc(trunc(s.note.title, 60))}:</b> ${esc(s.reason)}</li>`).join('')}</ul></details>` : ''}
    ${r.missing.length ? `<p class="hint">${esc(cap(count(r.missing.length, 'note')))} came back empty and will show up as failed, so you can retry them later.</p>` : ''}
    ${r.warnings.length ? `<details><summary>${esc(cap(count(r.warnings.length, 'thing')))} got cleaned up</summary><ul class="hint tech">${r.warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul></details>` : ''}
    <div class="row"><button class="btn primary" data-imp="add-batch">Add batch and continue</button>
      <button class="btn" data-imp="add-batch-pause">Add batch, then pause</button></div></div>`;
}

function errorHtml(cur) {
  const e = cur.error;
  return `<div class="imp-card"><h3>This batch didn't go through</h3>
    <p class="error" role="alert">${esc(e.message)}${e.detail ? ` Gemini says: ${esc(e.detail)}` : ''}</p>
    <div class="row">${e.needsKey ? '<button class="btn primary" data-imp="connect">Open Gemini settings</button>' : '<button class="btn primary" data-imp="retry-batch">Try again</button>'}
      ${!e.needsKey && e.kind === 'quota' ? '<button class="btn" data-imp="connect">Switch model</button>' : ''}
      <button class="btn" data-imp="pause-close">Pause and close</button></div>
    <details><summary>Parse this batch manually</summary><div class="manual-body">
      <p class="hint">Copy the prompt into any AI chat, then paste its whole reply here.</p>
      <div><button class="btn" data-imp="copy-manual">Copy prompt</button></div>
      <textarea id="imp-manual-prompt" class="code" rows="4" readonly aria-label="Prompt to copy" hidden></textarea>
      <textarea id="imp-manual-reply" class="code" rows="5" aria-label="AI reply" placeholder='The reply starts with {"notes": …'></textarea>
      <div><button class="btn" data-imp="use-manual">Use this reply</button></div></div></details></div>`;
}

function summaryHtml(t) {
  const skipped = job.notes.filter(n => n.status === 'skipped'), failed = job.notes.filter(n => n.status === 'failed');
  return `<div class="imp-card"><h3>Import finished</h3>
    <p class="hint">${esc(cap(num(t.done)))} ${t.done === 1 ? 'note became a thought' : 'notes became thoughts'} in your brain${t.skipped ? `, and ${esc(num(t.skipped))} ${t.skipped === 1 ? 'was' : 'were'} skipped` : ''}.${t.failed ? ` ${esc(cap(num(t.failed)))} failed.` : ''}</p>
    ${skipped.length ? `<details><summary>${esc(cap(count(skipped.length, 'skipped note')))}</summary><ul class="hint tech">${skipped.map(n => `<li><b>${esc(trunc(n.title, 60))}:</b> ${esc(n.reason || 'Skipped')}</li>`).join('')}</ul></details>` : ''}
    ${failed.length ? `<details open><summary>${esc(cap(count(failed.length, 'failed note')))}</summary><ul class="hint tech">${failed.map(n => `<li><b>${esc(trunc(n.title, 60))}:</b> ${esc(n.reason || 'Failed')}</li>`).join('')}</ul></details>` : ''}
    <p class="hint fine">A copy of the notes you imported stays in this browser until you click Finish.</p>
    <div class="row">${failed.length ? `<button class="btn primary" data-imp="retry-failed">Retry ${esc(num(failed.length))} failed</button>` : ''}
      <button class="btn${failed.length ? '' : ' primary'}" data-imp="finish">Finish</button>
      <button class="btn danger" data-imp="undo">Remove this import from my brain</button></div></div>`;
}

/* ---------- Actions ---------- */
async function open() {
  if (!App.brain) { toast('Create your brain first.'); return; }
  const dlg = $('#import');
  if (!dlg.open) dlg.showModal();
  if (!st.loaded) { st.loading = true; render(); await loadJob(); st.loading = false; st.loaded = true; }
  if (job && (run.current || run.active || run.paused) && st.stage !== 'review') st.stage = 'run';
  else if (st.stage === 'run' && !job) st.stage = 'start';
  render();
}

function closeDialog() {
  const dlg = $('#import');
  if (dlg.open) dlg.close();
}
function onClosed() {
  const cur = run.current;
  if (run.active && (!cur || cur.status === 'parsing' || cur.status === 'waiting')) { run.paused = true; if (run.wake) run.wake(); toast('Import will pause after this batch. Resume anytime from Import notes.'); }
}

async function startScan(getCollected) {
  if (job && tally(job).pending > 0 && !confirm('You have an unfinished import. Starting a new one discards its saved progress. Thoughts already added stay in your brain. Continue?')) return;
  st.error = ''; st.scanning = { done: 0, total: 0 }; render();
  try {
    const col = await getCollected();
    st.scanning.total = col.items.length; render();
    const { rows, empty } = await scanItems(col.items, (done, total) => {
      st.scanning.done = done; const el = $('#imp-scan');
      if (el) el.textContent = `Reading notes… ${done} of ${total}`;
    });
    if (!rows.length) st.error = col.items.length ? 'Those files were all empty.' : 'No .txt or .md notes found there. Try choosing the folder one level up.';
    else { st.scan = { rows, ignored: col.ignored, empty }; st.stage = 'review'; st.filter = ''; st.view = 'all'; }
  } catch (e) { st.error = e.message || "Couldn't read those files."; }
  st.scanning = null; render();
}

async function startImport() {
  const rows = st.scan.rows.filter(r => r.checked);
  if (!rows.length) { toast('Tick at least one note first.'); return; }
  if (!App.gemini.settings.key) { toast('Connect Gemini first.'); App.openGemini(); return; }
  if (job) await clearJob();
  prefs.review = $('#imp-review').checked; savePrefs();
  job = {
    id: uid('imp'), source: st.source, createdAt: new Date().toISOString(),
    settings: { review: prefs.review, batchSize: BATCH_SIZE },
    notes: rows.map((r, i) => ({ key: r.key, jobId: null, order: i, path: r.path, folder: r.folder, title: r.title, text: r.text.slice(0, STORE_CHARS), chars: r.chars, status: 'pending', thoughtId: null, reason: '' })),
  };
  job.notes.forEach(n => { n.jobId = job.id; });
  await saveMeta(); await saveNotes(job.notes);
  st.stage = 'run'; st.scan = null; run.paused = false;
  render();
  processNext();
}

function refreshReviewSummary() {
  const s = $('#imp-summary'); if (s) s.textContent = summaryText();
}

const handlers = {
  close: closeDialog,
  'choose-folder': () => $('#imp-folder').click(),
  'choose-zip': () => $('#imp-zip').click(),
  back: () => { st.stage = 'start'; st.scan = null; render(); },
  'select-shown': () => setShown(true),
  'deselect-shown': () => setShown(false),
  'apply-rules': () => {
    prefs.minChars = Math.max(0, parseInt($('#imp-min').value, 10) || 0); prefs.words = $('#imp-words').value; savePrefs();
    const existing = existingKeys();
    st.scan.rows.forEach(r => { r.flags = computeFlags(r, existing); if (!r.manual) r.checked = !r.flags.length; });
    $('#imp-list').innerHTML = st.scan.rows.map(rowHtml).join('');
    refreshReviewSummary();
  },
  start: startImport,
  'open-run': () => { st.stage = 'run'; render(); },
  discard: async () => { if (confirm('Discard the saved import progress and the stored notes? Thoughts already in your brain stay.')) { await clearJob(); render(); } },
  pause: pauseRun,
  'pause-close': () => { run.paused = true; run.active = false; run.current = null; stopTicker(); closeDialog(); render(); },
  resume: resumeRun,
  connect: () => App.openGemini(),
  'retry-batch': () => { run.current = null; processNext(); },
  'copy-manual': async () => {
    const box = $('#imp-manual-prompt');
    const ok = await App.copyText(buildNotesPrompt(run.current.batch, { manual: true }), box);
    toast(ok ? 'Prompt copied. Paste it into any AI chat.' : 'Copy the prompt from the box.');
  },
  'use-manual': () => {
    try { run.current.status = 'parsing'; afterParse(App.parseJsonText($('#imp-manual-reply').value)); }
    catch (e) { onParseError(e); }
  },
  'add-batch': () => addBatch(false),
  'add-batch-pause': () => addBatch(true),
  'retry-failed': () => {
    job.notes.forEach(n => { if (n.status === 'failed') { n.status = 'pending'; n.reason = ''; } });
    saveNotes(job.notes.filter(n => n.status === 'pending')); run.paused = false; render(); processNext();
  },
  undo: async () => {
    if (!confirm('Remove every thought from this import? Your shower thoughts and anything else stay.')) return;
    const B = App.brain, gone = new Set(B.thoughts.filter(t => t.importId === job.id).map(t => t.id));
    B.thoughts = B.thoughts.filter(t => !gone.has(t.id));
    B.links = B.links.filter(l => !gone.has(l.source) && !gone.has(l.target));
    App.save(); App.renderAll(); await clearJob(); st.stage = 'start'; render();
    toast(`Removed ${count(gone.size, 'thought')}.`);
  },
  finish: async () => { await clearJob(); st.stage = 'start'; closeDialog(); toast('Import finished.'); },
};

function addBatch(thenPause) {
  const cur = run.current;
  if (!cur || cur.status !== 'review') return;
  const picks = new Set([...document.querySelectorAll('[data-imp-pick]')].filter(c => c.checked).map(c => c.dataset.impPick));
  const themeOk = cur.res.newThemes.map((t, i) => { const c = document.querySelector(`[data-imp-theme="${i}"]`); return c ? c.checked : true; });
  if (thenPause) run.pauseAfter = true;
  commitCurrent(picks, themeOk);
}

function setShown(on) {
  document.querySelectorAll('#imp-list .imp-row:not([hidden])').forEach(li => {
    const r = st.scan.rows.find(x => x.key === li.dataset.key);
    if (r) { r.checked = on; r.manual = true; li.querySelector('input').checked = on; }
  });
  refreshReviewSummary();
}

const dlg = $('#import');
dlg.addEventListener('click', e => { const b = e.target.closest('[data-imp]'); if (b && handlers[b.dataset.imp]) handlers[b.dataset.imp](b, e); });
dlg.addEventListener('change', e => {
  const el = e.target;
  if (el.id === 'imp-source') st.source = el.value;
  else if (el.id === 'imp-view') { st.view = el.value; applyVisibility(); }
  else if (el.dataset.impCheck !== undefined) {
    const r = st.scan.rows.find(x => x.key === el.dataset.impCheck);
    if (r) { r.checked = el.checked; r.manual = true; refreshReviewSummary(); }
  }
});
dlg.addEventListener('input', e => {
  if (e.target.id !== 'imp-filter') return;
  st.filter = e.target.value.trim().toLowerCase();
  applyVisibility();
});
dlg.addEventListener('close', onClosed);
$('#imp-folder').addEventListener('change', e => {
  const files = [...e.target.files]; e.target.value = '';
  if (files.length) startScan(async () => collectFromFolder(files));
});
$('#imp-zip').addEventListener('change', e => {
  const file = e.target.files[0]; e.target.value = '';
  if (file) startScan(() => collectFromZip(file));
});

window.BrainImport = { open, clearJob };
})();
