/* ============================================================================
   CAT-9 — Cosmonaut Assistance Tool, portable video unit.

   This file owns the machine, not the picture: the transport, the servo, the
   fault behaviour, the audio and the panel. Everything the picture actually is
   happens in signal.js / chain.js.
   ============================================================================ */
const APP_VER = '2.2.0';

/* ---------------------------------------------------------------------------
   Parameters. These are properties of the hardware, not of a look — the units
   are microseconds, megahertz and fractions of a scanline.
   --------------------------------------------------------------------------- */
const DEFAULTS = {
  /* camera head */
  gain: 1.05, lag: 0.30, sensorBloom: 0.55, dark: 0.30, focus: 1.10, gammaEnc: 0.45,
  /* encoder */
  encChromaLP: 7.0, setup: 0.02,
  /* record chain */
  preemph: 0.55, emphClip: 0.22,
  headLo: 0.50, headHi: 0.50,
  tapeNoise: 0.32, contact: 0.88, azimuth: 0.90, limiter: 1.0,
  deemph: 0.55, doc: 1, fmNoise: 0.35, streak: 0.45,
  chromaBW: 0.50, chromaNoise: 0.30, chromaOut: 1.0, lumaBW: 0.42,
  /* transport */
  wow: 0.30, flutter: 0.35, jitterAmt: 0.30, headSwitch: 0.75,
  /* receiver */
  comb: 0.0, chromaGain: 1.0, decodeBW: 0.45, hue: 0.0, delayLine: 0.92, flywheel: 0.72,
  /* display */
  persist: 0.60, beam: 0.85, bright: 1.05, contrast: 1.05, gammaDisp: 0.90,
  curve: 0.20, mask: 0.35, scan: 0.45, bloom: 0.40, vig: 0.45, converge: 0.35,
  interlace: 1.0,
  /* behaviour */
  faults: 0.45
};

const PRESETS = {
  'NEW STOCK': { tapeNoise:.16, fmNoise:.16, chromaNoise:.12, contact:.97, azimuth:.96,
                 wow:.12, flutter:.14, jitterAmt:.10, headSwitch:.45, lag:.18, dark:.15,
                 lumaBW:.62, chromaBW:.68, decodeBW:.55, faults:.14, persist:.5, scan:.4,
                 streak:.30, converge:.22 },
  'SP PLAYED':  { ...DEFAULTS },
  'LP WORN':    { tapeNoise:.52, fmNoise:.52, chromaNoise:.48, contact:.72, azimuth:.80,
                  wow:.48, flutter:.55, jitterAmt:.48, headSwitch:.85, lag:.42, dark:.45,
                  lumaBW:.26, chromaBW:.30, decodeBW:.35, preemph:.68, faults:.62,
                  persist:.66, scan:.55, delayLine:.84, streak:.60, converge:.45 },
  'ARCHIVE 82': { tapeNoise:.62, fmNoise:.60, chromaNoise:.58, contact:.60, azimuth:.70,
                  wow:.62, flutter:.68, jitterAmt:.62, headSwitch:.92, lag:.50, dark:.55,
                  lumaBW:.20, chromaBW:.22, decodeBW:.30, preemph:.75, emphClip:.30,
                  faults:.82, persist:.72, scan:.6, delayLine:.72, curve:.26, vig:.58,
                  streak:.72, converge:.55 },
  'BAD SPLICE': { tapeNoise:.75, fmNoise:.72, chromaNoise:.70, contact:.42, azimuth:.55,
                  wow:.85, flutter:.88, jitterAmt:.85, headSwitch:1.0, lag:.55, dark:.62,
                  lumaBW:.16, chromaBW:.16, decodeBW:.26, faults:1.0, delayLine:.55,
                  flywheel:.5, persist:.75, scan:.62, curve:.3, vig:.66, streak:.85, converge:.6 },
  'E-E BYPASS': { tapeNoise:.0, fmNoise:.0, chromaNoise:.0, contact:1.0, azimuth:1.0,
                  wow:.0, flutter:.0, jitterAmt:.0, headSwitch:.0, lag:.10, dark:.05,
                  lumaBW:1.0, chromaBW:1.0, decodeBW:.7, preemph:.0, deemph:.0, streak:.0,
                  faults:.0, persist:.35, scan:.3, curve:.12, mask:.2, bloom:.25, vig:.25, converge:.1 }
};

const P = { ...DEFAULTS };

/* ---------------------------------------------------------------------------
   Machine state
   --------------------------------------------------------------------------- */
const S = {
  booted: false, source: 'cam', facing: 'environment',
  recording: false, mode: 'STANDBY',
  tcSec: 0, counter: 0, runtime: 0, battery: 0.93,
  system: 'PAL',
  osdOn: true, audioOn: false, ultraviolet: 0,
  preset: 'SP PLAYED', tapeName: 'E-180', speed: 'SP',
  showTracking: 0, tracking: 0,
  messages: [], warn: 0, warnText: '',
  /* live physical channels */
  field: 0, fieldIdx: 0, transportPhase: 0, wearScroll: 0,
  roll: 0, rollVel: 0, vsyncOK: 1,
  dropout: 0.12, wear: 0.10, clog: 0, clogY: 0.5,
  chromaLevel: 1, hueErr: 0, agc: 1, flash: 1,
  trkBurst: 0, jitterBoost: 0, dropoutBoost: 0, wearBoost: 0,
  freeze: false, signal: 0.9, glitch: 0,
  fps: 0, fieldMs: 0
};

