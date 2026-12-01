import {
  Segmenter, MAX_SPEAKERS, SAMPLE_RATE, resampleLinear, extractName, capitalizeName,
  matchSpeaker, assignClusters, updateCentroid, normalize, cosine, cleanTranscript, applyCustomWords, formatTime,
} from './core.js';
import { CloudASR, transcribePhraseWS } from './cloud.js';
import { RemoteHost, newCode, peerOptions } from './link.js';
import { GROQ_MODELS, transcribeGroq, testGroqKey, GroqError } from './groq.js';

window.__txLoaded = true;
const $ = (id) => document.getElementById(id);
const SPK_MODEL = 'Xenova/wavlm-base-plus-sv';
const MODELS = {
  tiny: { id: 'Xenova/whisper-tiny', label: 'Liviano (más rápido, menos preciso) · ~45 MB', mb: 45 },
  base: { id: 'Xenova/whisper-base', label: 'Equilibrado (recomendado) · ~90 MB', mb: 90 },
  small: { id: 'Xenova/whisper-small', label: 'Preciso (más lento, para equipos potentes) · ~280 MB', mb: 280 },
};
const DEF = { fs: 34, theme: 'dark', model: 'base', th: 0.80, words: '', mic: '', gain: 6, cloud: true, cloudKey: '', engine: '', roomOn: false, groqKey: '', groqModel: 'whisper-large-v3-turbo', saveCredit: false, dgOk: false, threads: true };

/* ───────────── Estado y persistencia ───────────── */
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

const S = { ...DEF, ...load('tx.settings', {}) };
if (!MODELS[S.model]) S.model = 'base';
if (!S.thv) { if (S.th === 0.85) S.th = 0.80; S.thv = 1; } // el valor 0,85 era demasiado exigente en micrófonos de tablet
if (!S.engine) S.engine = (S.cloud && S.cloudKey) ? 'deepgram' : 'local'; // ajustes de versiones anteriores
if (!GROQ_MODELS[S.groqModel]) S.groqModel = 'whisper-large-v3-turbo';
let speakers = load('tx.speakers', []);
let lines = []; // la pantalla siempre arranca limpia
try { localStorage.removeItem('tx.log'); } catch {}
const lineEls = new Map();
const words = () => S.words.split(/[\n,]/).map((w) => w.trim()).filter(Boolean);
const saveSettings = () => save('tx.settings', S);
const saveSpeakers = () => save('tx.speakers', speakers);
const saveLog = () => {}; // la conversación no se guarda en el equipo (para guardarla: Ajustes → Guardar conversación)
const speakerById = (id) => speakers.find((s) => s.id === id);
/* Promedio general de todas las voces que escuchó este equipo: se resta antes de comparar, así el "color" del micrófono no hace parecer iguales a todas */
let gmean = (() => { const v = load('tx.gmean', null); return v ? Float32Array.from(v) : null; })(), gn = load('tx.gn', 0);
function observeVoice(emb) {
  if (!emb?.length) return;
  if (!gmean || gmean.length !== emb.length) { gmean = Float32Array.from(emb); gn = 1; }
  else { const w = Math.min(gn, 300); for (let i = 0; i < emb.length; i++) gmean[i] = (gmean[i] * w + emb[i]) / (w + 1); gn++; }
  if (gn % 6 === 0) { save('tx.gmean', Array.from(gmean)); save('tx.gn', gn); }
}
function centerVec() {
  if (gmean && gn >= 6) return gmean;
  const cs = cands();
  if (cs.length >= 2) { const m = new Float32Array(cs[0].centroid.length); cs.forEach((c) => c.centroid.forEach((v, i) => { m[i] += v / cs.length; })); return m; }
  return null;
}
const cands = () => speakers.filter((s) => s.centroid && s.centroid.length); // los que tienen huella de voz

