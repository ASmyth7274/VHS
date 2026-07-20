/* CAT-9 PORTABLE VIDEO UNIT — application core
   ------------------------------------------------------------------
   Signal path:  camera/test bars -> SOURCE -> TAPE -> DEGRADE -> CRT
   Everything the tape does to the picture happens on the GPU; this file
   owns the transport, the fault scheduler, the audio and the shell UI.
*/
const APP_VER = '1.0.6';

/* ==================================================================
   PARAMETERS
   ================================================================== */
const DEFAULTS = {
  lumaBw: 0.34, chromaBw: 0.16, chromaDly: 0.45, sharp: 0.55,
  noise: 0.30, sat: 0.92, level: 0.50,
  jitter: 0.35, headsw: 0.55, dropout: 0.28, gen: 0.22, wear: 0.30,
  tracking: 0.0, dotcrawl: 0.45,
  scan: 0.55, mask: 0.40, bloom: 0.45, curve: 0.30, vig: 0.55,
  faults: 0.45, lens: 0.35, fieldLines: 240
};

const PRESETS = {
  'FRESH E-180': { lumaBw:.55, chromaBw:.30, chromaDly:.30, sharp:.45, noise:.14, sat:1.0, level:.52,
                   jitter:.16, headsw:.35, dropout:.08, gen:.05, wear:.05, dotcrawl:.30, faults:.18,
                   scan:.45, mask:.35, bloom:.38, curve:.26, vig:.45, lens:.25, fieldLines:480 },
  'SP PLAYED':   { ...DEFAULTS },
  'EP WORN':     { lumaBw:.18, chromaBw:.08, chromaDly:.60, sharp:.35, noise:.48, sat:.78, level:.44,
                   jitter:.55, headsw:.75, dropout:.52, gen:.40, wear:.60, dotcrawl:.55, faults:.65,
                   scan:.62, mask:.45, bloom:.52, curve:.34, vig:.62, lens:.48, fieldLines:240 },
  '3rd GEN DUB': { lumaBw:.20, chromaBw:.07, chromaDly:.70, sharp:.80, noise:.42, sat:.62, level:.58,
                   jitter:.45, headsw:.60, dropout:.40, gen:.85, wear:.45, dotcrawl:.70, faults:.55,
                   scan:.58, mask:.42, bloom:.58, curve:.32, vig:.58, lens:.40, fieldLines:240 },
  'DECAYED':     { lumaBw:.12, chromaBw:.05, chromaDly:.85, sharp:.30, noise:.72, sat:.50, level:.40,
                   jitter:.80, headsw:.90, dropout:.85, gen:.60, wear:.88, dotcrawl:.60, faults:.90,
                   scan:.68, mask:.50, bloom:.60, curve:.38, vig:.70, lens:.55, fieldLines:240 },
  'CAT-9 ARCHIVE': { lumaBw:.22, chromaBw:.06, chromaDly:.55, sharp:.72, noise:.38, sat:.55, level:.46,
                   jitter:.42, headsw:.70, dropout:.45, gen:.50, wear:.55, dotcrawl:.50, faults:.75,
                   scan:.70, mask:.55, bloom:.70, curve:.40, vig:.72, lens:.45, fieldLines:240 }
};

const P = { ...DEFAULTS };

/* ==================================================================
   RUNTIME STATE
   ================================================================== */
const S = {
  booted: false,
  source: 'cam',            // 'cam' | 'bars'
  facing: 'environment',
  recording: false,
  mode: 'STANDBY',
  tcSec: 0,
  counter: 0,
  runtime: 0,               // seconds of transport motion -> reel degradation
  battery: 0.92,
  signal: 0.85,
  showTracking: 0,
  glitch: 0,
  warn: 0, warnText: '',
  messages: [],
  osdOn: true,
  audioOn: false,
  tapeName: 'E-180',
  speed: 'SP',
  preset: 'SP PLAYED',
  // live fault channels
  roll: 0, rollVel: 0,
  trkBurst: 0,
  chromaKill: 0,
  clog: 0, clogY: 0.5,
  crease: 0, creaseY: 0.5,
  agc: 1,
  dropoutBoost: 0,
  jitterBoost: 0,
  freeze: false,
  wearScroll: 0,
  bright: 1
};

/* ==================================================================
   GL BOOTSTRAP
   ================================================================== */
let gl, canvas, PR = {}, FB = {}, quadVao;
let srcTex, osdTex, osdCanvas, osdCtx;
let procW = 0, procH = 0;
let barsCanvas, barsCtx;
const video = document.getElementById('vid');

function compile(type, src){
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if(!gl.getShaderParameter(s, gl.COMPILE_STATUS)){
    const log = gl.getShaderInfoLog(s);
    console.error('shader compile failed:\n' + log);
    throw new Error('shader: ' + log);
  }
  return s;
}