let jitter = null;
let camTex = null;
let sys = null;

/* ---------------------------------------------------------------------------
   Source
   --------------------------------------------------------------------------- */
const video = document.getElementById('vid');
let barsCanvas, barsCtx, camAspect = 1, srcReady = false;

async function startCamera(){
  stopCamera();
  try{
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: S.facing }, width: { ideal: 1280 },
               height: { ideal: 1280 }, frameRate: { ideal: 30 } },
      audio: false
    });
    video.srcObject = stream;
    video.setAttribute('playsinline', '');
    await video.play();
    S.source = 'cam'; srcReady = true;
    msg('CAMERA HEAD ONLINE');
    return true;
  } catch(e){
    S.source = 'bars'; srcReady = true;
    msg('NO CAMERA - INTERNAL PATTERN', true);
    toast('Camera unavailable: ' + (e.name || e.message));
    return false;
  }
}
function stopCamera(){
  const st = video.srcObject;
  if(st){ st.getTracks().forEach(t => t.stop()); video.srcObject = null; }
}

/* An internal pattern generator, square, with the things the chain needs in
   order to show what it is doing: saturated edges for the chroma bandwidth, a
   frequency wedge for the luma bandwidth, and movement for the scan. */
function drawBars(t){
  const c = barsCtx, w = barsCanvas.width, h = barsCanvas.height;
  const bars = ['#c0c0c0','#c0c000','#00c0c0','#00c000','#c000c0','#c00000','#0000c0'];
  const bw = w / 7;
  for(let i = 0; i < 7; i++){ c.fillStyle = bars[i]; c.fillRect(i * bw, 0, bw + 1, h * 0.58); }

  c.fillStyle = '#101010'; c.fillRect(0, h * 0.58, w, h * 0.42);

  // frequency wedge — increasingly fine vertical bars
  c.fillStyle = '#ffffff';
  let x = 0, pitch = 1;
  while(x < w * 0.62){
    c.fillRect(w * 0.02 + x, h * 0.61, pitch, h * 0.16);
    x += pitch * 2; pitch += 0.14;
  }

  // greyscale staircase
  for(let i = 0; i < 8; i++){
    const v = Math.round(255 * i / 7);
    c.fillStyle = `rgb(${v},${v},${v})`;
    c.fillRect(i * w / 8, h * 0.79, w / 8 + 1, h * 0.10);
  }

  // moving element
  const bx = (t * 110) % (w + 140) - 70;
  c.fillStyle = '#ffffff'; c.fillRect(bx, h * 0.90, 60, h * 0.08);
  c.fillStyle = '#ff2020'; c.fillRect(w - bx - 44, h * 0.90, 44, h * 0.08);

  c.fillStyle = '#ffffff';
  c.font = `bold ${Math.round(h * 0.05)}px ui-monospace, Menlo, monospace`;
  c.fillText('CAT-9', w * 0.03, h * 0.53);
}

function uploadSource(t){
  if(S.source === 'cam' && video.readyState >= 2 && video.videoWidth){
    camAspect = video.videoWidth / video.videoHeight;
    CHAIN.uploadCam(camTex, video);
  } else {
    drawBars(t);
    camAspect = 1;
    CHAIN.uploadCam(camTex, barsCanvas);
  }
}

/* ---------------------------------------------------------------------------
   TRANSPORT
   The tape does not arrive at the head on time. Wow is a slow speed error over
   roughly one drum revolution, flutter is faster, and there is per-line scatter
   on top. All of it is expressed as a timing error in samples, which is the
   only thing timing error physically is.
   --------------------------------------------------------------------------- */
function buildJitter(){
  const H = sys.fieldLines;
  const bias = CHAIN.JITTER_BIAS;
  const spl = sys.spl;
  // one sample at 24 MHz is ~42 ns; a few hundred nanoseconds of error is a
  // visible wobble, several microseconds is a tear
  const usec = spl / 64;             // samples per microsecond

  for(let L = 0; L < H; L++){
    const f = L / H;
    let v = bias;
    v += Math.sin(S.transportPhase + f * Math.PI * 2) * P.wow * 0.9 * usec;
    v += Math.sin(S.transportPhase * 7.7 + f * Math.PI * 11) * P.flutter * 0.30 * usec;
    v += (Math.random() - 0.5) * P.jitterAmt * 0.22 * usec;

    // manual tracking: the head is off the centre of the track, worst where the
    // helical scan starts
    v += S.tracking * (0.25 + 0.75 * (1 - f)) * 1.1 * usec;

    // a servo that has lost lock throws whole microseconds around
    if(S.trkBurst > 0.001){
      const band = Math.max(0, Math.sin((f * 1.7 - S.transportPhase * 0.3) * Math.PI * 2));
      v += (Math.random() - 0.5) * S.trkBurst * band * 9 * usec;
    }

    // the head hands over at the bottom of the field
    if(L > H - 7) v += P.headSwitch * 3.2 * usec;

    jitter[L] = v;
  }
}

/* ---------------------------------------------------------------------------
   FAULTS
   Each of these perturbs a physical quantity and then lets the chain decide
   what that looks like. None of them draws anything.
   --------------------------------------------------------------------------- */