/* ───────────── Ajustes visibles ───────────── */
function applySettings() {
  document.documentElement.dataset.theme = S.theme;
  document.documentElement.style.setProperty('--fs', S.fs + 'px');
  $('fs').value = S.fs; $('fsVal').textContent = S.fs + ' px';
  $('theme').value = S.theme;
  $('th').value = S.th; $('thVal').textContent = Number(S.th).toFixed(2);
  $('words').value = S.words;
  $('gain').value = S.gain; $('gainVal').textContent = '×' + S.gain;
  $('engine').value = S.engine; $('cloudKey').value = S.cloudKey || '';
  $('groqKey').value = S.groqKey || ''; $('groqModel').value = S.groqModel;
  $('groqBox').hidden = S.engine === 'local'; $('dgBox').hidden = S.engine !== 'deepgram'; $('groqBackupHint').hidden = S.engine !== 'deepgram';
  $('saveCredit').checked = !!S.saveCredit;
  const m = document.querySelector('meta[name=theme-color]');
  if (m) m.content = S.theme === 'light' ? '#ffffff' : '#0b0f14';
}
$('model').innerHTML = Object.entries(MODELS).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('');
$('model').value = S.model;
$('threads').checked = !!S.threads;
$('threads').onchange = (e) => { S.threads = e.target.checked; threadFail = false; saveSettings(); if (S.threads && !self.crossOriginIsolated) { sessionStorage.removeItem('tx.iso'); location.reload(); } else startWorker(); };
$('fs').oninput = (e) => { S.fs = +e.target.value; applySettings(); saveSettings(); };
$('theme').onchange = (e) => { S.theme = e.target.value; applySettings(); saveSettings(); };
$('th').oninput = (e) => { S.th = +e.target.value; applySettings(); saveSettings(); };
$('gain').oninput = (e) => { S.gain = +e.target.value; applySettings(); saveSettings(); };
$('words').onchange = (e) => { S.words = e.target.value; saveSettings(); };
$('groqModel').innerHTML = Object.entries(GROQ_MODELS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
$('engine').onchange = (e) => { S.engine = e.target.value; saveSettings(); applySettings(); cloudFail = 0; groqPause = 0; reconnectCloud(); setModePill(cloud ? 'cloud' : 'local'); };
$('saveCredit').onchange = (e) => { S.saveCredit = e.target.checked; saveSettings(); gateReset(); };
$('groqModel').onchange = (e) => { S.groqModel = e.target.value; saveSettings(); };
$('groqKey').onchange = (e) => { S.groqKey = e.target.value.trim(); saveSettings(); groqPause = 0; groqFails = 0; setModePill('local'); };
$('groqTest').onclick = async () => {
  const key = $('groqKey').value.trim();
  if (!key) { $('groqMsg').textContent = 'Pegá primero la clave.'; return; }
  $('groqMsg').textContent = 'Probando…';
  try { await testGroqKey(key); $('groqMsg').textContent = '✅ La clave funciona.'; }
  catch (e) { $('groqMsg').textContent = '❌ ' + e.message + '. Revisá la clave y la conexión a internet.'; }
};
$('cloudKey').onchange = (e) => { S.cloudKey = e.target.value.trim(); saveSettings(); cloudFail = 0; reconnectCloud(); };
$('cloudTest').onclick = async () => {
  const key = $('cloudKey').value.trim();
  if (!key) { $('cloudMsg').textContent = 'Pegá primero la clave.'; return; }
  $('cloudMsg').textContent = 'Probando…';
  const c = new CloudASR({ key, diarize: false });
  try { await c.connect(); c.close(); $('cloudMsg').textContent = '✅ Conectó bien con la nube.'; }
  catch (e) { $('cloudMsg').textContent = '❌ No pude conectar: ' + e.message + '. Revisá la clave y la conexión a internet.'; }
};
$('btnSettings').onclick = () => { $('settings').hidden = false; checkReady(); };
$('btnCloseSettings').onclick = () => { $('settings').hidden = true; };
applySettings();

/* ───────────── Transcripción en pantalla ───────────── */
const log = $('log');
let holdUntil = 0, holdTimer = null;
const toBottom = () => { log.scrollTop = log.scrollHeight; $('btnBottom').hidden = true; };
// si la persona sube a releer, se respeta unos segundos y después vuelve sola a lo último
const hold = () => {
  holdUntil = Date.now() + 8000; clearTimeout(holdTimer);
  holdTimer = setTimeout(toBottom, 8100);
};
['wheel', 'touchstart', 'touchmove', 'pointerdown'].forEach((ev) => log.addEventListener(ev, hold, { passive: true }));
log.addEventListener('scroll', () => { $('btnBottom').hidden = log.scrollHeight - log.scrollTop - log.clientHeight < 80; });
$('btnBottom').onclick = () => { holdUntil = 0; clearTimeout(holdTimer); toBottom(); };

function lineLabel(l) {
  if (l.pending || l.waiting) return { cls: '', who: '' };
  if (l.spk === null || l.spk === undefined) return { cls: '', who: '' };
  if (l.spk === '?') return { cls: 'cu', who: '¿Quién?' };
  const sp = speakerById(l.spk);
  return sp ? { cls: 'c' + sp.color, who: sp.name } : { cls: 'cu', who: '¿Quién?' };
}

function renderLine(l) {
  if (!lines.includes(l)) return; // frase borrada con "Limpiar pantalla" mientras se procesaba
  let el = lineEls.get(l.id);
  if (!el) {
    el = document.createElement('p');
    el.dataset.id = l.id;
    el.onclick = () => openAssign(l.id);
    log.appendChild(el);
    lineEls.set(l.id, el);
    $('empty')?.remove();
  }
  const { cls, who } = lineLabel(l);
  el.className = ['line', cls, l.pending ? 'pending' : '', l.uncertain ? 'uncertain' : ''].filter(Boolean).join(' ');
  el.replaceChildren();
  if (who) {
    const w = document.createElement('span');
    w.className = 'who'; w.textContent = who + ':';
    el.append(w, ' ');
  }
  const t = document.createElement('span');
  t.className = 'txt'; t.textContent = l.text;
  el.append(t);
  if (l.interim) {
    const i = document.createElement('span');
    i.className = 'interim'; i.textContent = (l.text ? ' ' : '') + l.interim;
    el.append(i);
  }
  if (Date.now() > holdUntil) log.scrollTop = log.scrollHeight;
  trimOld();
}

function removeLine(id) {
  lines = lines.filter((l) => l.id !== id);
  lineEls.get(id)?.remove();
  lineEls.delete(id);
}
const rerenderAll = () => lines.forEach(renderLine);
// se conservan las últimas 150 frases en pantalla para que siga fluida
function trimOld() {
  while (lines.length > 150) {
    const o = lines[0]; if (o.pending) break;
    lines.shift(); lineEls.get(o.id)?.remove(); lineEls.delete(o.id);
  }
}

/* ───────────── Interlocutores ───────────── */
function renderChips() {
  $('chips').replaceChildren(...speakers.map((sp) => {
    const b = document.createElement('button');
    b.className = 'chip c' + sp.color + (sp.remote ? ' remote' : '');
    b.textContent = sp.name;
    b.onclick = () => openSpkMenu(sp.id);
    return b;
  }));
  $('btnAdd').disabled = speakers.length >= MAX_SPEAKERS;
  $('btnAdd').textContent = speakers.length >= MAX_SPEAKERS ? `Máximo ${MAX_SPEAKERS} interlocutores` : '＋ Agregar interlocutor';
}

function freeColor() {
  const used = new Set(speakers.map((s) => s.color));
  for (let i = 0; i < MAX_SPEAKERS; i++) if (!used.has(i)) return i;
  return 0;
}

/* Elegir el color de un interlocutor */
const N_COLORS = 10;
function buildSwatches(box, selected, onPick) {
  box.replaceChildren(...Array.from({ length: N_COLORS }, (_, i) => {
    const b = document.createElement('button');
    b.type = 'button'; b.style.setProperty('--c', `var(--sp${i})`);
    b.setAttribute('aria-label', 'Color ' + (i + 1)); b.setAttribute('aria-pressed', String(i === selected));
    b.onclick = () => { onPick(i); [...box.children].forEach((x, j) => x.setAttribute('aria-pressed', String(j === i))); };
    return b;
  }));
}
let enColor = 0;

/* Menú de un interlocutor */
let menuId = null;
function openSpkMenu(id) {
  const sp = speakerById(id); if (!sp) return;
  menuId = id;
  $('smTitle').textContent = sp.name;
  $('smTitle').style.color = `var(--sp${sp.color})`;
  $('smName').value = sp.name;
  buildSwatches($('smColors'), sp.color, (i) => {
    sp.color = i; saveSpeakers(); renderChips(); rerenderAll();
    $('smTitle').style.color = `var(--sp${i})`;
  });
  $('spkMenu').hidden = false;
}
function closeSpkMenu() {
  const sp = speakerById(menuId);
  const n = capitalizeName($('smName').value.trim());
  if (sp && n && n !== sp.name) { sp.name = n; saveSpeakers(); renderChips(); rerenderAll(); saveLog(); }
  $('spkMenu').hidden = true; menuId = null;
}
$('smOk').onclick = closeSpkMenu;
$('smRetrain').onclick = () => { const id = menuId; closeSpkMenu(); openEnroll(id); };
$('smDelete').onclick = () => {
  const sp = speakerById(menuId); if (!sp) return;
  if (!confirm(`¿Eliminar a ${sp.name}?`)) return;
  speakers = speakers.filter((s) => s.id !== sp.id);
  for (const [k, v] of dgMap) if (v === sp.id) dgMap.delete(k);
  lines.forEach((l) => { if (l.spk === sp.id) l.spk = '?'; });
  saveSpeakers(); saveLog(); renderChips(); rerenderAll();
  $('spkMenu').hidden = true; menuId = null;
};

/* Cambiar quién dijo una frase (y aprender de la corrección) */
let assignId = null;
function openAssign(lineId) {
  const l = lines.find((x) => x.id === lineId); if (!l || l.pending || !speakers.length) return;
  assignId = lineId;
  const mk = (label, cls, fn) => {
    const b = document.createElement('button');
    b.textContent = label; if (cls) b.className = cls;
    if (cls?.startsWith('c')) b.style.setProperty('--c', `var(--sp${cls.slice(1)})`);
    b.onclick = () => { fn(); $('assign').hidden = true; };
    return b;
  };
  $('asList').replaceChildren(
    ...speakers.map((sp) => mk(sp.name, 'c' + sp.color, () => reassign(l, sp.id))),
    mk('Sin identificar', '', () => reassign(l, '?')),
  );
  $('assign').hidden = false;
}
function reassign(l, spkId) {
  l.spk = spkId; l.uncertain = false;
  const sp = speakerById(spkId);
  if (l.cloud && l.dg != null && l.sess === cloudSess) { // nube: se aprende "esta voz de la nube = esta persona"
    if (spkId === '?') { dgMap.delete(l.dg); dgLocked.delete(l.dg); } else { dgMap.set(l.dg, spkId); dgLocked.add(l.dg); } // lo que corrige la persona manda
    relabelSession(l.dg);
  }
  if (sp && l.emb) {
    if (sp.centroid) updateCentroid(sp, l.emb); else { sp.centroid = Array.from(l.emb); sp.n = 1; }
    saveSpeakers();
  }
  renderLine(l); saveLog();
}
$('asCancel').onclick = () => { $('assign').hidden = true; };

/* ───────────── Motor (worker) ───────────── */
let worker = null, asrReady = false, spkReady = false;
const jobs = new Map();
let jobSeq = 0, files = {}, slowWarned = false, loadStage = '', retries = 0, loadTimer = null;
const diag = [];
const addLog = (t) => { diag.push(t); if (diag.length > 60) diag.shift(); const el = $('diag'); if (el) el.textContent = diag.join('\n'); };

const setNotice = (t) => { $('notice').hidden = !t; $('notice').textContent = t || ''; };

function startWorker() {
  worker?.terminate();
  jobs.forEach((j) => { if (j.lineId) removeLine(j.lineId); });
  jobs.clear();
  asrReady = spkReady = false; files = {};
  try {
    worker = new Worker('worker.js', { type: 'module' });
  } catch (e) {
    setNotice('Este navegador no puede correr el motor de voz. Probá con Chrome o Safari actualizados.');
    return;
  }
  worker.onmessage = onWorker;
  worker.onerror = (e) => setNotice('Error en el motor de voz: ' + (e.message || 'desconocido'));
  $('loadbar').hidden = false; $('loadfill').style.width = '0'; $('loadtext').textContent = 'Cargando reconocimiento de voz…';
  addLog(`${new Date().toLocaleTimeString('es-AR')} Iniciando motor (${MODELS[S.model].id})`);
  loadStage = 'transcripción';
  const useThreads = !!(S.threads && self.crossOriginIsolated && !threadFail);
  worker.postMessage({ type: 'load', asrModel: MODELS[S.model].id, spkModel: SPK_MODEL, threads: useThreads });
  curThreads = useThreads;
  clearTimeout(loadTimer);
  loadTimer = setTimeout(() => {
    if (asrReady) return;
    addLog('El motor no arrancó en 2 minutos.');
    if (curThreads) threadFail = true;
    if (retries++ < 1) { setNotice('El motor tardó demasiado en arrancar. Reiniciándolo…'); startWorker(); }
    else setNotice('El motor de voz no arranca. Mirá Ajustes → Diagnóstico y mandame ese texto.');
  }, 120000);
  updateLive();
}

let threadFail = false, curThreads = false;
function onWorker(e) {
  const m = e.data;
  if (m.type === 'progress') {
    if (m.status === 'done') { if (files[m.file]) files[m.file].loaded = files[m.file].total; }
    else if (m.total) files[m.file] = { loaded: m.loaded || 0, total: m.total };
    const v = Object.values(files);
    const tot = v.reduce((a, f) => a + f.total, 0), got = v.reduce((a, f) => a + f.loaded, 0);
    if (tot) {
      const pct = Math.min(100, Math.round((got / tot) * 100));
      $('loadfill').style.width = pct + '%';
      $('loadtext').textContent = `Cargando ${loadStage}… ${pct} %  (la primera vez se descargan; después quedan guardados)`;
    }
  } else if (m.type === 'asr-ready') {
    asrReady = true;
    $('speed').textContent = `Procesamiento: ${m.threads} ${m.threads === 1 ? 'núcleo' : 'núcleos'}`;
    loadStage = 'identificación de voces'; files = {};
    $('loadtext').textContent = 'Ya puedo transcribir. Cargando identificación de voces en segundo plano…';
    setTimeout(() => { if (asrReady && !spkReady) $('loadbar').hidden = true; }, 4000); // no molestar mientras las voces cargan de fondo
    setNotice('');
  } else if (m.type === 'ready') {
    spkReady = m.speakers;
    $('loadbar').hidden = true;
    if (!m.speakers) setNotice('Transcribo, pero no pude cargar el reconocimiento de voces todavía (se necesita internet la primera vez).');
    checkReady();
  } else if (m.type === 'error') {
    if (curThreads && m.stage === 'asr' && !threadFail && !/fetch|network|internet|HTTP|404|403/i.test(m.message || '')) { threadFail = true; addLog('No pude usar varios núcleos en este navegador. Sigo con uno.'); startWorker(); return; }
    $('loadbar').hidden = true;
    setNotice(navigator.onLine
      ? (/fetch|network|load/i.test(m.message)
        ? 'No pude descargar el reconocimiento de voz (la red lo bloquea o es inestable). Probá de nuevo con otra conexión; se baja una sola vez.'
        : 'No pude cargar el reconocimiento de voz: ' + m.message)
      : 'Primera vez: hace falta internet una sola vez para bajar el reconocimiento de voz. Cuando haya conexión lo hago solo; después funciona sin internet.');
  } else if (m.type === 'log') {
    addLog(m.msg);
  } else if (m.type === 'merged') { // esa frase se junta con la anterior que espera: su renglón desaparece y el texto sale en el primero
    const j = jobs.get(m.id); jobs.delete(m.id); if (j?.lineId) removeLine(j.lineId); updateLive();
  } else if (m.type === 'result') {
    onResult(m);
  } else if (m.type === 'embedding') {
    onEmbedding(m);
  }
}

function sendJob(audio, extra) {
  const id = ++jobSeq;
  jobs.set(id, extra);
  const wantEmbedding = !extra.fixedSpk && (extra.kind === 'enroll' || extra.kind === 'enrollEmb' || speakers.length > 0); // sin interlocutores no hace falta la huella
  worker?.postMessage({ type: 'process', id, audio, wantEmbedding, mergeable: extra.kind === 'line' && !extra.fixedSpk }, [audio.buffer]);
  updateLive();
}

function onResult(m) {
  const job = jobs.get(m.id);
  if (!job) return;
  if (!m.embeddingPending) jobs.delete(m.id);
  updateLive();
  if (m.ms) $('speed').dataset.last = (m.ms / 1000).toFixed(1);
  $('speedLast').textContent = m.ms ? `Última frase: ${(m.ms / 1000).toFixed(1)} s` : '';
  if (m.ms > 7000 && !slowWarned) {
    slowWarned = true;
    setNotice('Este dispositivo tarda en transcribir. Si hay internet, Groq o Deepgram (Ajustes → Motor) son mucho más rápidos. Sin internet: Ajustes → Calidad → Liviano.');
  }
  if (m.error) { setNotice('Error al transcribir: ' + m.error); addLog('Error al transcribir: ' + m.error); }
  if (job.kind === 'enrollEmb') { if (!m.embeddingPending) jobs.delete(m.id); return; }
  if (job.kind === 'enroll') { job.text = m.text; if (!m.embeddingPending) onEnrollResult({ text: m.text, embedding: null }); return; }

  const l = lines.find((x) => x.id === job.lineId); if (!l) return;
  const text = cleanTranscript(applyCustomWords(m.text || '', words()));
  if (!text) { removeLine(l.id); jobs.delete(m.id); return; }
  l.text = text; l.pending = false;
  if (job.fixedSpk) { l.spk = job.fixedSpk; renderLine(l); return; } // frase de un celular: ya se sabe quién es
  if (!speakers.length) l.spk = null;
  else if (m.embeddingPending) l.waiting = true; // se muestra sin color hasta que llegue la huella de voz
  else l.spk = '?';
  renderLine(l); saveLog();
}

let lastSpk = null;
function onEmbedding(m) {
  const job = jobs.get(m.id); jobs.delete(m.id);
  if (job?.kind === 'dgEmb') dgEmbPending--;
  updateLive();
  if (!job) return;
  if (job.kind === 'dgEmb') return onDgEmbedding(job, m.embedding);
  if (job.kind === 'enroll') return onEnrollResult({ text: job.text, embedding: m.embedding });
  if (job.kind === 'enrollEmb') { // modo nube: la huella de voz llega aparte
    if (m.embedding && enroll.stage !== 'idle') {
      const sp = enroll.refId ? speakerById(enroll.refId) : null;
      if (sp) { const e = Float32Array.from(m.embedding); if (sp.centroid) { updateCentroid(sp, e); updateCentroid(sp, e); } else { sp.centroid = Array.from(e); sp.n = 1; } saveSpeakers(); }
      else enroll.emb = m.embedding;
    }
    return;
  }
  const l = lines.find((x) => x.id === job.lineId); if (!l) return;
  l.waiting = false;
  if (!speakers.length) l.spk = null;
  else if (!m.embedding) l.spk = '?';
  else {
    const emb = Float32Array.from(m.embedding);
    l.emb = emb;
    const cs = cands();
    // frases cortas: la huella es poco confiable, así que se favorece a quien hablaba recién
    const pi = lastSpk && job.dur < 1.8 && Date.now() - lastSpk.t < 4000 ? cs.findIndex((x) => x.id === lastSpk.id) : -1;
    const cv = centerVec();
    const r = cs.length ? matchSpeaker(emb, cs, { threshold: S.th, margin: cv ? 0.06 : 0.02, center: cv, prior: pi >= 0 ? { index: pi, bonus: 0.04 } : null }) : { index: -1 };
    if (cs.length) addLog(`Voz de una frase de ${job.dur?.toFixed(1)} s: mejor ${cs[r.best]?.name ?? '-'} ${r.score?.toFixed(2)}, diferencia con la 2.ª ${r.gap?.toFixed(2)} → ${r.index < 0 ? 'sin identificar (no llega a ' + S.th.toFixed(2) + ')' : cs[r.index].name + (r.close ? ' (dudoso)' : '')}`);
    observeVoice(emb);
    if (r.index < 0) l.spk = '?';
    else {
      const sp = cs[r.index];
      l.spk = sp.id; l.uncertain = !!r.close; lastSpk = { id: sp.id, t: Date.now() };
      if (r.confident && job.dur >= 1.2) { updateCentroid(sp, emb); saveSpeakers(); } // solo aprende de frases largas
    }
  }
  renderLine(l); saveLog();
}

/* ───────────── Celulares como micrófonos ───────────── */
let room = null, roomCode = load('tx.room', ''), hostMicOn = true, dgPause = 0, dgFails = 0;
const remotes = new Map();

function setHostMic(on) {
  hostMicOn = on;
  if (seg) seg = new Segmenter({ sampleRate: SAMPLE_RATE }); // evita que quede "detectando voz" colgado
  if (!on) { $('meter').style.width = '0%'; closeLive(); }
  $('roomHostMic').checked = on; updateLive();
}
function roomUrl() { return new URL('mic.html', location.href).href + '?sala=' + roomCode; }

function renderRoom() {
  $('roomCode').textContent = roomCode || '—';
  $('roomUrl').textContent = roomUrl();
  try {
    const qr = globalThis.qrcode(0, 'M'); qr.addData(roomUrl()); qr.make();
    $('roomQr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 1, scalable: true });
  } catch { $('roomQr').textContent = ''; }
  const list = [...remotes.values()];
  $('roomList').replaceChildren(...(list.length ? list.map((r) => { const li = document.createElement('li'); const sp = speakerById(r.spkId); li.textContent = `📱 ${r.name} — conectado`; li.style.color = `var(--sp${sp?.color ?? 0})`; return li; }) : [Object.assign(document.createElement('li'), { textContent: room ? 'Todavía no se conectó ningún celular.' : '' })]));
  $('roomHostMic').checked = hostMicOn;
  const b = $('btnRoom');
  b.textContent = remotes.size ? `📱 ${remotes.size} conectado${remotes.size > 1 ? 's' : ''}` : '📱 Celulares';
  b.className = 'pill roombtn' + (remotes.size ? ' ok' : room ? '' : '');
}

async function startRoom() {
  if (room) return;
  if (!roomCode) { roomCode = newCode(); save('tx.room', roomCode); }
  $('roomMsg').textContent = 'Abriendo la sala…';
  for (let attempt = 0; attempt < 4; attempt++) {
    const h = new RemoteHost({ code: roomCode, opts: peerOptions(new URLSearchParams(location.search)), onJoin: remoteJoin, onAudio: remoteAudio, onLeave: remoteLeave, onCtl: remoteCtl });
    try {
      await h.start(); room = h; S.roomOn = true; saveSettings();
      $('roomMsg').textContent = 'Sala abierta. Esperando celulares…'; renderRoom(); return;
    } catch (e) {
      h.stop();
      if (/en uso/.test(e.message)) { // el código anterior puede tardar unos segundos en liberarse
        if (attempt < 1) { await new Promise((r) => setTimeout(r, 2500)); continue; }
        roomCode = newCode(); save('tx.room', roomCode); continue;
      }
      $('roomMsg').textContent = '❌ ' + e.message; return;
    }
  }
}
function stopRoom() {
  room?.stop(); room = null; remotes.clear(); S.roomOn = false; saveSettings();
  setHostMic(true); $('roomMsg').textContent = 'Sala cerrada.'; renderRoom(); updateLive();
}

function remoteJoin(pid, name, mode) {
  let sp = speakers.find((s) => s.name.toLowerCase() === name.toLowerCase());
  if (!sp) {
    if (speakers.length >= MAX_SPEAKERS) { try { room.peers.get(pid)?.conn.close(); } catch {} setNotice(`Ya hay ${MAX_SPEAKERS} interlocutores: no pude agregar a ${name}.`); return; }
    sp = { id: uid(), name, color: freeColor(), remote: true };
    speakers.push(sp); saveSpeakers(); renderChips();
  }
  remotes.set(pid, { pid, name, spkId: sp.id, mode: mode === 'open' ? 'open' : 'ptt', buf: [], bufN: 0, seg: new Segmenter({ sampleRate: SAMPLE_RATE }), speaking: false });
  if (remotes.size === 1) setHostMic(false); // la tablet deja de escuchar su propio micrófono para no repetir lo que dicen los celulares
  addLog(`${name} se conectó como micrófono.`);
  $('roomMsg').textContent = ''; renderRoom(); updateLive();
}
function remoteLeave(pid) {
  const r = remotes.get(pid); if (r) flushPtt(r); remotes.delete(pid);
  if (r) addLog(`${r.name} se desconectó.`);
  if (!remotes.size) setHostMic(true);
  renderRoom(); updateLive();
}
/* Modo "apretar para hablar": el celular manda start/end y todo lo del medio es una frase (no hace falta detectar voz) */
function flushPtt(r) {
  const n = r.bufN, parts = r.buf; r.buf = []; r.bufN = 0;
  if (n < SAMPLE_RATE * 0.25) return; // un toque sin hablar
  const a = new Float32Array(n); let o = 0;
  for (const p of parts) { a.set(p, o); o += p.length; }
  remoteSegment(r, a);
}
function remoteCtl(pid, d) {
  const r = remotes.get(pid); if (!r) return;
  if (d.mode) { flushPtt(r); r.mode = d.mode === 'open' ? 'open' : 'ptt'; r.speaking = false; r.seg = new Segmenter({ sampleRate: SAMPLE_RATE }); }
  if (d.ptt === 'start') { r.buf = []; r.bufN = 0; r.speaking = true; }
  else if (d.ptt === 'end') { r.speaking = false; flushPtt(r); }
  updateLive();
}
function remoteAudio(pid, a) {
  const r = remotes.get(pid);
  if (!r || !micWanted) return;
  if (r.mode === 'ptt') {
    if (!r.speaking) return;
    r.buf.push(a); r.bufN += a.length;
    if (r.bufN > SAMPLE_RATE * 25) flushPtt(r); // frases larguísimas: se parten cada 25 s
    return;
  }
  const events = r.seg.push(a);
  r.rms = r.seg.lastRms; const was = r.speaking; r.speaking = r.seg.speaking;
  for (const e of events) if (e.type === 'segment') remoteSegment(r, e.audio);
  if (was !== r.speaking) updateLive();
}
function remoteSegment(r, audio) {
  if (enroll.stage !== 'idle') return;
  const l = { id: uid(), t: Date.now(), spk: r.spkId, text: '', pending: true };
  lines.push(l); renderLine(l);
  remotePhrase(audio, l, r.spkId);
}

/* Una frase de un celular: Deepgram (si está elegido), Groq, o el equipo. Si falla, se hace en el equipo. */
async function remotePhrase(audio, l, fixed) {
  const keep = audio.slice();
  groqBusy++; updateLive();
  let text = null;
  try {
    if (S.engine === 'deepgram' && S.cloudKey && navigator.onLine && Date.now() >= dgPause) {
      try { text = (await transcribePhraseWS({ key: S.cloudKey, audio, keyterms: words() })).text; dgFails = 0; }
      catch (e) { addLog(`Deepgram (celular): ${e.message}. Esa frase la hago en el equipo.`); if (++dgFails >= 2) { dgFails = 0; dgPause = Date.now() + 20000; } }
    } else if (groqWanted() || (S.engine === 'deepgram' && S.groqKey && navigator.onLine && Date.now() >= groqPause)) {
      try { text = (await transcribeGroq({ key: S.groqKey, audio, model: S.groqModel, words: words() })).text; groqFails = 0; }
      catch (e) {
        addLog(`Groq (celular): ${e.message}. Esa frase la hago en el equipo.`);
        if (e instanceof GroqError && (e.status === 401 || e.status === 403)) groqPauseFor(3600e3);
        else if (e instanceof GroqError && e.status === 429) groqPauseFor(Math.max(30, e.retryAfter || 60) * 1000);
        else if (++groqFails >= 2) { groqFails = 0; groqPauseFor(20000); }
      }
    }
    if (text === null) { sendJob(keep, { kind: 'line', lineId: l.id, fixedSpk: fixed, dur: keep.length / SAMPLE_RATE }); return; }
    text = cleanTranscript(applyCustomWords(text, words()));
    if (!text) { removeLine(l.id); return; }
    l.text = text; l.pending = false; l.spk = fixed;
    renderLine(l); saveLog();
  } finally { groqBusy--; updateLive(); }
}

$('btnRoom').onclick = async () => { $('room').hidden = false; renderRoom(); if (!room) { await startRoom(); renderRoom(); } };
$('roomClose').onclick = () => { $('room').hidden = true; };
$('roomStop').onclick = () => { if (!remotes.size || confirm('¿Cerrar la sala? Los celulares dejan de transmitir.')) stopRoom(); };
$('roomNew').onclick = async () => { const was = !!room; room?.stop(); room = null; remotes.clear(); setHostMic(true); roomCode = newCode(); save('tx.room', roomCode); renderRoom(); if (was || true) { await startRoom(); renderRoom(); } };
$('roomHostMic').onchange = (e) => setHostMic(e.target.checked);
setInterval(() => { if (!$('room').hidden) renderRoom(); }, 4000);
if (S.roomOn) setTimeout(() => { startRoom().then(renderRoom); }, 1500); // la sala queda abierta entre usos

/* ───────────── Micrófono (escucha siempre; solo se pausa a pedido) ───────────── */
let ctx = null, stream = null, node = null, seg = null, micOn = false, wake = null;
let micWanted = true, lastSound = Date.now(), silentWarned = false, starting = false;

let groqBusy = 0;
const nBusy = () => jobs.size - dgEmbPending + groqBusy;
function updateLive() {
  const el = $('live');
  let t = 'Micrófono en pausa', c = 'live';
  if (micOn) {
    if (seg?.speaking) { t = '🗣 Detecté voz…'; c = 'live hear'; }
    else if (nBusy()) { t = `⏳ Transcribiendo${nBusy() > 1 ? ` (${nBusy()})` : ''}…`; c = 'live busy'; }
    else { t = '🎙 Escuchando…'; }
  } else if (nBusy()) { t = `⏳ Terminando de transcribir (${nBusy()})…`; c = 'live busy'; }
  const rs = [...remotes.values()].find((r) => r.speaking);
  if (rs) { t = `🗣 ${rs.name}…`; c = 'live hear'; }
  else if (!micOn && !nBusy() && remotes.size && micWanted) { t = `🎙 Escuchando a ${remotes.size} celular${remotes.size > 1 ? 'es' : ''}`; c = 'live'; }
  el.textContent = t; el.className = c;
}

async function listMics() {
  try {
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    $('micSel').innerHTML = '<option value="">Predeterminado</option>' + devs.map((d, i) =>
      `<option value="${d.deviceId}">${(d.label || 'Micrófono ' + (i + 1)).replace(/</g, '')}</option>`).join('');
    $('micSel').value = S.mic || '';
  } catch {}
}
$('micSel').onchange = (e) => { S.mic = e.target.value; saveSettings(); if (micWanted) restartMic(); };
navigator.mediaDevices?.addEventListener?.('devicechange', listMics);

async function startMic() {
  if (starting || micOn) return micOn;
  starting = true;
  try {
    const base = { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true };
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: S.mic ? { ...base, deviceId: { exact: S.mic } } : base });
    } catch (e) {
      if (!S.mic) throw e;
      S.mic = ''; saveSettings();
      stream = await navigator.mediaDevices.getUserMedia({ audio: base }); // el micrófono elegido ya no está
    }
  } catch (e) {
    starting = false;
    setNotice('No pude usar el micrófono. Tocá el candado junto a la dirección (o el ícono del micrófono) y permití el micrófono; después tocá “Activar micrófono”.');
    $('btnMic').textContent = '🎙 Activar micrófono'; $('btnMic').classList.remove('on');
    return false;
  }
  try {
    try { ctx = new AudioContext({ sampleRate: SAMPLE_RATE }); } catch { ctx = new AudioContext(); }
    await ctx.audioWorklet.addModule('worklet.js');
    const src = ctx.createMediaStreamSource(stream);
    node = new AudioWorkletNode(ctx, 'capture');
    const mute = ctx.createGain(); mute.gain.value = 0;
    src.connect(node); node.connect(mute); mute.connect(ctx.destination);
    seg = new Segmenter({ sampleRate: SAMPLE_RATE });
    node.port.onmessage = (e) => {
      let a = e.data;
      if (ctx.sampleRate !== SAMPLE_RATE) a = resampleLinear(a, ctx.sampleRate, SAMPLE_RATE);
      onAudio(a);
    };
    stream.getAudioTracks()[0].onended = () => { if (micWanted) restartMic(); };
    if (ctx.state !== 'running') { try { await ctx.resume(); } catch {} }
    if (ctx.state !== 'running') {
      setNotice('Tocá cualquier parte de la pantalla para activar el micrófono.');
      const go = async () => { try { await ctx.resume(); } catch {} if (ctx?.state === 'running') setNotice(''); };
      addEventListener('pointerdown', go, { once: true }); addEventListener('keydown', go, { once: true });
    }
  } catch (e) {
    starting = false;
    setNotice('No pude iniciar el audio: ' + (e.message || e));
    return false;
  }
  micOn = true; starting = false; lastSound = Date.now(); silentWarned = false;
  $('btnMic').textContent = '⏸ Pausar'; $('btnMic').classList.add('on');
  try { wake = await navigator.wakeLock?.request('screen'); } catch {}
  listMics();
  updateLive();
  connectCloud(); // sin esperar: mientras tanto sigue en modo local
  return true;
}