function program(fsSrc, name){
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl.VERTEX_SHADER, SH.VERT));
  gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fsSrc));
  gl.bindAttribLocation(p, 0, 'a_pos');
  gl.linkProgram(p);
  if(!gl.getProgramParameter(p, gl.LINK_STATUS)){
    throw new Error(name + ' link: ' + gl.getProgramInfoLog(p));
  }
  return { p, u: {}, name };
}

function U(pr, n){
  if(!(n in pr.u)) pr.u[n] = gl.getUniformLocation(pr.p, n);
  return pr.u[n];
}
function use(pr){ gl.useProgram(pr.p); return pr; }
function f1(pr, n, v){ gl.uniform1f(U(pr, n), v); }
function f2(pr, n, a, b){ gl.uniform2f(U(pr, n), a, b); }
function tex(pr, n, t, unit){
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.uniform1i(U(pr, n), unit);
}

function makeTex(w, h, filter){
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter || gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter || gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}

function makeFbo(w, h){
  const t = makeTex(w, h);
  const fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { fb, tex: t, w, h };
}

function bind(target){
  if(target){
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fb);
    gl.viewport(0, 0, target.w, target.h);
  } else {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
  }
}
const drawQuad = () => gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

function initGL(){
  canvas = document.getElementById('gl');
  gl = canvas.getContext('webgl2', {
    alpha: false, antialias: false, depth: false, stencil: false,
    preserveDrawingBuffer: true, powerPreference: 'high-performance'
  });
  if(!gl) throw new Error('WebGL2 unavailable');

  quadVao = gl.createVertexArray();
  gl.bindVertexArray(quadVao);
  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  PR.source  = program(SH.SOURCE,  'source');
  PR.tape    = program(SH.TAPE,    'tape');
  PR.degrade = program(SH.DEGRADE, 'degrade');
  PR.blur    = program(SH.BLUR,    'blur');
  PR.thresh  = program(SH.THRESH,  'thresh');
  PR.crt     = program(SH.CRT,     'crt');
  PR.blit    = program(SH.BLIT,    'blit');

  srcTex = makeTex(2, 2);
  osdTex = makeTex(2, 2);

  osdCanvas = document.createElement('canvas');
  barsCanvas = document.createElement('canvas');
  barsCanvas.width = 640; barsCanvas.height = 480;
  barsCtx = barsCanvas.getContext('2d');
}

/* Processing raster: the vertical line count is the tape's, the width is
   oversampled so the band-limiting comes from the filters rather than from
   the texture grid. */
function allocRaster(){
  const vp = document.getElementById('viewport').getBoundingClientRect();
  const aspect = Math.max(0.35, Math.min(3.5, vp.width / Math.max(1, vp.height)));
  const h = P.fieldLines;
  /* horizontal oversample, backed off rather than clipped on wide viewports so
     the raster never silently changes shape */
  let over = 3;
  if(h * aspect * over > 1440) over = Math.max(1, 1440 / (h * aspect));
  const w = Math.round(Math.max(320, h * aspect * over));
  if(w !== procW || h !== procH){
    procW = w; procH = h;
    for(const k of ['a', 'b', 'prev', 'b1', 'b2']) if(FB[k]) {
      gl.deleteFramebuffer(FB[k].fb); gl.deleteTexture(FB[k].tex);
    }
    FB.a    = makeFbo(w, h);
    FB.b    = makeFbo(w, h);
    FB.prev = makeFbo(w, h);
    FB.b1 = makeFbo(Math.max(64, w >> 2), Math.max(64, h >> 2));
    FB.b2 = makeFbo(Math.max(64, w >> 2), Math.max(64, h >> 2));
  }

  /* The OSD is inserted by the camera's character generator, downstream of the
     tape, so it keeps its own raster — it still gets scanned, bloomed and bent
     by the CRT pass, it just doesn't go through the head. */
  const oh = Math.round(Math.min(760, Math.max(420, canvas.height / 2)));
  const ow = Math.round(oh * aspect);
  if(ow !== osdCanvas.width || oh !== osdCanvas.height){
    osdCtx = OSD.init(osdCanvas, ow, oh);
  }
}

function resize(){
  const vp = document.getElementById('viewport').getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const w = Math.max(2, Math.round(vp.width * dpr));
  const h = Math.max(2, Math.round(vp.height * dpr));
  if(canvas.width !== w || canvas.height !== h){
    canvas.width = w; canvas.height = h;
  }
  allocRaster();
}

/* ==================================================================
   SOURCE — camera / test bars
   ================================================================== */
let srcW = 640, srcH = 480, srcReady = false;

async function startCamera(){
  stopCamera();
  try{
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: S.facing },
        width:  { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30 }
      },
      audio: false
    });
    video.srcObject = stream;
    video.setAttribute('playsinline', '');
    await video.play();
    S.source = 'cam';
    srcReady = true;
    msg('CAMERA HEAD ONLINE');
    return true;
  } catch(e){
    console.warn('camera failed', e);
    S.source = 'bars';
    srcReady = true;
    msg('NO CAMERA — TEST SIGNAL', true);
    toast('Camera unavailable: ' + (e.name || e.message));
    return false;
  }
}