const FAULTS = {
  servo: { mean: 15, label: 'Servo unlock', run(){
    S.trkBurst = 0.5 + Math.random() * 0.5;
    decay('trkBurst', 0.3 + Math.random() * 1.2);
    msg('SERVO UNLOCK', true); audioFault('servo');
  }},
  vhold: { mean: 46, label: 'V-hold loss', run(){
    S.vsyncOK = 0;
    S.rollVel = (0.4 + Math.random() * 1.6) * (Math.random() < 0.5 ? -1 : 1);
    setTimeout(() => { S.vsyncOK = 1; }, 400 + Math.random() * 1500);
    msg('FIELD SYNC LOST', true); audioFault('vhold');
  }},
  chroma: { mean: 30, label: 'Chroma loss', run(){
    S.chromaLevel = 0.03;
    rampTo('chromaLevel', 1, 0.5 + Math.random() * 2.2);
    msg('CHROMA CIRCUIT FAIL', true); audioFault('chroma');
  }},
  clog: { mean: 58, label: 'Head clog', run(){
    S.clogY = 0.10 + Math.random() * 0.8;
    S.clog = 0.65 + Math.random() * 0.35;
    decay('clog', 0.9 + Math.random() * 2.6);
    msg('HEAD CLOG', true); audioFault('clog');
  }},
  shed: { mean: 13, label: 'Oxide shed', run(){
    S.dropoutBoost = 0.45 + Math.random() * 0.55;
    decay('dropoutBoost', 0.2 + Math.random() * 0.7);
    audioFault('shed');
  }},
  crease: { mean: 40, label: 'Tape crease', run(){
    S.wearBoost = 0.6 + Math.random() * 0.4;
    decay('wearBoost', 0.7 + Math.random() * 1.2);
    S.trkBurst = Math.max(S.trkBurst, 0.35);
    decay('trkBurst', 0.6);
    msg('TAPE DAMAGE', true); audioFault('crease');
  }},
  stutter: { mean: 36, label: 'Transport stall', run(){
    S.freeze = true;
    S.trkBurst = Math.max(S.trkBurst, 0.5);
    decay('trkBurst', 0.4);
    setTimeout(() => { S.freeze = false; }, 100 + Math.random() * 340);
    audioFault('stutter');
  }},
  agc: { mean: 21, label: 'AGC hunt', run(){
    const target = 0.65 + Math.random() * 0.7, t0 = performance.now();
    const dur = 400 + Math.random() * 1000;
    const step = () => {
      const k = (performance.now() - t0) / dur;
      if(k >= 1){ S.agc = 1; return; }
      S.agc = 1 + (target - 1) * Math.sin(k * Math.PI);
      requestAnimationFrame(step);
    };
    step();
  }},
  hue: { mean: 34, label: 'Burst phase error', run(){
    S.hueErr = (Math.random() - 0.5) * 0.22;
    rampTo('hueErr', 0, 0.6 + Math.random() * 1.8);
    audioFault('shed');
  }},
  warn: { mean: 95, label: 'Warning flash', run(){
    const texts = ['TAPE FAULT', 'RF LOW', 'DEW', 'SERVO ERR', 'CHECK TAPE'];
    S.warnText = texts[(Math.random() * texts.length) | 0];
    S.warn = 1;
    decay('warn', 1.0 + Math.random() * 1.4);
  }}
};

const decayers = [], ramps = [];
function decay(key, seconds){ decayers.push({ key, rate: 1 / Math.max(0.05, seconds) }); }
function rampTo(key, target, seconds){
  ramps.push({ key, target, rate: 1 / Math.max(0.05, seconds), from: S[key] });
}
function stepDecay(dt){
  for(let i = decayers.length - 1; i >= 0; i--){
    const d = decayers[i];
    S[d.key] -= d.rate * dt;
    if(S[d.key] <= 0){ S[d.key] = 0; decayers.splice(i, 1); }
  }
  for(let i = ramps.length - 1; i >= 0; i--){
    const r = ramps[i];
    S[r.key] += (r.target - r.from) * r.rate * dt;
    if((r.target > r.from && S[r.key] >= r.target) || (r.target <= r.from && S[r.key] <= r.target)){
      S[r.key] = r.target; ramps.splice(i, 1);
    }
  }
}

const nextAt = {};
function scheduleFaults(now){
  const rate = P.faults;
  for(const k in FAULTS){
    if(nextAt[k] === undefined){ nextAt[k] = now + FAULTS[k].mean * (0.3 + Math.random()); continue; }
    if(now >= nextAt[k]){
      const worn = 1 - Math.min(0.72, (S.wear + S.runtime / 1200) * 0.5);
      const scale = FAULTS[k].mean * worn / Math.max(0.03, rate);
      nextAt[k] = now + scale * (0.35 + Math.random() * 1.7);
      if(rate > 0.02) FAULTS[k].run();
    }
  }
}

function msg(text, err){
  S.messages.push({ text, err: !!err, life: 2.8 });
  if(S.messages.length > 5) S.messages.shift();
}

/* ---------------------------------------------------------------------------
   AUDIO — the linear track off the same tape, plus the machine itself
   --------------------------------------------------------------------------- */