function stopMic() {
  if (seg) seg.flush().forEach(handleEvent);
  micOn = false;
  disconnectCloud();
  try { node?.disconnect(); } catch {}
  stream?.getTracks().forEach((t) => { t.onended = null; t.stop(); });
  try { ctx?.close(); } catch {}
  node = stream = ctx = null;
  try { wake?.release(); } catch {}
  $('btnMic').textContent = '▶ Reanudar'; $('btnMic').classList.remove('on');
  $('meter').style.width = '0'; $('enMeter').style.width = '0';
  updateLive();
}
async function restartMic() { stopMic(); await new Promise((r) => setTimeout(r, 300)); if (micWanted) await startMic(); }

$('btnMic').onclick = async () => {
  if (micOn) { micWanted = false; stopMic(); }
  else { micWanted = true; setNotice(''); await startMic(); }
};
document.addEventListener('visibilitychange', async () => {
  if (micOn && document.visibilityState === 'visible') { try { wake = await navigator.wakeLock?.request('screen'); } catch {} }
});
// vigilante: si el audio se suspende o se corta, lo reactiva solo
setInterval(async () => {
  if (!micWanted || starting) return;
  if (!micOn) { await startMic(); return; }
  if (ctx && ctx.state !== 'running') { try { await ctx.resume(); } catch {} }
  if (stream && stream.getAudioTracks()[0]?.readyState === 'ended') restartMic();
}, 5000);

