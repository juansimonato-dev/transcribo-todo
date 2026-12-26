import { RemoteMic, peerOptions, normCode } from './link.js';
import { resampleLinear, SAMPLE_RATE } from './core.js';

const $ = (id) => document.getElementById(id);
const q = new URLSearchParams(location.search);
const store = { get: (k) => { try { return localStorage.getItem(k) || ''; } catch { return ''; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };
$('mcName').value = store.get('tx.micName');
$('mcCode').value = normCode(q.get('sala') || store.get('tx.micCode'));

let rm = null, ctx = null, stream = null, wake = null, lastAudio = 0;
let mode = ['ptt', 'tap', 'open'].includes(store.get('tx.micMode')) ? store.get('tx.micMode') : 'ptt';
let talking = false, tailTimer = null, ring = [];
const err = (m) => { $('mcErr').textContent = m || ''; $('mcErr').hidden = !m; };

const HINTS = {
  ptt: 'Mantené el botón apretado mientras hablás y soltalo al terminar la frase.',
  tap: 'Tocá el botón para empezar a hablar y tocalo de nuevo al terminar la frase.',
  open: 'El micrófono queda siempre abierto: sirve si estás lejos de los demás. Si hay otros celulares cerca, se puede repetir lo que dicen.',
};
function paintTalk() {
  const b = $('mcTalk');
  b.classList.toggle('on', talking); b.classList.toggle('open', mode === 'open');
  b.textContent = mode === 'open' ? '🎙 Micrófono abierto (se oye todo)' : talking ? '🔴 Hablando… ' + (mode === 'ptt' ? 'soltá al terminar' : 'tocá al terminar') : mode === 'ptt' ? '🎙 Mantené presionado para hablar' : '🎙 Tocá para hablar';
  $('mcModeHint').textContent = HINTS[mode];
  document.querySelectorAll('#mcModes button').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.mode === mode)));
}
function startTalk() {
  clearTimeout(tailTimer);
  if (mode === 'open' || !rm?.ready) return;
  if (!talking) {
    talking = true; rm.sendCtl({ ptt: 'start' });
    ring.forEach((c) => rm.send(c)); ring = []; // un instante antes de apretar, por si empezaste a hablar un poco antes
    try { navigator.vibrate?.(25); } catch {}
  }
  paintTalk();
}
function stopTalk(now = false) {
  if (!talking) return;
  const end = () => { talking = false; rm?.sendCtl({ ptt: 'end' }); paintTalk(); };
  clearTimeout(tailTimer);
  if (now) end(); else tailTimer = setTimeout(end, 450); // un poquito más, por si soltaste antes de terminar la palabra
}
function setMode(m) { stopTalk(true); mode = m; store.set('tx.micMode', m); rm?.sendCtl({ mode: m }); paintTalk(); }
document.querySelectorAll('#mcModes button').forEach((b) => { b.onclick = () => setMode(b.dataset.mode); });

const talkBtn = $('mcTalk');
talkBtn.addEventListener('pointerdown', (e) => { e.preventDefault(); try { talkBtn.setPointerCapture(e.pointerId); } catch {} if (mode === 'ptt') startTalk(); else if (mode === 'tap') (talking ? stopTalk() : startTalk()); });
['pointerup', 'pointercancel'].forEach((t) => talkBtn.addEventListener(t, () => { if (mode === 'ptt') stopTalk(); }));
talkBtn.addEventListener('contextmenu', (e) => e.preventDefault());
addEventListener('keydown', (e) => { if (e.code === 'Space' && !e.repeat && document.activeElement?.tagName !== 'INPUT') { e.preventDefault(); if (mode === 'ptt') startTalk(); else if (mode === 'tap') (talking ? stopTalk() : startTalk()); } });
addEventListener('keyup', (e) => { if (e.code === 'Space' && mode === 'ptt') stopTalk(); });