let AC = null, AUD = {};
function initAudio(){
  if(AC) return;
  try { AC = new (window.AudioContext || window.webkitAudioContext)(); }
  catch(e){ return; }

  const master = AC.createGain(); master.gain.value = 0;
  master.connect(AC.destination);

  const len = AC.sampleRate * 2;
  const buf = AC.createBuffer(1, len, AC.sampleRate);
  const d = buf.getChannelData(0);
  let b0 = 0, b1 = 0, b2 = 0;
  for(let i = 0; i < len; i++){
    const w = Math.random() * 2 - 1;
    b0 = 0.99765 * b0 + w * 0.0990460;
    b1 = 0.96300 * b1 + w * 0.2965164;
    b2 = 0.57000 * b2 + w * 1.0526913;
    d[i] = (b0 + b1 + b2 + w * 0.1848) * 0.16;
  }
  const hiss = AC.createBufferSource(); hiss.buffer = buf; hiss.loop = true;
  const hp = AC.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 700;
  const lp = AC.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 6500;
  const hissG = AC.createGain(); hissG.gain.value = 0.30;
  hiss.connect(hp).connect(lp).connect(hissG).connect(master);
  hiss.start();

  const humG = AC.createGain(); humG.gain.value = 0.05;
  [50, 100, 150].forEach((f, i) => {
    const o = AC.createOscillator(); o.type = 'sine'; o.frequency.value = f;
    const g = AC.createGain(); g.gain.value = [1, 0.4, 0.15][i];
    o.connect(g).connect(humG); o.start();
  });
  humG.connect(master);

  // the head drum turns at 25 rev/s on PAL; you can hear it in the hiss
  const drum = AC.createOscillator(); drum.type = 'sine'; drum.frequency.value = 25;
  const drumG = AC.createGain(); drumG.gain.value = 0.09;
  drum.connect(drumG).connect(hissG.gain); drum.start();

  const faultBus = AC.createGain(); faultBus.gain.value = 1;
  faultBus.connect(master);
  const rec = AC.createMediaStreamDestination();
  master.connect(rec);

  AUD = { master, hissG, faultBus, rec, drum };
}
function audioLevel(){
  if(!AC || !AUD.master) return;
  AUD.master.gain.setTargetAtTime(S.audioOn ? 0.32 : 0, AC.currentTime, 0.08);
}
function audioFault(kind){
  if(!AC || !S.audioOn || !AUD.faultBus) return;
  const now = AC.currentTime;
  if(kind === 'servo' || kind === 'clog' || kind === 'crease' || kind === 'vhold'){
    const n = AC.createBufferSource();
    const len = Math.floor(AC.sampleRate * 0.5);
    const b = AC.createBuffer(1, len, AC.sampleRate);
    const dd = b.getChannelData(0);
    for(let i = 0; i < len; i++) dd[i] = (Math.random() * 2 - 1) * (1 - i / len);
    n.buffer = b;
    const bp = AC.createBiquadFilter(); bp.type = 'bandpass';
    bp.frequency.value = 900 + Math.random() * 2800; bp.Q.value = 1.3;
    const g = AC.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(0.5, now + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.45);
    n.connect(bp).connect(g).connect(AUD.faultBus);
    n.start(now); n.stop(now + 0.5);
  } else {
    const o = AC.createOscillator(); o.type = 'square';
    o.frequency.setValueAtTime(160 + Math.random() * 420, now);
    const g = AC.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(0.17, now + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.09);
    o.connect(g).connect(AUD.faultBus);
    o.start(now); o.stop(now + 0.1);
  }
}

/* ---------------------------------------------------------------------------
   FIELD LOOP — one field per tick, at the system's real field rate
   --------------------------------------------------------------------------- */
let last = performance.now() / 1000;
let clock = 0, acc = 0, fpsAcc = performance.now() / 1000, fpsN = 0;
let canvas;

function loop(){
  requestAnimationFrame(loop);
  if(!S.booted) return;

  const now = performance.now() / 1000;
  let dt = now - last; last = now;
  if(dt > 0.25) dt = 0.25;
  clock += dt;

  const fieldPeriod = 1 / (sys.fps * 2);
  acc += dt;
  if(acc < fieldPeriod) return;          // not time for a field yet
  acc = Math.min(acc - fieldPeriod, fieldPeriod);

  const t0 = performance.now();
  simulate(fieldPeriod);
  renderOne(fieldPeriod);
  S.fieldMs = performance.now() - t0;

  /* meter against wall time, not against the ticks we chose to render on */
  fpsN++;
  if(now - fpsAcc > 0.5){ S.fps = fpsN / (now - fpsAcc); fpsAcc = now; fpsN = 0; }
}