let peakEnv = 0.05, curGain = 1, smoothGain = 1;
function onAudio(a) {
  // amplificación automática suave: baja de golpe si hay un grito, sube de a poco si hay voz lejana; sin recortes
  let rawPeak = 0;
  for (let i = 0; i < a.length; i += 8) { const v = Math.abs(a[i]); if (v > rawPeak) rawPeak = v; }
  peakEnv = Math.max(rawPeak, peakEnv * 0.985);
  const target = Math.min(Math.max(S.gain, 8), Math.max(1, 0.3 / Math.max(peakEnv, 1e-4)));
  smoothGain = target < smoothGain ? target : Math.min(target, smoothGain * 1.04);
  const g = curGain = smoothGain;
  if (g > 1.05) for (let i = 0; i < a.length; i++) { const v = a[i] * g; a[i] = v > 0.9 ? 0.9 + 0.1 * Math.tanh((v - 0.9) * 10) : v < -0.9 ? -0.9 - 0.1 * Math.tanh((-v - 0.9) * 10) : v; }
  const events = hostMicOn ? seg.push(a) : [];
  const db = 20 * Math.log10(Math.max(seg.lastRms, 1e-5));
  const lvl = Math.max(0, Math.min(1, (db + 60) / 45)) * 100 + '%'; // -60 dB .. -15 dB
  $('meter').style.width = lvl; $('enMeter').style.width = lvl;
  let peak = 0;
  for (let i = 0; i < a.length; i += 16) peak = Math.max(peak, Math.abs(a[i]));
  const now = Date.now();
  if (peak > 0.002) {
    lastSound = now;
    if (silentWarned) { silentWarned = false; setNotice(''); }
  } else if (now - lastSound > 6000 && !silentWarned) {
    silentWarned = true;
    setNotice('No me llega sonido del micrófono. Revisá que no esté silenciado, o elegí otro en Ajustes → Micrófono.');
  }
  if (hostMicOn) { events.forEach(handleEvent); if (cloud) cloudFeed(a); }
  updateLive();
}