async function go() {
  err('');
  const name = $('mcName').value.trim(), code = normCode($('mcCode').value);
  if (!name) { err('Escribí tu nombre.'); return; }
  if (code.length < 4) { err('Escribí el código que aparece en la tablet.'); return; }
  store.set('tx.micName', name); store.set('tx.micCode', code);
  $('mcGo').disabled = true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch { err('No pude usar el micrófono. Permitilo en el candado junto a la dirección y probá de nuevo.'); $('mcGo').disabled = false; return; }
  try {
    try { ctx = new AudioContext({ sampleRate: SAMPLE_RATE }); } catch { ctx = new AudioContext(); }
    await ctx.audioWorklet.addModule('worklet.js');
    const node = new AudioWorkletNode(ctx, 'capture'), src = ctx.createMediaStreamSource(stream), sink = ctx.createGain();
    sink.gain.value = 0; src.connect(node); node.connect(sink); sink.connect(ctx.destination);
    node.port.onmessage = (e) => {
      let a = e.data;
      if (ctx.sampleRate !== SAMPLE_RATE) a = resampleLinear(a, ctx.sampleRate, SAMPLE_RATE);
      let pk = 0; for (let i = 0; i < a.length; i += 8) pk = Math.max(pk, Math.abs(a[i]));
      $('mcMeter').style.width = Math.min(100, pk * 160) + '%'; lastAudio = Date.now();
      if (mode === 'open') rm?.send(a);
      else if (talking) rm?.send(a);
      else { ring.push(a); if (ring.length > 3) ring.shift(); }
    };
    if (ctx.state !== 'running') await ctx.resume();
    rm = new RemoteMic({ code, name, mode, opts: peerOptions(q), onState: (s, why) => {
      if (s === 'kicked') { try { sessionStorage.setItem('tx.kicked', '1'); } catch {} $('mcExit').onclick(); return; }
      if (s !== 'open') stopTalk(true);
      $('mcState').textContent = s === 'open' ? `✅ Conectado a la tablet como ${name}` : s === 'connecting' ? 'Conectando…' : `⚠ ${why || 'sin conexión'}. Reintentando…`;
      $('mcState').className = 'mcstate ' + (s === 'open' ? 'ok' : s === 'lost' ? 'bad' : '');
    } });
    $('mcJoin').hidden = true; $('mcLive').hidden = false; paintTalk();
    await rm.start();
    try { wake = await navigator.wakeLock?.request('screen'); } catch {}
  } catch (e) { err('No pude conectar: ' + (e.message || e)); $('mcGo').disabled = false; $('mcJoin').hidden = false; $('mcLive').hidden = true; }
}
$('mcGo').onclick = go;
$('mcExit').onclick = () => { stopTalk(true); rm?.stop(); stream?.getTracks().forEach((t) => t.stop()); ctx?.close(); try { wake?.release(); } catch {} location.reload(); };
paintTalk();
try { if (sessionStorage.getItem('tx.kicked')) { sessionStorage.removeItem('tx.kicked'); setTimeout(() => err('La tablet te desconectó. Si querés volver, tocá Conectar.'), 100); } } catch {}
// avisos útiles: audio detenido (pantalla bloqueada) y pantalla encendida
setInterval(async () => {
  if (!rm) return;
  const stale = Date.now() - lastAudio > 3000;
  $('mcWarn').hidden = !stale; if (stale) $('mcWarn').textContent = 'El audio se detuvo. Mantené la pantalla encendida y esta página abierta.';
  if (ctx && ctx.state !== 'running') { try { await ctx.resume(); } catch {} }
}, 2000);
document.addEventListener('visibilitychange', async () => { if (document.visibilityState === 'visible' && rm) { try { wake = await navigator.wakeLock?.request('screen'); } catch {} } });

/* ───── Instalar como app, escanear el QR y recordar la configuración ───── */
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
let deferred = null;
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferred = e; if (!standalone) $('mcInstall').hidden = false; });
$('mcInstall').onclick = async () => { try { deferred?.prompt(); await deferred?.userChoice; } catch {} deferred = null; $('mcInstall').hidden = true; };
addEventListener('appinstalled', () => { $('mcInstall').hidden = true; });
if (/iphone|ipad|ipod/i.test(navigator.userAgent) && !standalone) $('mcIosHint').hidden = false;

let scanStream = null, scanOn = false;
function stopScan() { scanOn = false; scanStream?.getTracks().forEach((t) => t.stop()); scanStream = null; $('mcVideo').hidden = true; $('mcScanStop').hidden = true; $('mcScan').hidden = false; }
function codeFromText(t) { try { return normCode(new URL(t).searchParams.get('sala') || ''); } catch { return normCode(t); } }
if ('BarcodeDetector' in globalThis) {
  $('mcScan').hidden = false;
  $('mcScan').onclick = async () => {
    err('');
    try {
      const det = new BarcodeDetector({ formats: ['qr_code'] });
      scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      const v = $('mcVideo'); v.srcObject = scanStream; await v.play(); v.hidden = false; $('mcScanStop').hidden = false; $('mcScan').hidden = true; scanOn = true;
      while (scanOn) {
        const found = await det.detect(v).catch(() => []);
        const c = found.map((f) => codeFromText(f.rawValue)).find((x) => x.length >= 4);
        if (c) { $('mcCode').value = c; stopScan(); return; }
        await new Promise((r) => setTimeout(r, 300));
      }
    } catch { stopScan(); err('No pude abrir la cámara para escanear. Escribí el código a mano.'); }
  };
  $('mcScanStop').onclick = stopScan;
}