function simulate(dt){
  scheduleFaults(clock);
  stepDecay(dt);

  S.runtime += dt;
  S.wearScroll += dt * 0.30;
  S.transportPhase += dt * Math.PI * 2 * sys.fps;   // one drum revolution per frame
  S.battery = Math.max(0, S.battery - dt * 0.00022);

  if(S.vsyncOK < 0.5 || Math.abs(S.rollVel) > 0.001){
    S.roll += S.rollVel * dt * sys.activeLines;
    if(S.vsyncOK > 0.5) S.rollVel *= Math.pow(0.02, dt);   // the flywheel pulls it back
  } else {
    S.roll *= Math.pow(0.01, dt);
  }

  if(S.recording) S.tcSec += dt;
  S.counter += dt;

  for(let i = S.messages.length - 1; i >= 0; i--){
    S.messages[i].life -= dt;
    if(S.messages[i].life <= 0) S.messages.splice(i, 1);
  }
  if(S.showTracking > 0) S.showTracking -= dt * 0.6;

  const bad = Math.max(S.trkBurst, S.clog, S.wearBoost, Math.abs(S.tracking));
  S.signal += ((0.94 - bad * 0.8 - S.wear * 0.3) - S.signal) * Math.min(1, dt * 5);
  S.glitch = Math.min(1, S.trkBurst * 0.9 + S.clog * 0.4 + S.wearBoost * 0.5
                       + Math.abs(S.tracking) * 0.5 + (1 - S.vsyncOK) * 0.6);

  S.flash = Math.random() < 0.005 ? 0.6 + Math.random() * 0.55 : 1;

  S.field = 1 - S.field;
  S.fieldIdx = (S.fieldIdx + 1) % 8;
}

function renderOne(dt){
  resize();
  if(!S.freeze) uploadSource(clock);

  buildJitter();

  const st = {
    field: S.field, fieldIdx: S.fieldIdx, time: clock, dt,
    noiseSeed: Math.random() * 1000,     // fresh grain every field
    blend: 1.0, camTex, camAspect, flip: (S.source === 'cam' && S.facing === 'user'),
    jitter,
    roll: S.roll, hOffset: 0, vsyncOK: S.vsyncOK,
    dropout: Math.min(1.4, S.dropout + S.dropoutBoost),
    /* Tape creep. A dropout defect persists on the same line for several fields
       and drifts up slowly, rather than re-rolling every field into snow. ~6
       lines/s keeps a given mark on screen for roughly a tenth of a second. */
    dropoutDrift: S.runtime * 6,
    wear: Math.min(1.2, S.wear + S.wearBoost + S.runtime / 2600),
    wearScroll: S.wearScroll,
    clog: S.clog, clogY: S.clogY,
    chromaLevel: S.chromaLevel, hueErr: S.hueErr, agc: S.agc,
    streak: P.streak, flash: S.flash, ultraviolet: S.ultraviolet,
    osdOn: S.osdOn
  };

  if(S.osdOn){
    const [ow, oh] = CHAIN.osdSize;
    OSD.draw({
      time: clock, mode: S.mode, recording: S.recording, tcSec: S.tcSec,
      counter: S.counter, battery: S.battery, signal: S.signal,
      tracking: S.tracking, showTracking: S.showTracking, date: new Date(),
      glitch: S.glitch, messages: S.messages, tapeName: S.tapeName,
      speed: S.speed, wear: st.wear, warn: S.warn, warnText: S.warnText,
      fps: Math.round(sys.fps), system: sys.name, ultraviolet: S.ultraviolet
    });
    CHAIN.uploadOSD(OSD.canvas);
  }

  CHAIN.renderField(st, P);
}

function resize(){
  const vp = document.getElementById('viewport').getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const s = Math.max(2, Math.round(Math.min(vp.width, vp.height) * dpr));
  if(canvas.width !== s || canvas.height !== s){ canvas.width = s; canvas.height = s; }
}

/* ---------------------------------------------------------------------------
   CAPTURE
   --------------------------------------------------------------------------- */
let recorder = null, chunks = [], recStream = null;