function handleEvent(ev) {
  if (ev.type === 'segment') onSegment(ev.audio, ev.durationMs);
}

function onSegment(audio) {
  if (cloud) { // con la nube conectada no se transcribe en el equipo; solo se saca la huella para dar de alta a alguien
    if ((enroll.stage === 'listen' || enroll.stage === 'confirm') && !enroll.embSent) {
      enroll.embSent = true;
      sendJob(audio, { kind: 'enrollEmb' });
    }
    return;
  }
  if (enroll.stage === 'listen') {
    enroll.stage = 'busy';
    $('enMsg').textContent = 'Procesando tu voz…';
    sendJob(audio, { kind: 'enroll' });
    return;
  }
  const l = { id: uid(), t: Date.now(), spk: undefined, text: '', pending: true };
  lines.push(l); renderLine(l);
  if (groqWanted()) { groqLine(audio, l); return; }
  sendJob(audio, { kind: 'line', lineId: l.id, dur: audio.length / SAMPLE_RATE });
}

/* Groq: se transcribe cada frase en la nube; si falla o no hay internet, esa misma frase se hace en el equipo */
function sendEmbedOnly(audio, extra) {
  const id = ++jobSeq;
  jobs.set(id, extra);
  worker?.postMessage({ type: 'embedOnly', id, audio }, [audio.buffer]);
  updateLive();
}

function groqPauseFor(ms) {
  groqPause = Date.now() + ms;
  setModePill('local');
  setTimeout(() => setModePill(cloud ? 'cloud' : 'local'), ms + 100);
}

async function groqLine(audio, l) {
  const keep = audio.slice();
  groqBusy++; updateLive();
  try {
    const r = await transcribeGroq({ key: S.groqKey, audio, model: S.groqModel, words: words() });
    groqFails = 0; groqNoted = false;
    const text = cleanTranscript(applyCustomWords(r.text, words()));
    if (!text) { removeLine(l.id); return; }
    l.text = text; l.pending = false;
    if (!speakers.length) l.spk = null;
    else { l.waiting = true; sendEmbedOnly(keep, { kind: 'line', lineId: l.id, dur: keep.length / SAMPLE_RATE }); }
    renderLine(l); saveLog();
  } catch (e) {
    addLog(`Groq: ${e.message}${e.status ? ' (' + e.status + ')' : ''}. Esa frase la hago en el equipo.`);
    if (e instanceof GroqError && (e.status === 401 || e.status === 403)) {
      groqPauseFor(3600e3); setNotice('La clave de Groq no es válida. Sigo en modo local. Revisala en Ajustes.');
    } else if (e instanceof GroqError && e.status === 429) {
      groqPauseFor(Math.max(30, e.retryAfter || 60) * 1000);
      if (!groqNoted) { groqNoted = true; setNotice('Se alcanzó el límite gratuito de Groq por ahora. Sigo en modo local y vuelvo solo a Groq más tarde.'); }
    } else if (++groqFails >= 2) { groqFails = 0; groqPauseFor(20000); }
    sendJob(keep, { kind: 'line', lineId: l.id, dur: keep.length / SAMPLE_RATE });
  } finally { groqBusy--; updateLive(); }
}