function stopCamera(){
  const st = video.srcObject;
  if(st){ st.getTracks().forEach(t => t.stop()); video.srcObject = null; }
}

/* SMPTE-ish bars with moving elements so the artifacts have something to chew */
function drawBars(t){
  const c = barsCtx, w = barsCanvas.width, h = barsCanvas.height;
  const bars = ['#c0c0c0','#c0c000','#00c0c0','#00c000','#c000c0','#c00000','#0000c0'];
  const bw = w / 7;
  for(let i = 0; i < 7; i++){ c.fillStyle = bars[i]; c.fillRect(i * bw, 0, bw + 1, h * 0.62); }
  const rev = ['#0000c0','#131313','#c000c0','#131313','#00c0c0','#131313','#c0c0c0'];
  for(let i = 0; i < 7; i++){ c.fillStyle = rev[i]; c.fillRect(i * bw, h * 0.62, bw + 1, h * 0.10); }

  // luminance ramp + pluge
  const grd = c.createLinearGradient(0, 0, w * 0.6, 0);
  grd.addColorStop(0, '#000'); grd.addColorStop(1, '#fff');
  c.fillStyle = grd; c.fillRect(0, h * 0.72, w * 0.6, h * 0.16);
  c.fillStyle = '#000'; c.fillRect(w * 0.6, h * 0.72, w * 0.4, h * 0.16);
  c.fillStyle = '#1a1a1a'; c.fillRect(w * 0.68, h * 0.72, w * 0.06, h * 0.16);
  c.fillStyle = '#2e2e2e'; c.fillRect(w * 0.80, h * 0.72, w * 0.06, h * 0.16);

  // bottom strip: motion so the time-base errors read
  c.fillStyle = '#0a0a0a'; c.fillRect(0, h * 0.88, w, h * 0.12);
  const bx = (t * 90) % (w + 120) - 60;
  c.fillStyle = '#ffffff'; c.fillRect(bx, h * 0.90, 56, h * 0.08);
  c.fillStyle = '#ff2020'; c.fillRect(w - bx - 40, h * 0.90, 40, h * 0.08);

  // fine detail wedge — shows the luma bandwidth loss immediately
  c.fillStyle = '#000'; c.fillRect(w * 0.62, 0, w * 0.38, h * 0.30);
  c.fillStyle = '#fff';
  for(let x = 0; x < w * 0.36; x += 2 + Math.floor(x / 40)){
    c.fillRect(w * 0.63 + x, h * 0.03, 1, h * 0.24);
  }
  c.fillStyle = '#fff';
  c.font = 'bold 26px ui-monospace, Menlo, monospace';
  c.fillText('CAT-9 TEST', w * 0.64, h * 0.44);
}

function uploadSource(t){
  gl.bindTexture(gl.TEXTURE_2D, srcTex);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  try{
    if(S.source === 'cam' && video.readyState >= 2 && video.videoWidth){
      srcW = video.videoWidth; srcH = video.videoHeight;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
    } else {
      drawBars(t);
      srcW = barsCanvas.width; srcH = barsCanvas.height;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, barsCanvas);
    }
  } catch(e){ /* video not decodable yet */ }
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
}

/* ==================================================================
   FAULT SCHEDULER — the "mistakes"
   ================================================================== */
const FAULTS = {
  tracking: { mean: 14, run: () => {
    S.trkBurst = 0.55 + Math.random() * 0.45;
    S.jitterBoost = 0.5;
    decay('trkBurst', 0.25 + Math.random() * 1.1);
    decay('jitterBoost', 0.6);
    msg('SERVO UNLOCK', true); audioFault('tracking');
  }},
  roll: { mean: 42, run: () => {
    S.rollVel = (0.25 + Math.random() * 0.55) * (Math.random() < 0.5 ? -1 : 1);
    setTimeout(() => { S.rollVel = 0; S.roll = 0; }, 500 + Math.random() * 1600);
    msg('V-HOLD LOSS', true); audioFault('roll');
  }},
  chroma: { mean: 26, run: () => {
    S.chromaKill = 0.8 + Math.random() * 0.2;
    decay('chromaKill', 0.4 + Math.random() * 2.2);
    msg('CHROMA CIRCUIT FAIL', true); audioFault('chroma');
  }},
  clog: { mean: 55, run: () => {
    S.clogY = 0.12 + Math.random() * 0.76;
    S.clog = 0.6 + Math.random() * 0.4;
    decay('clog', 0.8 + Math.random() * 2.5);
    msg('HEAD CLOG ' + Math.floor(S.clogY * 100), true); audioFault('clog');
  }},
  stutter: { mean: 33, run: () => {
    S.freeze = true;
    S.jitterBoost = 0.8;
    decay('jitterBoost', 0.5);
    setTimeout(() => { S.freeze = false; }, 90 + Math.random() * 320);
    audioFault('stutter');
  }},
  crease: { mean: 38, run: () => {
    S.creaseY = 1.05;
    S.crease = 0.7 + Math.random() * 0.3;
    const dur = 700 + Math.random() * 900, t0 = performance.now();
    const step = () => {
      const k = (performance.now() - t0) / dur;
      if(k >= 1){ S.crease = 0; return; }
      S.creaseY = 1.05 - k * 1.2;
      requestAnimationFrame(step);
    };
    step();
    msg('TAPE CREASE', true); audioFault('crease');
  }},
  dropout: { mean: 11, run: () => {
    S.dropoutBoost = 0.5 + Math.random() * 0.5;
    decay('dropoutBoost', 0.15 + Math.random() * 0.6);
    audioFault('dropout');
  }},
  agc: { mean: 19, run: () => {
    const target = 0.72 + Math.random() * 0.55, t0 = performance.now();
    const dur = 400 + Math.random() * 900;
    const step = () => {
      const k = (performance.now() - t0) / dur;
      if(k >= 1){ S.agc = 1; return; }
      S.agc = 1 + (target - 1) * Math.sin(k * Math.PI);
      requestAnimationFrame(step);
    };
    step();
  }},
  warn: { mean: 90, run: () => {
    const texts = ['TAPE FAULT', 'RF LOW', 'DEW', 'TRACKING ERR', 'CHECK TAPE'];
    S.warnText = texts[Math.floor(Math.random() * texts.length)];
    S.warn = 1;
    decay('warn', 0.9 + Math.random() * 1.4);
  }}
};