function pickMime(){
  const opts = ['video/mp4;codecs=avc1.42E01E', 'video/mp4',
                'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  for(const m of opts) if(window.MediaRecorder && MediaRecorder.isTypeSupported(m)) return m;
  return '';
}
async function saveBlob(blob, filename){
  const file = new File([blob], filename, { type: blob.type });
  if(navigator.canShare && navigator.canShare({ files: [file] })){
    try { await navigator.share({ files: [file], title: filename }); return; }
    catch(e){ if(e.name === 'AbortError') return; }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 20000);
}
function stamp(){
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth()+1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function grabStill(){
  canvas.toBlob(b => {
    if(!b){ toast('Still failed'); return; }
    saveBlob(b, `CAT9-${stamp()}.png`);
    toast('Frame captured');
  }, 'image/png');
  msg('FRAME CAPTURE');
}
function toggleRecord(){
  if(!window.MediaRecorder){ toast('Recording unsupported here'); return; }
  if(S.recording) return stopRecord();
  const mime = pickMime();
  try{
    recStream = canvas.captureStream(Math.round(sys.fps * 2));
    if(S.audioOn && AC && AUD.rec) AUD.rec.stream.getAudioTracks().forEach(t => recStream.addTrack(t));
    recorder = new MediaRecorder(recStream, mime ? { mimeType: mime, videoBitsPerSecond: 8_000_000 } : undefined);
    chunks = [];
    recorder.ondataavailable = e => { if(e.data && e.data.size) chunks.push(e.data); };
    recorder.onstop = () => {
      const type = recorder.mimeType || mime || 'video/webm';
      const blob = new Blob(chunks, { type });
      if(blob.size) saveBlob(blob, `CAT9-${stamp()}.${type.includes('mp4') ? 'mp4' : 'webm'}`);
      recStream && recStream.getTracks().forEach(t => t.stop());
      recStream = null;
    };
    recorder.start(1000);
    S.recording = true; S.mode = 'REC'; S.tcSec = 0;
    msg('REC START'); syncUI();
  } catch(e){ toast('Recorder error: ' + (e.name || e.message)); }
}
function stopRecord(){
  try { recorder && recorder.state !== 'inactive' && recorder.stop(); } catch(e){}
  S.recording = false; S.mode = 'STANDBY';
  msg('REC STOP'); syncUI();
}

/* ---------------------------------------------------------------------------
   PANEL
   --------------------------------------------------------------------------- */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

let toastTimer = null;
function toast(t){
  const el = $('#toast');
  el.textContent = t; el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

/* every slider in the panel, grouped as the service manual would group them */
const GROUPS = [
  ['Camera head', [
    ['gain', 'Iris', 0, 3], ['lag', 'Target lag', 0, 1], ['sensorBloom', 'Blooming', 0, 1],
    ['dark', 'Dark current', 0, 1], ['focus', 'Beam focus', 0, 4]
  ]],
  ['Record chain', [
    ['preemph', 'Pre-emphasis', 0, 1], ['emphClip', 'Emph. clip', 0.02, 0.6],
    ['deemph', 'De-emphasis', 0, 1], ['limiter', 'Limiter', 0, 1],
    ['tapeNoise', 'Tape noise', 0, 1], ['fmNoise', 'FM noise', 0, 1],
    ['streak', 'Highlight streak', 0, 1],
    ['contact', 'Head contact', 0.2, 1], ['azimuth', 'Azimuth reject', 0.3, 1]
  ]],
  ['Bandwidth', [
    ['headLo', 'Head LF', 0, 1], ['headHi', 'Head gap', 0, 1],
    ['lumaBW', 'Luma out BW', 0.05, 1], ['chromaBW', 'Chroma under BW', 0.05, 1],
    ['encChromaLP', 'Encoder U/V', 1, 20], ['decodeBW', 'Decoder BW', 0.05, 1]
  ]],
  ['Transport', [
    ['wow', 'Wow', 0, 1], ['flutter', 'Flutter', 0, 1],
    ['jitterAmt', 'Line jitter', 0, 1], ['headSwitch', 'Head switch', 0, 1]
  ]],
  ['Receiver', [
    ['comb', 'Comb filter', 0, 1], ['delayLine', 'PAL delay line', 0, 1],
    ['flywheel', 'AFC flywheel', 0, 0.98], ['chromaGain', 'Colour', 0, 2],
    ['hue', 'Hue', -0.25, 0.25]
  ]],
  ['Monitor', [
    ['bright', 'Brightness', 0.2, 2], ['contrast', 'Contrast', 0.2, 2],
    ['persist', 'Persistence', 0, 0.95], ['beam', 'Beam width', 0.35, 2],
    ['interlace', 'Interlace', 0, 1],
    ['scan', 'Scanlines', 0, 1], ['mask', 'Shadow mask', 0, 1],
    ['converge', 'Misconverge', 0, 1],
    ['bloom', 'Halation', 0, 1], ['curve', 'Curvature', 0, 0.6], ['vig', 'Vignette', 0, 1]
  ]],
  ['Behaviour', [ ['faults', 'Fault rate', 0, 1] ]]
];

function buildPanel(){
  const body = $('#panelbody');

  const mk = (tag, cls, txt) => {
    const e = document.createElement(tag);
    if(cls) e.className = cls;
    if(txt !== undefined) e.textContent = txt;
    return e;
  };

  // tape stock
  body.appendChild(mk('div', 'grp', 'Tape stock'));
  const pc = mk('div', 'chips');
  for(const name of Object.keys(PRESETS)){
    const b = mk('button', 'chip', name);
    b.dataset.preset = name;
    b.onclick = () => applyPreset(name);
    pc.appendChild(b);
  }
  body.appendChild(pc);

  // source + system
  body.appendChild(mk('div', 'grp', 'Signal source'));
  const sc = mk('div', 'chips');
  for(const [k, label] of [['cam', 'Camera'], ['bars', 'Internal pattern']]){
    const b = mk('button', 'chip', label);
    b.dataset.src = k;
    b.onclick = async () => {
      if(k === 'cam'){ S.source = 'cam'; await startCamera(); }
      else { stopCamera(); S.source = 'bars'; msg('INTERNAL PATTERN'); }
      syncUI();
    };
    sc.appendChild(b);
  }
  body.appendChild(sc);

  body.appendChild(mk('div', 'grp', 'Television system'));
  const yc = mk('div', 'chips');
  for(const k of ['PAL', 'NTSC']){
    const b = mk('button', 'chip', SIG.SYSTEMS[k].name);
    b.dataset.sysk = k;
    b.onclick = () => { S.system = k; sys = CHAIN.setSystem(k); jitter = new Float32Array(sys.fieldLines); syncUI(); savePrefs(); msg('SYSTEM ' + k); };
    yc.appendChild(b);
  }
  body.appendChild(yc);

  // parameter groups
  for(const [title, rows] of GROUPS){
    body.appendChild(mk('div', 'grp', title));
    for(const [key, label, lo, hi] of rows){
      const row = mk('div', 'row');
      row.appendChild(mk('label', null, label));
      const inp = document.createElement('input');
      inp.type = 'range'; inp.min = lo; inp.max = hi;
      inp.step = (hi - lo) / 200;
      inp.id = 'p_' + key;
      const val = mk('span', 'val');
      inp.addEventListener('input', () => {
        P[key] = parseFloat(inp.value);
        val.textContent = fmtVal(P[key]);
      });
      inp.addEventListener('change', savePrefs);
      row.appendChild(inp); row.appendChild(val);
      body.appendChild(row);
    }
  }

  // faults
  body.appendChild(mk('div', 'grp', 'Force a fault'));
  const fc = mk('div', 'chips');
  for(const k in FAULTS){
    const b = mk('button', 'chip', FAULTS[k].label);
    b.onclick = () => FAULTS[k].run();
    fc.appendChild(b);
  }
  body.appendChild(fc);

  // unit
  body.appendChild(mk('div', 'grp', 'Unit'));
  const uc = mk('div', 'chips');
  const tOsd = mk('button', 'chip'); tOsd.id = 'tOsd';
  tOsd.onclick = () => { S.osdOn = !S.osdOn; syncUI(); savePrefs(); };
  const tAud = mk('button', 'chip'); tAud.id = 'tAudio';
  tAud.onclick = () => {
    S.audioOn = !S.audioOn; initAudio();
    if(AC && AC.state === 'suspended') AC.resume();
    audioLevel(); syncUI(); savePrefs();
  };
  const bReset = mk('button', 'chip', 'Reset all');
  bReset.onclick = () => { applyPreset('SP PLAYED'); toast('Reset'); };
  uc.appendChild(tOsd); uc.appendChild(tAud); uc.appendChild(bReset);
  body.appendChild(uc);

  const note = mk('div', 'note'); note.id = 'build';
  body.appendChild(note);
}

const fmtVal = v => Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2);

function syncUI(){
  $('#bRec').dataset.on = S.recording ? '1' : '0';
  $('#recdot').classList.toggle('on', S.recording);
  $('#railmode').textContent = S.recording ? 'RECORDING' : 'STANDBY';
  $('#railsys').textContent = sys ? sys.name : '';
  $('#bUv').dataset.on = S.ultraviolet > 0.5 ? '1' : '0';
  const tO = $('#tOsd'), tA = $('#tAudio');
  if(tO){ tO.textContent = 'OSD: ' + (S.osdOn ? 'ON' : 'OFF'); tO.dataset.on = S.osdOn ? '1' : '0'; }
  if(tA){ tA.textContent = 'AUDIO: ' + (S.audioOn ? 'ON' : 'OFF'); tA.dataset.on = S.audioOn ? '1' : '0'; }
  $$('[data-src]').forEach(c => c.dataset.on = (c.dataset.src === S.source) ? '1' : '0');
  $$('[data-sysk]').forEach(c => c.dataset.on = (c.dataset.sysk === S.system) ? '1' : '0');
  $$('[data-preset]').forEach(c => c.dataset.on = (c.dataset.preset === S.preset) ? '1' : '0');
  for(const [, rows] of GROUPS){
    for(const [key] of rows){
      const el = $('#p_' + key);
      if(el && document.activeElement !== el){
        el.value = P[key];
        el.nextElementSibling.textContent = fmtVal(P[key]);
      }
    }
  }
  const b = $('#build');
  if(b) b.textContent = `build ${APP_VER} · ${sys ? sys.name : ''} · ${sys ? sys.spl : 0} samples/line @ ${sys ? (sys.fs/1e6).toFixed(3) : 0} MHz · ${S.fps.toFixed(0)} fields/s · ${S.fieldMs.toFixed(1)} ms/field`;
}

function tickRail(){
  $('#railtc').textContent = OSD.fmtTC(S.recording ? S.tcSec : S.counter, sys ? Math.round(sys.fps) : 25);
  requestAnimationFrame(tickRail);
}

function savePrefs(){
  try{
    localStorage.setItem('cat9', JSON.stringify({ P, preset: S.preset, osdOn: S.osdOn,
      audioOn: S.audioOn, facing: S.facing, system: S.system, v: APP_VER }));
  } catch(e){}
}
function loadPrefs(){
  try{
    const raw = JSON.parse(localStorage.getItem('cat9') || 'null');
    if(!raw || raw.v !== APP_VER) return;       // parameters changed meaning between builds
    Object.assign(P, DEFAULTS, raw.P || {});
    S.preset = raw.preset || S.preset;
    S.osdOn = raw.osdOn !== false;
    S.audioOn = !!raw.audioOn;
    S.facing = raw.facing || S.facing;
    S.system = raw.system || S.system;
  } catch(e){}
}

function applyPreset(name){
  const pre = PRESETS[name];
  if(!pre) return;
  Object.assign(P, DEFAULTS, pre);
  S.preset = name;
  S.speed = name.includes('LP') ? 'LP' : name.includes('E-E') ? 'E-E' : 'SP';
  S.runtime = 0;
  S.wear = name.includes('NEW') ? 0.03 : name.includes('ARCHIVE') ? 0.45 :
           name.includes('BAD') ? 0.65 : name.includes('E-E') ? 0 : 0.10;
  syncUI(); savePrefs();
  msg('TAPE: ' + name);
}

function bindUI(){
  $('#bRec').onclick = () => { initAudio(); toggleRecord(); };
  $('#bShot').onclick = grabStill;
  $('#bFlip').onclick = async () => {
    if(S.source !== 'cam'){ S.source = 'cam'; await startCamera(); syncUI(); return; }
    S.facing = S.facing === 'environment' ? 'user' : 'environment';
    await startCamera(); savePrefs(); syncUI();
  };
  $('#bUv').onclick = () => {
    S.ultraviolet = S.ultraviolet > 0.5 ? 0 : 1;
    msg(S.ultraviolet ? 'ULTRAVIEW ENGAGED' : 'ULTRAVIEW OFF');
    syncUI();
  };
  $('#bMenu').onclick = () => { $('#panel').classList.add('open'); syncUI(); };
  $('#bClose').onclick = () => { $('#panel').classList.remove('open'); savePrefs(); };

  /* tracking is a real control on the machine, so it lives on the deck */
  const tr = $('#trackKnob');
  tr.addEventListener('input', () => {
    S.tracking = parseFloat(tr.value);
    S.showTracking = 2.5;
  });
  $('#bAutoTrack').onclick = () => {
    S.showTracking = 3.5;
    const t0 = performance.now(), from = S.tracking;
    const step = () => {
      const k = Math.min(1, (performance.now() - t0) / 1500);
      S.tracking = from * (1 - k) + Math.sin(k * Math.PI * 3) * 0.4 * (1 - k);
      tr.value = S.tracking;
      if(k < 1) requestAnimationFrame(step);
      else { S.tracking = 0; tr.value = 0; }
    };
    step();
    msg('AUTO TRACKING');
  };

  buildPanel();
}

const BOOT_LINES = [
  'C.A.T. MK9  COSMONAUT ASSISTANCE TOOL',
  'ROM 4.02   OKAMOTO ELECTRIC / LUNAR OPS',
  '',
  'CAPSTAN SERVO ......... OK',
  'HEAD DRUM 25 REV/S .... OK',
  'FM MODULATOR .......... OK',
  'COLOUR UNDER 627 kHz .. OK',
  'DELAY LINE 64 us ...... OK',
  'TAPE PATH ............. <b>CHECK</b>',
  '',
  'LOAD CASSETTE'
];
function runBoot(){
  const el = $('#gatelog');
  el.innerHTML = '';
  let i = 0;
  const step = () => {
    if(i >= BOOT_LINES.length) return;
    el.innerHTML += BOOT_LINES[i] + '\n';
    i++;
    setTimeout(step, 55 + Math.random() * 120);
  };
  step();
}

async function powerOn(useCamera){
  $('#gate').classList.add('hidden');
  S.booted = true;
  initAudio();
  if(AC && AC.state === 'suspended') AC.resume();
  audioLevel();
  if(useCamera) await startCamera();
  else { S.source = 'bars'; msg('INTERNAL PATTERN'); }
  syncUI(); resize();
}

function healViewport(){
  const standalone = window.navigator.standalone === true ||
                     window.matchMedia('(display-mode: standalone)').matches;
  if(!standalone) return;
  const portrait = window.matchMedia('(orientation: portrait)').matches;
  const sw = portrait ? screen.width : screen.height;
  const sh = portrait ? screen.height : screen.width;
  const deficit = sh - document.documentElement.clientHeight;
  if(deficit > 8 && deficit < 140){
    document.body.style.height = sh + 'px';
    document.body.style.width = sw + 'px';
  }
}

/* ---------------------------------------------------------------------------
   START
   --------------------------------------------------------------------------- */
function main(){
  loadPrefs();
  canvas = document.getElementById('gl');

  try{
    CHAIN.init(canvas);
    sys = CHAIN.setSystem(S.system);
  } catch(e){
    $('#gatelog').innerHTML = 'VIDEO PROCESSOR FAULT\n\n' + e.message;
    console.error(e);
    return;
  }

  jitter = new Float32Array(sys.fieldLines);
  camTex = CHAIN.makeCamTexture();

  barsCanvas = document.createElement('canvas');
  barsCanvas.width = 640; barsCanvas.height = 640;
  barsCtx = barsCanvas.getContext('2d');

  const [ow, oh] = CHAIN.osdSize;
  OSD.init(ow, oh);

  resize();
  bindUI();
  runBoot();
  syncUI();
  tickRail();
  requestAnimationFrame(loop);

  $('#bStart').onclick = () => powerOn(true);
  $('#bStartBars').onclick = () => powerOn(false);

  window.addEventListener('resize', () => { healViewport(); resize(); });
  window.addEventListener('orientationchange', () => setTimeout(() => { healViewport(); resize(); }, 350));
  healViewport();

  document.addEventListener('visibilitychange', () => {
    if(document.visibilityState === 'visible'){ last = performance.now() / 1000; acc = 0; resize(); }
  });
  document.addEventListener('focusout', () => window.scrollTo(0, 0));

  setInterval(() => { if($('#panel').classList.contains('open')) syncUI(); }, 700);

  if('serviceWorker' in navigator){
    navigator.serviceWorker.register('sw.js').catch(e => console.warn('sw', e));
  }

  window.__cat = {
    S, P, PRESETS, FAULTS, CHAIN, SIG, applyPreset, msg,
    info: () => ({ ver: APP_VER, sys: sys.name, spl: sys.spl, lines: sys.fieldLines,
                   fs: sys.fs, fps: +S.fps.toFixed(1), fieldMs: +S.fieldMs.toFixed(2),
                   booted: S.booted, source: S.source, canvas: [canvas.width, canvas.height] })
  };
}

if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', main);
else main();