/* ───────────── Alta / refuerzo de interlocutor ───────────── */
const enroll = { stage: 'idle', refId: null, emb: null, embSent: false, buf: '', dg: null, dgCount: {}, timer: null };

async function openEnroll(refId = null) {
  if (!refId && speakers.length >= MAX_SPEAKERS) return;
  if (!micOn) { micWanted = true; if (!(await startMic())) return; }
  Object.assign(enroll, { stage: 'listen', refId, emb: null, embSent: false, buf: '', dg: null, dgCount: {} });
  clearTimeout(enroll.timer);
  const sp = refId ? speakerById(refId) : null;
  $('enTitle').textContent = sp ? `Reforzar la voz de ${sp.name}` : 'Nuevo interlocutor';
  $('enMsg').textContent = sp ? `${sp.name}: hablá unos 5 segundos (contá algo, lo que sea)` : 'Decí tu nombre en voz alta';
  $('enForm').hidden = $('enSave').hidden = $('enRetry').hidden = true;
  $('enroll').hidden = false;
}

function onEnrollResult(m) {
  if (enroll.stage !== 'busy') return;
  if (!m.embedding) {
    enroll.stage = 'listen';
    $('enMsg').textContent = spkReady ? 'Fue muy corto. Probá de nuevo, un poco más largo.' : 'El reconocimiento de voces no está listo todavía. Esperá un momento y probá de nuevo.';
    return;
  }
  enroll.emb = m.embedding; enroll.stage = 'confirm';
  const sp = enroll.refId ? speakerById(enroll.refId) : null;
  if (sp) {
    const e = Float32Array.from(m.embedding);
    updateCentroid(sp, e); updateCentroid(sp, e); saveSpeakers();
    $('enMsg').textContent = `Listo, mejoré la voz de ${sp.name}.`;
    $('enRetry').hidden = true; $('enSave').hidden = true; $('enCancel').textContent = 'Cerrar';
    return;
  }
  const guess = extractName(cleanTranscript(m.text || ''));
  const cs = cands();
  const dup = cs.length ? matchSpeaker(Float32Array.from(m.embedding), cs, { threshold: S.th }) : { index: -1 };
  $('enMsg').textContent = (guess ? `Entendí: “${guess}”` : 'No entendí el nombre. Escribilo abajo.')
    + (dup.index >= 0 ? `  ⚠ Esta voz se parece a la de ${cs[dup.index].name}.` : '');
  $('enName').value = guess;
  enColor = freeColor(); buildSwatches($('enColors'), enColor, (i) => { enColor = i; });
  $('enForm').hidden = $('enSave').hidden = $('enRetry').hidden = false;
  $('enCancel').textContent = 'Cancelar';
}

$('enRetry').onclick = () => {
  Object.assign(enroll, { stage: 'listen', emb: null, embSent: false, buf: '', dg: null, dgCount: {} }); clearTimeout(enroll.timer);
  $('enMsg').textContent = 'Decí tu nombre en voz alta';
  $('enForm').hidden = $('enSave').hidden = $('enRetry').hidden = true;
};
$('enSave').onclick = () => {
  let name = capitalizeName($('enName').value.trim());
  if (!name || (!enroll.emb && !cloud)) return;
  if (speakers.some((s) => s.name === name)) name += ' 2';
  const sp = { id: uid(), name, color: enColor, centroid: enroll.emb ? Array.from(enroll.emb) : null, n: 1 };
  speakers.push(sp);
  if (cloud && enroll.dg != null) { dgMap.set(enroll.dg, sp.id); relabelSession(enroll.dg); }
  saveSpeakers(); renderChips(); closeEnroll();
};
$('enCancel').onclick = closeEnroll;
function closeEnroll() { clearTimeout(enroll.timer); enroll.stage = 'idle'; $('enroll').hidden = true; $('enCancel').textContent = 'Cancelar'; }
$('btnAdd').onclick = () => openEnroll(null);

/* ───────────── Guardar / borrar ───────────── */
$('btnSave').onclick = () => {
  const txt = lines.filter((l) => !l.pending && l.text).map((l) => {
    const { who } = lineLabel(l);
    return `[${formatTime(new Date(l.t))}] ${who ? who + ': ' : ''}${l.text}`;
  }).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([txt], { type: 'text/plain;charset=utf-8' }));
  a.download = `conversacion-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.txt`;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
};
/* Limpiar pantalla (con "Deshacer" por unos segundos) */
let cleared = null, undoTimer = null;
function clearScreen() {
  if (!lines.length) return;
  cleared = lines.filter((l) => !l.pending);
  lines = []; lineEls.forEach((el) => el.remove()); lineEls.clear();
  live = null; // si había una frase en curso desde la nube, la próxima empieza de cero
  $('btnUndo').hidden = false; clearTimeout(undoTimer);
  undoTimer = setTimeout(() => { $('btnUndo').hidden = true; cleared = null; }, 10000);
  if (!$('empty')) { const e = document.createElement('p'); e.className = 'empty'; e.id = 'empty'; e.textContent = 'Pantalla limpia. Sigo escuchando.'; log.append(e); }
}
$('btnClearScreen').onclick = clearScreen;
$('btnClear').onclick = () => { if (confirm('¿Limpiar la conversación de la pantalla?')) { $('settings').hidden = true; clearScreen(); } };
$('btnUndo').onclick = () => {
  if (!cleared) return;
  const back = cleared; cleared = null; $('btnUndo').hidden = true; clearTimeout(undoTimer);
  lines = back.concat(lines); lineEls.forEach((el) => el.remove()); lineEls.clear(); lines.forEach(renderLine); holdUntil = 0; toBottom();
};
$('btnForget').onclick = () => {
  if (!confirm('¿Borrar todas las voces guardadas?')) return;
  speakers = []; dgMap.clear(); saveSpeakers(); renderChips();
  lines.forEach((l) => { if (l.spk && l.spk !== '?') l.spk = null; }); rerenderAll(); saveLog();
};

/* ───────────── Conexión y estado "listo sin internet" ───────────── */
function updNet() {
  const on = navigator.onLine;
  $('net').textContent = on ? 'En línea' : 'Sin conexión';
  $('net').className = 'pill ' + (on ? 'ok' : 'off');
}
addEventListener('online', () => { updNet(); groqFails = 0; setModePill(cloud ? 'cloud' : 'local'); if (!asrReady) startWorker(); cloudFail = 0; connectCloud(); checkReady(); });
addEventListener('offline', () => { updNet(); setModePill('local'); if (cloud) onCloudClosed('sin internet'); checkReady(); });

async function cacheHas(cacheName, test, min = 1) {
  try {
    const c = await caches.open(cacheName);
    return (await c.keys()).filter((r) => test(r.url)).length >= min;
  } catch { return false; }
}
async function checkReady() {
  const base = new URL('./', location.href);
  const inSw = async (p) => { try { return !!(await caches.match(new URL(p, base).href)); } catch { return false; } };
  const m = MODELS[S.model];
  const checks = [
    ['La aplicación', await inSw('app.js') && await inSw('index.html') && await inSw('lib/transformers.min.js')],
    ['El motor de voz', (await inSw('lib/ort-wasm-simd-threaded.asyncify.wasm')) || (await inSw('lib/ort-wasm-simd-threaded.wasm'))],
    [`Transcripción (${m.id.split('/')[1]})`, await cacheHas('transformers-cache', (u) => u.includes(m.id) && u.endsWith('.onnx'), 2)],
    ['Reconocimiento de voces', await cacheHas('transformers-cache', (u) => u.includes(SPK_MODEL) && u.endsWith('.onnx'))],
  ];
  $('checks').innerHTML = checks.map(([n, ok]) => `<li>${ok ? '✅' : '⬜'} ${n}</li>`).join('');
  const all = checks.every(([, ok]) => ok);
  const p = $('offlineReady');
  p.textContent = all ? '✔ Listo sin internet' : 'Falta descargar (con internet, una vez)';
  p.className = 'pill ' + (all ? 'ok' : 'warn');
  $('modelHint').textContent = all ? '' : 'Cambiar de calidad por primera vez necesita internet para bajar ese modelo.';
  return all;
}

$('model').onchange = async (e) => {
  const prev = S.model; S.model = e.target.value;
  const m = MODELS[S.model];
  const cached = await cacheHas('transformers-cache', (u) => u.includes(m.id) && u.endsWith('.onnx'), 2);
  if (!cached && !navigator.onLine) {
    S.model = prev; e.target.value = prev;
    setNotice('Para usar esa calidad hace falta internet la primera vez (se baja una sola vez).');
    return;
  }
  saveSettings(); startWorker();
};

