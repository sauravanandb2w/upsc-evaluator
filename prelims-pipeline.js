/*
 * Prelims test pipeline + Mistake Book.
 *
 * Flow per test: OMR entry (your answers + E3/E2/E1/E0/T/R tags, in index.html)
 *   → upload question paper + answer-key-cum-solution PDFs here
 *   → pdf.js text → LLM extracts answer key, explanations, subject/topic (and question text for mistakes)
 *   → scored against your OMR → per-test analysis + Mistake Book entry
 *   → everything committed to a private GitHub repo (the "vault"), the single source of truth:
 *       tests/<testId>/qp.pdf, tests/<testId>/solution.pdf, tests/<testId>/analysis.json, index.json
 *
 * Uses globals from index.html: callLLM, PROVIDERS, getActiveProvider, GH_TOKEN_KEY, escapeHtml,
 * pdfjsLib, and window.PrelimsAPI (exported from the prelims module).
 */
(function () {
  'use strict';

  const VAULT_KEY = 'upsc_vault_repo';
  const DEFAULT_VAULT = 'sauravanandb2w/prelims-vault';
  const BUCKETS = {
    wrong:         { label: 'Wrong',         icon: '❌', hint: 'Answered wrong' },
    overconfident: { label: 'Overconfident', icon: '⚠️', hint: 'Wrong, though you marked it E3 (sure)' },
    lucky:         { label: 'Lucky',         icon: '🍀', hint: 'Correct, but marked E2/E1/E0 (unsure)' },
    unmarked:      { label: 'Unmarked',      icon: '❔', hint: 'Correct, but you forgot to tag it, so it may have been a guess' },
    left:          { label: 'Left',          icon: '⬜', hint: 'Not attempted' },
    solid:         { label: 'Sure & correct', icon: '✅', hint: 'Correct and marked E3' },
  };
  const MISTAKE_BUCKETS = ['wrong', 'overconfident', 'lucky', 'unmarked', 'left'];
  /** Mistake Book filter chips; "solid" (E3 + correct) is shown only when its chip is picked. */
  const BOOK_BUCKETS = [...MISTAKE_BUCKETS, 'solid'];
  const LEVELS = ['E3', 'E2', 'E1', 'E0', 'untagged'];
  const LEVEL_LABEL = { E3: 'E3 · Sure', E2: 'E2 · 50:50', E1: 'E1 · 1 of 3', E0: 'E0 · Pure guess', untagged: 'Untagged' };

  const api = () => window.PrelimsAPI;
  const $id = (id) => document.getElementById(id);
  const esc = (s) => escapeHtml(s == null ? '' : String(s));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const round2 = (x) => Math.round(x * 100) / 100;
  const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);

  // =====================================================================
  // Pure logic (no DOM) — also exported as window.PrelimsPipelineCore for tests
  // =====================================================================

  /** "(b)", "b", "2", "Option B" → "B"; anything else → "". */
  function normAnswer(a) {
    const s = String(a == null ? '' : a).trim().toUpperCase().replace(/^OPTION\s*/, '').replace(/[()[\].:\s]/g, '');
    if (/^[ABCD]$/.test(s)) return s;
    if (/^[1-4]$/.test(s)) return 'ABCD'[Number(s) - 1];
    return '';
  }

  /** Splits page texts into overlapping chunks small enough for one LLM call. */
  function chunkPages(pages, size = 7000, overlap = 1200) {
    const chunks = [];
    let cur = '';
    pages.forEach((p, i) => {
      const block = `\n[Page ${i + 1}]\n${p}`;
      if (cur && cur.length + block.length > size) {
        chunks.push(cur);
        cur = cur.slice(-overlap);
      }
      cur += block;
      while (cur.length > size * 1.5) {
        chunks.push(cur.slice(0, size));
        cur = cur.slice(size - overlap);
      }
    });
    if (cur.trim()) chunks.push(cur);
    return chunks;
  }

  /** Merges per-chunk items by question number; for each field keeps the richer value. */
  function mergeItems(items) {
    const by = {};
    for (const it of items || []) {
      const q = parseInt(it && it.q, 10);
      if (!q) continue;
      const cur = by[q] || { q };
      for (const [k, v] of Object.entries(it)) {
        if (k === 'q' || v == null || v === '') continue;
        if (k === 'answer') { const a = normAnswer(v); if (a && !cur.answer) cur.answer = a; continue; }
        if (typeof v === 'object') { if (!cur[k] || Object.keys(v).length > Object.keys(cur[k]).length) cur[k] = v; continue; }
        if (!cur[k] || String(v).length > String(cur[k]).length) cur[k] = v;
      }
      by[q] = cur;
    }
    return by;
  }

  function levelOf(tags) {
    return ['E3', 'E2', 'E1', 'E0'].find((t) => tags.includes(t)) || 'untagged';
  }

  function bucketOf(resp, key, tags, SURE, UNSURE) {
    if (!key) return 'nokey'; // no answer key for this question (or it's beyond the test's real length)
    if (!resp) return 'left';
    const sure = tags.some((t) => SURE.includes(t));
    const unsure = tags.some((t) => UNSURE.includes(t));
    if (resp !== key) return sure ? 'overconfident' : 'wrong';
    if (unsure) return 'lucky';
    return sure ? 'solid' : 'unmarked';
  }

  function emptyCounts() {
    return { total: 0, attempted: 0, correct: 0, wrong: 0, left: 0, lucky: 0, unmarked: 0, overconfident: 0, net: 0 };
  }

  function addTo(c, q, C, W) {
    c.total++;
    if (q.bucket === 'left') c.left++;
    if (q.bucket === 'nokey' || q.bucket === 'left') return;
    c.attempted++;
    if (q.bucket === 'solid' || q.bucket === 'lucky' || q.bucket === 'unmarked') c.correct++;
    else c.wrong++;
    if (q.bucket === 'lucky') c.lucky++;
    if (q.bucket === 'unmarked') c.unmarked++;
    if (q.bucket === 'overconfident') c.overconfident++;
    c.net = round2(c.correct * C + c.wrong * W);
  }

  /** Subject / confidence / add-on stats for one test. C = marks for correct, W = (negative) marks for wrong. */
  function computeStats(questions, C, W) {
    const overall = emptyCounts();
    const byLevel = {};
    LEVELS.forEach((l) => (byLevel[l] = emptyCounts()));
    const addons = { T: emptyCounts(), R: emptyCounts() };
    const bySubject = {};
    const topics = {};
    for (const q of questions) {
      addTo(overall, q, C, W);
      if (q.bucket === 'nokey') continue;
      if (q.bucket !== 'left') addTo(byLevel[levelOf(q.tags)], q, C, W);
      if (q.tags.includes('T') && q.bucket !== 'left') addTo(addons.T, q, C, W);
      if (q.tags.includes('R') && q.bucket !== 'left') addTo(addons.R, q, C, W);
      const subj = q.subject || 'Unclassified';
      const theme = q.theme || q.topic || 'General';
      bySubject[subj] = bySubject[subj] || { ...emptyCounts(), themes: {} };
      addTo(bySubject[subj], q, C, W);
      bySubject[subj].themes[theme] = bySubject[subj].themes[theme] || emptyCounts();
      addTo(bySubject[subj].themes[theme], q, C, W);
      if (MISTAKE_BUCKETS.includes(q.bucket)) {
        const key = `${subj} › ${theme}`;
        topics[key] = topics[key] || { label: key, wrong: 0, overconfident: 0, lucky: 0, unmarked: 0, left: 0 };
        topics[key][q.bucket]++;
      }
    }
    const weakTopics = Object.values(topics)
      .sort((a, b) => (b.wrong + b.overconfident) - (a.wrong + a.overconfident) || b.lucky - a.lucky || b.left - a.left)
      .slice(0, 8);
    // Accuracy at which a guess breaks even under negative marking (25% for +2 / −2/3).
    const breakEven = round2(-W / (C - W));
    return { overall, byLevel, addons, bySubject, weakTopics, breakEven };
  }

  /** Verdict for a guess level from your own history: attempt, borderline, skip, or need more data. */
  function attemptVerdict(c, breakEven, C, W) {
    const acc = c.attempted ? c.correct / c.attempted : 0;
    const perAttempt = round2(acc * C + (1 - acc) * W);
    let verdict = 'borderline';
    if (c.attempted < 8) verdict = 'more-data';
    else if (acc >= breakEven + 0.08) verdict = 'attempt';
    else if (acc <= breakEven - 0.03) verdict = 'skip';
    return { acc: Math.round(acc * 100), perAttempt, verdict, attempted: c.attempted, net: c.net };
  }

  /** Cross-test aggregation for the Progress tab. analyses: analysis.json objects of ONE paper type. */
  function aggregateProgress(analyses, C, W, fullTotal) {
    const tests = analyses.slice().sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.testId).localeCompare(String(b.testId)));
    const levels = {};
    LEVELS.forEach((l) => (levels[l] = emptyCounts()));
    const addons = { T: emptyCounts(), R: emptyCounts() };
    const subjects = {};
    const topics = {};
    const rows = tests.map((a) => {
      const o = a.stats.overall;
      const e3 = a.stats.byLevel.E3;
      for (const q of a.questions) {
        if (q.bucket === 'nokey') continue;
        const subj = q.subject || 'Unclassified';
        const theme = q.theme || q.topic || 'General';
        if (q.bucket !== 'left') {
          addTo(levels[levelOf(q.tags)], q, C, W);
          if (q.tags.includes('T')) addTo(addons.T, q, C, W);
          if (q.tags.includes('R')) addTo(addons.R, q, C, W);
        }
        subjects[subj] = subjects[subj] || { overall: emptyCounts(), perTest: {} };
        addTo(subjects[subj].overall, q, C, W);
        subjects[subj].perTest[a.testId] = subjects[subj].perTest[a.testId] || emptyCounts();
        addTo(subjects[subj].perTest[a.testId], q, C, W);
        if (['wrong', 'overconfident', 'lucky', 'unmarked'].includes(q.bucket)) {
          const label = `${subj} › ${theme}`;
          topics[label] = topics[label] || { label, subject: subj, theme, mistakes: 0, lucky: 0, tests: new Set() };
          if (q.bucket === 'wrong' || q.bucket === 'overconfident') topics[label].mistakes++;
          else topics[label].lucky++;
          topics[label].tests.add(a.testId);
        }
      }
      return {
        testId: a.testId, name: a.name, date: a.date, series: a.series || '', lite: !!a.lite, score: a.score, total: a.total,
        // Shorter/sectional tests scaled to a full paper so scores compare (e.g. 60/100 → 120/200).
        scaled: fullTotal && a.total && a.total !== fullTotal ? round2((a.score / a.total) * fullTotal) : a.score,
        // % of the test's maximum marks: what Progress charts, so 50- and 100-question tests compare directly.
        pct: a.total ? Math.round((a.score / a.total) * 1000) / 10 : 0,
        acc: pct(o.correct, o.attempted), attempted: o.attempted, e3Acc: e3 && e3.attempted ? pct(e3.correct, e3.attempted) : null,
        overconfident: o.overconfident, lucky: o.lucky, unmarked: o.unmarked || 0, left: o.left,
      };
    });
    const breakEven = round2(-W / (C - W));
    const rules = {};
    ['E3', 'E2', 'E1', 'E0'].forEach((l) => (rules[l] = attemptVerdict(levels[l], breakEven, C, W)));
    const minTests = tests.length >= 2 ? 2 : 1;
    const recurring = Object.values(topics)
      .map((t) => ({ label: t.label, subject: t.subject, theme: t.theme, mistakes: t.mistakes, lucky: t.lucky, tests: t.tests.size }))
      .filter((t) => t.tests >= minTests)
      .sort((a, b) => b.tests - a.tests || b.mistakes - a.mistakes || b.lucky - a.lucky)
      .slice(0, 12);
    return { rows, levels, addons, subjects, recurring, rules, breakEven };
  }


  // --- Mistake reasons + spaced repetition (pure) ---
  /** Why a question went wrong. "knowledge" reasons need study; "technique" reasons need exam practice. */
  const REASONS = {
    concept: { icon: '📖', short: 'Concept gap', label: "Didn't understand the concept", kind: 'knowledge' },
    fact:    { icon: '🧠', short: 'Forgot fact', label: 'Knew it once, forgot the fact', kind: 'knowledge' },
    misread: { icon: '👀', short: 'Misread', label: 'Misread the question or a statement', kind: 'technique' },
    elim:    { icon: '✂️', short: 'Bad elimination', label: 'Eliminated the right option', kind: 'technique' },
    changed: { icon: '🔁', short: 'Changed answer', label: 'Changed a right answer to a wrong one', kind: 'technique' },
    silly:   { icon: '😬', short: 'Silly', label: 'Silly mistake (marking, rushing)', kind: 'technique' },
  };
  /** Days until the next revision for each box; "Got it" moves a card up one box, "Missed it" back to box 0. */
  const INTERVALS = [1, 3, 7, 21, 60];

  function todayStr(d = new Date()) {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }
  function addDays(day, n) {
    const [y, m, d] = day.split('-').map(Number);
    return todayStr(new Date(y, m - 1, d + n));
  }
  /** Never revised, or due date reached. */
  function isDue(item, today) {
    return !item || !item.due || item.due <= today;
  }
  function reviewItem(item, gotIt, today) {
    const prev = item || {};
    const box = gotIt ? Math.min((prev.reviews ? (prev.box || 0) + 1 : 1), INTERVALS.length - 1) : 0;
    return {
      box, due: addDays(today, INTERVALS[box]), last: today,
      reviews: (prev.reviews || 0) + 1, lapses: (prev.lapses || 0) + (gotIt ? 0 : 1),
    };
  }
  /** Per-item merge of two mistake-progress files; the entry changed last ("at") wins. */
  function mergeMprog(a, b) {
    const items = { ...((a && a.items) || {}) };
    Object.entries((b && b.items) || {}).forEach(([k, v]) => {
      if (!items[k] || (v.at || 0) >= (items[k].at || 0)) items[k] = v;
    });
    // Your own "Why wrong" reasons: newest edit of each wins (deleted ones stay as {deleted:true} so deletes sync).
    const reasons = { ...((a && a.reasons) || {}) };
    Object.entries((b && b.reasons) || {}).forEach(([k, v]) => {
      if (!reasons[k] || (v.at || 0) >= (reasons[k].at || 0)) reasons[k] = v;
    });
    return { version: 1, items, reasons };
  }

  /**
   * Cuts the solution text into one verbatim block per question, using the "start" marker the AI copied for each
   * question. Whitespace/case-insensitive match; each block runs to the next found marker (capped at maxLen).
   * Returns { q: "block text exactly as in the PDF" } for the questions whose marker was found.
   */
  function locateBlocks(fullText, starts, maxLen = 6000) {
    const norm = [];
    const map = [];
    let prevSpace = false;
    for (let i = 0; i < fullText.length; i++) {
      const ch = fullText[i];
      if (/\s/.test(ch)) {
        if (prevSpace) continue;
        norm.push(' '); map.push(i); prevSpace = true;
      } else {
        norm.push(ch.toLowerCase()); map.push(i); prevSpace = false;
      }
    }
    const N = norm.join('');
    const key = (x) => String(x || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const found = [];
    const used = new Set();
    Object.entries(starts).forEach(([q, st]) => {
      const k = key(st);
      if (k.length < 10) return;
      let at = N.indexOf(k);
      if (at < 0 && k.length > 40) at = N.indexOf(k.slice(0, 40));
      if (at < 0 && k.length > 24) at = N.indexOf(k.slice(0, 24));
      if (at >= 0 && !used.has(at)) { used.add(at); found.push({ q: Number(q), at }); }
    });
    found.sort((a, b) => a.at - b.at);
    const out = {};
    found.forEach((f, i) => {
      const endN = i + 1 < found.length ? found[i + 1].at : N.length;
      const s0 = map[f.at];
      const e0 = endN < map.length ? map[endN] : fullText.length;
      let block = fullText.slice(s0, Math.min(e0, s0 + maxLen));
      // If the next question's marker wasn't found, stop at a line that starts the next question number anyway.
      const next = new RegExp(`\\n\\s*(?:Q(?:uestion)?\\s*\\.?\\s*)?${f.q + 1}\\s*[).:]`, 'i');
      const m = next.exec(block.slice(20));
      if (m) block = block.slice(0, 20 + m.index);
      out[f.q] = block.trim();
    });
    return out;
  }

  /**
   * Reads the answer straight from a question's verbatim solution block ("Ans: (b)", "Answer) c", "Correct option: C").
   * Returns the letter only when the block states exactly one; '' if none or conflicting. No AI involved.
   */
  function keyFromBlock(text) {
    const s = String(text || '');
    const label = String.raw`\b(?:correct\s+(?:answer|option)|right\s+(?:answer|option)|answer|ans)\b\s*(?:is\b)?\s*[:\-–.)=]*\s*(?:option\s*)?`;
    const found = new Set();
    const bracketed = new RegExp(label + String.raw`[(\[]\s*([a-d1-4])\s*[)\]]`, 'gi');
    const bare = new RegExp(label + String.raw`([a-d1-4])(?![a-z0-9])([ \t]*[a-z]{2})?`, 'gi');
    for (const re of [bracketed, bare]) {
      let m;
      while ((m = re.exec(s))) {
        if (m[2] && /^[ \t]*[a-z]{2}/.test(m[2])) continue; // "the answer is a combination…" (lowercase word follows)
        const a = normAnswer(m[1]); if (a) found.add(a);
      }
    }
    return found.size === 1 ? [...found][0] : '';
  }

  /** The question number a solution block starts with ("Q.12)", "12.", "Question 12:"), or 0 if it doesn't start with one. */
  function blockNumber(text) {
    const m = /^\s*(?:Q(?:uestion)?\s*(?:no)?\s*[.:]?\s*)?(\d{1,3})\s*[).:\-]/i.exec(String(text || ''));
    return m ? Number(m[1]) : 0;
  }

  window.PrelimsPipelineCore = { keyFromBlock, blockNumber, locateBlocks, normAnswer, chunkPages, mergeItems, levelOf, bucketOf, computeStats, attemptVerdict, aggregateProgress, todayStr, addDays, isDue, reviewItem, mergeMprog, REASONS };

  // =====================================================================
  // GitHub vault (private repo, contents API)
  // =====================================================================
  const vaultRepo = () => (localStorage.getItem(VAULT_KEY) || DEFAULT_VAULT).trim();
  const ghToken = () => localStorage.getItem(GH_TOKEN_KEY) || '';
  const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');

  async function ghError(res) {
    let msg = '';
    try { msg = (await res.json()).message || ''; } catch { /* non-JSON body */ }
    if (res.status === 401) return new Error('GitHub rejected the token (401). Update it in Settings.');
    if (res.status === 404) return new Error(`GitHub 404: repo "${vaultRepo()}" not found, or your token can't access it. The token needs the "repo" scope (or Contents read/write on this repo).`);
    return new Error(`GitHub ${res.status}: ${msg}`);
  }

  async function gh(path, opts = {}) {
    const token = ghToken();
    if (!token) throw new Error('Add your GitHub token in Settings (it needs access to ' + vaultRepo() + ').');
    return fetch(`https://api.github.com/repos/${vaultRepo()}/contents/${encPath(path)}`, {
      ...opts,
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', ...(opts.headers || {}) },
    });
  }

  function bufToB64(buf) {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  const textToB64 = (t) => bufToB64(new TextEncoder().encode(t));

  /**
   * Current sha of a file (needed to overwrite it), or null if it doesn't exist. Files over 1 MB (PDFs) aren't
   * returned by the default contents call, so this asks for the "object" form and, failing that, reads the sha
   * from the parent folder's listing.
   */
  async function vaultSha(path) {
    const res = await gh(path, { headers: { Accept: 'application/vnd.github.object+json' } });
    if (res.ok) { const j = await res.json(); if (j && j.sha) return j.sha; }
    else if (res.status === 404) return null;
    const slash = path.lastIndexOf('/');
    const dir = slash > 0 ? path.slice(0, slash) : '';
    const name = path.slice(slash + 1);
    const list = await gh(dir);
    if (list.status === 404) return null;
    if (!list.ok) throw await ghError(list);
    const entry = ((await list.json()) || []).find((f) => f.name === name);
    return entry ? entry.sha : null;
  }

  async function vaultPut(path, base64, message) {
    const put = (sha) => gh(path, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, content: base64, ...(sha ? { sha } : {}) }),
    });
    let res = await put(await vaultSha(path));
    // 409/422: the file changed or already exists ("sha wasn't supplied"); fetch the sha again and retry once.
    if (res.status === 409 || res.status === 422) res = await put(await vaultSha(path));
    if (!res.ok) throw await ghError(res);
  }

  async function vaultGetRaw(path) {
    const res = await gh(path, { headers: { Accept: 'application/vnd.github.raw+json' } });
    if (res.status === 404) return null;
    if (!res.ok) throw await ghError(res);
    return res;
  }
  async function vaultGetJson(path) {
    const res = await vaultGetRaw(path);
    return res ? res.json() : null;
  }
  async function vaultGetBlob(path) {
    const res = await vaultGetRaw(path);
    return res ? res.blob() : null;
  }

  async function checkVault() {
    const token = ghToken();
    if (!token) return { ok: false, msg: 'No GitHub token. Add one in Settings.' };
    const res = await fetch(`https://api.github.com/repos/${vaultRepo()}`, { headers: { Authorization: 'Bearer ' + token } });
    if (!res.ok) return { ok: false, msg: (await ghError(res)).message };
    const repo = await res.json();
    if (repo.permissions && !repo.permissions.push) return { ok: false, msg: 'Token can read but not write this repo.' };
    return { ok: true, msg: `Connected to ${repo.full_name}${repo.private ? ' (private)' : ' (⚠️ PUBLIC: PDFs and results are visible to anyone)'}` };
  }

  /** Opens a vault PDF in a new tab (window opened synchronously so popup blockers allow it). */
  async function openVaultPdf(path) {
    const w = window.open('', '_blank');
    try {
      const blob = await vaultGetBlob(path);
      if (!blob) { if (w) w.close(); alert('Not found in the vault: ' + path); return; }
      const url = URL.createObjectURL(new Blob([blob], { type: 'application/pdf' }));
      if (w) w.location = url; else window.location.href = url;
    } catch (e) { if (w) w.close(); alert(e.message); }
  }

  /** Opens any vault file (PDF or image) in a new tab. */
  async function openVaultFile(path) {
    const ext = path.split('.').pop().toLowerCase();
    const type = ext === 'pdf' ? 'application/pdf' : ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
    const w = window.open('', '_blank');
    try {
      const blob = await vaultGetBlob(path);
      if (!blob) { if (w) w.close(); alert('Not found in the vault: ' + path); return; }
      const url = URL.createObjectURL(new Blob([blob], { type }));
      if (w) w.location = url; else window.location.href = url;
    } catch (e) { if (w) w.close(); alert(e.message); }
  }

  /**
   * Mains: saves the original answer files + the evaluation to the vault, and updates mains/index.json.
   *   mains/<ts>/answer-1.pdf (or .jpg/.png), mains/<ts>/evaluation.json, mains/index.json
   * Returns the saved file paths (for the History entry).
   */
  async function saveMainsEvaluation(ts, entry, files) {
    const base = `mains/${ts}`;
    const paths = [];
    for (let i = 0; i < (files || []).length; i++) {
      const f = files[i];
      const ext = (f.name.split('.').pop() || (f.type === 'application/pdf' ? 'pdf' : 'jpg')).toLowerCase().replace(/[^a-z0-9]/g, '');
      const path = `${base}/answer-${i + 1}.${ext}`;
      await vaultPut(path, bufToB64(await f.arrayBuffer()), `mains ${ts}: answer file ${i + 1}`);
      paths.push(path);
    }
    const record = { ...entry, vaultFiles: paths };
    await vaultPut(`${base}/evaluation.json`, textToB64(JSON.stringify(record, null, 1)), `mains ${ts}: evaluation`);
    const index = (await vaultGetJson('mains/index.json')) || [];
    const row = {
      ts, date: new Date(ts).toISOString().slice(0, 10), paper: entry.paper, maxMarks: entry.maxMarks,
      question: String(entry.question || '').slice(0, 200), score: entry.score, grade: entry.grade, files: paths,
    };
    const at = index.findIndex((x) => x.ts === ts);
    if (at >= 0) index[at] = row; else index.push(row);
    await vaultPut('mains/index.json', textToB64(JSON.stringify(index, null, 1)), `mains index: ${ts}`);
    return paths;
  }

  /** data:image/...;base64,... → { ext, b64 } */
  function dataUrlParts(dataUrl) {
    const m = /^data:image\/(\w+);base64,(.*)$/.exec(String(dataUrl || ''));
    return m ? { ext: m[1] === 'jpeg' ? 'jpg' : m[1], b64: m[2] } : null;
  }

  /**
   * Mains: copies older History entries (saved only in this browser) to the vault.
   * Page images kept in the browser (base64) or in the public repo (imageUrls) are moved into the private vault.
   * Writes mains/<ts>/evaluation.json per entry and updates mains/index.json once at the end.
   */
  async function syncMainsHistory(statusEl) {
    const say = (t) => { if (statusEl) statusEl.textContent = t; };
    const history = loadHistory();
    const todo = history.filter((e) => e && e.ts && !e.vaultSynced && !(e.vaultFiles && e.vaultFiles.length));
    if (!todo.length) { say('✅ Everything is already in GitHub.'); return 0; }
    const index = (await vaultGetJson('mains/index.json')) || [];
    let done = 0;
    for (const e of todo) {
      say(`Saving ${done + 1}/${todo.length}…`);
      const base = `mains/${e.ts}`;
      const paths = [];
      const pages = [];
      (e.imageUrls || []).forEach((url, i) => pages.push({ url, b64: (e.images || [])[i] }));
      if (!pages.length) (e.images || []).forEach((b64) => pages.push({ b64 }));
      for (let i = 0; i < pages.length; i++) {
        let part = dataUrlParts(pages[i].b64);
        if (!part && pages[i].url) {
          try {
            const res = await fetch(pages[i].url);
            if (res.ok) part = { ext: 'jpg', b64: bufToB64(await res.arrayBuffer()) };
          } catch { /* public image gone: skip it */ }
        }
        if (!part) continue;
        const path = `${base}/page-${i + 1}.${part.ext}`;
        await vaultPut(path, part.b64, `mains ${e.ts}: page ${i + 1} (synced)`);
        paths.push(path);
      }
      const record = { ...e, images: [], imageUrls: [], vaultFiles: paths };
      await vaultPut(`${base}/evaluation.json`, textToB64(JSON.stringify(record, null, 1)), `mains ${e.ts}: evaluation (synced)`);
      const row = {
        ts: e.ts, date: new Date(e.ts).toISOString().slice(0, 10), paper: e.paper, maxMarks: e.maxMarks,
        question: String(e.question || '').slice(0, 200), score: e.score, grade: e.grade, files: paths,
      };
      const at = index.findIndex((x) => x.ts === e.ts);
      if (at >= 0) index[at] = row; else index.push(row);
      // Free this browser's storage: the pages now live in the vault.
      Object.assign(e, { vaultFiles: paths, vaultSynced: true, images: [], imageUrls: paths.length ? [] : (e.imageUrls || []) });
      saveHistory(history);
      done++;
    }
    await vaultPut('mains/index.json', textToB64(JSON.stringify(index, null, 1)), `mains index: synced ${done}`);
    say(`✅ Synced ${done} evaluation${done === 1 ? '' : 's'} to ${vaultRepo()}/mains/.`);
    return done;
  }

  // Exposed for tests only.
  window.PrelimsPipelineCore.runScheduled = runScheduled;
  window.PrelimsPipelineCore.vaultPut = vaultPut;
  // Used by the Mains evaluator in index.html.
  function rescoreText(r) {
    return `🔁 Re-scored: ${r.before} → ${r.after}/${r.analysis.total}` +
      (r.changed.length ? ` · ${r.changed.length} questions changed (Q${r.changed.join(', Q')})` : ' · nothing changed') +
      (r.mismatches.length ? ` · your key differs from the solution PDF on Q${r.mismatches.join(', Q')}` : '') +
      (r.missingKeys.length ? ` · still no key for Q${r.missingKeys.join(', Q')}` : '') + ' · saved to GitHub.';
  }
  window.PrelimsPipeline = { rescore: (id) => rescore(id), rescoreText: (r) => rescoreText(r) };

  window.PrelimsVault = { saveMainsEvaluation, syncMainsHistory, openVaultFile, repo: vaultRepo };

  // =====================================================================
  // PDF + LLM extraction
  // =====================================================================
  async function pdfPages(file) {
    if (!window.pdfjsLib) throw new Error('pdf.js not loaded');
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
    const pages = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const tc = await (await pdf.getPage(i)).getTextContent();
      let out = '';
      let lastY = null;
      for (const it of tc.items) {
        if (!('str' in it)) continue;
        const y = it.transform[5];
        if (lastY !== null && Math.abs(y - lastY) > 2) out += '\n';
        else if (out && !out.endsWith(' ')) out += ' ';
        out += it.str;
        lastY = y;
      }
      pages.push(out);
    }
    const chars = pages.join('').replace(/\s/g, '').length;
    if (chars < pages.length * 150) {
      throw new Error(`"${file.name}" has almost no text: it looks like a scanned PDF. Use a text PDF (you can select text in it).`);
    }
    return pages;
  }

  /**
   * Analyse uses its own model choice (not the Mains "All Vision Models" / consensus options):
   * a fast, long-context model that returns clean JSON. Changeable in Analyse → step 3; remembered per provider.
   */
  const ANALYSE_DEFAULT = { gemini: 'gemini-3.5-flash', groq: 'openai/gpt-oss-120b', openrouter: 'google/gemini-2.5-flash' };
  const ANALYSE_MODEL_KEY = (provider) => 'upsc_analyse_model_' + provider;
  const currentProvider = () => ($id('p-provider-sel') && $id('p-provider-sel').value) || getActiveProvider();
  /**
   * Models for Analyse: the app's built-in list plus the live list fetched from the provider (same source as the
   * Mains dropdown), minus multi-model options, models that failed their availability check, and non-chat models.
   */
  function analyseModels(provider) {
    const seen = new Set();
    const builtIn = (PROVIDERS[provider] || {}).models || [];
    let liveList = [];
    try { liveList = (typeof getCachedModels === 'function' && getCachedModels(provider)) || []; } catch { /* no cache */ }
    return [...builtIn, ...liveList].filter((m) => m && m.id && !m.id.startsWith('__') && !seen.has(m.id) && seen.add(m.id))
      .map((m) => ({ id: m.id, name: m.name || m.id }));
  }
  function analyseModelFor(provider) {
    const list = analyseModels(provider);
    let saved = '';
    try { saved = localStorage.getItem(ANALYSE_MODEL_KEY(provider)) || ''; } catch { /* storage blocked */ }
    const ok = (id) => list.some((m) => m.id === id);
    return ok(saved) ? saved : ok(ANALYSE_DEFAULT[provider]) ? ANALYSE_DEFAULT[provider] : (list[0] || {}).id;
  }
  /** Full model list: the same options as the Mains model dropdown (nothing trimmed), else the built-in + live list. */
  function allModelOptions(provider) {
    const mainProv = $id('provider');
    const mainModel = $id('model');
    if (mainProv && mainModel && mainProv.value === provider && mainModel.options.length) {
      return [...mainModel.options].filter((o) => o.value).map((o) => ({ id: o.value, name: o.textContent.trim() }));
    }
    return analyseModels(provider);
  }
  function analysePick(provider, options) {
    let saved = '';
    try { saved = localStorage.getItem(ANALYSE_MODEL_KEY(provider)) || ''; } catch { /* storage blocked */ }
    const has = (id) => options.some((o) => o.id === id);
    return has(saved) ? saved : has(ANALYSE_DEFAULT[provider]) ? ANALYSE_DEFAULT[provider] : analyseModelFor(provider);
  }

  /** Fills both model pickers (Prelims bar at the top right + Analyse step 3) with the same choice. */
  function fillAnalyseModel() {
    const provider = currentProvider();
    const options = allModelOptions(provider);
    const rec = ANALYSE_DEFAULT[provider];
    if (rec && !options.some((o) => o.id === rec)) options.unshift({ id: rec, name: rec });
    const pick = analysePick(provider, options);
    const html = options.map((m) =>
      `<option value="${esc(m.id)}" ${m.id === pick ? 'selected' : ''}>${esc(m.name)}${m.id === rec ? ' · recommended' : ''}</option>`).join('');
    ['pp-model', 'pp-top-model'].forEach((id) => { const sel = $id(id); if (sel) { sel.innerHTML = html; sel.value = pick; } });
    const label = $id('pp-model-provider');
    if (label) label.textContent = (PROVIDERS[provider] || {}).name || provider;
  }

  function setAnalyseModel(id) {
    try { localStorage.setItem(ANALYSE_MODEL_KEY(currentProvider()), id); } catch { /* storage blocked */ }
    fillAnalyseModel();
  }

  function llmSetup() {
    const provider = currentProvider();
    const cfg = PROVIDERS[provider];
    if (!cfg) throw new Error('Unknown provider ' + provider);
    let model = ($id('pp-top-model') && $id('pp-top-model').value) || ($id('pp-model') && $id('pp-model').value) || analyseModelFor(provider);
    // Multi-model options (All Vision Models, consensus…) are for Mains; Analyse runs one model at a time.
    if (model.startsWith('__')) model = ANALYSE_DEFAULT[provider] || analyseModelFor(provider);
    const key = localStorage.getItem(cfg.storageKey) || '';
    if (!key) throw new Error(`Add your ${cfg.name} API key in Settings first.`);
    return { provider, model, key };
  }

  /** Errors worth retrying: rate limits, "model busy / high demand" (5xx), and network blips. */
  const isTransient = (e) => e.isRateLimit
    || /API error (500|502|503|504)|overload|UNAVAILABLE|high demand|try again later|Failed to fetch|NetworkError|timed? ?out/i.test(e.message || '');

  /** If the chosen model keeps saying it's busy, move this run to another model of the same provider. */
  function switchModel(setup) {
    const alt = analyseModels(setup.provider).map((m) => m.id).find((id) => id !== setup.model && !(setup.tried || []).includes(id));
    if (!alt) return false;
    setup.tried = [...(setup.tried || []), setup.model];
    liveLog(`🔀 ${setup.model} is busy, switching to ${alt} for the rest of this run`, 'warn');
    setup.model = alt;
    liveModel(setup);
    return true;
  }

  /** Output room per AI call. The default (4,500) cut off question-paper replies: full question text + 4 options
   *  for ~15 questions, plus the "thinking" tokens newer models spend before answering. */
  const ANALYSE_MAX_TOKENS = 12000;

  /** Last model that answered successfully in this run; single calls (feedback) use it instead of a used-up main model. */
  let lastGoodModel = null;
  /** Provider/key/model of the last successful call (may be OpenRouter after a fallback). */
  let lastGood = null;

  async function llmJson(prompt, setup, onWait, label = '', llmOpts = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await callLLM(setup.provider, setup.model, prompt, setup.key, null, true, { maxTokens: ANALYSE_MAX_TOKENS });
      } catch (e) {
        if (llmOpts.noRetry) throw e; // the scheduler decides: wait, or give this part to another model
        // Out of quota for today / retired: switch to a model that works instead of waiting.
        if (isDailyQuota(e) || isModelGone(e) || (e.isRateLimit && attempt >= 1)) {
          if (isDailyQuota(e)) markQuotaOut(setup.model); else if (isModelGone(e)) markGone(setup.model);
          const sameProv = [lastGoodModel, ...helperCandidates(setup, [setup.model])].find((m) => m && m !== setup.model && !quotaOut(m) && !goneModels.has(m));
          const alt = lastGood && lastGood.model !== setup.model ? lastGood
            : sameProv ? { provider: setup.provider, key: setup.key, model: sameProv }
            : openRouterFreeLanes([setup.model])[0];
          if (alt) {
            liveLog(`🔀 ${label}${setup.model} can't answer now; using ${alt.model}`, 'warn');
            setup = { ...setup, ...alt };
            continue;
          }
        }
        if (isTransient(e) && attempt < 6) {
          const wait = e.isRateLimit ? Math.min(e.retryAfter || 30, 65) : Math.min(5 * 2 ** attempt, 45);
          const why = e.isRateLimit ? 'rate limited' : (/Failed to fetch|NetworkError/i.test(e.message) ? 'network error' : 'model busy (' + (e.message.match(/\d{3}/) || ['5xx'])[0] + ')');
          liveLog(`⚠️ ${label}${setup.model}: ${why}, retry ${attempt + 1}/6 in ${wait}s`, 'warn');
          if (onWait) onWait(wait);
          await sleep(wait * 1000);
          if (!e.isRateLimit && attempt === 2) switchModel(setup); // after 3 busy errors in a row, try another model
          continue;
        }
        throw e;
      }
    }
  }

  /**
   * Multi-model scheduler for Analyse.
   * Free tiers limit requests per minute PER MODEL, and each part of a PDF is independent (results are merged by
   * question number), so parts can be shared between two models of the same provider: when one model is rate-limited
   * it pauses and the other keeps working, instead of everything waiting 60 s.
   * Each model starts with a small number of parallel calls, adds one more after successes, and halves it on a
   * rate limit (so it settles just under the provider's limit).
   */
  const SPREAD_KEY = 'upsc_analyse_spread';
  const EXTRA_MODELS = {
    // 3.5 Flash-Lite did the best job as a helper in real runs; 3.1 Flash-Lite often returned empty answers.
    gemini: ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-3.1-flash', 'gemini-2.5-flash', 'gemini-3.1-flash-lite', 'gemini-2.5-flash-lite'],
    groq: ['openai/gpt-oss-120b', 'qwen/qwen3.6-27b', 'openai/gpt-oss-20b'],
  };
  const LANE_START = { gemini: 2, groq: 1, openrouter: 4 };
  const LANE_MAX = { gemini: 3, groq: 2, openrouter: 5 };
  function spreadOn() {
    try { return localStorage.getItem(SPREAD_KEY) !== '0'; } catch { return true; }
  }
  /** Models the provider refused this session ("no longer available", 404…): never used again until reload. */
  const GONE_KEY = 'upsc_gone_models';
  const goneModels = new Set((() => {
    // Remembered for 7 days, so the next run doesn't waste a call on a model your key can't use.
    try {
      const saved = JSON.parse(localStorage.getItem(GONE_KEY) || '{}');
      return Object.keys(saved).filter((id) => Date.now() - saved[id] < 7 * 86400000);
    } catch { return []; }
  })());
  function markGone(id) {
    goneModels.add(id);
    try { const saved = JSON.parse(localStorage.getItem(GONE_KEY) || '{}'); saved[id] = Date.now(); localStorage.setItem(GONE_KEY, JSON.stringify(saved)); } catch { /* storage blocked */ }
  }
  const isModelGone = (e) => /API error 404|no longer available|not found|decommission|deprecated|is unavailable on|not supported for|does not exist/i.test((e && e.message) || '');

  /** Possible helper models for this provider, best first, skipping ones your key can't use or has used up. */
  /**
   * When the chosen provider has no working model left, continue on OpenRouter's free models (":free"), if an
   * OpenRouter key is saved in Settings. Free models allow about 20 requests a minute and 50 a day.
   */
  const OPENROUTER_FREE_PREFERRED = ['google/gemini-2.0-flash-exp:free', 'meta-llama/llama-3.3-70b-instruct:free', 'qwen/qwen-2.5-72b-instruct:free', 'deepseek/deepseek-r1:free'];
  function openRouterFreeLanes(exclude = []) {
    const cfg = PROVIDERS.openrouter;
    const key = cfg ? localStorage.getItem(cfg.storageKey) || '' : '';
    if (!key) return [];
    const ids = [...new Set([...OPENROUTER_FREE_PREFERRED, ...allModelOptions('openrouter').map((o) => o.id)])]
      .filter((id) => /:free$/.test(id) && !/image|vision-only|audio/i.test(id) && !exclude.includes(id) && !goneModels.has(id) && !quotaOut(id));
    return ids.map((model) => ({ provider: 'openrouter', key, model }));
  }
  /** Next lane to bring in: another model of the same provider, else an OpenRouter free model. */
  function nextLane(setup, exclude) {
    const same = helperCandidates(setup, exclude)[0];
    if (same) return { provider: setup.provider, key: setup.key, model: same };
    return setup.provider === 'openrouter' && !/:free$/.test(setup.model) ? null : openRouterFreeLanes(exclude)[0] || null;
  }

  function helperCandidates(setup, exclude = []) {
    const options = allModelOptions(setup.provider).map((o) => o.id).filter((id) => !id.startsWith('__'));
    const available = new Set(options);
    const ok = (id) => id !== setup.model && !exclude.includes(id) && available.has(id) && !goneModels.has(id) && !quotaOut(id);
    const preferred = (EXTRA_MODELS[setup.provider] || []).filter(ok);
    // Text models only: image / audio / TTS / embedding / live models can't read a PDF part and return JSON.
    const notText = /image|imagen|tts|audio|speech|embed|live|veo|vision-only|native/i;
    const others = options.filter((id) => ok(id) && !preferred.includes(id) && !notText.test(id) && /flash|mini|fast|lite|20b|8b/i.test(id));
    return [...preferred, ...others];
  }
  function laneModels(setup) {
    const models = quotaOut(setup.model) ? [] : [setup.model];
    if ((spreadOn() || !models.length) && EXTRA_MODELS[setup.provider]) {
      const extra = helperCandidates(setup)[0];
      if (extra) models.push(extra);
    }
    return models.length ? models : [setup.model];
  }

  /** Daily free quota used up (Gemini says "per day"): skip that model until tomorrow, remembered in this browser. */
  const QUOTA_KEY = 'upsc_quota_out';
  const isDailyQuota = (e) => e && e.isRateLimit && /per.?day|PerDay|daily/i.test(e.detail || e.message || '');
  function quotaOut(id) {
    try { return (JSON.parse(localStorage.getItem(QUOTA_KEY) || '{}')[id] || '') === todayStr(); } catch { return false; }
  }
  function markQuotaOut(id) {
    try { const m = JSON.parse(localStorage.getItem(QUOTA_KEY) || '{}'); m[id] = todayStr(); localStorage.setItem(QUOTA_KEY, JSON.stringify(m)); } catch { /* storage blocked */ }
  }

  /** work(item, index, callSetup) runs one part; throws on failure. Returns the parts that finally failed. */
  function runScheduled(items, setup, work, opts = {}) {
    const start = LANE_START[setup.provider] || 2;
    const max = LANE_MAX[setup.provider] || 4;
    // Pacing: free tiers count requests per minute, so space out request starts per model instead of bursting
    // and then waiting 60 s (Gemini free ≈ 15/min, OpenRouter free 20/min, Groq ≈ 30/min).
    const gapFor = (l) => (l.provider === 'gemini' ? 4200 : l.provider === 'openrouter' && /:free$/.test(l.model) ? 3200 : l.provider === 'groq' ? 2100 : 0);
    const mkLane = (l) => ({ provider: l.provider, key: l.key, model: l.model, inFlight: 0, limit: l.provider === 'openrouter' && /:free$/.test(l.model) ? 1 : start, cooldown: 0, strikes: 0, off: false, nextStart: 0, gap: gapFor(l) });
    const lanes = laneModels(setup).map((model) => mkLane({ provider: setup.provider, key: setup.key, model }));
    const addNextLane = () => {
      const n = nextLane(setup, lanes.map((l) => l.model));
      if (!n) return null;
      lanes.push(mkLane(n));
      if (n.provider !== setup.provider) liveLog(`🔁 ${(PROVIDERS[setup.provider] || {}).name || setup.provider} has no working model left; continuing on OpenRouter free model ${n.model}`, 'warn');
      return n;
    };
    const giveUpQueue = (why) => {
      while (queue.length) {
        const j = queue.shift();
        failed.push(j.i);
        if (opts.onFail) opts.onFail(j.i, new Error(why));
      }
    };
    const queue = items.map((item, i) => ({ item, i, tries: 0 }));
    const failed = [];
    let active = 0;
    let timer = null;
    return new Promise((resolve) => {
      const pump = () => {
        clearTimeout(timer);
        if (opts.stop && opts.stop()) queue.length = 0;
        if (queue.length && !lanes.some((l) => !l.off)) giveUpQueue('No working model left for this run (see the messages above). Save an OpenRouter key in Settings (runs then continue on its free models automatically), or try again after 1:30 pm IST.');
        if (!queue.length && !active) { resolve(failed); return; }
        const now = Date.now();
        while (queue.length) {
          const free = lanes.filter((l) => !l.off && l.cooldown <= now && (l.nextStart || 0) <= now && l.inFlight < Math.floor(l.limit)).sort((a, b) => a.inFlight - b.inFlight);
          if (!free.length) break;
          const job = queue.shift();
          // Prefer a model this part hasn't already failed on.
          const lane = free.find((l) => !(job.avoid || []).includes(l.model)) || free[0];
          lane.inFlight++;
          lane.nextStart = now + (lane.gap || 0);
          active++;
          run(job, lane);
        }
        if (queue.length) {
          const nextFree = Math.min(...lanes.filter((l) => !l.off).map((l) => Math.max(l.cooldown, l.nextStart || 0))) - now;
          timer = setTimeout(pump, Math.max(300, Math.min(nextFree, 5000)));
        }
      };
      const run = async (job, lane) => {
        try {
          await work(job.item, job.i, { ...setup, provider: lane.provider, key: lane.key, model: lane.model });
          lastGoodModel = lane.model;
          lastGood = { provider: lane.provider, key: lane.key, model: lane.model };
          lane.limit = Math.min(max, lane.limit + 0.5);
          lane.strikes = 0;
        } catch (e) {
          if (e.emptySuspect) {
            lane.empties = (lane.empties || 0) + 1;
            job.avoid = [...(job.avoid || []), lane.model];
            job.tries++;
            if (lane.empties >= 2 && lanes.some((l) => l !== lane && !l.off)) {
              lane.off = true;
              liveLog(`🚫 ${lane.model} keeps returning empty answers for parts that have questions; not using it for this run`, 'warn');
            } else if (!lanes.some((l) => l !== lane && !l.off)) {
              addNextLane();
            }
            if (job.tries <= 3) {
              liveLog(`↻ ${opts.name || 'part'} ${job.i + 1}: ${lane.model} found nothing; trying another model`, 'warn');
              queue.unshift(job);
            } else {
              failed.push(job.i);
              if (opts.onFail) opts.onFail(job.i, e);
            }
            return;
          }
          if (isModelGone(e) || isDailyQuota(e)) {
            // The model can't be used (retired for your key, or today's free quota is used up): stop using it,
            // bring in the next helper model if there is one, and give the part back without counting a try.
            if (!lane.off) {
              lane.off = true;
              if (isDailyQuota(e)) markQuotaOut(lane.model); else markGone(lane.model);
              addNextLane();
              const left = lanes.filter((l) => !l.off).map((l) => l.model);
              const why = isDailyQuota(e)
                ? "used up today's free quota (resets at midnight Pacific time, about 1:30 pm IST)"
                : `isn't available for your API key (${(e.message.match(/"message":\s*"([^"]{0,90})/) || [, e.message.slice(0, 90)])[1]})`;
              liveLog(`🚫 ${lane.model} ${why}. ${left.length ? `Continuing with ${left.join(' + ')}.` : 'No other model left: switch provider at the top right (e.g. OpenRouter) and run again.'}`, 'error');
              if (typeof liveModel === 'function') liveModel({ ...setup, model: left[0] || setup.model });
            }
            queue.unshift(job);
            return;
          }
          if (isTransient(e) && job.tries < 6) {
            job.tries++;
            const wait = e.isRateLimit ? Math.min(e.retryAfter || 30, 65) : Math.min(5 * 2 ** (job.tries - 1), 45);
            const why = e.isRateLimit ? 'rate limited' : (/Failed to fetch|NetworkError/i.test(e.message) ? 'network error' : 'busy (' + (e.message.match(/\d{3}/) || ['5xx'])[0] + ')');
            lane.cooldown = Date.now() + wait * 1000;
            lane.limit = Math.max(1, Math.floor(lane.limit / 2));
            lane.strikes++;
            // Rate-limited 3 times in a row usually means that model's quota is used up for now: stop using it
            // for this run, as long as another model is still working.
            if (lane.strikes >= 3) {
              // Limited 3 times in a row: its quota is probably used up. Bring in the next model of this provider
              // (e.g. a Flash-Lite) if no other model is working, then stop using this one.
              if (!lanes.some((l) => l !== lane && !l.off)) {
                addNextLane();
              }
              if (lanes.some((l) => l !== lane && !l.off)) {
                lane.off = true; // for this run only (it may just be the per-minute limit)
                const left = lanes.filter((l) => !l.off).map((l) => l.model);
                liveLog(`🚫 ${lane.model} keeps hitting its limit (quota probably used up for now), switching to ${left.join(' + ')} for this run`, 'warn');
                if (typeof liveModel === 'function') liveModel({ ...setup, model: left[0] });
                queue.unshift(job);
                return;
              }
            }
            const others = lanes.filter((l) => l !== lane && !l.off).map((l) => l.model);
            liveLog(`⏸️ ${lane.model} ${why}: pausing it ${wait}s${others.length ? `, ${others.join(' + ')} keeps going` : ''} (${opts.name || 'part'} ${job.i + 1} goes back in the queue)`, 'warn');
            queue.unshift(job);
          } else {
            failed.push(job.i);
            if (opts.onFail) opts.onFail(job.i, e);
          }
        } finally {
          lane.inFlight--;
          active--;
          pump();
        }
      };
      pump();
    });
  }

  /**
   * Some models answer {"questions":[…]} or a bare array instead of {"items":[…]}, or call the number
   * "question_number". Accept all of those.
   */
  function pickItems(r) {
    let arr = Array.isArray(r) ? r : Array.isArray(r && r.items) ? r.items : null;
    if (!arr && r && typeof r === 'object') arr = Object.values(r).find((v) => Array.isArray(v) && v.some((x) => x && typeof x === 'object')) || null;
    return (arr || []).filter((x) => x && typeof x === 'object').map((x) => ({
      ...x, q: x.q ?? x.question_number ?? x.questionNumber ?? x.number ?? x.qno ?? x.id,
    }));
  }
  /** How many question-number markers ("Q.12)", "12.", "Question 12") a text part seems to contain. */
  function questionMarkers(text) {
    return (String(text).match(/(^|\n)\s*(?:Q(?:uestion)?\s*\.?\s*)?\d{1,3}\s*[).:]/gi) || []).length;
  }

  /** One chunk → items[]. If the model returns broken JSON (often truncation), retries once as two halves. */
  async function extractChunk(buildPrompt, text, setup, onWait, depth = 0, label = '', llmOpts = {}) {
    try {
      const r = await llmJson(buildPrompt(text), setup, onWait, label, llmOpts);
      return pickItems(r);
    } catch (e) {
      if (!e.isRateLimit && depth < 1 && /Invalid JSON|Empty response/.test(e.message) && text.length > 2500) {
        const mid = Math.floor(text.length / 2);
        liveLog(`✂️ ${label}reply was cut off, retrying as two halves`, 'warn');
        const a = await extractChunk(buildPrompt, text.slice(0, mid + 600), setup, onWait, depth + 1, label + '(1/2) ', llmOpts);
        const b = await extractChunk(buildPrompt, text.slice(mid - 600), setup, onWait, depth + 1, label + '(2/2) ', llmOpts);
        return a.concat(b);
      }
      throw e;
    }
  }

  function solutionPrompt(type, numQ, text) {
    const tax = api().TAXONOMY[type] || api().TAXONOMY.GS;
    return `You are reading part of a UPSC Prelims ${type} answer key / solution booklet (questions are numbered 1 to ${numQ}).
Extract EVERY question whose correct answer appears in this text.
Return JSON: {"items":[{"q":<question number>,"start":"<the first 12 words of this question's block in the text, copied EXACTLY as printed (same words, numbers and punctuation), e.g. where it says Q.12 or 12.>","answer":"A|B|C|D","stem":"<first 200 characters of the question, if the question text is present, else empty>","explanation":"<the solution's explanation condensed to at most 350 characters; keep the key facts>","subject":"<one of: ${Object.keys(tax).join(', ')}>","theme":"<one theme of that subject from this map: ${JSON.stringify(tax)}>","topic":"<specific topic in 2-6 words>"}]}
Rules: "answer" is the option LETTER (convert (a)/1 to A, etc.). If a question's answer is not stated, leave it out. Never invent answers.
TEXT:
"""
${text}
"""`;
  }

  function questionPrompt(wanted, text) {
    return `You are reading part of a UPSC Prelims question paper.
Extract ONLY these question numbers, if they appear in this text: ${JSON.stringify(wanted)}.
Return JSON: {"items":[{"q":<question number>,"question":"<full question text, including numbered statements, one per line>","options":{"A":"...","B":"...","C":"...","D":"..."}}]}
Copy the text faithfully. If none of the wanted questions appear, return {"items":[]}.
TEXT:
"""
${text}
"""`;
  }

  const TAG_WORDS = { E3: 'sure (E3)', E2: '50:50 (E2)', E1: 'picked from 3 (E1)', E0: 'pure guess (E0)' };
  function lackedPrompt(batch) {
    const items = batch.map((q) => ({
      q: q.q,
      category: { wrong: 'answered wrong', overconfident: 'answered wrong although marked SURE', lucky: 'answered correctly but was unsure',
        unmarked: 'answered correctly, confidence not marked', left: 'not attempted' }[q.bucket],
      confidence: TAG_WORDS[levelOf(q.tags)] || 'not marked',
      question: String(q.question || q.stem || '').slice(0, 1500),
      options: q.options || undefined,
      student_answer: q.response || 'not attempted',
      correct_answer: q.key,
      official_solution: String(q.solutionText || q.explanation || '').slice(0, 2500),
    }));
    return `You are a UPSC Prelims mentor reviewing a student's mock test. For EACH question below, say precisely where the student lacked.
- answered wrong: which fact, statement or concept they misjudged, and why their chosen option is wrong.
- answered wrong although marked sure: the belief they held confidently that is incorrect.
- answered correctly but unsure / not marked: what they must firm up so it is not a guess next time.
- not attempted: the specific knowledge that would have solved it.
Be concrete (name the statement, article, fact or number). No generic advice. Use the official solution.
Return JSON: {"items":[{"q":<number>,"lacked":"<1-2 sentences>","fix":"<one short line: what to revise or remember>"}]}
QUESTIONS: ${JSON.stringify(items)}`;
  }

  function summaryPrompt(a) {
    const s = a.stats;
    const compact = {
      paper: a.type, score: a.score, counts: s.overall, confidence: s.byLevel, trick: s.addons.T, revised: s.addons.R,
      subjects: Object.fromEntries(Object.entries(s.bySubject).map(([k, v]) => [k, { ...v, themes: undefined }])),
      weakTopics: s.weakTopics, breakEvenAccuracy: s.breakEven,
    };
    return `You are a UPSC Prelims mentor. Review this mock test analysis.
Tags: E3 = sure, E2 = 50:50, E1 = picked from 3, E0 = pure guess, T = trick used, R = revised answer. "lucky" = correct but unsure; "overconfident" = wrong though marked sure.
Return JSON: {"headline":"<one sentence>","insights":["<4 short, specific insights that quote the numbers>"],"actions":["<3 concrete next steps for the next test>"]}
DATA: ${JSON.stringify(compact)}`;
  }

  // =====================================================================
  // Pipeline run
  // =====================================================================
  let steps = [];
  // Live panel (progress bar + timer + log) for the current run.
  const live = { t0: 0, timer: null, lines: [], running: false, phases: {} };
  const PHASE_WEIGHT = { pdf: 5, key: 45, qtext: 20, lacked: 15, summary: 5, save: 10 };
  function fmtClock(ms) { const s = Math.floor(ms / 1000); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; }
  function liveLog(text, level = 'info') {
    if (!live.t0) return;
    live.lines.push({ t: Date.now() - live.t0, text, level });
    const el = $id('pp-log');
    if (!el) return;
    const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 20;
    const row = document.createElement('div');
    row.className = 'pp-log-' + level;
    row.textContent = `[${fmtClock(Date.now() - live.t0)}] ${text}`;
    el.appendChild(row);
    if (atBottom) el.scrollTop = el.scrollHeight;
  }
  function liveModel(setup) {
    const el = $id('pp-live-model');
    if (el) el.textContent = `🤖 ${(PROVIDERS[setup.provider] || {}).name || setup.provider} · ${laneModels(setup).join(' + ')}`;
  }
  function livePhase(name, frac) {
    live.phases[name] = Math.max(0, Math.min(1, frac));
    const done = Object.entries(PHASE_WEIGHT).reduce((n, [k, w]) => n + w * (live.phases[k] || 0), 0);
    const bar = $id('pp-live-fill');
    if (bar) bar.style.width = Math.round(done) + '%';
    const pctEl = $id('pp-live-pct');
    if (pctEl) pctEl.textContent = Math.round(done) + '%';
  }
  function liveStart(title) {
    live.t0 = Date.now(); live.lines = []; live.phases = {}; live.running = true;
    const el = $id('pp-live');
    if (!el) return;
    el.hidden = false;
    el.innerHTML = `
      <div class="pp-live-head"><span class="pp-live-dot"></span><b id="pp-live-title">${esc(title)}</b>
        <span class="pp-live-model" id="pp-live-model"></span><span class="pp-live-time" id="pp-live-time">00:00</span><span class="pp-live-pct" id="pp-live-pct">0%</span></div>
      <div class="pp-live-bar"><span id="pp-live-fill"></span></div>
      <div class="pp-muted pp-live-note">Runs in this browser tab. Keep it open; refreshing or closing the tab stops the run.</div>
      <div class="pp-log" id="pp-log"></div>
      <div class="pp-live-actions"><button type="button" class="p-btn p-btn-ghost" id="pp-log-copy">Copy log</button></div>`;
    $id('pp-log-copy').addEventListener('click', () => {
      const text = live.lines.map((l) => `[${fmtClock(l.t)}] ${l.text}`).join('\n');
      navigator.clipboard.writeText(text).then(() => { $id('pp-log-copy').textContent = '✅ Copied'; }, () => {});
    });
    clearInterval(live.timer);
    live.timer = setInterval(() => { const t = $id('pp-live-time'); if (t) t.textContent = fmtClock(Date.now() - live.t0); }, 1000);
  }
  function liveEnd(ok, msg) {
    live.running = false;
    clearInterval(live.timer);
    const el = $id('pp-live');
    if (el) el.classList.toggle('pp-live-failed', !ok), el.classList.add('pp-live-done');
    const title = $id('pp-live-title');
    if (title) title.textContent = msg;
    if (ok) Object.keys(PHASE_WEIGHT).forEach((k) => livePhase(k, 1));
  }
  window.addEventListener('beforeunload', (e) => { if (live.running) { e.preventDefault(); e.returnValue = ''; } });
  /** "Q12–Q18 · e.g. Q12=B, Q13=D" for the log. */
  function itemsSummary(items) {
    const qs = items.map((x) => parseInt(x.q, 10)).filter(Boolean).sort((a, b) => a - b);
    if (!qs.length) return 'no questions found in this part';
    const sample = items.filter((x) => x.answer).slice(0, 4).map((x) => `Q${x.q}=${normAnswer(x.answer)}`).join(', ');
    return `${items.length} question${items.length === 1 ? '' : 's'} (Q${qs[0]}–Q${qs[qs.length - 1]})${sample ? ' · e.g. ' + sample : ''}`;
  }
  /** Test to pre-select when Analyse opens (set by Log Test's "Analyse this test now →"). */
  let pendingTestId = null;
  function progress(id, text, state) {
    const s = steps.find((x) => x.id === id);
    if (s) Object.assign(s, { text, state });
    else steps.push({ id, text, state });
    const el = $id('pp-progress');
    if (!el) return;
    el.innerHTML = steps.map((x) =>
      `<div class="pp-step pp-${x.state}"><span>${x.state === 'done' ? '✅' : x.state === 'error' ? '⛔' : x.state === 'warn' ? '⚠️' : '⏳'}</span> ${esc(x.text)}</div>`
    ).join('');
  }

  async function fileOrVault(inputId, path, label) {
    const f = $id(inputId).files[0];
    if (f) return { file: f, fromVault: false };
    const blob = await vaultGetBlob(path);
    if (!blob) throw new Error(`Upload the ${label} PDF (none is saved in the vault for this test yet).`);
    return { file: new File([blob], path.split('/').pop(), { type: 'application/pdf' }), fromVault: true };
  }

  async function runPipeline() {
    const P = api();
    const testId = $id('pp-test').value;
    saveDetailsLocal(testId); // use whatever is in the details form
    const test = P.pGetTests().find((t) => t.id === testId);
    if (!test) { alert('Pick a test first.'); return; }
    const btn = $id('pp-run');
    btn.disabled = true;
    steps = [];
    $id('pp-report').innerHTML = '';
    const base = `tests/${test.id}`;
    const onWait = (s) => progress('wait', `AI provider busy or rate limiting: waiting ${s}s, then continuing…`, 'warn');
    liveStart(`Analysing ${test.name}…`);
    lastGoodModel = null;
    lastGood = null;
    try {
      const setup = llmSetup();
      const n = P.qCount(test.type, test.numQ);
      liveModel(setup);
      liveLog(`🤖 ${(PROVIDERS[setup.provider] || {}).name || setup.provider} · main model ${setup.model}${laneModels(setup).length > 1 ? ` · helper ${laneModels(setup)[1]} (parts are shared, so one model's rate limit doesn't stall the run)` : ''}`);
      liveLog(`Test ${test.id} · ${n} questions · ${Object.keys(test.responses || {}).length} answered`);

      progress('pdf', 'Reading PDFs…', 'run');
      livePhase('pdf', 0.2);
      const qp = await fileOrVault('pp-qp', `${base}/qp.pdf`, 'question paper');
      const sol = await fileOrVault('pp-sol', `${base}/solution.pdf`, 'answer key / solution');
      const [qpPages, solPages] = await Promise.all([pdfPages(qp.file), pdfPages(sol.file)]);
      progress('pdf', `Read ${qpPages.length} QP pages and ${solPages.length} solution pages.`, 'done');
      livePhase('pdf', 1);
      liveLog(`📄 Read ${qpPages.length} QP pages (${qpPages.join('').length.toLocaleString()} chars)${qp.fromVault ? ' from GitHub' : ''} and ${solPages.length} solution pages (${solPages.join('').length.toLocaleString()} chars)${sol.fromVault ? ' from GitHub' : ''}`);

      // 1) Answer key, explanations, subject/topic for every question
      // Bigger chunks + several AI calls at once (was: small chunks one by one, ~10+ min for a long solution booklet).
      const solChunks = chunkPages(solPages, 20000, 1500);
      let solItems = [];
      const haveAll = () => {
        const m = mergeItems(solItems);
        for (let q = 1; q <= n; q++) if (!(m[q] && m[q].answer && m[q].subject)) return false;
        return true;
      };
      let solDone = 0;
      const solFailed = [];
      progress('key', `Extracting answer key and topics… 0/${solChunks.length} parts`, 'run');
      const lanes = laneModels(setup);
      liveLog(`🔑 Answer key: solution split into ${solChunks.length} parts · ${lanes.length > 1 ? `shared between ${lanes.join(' + ')}` : lanes[0]}`);
      const solPart = async (chunk, i, cs) => {
        const label = `Key part ${i + 1}/${solChunks.length}: `;
        const t0 = Date.now();
        liveLog(`→ ${label}sent ${chunk.length.toLocaleString()} chars to ${cs.model}`);
        const items = await extractChunk((t) => solutionPrompt(test.type, n, t), chunk, cs, onWait, 0, label, { noRetry: true });
        if (!items.some((x) => normAnswer(x.answer)) && questionMarkers(chunk) >= 2) {
          const e = new Error(`${cs.model} found no answers in a part that has questions`);
          e.emptySuspect = true;
          throw e;
        }
        solItems = solItems.concat(items);
        solDone++;
        livePhase('key', solDone / solChunks.length);
        progress('key', `Extracting answer key and topics… ${solDone}/${solChunks.length} parts`, 'run');
        liveLog(`← ${label}${itemsSummary(items)} in ${((Date.now() - t0) / 1000).toFixed(1)}s · ${cs.model}`, 'ok');
      };
      const onSolFail = (i, e) => liveLog(`⛔ Key part ${i + 1}: ${e.message.slice(0, 160)}`, 'error');
      solFailed.push(...await runScheduled(solChunks, setup, solPart, { stop: haveAll, onFail: onSolFail, name: 'key part' }));
      // One more round for failed parts, unless we already have every answer.
      if (solFailed.length && !haveAll()) {
        liveLog(`↻ Retrying ${solFailed.length} failed key part(s) once more…`, 'warn');
        await runScheduled(solFailed.map((i) => solChunks[i]), setup,
          (chunk, j, cs) => solPart(chunk, solFailed[j], cs), { stop: haveAll, onFail: onSolFail, name: 'key part' });
      }
      if (haveAll() && solDone < solChunks.length) liveLog(`⏭️ All ${n} answers found; skipped the remaining ${solChunks.length - solDone} parts`, 'ok');
      livePhase('key', 1);
      const sol_ = mergeItems(solItems);
      if (!Object.keys(sol_).length) throw new Error('The AI returned no answers for any part. See the log above; try again in a few minutes or pick another model.');

      // Manual keys (Answer Key pane) win; extracted keys fill the gaps.
      const manualKeys = manualKeysOf(test);
      const keys = {};
      const mismatches = [];
      const missingKeys = [];
      for (let i = 0; i < n; i++) {
        const manual = normAnswer(manualKeys[i]);
        const extracted = sol_[i + 1] && sol_[i + 1].answer;
        if (manual && extracted && manual !== extracted) mismatches.push(i + 1);
        const k = manual || extracted || '';
        if (k) keys[i] = k; else missingKeys.push(i + 1);
      }
      progress('key', `Answer key: ${n - missingKeys.length}/${n} found${mismatches.length ? `, ${mismatches.length} differ from your manual key (kept yours)` : ''}.`,
        missingKeys.length > n * 0.1 ? 'warn' : 'done');
      if (missingKeys.length === n) throw new Error('No answers found in the solution PDF. Is it the right file?');
      const lastFound = Math.max(0, ...Object.keys(sol_).map(Number).filter((q) => sol_[q].answer));
      if (lastFound && lastFound < n * 0.9 && missingKeys.every((q) => q > lastFound)) {
        progress('count', `The solution only has answers up to Q${lastFound}, but this test is set to ${n} questions. If it really has ${lastFound}, change "Number of questions" in Test details and run again.`, 'warn');
      }
      if (Object.keys(sol_).some((q) => Number(q) > n && sol_[q].answer)) {
        progress('count', `The solution has answers beyond Q${n}. If the test has more questions, change "Number of questions" in Test details and run again.`, 'warn');
      }

      // 2) Classify every question against your OMR
      const questions = buildQuestions(test, keys, sol_);
      // Exact solution text per question (cut from the PDF text by code, so it is word-for-word).
      const starts = {};
      Object.entries(sol_).forEach(([q, it]) => { if (it.start) starts[q] = it.start; });
      const blocks = locateBlocks(solPages.join('\n'), starts);
      questions.forEach((q) => { if (blocks[q.q]) q.solutionText = blocks[q.q]; });
      liveLog(`📄 Exact solution text matched for ${Object.keys(blocks).length}/${n} questions`, Object.keys(blocks).length >= n * 0.8 ? 'ok' : 'warn');

      // Key check without AI: read "Ans: (b)" from each verbatim block. The printed answer beats the AI's reading.
      const keyCheck = { verified: 0, corrected: [], aiOnly: [] };
      questions.forEach((q) => {
        const manual = normAnswer(manualKeys[q.q - 1]);
        const bn = blockNumber(q.solutionText);
        const printed = q.solutionText && (!bn || bn === q.q) ? keyFromBlock(q.solutionText) : '';
        q.aiKey = (sol_[q.q] && sol_[q.q].answer) || '';
        q.printedKey = printed;
        if (manual) return;
        if (!printed) { if (q.key) keyCheck.aiOnly.push(q.q); return; }
        if (printed === q.key) { keyCheck.verified++; return; }
        keyCheck.corrected.push(`Q${q.q} ${q.key || '–'}→${printed}`);
        q.key = printed;
        keys[q.q - 1] = printed;
        q.bucket = bucketOf(q.response, printed, q.tags, P.SURE_TAGS, P.UNSURE_TAGS);
      });
      liveLog(`🔎 Key check (read from the PDF text, no AI): ${keyCheck.verified} confirmed` +
        (keyCheck.corrected.length ? ` · ${keyCheck.corrected.length} AI answers corrected: ${keyCheck.corrected.join(', ')}` : '') +
        (keyCheck.aiOnly.length ? ` · ${keyCheck.aiOnly.length} not printed in a readable form, AI answer kept: Q${keyCheck.aiOnly.join(', Q')}` : ''),
        keyCheck.corrected.length || keyCheck.aiOnly.length > n * 0.2 ? 'warn' : 'ok');

      // 3) Full question text + options, only for Mistake Book questions
      // Every question with a key, so E3 (sure & correct) questions can be reviewed in the Mistake Book too.
      const wanted = questions.filter((q) => BOOK_BUCKETS.includes(q.bucket)).map((q) => q.q);
      if (wanted.length) {
        // Smaller parts than the solution: the reply repeats the full question text + options, so it's long.
        const qpChunks = chunkPages(qpPages, 9000, 1000);
        let qItems = [];
        const stillWanted = () => {
          const found = new Set(qItems.map((x) => parseInt(x.q, 10)));
          return wanted.filter((q) => !found.has(q));
        };
        let qDone = 0;
        progress('qtext', `Reading question text for ${wanted.length} questions… 0/${qpChunks.length} parts`, 'run');
        liveLog(`📝 Question text: QP split into ${qpChunks.length} parts`);
        await runScheduled(qpChunks, setup, async (chunk, i, cs) => {
          const still = stillWanted();
          if (!still.length) return;
          const label = `QP part ${i + 1}/${qpChunks.length}: `;
          const t0 = Date.now();
          liveLog(`→ ${label}looking for ${still.length} questions with ${cs.model}`);
          const got = (await extractChunk((t) => questionPrompt(still, t), chunk, cs, onWait, 0, label, { noRetry: true }))
            .filter((x) => still.includes(parseInt(x.q, 10)));
          qItems = qItems.concat(got);
          qDone++;
          livePhase('qtext', qDone / qpChunks.length);
          progress('qtext', `Reading question text for ${wanted.length} questions… ${qDone}/${qpChunks.length} parts`, 'run');
          liveLog(`← ${label}${got.length} question texts in ${((Date.now() - t0) / 1000).toFixed(1)}s · ${cs.model}`, 'ok');
        }, {
          stop: () => !stillWanted().length,
          name: 'QP part',
          onFail: (i, e) => liveLog(`⛔ QP part ${i + 1}: ${e.message.slice(0, 160)} (those questions just won't have text)`, 'error'),
        });
        livePhase('qtext', 1);
        const qMap = mergeItems(qItems);
        questions.forEach((q) => {
          const m = qMap[q.q];
          if (m && m.question) { q.question = m.question; q.options = m.options || null; }
        });
        const noText = wanted.filter((q) => !(qMap[q] && qMap[q].question));
        progress('qtext', `Question text found for ${wanted.length - noText.length}/${wanted.length} questions.`, noText.length ? 'warn' : 'done');
      }

      // 3b) "Where you lacked": one or two lines per question you got wrong, were unsure about, or left.
      const lackTargets = questions.filter((q) => ['wrong', 'overconfident', 'lucky', 'unmarked', 'left'].includes(q.bucket));
      if (lackTargets.length) {
        const batches = [];
        for (let i = 0; i < lackTargets.length; i += 6) batches.push(lackTargets.slice(i, i + 6));
        let lDone = 0;
        progress('lacked', `Working out where you lacked… 0/${lackTargets.length} questions`, 'run');
        liveLog(`🔍 Where you lacked: ${lackTargets.length} questions in ${batches.length} batches`);
        await runScheduled(batches, setup, async (batch, i, cs) => {
          const label = `Lacked batch ${i + 1}/${batches.length}: `;
          const t0 = Date.now();
          liveLog(`→ ${label}Q${batch.map((q) => q.q).join(', Q')} to ${cs.model}`);
          const r = await llmJson(lackedPrompt(batch), cs, onWait, label, { noRetry: true });
          const byQ = new Map(((r && r.items) || []).map((x) => [parseInt(x.q, 10), x]));
          batch.forEach((q) => {
            const x = byQ.get(q.q);
            if (x && x.lacked) { q.lacked = String(x.lacked).trim(); q.fix = String(x.fix || '').trim(); }
          });
          lDone += batch.length;
          livePhase('lacked', lDone / lackTargets.length);
          progress('lacked', `Working out where you lacked… ${lDone}/${lackTargets.length} questions`, 'run');
          liveLog(`← ${label}${byQ.size} notes in ${((Date.now() - t0) / 1000).toFixed(1)}s · ${cs.model}`, 'ok');
        }, {
          name: 'lacked batch',
          onFail: (i, e) => liveLog(`⛔ Lacked batch ${i + 1}: ${e.message.slice(0, 160)} (those cards just won't have the note)`, 'error'),
        });
        const got = lackTargets.filter((q) => q.lacked).length;
        progress('lacked', `"Where you lacked" written for ${got}/${lackTargets.length} questions.`, got < lackTargets.length ? 'warn' : 'done');
      }
      livePhase('lacked', 1);

      // 4) Analysis
      progress('stats', 'Building analysis…', 'run');
      const scored = P.scoreTest(test.responses || {}, keys, test.type, test.numQ);
      const analysis = {
        version: 1, testId: test.id, ...detailsOf(test), type: test.type, numQ: n,
        generatedAt: new Date().toISOString(), model: `${setup.provider}/${setup.model}`,
        score: scored.score, total: scored.total,
        files: { qp: `${base}/qp.pdf`, solution: `${base}/solution.pdf` },
        omr: { responses: test.responses || {}, tags: test.tags || {} },
        keyMismatches: mismatches, missingKeys, keyCheck,
        stats: computeStats(questions, P.SCORE_CORRECT, P.SCORE_WRONG),
        summary: null,
        questions,
      };
      liveLog(`📊 Score ${scored.score}/${scored.total} · asking ${lastGoodModel || setup.model} for feedback…`);
      try {
        analysis.summary = await llmJson(summaryPrompt(analysis), { ...setup, ...(lastGood || {}) }, onWait, 'Feedback: ');
        liveLog(`← Feedback (${lastGoodModel || setup.model}): "${String(analysis.summary.headline || '').slice(0, 140)}"`, 'ok');
        livePhase('summary', 1);
        progress('stats', 'Analysis and AI feedback ready.', 'done');
      } catch (e) {
        progress('stats', 'Analysis ready (AI feedback skipped: ' + e.message.slice(0, 80) + ').', 'warn');
      }

      // 5) Show the result straight away, then save to the vault. The analysis is saved first (it's what matters);
      // a PDF that fails to upload is only a warning. If saving fails, a Retry button saves the same result again
      // (no need to re-run the AI).
      renderReport($id('pp-report'), analysis);
      const saveAll = async () => {
        progress('save', `Saving to GitHub (${vaultRepo()})…`, 'run');
        liveLog(`💾 Saving to GitHub (${vaultRepo()})…`);
        await vaultPut(`${base}/analysis.json`, textToB64(JSON.stringify(analysis, null, 1)), `${test.id}: analysis + mistakes`);
        const index = (await vaultGetJson('index.json')) || [];
        const entry = indexEntry(analysis);
        const at = index.findIndex((x) => x.testId === test.id);
        if (at >= 0) index[at] = entry; else index.push(entry);
        await vaultPut('index.json', textToB64(JSON.stringify(index, null, 1)), `index: ${test.id}`);
        cache.set(test.id, analysis);
        indexCache = index;
        for (const [f, path, label] of [[qp, `${base}/qp.pdf`, 'question paper'], [sol, `${base}/solution.pdf`, 'answer key + solution']]) {
          if (f.fromVault) continue;
          try { await vaultPut(path, bufToB64(await f.file.arrayBuffer()), `${test.id}: ${label}`); }
          catch (err) { liveLog(`⚠️ Couldn't upload the ${label} PDF (${err.message.slice(0, 100)}); the analysis is saved.`, 'warn'); }
        }
        progress('save', 'Saved to GitHub.', 'done');
        liveLog('✅ Saved to GitHub', 'ok');
      };
      try {
        await saveAll();
      } catch (err) {
        liveLog(`⛔ Saving to GitHub failed: ${err.message}. Your analysis is still on screen; tap "Retry saving".`, 'error');
        progress('save', `Not saved to GitHub: ${err.message}`, 'error');
        const retry = document.createElement('button');
        retry.className = 'p-btn p-btn-primary';
        retry.textContent = '↻ Retry saving to GitHub';
        retry.addEventListener('click', async () => {
          retry.disabled = true;
          try { await saveAll(); retry.remove(); } catch (e2) { liveLog(`⛔ Still not saved: ${e2.message}`, 'error'); retry.disabled = false; }
        });
        const prog = $id('pp-progress');
        if (prog) prog.appendChild(retry);
      }

      const tests = P.pGetTests();
      const t = tests.find((x) => x.id === test.id);
      if (t) {
        t.aiKeys = { ...keys }; // what the analysis used; your typed key (t.keys) stays untouched
        t.subjects = t.subjects || {};
        questions.forEach((q) => {
          const i = q.q - 1;
          if (q.subject && !(t.subjects[i] && t.subjects[i].subject)) t.subjects[i] = { subject: q.subject, theme: q.theme, subtheme: q.topic };
        });
        t.scored = P.scoreTest(t.responses || {}, keys, t.type, t.numQ);
        t.vaultAnalysis = `${base}/analysis.json`;
        P.pSaveTests(tests);
      }
      liveEnd(true, `Done in ${fmtClock(Date.now() - live.t0)}: ${scored.score}/${scored.total}`);
    } catch (e) {
      console.error(e);
      progress('fail', e.message, 'error');
      liveLog(`⛔ Stopped: ${e.message}`, 'error');
      liveEnd(false, 'Stopped: see the log');
    } finally {
      btn.disabled = false;
      steps = steps.filter((s) => s.id !== 'wait');
    }
  }

  /** One record per question. info[q] = { subject, theme, topic, explanation, stem } (from the solution PDF or your manual tagging). */
  function buildQuestions(test, keys, info) {
    const P = api();
    const n = P.qCount(test.type, test.numQ);
    const tax = P.TAXONOMY[test.type] || P.TAXONOMY.GS;
    const questions = [];
    for (let i = 0; i < n; i++) {
      const tags = P.getExamTags(test.tags, i);
      const resp = normAnswer(test.responses && test.responses[i]);
      const s = info[i + 1] || {};
      const subject = tax[s.subject] ? s.subject : '';
      const theme = subject && tax[subject].includes(s.theme) ? s.theme : '';
      questions.push({
        q: i + 1, response: resp, key: keys[i] || '', tags, trickRef: P.getTrickRef(test.tags, i) || '',
        bucket: bucketOf(resp, keys[i] || '', tags, P.SURE_TAGS, P.UNSURE_TAGS),
        subject, theme, topic: s.topic || '', explanation: s.explanation || '', question: s.stem || '', options: null,
      });
    }
    return questions;
  }

  /**
   * "Lite" analysis from what this browser already has (OMR, manual key, manual subjects), with no PDFs or AI.
   * Used by "Sync old tests" so Progress covers your full history. Re-running Analyse Test later replaces it.
   */
  /** Old tests (saved before "Number of questions" existed): last question that has a key or an answer. */
  function inferQCount(test) {
    const P = api();
    if (test.numQ) return P.qCount(test.type, test.numQ);
    const idx = [...Object.keys(test.keys || {}), ...Object.keys(test.responses || {})].map(Number).filter((i) => i >= 0);
    return idx.length ? Math.min(160, Math.max(...idx) + 1) : P.qCount(test.type);
  }

  const LITE_VERSION = 2; // bump to rebuild synced tests when the sync logic changes

  function liteAnalysis(test) {
    const P = api();
    const n = inferQCount(test);
    const keys = {};
    const missingKeys = [];
    for (let i = 0; i < n; i++) {
      const k = normAnswer(test.keys && test.keys[i]);
      if (k) keys[i] = k; else missingKeys.push(i + 1);
    }
    const info = {};
    Object.entries(test.subjects || {}).forEach(([i, s]) => {
      if (s) info[Number(i) + 1] = { subject: s.subject, theme: s.theme, topic: s.subtheme || '' };
    });
    const questions = buildQuestions(test, keys, info);
    const scored = P.scoreTest(test.responses || {}, keys, test.type, test.numQ);
    return {
      version: 1, lite: true, liteVersion: LITE_VERSION, testId: test.id, ...detailsOf(test), type: test.type, numQ: n,
      generatedAt: new Date().toISOString(), model: 'none (synced from this browser)',
      score: scored.score, total: scored.total,
      files: { qp: `tests/${test.id}/qp.pdf`, solution: `tests/${test.id}/solution.pdf` },
      omr: { responses: test.responses || {}, tags: test.tags || {} },
      keyMismatches: [], missingKeys,
      stats: computeStats(questions, P.SCORE_CORRECT, P.SCORE_WRONG),
      summary: null,
      questions,
    };
  }

  /**
   * Your typed answer key. Before keysManual existed, the analysis copied AI keys into test.keys, so for an
   * already-analysed test those only count as yours once you submit the Answer Key pane.
   */
  function manualKeysOf(t) {
    return t && (t.keysManual || !t.vaultAnalysis) ? (t.keys || {}) : {};
  }

  /**
   * Re-score a saved analysis with your current answer key and OMR, no AI: rebuilds each question's key and
   * category, the score and all stats, then saves analysis.json + index.json. Key priority: yours > printed in
   * the solution PDF > AI's reading.
   */
  async function rescore(testId) {
    const P = api();
    const tests = P.pGetTests();
    const t = tests.find((x) => x.id === testId);
    if (!t) throw new Error('This test is not in this browser (Log Test history).');
    const a = await loadAnalysis(testId);
    if (!a) throw new Error('No saved analysis for this test yet. Run Analyse first.');
    const manual = manualKeysOf(t);
    const keys = {};
    const mismatches = [];
    const missingKeys = [];
    const changed = [];
    a.questions.forEach((q) => {
      const i = q.q - 1;
      const mine = normAnswer(manual[i]);
      const fromPdf = q.printedKey || q.aiKey || (a.lite ? '' : q.key) || '';
      const key = mine || fromPdf;
      if (mine && fromPdf && mine !== fromPdf) mismatches.push(q.q);
      if (!key) missingKeys.push(q.q);
      const resp = normAnswer(t.responses && t.responses[i]);
      const tags = P.getExamTags(t.tags, i);
      const bucket = bucketOf(resp, key, tags, P.SURE_TAGS, P.UNSURE_TAGS);
      if (key !== q.key || resp !== q.response || bucket !== q.bucket) changed.push(q.q);
      Object.assign(q, { key, response: resp, tags, trickRef: P.getTrickRef(t.tags, i) || '', bucket });
      if (key) keys[i] = key;
    });
    const scored = P.scoreTest(t.responses || {}, keys, a.type, a.numQ);
    const before = a.score;
    Object.assign(a, {
      score: scored.score, total: scored.total, keyMismatches: mismatches, missingKeys,
      omr: { responses: t.responses || {}, tags: t.tags || {} },
      stats: computeStats(a.questions, P.SCORE_CORRECT, P.SCORE_WRONG), rescoredAt: new Date().toISOString(),
    });
    if (a.summary && before !== a.score) a.summary.staleScore = before;
    await vaultPut(`tests/${testId}/analysis.json`, textToB64(JSON.stringify(a, null, 1)), `${testId}: re-scored with answer key`);
    const index = await loadIndex(true);
    const at = index.findIndex((x) => x.testId === testId);
    if (at >= 0) index[at] = indexEntry(a); else index.push(indexEntry(a));
    await vaultPut('index.json', textToB64(JSON.stringify(index, null, 1)), `index: ${testId} re-scored`);
    cache.set(testId, a);
    t.aiKeys = keys;
    t.scored = scored;
    P.pSaveTests(tests);
    return { analysis: a, before, after: a.score, changed, mismatches, missingKeys };
  }

  function indexEntry(a) {
    const o = a.stats.overall;
    return {
      testId: a.testId, name: a.name, date: a.date, type: a.type, numQ: a.numQ, series: a.series || '', testNo: a.testNo || '',
      official: !!a.official, lite: !!a.lite, liteVersion: a.liteVersion || (a.lite ? 1 : undefined), score: a.score, total: a.total,
      counts: { wrong: o.wrong - o.overconfident, overconfident: o.overconfident, lucky: o.lucky, unmarked: o.unmarked, left: o.left },
      generatedAt: a.generatedAt,
    };
  }

  // =====================================================================
  // Rendering helpers
  // =====================================================================
  const TONES = 6;
  function toneOf(s) {
    let h = 0;
    for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return h % TONES;
  }
  const tagChips = (q) => q.tags.map((t) => `<span class="tag-chip tag-${esc(t)}">${esc(t === 'T' && q.trickRef ? 'T:' + q.trickRef : t)}</span>`).join('');
  const bar = (p, cls) => `<span class="pp-bar"><span class="${cls}" style="width:${Math.max(0, Math.min(100, p))}%"></span></span>`;

  /** Report: every question of the test, colour-coded by category, with answers, key point, lacked note, exact solution. */
  function questionList(a) {
    const qs = (a.questions || []).filter((q) => q.bucket !== 'nokey');
    if (!qs.length) return '';
    const order = ['wrong', 'overconfident', 'lucky', 'unmarked', 'left', 'solid'];
    const chips = [['', `All ${qs.length}`], ...order.map((b) => [b, `${BUCKETS[b].icon} ${BUCKETS[b].label} ${qs.filter((q) => q.bucket === b).length}`])]
      .filter(([b], i) => i === 0 || qs.some((q) => q.bucket === b))
      .map(([b, label]) => `<button class="pp-chip pp-cat ${b ? 'pp-b-' + b : ''} ${b === '' ? 'active' : ''}" data-qf="${b}">${esc(label)}</button>`).join('');
    const rows = qs.slice().sort((x, y) => x.q - y.q).map((x) => {
      const item = { ...x, testName: a.name, testDate: a.date };
      return `<details class="pp-qrow pp-qrow-${x.bucket}" data-bucket="${x.bucket}">
        <summary><span class="pp-qn">Q${x.q}</span><span class="pp-bucket pp-b-${x.bucket}">${BUCKETS[x.bucket].icon} ${BUCKETS[x.bucket].label}</span>
          <span class="pp-qans">${x.response ? `<b class="${x.response === x.key ? 'pp-pos' : 'pp-neg'}">${esc(x.response)}</b>` : '<span class="pp-muted">—</span>'} → <b class="pp-pos">${esc(x.key)}</b></span>
          ${tagChips(x)}<span class="pp-qsubj">${esc(x.subject || '')}${x.theme ? ' › ' + esc(x.theme) : ''}</span>
          <span class="pp-qline">${esc(x.lacked || x.explanation || '')}</span></summary>
        <div class="pp-qbody">${qBody(item)}</div>
      </details>`;
    }).join('');
    return `<div class="pp-card pp-qlist-wrap" data-f=""><b>All ${qs.length} questions</b> <span class="pp-muted">tap a row for the question, where you lacked and the exact solution</span>
      <div class="pp-cats" style="margin-top:8px;">${chips}</div><div class="pp-qlist">${rows}</div></div>`;
  }

  function renderReport(el, a) {
    const s = a.stats;
    const o = s.overall;
    const acc = pct(o.correct, o.attempted);
    const sum = a.summary || {};
    const levelRows = LEVELS.map((l) => ({ l, c: s.byLevel[l] })).filter((r) => r.c.attempted)
      .map(({ l, c }) => {
        const a2 = pct(c.correct, c.attempted);
        const verdict = l === 'E3'
          ? (c.wrong ? `${c.wrong} wrong though sure` : 'all correct')
          : l === 'untagged' ? 'tag these next time'
          : (a2 / 100 >= s.breakEven ? '✅ guessing paid' : '⛔ cost you marks');
        return `<tr><td>${esc(LEVEL_LABEL[l])}</td><td>${c.attempted}</td><td>${bar(a2, 'pp-fill')} ${a2}%</td><td class="${c.net >= 0 ? 'pp-pos' : 'pp-neg'}">${c.net}</td><td>${esc(verdict)}</td></tr>`;
      }).join('');
    const addonRows = [['T', 'T · Trick'], ['R', 'R · Revised']].filter(([k]) => s.addons[k].attempted)
      .map(([k, label]) => {
        const c = s.addons[k];
        return `<tr><td>${label}</td><td>${c.attempted}</td><td>${bar(pct(c.correct, c.attempted), 'pp-fill')} ${pct(c.correct, c.attempted)}%</td><td class="${c.net >= 0 ? 'pp-pos' : 'pp-neg'}">${c.net}</td><td></td></tr>`;
      }).join('');
    const subjRows = Object.entries(s.bySubject).sort((x, y) => y[1].total - x[1].total).map(([name, c]) => {
      const a2 = pct(c.correct, c.attempted);
      return `<tr class="pp-tone-${toneOf(name)}"><td><span class="pp-dot"></span>${esc(name)}</td><td>${c.attempted}/${c.total}</td><td>${bar(a2, 'pp-fill')} ${a2}%</td><td class="${c.net >= 0 ? 'pp-pos' : 'pp-neg'}">${c.net}</td><td>${c.wrong - c.overconfident || ''}</td><td>${c.overconfident || ''}</td><td>${c.lucky || ''}</td><td>${c.left || ''}</td></tr>`;
    }).join('');
    const warn = [];
    if (a.missingKeys.length) warn.push(`No answer found for Q${a.missingKeys.join(', Q')}. Enter them in the Answer Key pane and run again.`);
    if (a.keyMismatches.length) warn.push(`Your manual key differs from the solution PDF for Q${a.keyMismatches.join(', Q')}. Your manual key was used; please double-check.`);
    const untagged = s.byLevel.untagged.attempted;
    if (untagged) warn.push(`${untagged} attempted questions have no E tag. Correct ones are listed as ❔ Unmarked in the Mistake Book; tag every attempt next time.`);

    el.innerHTML = `
      <div class="pp-report">
        <div class="pp-report-head">
          <div><div class="pp-kicker">${[a.series, a.testNo && `Test ${a.testNo}`, a.type, a.date, a.official && 'Official'].filter(Boolean).map(esc).join(' · ')}</div><h3>${esc(a.name)}</h3>
            ${a.syllabus ? `<div class="pp-muted">Syllabus: ${esc(a.syllabus)}</div>` : ''}${a.notes ? `<div class="pp-muted">Notes: ${esc(a.notes)}</div>` : ''}</div>
          <div class="pp-actions">
            ${a.lite ? '<span class="pp-muted">Synced without PDFs</span>' : `<button class="p-btn p-btn-ghost" data-pdf="${esc(a.files.qp)}">📄 QP</button>
            <button class="p-btn p-btn-ghost" data-pdf="${esc(a.files.solution)}">🔑 Solution</button>`}
            <button class="p-btn p-btn-ghost" data-rescore="${esc(a.testId)}" title="Uses your Answer Key (⋯ More → 🔑 Answer Key) and current OMR. No AI.">🔁 Re-score with my key</button>
            <button class="p-btn p-btn-primary" data-open-mb="${esc(a.testId)}">📕 Open in Mistake Book</button>
          </div>
        </div>
        <div class="pp-stats">
          <div class="pp-stat pp-stat-main"><b>${a.score}</b><span>/ ${a.total} marks</span></div>
          <div class="pp-stat"><b>${acc}%</b><span>accuracy (${o.correct}/${o.attempted})</span></div>
          <div class="pp-stat pp-s-wrong"><b>${o.wrong - o.overconfident}</b><span>❌ wrong</span></div>
          <div class="pp-stat pp-s-over"><b>${o.overconfident}</b><span>⚠️ overconfident</span></div>
          <div class="pp-stat pp-s-lucky"><b>${o.lucky}</b><span>🍀 lucky (${o.lucky * api().SCORE_CORRECT} fragile marks)</span></div>
          <div class="pp-stat pp-s-unmarked"><b>${o.unmarked}</b><span>❔ unmarked (correct, no tag)</span></div>
          <div class="pp-stat pp-s-left"><b>${o.left}</b><span>⬜ left</span></div>
        </div>
        <div class="pp-rescore-msg pp-muted" data-rescore-msg="${esc(a.testId)}">${a.rescoredAt ? `🔁 Re-scored ${esc(new Date(a.rescoredAt).toLocaleString())} with your answer key.` : ''}</div>
        ${sum.headline ? `<div class="pp-card pp-ai">${sum.staleScore != null ? `<div class="pp-muted">This feedback was written when the score was ${esc(sum.staleScore)}; the numbers above are current.</div>` : ''}<div class="pp-ai-head">🤖 ${esc(sum.headline)}</div>
          <div class="pp-ai-grid"><div><b>Insights</b><ul>${(sum.insights || []).map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>
          <div><b>Next test</b><ul>${(sum.actions || []).map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div></div></div>` : ''}
        ${warn.length ? `<div class="pp-card pp-warn">${warn.map((w) => `<div>⚠️ ${esc(w)}</div>`).join('')}</div>` : ''}
        <div class="pp-card"><b>Confidence vs result</b> <span class="pp-muted">A guess pays off above ${Math.round(s.breakEven * 100)}% accuracy.</span>
          <table class="pp-table"><tr><th>Tag</th><th>Attempted</th><th>Accuracy</th><th>Net marks</th><th></th></tr>${levelRows}${addonRows}</table></div>
        <div class="pp-card"><b>Subjects</b>
          <table class="pp-table"><tr><th>Subject</th><th>Att./Total</th><th>Accuracy</th><th>Net</th><th>❌</th><th>⚠️</th><th>🍀</th><th>⬜</th></tr>${subjRows}</table></div>
        ${s.weakTopics.length ? `<div class="pp-card"><b>Weak topics</b><div class="pp-weak">${s.weakTopics.map((t) =>
          `<span class="pp-weak-item">${esc(t.label)} <em>${[t.wrong && `❌${t.wrong}`, t.overconfident && `⚠️${t.overconfident}`, t.lucky && `🍀${t.lucky}`, t.left && `⬜${t.left}`].filter(Boolean).join(' ')}</em></span>`).join('')}</div></div>` : ''}
        ${questionList(a)}
        <div class="pp-muted pp-foot">Generated ${esc(new Date(a.generatedAt).toLocaleString())} with ${esc(a.model)} · saved in ${esc(vaultRepo())}/tests/${esc(a.testId)}/</div>
      </div>`;
  }

  // =====================================================================
  // Test details (name, date, series, test no., syllabus, official, notes)
  // =====================================================================
  const DETAIL_FIELDS = ['name', 'date', 'series', 'testNo', 'syllabus', 'official', 'notes'];

  function detailsOf(t) {
    return { name: t.name || '', date: t.date || '', series: t.series || '', testNo: t.testNo || '', syllabus: t.syllabus || '', official: !!t.official, notes: t.detailNotes || '' };
  }

  function renderDetails() {
    const el = $id('pp-details');
    const t = api().pGetTests().find((x) => x.id === ($id('pp-test') || {}).value);
    if (!el) return;
    if (!t) { el.innerHTML = ''; return; }
    const d = detailsOf(t);
    el.innerHTML = `
      <details class="pp-details" open><summary>Test details <span class="pp-muted">${esc(t.type)} · shown in the analysis and Mistake Book</span></summary>
        <div class="pp-details-grid">
          <label>Test name<input id="ppd-name" class="p-input" value="${esc(d.name)}" /></label>
          <label>Date<input id="ppd-date" type="date" class="p-input" value="${esc(d.date)}" /></label>
          <label>Number of questions<input id="ppd-numq" type="number" min="1" max="160" class="p-input" value="${api().qCount(t.type, t.numQ)}" /></label>
          <label>&nbsp;<span class="pp-muted">Set this for sectional or shorter tests.</span></label>
          <label>Test series / institute<input id="ppd-series" class="p-input" value="${esc(d.series)}" placeholder="e.g. Vision IAS, Forum" /></label>
          <label>Test number<input id="ppd-testNo" class="p-input" value="${esc(d.testNo)}" placeholder="e.g. 7 or FLT-3" /></label>
          <label class="pp-wide">Syllabus / portion<input id="ppd-syllabus" class="p-input" value="${esc(d.syllabus)}" placeholder="e.g. Polity full + Modern History" /></label>
          <label class="pp-wide">Notes<textarea id="ppd-notes" class="p-input" rows="2" placeholder="Time taken, how it felt, anything to remember">${esc(d.notes)}</textarea></label>
          <label class="pp-check"><input id="ppd-official" type="checkbox" ${d.official ? 'checked' : ''} /> Official UPSC paper</label>
        </div>
        <button class="p-btn p-btn-ghost" id="ppd-save">Save details</button> <span id="ppd-status" class="pp-muted"></span>
      </details>`;
    $id('ppd-save').addEventListener('click', async () => {
      const status = $id('ppd-status');
      status.textContent = 'Saving…';
      try {
        const before = api().qCount(t.type, t.numQ);
        const saved = saveDetailsLocal(t.id);
        const countChanged = api().qCount(saved.type, saved.numQ) !== before;
        if (saved.vaultAnalysis) {
          await pushDetailsToVault(t.id, detailsOf(saved));
          status.textContent = '✅ Saved here and in GitHub.' + (countChanged ? ' Run the analysis again to apply the new question count.' : '');
        }
        else status.textContent = '✅ Saved. It goes to GitHub when you run the analysis.';
        const sel = $id('pp-test');
        const keep = sel.value;
        sel.innerHTML = testOptions();
        sel.value = keep;
      } catch (e) { status.textContent = '⛔ ' + e.message; }
    });
  }

  /** Copies the details form into this browser's test record and returns the updated test. */
  function saveDetailsLocal(testId) {
    const P = api();
    const tests = P.pGetTests();
    const t = tests.find((x) => x.id === testId);
    if (!t || !$id('ppd-name')) return t;
    t.name = $id('ppd-name').value.trim() || t.name;
    t.date = $id('ppd-date').value || t.date;
    t.series = $id('ppd-series').value.trim();
    t.testNo = $id('ppd-testNo').value.trim();
    t.syllabus = $id('ppd-syllabus').value.trim();
    t.detailNotes = $id('ppd-notes').value.trim();
    t.official = $id('ppd-official').checked;
    if ($id('ppd-numq')) t.numQ = P.qCount(t.type, $id('ppd-numq').value);
    P.pSaveTests(tests);
    return t;
  }

  /** Updates details in an existing analysis.json and index.json without re-running the AI. */
  async function pushDetailsToVault(testId, d) {
    const a = await loadAnalysis(testId);
    if (!a) return;
    DETAIL_FIELDS.forEach((k) => { a[k] = d[k]; });
    await vaultPut(`tests/${testId}/analysis.json`, textToB64(JSON.stringify(a, null, 1)), `${testId}: details`);
    const index = await loadIndex(true);
    const at = index.findIndex((x) => x.testId === testId);
    if (at >= 0) { index[at] = indexEntry(a); await vaultPut('index.json', textToB64(JSON.stringify(index, null, 1)), `index: ${testId} details`); }
    cache.set(testId, a);
  }

  // =====================================================================
  // Analyse Test pane
  // =====================================================================
  function testOptions() {
    const P = api();
    const deleted = P.pGetDeleted();
    return P.pGetTests().filter((t) => !deleted.includes(t.id)).sort((a, b) => new Date(b.date) - new Date(a.date))
      .map((t) => {
        const n = P.qCount(t.type, t.numQ);
        const done = t.vaultAnalysis ? ' · ✅ analysed' : '';
        return `<option value="${esc(t.id)}">${esc(t.id)} · ${esc(t.name)} · ${esc(t.date)} · ${Object.keys(t.responses || {}).length}/${n} answered${done}</option>`;
      }).join('');
  }

  function renderAnalysePane() {
    const el = $id('pane-analyse');
    if (!el) return;
    el.innerHTML = `
      <div class="pp-hero">
        <div class="pp-hero-icon">🧪</div>
        <div><h3>Analyse a test</h3><p>Pick a test you filled in the OMR sheet, upload its question paper and answer key + solution. You get a full analysis and a Mistake Book entry, saved to GitHub.</p></div>
      </div>
      <div class="pp-steps">
        <div class="pp-card"><div class="pp-step-no">1</div><div class="pp-step-body">
          <div class="p-label">Test (from your OMR entries)</div>
          <select id="pp-test" class="p-select" style="width:100%;">${testOptions() || '<option value="">No tests yet: fill the OMR sheet first</option>'}</select>
          <div id="pp-details"></div>
        </div></div>
        <div class="pp-card"><div class="pp-step-no">2</div><div class="pp-step-body">
          <div class="pp-files">
            <label class="pp-drop"><span>📄 Question paper PDF</span><input type="file" id="pp-qp" accept="application/pdf" /><em id="pp-qp-name">Choose file</em></label>
            <label class="pp-drop"><span>🔑 Answer key + solution PDF</span><input type="file" id="pp-sol" accept="application/pdf" /><em id="pp-sol-name">Choose file</em></label>
          </div>
          <div class="pp-muted">Re-running a test? Leave these empty to reuse the PDFs already in GitHub.</div>
        </div></div>
        <div class="pp-card"><div class="pp-step-no">3</div><div class="pp-step-body">
          <div class="pp-model-row">
            <label class="pp-model">AI model <span class="pp-muted">(<span id="pp-model-provider"></span>; same as the picker at the top right)</span>
              <select id="pp-model" class="p-select"></select></label>
            <button class="p-btn p-btn-primary" id="pp-run">Run analysis →</button>
          </div>
          <label class="pp-spread"><input type="checkbox" id="pp-spread" ${spreadOn() ? 'checked' : ''} />
            ⚡ Share the work with a second model of the same provider <span class="pp-muted">(Gemini/Groq free tiers limit requests per model; sharing avoids the 60 s waits)</span></label>
          <details class="pp-vault"><summary>GitHub vault: <b id="pp-vault-name">${esc(vaultRepo())}</b> <span id="pp-vault-status"></span></summary>
            <div class="pp-vault-body">
              <input id="pp-vault-input" class="p-input" value="${esc(vaultRepo())}" placeholder="owner/repo" />
              <button class="p-btn p-btn-ghost" id="pp-vault-check">Test connection</button>
              <div class="pp-muted">Create this as a <b>private</b> repo on GitHub. The GitHub token in Settings must have the <code>repo</code> scope (or Contents read/write on this repo).</div>
            </div>
          </details>
        </div></div>
      </div>
      <div id="pp-live" class="pp-live" hidden></div>
      <div id="pp-progress" class="pp-progress"></div>
      <div id="pp-report"></div>
      <details class="pp-card pp-past" id="pp-past"><summary>📚 Past analyses (from GitHub)</summary><div id="pp-past-list" class="pp-muted">Open to load…</div></details>`;

    // Opened from Log Test's "Analyse this test now →": pick that test and jump to the PDF step.
    if (pendingTestId && [...$id('pp-test').options].some((o) => o.value === pendingTestId)) {
      $id('pp-test').value = pendingTestId;
      setTimeout(() => { const d = document.querySelector('.pp-files'); if (d) d.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, 50);
    }
    pendingTestId = null;
    renderDetails();
    $id('pp-test').addEventListener('change', renderDetails);
    ['qp', 'sol'].forEach((k) => {
      $id('pp-' + k).addEventListener('change', (e) => {
        $id(`pp-${k}-name`).textContent = e.target.files[0] ? e.target.files[0].name : 'Choose file';
      });
    });
    fillAnalyseModel();
    $id('pp-model').addEventListener('change', (e) => setAnalyseModel(e.target.value));
    $id('pp-spread').addEventListener('change', (e) => { try { localStorage.setItem(SPREAD_KEY, e.target.checked ? '1' : '0'); } catch { /* storage blocked */ } });
    $id('pp-run').addEventListener('click', runPipeline);
    $id('pp-vault-input').addEventListener('change', (e) => {
      localStorage.setItem(VAULT_KEY, e.target.value.trim() || DEFAULT_VAULT);
      $id('pp-vault-name').textContent = vaultRepo();
      indexCache = null;
      cache.clear();
    });
    $id('pp-vault-check').addEventListener('click', async () => {
      $id('pp-vault-status').textContent = '…';
      const r = await checkVault().catch((e) => ({ ok: false, msg: e.message }));
      $id('pp-vault-status').textContent = (r.ok ? '✅ ' : '⛔ ') + r.msg;
    });
    $id('pp-past').addEventListener('toggle', async (e) => {
      if (!e.target.open) return;
      const list = $id('pp-past-list');
      list.textContent = 'Loading…';
      try {
        const index = await loadIndex(true);
        list.innerHTML = index.length
          ? index.slice().sort((a, b) => new Date(b.date) - new Date(a.date)).map((x) =>
              `<button class="pp-past-item" data-past="${esc(x.testId)}"><b>${esc(x.name)}</b> <span>${esc(x.type)} · ${esc(x.date)} · ${x.score}/${x.total}</span></button>`).join('')
          : 'No analyses saved yet.';
      } catch (err) { list.textContent = err.message; }
    });
  }

  // =====================================================================
  // Mistake Book pane
  // =====================================================================
  const cache = new Map();
  let indexCache = null;
  const mb = { star: '', test: '', bucket: '', subject: '', theme: '', topic: '', tag: '', reason: '', rev: '', sort: 'test', q: '', open: null };

  async function loadIndex(force) {
    if (!indexCache || force) indexCache = (await vaultGetJson('index.json')) || [];
    return indexCache;
  }
  async function loadAnalysis(testId) {
    if (!cache.has(testId)) cache.set(testId, await vaultGetJson(`tests/${testId}/analysis.json`));
    return cache.get(testId);
  }

  // =====================================================================
  // Two books: 🗂️ Question Book (every question of every analysed test) and 📕 Mistake Book (the ones you keep).
  // A question is in the Mistake Book automatically if it was wrong / overconfident / lucky / unmarked / left;
  // you can move any question either way. Your choice, edits, notes and sources are saved per question in
  // mistake-progress.json (GitHub) as: { book: 'mistake'|'question', edits: {...}, note, refs: [{type,text,url}] }.
  // =====================================================================
  const REF_TYPES = {
    notebook: '📓 My notebook', lecture: '🎥 Lecture / video', book: '📘 Book', web: '🌐 Website', pyq: '📝 PYQ', other: '➕ Other',
  };
  /** Bookmark kinds: [field in mistake-progress.json, icon when on, name, icon when off]. "star" is the original bookmark. */
  const BOOKMARKS = [['star', '⭐', 'Important', '☆'], ['bmFact', '📌', 'Fact', '📌'], ['bmConcept', '💡', 'Concept', '💡']];
  const EDIT_FIELDS = ['question', 'explanation', 'lacked', 'fix', 'subject', 'theme', 'topic', 'solutionText'];

  /** Default: everything except "sure & correct" belongs in the Mistake Book; your override wins. */
  function inMistakeBook(x) {
    const b = itemOf(x).book;
    if (b === 'mistake') return true;
    if (b === 'question') return false;
    return x.bucket !== 'solid';
  }

  /** Item as shown: the analysis record with your edits applied on top. */
  function viewItem(q, a) {
    const base = { ...q, testId: a.testId, testName: a.name, testDate: a.date, testType: a.type, lite: !!a.lite };
    const it = (mprog && mprog.items[`${a.testId}#${q.q}`]) || {};
    const ed = it.edits || {};
    EDIT_FIELDS.forEach((f) => { if (ed[f] !== undefined && ed[f] !== '') base[f] = ed[f]; });
    if (ed.options) base.options = { ...(q.options || {}), ...ed.options };
    base.subject = base.subject || 'Unclassified';
    base.theme = base.theme || base.topic || 'General';
    base.edited = Object.keys(ed).length > 0;
    return base;
  }

  async function renderBook(mode, force) {
    const el = $id(mode === 'mistake' ? 'pane-mistakes' : 'pane-qbook');
    if (!el) return;
    el.innerHTML = `<div class="pp-muted" style="padding:16px;">Loading your ${mode === 'mistake' ? 'Mistake' : 'Question'} Book from GitHub…</div>`;
    try {
      const index = await loadIndex(force);
      if (force) cache.clear();
      const [analyses] = await Promise.all([
        Promise.all(index.map((x) => loadAnalysis(x.testId).catch(() => null))).then((l) => l.filter(Boolean)),
        loadMprog(force && !mprogDirty),
      ]);
      drawBook(el, analyses, mode);
    } catch (e) {
      el.innerHTML = `<div class="pp-card pp-warn" style="margin:16px;">⛔ ${esc(e.message)}</div>`;
    }
  }
  const renderMistakePane = (force) => renderBook('mistake', force);

  function chipRow(label, key, options, current) {
    if (!options.length) return '';
    return `<div class="pp-chip-row"><span class="pp-chip-label">${label}</span>
      <button class="pp-chip ${current === '' ? 'active' : ''}" data-f="${key}" data-v="">All</button>
      ${options.map((o) => `<button class="pp-chip ${current === o.v ? 'active' : ''} ${o.cls || ''}" data-f="${key}" data-v="${esc(o.v)}">${esc(o.label)} <span>${o.n}</span></button>`).join('')}</div>`;
  }

  function countBy(items, pick) {
    const m = new Map();
    items.forEach((x) => { const k = pick(x); if (k) m.set(k, (m.get(k) || 0) + 1); });
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }

  // =====================================================================
  // Mistake reasons + spaced-repetition revision, stored in GitHub as mistake-progress.json:
  //   { version: 1, items: { "<testId>#<q>": { reason, box, due, last, reviews, lapses, at } } }
  // Saved in batches (1.5 s after the last change); merged with the remote copy per item (newest "at" wins).
  // =====================================================================
  const MPROG_PATH = 'mistake-progress.json';
  let mprog = null;
  let mprogDirty = false;
  let saveTimer = null;
  let saving = null;

  async function loadMprog(force) {
    if (!mprog || force) mprog = (await vaultGetJson(MPROG_PATH)) || { version: 1, items: {} };
    if (!mprog.items) mprog.items = {};
    return mprog;
  }
  const itemKey = (x) => `${x.testId}#${x.q}`;
  const itemOf = (x) => (mprog && mprog.items[itemKey(x)]) || {};

  function setSaveStatus(state, msg) {
    const text = { pending: 'Unsaved changes…', saving: 'Saving to GitHub…', saved: '✅ Saved', error: '⛔ Not saved: ' + (msg || '') }[state] || '';
    document.querySelectorAll('.pp-save-status').forEach((el) => { el.textContent = text; el.dataset.state = state; });
  }
  function patchReasons(id, patch) {
    mprog.reasons = mprog.reasons || {};
    mprog.reasons[id] = { ...(mprog.reasons[id] || {}), ...patch, at: Date.now() };
    mprogDirty = true;
    setSaveStatus('pending');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveMprog, 1500);
  }
  function patchItem(x, patch) {
    const k = itemKey(x);
    mprog.items[k] = { ...(mprog.items[k] || {}), ...patch, at: Date.now() };
    mprogDirty = true;
    setSaveStatus('pending');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveMprog, 1500);
  }
  async function saveMprog() {
    if (saving) await saving.catch(() => {});
    if (!mprogDirty) return;
    mprogDirty = false;
    setSaveStatus('saving');
    saving = (async () => {
      const remote = await vaultGetJson(MPROG_PATH);
      mprog = mergeMprog(remote, mprog);
      await vaultPut(MPROG_PATH, textToB64(JSON.stringify(mprog)), 'mistake book: reasons + revision');
    })();
    try { await saving; setSaveStatus(mprogDirty ? 'pending' : 'saved'); }
    catch (e) { mprogDirty = true; setSaveStatus('error', e.message); }
    finally { saving = null; }
  }
  window.addEventListener('beforeunload', (e) => {
    if (mprogDirty || saving) { e.preventDefault(); e.returnValue = ''; }
  });

  /** All Mistake Book items (including E3 + correct) across analyses. */
  /** Every question that has an answer key, across all analysed tests, with your edits applied. */
  function bookItems(analyses) {
    const all = [];
    analyses.forEach((a) => a.questions.forEach((q) => {
      if (BOOK_BUCKETS.includes(q.bucket) && q.key) all.push(viewItem(q, a));
    }));
    return all;
  }
  const revisable = (x) => x.bucket !== 'solid';

  function updateDueBadge(all) {
    const today = todayStr();
    const due = all.filter((x) => inMistakeBook(x) && isDue(itemOf(x), today)).length;
    document.querySelectorAll('.prelims-sub-btn[data-pane="mistakes"]').forEach((b) => {
      b.innerHTML = `📕 Mistake Book${due ? ` <span class="pp-badge">${due}</span>` : ''}`;
    });
  }

  function revisionLabel(it) {
    if (!it.reviews) return '<span class="pp-rev pp-rev-new">🆕 not revised yet</span>';
    const today = todayStr();
    if (isDue(it, today)) return '<span class="pp-rev pp-rev-due">🔁 due today</span>';
    const days = Math.round((new Date(it.due) - new Date(today)) / 86400000);
    return `<span class="pp-rev">${it.box >= 4 ? '🏆 mastered · ' : ''}next in ${days} day${days === 1 ? '' : 's'}</span>`;
  }

  /** "Why?" reasons: collapsed to one button (or the chosen reason) until you open it. */
  /** Colour-coded note per category (same colours as the badges). */
  const LACK_TITLE = {
    wrong: '❌ Where you lacked', overconfident: '⚠️ You were sure, but…', lucky: '🍀 Firm this up',
    unmarked: '❔ Check this', left: '⬜ What you needed',
  };
  function lackedBox(x) {
    if (!x.lacked) return '';
    return `<div class="pp-lacked pp-lk-${x.bucket}"><b>${LACK_TITLE[x.bucket] || 'Where you lacked'}</b><p>${esc(x.lacked)}</p>${x.fix ? `<p class="pp-fix">🔧 ${esc(x.fix)}</p>` : ''}</div>`;
  }
  function solutionBox(x, open) {
    if (x.solutionText) {
      return `<details class="pp-mexp" ${open ? 'open' : ''}><summary>📄 Solution (exactly as in the PDF)</summary><p class="pp-verbatim">${esc(x.solutionText)}</p></details>`;
    }
    return x.explanation ? `<details class="pp-mexp" ${open ? 'open' : ''}><summary>Explanation (summary)</summary><p>${esc(x.explanation)}</p></details>` : '';
  }

  /** Built-in reasons + the ones you added (shared by every question, saved in mistake-progress.json). */
  function allReasons() {
    const out = { ...REASONS };
    Object.entries((mprog && mprog.reasons) || {}).forEach(([id, r]) => { if (r && !r.deleted) out[id] = { ...r, custom: true }; });
    return out;
  }
  const reasonLabel = (id) => {
    const r = allReasons()[id];
    return r ? `${r.icon} ${esc(r.short)}` : '🏷️ (removed reason)';
  };
  function reasonChipsInner(x) {
    const cur = itemOf(x).reason || '';
    return `<button class="pp-reason-toggle" type="button">${cur ? `${reasonLabel(cur)} <span class="pp-muted">change</span>` : '＋ Why did I get it wrong?'}</button>
      <span class="pp-reason-list">${Object.entries(allReasons()).map(([id, r]) =>
        `<span class="pp-reason-wrap"><button class="pp-reason ${cur === id ? 'active' : ''} ${r.custom ? 'pp-reason-custom' : ''}" data-reason="${esc(id)}" title="${esc(r.label || r.short)}">${esc(r.icon)} ${esc(r.short)}</button>${r.custom ? `<button class="pp-reason-del" data-reason-del="${esc(id)}" title="Delete this reason everywhere">×</button>` : ''}</span>`).join('')}
        <button class="pp-reason pp-reason-new" data-reason-new="1" title="Add your own reason; it appears on every question">＋ New reason</button>
        <span class="pp-reason-form" hidden>
          <input class="p-input" data-rf="icon" maxlength="4" placeholder="🏷️" style="width:52px;" />
          <input class="p-input" data-rf="short" maxlength="30" placeholder="e.g. Didn't read options" />
          <select class="p-select" data-rf="kind"><option value="knowledge">📚 Knowledge</option><option value="technique">🎯 Technique</option></select>
          <button class="p-btn p-btn-primary" data-reason-add="1">Add</button>
        </span></span>`;
  }
  function reasonChips(x, open) {
    return `<div class="pp-reasons ${open ? 'open' : ''}" data-key="${esc(itemKey(x))}">${reasonChipsInner(x)}</div>`;
  }
  function refreshReasonRow(row, x, keepOpen) {
    row.innerHTML = reasonChipsInner(x);
    row.classList.toggle('open', !!keepOpen);
  }
  /** Click inside a "Why wrong" row (book cards and Revise). Returns true if it handled the click. */
  function handleReasonClick(e, row, x) {
    if (e.target.closest('.pp-reason-toggle')) { row.classList.toggle('open'); return true; }
    if (e.target.closest('[data-reason-new]')) {
      const f = row.querySelector('.pp-reason-form');
      f.hidden = !f.hidden;
      if (!f.hidden) f.querySelector('[data-rf="short"]').focus();
      return true;
    }
    if (e.target.closest('[data-rf]')) return true;
    if (e.target.closest('[data-reason-add]')) {
      const v = (k) => row.querySelector(`[data-rf="${k}"]`).value.trim();
      const short = v('short');
      if (!short) { row.querySelector('[data-rf="short"]').focus(); return true; }
      const existing = Object.entries(allReasons()).find(([, r]) => r.short.toLowerCase() === short.toLowerCase());
      const id = existing ? existing[0] : 'c_' + Date.now().toString(36);
      if (!existing) patchReasons(id, { icon: v('icon') || '🏷️', short, label: short, kind: v('kind') || 'knowledge' });
      patchItem(x, { reason: id });
      refreshReasonRow(row, x, false);
      return true;
    }
    const del = e.target.closest('[data-reason-del]');
    if (del) {
      const r = allReasons()[del.dataset.reasonDel];
      if (r && confirm(`Delete the reason "${r.short}" from every question?`)) {
        patchReasons(del.dataset.reasonDel, { deleted: true });
        refreshReasonRow(row, x, true);
      }
      return true;
    }
    const btn = e.target.closest('.pp-reason');
    if (btn) { patchItem(x, { reason: itemOf(x).reason === btn.dataset.reason ? '' : btn.dataset.reason }); refreshReasonRow(row, x, false); return true; }
    return false;
  }

  /** "B · 2 only" (option letter + its text when we have it). */
  function optLabel(x, letter) {
    if (!letter) return '—';
    const t = x.options && x.options[letter];
    return t ? `${letter} · ${String(t).length > 90 ? String(t).slice(0, 88) + '…' : t}` : letter;
  }
  /** Your answer vs correct answer, coloured. */
  function answerLine(x) {
    const mine = x.response
      ? `<b class="${x.response === x.key ? 'pp-pos' : 'pp-neg'}">${esc(optLabel(x, x.response))}</b>`
      : '<b class="pp-muted">not attempted</b>';
    return `<div class="pp-manswer"><span>Your answer: ${mine}</span><span>✅ Correct: <b class="pp-pos">${esc(optLabel(x, x.key))}</b></span></div>`;
  }
  /** Shared body for Mistake Book cards and the report's question list. */
  function qBody(x, { withQuestion = true } = {}) {
    const opts = withQuestion && x.options && typeof x.options === 'object'
      ? `<ol class="pp-opts">${['A', 'B', 'C', 'D'].filter((k) => x.options[k]).map((k) => {
          const cls = k === x.key ? 'pp-opt-key' : k === x.response ? 'pp-opt-mine' : '';
          const mark = k === x.key ? ' ✓ correct' : k === x.response ? ' ✗ your answer' : '';
          return `<li class="${cls}"><b>${k}.</b> ${esc(x.options[k])}<em>${mark}</em></li>`;
        }).join('')}</ol>` : '';
    return `${withQuestion && x.question ? `<div class="pp-mquestion">${esc(x.question)}</div>` : ''}
      ${opts}
      ${answerLine(x)}
      ${x.explanation ? `<div class="pp-keypoint">💡 ${esc(x.explanation)}</div>` : ''}
      ${lackedBox(x)}
      ${x.solutionText ? solutionBox(x) : ''}`;
  }

  const REV_FILTERS = { due: 'Due today', new: 'Not revised yet', learning: 'In progress', mastered: 'Mastered 🏆' };
  const TAG_FILTERS = { E3: 'E3 · Sure', E2: 'E2 · 50:50', E1: 'E1 · 1 of 3', E0: 'E0 · Pure guess', untagged: 'No tag', T: 'Used a trick (T)', R: 'Revised answer (R)' };
  const SORTS = { test: 'Group by test (fold / unfold)', subject: 'Group by subject', flat: 'One list, newest test first' };
  /** Filter state per book (so each book remembers its own filters). */
  const qb = { star: '', test: '', bucket: '', subject: '', theme: '', topic: '', tag: '', reason: '', rev: '', inbook: '', sort: 'test', q: '', open: null };
  const bookState = (mode) => (mode === 'mistake' ? mb : qb);

  /** Sources ("what to refer") and your own note, shown on every card. */
  function refsBlock(x) {
    const it = itemOf(x);
    const refs = it.refs || [];
    const note = it.note ? `<div class="pp-note"><b>🗒️ My note</b><p>${esc(it.note)}</p></div>` : '';
    const list = refs.length ? `<div class="pp-refs"><b>📚 Refer to</b>${refs.map((r, i) => `
        <div class="pp-ref"><span class="pp-ref-type">${esc(REF_TYPES[r.type] || REF_TYPES.other)}</span>
          <span class="pp-ref-text">${esc(r.text || '')}</span>
          ${r.url ? `<a href="${esc(r.url)}" target="_blank" rel="noopener">open ↗</a>` : ''}
          <button class="pp-ref-del" data-act="ref-del" data-i="${i}" title="Remove">×</button></div>`).join('')}</div>` : '';
    return note + list;
  }

  function editorHtml(x) {
    const tax = api().TAXONOMY[x.testType] || api().TAXONOMY.GS;
    const subjOpts = [...new Set([x.subject, ...Object.keys(tax)])].map((s) => `<option ${s === x.subject ? 'selected' : ''}>${esc(s)}</option>`).join('');
    const themes = tax[x.subject] || [];
    const themeOpts = [...new Set([x.theme, ...themes])].map((t) => `<option ${t === x.theme ? 'selected' : ''}>${esc(t)}</option>`).join('');
    const o = x.options || {};
    return `<div class="pp-editor">
      <div class="pp-ed-title">✏️ Edit this question <span class="pp-muted">(fields start with the current text; your changes are saved to GitHub and the AI text stays as a backup)</span></div>
      ${!x.question && !x.explanation && !x.solutionText ? `<div class="pp-ed-hint">${x.lite
        ? 'This test was synced from the browser without its PDFs, so there is no question, solution or AI note to show yet. Run 🧪 Analyse on this test with its question paper and solution PDFs to fill everything in automatically, or type it in below.'
        : 'No text was found in the PDF for this question. Type it in below, or run 🧪 Analyse again.'}</div>` : ''}
      <label>Question<textarea data-ed="question" rows="4">${esc(x.question || '')}</textarea></label>
      <div class="pp-ed-opts">${['A', 'B', 'C', 'D'].map((k) => `<label>${k}<input data-ed-opt="${k}" value="${esc(o[k] || '')}" /></label>`).join('')}</div>
      <div class="pp-ed-row">
        <label>Subject<select data-ed="subject" data-ed-subject="1">${subjOpts}</select></label>
        <label>Theme<select data-ed="theme">${themeOpts}</select></label>
        <label>Topic<input data-ed="topic" value="${esc(x.topic || '')}" /></label>
      </div>
      <label>💡 Key point<textarea data-ed="explanation" rows="2">${esc(x.explanation || '')}</textarea></label>
      <label>Where you lacked<textarea data-ed="lacked" rows="3">${esc(x.lacked || '')}</textarea></label>
      <label>🔧 Fix<input data-ed="fix" value="${esc(x.fix || '')}" /></label>
      <label>📄 Solution (exactly as in the PDF)<textarea data-ed="solutionText" rows="6">${esc(x.solutionText || '')}</textarea></label>
      <label>🗒️ My note <span class="pp-muted">(mnemonic, your own summary, anything)</span><textarea data-ed="note" rows="3">${esc(itemOf(x).note || '')}</textarea></label>
      <div class="pp-ed-actions">
        <button class="p-btn p-btn-primary" data-act="edit-save">Save</button>
        <button class="p-btn p-btn-ghost" data-act="edit-cancel">Cancel</button>
        ${x.edited ? '<button class="p-btn p-btn-ghost" data-act="edit-reset" title="Go back to the AI text (keeps your note and sources)">↺ Reset to AI text</button>' : ''}
      </div></div>`;
  }

  function refFormHtml() {
    return `<div class="pp-ref-form">
      <div class="pp-ed-title">📚 Add a source to refer <span class="pp-muted">(so this doesn't land in the Mistake Book again)</span></div>
      <div class="pp-ed-row">
        <label>Type<select data-ref="type">${Object.entries(REF_TYPES).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}</select></label>
        <label class="pp-wide">Details<input data-ref="text" placeholder="e.g. Laxmikanth ch. 12 · Notebook 2 p.45 · Lecture 7 at 32:10" /></label>
      </div>
      <label>Link (optional)<input data-ref="url" placeholder="https://…" /></label>
      <div class="pp-ed-actions"><button class="p-btn p-btn-primary" data-act="ref-save">Add source</button><button class="p-btn p-btn-ghost" data-act="ref-cancel">Cancel</button></div>
    </div>`;
  }

  function drawBook(el, analyses, mode) {
    const st = bookState(mode);
    const isMB = mode === 'mistake';
    const everything = bookItems(analyses);
    updateDueBadge(everything);
    const all = isMB ? everything.filter(inMistakeBook) : everything;
    const today = todayStr();
    const reasonOf = (x) => itemOf(x).reason || 'none';
    const revOf = (x) => {
      const it = itemOf(x);
      if (isDue(it, today)) return it.reviews ? 'due' : 'new';
      return (it.box || 0) >= 4 ? 'mastered' : 'learning';
    };
    const tagMatch = (x, t) => (t === 'T' || t === 'R' ? x.tags.includes(t) : levelOf(x.tags) === t);
    const needle = st.q.trim().toLowerCase();
    const marked = (x, kind) => BOOKMARKS.some(([k]) => (!kind || kind === 'any' || kind === k) && itemOf(x)[k]);
    const pass = (x, skip) =>
      (skip === 'star' || !st.star || marked(x, st.star))
      && (skip === 'test' || !st.test || x.testId === st.test)
      && (skip === 'bucket' || !st.bucket || x.bucket === st.bucket)
      && (skip === 'subject' || !st.subject || x.subject === st.subject)
      && (skip === 'theme' || !st.theme || x.theme === st.theme)
      && (skip === 'topic' || !st.topic || (x.topic || '') === st.topic)
      && (skip === 'tag' || !st.tag || tagMatch(x, st.tag))
      && (skip === 'reason' || !st.reason || reasonOf(x) === st.reason)
      && (skip === 'rev' || !isMB || !st.rev || revOf(x) === st.rev)
      && (skip === 'inbook' || isMB || !st.inbook || (st.inbook === 'yes') === inMistakeBook(x))
      && (!needle || `${x.subject} ${x.theme} ${x.topic} ${x.testName} ${x.question} ${x.explanation} ${x.lacked || ''} ${x.solutionText || ''} ${itemOf(x).note || ''} ${(itemOf(x).refs || []).map((r) => r.text).join(' ')}`.toLowerCase().includes(needle));
    const shown = all.filter((x) => pass(x));
    const dueShown = isMB ? shown.filter((x) => isDue(itemOf(x), today)) : [];

    const opt = (v, label, n, cur) => `<option value="${esc(v)}" ${cur === v ? 'selected' : ''}>${esc(label)}${n === undefined ? '' : ` (${n})`}</option>`;
    const count = (skip, fn) => all.filter((x) => pass(x, skip) && fn(x)).length;
    const testSel = `<option value="">All tests (${count('test', () => true)})</option>` + analyses.slice()
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))
      .map((a) => opt(a.testId, `${a.series ? a.series + ' · ' : ''}${a.name} · ${a.date}`, count('test', (x) => x.testId === a.testId), st.test)).join('');
    const subjects = countBy(all.filter((x) => pass(x, 'subject')), (x) => x.subject);
    const subjSel = `<option value="">All subjects</option>` + subjects.map(([v, n]) => opt(v, v, n, st.subject)).join('');
    const themes = st.subject ? countBy(all.filter((x) => pass(x, 'theme')), (x) => x.theme) : [];
    const themeSel = `<option value="">${st.subject ? 'All themes' : 'Pick a subject first'}</option>` + themes.map(([v, n]) => opt(v, v, n, st.theme)).join('');
    // Topics are specific (e.g. "Finance Commission"); listed for the current subject/theme, or all if none picked.
    const topics = countBy(all.filter((x) => pass(x, 'topic') && x.topic), (x) => x.topic).sort((a, b) => a[0].localeCompare(b[0]));
    const topicSel = `<option value="">All topics (${topics.length})</option>` + topics.map(([v, n]) => opt(v, v, n, st.topic)).join('');
    const tagSel = `<option value="">Any confidence</option>` + Object.entries(TAG_FILTERS).map(([v, l]) => opt(v, l, count('tag', (x) => tagMatch(x, v)), st.tag)).join('');
    const reasonSel = `<option value="">Any reason</option>` + Object.entries(allReasons()).map(([v, r]) => opt(v, `${r.icon} ${r.short}`, count('reason', (x) => reasonOf(x) === v), st.reason)).join('')
      + opt('none', 'No reason yet', count('reason', (x) => reasonOf(x) === 'none'), st.reason);
    const thirdSel = isMB
      ? `<label>Revision<select data-dd="rev" class="p-select"><option value="">Any revision status</option>${Object.entries(REV_FILTERS).map(([v, l]) => opt(v, l, count('rev', (x) => revOf(x) === v), st.rev)).join('')}</select></label>`
      : `<label>Mistake Book<select data-dd="inbook" class="p-select"><option value="">In it or not</option>${opt('yes', '📕 In Mistake Book', count('inbook', inMistakeBook), st.inbook)}${opt('no', 'Not in Mistake Book', count('inbook', (x) => !inMistakeBook(x)), st.inbook)}</select></label>`;
    const sortSel = Object.entries(SORTS).map(([v, l]) => `<option value="${v}" ${st.sort === v ? 'selected' : ''}>${l}</option>`).join('');
    const present = BOOK_BUCKETS.filter((b) => all.some((x) => x.bucket === b));
    const catChips = [['', isMB ? '📕 Everything here' : '🗂️ All questions', all.filter((x) => pass(x, 'bucket')).length],
      ...present.map((b) => [b, `${BUCKETS[b].icon} ${BUCKETS[b].label}`, count('bucket', (x) => x.bucket === b)])]
      .map(([v, label, n]) => `<button class="pp-chip pp-cat ${v ? 'pp-b-' + v : ''} ${st.bucket === v ? 'active' : ''}" data-f="bucket" data-v="${v}">${label} <span>${n}</span></button>`).join('')
      + `<span class="pp-bm-chips">${[['any', '🔖 All bookmarks', 'Any bookmark'], ...BOOKMARKS.map(([k, icon, label]) => [k, `${icon} ${label}`, label])]
        .map(([k, text, title]) => `<button class="pp-chip pp-star-chip ${st.star === k ? 'active' : ''}" data-star-filter="${k}" title="Show only: ${esc(title)}">${text} <span>${count('star', (x) => marked(x, k))}</span></button>`).join('')}</span>`;
    const activeFilters = ['star', 'test', 'bucket', 'subject', 'theme', 'topic', 'tag', 'reason', 'rev', 'inbook', 'q'].filter((k) => st[k]).length;

    const card = (x) => {
      const inMB = inMistakeBook(x);
      const why = x.bucket !== 'left' && x.bucket !== 'solid' ? reasonChips(x) : '';
      const bms = `<span class="pp-bms">${BOOKMARKS.map(([k, icon, label, off]) => {
        const on = !!itemOf(x)[k];
        return `<button class="pp-star ${on ? 'on' : ''}" data-act="bm" data-bm="${k}" title="${on ? 'Remove' : 'Add'} bookmark: ${esc(label)}" aria-pressed="${on}">${on ? icon : off}</button>`;
      }).join('')}</span>`;
      const head = `<header>${bms}<span class="pp-bucket pp-b-${x.bucket}" title="${esc(BUCKETS[x.bucket].hint)}">${BUCKETS[x.bucket].icon} ${BUCKETS[x.bucket].label}</span>
          <span class="pp-mq">Q${x.q}</span>${tagChips(x)}${!isMB && inMB ? '<span class="pp-inbook">📕 In Mistake Book</span>' : ''}${x.edited ? '<span class="pp-edited" title="You edited this card">✏️ edited</span>' : ''}
          <span class="pp-mtest">${esc(x.testName)} · ${esc(x.testDate)}</span></header>
          <div class="pp-msubj"><span class="pp-dot"></span>${esc(x.subject)} › ${esc(x.theme)}${x.topic ? ` · ${esc(x.topic)}` : ''}</div>`;
      const noText = !x.question ? `<div class="pp-muted">${x.lite ? 'Synced without PDFs: run 🧪 Analyse with the PDFs to add the question, solution and notes (or ✏️ Edit to type it in).' : 'Question text not found in the PDF (✏️ Edit to type it in).'}</div>` : '';
      const moveBtn = inMB
        ? `<button class="pp-act" data-act="to-question" title="Keep it only in the Question Book">${isMB ? '↩ Move to Question Book' : '✓ In Mistake Book · remove'}</button>`
        : '<button class="pp-act pp-act-add" data-act="to-mistake">➕ Add to Mistake Book</button>';
      return `<article class="pp-mcard pp-tone-${toneOf(x.subject)}" data-key="${esc(itemKey(x))}">${head}
        <div class="pp-qview">${noText}${qBody(x)}${refsBlock(x)}</div>
        <div class="pp-edit-slot"></div>
        <div class="pp-ref-slot"></div>
        <div class="pp-card-actions">
          <button class="pp-act" data-act="edit">✏️ Edit</button>
          <button class="pp-act" data-act="ref-add">📚 Add source</button>
          ${moveBtn}
        </div>
        ${why}${isMB ? `<div class="pp-mfoot">${revisionLabel(itemOf(x))}</div>` : ''}</article>`;
    };

    let body = '';
    if (!shown.length) body = `<div class="pp-card pp-muted" style="padding:16px;">${all.length ? 'Nothing matches these filters. <button class="pp-link" data-mb-clear="1">Clear filters</button>' : (isMB ? 'Your Mistake Book is empty. Add questions from the 🗂️ Question Book.' : 'No analysed tests yet. Use 🧪 Analyse first.')}</div>`;
    else if ((st.sort || 'test') === 'test') {
      // One fold-out section per test (newest first), questions in paper order inside.
      const byTest = new Map();
      shown.forEach((x) => { if (!byTest.has(x.testId)) byTest.set(x.testId, []); byTest.get(x.testId).push(x); });
      const meta = new Map(analyses.map((a) => [a.testId, a]));
      const ids = [...byTest.keys()].sort((a, b) => String((meta.get(b) || {}).date).localeCompare(String((meta.get(a) || {}).date)));
      // Which sections are open: remembered per book; first time, the newest test (or the only one) is open.
      if (!st.open) st.open = new Set(ids.slice(0, 1));
      const filtered = activeFilters > 0;
      body = ids.map((id) => {
        const a = meta.get(id) || {};
        const list = byTest.get(id).sort((x, y) => x.q - y.q);
        const chips = BOOK_BUCKETS.map((b) => [b, list.filter((x) => x.bucket === b).length]).filter(([, n]) => n)
          .map(([b, n]) => `<span class="pp-tg-chip pp-b-${b}">${BUCKETS[b].icon} ${n}</span>`).join('');
        const open = filtered || ids.length === 1 || st.open.has(id);
        return `<details class="pp-testgroup" data-test="${esc(id)}" ${open ? 'open' : ''}>
          <summary><span class="pp-tg-name">${esc(a.series ? a.series + ' · ' : '')}${esc(a.name || id)}</span>
            <span class="pp-muted">${esc(a.date || '')}${a.testNo ? ' · Test ' + esc(a.testNo) : ''} · ${list.length} question${list.length === 1 ? '' : 's'}</span>
            <span class="pp-tg-chips">${chips}</span></summary>
          <div class="pp-mgrid">${list.map(card).join('')}</div>
        </details>`;
      }).join('');
    } else if (st.sort === 'subject') {
      const groups = new Map();
      shown.forEach((x) => {
        if (!groups.has(x.subject)) groups.set(x.subject, new Map());
        const g = groups.get(x.subject);
        if (!g.has(x.theme)) g.set(x.theme, []);
        g.get(x.theme).push(x);
      });
      const countIn = (t) => [...t.values()].reduce((n, l) => n + l.length, 0);
      body = [...groups.entries()].sort((a, b) => countIn(b[1]) - countIn(a[1])).map(([subj, themesMap]) => `
        <section class="pp-group pp-tone-${toneOf(subj)}">
          <h4><span class="pp-dot"></span>${esc(subj)} <span class="pp-muted">${countIn(themesMap)}</span></h4>
          ${[...themesMap.entries()].sort((a, b) => b[1].length - a[1].length).map(([theme, list]) => `
            <div class="pp-theme"><div class="pp-theme-title">${esc(theme)} <span class="pp-muted">${list.length}</span></div>
              <div class="pp-mgrid">${list.sort((a, b) => BOOK_BUCKETS.indexOf(a.bucket) - BOOK_BUCKETS.indexOf(b.bucket) || a.q - b.q).map(card).join('')}</div></div>`).join('')}
        </section>`).join('');
    } else {
      const sorted = shown.slice().sort((a, b) => String(b.testDate).localeCompare(String(a.testDate)) || String(a.testId).localeCompare(String(b.testId)) || a.q - b.q);
      body = `<div class="pp-mgrid">${sorted.map(card).join('')}</div>`;
    }

    const inMBCount = everything.filter(inMistakeBook).length;
    el.innerHTML = `
      <div class="pp-hero ${isMB ? 'pp-hero-mb' : 'pp-hero-qb'}">
        <div class="pp-hero-icon">${isMB ? '📕' : '🗂️'}</div>
        <div><h3>${isMB ? 'Mistake Book' : 'Question Book'}</h3><p>${isMB
          ? `${all.length} questions you're keeping to learn from. Edit notes, add sources, revise the due ones. Move anything back to the 🗂️ Question Book.`
          : `All ${everything.length} questions from ${analyses.length} test${analyses.length === 1 ? '' : 's'}. ${inMBCount} are in your 📕 Mistake Book; add or remove any with one tap.`}</p>
          <span class="pp-save-status"></span></div>
        <div class="pp-hero-actions">
          ${isMB ? `<button class="p-btn pp-revise-btn" id="pp-revise" ${dueShown.length ? '' : 'disabled'}>🔁 Revise ${dueShown.length} due</button>` : ''}
          <button class="p-btn p-btn-ghost" data-act="refresh">↻ Refresh</button>
        </div>
      </div>
      ${analyses.length ? `
      <div class="pp-card pp-filterbar">
        <div class="pp-cats">${catChips}</div>
        <div class="pp-dd">
          <label>Test<select data-dd="test" class="p-select">${testSel}</select></label>
          <label>Subject<select data-dd="subject" class="p-select">${subjSel}</select></label>
          <label>Theme<select data-dd="theme" class="p-select" ${st.subject ? '' : 'disabled'}>${themeSel}</select></label>
          <label>Topic<select data-dd="topic" class="p-select">${topicSel}</select></label>
          <label>Confidence<select data-dd="tag" class="p-select">${tagSel}</select></label>
          <label>Why wrong<select data-dd="reason" class="p-select">${reasonSel}</select></label>
          ${thirdSel}
          <label>Sort<select data-dd="sort" class="p-select">${sortSel}</select></label>
        </div>
        <div class="pp-dd-foot">
          <input data-search="1" class="p-input" placeholder="Search by subject, topic, question, solution, notes, sources…" value="${esc(st.q)}" />
          <span class="pp-muted">Showing <b>${shown.length}</b>${isMB ? ` · ${dueShown.length} due for revision` : ''}</span>
          ${activeFilters ? '<button class="p-btn p-btn-ghost" data-mb-clear="1">✕ Clear filters</button>' : ''}
        </div>
      </div>
      ${body}`
      : '<div class="pp-card" style="margin:16px;">No tests analysed yet. Use <b>🧪 Analyse</b> to add your first one.</div>'}`;

    setSaveStatus(saving ? 'saving' : mprogDirty ? 'pending' : '');
    el.__book = { analyses, mode, byKey: new Map(shown.map((x) => [itemKey(x), x])) };
    if (isMB) { const rv = $id('pp-revise'); if (rv) rv.addEventListener('click', () => startRevise(el, analyses, dueShown)); }
    bindBook(el);
  }
  /** Old name, still used by Revise's "Back" and a few links. */
  const drawMistakes = (el, analyses) => drawBook(el, analyses, el.id === 'pane-qbook' ? 'question' : 'mistake');

  /** One delegated set of listeners per book pane (cards are re-rendered often). */
  function bindBook(el) {
    if (el.__bound) return;
    el.__bound = true;
    const redraw = () => drawBook(el, el.__book.analyses, el.__book.mode);
    const stOf = () => bookState(el.__book.mode);
    el.addEventListener('click', (e) => {
      const st = stOf();
      const cat = e.target.closest('.pp-cat');
      if (cat) { st.bucket = cat.dataset.v; redraw(); return; }
      if (e.target.closest('[data-mb-clear]')) {
        Object.assign(st, { star: '', test: '', bucket: '', subject: '', theme: '', topic: '', tag: '', reason: '', rev: '', inbook: '', q: '' });
        redraw(); return;
      }
      if (e.target.closest('[data-act="refresh"]')) { renderBook(el.__book.mode, true); return; }
      const sf = e.target.closest('[data-star-filter]');
      if (sf) { st.star = st.star === sf.dataset.starFilter ? '' : sf.dataset.starFilter; redraw(); return; }
      const card = e.target.closest('.pp-mcard[data-key]');
      const x = card && el.__book.byKey.get(card.dataset.key);
      // Reasons ("Why did I get it wrong?")
      const reasons = e.target.closest('.pp-reasons');
      if (reasons && x) { handleReasonClick(e, reasons, x); return; }
      const act = e.target.closest('[data-act]');
      if (!act || !x) return;
      const a = act.dataset.act;
      if (a === 'bm') { const k = act.dataset.bm; patchItem(x, { [k]: !itemOf(x)[k] }); redraw(); return; }
      if (a === 'to-mistake' || a === 'to-question') { patchItem(x, { book: a === 'to-mistake' ? 'mistake' : 'question' }); redraw(); return; }
      if (a === 'edit') {
        card.classList.add('pp-editing');
        card.querySelector('.pp-edit-slot').innerHTML = editorHtml(x);
        return;
      }
      if (a === 'edit-cancel') { card.classList.remove('pp-editing'); card.querySelector('.pp-edit-slot').innerHTML = ''; return; }
      if (a === 'edit-reset') { patchItem(x, { edits: {} }); redraw(); return; }
      if (a === 'edit-save') {
        const slot = card.querySelector('.pp-edit-slot');
        const val = (f) => { const i = slot.querySelector(`[data-ed="${f}"]`); return i ? i.value.trim() : ''; };
        // Keep only what differs from the AI text, so "Reset" and later re-analysis stay clean.
        const a0 = el.__book.analyses.find((t) => t.testId === x.testId);
        const orig = (a0 && a0.questions.find((q) => q.q === x.q)) || {};
        const edits = {};
        EDIT_FIELDS.forEach((f) => { const v = val(f); if (v !== String(orig[f] || '')) edits[f] = v; });
        const opts = {};
        slot.querySelectorAll('[data-ed-opt]').forEach((i) => { const k = i.dataset.edOpt; if (i.value.trim() !== String((orig.options || {})[k] || '')) opts[k] = i.value.trim(); });
        if (Object.keys(opts).length) edits.options = opts;
        patchItem(x, { edits, note: val('note') });
        redraw(); return;
      }
      if (a === 'ref-add') { card.querySelector('.pp-ref-slot').innerHTML = refFormHtml(); const t = card.querySelector('[data-ref="text"]'); if (t) t.focus(); return; }
      if (a === 'ref-cancel') { card.querySelector('.pp-ref-slot').innerHTML = ''; return; }
      if (a === 'ref-save') {
        const slot = card.querySelector('.pp-ref-slot');
        const v = (f) => slot.querySelector(`[data-ref="${f}"]`).value.trim();
        if (!v('text') && !v('url')) { slot.querySelector('[data-ref="text"]').focus(); return; }
        const url = v('url') && !/^https?:\/\//i.test(v('url')) ? 'https://' + v('url') : v('url');
        patchItem(x, { refs: [...(itemOf(x).refs || []), { type: v('type'), text: v('text'), url }] });
        redraw(); return;
      }
      if (a === 'ref-del') {
        const refs = (itemOf(x).refs || []).slice();
        refs.splice(Number(act.dataset.i), 1);
        patchItem(x, { refs });
        redraw();
      }
    });
    el.addEventListener('change', (e) => {
      const st = stOf();
      const dd = e.target.closest('[data-dd]');
      if (dd) {
        st[dd.dataset.dd] = dd.value;
        if (dd.dataset.dd === 'subject') { st.theme = ''; st.topic = ''; }
        if (dd.dataset.dd === 'theme') st.topic = '';
        redraw(); return;
      }
      if (e.target.matches('[data-ed-subject]')) {
        // Editor: theme list follows the subject
        const card = e.target.closest('.pp-mcard');
        const x = el.__book.byKey.get(card.dataset.key);
        const tax = api().TAXONOMY[(x && x.testType) || 'GS'] || api().TAXONOMY.GS;
        const themeSel = card.querySelector('[data-ed="theme"]');
        themeSel.innerHTML = (tax[e.target.value] || ['General']).map((t) => `<option>${esc(t)}</option>`).join('');
      }
    });
    // Remember which test sections you opened or closed.
    el.addEventListener('toggle', (e) => {
      const d = e.target;
      if (!d.matches || !d.matches('.pp-testgroup')) return;
      const st = stOf();
      if (!st.open) st.open = new Set();
      if (d.open) st.open.add(d.dataset.test); else st.open.delete(d.dataset.test);
    }, true);
    el.addEventListener('input', (e) => {
      if (!e.target.matches('[data-search]')) return;
      const st = stOf();
      st.q = e.target.value;
      const pos = e.target.selectionStart;
      redraw();
      const again = el.querySelector('[data-search]');
      if (again) { again.focus(); again.setSelectionRange(pos, pos); }
    });
  }

  // ---------------------------------------------------------------------
  // Revise session: one card at a time. Tap an option (or "Show answer"), then Got it / Missed it.
  // ---------------------------------------------------------------------
  function startRevise(el, analyses, due) {
    const order = ['overconfident', 'wrong', 'lucky', 'unmarked', 'left'];
    const queue = due.slice().sort((a, b) => String(itemOf(a).due || '').localeCompare(String(itemOf(b).due || '')) || order.indexOf(a.bucket) - order.indexOf(b.bucket));
    const session = { i: 0, got: 0, missed: 0 };
    const back = () => drawMistakes(el, analyses);

    const draw = (picked) => {
      if (session.i >= queue.length) {
        el.innerHTML = `<div class="pp-hero pp-hero-mb"><div class="pp-hero-icon">🎉</div><div><h3>Revision done</h3>
          <p>${queue.length} card${queue.length === 1 ? '' : 's'}: ✅ ${session.got} got it · ❌ ${session.missed} missed. Missed ones come back tomorrow; the rest in 3, 7, 21 and 60 days as you keep getting them.</p>
          <span class="pp-save-status"></span></div></div>
          <button class="p-btn p-btn-primary" id="pp-rev-back">Back to Mistake Book</button>`;
        setSaveStatus(saving ? 'saving' : mprogDirty ? 'pending' : 'saved');
        $id('pp-rev-back').addEventListener('click', back);
        return;
      }
      const x = queue[session.i];
      const revealed = picked !== undefined;
      const hasOpts = x.options && typeof x.options === 'object' && Object.keys(x.options).length;
      const right = picked === x.key;
      const opts = hasOpts ? `<ol class="pp-opts pp-rev-opts">${['A', 'B', 'C', 'D'].filter((k) => x.options[k]).map((k) => {
        const cls = !revealed ? '' : k === x.key ? 'pp-opt-key' : k === picked ? 'pp-opt-mine' : '';
        return `<li class="${cls}"><button ${revealed ? 'disabled' : ''} data-pick="${k}"><b>${k}.</b> ${esc(x.options[k])}</button></li>`;
      }).join('')}</ol>` : '';
      el.innerHTML = `
        <div class="pp-rev-top"><button class="p-btn p-btn-ghost" id="pp-rev-end">✕ End</button>
          <span>Card ${session.i + 1} of ${queue.length} · ✅ ${session.got} · ❌ ${session.missed}</span><span class="pp-save-status"></span></div>
        <div class="pp-rev-bar"><span style="width:${Math.round((session.i / queue.length) * 100)}%"></span></div>
        <article class="pp-mcard pp-rev-card pp-tone-${toneOf(x.subject)}">
          <header><span class="pp-bucket pp-b-${x.bucket}">${BUCKETS[x.bucket].icon} ${BUCKETS[x.bucket].label}</span>
            <span class="pp-muted">${esc(x.subject)} › ${esc(x.theme)}</span><span class="pp-mtest">${esc(x.testName)} · Q${x.q}</span></header>
          <div class="pp-mquestion">${esc(x.question || '(Question text not available. Recall the answer for this question, then reveal.)')}</div>
          ${opts}
          ${!revealed ? (hasOpts ? '<div class="pp-muted">Tap your answer.</div>' : '<button class="p-btn p-btn-primary" data-pick="">Show answer</button>') : `
            <div class="pp-rev-result ${hasOpts ? (right ? 'pp-pos' : 'pp-neg') : ''}">${hasOpts ? (right ? '✅ Correct' : `❌ The answer is ${esc(x.key)}`) : `Answer: ${esc(x.key)}`}
              <span class="pp-muted"> · in the test you marked ${esc(x.response || 'nothing')}${x.tags.length ? ' (' + esc(x.tags.join(' ')) + ')' : ''}</span></div>
            ${lackedBox(x)}
            ${x.explanation ? `<p class="pp-rev-exp">💡 ${esc(x.explanation)}</p>` : ''}
            ${solutionBox(x)}
            ${x.bucket !== 'left' ? reasonChips(x, true) : ''}
            <div class="pp-rev-grade">
              <button class="p-btn ${hasOpts && !right ? 'p-btn-primary' : 'p-btn-ghost'}" data-grade="0">❌ Missed it</button>
              <button class="p-btn ${!hasOpts || right ? 'p-btn-primary' : 'p-btn-ghost'}" data-grade="1">✅ Got it</button>
            </div>`}
        </article>`;
      setSaveStatus(saving ? 'saving' : mprogDirty ? 'pending' : '');
      $id('pp-rev-end').addEventListener('click', back);
      el.querySelectorAll('[data-pick]').forEach((b) => b.addEventListener('click', () => draw(b.dataset.pick)));
      el.querySelectorAll('[data-grade]').forEach((b) => b.addEventListener('click', () => {
        const got = b.dataset.grade === '1';
        patchItem(x, reviewItem(itemOf(x), got, todayStr()));
        if (got) session.got++; else session.missed++;
        session.i++;
        draw();
      }));
      const reasons = el.querySelector('.pp-reasons');
      if (reasons) reasons.addEventListener('click', (e) => handleReasonClick(e, reasons, x));
    };
    draw();
  }

  // =====================================================================
  // Progress pane (cross-test dashboard, all from GitHub)
  // =====================================================================
  const prog = { type: 'GS' };
  const TARGET_KEY = (type) => 'upsc_prelims_target_pct_' + type; // % of max marks
  const OLD_TARGET_KEY = (type) => 'upsc_prelims_target_' + type; // marks out of a full paper (before %)
  const VERDICT = {
    attempt: { icon: '✅', text: 'Attempt' },
    borderline: { icon: '🤔', text: 'Borderline' },
    skip: { icon: '⛔', text: 'Skip' },
    'more-data': { icon: '⏳', text: 'Need more data' },
  };

  function getTarget(type) {
    try {
      const v = parseFloat(localStorage.getItem(TARGET_KEY(type)));
      if (v) return v;
      const old = parseFloat(localStorage.getItem(OLD_TARGET_KEY(type)));
      return old ? Math.round((old / (api().qCount(type) * api().SCORE_CORRECT)) * 1000) / 10 : null;
    } catch { return null; }
  }

  /** Simple inline SVG line chart of score per test with an optional target line. */
  function scoreChart(rows, target) {
    if (!rows.length) return '';
    const W = 640, H = 220, L = 40, R = 14, T = 18, B = 34;
    const vals = rows.map((r) => r.pct).concat(target ? [target] : []);
    const lo = Math.max(0, Math.floor((Math.min(...vals) - 10) / 10) * 10);
    const hi = Math.min(100, Math.ceil((Math.max(...vals) + 10) / 10) * 10);
    const x = (i) => (rows.length === 1 ? (L + W - R) / 2 : L + (i * (W - L - R)) / (rows.length - 1));
    const y = (v) => T + ((hi - v) * (H - T - B)) / Math.max(1, hi - lo);
    const grid = [0, 0.25, 0.5, 0.75, 1].map((f) => {
      const v = Math.round(lo + f * (hi - lo));
      return `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="pp-grid"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end" class="pp-axis">${v}%</text>`;
    }).join('');
    const path = rows.map((r, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(r.pct).toFixed(1)}`).join(' ');
    const pts = rows.map((r, i) => `<circle cx="${x(i)}" cy="${y(r.pct)}" r="4" class="pp-pt"><title>${esc(r.name)} · ${esc(r.date)}: ${r.score}/${r.total} marks = ${r.pct}%</title></circle>
      <text x="${x(i)}" y="${y(r.pct) - 9}" text-anchor="middle" class="pp-val">${Math.round(r.pct)}%</text>
      <text x="${x(i)}" y="${H - 12}" text-anchor="middle" class="pp-axis">${esc(String(r.date).slice(5))}</text>`).join('');
    const tgt = target ? `<line x1="${L}" x2="${W - R}" y1="${y(target)}" y2="${y(target)}" class="pp-target"/><text x="${L + 4}" y="${y(target) - 5}" text-anchor="start" class="pp-target-lbl">Target ${target}%</text>` : '';
    return `<svg viewBox="0 0 ${W} ${H}" class="pp-chart" role="img" aria-label="Score per test">${grid}${tgt}<path d="${path}" class="pp-line"/>${pts}</svg>`;
  }

  async function renderProgressPane(force) {
    const el = $id('pane-progress');
    if (!el) return;
    el.innerHTML = '<div class="pp-muted" style="padding:16px;">Loading your tests from GitHub…</div>';
    try {
      const index = await loadIndex(force);
      if (force) cache.clear();
      const [analyses] = await Promise.all([
        Promise.all(index.map((x) => loadAnalysis(x.testId).catch(() => null))).then((l) => l.filter(Boolean)),
        loadMprog(force && !mprogDirty),
      ]);
      drawProgress(el, analyses, index);
    } catch (e) {
      el.innerHTML = `<div class="pp-card pp-warn" style="margin:16px;">⛔ ${esc(e.message)}</div>`;
    }
  }

  /** Local tests with an answer key that aren't in GitHub yet. */
  /** Local tests with an answer key that aren't in GitHub yet, or were synced with an older version of the sync. */
  function unsyncedTests(index) {
    const P = api();
    const byId = new Map(index.map((x) => [x.testId, x]));
    const deleted = P.pGetDeleted();
    return P.pGetTests().filter((t) => {
      if (deleted.includes(t.id) || !Object.keys(t.keys || {}).length) return false;
      const v = byId.get(t.id);
      return !v || (v.lite && (v.liteVersion || 1) < LITE_VERSION);
    });
  }

  async function syncOldTests(btn) {
    const status = $id('pp-sync-status');
    btn.disabled = true;
    try {
      const index = await loadIndex(true);
      const todo = unsyncedTests(index);
      for (let i = 0; i < todo.length; i++) {
        status.textContent = `Saving ${i + 1}/${todo.length}: ${todo[i].name}…`;
        const a = liteAnalysis(todo[i]);
        await vaultPut(`tests/${a.testId}/analysis.json`, textToB64(JSON.stringify(a, null, 1)), `${a.testId}: synced from browser`);
        const at = index.findIndex((x) => x.testId === a.testId);
        if (at >= 0) index[at] = indexEntry(a); else index.push(indexEntry(a));
        cache.set(a.testId, a);
      }
      if (todo.length) await vaultPut('index.json', textToB64(JSON.stringify(index, null, 1)), `index: synced ${todo.length} old tests`);
      indexCache = index;
      status.textContent = `✅ Synced ${todo.length} test${todo.length === 1 ? '' : 's'}.`;
      renderProgressPane(false);
    } catch (e) {
      status.textContent = '⛔ ' + e.message;
      btn.disabled = false;
    }
  }

  function drawProgress(el, allAnalyses, index) {
    const P = api();
    const C = P.SCORE_CORRECT, W = P.SCORE_WRONG;
    const analyses = allAnalyses.filter((a) => a.type === prog.type);
    const total = P.qCount(prog.type) * C; // a full paper: 200 GS, 160 CSAT
    const agg = aggregateProgress(analyses, C, W, total);
    const rows = agg.rows;
    const target = getTarget(prog.type);
    const unsynced = unsyncedTests(index);
    const last = (k) => rows.slice(-k);
    const avg = (list) => (list.length ? Math.round((list.reduce((s, r) => s + r.pct, 0) / list.length) * 10) / 10 : null);
    const recent = avg(last(3));
    const before = avg(rows.slice(-6, -3));
    const delta = recent != null && before != null ? Math.round((recent - before) * 10) / 10 : null;
    const best = rows.length ? rows.reduce((m, r) => (r.pct > m.pct ? r : m)) : null;
    const lite = rows.filter((r) => r.lite).length;

    const ruleCard = (l, label) => {
      const r = agg.rules[l];
      if (!r.attempted) return `<div class="pp-rule"><b>${label}</b><span class="pp-muted">No attempts yet</span></div>`;
      if (l === 'E3') {
        return `<div class="pp-rule pp-rule-e3"><b>${label}</b><div class="pp-rule-big">${r.acc}%</div>
          <span>right across ${r.attempted} answers. ${agg.levels.E3.wrong ? `${agg.levels.E3.wrong} overconfident errors cost ${round2(agg.levels.E3.wrong * (C - W))} marks.` : 'No overconfident errors.'}</span></div>`;
      }
      const v = VERDICT[r.verdict];
      return `<div class="pp-rule pp-v-${r.verdict}"><b>${label}</b><div class="pp-rule-big">${v.icon} ${v.text}</div>
        <span>${r.acc}% right over ${r.attempted} attempts · ${r.perAttempt >= 0 ? '+' : ''}${r.perAttempt} marks per attempt</span></div>`;
    };

    const subjNames = Object.keys(agg.subjects).sort((a, b) => agg.subjects[b].overall.total - agg.subjects[a].overall.total);
    const cols = rows.slice(-8);
    const heatCell = (c) => {
      if (!c || !c.attempted) return '<td class="pp-heat pp-heat-na">–</td>';
      const p = pct(c.correct, c.attempted);
      const lvl = p >= 80 ? 4 : p >= 65 ? 3 : p >= 50 ? 2 : p >= 35 ? 1 : 0;
      return `<td class="pp-heat pp-heat-${lvl}" title="${c.correct}/${c.attempted} correct">${p}%</td>`;
    };
    const trendOf = (s) => {
      const seq = cols.map((r) => agg.subjects[s].perTest[r.testId]).filter((c) => c && c.attempted).map((c) => c.correct / c.attempted);
      if (seq.length < 3) return '';
      const half = Math.floor(seq.length / 2);
      const a = seq.slice(0, half).reduce((x, y) => x + y, 0) / half;
      const b = seq.slice(-half).reduce((x, y) => x + y, 0) / half;
      return b - a > 0.05 ? '<span class="pp-pos">▲</span>' : a - b > 0.05 ? '<span class="pp-neg">▼</span>' : '<span class="pp-muted">▬</span>';
    };

    // Why marks are lost (reasons you tagged in the Mistake Book) + revision status
    const items = bookItems(analyses).filter(revisable);
    const lost = items.filter((x) => x.bucket === 'wrong' || x.bucket === 'overconfident');
    const reasonCount = {};
    lost.forEach((x) => { const r = itemOf(x).reason; if (r) reasonCount[r] = (reasonCount[r] || 0) + 1; });
    const tagged = Object.values(reasonCount).reduce((n, v) => n + v, 0);
    const kinds = { knowledge: 0, technique: 0 };
    const RS = allReasons();
    Object.entries(reasonCount).forEach(([r, n]) => { if (RS[r] && kinds[RS[r].kind] != null) kinds[RS[r].kind] += n; });
    const today = todayStr();
    const dueNow = items.filter((x) => isDue(itemOf(x), today)).length;
    const mastered = items.filter((x) => (itemOf(x).box || 0) >= 4).length;
    const revised = items.filter((x) => itemOf(x).reviews).length;
    const perWrong = round2(C - W);
    const whyCard = rows.length ? `<div class="pp-card"><b>Why you lose marks</b> <span class="pp-muted">from the reasons you tag on wrong answers in the Mistake Book (each wrong answer costs ${perWrong} marks vs getting it right)</span>
      ${tagged ? `<div class="pp-why">${Object.entries(RS).filter(([r]) => reasonCount[r]).sort((x, y) => reasonCount[y[0]] - reasonCount[x[0]]).map(([r, d]) =>
          `<div class="pp-why-row"><span>${d.icon} ${esc(d.short)}</span>${bar(pct(reasonCount[r], tagged), d.kind === 'technique' ? 'pp-fill pp-fill-tech' : 'pp-fill')}<b>${reasonCount[r]}</b><span class="pp-muted">≈ ${round2(reasonCount[r] * perWrong)} marks</span></div>`).join('')}</div>
        <div class="pp-why-verdict">${kinds.technique > kinds.knowledge
          ? `🎯 Exam technique (${kinds.technique}) costs you more than knowledge (${kinds.knowledge}). Practise slow reading of statements, mark eliminations on the QP, and trust your first answer.`
          : `📚 Knowledge gaps (${kinds.knowledge}) cost you more than technique (${kinds.technique}). Revise the weak topics below and keep the Mistake Book revision going.`}</div>
        ${lost.length - tagged > 0 ? `<div class="pp-muted">${lost.length - tagged} wrong answers have no reason yet. Tag them in the Mistake Book.</div>` : ''}`
      : `<div class="pp-muted" style="margin-top:6px;">No reasons tagged yet. In the Mistake Book, tap "Why?" on each wrong answer (concept gap, forgot fact, misread, bad elimination, changed answer, silly).</div>`}
      <div class="pp-rev-stats"><span>🔁 <b>${dueNow}</b> due today</span><span>📝 <b>${revised}</b>/${items.length} revised at least once</span><span>🏆 <b>${mastered}</b> mastered</span>
        ${dueNow ? '<button class="pp-link" data-open-mb="">Revise now →</button>' : ''}</div></div>` : '';

    el.innerHTML = `
      <div class="pp-hero pp-hero-prog">
        <div class="pp-hero-icon">📈</div>
        <div><h3>Progress</h3><p>Every test you've analysed, in one place: scores, what to attempt, subjects, and topics that keep costing you marks.</p></div>
        <button class="p-btn p-btn-ghost" id="pp-prog-refresh">↻ Refresh</button>
      </div>
      <div class="pp-toolbar">
        <div class="pp-chip-row">
          ${['GS', 'CSAT'].map((t) => `<button class="pp-chip ${prog.type === t ? 'active' : ''}" data-prog-type="${t}">${t}</button>`).join('')}
        </div>
        <label class="pp-target-in">🎯 Target % <input id="pp-target" type="number" min="0" max="100" step="0.5" class="p-input" value="${target ?? ''}" placeholder="e.g. 55" /></label>
      </div>
      ${unsynced.length ? `<div class="pp-card pp-sync"><b>⬆️ ${unsynced.length} older test${unsynced.length === 1 ? '' : 's'} in this browser ${unsynced.length === 1 ? 'needs' : 'need'} syncing to GitHub (new, or synced before the latest fixes).</b>
        <span class="pp-muted">Sync copies your answers, key, tags and subjects so Progress covers your full history. No PDFs or AI needed.</span>
        <div><button class="p-btn p-btn-primary" id="pp-sync">Sync old tests</button> <span id="pp-sync-status" class="pp-muted"></span></div></div>` : ''}
      ${!rows.length ? `<div class="pp-card">No ${prog.type} tests in GitHub yet. Analyse a test${unsynced.length ? ' or sync your old ones above' : ''} to see progress.</div>` : `
      <div class="pp-stats">
        <div class="pp-stat pp-stat-main"><b>${rows[rows.length - 1].pct}%</b><span>latest (${rows[rows.length - 1].score}/${rows[rows.length - 1].total})</span></div>
        <div class="pp-stat"><b>${recent != null ? recent + '%' : '–'}</b><span>average of last 3</span></div>
        <div class="pp-stat"><b class="${delta == null ? '' : delta >= 0 ? 'pp-pos' : 'pp-neg'}">${delta == null ? '–' : (delta >= 0 ? '+' : '') + delta + ' pts'}</b><span>vs the 3 before</span></div>
        <div class="pp-stat"><b>${best ? best.pct + '%' : '–'}</b><span>best${best ? ' · ' + esc(best.name) : ''}</span></div>
        <div class="pp-stat"><b>${rows.length}</b><span>tests${lite ? ` (${lite} synced without PDFs)` : ''}</span></div>
        ${target ? `<div class="pp-stat"><b class="${(recent ?? 0) >= target ? 'pp-pos' : 'pp-neg'}">${recent != null ? round2(recent - target) : '–'}</b><span>last-3 average vs target (% points)</span></div>` : ''}
      </div>
      <div class="pp-card"><b>Score per test</b> <span class="pp-muted">% of maximum marks, so 50- and 100-question tests compare; hover a point for the marks.</span>${scoreChart(rows, target)}</div>
      <div class="pp-card"><b>Your attempt rule</b> <span class="pp-muted">From all ${prog.type} tests. A guess pays off above ${Math.round(agg.breakEven * 100)}% accuracy.</span>
        <div class="pp-rules">${ruleCard('E3', 'E3 · Sure')}${ruleCard('E2', 'E2 · 50:50')}${ruleCard('E1', 'E1 · 1 of 3')}${ruleCard('E0', 'E0 · Pure guess')}</div>
        <div class="pp-muted" style="margin-top:6px;">
          ${agg.addons.T.attempted ? `T (trick): ${pct(agg.addons.T.correct, agg.addons.T.attempted)}% right over ${agg.addons.T.attempted}, net ${agg.addons.T.net}. ` : ''}
          ${agg.addons.R.attempted ? `R (revised answer): ${pct(agg.addons.R.correct, agg.addons.R.attempted)}% right over ${agg.addons.R.attempted}, net ${agg.addons.R.net}${agg.addons.R.net < 0 ? ', so trust your first answer more' : ''}.` : ''}
        </div></div>
      ${whyCard}
      <div class="pp-card"><b>Subjects over your last ${cols.length} test${cols.length === 1 ? '' : 's'}</b> <span class="pp-muted">accuracy on attempted questions</span>
        <div class="pp-table-wrap"><table class="pp-table pp-heat-table">
          <tr><th>Subject</th>${cols.map((r) => `<th title="${esc(r.name)}">${esc(String(r.date).slice(5))}</th>`).join('')}<th>Overall</th><th>Net</th><th></th></tr>
          ${subjNames.map((s) => {
            const o = agg.subjects[s].overall;
            return `<tr class="pp-tone-${toneOf(s)}"><td><span class="pp-dot"></span>${esc(s)}</td>${cols.map((r) => heatCell(agg.subjects[s].perTest[r.testId])).join('')}
              ${heatCell(o)}<td class="${o.net >= 0 ? 'pp-pos' : 'pp-neg'}">${o.net}</td><td>${trendOf(s)}</td></tr>`;
          }).join('')}
        </table></div></div>
      ${agg.recurring.length ? `<div class="pp-card"><b>${rows.length >= 2 ? 'Topics that keep costing you' : 'Weak topics'}</b> <span class="pp-muted">${rows.length >= 2 ? 'mistakes in 2+ tests' : 'from your only test so far'} · tap to open in the Mistake Book</span>
        <div class="pp-weak">${agg.recurring.map((t) => `<button class="pp-weak-item" data-mb-subject="${esc(t.subject)}" data-mb-theme="${esc(t.theme)}">${esc(t.label)} <em>${t.mistakes ? `❌${t.mistakes}` : ''} ${t.lucky ? `🍀${t.lucky}` : ''} · ${t.tests} test${t.tests === 1 ? '' : 's'}</em></button>`).join('')}</div></div>` : ''}
      <div class="pp-card"><b>Test by test</b>
        <div class="pp-table-wrap"><table class="pp-table">
          <tr><th>Date</th><th>Test</th><th>Score</th><th>Accuracy</th><th>E3 right</th><th>⚠️</th><th>🍀</th><th>❔</th><th>⬜</th><th></th></tr>
          ${rows.slice().reverse().map((r) => `<tr><td>${esc(r.date)}</td><td>${esc(r.series ? r.series + ' · ' : '')}${esc(r.name)}${r.lite ? ' <span class="pp-muted" title="Synced without PDFs: re-run Analyse Test with the PDFs to add question text">(synced)</span>' : ''}</td>
            <td><b>${r.pct}%</b> <span class="pp-muted">${r.score}/${r.total}</span></td><td>${r.acc}%</td><td>${r.e3Acc == null ? '–' : r.e3Acc + '%'}</td><td>${r.overconfident || ''}</td><td>${r.lucky || ''}</td><td>${r.unmarked || ''}</td><td>${r.left || ''}</td>
            <td><button class="pp-link" data-open-mb="${esc(r.testId)}">Mistakes →</button></td></tr>`).join('')}
        </table></div></div>`}`;

    $id('pp-prog-refresh').addEventListener('click', () => renderProgressPane(true));
    el.querySelectorAll('[data-prog-type]').forEach((b) => b.addEventListener('click', () => { prog.type = b.dataset.progType; drawProgress(el, allAnalyses, index); }));
    $id('pp-target').addEventListener('change', (e) => {
      try { if (e.target.value) localStorage.setItem(TARGET_KEY(prog.type), e.target.value); else localStorage.removeItem(TARGET_KEY(prog.type)); } catch { /* storage blocked */ }
      drawProgress(el, allAnalyses, index);
    });
    const sync = $id('pp-sync');
    if (sync) sync.addEventListener('click', () => syncOldTests(sync));
  }

  // =====================================================================
  // Quick notes (Prelims / Mains / General): a floating "🗒️ Notes" button on every screen.
  // Saved to the vault as notes.json (merged per note, newest edit wins; deletes kept as tombstones),
  // with a copy in this browser so notes work even before GitHub is set up.
  // =====================================================================
  const NOTES_PATH = 'notes.json';
  const NOTES_LOCAL = 'upsc_quick_notes';
  const SCOPES = { prelims: '🔵 Prelims', mains: '✍️ Mains', general: '📌 General' };
  let notes = null;
  let notesDirty = false;
  let notesTimer = null;
  let notesSaving = null;
  const qn = { filter: '', showDone: false };

  function mergeNotes(a, b) {
    const by = new Map();
    [...((a && a.items) || []), ...((b && b.items) || [])].forEach((n) => {
      const cur = by.get(n.id);
      if (!cur || (n.updatedAt || 0) >= (cur.updatedAt || 0)) by.set(n.id, n);
    });
    return { version: 1, items: [...by.values()] };
  }
  function notesLocalRead() { try { return JSON.parse(localStorage.getItem(NOTES_LOCAL)) || { version: 1, items: [] }; } catch { return { version: 1, items: [] }; } }
  function notesLocalWrite() { try { localStorage.setItem(NOTES_LOCAL, JSON.stringify(notes)); } catch { /* storage blocked */ } }
  function notesStatus(text) { const el = $id('qn-status'); if (el) el.textContent = text; }

  async function loadNotes() {
    if (!notes) notes = notesLocalRead();
    if (!ghToken()) { notesStatus('Saved on this device only (add a GitHub token to sync)'); return; }
    try {
      notes = mergeNotes(await vaultGetJson(NOTES_PATH), notes);
      notesLocalWrite();
      notesStatus('');
    } catch (e) { notesStatus('⛔ ' + e.message); }
  }
  function touchNotes() {
    notesLocalWrite();
    notesDirty = true;
    notesStatus('Unsaved…');
    clearTimeout(notesTimer);
    notesTimer = setTimeout(saveNotes, 1500);
  }
  async function saveNotes() {
    if (notesSaving) await notesSaving.catch(() => {});
    if (!notesDirty || !ghToken()) { if (!ghToken()) notesStatus('Saved on this device only (add a GitHub token to sync)'); return; }
    notesDirty = false;
    notesStatus('Saving to GitHub…');
    notesSaving = (async () => {
      notes = mergeNotes(await vaultGetJson(NOTES_PATH), notes);
      await vaultPut(NOTES_PATH, textToB64(JSON.stringify(notes, null, 1)), 'quick notes');
      notesLocalWrite();
    })();
    try { await notesSaving; notesStatus(notesDirty ? 'Unsaved…' : '✅ Saved'); }
    catch (e) { notesDirty = true; notesStatus('⛔ Not saved: ' + e.message); }
    finally { notesSaving = null; }
  }
  window.addEventListener('beforeunload', (e) => { if (notesDirty || notesSaving) { e.preventDefault(); e.returnValue = ''; } });

  function currentScope() {
    const top = document.querySelector('.top-tab-btn.active');
    const t = top && top.dataset.top;
    return t === 'prelims' || t === 'mains' ? t : 'general';
  }

  function drawNotes() {
    const list = $id('qn-list');
    if (!list || !notes) return;
    const live = notes.items.filter((n) => !n.deleted);
    const shown = live.filter((n) => (!qn.filter || n.scope === qn.filter) && (qn.showDone || !n.done))
      .sort((a, b) => (a.done - b.done) || (b.createdAt || 0) - (a.createdAt || 0));
    $id('qn-chips').innerHTML = [['', 'All'], ...Object.entries(SCOPES)].map(([k, label]) => {
      const n = live.filter((x) => (!k || x.scope === k) && !x.done).length;
      return `<button class="pp-chip ${qn.filter === k ? 'active' : ''}" data-qn-filter="${k}">${label} <span>${n}</span></button>`;
    }).join('') + `<label class="qn-done-toggle"><input type="checkbox" id="qn-show-done" ${qn.showDone ? 'checked' : ''}/> show done</label>`;
    list.innerHTML = shown.length ? shown.map((n) => `
      <div class="qn-item ${n.done ? 'qn-done' : ''}" data-id="${esc(n.id)}">
        <input type="checkbox" class="qn-check" ${n.done ? 'checked' : ''} title="Mark done" />
        <div class="qn-body"><div class="qn-text">${esc(n.text)}</div>
          <div class="qn-meta">${SCOPES[n.scope] || ''} · ${esc(new Date(n.createdAt).toLocaleDateString())}</div></div>
        <button class="qn-del" title="Delete">×</button>
      </div>`).join('')
      : `<div class="pp-muted" style="padding:10px 2px;">${live.length ? 'Nothing here.' : 'No notes yet. Jot down anything you want to remember for the next mock or answer.'}</div>`;
  }

  function addNote() {
    const ta = $id('qn-text');
    const text = ta.value.trim();
    if (!text) return;
    const now = Date.now();
    notes.items.push({ id: now.toString(36) + Math.random().toString(36).slice(2, 6), text, scope: $id('qn-scope').value, done: false, createdAt: now, updatedAt: now });
    ta.value = '';
    touchNotes();
    drawNotes();
    ta.focus();
  }

  function initNotes() {
    const fab = document.createElement('button');
    fab.id = 'qn-fab';
    fab.type = 'button';
    fab.textContent = '🗒️ Notes';
    const panel = document.createElement('section');
    panel.id = 'qn-panel';
    panel.hidden = true;
    panel.setAttribute('aria-label', 'Quick notes');
    panel.innerHTML = `
      <div class="qn-head"><b>🗒️ Quick notes</b><span id="qn-status" class="pp-muted"></span><button type="button" class="qn-close" aria-label="Close">×</button></div>
      <div class="qn-add">
        <textarea id="qn-text" rows="2" placeholder="e.g. Read all statements before eliminating · Attempt E2s · Add a map in GS1 answers"></textarea>
        <div class="qn-add-row">
          <select id="qn-scope">${Object.entries(SCOPES).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select>
          <span class="pp-muted">Ctrl/⌘ + Enter to add</span>
          <button type="button" class="p-btn p-btn-primary" id="qn-add">Add note</button>
        </div>
      </div>
      <div class="qn-chips" id="qn-chips"></div>
      <div class="qn-list" id="qn-list"></div>`;
    document.body.appendChild(fab);
    document.body.appendChild(panel);

    const open = async () => {
      panel.hidden = false;
      fab.classList.add('qn-hidden');
      $id('qn-scope').value = currentScope();
      if (!notes) { notes = notesLocalRead(); drawNotes(); }
      $id('qn-text').focus();
      await loadNotes();
      drawNotes();
    };
    fab.addEventListener('click', open);
    panel.querySelector('.qn-close').addEventListener('click', () => { panel.hidden = true; fab.classList.remove('qn-hidden'); });
    $id('qn-add').addEventListener('click', addNote);
    $id('qn-text').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); addNote(); } });
    panel.addEventListener('click', (e) => {
      const f = e.target.closest('[data-qn-filter]');
      if (f) { qn.filter = f.dataset.qnFilter; drawNotes(); return; }
      const item = e.target.closest('.qn-item');
      if (!item) return;
      const n = notes.items.find((x) => x.id === item.dataset.id);
      if (!n) return;
      if (e.target.closest('.qn-del')) {
        if (!confirm('Delete this note?')) return;
        Object.assign(n, { deleted: true, updatedAt: Date.now() });
      } else if (e.target.classList.contains('qn-check')) {
        Object.assign(n, { done: e.target.checked, updatedAt: Date.now() });
      } else return;
      touchNotes();
      drawNotes();
    });
    panel.addEventListener('change', (e) => { if (e.target.id === 'qn-show-done') { qn.showDone = e.target.checked; drawNotes(); } });
  }

  // =====================================================================
  // Wiring
  // =====================================================================
  function showPane(name) {
    const btn = document.querySelector(`.prelims-sub-btn[data-pane="${name}"]`);
    if (btn) btn.click();
  }

  function init() {
    initNotes(); // works on every screen, even if the prelims module is missing
    // Section colours (ui-refresh.css): body[data-section] follows the active top tab.
    const syncSection = () => {
      const active = document.querySelector('.top-tab-btn.active');
      document.body.dataset.section = (active && active.dataset.top) || 'prelims';
    };
    document.querySelectorAll('.top-tab-btn').forEach((b) => b.addEventListener('click', () => setTimeout(syncSection, 0)));
    syncSection();
    if (!api()) { console.warn('PrelimsAPI missing: prelims-pipeline.js loaded before index.html main script?'); return; }
    document.querySelectorAll('.prelims-sub-btn[data-pane="analyse"]').forEach((b) => b.addEventListener('click', renderAnalysePane));
    document.querySelectorAll('.prelims-sub-btn[data-pane="mistakes"]').forEach((b) => b.addEventListener('click', () => renderMistakePane(false)));
    document.querySelectorAll('.prelims-sub-btn[data-pane="qbook"]').forEach((b) => b.addEventListener('click', () => renderBook('question', false)));
    document.querySelectorAll('.prelims-sub-btn[data-pane="progress"]').forEach((b) => b.addEventListener('click', () => renderProgressPane(false)));

    // Prelims bar (top right): replace the Mains model list ("All Vision Models", consensus…) with the
    // Prelims model picker, defaulting to the recommended model for the chosen provider.
    const mainsModelSel = $id('p-model-sel');
    if (mainsModelSel && !$id('pp-top-model')) {
      const top = document.createElement('select');
      top.id = 'pp-top-model';
      top.className = 'p-select';
      top.title = 'AI model for Prelims (Analyse)';
      mainsModelSel.insertAdjacentElement('afterend', top);
      mainsModelSel.style.display = 'none';
      top.addEventListener('change', () => setAnalyseModel(top.value));
    }
    fillAnalyseModel();
    // index.html sets the Prelims provider from the Mains one a moment after load, without a change event.
    setTimeout(fillAnalyseModel, 500);
    setTimeout(fillAnalyseModel, 1500);
    setTimeout(fillAnalyseModel, 5000); // the live model list arrives from the provider a few seconds after load
    document.querySelectorAll('.top-tab-btn[data-top="prelims"]').forEach((b) => b.addEventListener('click', () => setTimeout(fillAnalyseModel, 0)));
    // Refresh the model list when the provider changes.
    const provSel = $id('p-provider-sel');
    if (provSel) provSel.addEventListener('change', () => setTimeout(fillAnalyseModel, 0));

    // Log Test: question count follows the paper type (100 GS / 80 CSAT) until you change it.
    const typeSel = $id('p-type');
    const numQ = $id('p-numq');
    if (typeSel && numQ) {
      const syncCount = () => { numQ.value = api().qCount(typeSel.value); };
      typeSel.addEventListener('change', syncCount);
      syncCount();
    }

    // Mains History: "⬆️ Sync to GitHub" for evaluations saved only in this browser.
    const syncMains = $id('syncMainsBtn');
    if (syncMains) {
      const label = () => {
        const n = loadHistory().filter((e) => e && e.ts && !e.vaultSynced && !(e.vaultFiles && e.vaultFiles.length)).length;
        syncMains.textContent = n ? `⬆️ Sync ${n} to GitHub` : '✅ All in GitHub';
        syncMains.disabled = !n;
      };
      label();
      document.querySelectorAll('[data-view="history"]').forEach((b) => b.addEventListener('click', label));
      syncMains.addEventListener('click', async () => {
        syncMains.disabled = true;
        try { await syncMainsHistory($id('syncMainsStatus')); }
        catch (err) { $id('syncMainsStatus').textContent = '⛔ ' + err.message + ' (what finished so far is saved; click again to continue)'; }
        label();
        if (typeof renderHistory === 'function') renderHistory();
      });
    }

    // "⋯ More" toggles the row of less-used tabs; it stays highlighted while one of them is open.
    const moreBtn = $id('prelims-more-btn');
    const moreRow = $id('prelims-more-row');
    if (moreBtn && moreRow) {
      moreBtn.addEventListener('click', () => {
        moreRow.hidden = !moreRow.hidden;
        moreBtn.setAttribute('aria-expanded', String(!moreRow.hidden));
      });
      document.querySelectorAll('.prelims-sub-btn').forEach((b) => b.addEventListener('click', () => {
        const inMore = !!b.closest('#prelims-more-row');
        moreBtn.classList.toggle('active', inMore);
        if (inMore) moreRow.hidden = false;
      }));
    }
    // Buttons inside rendered reports (delegated: reports are re-rendered often).
    document.addEventListener('click', async (e) => {
      const pdf = e.target.closest('[data-pdf]');
      if (pdf) { openVaultPdf(pdf.dataset.pdf); return; }
      const vf = e.target.closest('[data-vault-file]');
      if (vf) { e.stopPropagation(); openVaultFile(vf.dataset.vaultFile); return; }
      const rs = e.target.closest('[data-rescore]');
      if (rs) {
        const id = rs.dataset.rescore;
        const report = rs.closest('.pp-report');
        const msg = report && report.querySelector('[data-rescore-msg]');
        rs.disabled = true;
        if (msg) msg.textContent = 'Re-scoring with your answer key…';
        try {
          const r = await rescore(id);
          renderReport(report.parentElement, r.analysis);
          const m2 = report.parentElement.querySelector('[data-rescore-msg]');
          if (m2) m2.textContent = rescoreText(r);
        } catch (err) { if (msg) msg.textContent = '⛔ ' + err.message; rs.disabled = false; }
        return;
      }
      const open = e.target.closest('[data-open-mb]');
      if (open) { Object.assign(mb, { star: '', test: open.dataset.openMb, bucket: '', subject: '', theme: '', tag: '', reason: '', rev: '', q: '' }); showPane('mistakes'); return; }
      const go = e.target.closest('[data-analyse-test]');
      if (go) {
        pendingTestId = go.dataset.analyseTest;
        const msg = $id('p-save-msg');
        if (msg) msg.style.display = 'none';
        showPane('analyse');
        return;
      }
      const qf = e.target.closest('[data-qf]');
      if (qf) {
        const wrap = qf.closest('.pp-qlist-wrap');
        wrap.dataset.f = qf.dataset.qf;
        wrap.querySelectorAll('[data-qf]').forEach((b) => b.classList.toggle('active', b === qf));
        return;
      }
      const topic = e.target.closest('[data-mb-subject]');
      if (topic) { Object.assign(mb, { star: '', test: '', bucket: '', tag: '', reason: '', rev: '', q: '', subject: topic.dataset.mbSubject, theme: topic.dataset.mbTheme || '' }); showPane('mistakes'); return; }
      const past = e.target.closest('[data-past]');
      if (past) {
        try { renderReport($id('pp-report'), await loadAnalysis(past.dataset.past)); $id('pp-report').scrollIntoView({ behavior: 'smooth' }); }
        catch (err) { alert(err.message); }
      }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