const decayers = [];
function decay(key, seconds){
  decayers.push({ key, rate: 1 / Math.max(0.05, seconds) });
}
function stepDecay(dt){
  for(let i = decayers.length - 1; i >= 0; i--){
    const d = decayers[i];
    S[d.key] -= d.rate * dt;
    if(S[d.key] <= 0){ S[d.key] = 0; decayers.splice(i, 1); }
  }
}

const nextAt = {};
function scheduleFaults(now){
  const rate = P.faults;
  for(const k in FAULTS){
    if(nextAt[k] === undefined){ nextAt[k] = now + FAULTS[k].mean * (0.3 + Math.random()); continue; }
    if(now >= nextAt[k]){
      // faults get more frequent as the reel wears
      const wearK = 1 - Math.min(0.75, (P.wear + S.runtime / 900) * 0.5);
      const scale = FAULTS[k].mean * wearK / Math.max(0.04, rate);
      nextAt[k] = now + scale * (0.35 + Math.random() * 1.6);
      if(rate > 0.02) FAULTS[k].run();
    }
  }
}

function msg(text, err){
  S.messages.push({ text, err: !!err, life: 2.6 });
  if(S.messages.length > 5) S.messages.shift();
}

/* ==================================================================
   AUDIO — motor hum, tape hiss, fault swells
   ================================================================== */
let AC = null, AUD = {};
function initAudio(){
  if(AC) return;
  try{
    AC = new (window.AudioContext || window.webkitAudioContext)();
  } catch(e){ return; }

  const master = AC.createGain(); master.gain.value = 0;
  master.connect(AC.destination);

  // pink-ish tape hiss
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
  const hiss = AC.createBufferSource();
  hiss.buffer = buf; hiss.loop = true;
  const hissHP = AC.createBiquadFilter(); hissHP.type = 'highpass'; hissHP.frequency.value = 900;
  const hissLP = AC.createBiquadFilter(); hissLP.type = 'lowpass';  hissLP.frequency.value = 7000;
  const hissG = AC.createGain(); hissG.gain.value = 0.32;
  hiss.connect(hissHP).connect(hissLP).connect(hissG).connect(master);
  hiss.start();

  // capstan motor hum (50Hz + harmonic) and the 30Hz head-drum flutter
  const humG = AC.createGain(); humG.gain.value = 0.055;
  [50, 100, 150].forEach((f, i) => {
    const o = AC.createOscillator(); o.type = 'sine'; o.frequency.value = f;
    const g = AC.createGain(); g.gain.value = [1, 0.42, 0.16][i];
    o.connect(g).connect(humG); o.start();
  });
  humG.connect(master);

  const flutter = AC.createOscillator(); flutter.type = 'sine'; flutter.frequency.value = 29.97;
  const flutterG = AC.createGain(); flutterG.gain.value = 0.10;
  flutter.connect(flutterG).connect(hissG.gain);
  flutter.start();

  const faultBus = AC.createGain(); faultBus.gain.value = 1;
  faultBus.connect(master);

  const rec = AC.createMediaStreamDestination();
  master.connect(rec);

  AUD = { master, hissG, humG, faultBus, rec };
}

function audioLevel(){
  if(!AC || !AUD.master) return;
  const target = S.audioOn ? 0.34 : 0;
  AUD.master.gain.setTargetAtTime(target, AC.currentTime, 0.08);
}