/* ───────────── Nube (Deepgram) con respaldo local ───────────── */
let cloud = null, connecting = false, cloudSess = 0, cloudFail = 0, reconnectTimer = null;
let dgMap = new Map(), live = null, liveTimer = null, ring = [], cloudUntil = 0;
let cloudRing = [], cloudRingN = 0, dgStats = new Map(), dgLocked = new Set(), dgEmbPending = 0, dgEmbT = 0;
const cloudWanted = () => !!(S.engine === 'deepgram' && S.cloudKey && navigator.onLine);
let groqPause = 0, groqFails = 0, groqNoted = false;
const groqWanted = () => !!(S.groqKey && navigator.onLine && Date.now() >= groqPause && (S.engine === 'groq' || (S.engine === 'deepgram' && !cloud))); // Groq elegido, o de respaldo si Deepgram no está disponible

function setModePill(state) {
  const el = $('mode');
  if (S.engine === 'groq' && S.groqKey) {
    if (groqWanted()) { el.textContent = '☁ Groq'; el.className = 'pill ok'; }
    else { el.textContent = '📴 Local (sin nube)'; el.className = 'pill warn'; }
    return;
  }
  if (S.engine !== 'deepgram' || !S.cloudKey) { el.textContent = '📴 Local'; el.className = 'pill'; return; }
  if (state !== 'cloud' && state !== 'connecting' && groqWanted()) { el.textContent = '☁ Groq (respaldo)'; el.className = 'pill warn'; return; }
  if (state === 'cloud') { el.textContent = '☁ En la nube'; el.className = 'pill ok'; }
  else if (state === 'connecting') { el.textContent = '☁ Conectando…'; el.className = 'pill warn'; }
  else { el.textContent = '📴 Local (sin nube)'; el.className = 'pill warn'; }
}

function spkForDg(dg) {
  if (!speakers.length) return null;
  if (dg == null) return '?';
  const id = dgMap.get(dg);
  return id && speakerById(id) ? id : '?';
}
function relabelSession(dg) {
  lines.forEach((x) => { if (x.cloud && x.sess === cloudSess && x.dg === dg) { x.spk = spkForDg(dg); renderLine(x); } });
  saveLog();
}

function newLive(dg) {
  const l = { id: uid(), t: Date.now(), text: '', interim: '', dg, sess: cloudSess, cloud: true, spk: spkForDg(dg) };
  lines.push(l);
  return l;
}
/* El texto provisional (interim) no se copia a la pantalla al cerrar: el definitivo siempre llega y, si se copiara antes, saldría repetido.
   Solo si pasaron 3,5 s sin novedades se conserva (commit) y se recuerda para descartar el definitivo si aparece más tarde. */
let ghost = { n: '', t: 0 }, lastFinalEnd = 0, lastFinalN = '';
const normTxt = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9ñ ]/g, ' ').replace(/\s+/g, ' ').trim();
function closeLive(commit) {
  clearTimeout(liveTimer);
  if (!live) return;
  if (live.interim) {
    if (commit === true) { live.text = (live.text + ' ' + live.interim).trim(); ghost = { n: normTxt(live.interim), t: Date.now() }; }
    live.interim = '';
  }
  if (live.text) renderLine(live); else removeLine(live.id);
  saveLog(); live = null;
}
const armLive = () => { clearTimeout(liveTimer); liveTimer = setTimeout(() => closeLive(true), 3500); };

function onCloudInterim(r) {
  if (enroll.stage !== 'idle' || !r.text) return;
  const dg = r.lastDg;
  // el hablante que da el texto provisional cambia seguido; el cambio real de hablante se resuelve con el texto definitivo
  if (!live) live = newLive(dg);
  live.interim = r.text; live.spk = spkForDg(live.dg ?? dg);
  renderLine(live); armLive();
}

function onCloudFinal(r) {
  if (enroll.stage === 'listen') { onEnrollCloud(r); return; }
  if (enroll.stage !== 'idle') return; // mientras se confirma un alta no se escribe en pantalla
  if (!r.text) { if (r.speechFinal) closeLive(); return; }
  // descartar lo que ya se escribió: misma franja de audio, mismo texto que el definitivo anterior o que un provisional ya conservado
  const we = r.words?.length ? r.words[r.words.length - 1].end : null;
  const nt = normTxt(r.text);
  if (we != null && Number.isFinite(we) && we <= lastFinalEnd + 0.001) { addLog('Nube: frase repetida descartada (misma franja de audio).'); return; }
  if (nt && ghost.n && Date.now() - ghost.t < 12000 && (ghost.n === nt || ghost.n.includes(nt) || nt.includes(ghost.n))) { ghost = { n: '', t: 0 }; if (we != null) lastFinalEnd = we; addLog('Nube: frase repetida descartada (ya estaba en pantalla).'); return; }
  if (we != null && Number.isFinite(we)) lastFinalEnd = we;
  lastFinalN = nt;
  const runs = r.runs.length ? r.runs : [{ dg: null, text: r.text }];
  for (const run of runs) {
    if (live && live.dg !== run.dg) closeLive();
    if (!live) live = newLive(run.dg);
    live.text = (live.text + ' ' + applyCustomWords(run.text, words())).trim();
    live.interim = ''; live.spk = spkForDg(live.dg);
    renderLine(live);
    queueDgEmbedding(run);
  }
  saveLog();
  if (r.speechFinal) closeLive(); else armLive();
}

/* alta de interlocutor mientras la nube está conectada: el nombre sale del texto y la voz de la nube se asocia a esa persona */
function onEnrollCloud(r) {
  if (r.text) enroll.buf = (enroll.buf + ' ' + r.text).trim();
  for (const w of r.words || []) if (Number.isInteger(w.speaker)) enroll.dgCount[w.speaker] = (enroll.dgCount[w.speaker] || 0) + 1;
  clearTimeout(enroll.timer);
  if (!enroll.buf) return;
  if (r.speechFinal) finishEnrollCloud(); else enroll.timer = setTimeout(finishEnrollCloud, 1800);
}
function finishEnrollCloud() {
  if (enroll.stage !== 'listen') return;
  const best = Object.entries(enroll.dgCount).sort((a, b) => b[1] - a[1])[0];
  enroll.dg = best ? +best[0] : null;
  enroll.stage = 'confirm';
  const sp = enroll.refId ? speakerById(enroll.refId) : null;
  if (sp) {
    if (enroll.dg != null) { dgMap.set(enroll.dg, sp.id); relabelSession(enroll.dg); }
    $('enMsg').textContent = `Listo, ya reconozco a ${sp.name} en esta conversación.`;
    $('enRetry').hidden = true; $('enSave').hidden = true; $('enCancel').textContent = 'Cerrar';
    return;
  }
  const guess = extractName(cleanTranscript(enroll.buf));
  $('enMsg').textContent = guess ? `Entendí: “${guess}”` : 'No entendí el nombre. Escribilo abajo.';
  $('enName').value = guess;
  $('enForm').hidden = $('enSave').hidden = $('enRetry').hidden = false;
  $('enCancel').textContent = 'Cancelar';
}

/* audio hacia la nube: solo mientras hay voz (más 1,6 s de cola) para gastar menos crédito */
setInterval(() => {
  if (!micOn) return;
  const st = cloud?.stats, db = Math.round(20 * Math.log10(Math.max(seg?.lastRms || 0, 1e-5)));
  addLog(`${new Date().toLocaleTimeString('es-AR')} mic ${db} dB (amplif. ×${curGain.toFixed(1)})${seg?.speaking ? ' (voz)' : ''}, ` + (cloud ? `nube: enviados ${st.sent} bloques, recibidos ${st.msgs} (${st.results} resultados, ${st.texts} con texto)${st.last ? ', último: ' + st.last : ''}` : 'sin nube'));
}, 10000);

