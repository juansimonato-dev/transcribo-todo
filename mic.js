import { RemoteMic, peerOptions, normCode } from './link.js';
import { resampleLinear, SAMPLE_RATE } from './core.js';

const $ = (id) => document.getElementById(id);
const q = new URLSearchParams(location.search);
const store = { get: (k) => { try { return localStorage.getItem(k) || ''; } catch { return ''; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };
$('mcName').value = store.get('tx.micName');
$('mcCode').value = normCode(q.get('sala') || store.get('tx.micCode'));

let rm = null, ctx = null, stream = null, muted = false, wake = null, lastAudio = 0;
const err = (m) => { $('mcErr').textContent = m || ''; $('mcErr').hidden = !m; };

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
      if (!muted) rm?.send(a);
    };
    if (ctx.state !== 'running') await ctx.resume();
    rm = new RemoteMic({ code, name, opts: peerOptions(q), onState: (s, why) => {
      $('mcState').textContent = s === 'open' ? `✅ Conectado a la tablet como ${name}` : s === 'connecting' ? 'Conectando…' : `⚠ ${why || 'sin conexión'}. Reintentando…`;
      $('mcState').className = 'mcstate ' + (s === 'open' ? 'ok' : s === 'lost' ? 'bad' : '');
    } });
    $('mcJoin').hidden = true; $('mcLive').hidden = false;
    await rm.start();
    try { wake = await navigator.wakeLock?.request('screen'); } catch {}
  } catch (e) { err('No pude conectar: ' + (e.message || e)); $('mcGo').disabled = false; $('mcJoin').hidden = false; $('mcLive').hidden = true; }
}
$('mcGo').onclick = go;
$('mcMute').onclick = () => { muted = !muted; $('mcMute').textContent = muted ? '🎙 Activar micrófono' : '🔇 Silenciar'; $('mcState').dataset.muted = muted; };
$('mcExit').onclick = () => { rm?.stop(); stream?.getTracks().forEach((t) => t.stop()); ctx?.close(); try { wake?.release(); } catch {} location.reload(); };
// avisos útiles: audio detenido (pantalla bloqueada) y pantalla encendida
setInterval(async () => {
  if (!rm) return;
  const stale = Date.now() - lastAudio > 3000;
  $('mcWarn').hidden = !stale; if (stale) $('mcWarn').textContent = 'El audio se detuvo. Mantené la pantalla encendida y esta página abierta.';
  if (ctx && ctx.state !== 'running') { try { await ctx.resume(); } catch {} }
  if (document.visibilityState === 'visible' && !wake?.released && !wake) { try { wake = await navigator.wakeLock?.request('screen'); } catch {} }
}, 2000);
document.addEventListener('visibilitychange', async () => { if (document.visibilityState === 'visible' && rm) { try { wake = await navigator.wakeLock?.request('screen'); } catch {} } });
if (q.get('sala') && $('mcName').value) $('mcGo').focus();