function audioFault(kind){
  if(!AC || !S.audioOn || !AUD.faultBus) return;
  const now = AC.currentTime;
  if(kind === 'tracking' || kind === 'clog' || kind === 'crease'){
    const n = AC.createBufferSource();
    const len = Math.floor(AC.sampleRate * 0.5);
    const b = AC.createBuffer(1, len, AC.sampleRate);
    const d = b.getChannelData(0);
    for(let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
    n.buffer = b;
    const bp = AC.createBiquadFilter(); bp.type = 'bandpass';
    bp.frequency.value = 1200 + Math.random() * 2600; bp.Q.value = 1.4;
    const g = AC.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(0.55, now + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.45);
    n.connect(bp).connect(g).connect(AUD.faultBus);
    n.start(now); n.stop(now + 0.5);
  } else if(kind === 'stutter' || kind === 'dropout'){
    const o = AC.createOscillator(); o.type = 'square';
    o.frequency.setValueAtTime(180 + Math.random() * 400, now);
    const g = AC.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(0.20, now + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.09);
    o.connect(g).connect(AUD.faultBus);
    o.start(now); o.stop(now + 0.1);
  }
}

/* ==================================================================
   RENDER LOOP
   ================================================================== */
let last = performance.now() / 1000;
let frameNo = 0;
let clock = 0;

function frame(){
  requestAnimationFrame(frame);
  if(!S.booted) return;

  const now = performance.now() / 1000;
  let dt = now - last; last = now;
  if(dt > 0.25) dt = 0.25;             // tab was hidden — don't fast-forward the tape
  clock += dt;
  frameNo++;

  simulate(dt);
  render();
}

function simulate(dt){
  scheduleFaults(clock);
  stepDecay(dt);

  S.runtime += dt;
  S.wearScroll += dt * 0.35;
  S.roll = (S.roll + S.rollVel * dt) % 1;
  S.battery = Math.max(0, S.battery - dt * 0.00022);

  if(S.recording) S.tcSec += dt;
  S.counter += dt;

  // message lifetimes
  for(let i = S.messages.length - 1; i >= 0; i--){
    S.messages[i].life -= dt;
    if(S.messages[i].life <= 0) S.messages.splice(i, 1);
  }
  if(S.showTracking > 0) S.showTracking -= dt * 0.6;

  // signal strength follows the fault channels
  const bad = Math.max(S.trkBurst, S.clog, S.crease, Math.abs(P.tracking));
  S.signal += ((0.92 - bad * 0.8 - P.wear * 0.25) - S.signal) * Math.min(1, dt * 4);
  S.glitch = Math.min(1, S.trkBurst * 0.9 + S.crease * 0.5 + S.clog * 0.4 + Math.abs(P.tracking) * 0.4);

  // random single-frame OSD flicker — the character generator stumbling
  S.bright = Math.random() < 0.006 ? 0.55 + Math.random() * 0.6 : 1;
}

function render(){
  resize();
  gl.bindVertexArray(quadVao);
  gl.disable(gl.BLEND);

  if(!S.freeze) uploadSource(clock);

  /* ---- PASS 0: source cover-fit ----
     Fit against the *displayed* aspect, not the raster's: the raster is
     deliberately oversampled horizontally and gets squeezed back on output,
     so using procW/procH here would stretch the picture. */
  const dstA = canvas.width / canvas.height, srcA = srcW / srcH;
  let sx = 1, sy = 1;
  if(srcA > dstA) sx = dstA / srcA; else sy = srcA / dstA;

  let pr = use(PR.source);
  tex(pr, 'u_tex', srcTex, 0);
  f2(pr, 'u_scale', sx, sy);
  f2(pr, 'u_off', 0, 0);
  f1(pr, 'u_flip', (S.source === 'cam' && S.facing === 'user') ? 1 : 0);
  f1(pr, 'u_lens', P.lens);
  f2(pr, 'u_texel', 1 / srcW, 1 / srcH);
  bind(FB.a);
  drawQuad();

  /* ---- PASS 1: tape ---- */
  pr = use(PR.tape);
  tex(pr, 'u_src', FB.a.tex, 0);
  f2(pr, 'u_res', procW, procH);
  f1(pr, 'u_time', clock);
  f1(pr, 'u_frame', frameNo);
  f1(pr, 'u_srcFlip', 0);
  f1(pr, 'u_lumaBw', P.lumaBw);
  f1(pr, 'u_chromaBw', P.chromaBw);
  f1(pr, 'u_chromaDly', P.chromaDly);
  f1(pr, 'u_sharp', P.sharp);
  f1(pr, 'u_noise', P.noise + S.trkBurst * 0.3);
  f1(pr, 'u_sat', P.sat);
  f1(pr, 'u_level', P.level);
  f1(pr, 'u_jitter', Math.min(1.6, P.jitter + S.jitterBoost));
  f1(pr, 'u_headsw', P.headsw);
  f1(pr, 'u_dropout', Math.min(1.4, P.dropout + S.dropoutBoost));
  f1(pr, 'u_tracking', P.tracking);
  f1(pr, 'u_roll', S.roll);
  f1(pr, 'u_fieldLines', P.fieldLines);
  f1(pr, 'u_clog', S.clog);
  f1(pr, 'u_clogY', S.clogY);
  f1(pr, 'u_crease', S.crease);
  f1(pr, 'u_creaseY', S.creaseY);
  f1(pr, 'u_trkBurst', S.trkBurst);
  f1(pr, 'u_lumaNoiseSeed', (frameNo % 977) * 1.37);
  bind(FB.b);
  drawQuad();

  /* ---- PASS 2: degradation + generation loss ---- */
  pr = use(PR.degrade);
  tex(pr, 'u_tape', FB.b.tex, 0);
  tex(pr, 'u_prev', FB.prev.tex, 1);
  f2(pr, 'u_res', procW, procH);
  f1(pr, 'u_time', clock);
  f1(pr, 'u_gen', P.gen);
  f1(pr, 'u_wear', Math.min(1, P.wear + S.runtime / 2400));
  f1(pr, 'u_chromaKill', S.chromaKill);
  f1(pr, 'u_agc', S.agc);
  f1(pr, 'u_dotcrawl', P.dotcrawl);
  f1(pr, 'u_wearScroll', S.wearScroll);
  bind(FB.a);
  drawQuad();

  /* feedback store for the next generation */
  pr = use(PR.blit);
  tex(pr, 'u_tex', FB.a.tex, 0);
  bind(FB.prev);
  drawQuad();

  /* ---- PASS 3: bloom ---- */
  pr = use(PR.thresh);
  tex(pr, 'u_tex', FB.a.tex, 0);
  f1(pr, 'u_cut', 0.52);
  bind(FB.b1);
  drawQuad();

  pr = use(PR.blur);
  tex(pr, 'u_tex', FB.b1.tex, 0);
  f2(pr, 'u_dir', 1 / FB.b1.w, 0);
  bind(FB.b2);
  drawQuad();

  tex(pr, 'u_tex', FB.b2.tex, 0);
  f2(pr, 'u_dir', 0, 1 / FB.b1.h);
  bind(FB.b1);
  drawQuad();

  /* ---- OSD ---- */
  if(S.osdOn){
    OSD.draw({
      time: clock, mode: S.mode, recording: S.recording,
      tcSec: S.tcSec, counter: S.counter, battery: S.battery,
      signal: S.signal, tracking: P.tracking, showTracking: S.showTracking,
      date: new Date(), glitch: S.glitch, messages: S.messages,
      tapeName: S.tapeName, speed: S.speed, wear: Math.min(1, P.wear + S.runtime / 2400),
      warn: S.warn, warnText: S.warnText, fps: 25
    });
    gl.bindTexture(gl.TEXTURE_2D, osdTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, osdCanvas);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  /* ---- PASS 4: monitor ---- */
  pr = use(PR.crt);
  tex(pr, 'u_tex', FB.a.tex, 0);
  tex(pr, 'u_bloom', FB.b1.tex, 1);
  tex(pr, 'u_osd', osdTex, 2);
  f2(pr, 'u_res', canvas.width, canvas.height);
  f1(pr, 'u_time', clock);
  f1(pr, 'u_curve', P.curve);
  f1(pr, 'u_scan', P.scan);
  f1(pr, 'u_mask', P.mask);
  f1(pr, 'u_bloomAmt', P.bloom);
  f1(pr, 'u_vig', P.vig);
  f1(pr, 'u_osdOn', S.osdOn ? 1 : 0);
  f1(pr, 'u_bright', S.bright);
  f1(pr, 'u_lines', P.fieldLines);
  f1(pr, 'u_dpr', Math.min(window.devicePixelRatio || 1, 2.5));
  bind(null);
  drawQuad();
}

/* ==================================================================
   CAPTURE — stills and tape recording
   ================================================================== */
let recorder = null, chunks = [], recStream = null;

function pickMime(){
  const opts = [
    'video/mp4;codecs=avc1.42E01E',
    'video/mp4',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm'
  ];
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
    if(!b) { toast('Still failed'); return; }
    saveBlob(b, `CAT9-${stamp()}.png`);
    toast('Still captured');
  }, 'image/png');
  S.warn = 0;
  msg('STILL CAPTURE');
}