/* "Ahorrar crédito": solo se manda audio mientras alguien habla (más 0,8 s antes y 1,5 s después). Si está apagado, se manda todo. */
let gatePre = [], gatePreN = 0, gateUntil = 0, gateOpen = false;
function gateReset() { gatePre = []; gatePreN = 0; gateUntil = 0; gateOpen = false; }
function cloudFeed(a) {
  if (!cloud) return;
  if (!S.saveCredit) { cloudSend(a); return; }
  const now = Date.now();
  if (seg.speaking) gateUntil = now + 1500;
  if (now > gateUntil) {
    gatePre.push(a.slice()); gatePreN += a.length;
    while (gatePreN > SAMPLE_RATE * 0.8 && gatePre.length > 1) gatePreN -= gatePre.shift().length;
    if (gateOpen) { gateOpen = false; cloud.finalize(); }
    return;
  }
  gateOpen = true;
  if (gatePre.length) { const p = gatePre; gatePre = []; gatePreN = 0; p.forEach(cloudSend); }
  cloudSend(a);
}
function cloudSend(a) {
  // la voz baja o lejana también cuenta, y Deepgram decide qué es voz
  if (!cloud) return;
  const s0 = cloud.samples;
  cloud.send(a);
  if (cloud.samples > s0) { // se guardan los últimos 90 s para poder sacar la huella de voz de cada frase que devuelve la nube
    cloudRing.push({ s: s0, a: a.slice() }); cloudRingN += a.length;
    while (cloudRingN > SAMPLE_RATE * 90) cloudRingN -= cloudRing.shift().a.length;
  }
}
function cutCloudAudio(t0, t1) {
  const s0 = Math.max(0, Math.round(t0 * SAMPLE_RATE)), s1 = Math.round(t1 * SAMPLE_RATE);
  if (s1 <= s0 || !cloudRing.length || s0 < cloudRing[0].s) return null;
  const out = new Float32Array(s1 - s0); let got = 0;
  for (const c of cloudRing) {
    const cs = c.s, ce = cs + c.a.length;
    if (ce <= s0) continue;
    if (cs >= s1) break;
    const from = Math.max(s0, cs), to = Math.min(s1, ce);
    out.set(c.a.subarray(from - cs, to - cs), from - s0); got += to - from;
  }
  return got >= (s1 - s0) * 0.9 ? out : null;
}

/* Quién es cada voz de la nube: se saca la huella de voz de cada frase y se compara con las personas guardadas.
   Así se reconocen también las que se dieron de alta otro día, y después de una reconexión. */
function queueDgEmbedding(run) {
  if (dgEmbPending >= 3 && Date.now() - dgEmbT > 20000) dgEmbPending = 0; // por si alguna respuesta se perdió
  if (dgEmbPending >= 3 || run.dg == null || !cands().length || !(run.end - run.start >= 1.0)) return;
  const a = cutCloudAudio(run.start - 0.05, Math.min(run.end + 0.05, run.start + 8));
  if (!a) return;
  dgEmbPending++; dgEmbT = Date.now();
  sendEmbedOnly(a, { kind: 'dgEmb', dg: run.dg, sess: cloudSess, dur: a.length / SAMPLE_RATE });
}
function onDgEmbedding(job, embedding) {
  if (!embedding || job.sess !== cloudSess) return;
  const emb = Float32Array.from(embedding), w = Math.min(job.dur, 6);
  let st = dgStats.get(job.dg);
  if (!st) { st = { sum: new Float32Array(emb.length) }; dgStats.set(job.dg, st); }
  for (let i = 0; i < emb.length; i++) st.sum[i] += emb[i] * w;
  const cl = new Map([...dgStats].map(([dg, x]) => [dg, normalize(x.sum)]));
  const cs = cands();
  observeVoice(emb);
  const cv = centerVec();
  const asg = assignClusters(cl, cs, { threshold: Math.max(0.6, S.th - 0.10), margin: cv ? 0.04 : 0.02, center: cv });
  const inf = asg.info.get(job.dg);
  if (inf) addLog(`Voz #${job.dg} de la nube (${job.dur.toFixed(1)} s): parece ${speakerById(inf.id)?.name} ${inf.score.toFixed(2)}, diferencia con la 2.ª ${inf.gap.toFixed(2)} → ${asg.has(job.dg) ? 'asignada' : 'sin asignar'}`);
  for (const [dg, a] of asg) {
    if (dgLocked.has(dg) || dgMap.get(dg) === a.id) continue;
    dgMap.set(dg, a.id); relabelSession(dg);
  }
  const mine = asg.get(job.dg);
  const sp = mine && speakerById(mine.id);
  if (sp && job.dur >= 1.5 && cosine(emb, sp.centroid) >= S.th + 0.03) { updateCentroid(sp, emb); saveSpeakers(); }
}

async function connectCloud() {
  if (connecting || cloud || !micOn || !cloudWanted()) { setModePill(cloud ? 'cloud' : 'local'); return; }
  connecting = true; setModePill('connecting');
  let c = null;
  for (const diarize of [true, false]) {
    const cand = new CloudASR({
      key: S.cloudKey, keyterms: words(), diarize,
      onInterim: onCloudInterim, onFinal: onCloudFinal, onUtteranceEnd: closeLive,
      onError: (m) => addLog('Nube: ' + m),
      onClose: (code) => { if (cloud === cand) onCloudClosed('código ' + code); },
    });
    try { await cand.connect(); c = cand; addLog(`Nube conectada (${diarize ? 'con' : 'sin'} reconocimiento de hablantes).`); break; }
    catch (e) { addLog(`Nube (${diarize ? 'con' : 'sin'} hablantes): ${e.message}`); }
  }
  connecting = false;
  if (!c || !micOn) { c?.close(); cloudFail++; setModePill('local'); cloudFailNotice(); scheduleReconnect(); return; }
  cloud = c; cloudSess++; dgMap = new Map(); live = null; ring = [];
  cloudRing = []; cloudRingN = 0; dgStats = new Map(); dgLocked = new Set(); dgEmbPending = 0; cloudFail = 0; gateReset(); lastFinalEnd = 0; lastFinalN = ''; ghost = { n: '', t: 0 };
  if (!S.dgOk) { S.dgOk = true; saveSettings(); }
  setModePill('cloud'); setNotice('');
  speakers.length && addLog('Nube: las voces de cada persona se vuelven a asociar al hablar o tocando una frase.');
}

function cloudFailNotice() {
  const backup = S.groqKey ? ' Uso Groq mientras tanto.' : ' Sigo en modo local.';
  if (S.dgOk && cloudFail >= 2) setNotice('Deepgram dejó de responder. Puede ser que se haya agotado el crédito: revisalo en console.deepgram.com (Billing). Tu clave funcionaba antes.' + backup);
  else if (cloudFail === 1) setNotice(S.dgOk ? 'No pude conectar con Deepgram. Reintento solo.' + backup : 'No pude conectar con la nube (¿la clave es correcta?).' + backup);
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  if (!cloudWanted() || !micOn) return;
  // primero reintenta seguido; si sigue sin andar, cada 5 minutos (por si el usuario cargó saldo)
  reconnectTimer = setTimeout(connectCloud, cloudFail > 6 ? 300000 : Math.min(60000, 8000 * Math.max(1, cloudFail)));
}

function onCloudClosed(why) {
  addLog('Nube desconectada: ' + why + '. Sigo en modo local.');
  closeLive();
  try { cloud?.close(); } catch {}
  cloud = null; ring = [];
  setModePill('local'); scheduleReconnect();
}

function disconnectCloud() {
  clearTimeout(reconnectTimer);
  const c = cloud; cloud = null;
  if (c) { c.finalize(); setTimeout(() => { c.close(); closeLive(); }, 900); } // deja salir lo último que se dijo
  setModePill('local');
}

function reconnectCloud() {
  const c = cloud; cloud = null; clearTimeout(reconnectTimer);
  if (c) c.close();
  closeLive(); setModePill('local');
  connectCloud();
}

/* ───────────── Instalar la app ───────────── */
let installEvt = null;
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone;
function showInstall(text, withButton) {
  if (standalone()) return;
  $('installText').textContent = text;
  $('btnInstall').hidden = !withButton;
  $('install').hidden = false;
}
addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault(); installEvt = e;
  showInstall('Instalá la app para abrirla con un toque, aunque no haya internet.', true);
});
addEventListener('appinstalled', () => { $('install').hidden = true; installEvt = null; });
$('btnInstall').onclick = async () => {
  if (!installEvt) return;
  installEvt.prompt();
  try { await installEvt.userChoice; } catch {}
  installEvt = null; $('install').hidden = true;
};
if (/iphone|ipad|ipod/i.test(navigator.userAgent) && !standalone()) {
  showInstall('Para instalarla en el iPhone/iPad: tocá el botón Compartir (el cuadradito con la flecha) y elegí “Agregar a inicio”.', false);
}

/* ───────────── Arranque ───────────── */
async function init() {
  renderChips(); updNet(); setModePill('local');
  try { await navigator.storage?.persist?.(); } catch {}
  if ('serviceWorker' in navigator) {
    try {
      const reg = await navigator.serviceWorker.register('sw.js');
      // para usar varios núcleos la página tiene que cargarse a través del service worker: la primera vez (o tras una actualización) se recarga una sola vez
      if (S.threads && !self.crossOriginIsolated && !sessionStorage.getItem('tx.iso')) {
        if (reg.installing || reg.waiting || !navigator.serviceWorker.controller) {
          await Promise.race([new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true })), new Promise((r) => setTimeout(r, 5000))]);
        }
        if (navigator.serviceWorker.controller) { sessionStorage.setItem('tx.iso', '1'); location.reload(); return; }
      }
    } catch (e) { setNotice('No pude activar el modo sin internet en este navegador.'); }
  }
  startWorker();
  checkReady();
  startMic(); // escucha desde que se abre
}
init();