function toggleRecord(){
  if(!window.MediaRecorder){ toast('Recording unsupported on this browser'); return; }
  if(S.recording) return stopRecord();

  const mime = pickMime();
  try{
    recStream = canvas.captureStream(30);
    if(S.audioOn && AC && AUD.rec){
      AUD.rec.stream.getAudioTracks().forEach(t => recStream.addTrack(t));
    }
    recorder = new MediaRecorder(recStream, mime ? { mimeType: mime, videoBitsPerSecond: 8_000_000 } : undefined);
    chunks = [];
    recorder.ondataavailable = e => { if(e.data && e.data.size) chunks.push(e.data); };
    recorder.onstop = () => {
      const type = recorder.mimeType || mime || 'video/webm';
      const blob = new Blob(chunks, { type });
      const ext = type.includes('mp4') ? 'mp4' : 'webm';
      if(blob.size > 0) saveBlob(blob, `CAT9-${stamp()}.${ext}`);
      recStream && recStream.getTracks().forEach(t => t.stop());
      recStream = null;
    };
    recorder.start(1000);
    S.recording = true;
    S.mode = 'REC';
    S.tcSec = 0;
    msg('REC START');
    syncUI();
  } catch(e){
    console.warn(e);
    toast('Recorder error: ' + (e.name || e.message));
  }
}

function stopRecord(){
  try { recorder && recorder.state !== 'inactive' && recorder.stop(); } catch(e){}
  S.recording = false;
  S.mode = 'STANDBY';
  msg('REC STOP');
  syncUI();
}

/* ==================================================================
   SHELL UI
   ================================================================== */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

let toastTimer = null;
function toast(t){
  const el = $('#toast');
  el.textContent = t;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

const SLIDERS = ['tracking','wear','dropout','headsw','jitter','gen','lumaBw','sharp','noise','level',
                 'chromaBw','chromaDly','sat','dotcrawl','scan','mask','bloom','curve','vig','faults'];

function syncUI(){
  $('#bRec').dataset.on = S.recording ? '1' : '0';
  $('#recdot').classList.toggle('on', S.recording);
  $('#railmode').textContent = S.recording ? 'RECORDING' : 'STANDBY';
  $('#railtape').textContent = `${S.tapeName} ${S.speed}`;
  $('#tOsd').textContent = 'OSD: ' + (S.osdOn ? 'ON' : 'OFF');
  $('#tOsd').dataset.on = S.osdOn ? '1' : '0';
  $('#tAudio').textContent = 'AUDIO: ' + (S.audioOn ? 'ON' : 'OFF');
  $('#tAudio').dataset.on = S.audioOn ? '1' : '0';
  $('#tRes').textContent = 'RES: ' + P.fieldLines;
  $$('#sources .chip').forEach(c => c.dataset.on = (c.dataset.src === S.source) ? '1' : '0');
  $$('#presets .chip').forEach(c => c.dataset.on = (c.textContent === S.preset) ? '1' : '0');
  for(const k of SLIDERS){
    const el = $('#p_' + k);
    if(el && document.activeElement !== el){
      el.value = P[k];
      el.nextElementSibling.textContent = (+P[k]).toFixed(2);
    }
  }
}

function tickRail(){
  $('#railtc').textContent = OSD.fmtTC(S.recording ? S.tcSec : S.counter, 25);
  requestAnimationFrame(tickRail);
}

function savePrefs(){
  try{
    localStorage.setItem('cat9', JSON.stringify({ P, preset: S.preset, osdOn: S.osdOn,
      audioOn: S.audioOn, facing: S.facing, v: APP_VER }));
  } catch(e){}
}
function loadPrefs(){
  try{
    const raw = JSON.parse(localStorage.getItem('cat9') || 'null');
    if(!raw) return;
    Object.assign(P, DEFAULTS, raw.P || {});
    S.preset = raw.preset || S.preset;
    S.osdOn = raw.osdOn !== false;
    S.audioOn = !!raw.audioOn;
    S.facing = raw.facing || S.facing;
  } catch(e){}
}

function applyPreset(name){
  const pre = PRESETS[name];
  if(!pre) return;
  Object.assign(P, DEFAULTS, pre);
  S.preset = name;
  S.speed = name.includes('EP') ? 'EP' : name.includes('DECAY') ? 'LP' : 'SP';
  S.tapeName = name.includes('E-180') ? 'E-180' : name.includes('DUB') ? 'E-240' : 'E-180';
  S.runtime = 0;
  allocRaster();
  syncUI(); savePrefs();
  msg('TAPE: ' + name);
}

function bindUI(){
  // transport
  $('#bRec').onclick = () => { initAudio(); toggleRecord(); };
  $('#bShot').onclick = grabStill;
  $('#bFlip').onclick = async () => {
    if(S.source !== 'cam'){ S.source = 'cam'; await startCamera(); syncUI(); return; }
    S.facing = S.facing === 'environment' ? 'user' : 'environment';
    await startCamera();
    savePrefs(); syncUI();
  };
  $('#bTrack').onclick = () => {
    S.showTracking = 3.5;
    // auto-tracking sweep: hunts, overshoots, then settles — like the real thing
    const t0 = performance.now(), from = P.tracking;
    const step = () => {
      const k = Math.min(1, (performance.now() - t0) / 1400);
      P.tracking = from * (1 - k) + Math.sin(k * Math.PI * 3) * 0.45 * (1 - k);
      syncUI();
      if(k < 1) requestAnimationFrame(step); else { P.tracking = 0; syncUI(); savePrefs(); }
    };
    step();
    msg('AUTO TRACKING');
  };
  $('#bMenu').onclick = () => { $('#panel').classList.add('open'); syncUI(); };
  $('#bClose').onclick = () => { $('#panel').classList.remove('open'); savePrefs(); };

  // presets
  const pc = $('#presets');
  for(const name of Object.keys(PRESETS)){
    const b = document.createElement('button');
    b.className = 'chip'; b.textContent = name;
    b.onclick = () => applyPreset(name);
    pc.appendChild(b);
  }

  // sources
  $$('#sources .chip').forEach(c => {
    c.onclick = async () => {
      if(c.dataset.src === 'cam'){ S.source = 'cam'; await startCamera(); }
      else { stopCamera(); S.source = 'bars'; msg('TEST SIGNAL'); }
      syncUI();
    };
  });

  // sliders
  for(const k of SLIDERS){
    const el = $('#p_' + k);
    if(!el) continue;
    el.addEventListener('input', () => {
      P[k] = parseFloat(el.value);
      el.nextElementSibling.textContent = P[k].toFixed(2);
      if(k === 'tracking') S.showTracking = 2.5;
    });
    el.addEventListener('change', savePrefs);
  }

  // manual fault triggers
  $$('#faultbtns .chip').forEach(c => {
    c.onclick = () => { FAULTS[c.dataset.fault] && FAULTS[c.dataset.fault].run(); };
  });

  // toggles
  $('#tOsd').onclick = () => { S.osdOn = !S.osdOn; syncUI(); savePrefs(); };
  $('#tAudio').onclick = () => {
    S.audioOn = !S.audioOn;
    initAudio();
    if(AC && AC.state === 'suspended') AC.resume();
    audioLevel(); syncUI(); savePrefs();
  };
  $('#tRes').onclick = () => {
    P.fieldLines = P.fieldLines === 240 ? 288 : P.fieldLines === 288 ? 480 : 240;
    allocRaster(); syncUI(); savePrefs();
  };
  $('#bReset').onclick = () => { applyPreset('SP PLAYED'); toast('Reset'); };

  $('#build').textContent = `CAT-9 build ${APP_VER} · raster ${procW}×${procH} · ${navigator.userAgent.slice(0, 60)}`;
}

/* ---- boot sequence ---- */
const BOOT_LINES = [
  'CAT-9 PORTABLE VIDEO UNIT',
  'ROM 4.02  (C) 1987 OKAMOTO ELECTRIC',
  '',
  'SERVO ................. OK',
  'HEAD DRUM ............. OK',
  'CAPSTAN ............... OK',
  'FM DEMOD .............. OK',
  'COLOUR-UNDER .......... OK',
  'TAPE PATH ............. <b>CHECK</b>',
  '',
  'INSERT CASSETTE'
];

function runBoot(){
  const el = $('#gatelog');
  el.innerHTML = '';
  let i = 0;
  const step = () => {
    if(i >= BOOT_LINES.length) return;
    el.innerHTML += BOOT_LINES[i] + '\n';
    i++;
    setTimeout(step, 60 + Math.random() * 130);
  };
  step();
}

async function powerOn(useCamera){
  $('#gate').classList.add('hidden');
  S.booted = true;
  initAudio();
  if(AC && AC.state === 'suspended') AC.resume();
  audioLevel();
  if(useCamera){ await startCamera(); }
  else { S.source = 'bars'; msg('TEST SIGNAL'); }
  syncUI();
  resize();
}

/* ---- iOS standalone viewport healer (grow-only, screen-dims truth) ---- */
function healViewport(){
  const standalone = window.navigator.standalone === true ||
                     window.matchMedia('(display-mode: standalone)').matches;
  if(!standalone) return;
  const portrait = window.matchMedia('(orientation: portrait)').matches;
  const sw = portrait ? screen.width : screen.height;
  const sh = portrait ? screen.height : screen.width;
  const cur = document.documentElement.clientHeight;
  const deficit = sh - cur;
  if(deficit > 8 && deficit < 140){
    document.body.style.height = sh + 'px';
    document.body.style.width = sw + 'px';
  }
}

/* ==================================================================
   START
   ================================================================== */
function main(){
  loadPrefs();
  try{
    initGL();
  } catch(e){
    document.getElementById('gatelog').innerHTML =
      'VIDEO PROCESSOR FAULT\n\n' + e.message + '\n\nThis unit needs WebGL2.';
    return;
  }
  resize();
  bindUI();
  runBoot();
  syncUI();
  tickRail();
  requestAnimationFrame(frame);

  $('#bStart').onclick = () => powerOn(true);
  $('#bStartBars').onclick = () => powerOn(false);

  window.addEventListener('resize', () => { healViewport(); resize(); });
  window.addEventListener('orientationchange', () => setTimeout(() => { healViewport(); resize(); }, 350));
  healViewport();

  document.addEventListener('visibilitychange', () => {
    if(document.visibilityState === 'visible'){ last = performance.now() / 1000; resize(); }
  });

  // stop iOS from leaving the page panned after any focus event
  document.addEventListener('focusout', () => window.scrollTo(0, 0));

  if('serviceWorker' in navigator){
    navigator.serviceWorker.register('sw.js').catch(e => console.warn('sw', e));
  }

  // debug handle
  window.__cat = { S, P, PRESETS, FAULTS, gl, render, applyPreset, msg,
                   info: () => ({ ver: APP_VER, procW, procH, canvas: [canvas.width, canvas.height],
                                  booted: S.booted, source: S.source }) };
}

if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', main);
else main();
