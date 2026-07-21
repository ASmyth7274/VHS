/* ============================================================================
   CAT-9 — signal chain execution.

   Owns the GL context, the signal buffers and the order of the stages. One
   field of video is pushed through the whole chain per call to renderField().
   ============================================================================ */

const CHAIN = (() => {

  let gl, canvas, quadVao;
  let sys = null;
  const PR = {};          // programs
  const T = {};           // textures / framebuffers
  let jitterData = null, jitterTex = null;
  let ok = false, err = '';

  const SENSOR_W = 576, SENSOR_H = 576;    // the target is square: the CAT frames square
  const FRAME_W = 576, FRAME_H = 576;
  const JITTER_BIAS = -40;                 // keeps the detected sync edge off zero

  /* ---------------------------------------------------------------------- */
  /* GL plumbing                                                            */
  /* ---------------------------------------------------------------------- */

  function compile(type, src, name){
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if(!gl.getShaderParameter(s, gl.COMPILE_STATUS)){
      const log = gl.getShaderInfoLog(s);
      throw new Error(name + ':\n' + log);
    }
    return s;
  }

  function program(fs, name){
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, SIG.VERT, name + '/vert'));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs, name + '/frag'));
    gl.bindAttribLocation(p, 0, 'a_pos');
    gl.linkProgram(p);
    if(!gl.getProgramParameter(p, gl.LINK_STATUS)){
      throw new Error(name + ' link: ' + gl.getProgramInfoLog(p));
    }
    return { p, u: {}, name };
  }

  function loc(pr, n){
    if(!(n in pr.u)) pr.u[n] = gl.getUniformLocation(pr.p, n);
    return pr.u[n];
  }
  const use = pr => { gl.useProgram(pr.p); return pr; };
  const f1  = (pr, n, v) => gl.uniform1f(loc(pr, n), v);
  const i1  = (pr, n, v) => gl.uniform1i(loc(pr, n), v);
  const f2  = (pr, n, a, b) => gl.uniform2f(loc(pr, n), a, b);
  const f4  = (pr, n, a, b, c, d) => gl.uniform4f(loc(pr, n), a, b, c, d);
  const fv  = (pr, n, arr) => gl.uniform1fv(loc(pr, n), arr);
  function bindTex(pr, n, tex, unit){
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(loc(pr, n), unit);
  }

  function makeTarget(w, h, internal, format, type, filter){
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const st = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if(st !== gl.FRAMEBUFFER_COMPLETE) throw new Error('incomplete framebuffer ' + w + 'x' + h + ' (' + st + ')');
    return { tex, fb, w, h };
  }

  /* half-float is plenty for signal voltages; the phase accumulator is not */
  const sig  = (w, h, filter) => makeTarget(w, h, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, filter || gl.NEAREST);
  const flt  = (w, h) => makeTarget(w, h, gl.R32F, gl.RED, gl.FLOAT, gl.NEAREST);
  const rgba = (w, h, filter) => makeTarget(w, h, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, filter || gl.LINEAR);

  function bind(t){
    if(t){ gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb); gl.viewport(0, 0, t.w, t.h); }
    else  { gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, canvas.width, canvas.height); }
  }
  const draw = () => gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

  function free(t){ if(t){ gl.deleteFramebuffer(t.fb); gl.deleteTexture(t.tex); } }

  /* ---------------------------------------------------------------------- */
  /* filters                                                                */
  /* ---------------------------------------------------------------------- */
  const FIR = {};

  function designFilters(P){
    const fs = sys.fs;
    // record/replay channel: the head reads dPhi/dt, so the response rises with
    // frequency, then falls away into gap loss at the top
    const lo = 0.6e6 * (0.5 + P.headLo);
    const hi = 5.6e6 * (0.5 + P.headHi);
    FIR.head = SIG.headResponse(25, lo, hi, fs, 1.0);
    // post-detector low pass: keeps video, kills the 2f product
    FIR.demodLP = SIG.lowpass(15, 3.2e6, fs);
    // colour-under record bandwidth
    FIR.chromaBW = SIG.lowpass(21, sys.fUnder + P.chromaBW * 1.0e6, fs);
    // VHS luma output bandwidth
    FIR.lumaOut = SIG.lowpass(21, 0.8e6 + P.lumaBW * 3.6e6, fs);
    // the machine's chroma output filter, centred on the subcarrier
    FIR.chromaOutBP = SIG.bandpass(21, sys.fsc - 1.3e6, sys.fsc + 1.3e6, fs);
    // receiver Y/C separation
    FIR.notch = SIG.bandstop(31, sys.fsc - 0.9e6, sys.fsc + 0.9e6, fs);
    FIR.chromaLP = SIG.lowpass(15, 0.35e6 + P.decodeBW * 0.9e6, fs);
  }

  /* ---------------------------------------------------------------------- */
  /* allocation                                                             */
  /* ---------------------------------------------------------------------- */

  function allocate(){
    const W = sys.spl, H = sys.fieldLines;

    ['sensorA','sensorB','sig','pre','phiA','phiB','rf','dem','lum','chr',
     'cmp','yuv','syncA','syncB','frameA','frameB','bloom1','bloom2','osd'].forEach(k => free(T[k]));

    T.sensorA = sig(SENSOR_W, SENSOR_H, gl.LINEAR);
    T.sensorB = sig(SENSOR_W, SENSOR_H, gl.LINEAR);

    T.sig  = sig(W, H);
    T.pre  = sig(W, H);
    T.phiA = flt(W, H);
    T.phiB = flt(W, H);
    T.rf   = sig(W, H);
    T.dem  = sig(W, H);
    T.lum  = sig(W, H);
    T.chr  = sig(W, H);
    T.cmp  = sig(W, H);
    T.yuv  = sig(W, H, gl.LINEAR);

    T.syncA = flt(H, 1);
    T.syncB = flt(H, 1);

    T.frameA = sig(FRAME_W, FRAME_H, gl.LINEAR);
    T.frameB = sig(FRAME_W, FRAME_H, gl.LINEAR);
    T.bloom1 = sig(FRAME_W >> 2, FRAME_H >> 2, gl.LINEAR);
    T.bloom2 = sig(FRAME_W >> 2, FRAME_H >> 2, gl.LINEAR);

    T.osd = rgba(FRAME_W, FRAME_H);

    // one timing-error value per line, uploaded fresh every field
    jitterData = new Float32Array(H);
    if(jitterTex) gl.deleteTexture(jitterTex);
    jitterTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, jitterTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, H, 1, 0, gl.RED, gl.FLOAT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    // clear the persistent buffers
    for(const k of ['sensorA','sensorB','frameA','frameB','syncA','syncB']){
      bind(T[k]); gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
    }
    bind(null);
  }

  function init(canvasEl){
    canvas = canvasEl;
    gl = canvas.getContext('webgl2', {
      alpha: false, antialias: false, depth: false, stencil: false,
      preserveDrawingBuffer: true, powerPreference: 'high-performance'
    });
    if(!gl) throw new Error('This unit requires WebGL2.');
    if(!gl.getExtension('EXT_color_buffer_float')){
      throw new Error('This unit requires float render targets (EXT_color_buffer_float).');
    }
    gl.getExtension('OES_texture_float_linear');

    quadVao = gl.createVertexArray();
    gl.bindVertexArray(quadVao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    PR.sensor    = program(SIG.SENSOR,    'sensor');
    PR.encode    = program(SIG.ENCODE,    'encode');
    PR.preemph   = program(SIG.PREEMPH,   'preemph');
    PR.scanSeed  = program(SIG.SCAN_SEED, 'scanSeed');
    PR.scanStep  = program(SIG.SCAN_STEP, 'scanStep');
    PR.record    = program(SIG.RECORD,    'record');
    PR.demod     = program(SIG.DEMOD,     'demod');
    PR.deemph    = program(SIG.DEEMPH,    'deemph');
    PR.chroma    = program(SIG.CHROMA,    'chroma');
    PR.composite = program(SIG.COMPOSITE, 'composite');
    PR.sync      = program(SIG.SYNC,      'sync');
    PR.decode    = program(SIG.DECODE,    'decode');
    PR.crt       = program(SIG.CRT,       'crt');
    PR.glass     = program(SIG.GLASS,     'glass');
    PR.blit      = program(SIG.BLIT,      'blit');
    PR.thresh    = program(SIG.THRESH,    'thresh');
    PR.blur      = program(SIG.BLUR,      'blur');

    ok = true;
  }

  function setSystem(name){
    sys = SIG.SYSTEMS[name] || SIG.SYSTEMS.PAL;
    sys.key = name;
    allocate();
    return sys;
  }

  /* uniforms every stage shares */
  function common(pr, st){
    f2(pr, 'u_sig', sys.spl, sys.fieldLines);
    f1(pr, 'u_fs', sys.fs);
    f1(pr, 'u_fsc', sys.fsc);
    f1(pr, 'u_fH', sys.fH);
    f4(pr, 'u_hlayout', sys.activeStart, sys.activeLen, sys.syncLen, sys.activeStart - sys.syncLen);
    f2(pr, 'u_burst', sys.burstStart, sys.burstLen);
    f1(pr, 'u_field', st.field);
    f1(pr, 'u_fieldIdx', st.fieldIdx);
    f1(pr, 'u_noiseSeed', st.noiseSeed);
    f1(pr, 'u_pal', sys.pal ? 1 : 0);
    f1(pr, 'u_time', st.time);
    f2(pr, 'u_scRatio', st.scPerLine, sys.fsc / sys.fs);
  }

  /* ---------------------------------------------------------------------- */
  /* the chain                                                              */
  /* ---------------------------------------------------------------------- */

  /* st: { field, fieldIdx, time, dt, blend, camTex, camAspect, flip,
           roll, hOffset, vsyncOK, jitter:Float32Array, osdTex, ... }
     P:  parameter block                                                     */
  function renderField(st, P){
    if(!ok) return;
    gl.bindVertexArray(quadVao);
    gl.disable(gl.BLEND);

    designFilters(P);
    st.scPerLine = frac(sys.fsc * sys.spl / sys.fs);

    let pr;

    /* ---- 1. photons land on the target ---- */
    const dstA = 1.0;                                   // the target is square
    let cs = [1, 1];
    if(st.camAspect > dstA) cs = [dstA / st.camAspect, 1];
    else cs = [1, st.camAspect / dstA];

    pr = use(PR.sensor); common(pr, st);
    bindTex(pr, 'u_cam', st.camTex, 0);
    bindTex(pr, 'u_prev', T.sensorB.tex, 1);
    f2(pr, 'u_res', SENSOR_W, SENSOR_H);
    f2(pr, 'u_camScale', cs[0], cs[1]);
    f1(pr, 'u_camFlip', st.flip ? 1 : 0);
    f1(pr, 'u_dt', st.dt);
    f1(pr, 'u_lag', P.lag);
    f1(pr, 'u_bloom', P.sensorBloom);
    f1(pr, 'u_gain', P.gain * st.agc);
    f1(pr, 'u_dark', P.dark);
    f1(pr, 'u_beamFocus', P.focus);
    bind(T.sensorA); draw();

    /* ---- 2. the beam scans it out as composite video ---- */
    pr = use(PR.encode); common(pr, st);
    bindTex(pr, 'u_sensorA', T.sensorA.tex, 0);
    bindTex(pr, 'u_sensorB', T.sensorB.tex, 1);
    f1(pr, 'u_blend', st.blend);
    f1(pr, 'u_firstActive', sys.firstActive);
    f1(pr, 'u_activeLines', sys.activeLines);
    f1(pr, 'u_gammaEnc', P.gammaEnc);
    f1(pr, 'u_chromaLP', P.encChromaLP);
    f1(pr, 'u_setup', P.setup);
    f1(pr, 'u_vsyncOK', st.vsyncOK);
    bindTex(pr, 'u_osd', T.osd.tex, 2);
    f1(pr, 'u_osdOn', st.osdOn ? 1 : 0);
    bind(T.sig); draw();

    /* the target now becomes the older read for the next field */
    const sTmp = T.sensorA; T.sensorA = T.sensorB; T.sensorB = sTmp;

    /* ---- 3. pre-emphasis before the modulator ---- */
    pr = use(PR.preemph); common(pr, st);
    bindTex(pr, 'u_enc', T.sig.tex, 0);
    f1(pr, 'u_amount', P.preemph);
    f1(pr, 'u_clip', P.emphClip);
    bind(T.pre); draw();

    /* ---- 4. integrate frequency into phase ---- */
    const dev = (sys.fmWhite - sys.fmSync) / sys.fs;
    pr = use(PR.scanSeed); common(pr, st);
    bindTex(pr, 'u_pre', T.pre.tex, 0);
    f1(pr, 'u_dev', dev);
    bind(T.phiA); draw();

    pr = use(PR.scanStep); common(pr, st);
    let src = T.phiA, dst = T.phiB;
    for(let step = 1; step < sys.spl; step <<= 1){
      bindTex(pr, 'u_src', src.tex, 0);
      i1(pr, 'u_step', step);
      bind(dst); draw();
      const t = src; src = dst; dst = t;
    }
    const PHI = src;

    /* ---- 5. modulate, record, and read back off the tape ---- */
    gl.bindTexture(gl.TEXTURE_2D, jitterTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, sys.fieldLines, 1, gl.RED, gl.FLOAT, st.jitter);

    pr = use(PR.record); common(pr, st);
    bindTex(pr, 'u_phase', PHI.tex, 0);
    bindTex(pr, 'u_jitter', jitterTex, 1);
    f1(pr, 'u_carrier', sys.fmSync / sys.fs);
    fv(pr, 'u_headBP', FIR.head);
    f1(pr, 'u_noise', P.tapeNoise);
    f1(pr, 'u_dropout', st.dropout);
    f1(pr, 'u_wear', st.wear);
    f1(pr, 'u_wearScroll', st.wearScroll);
    f1(pr, 'u_contact', P.contact);
    f1(pr, 'u_clog', st.clog);
    f1(pr, 'u_clogY', st.clogY);
    f1(pr, 'u_azimuth', P.azimuth);
    f1(pr, 'u_headSwitch', P.headSwitch);
    f1(pr, 'u_dropoutDrift', st.dropoutDrift);
    bind(T.rf); draw();

    /* ---- 6. limit and discriminate ---- */
    pr = use(PR.demod); common(pr, st);
    bindTex(pr, 'u_rf', T.rf.tex, 0);
    f1(pr, 'u_carrier', sys.fmSync / sys.fs);
    f1(pr, 'u_dev', dev);
    fv(pr, 'u_lp', FIR.demodLP);
    f1(pr, 'u_limiter', P.limiter);
    bind(T.dem); draw();

    /* ---- 7. de-emphasis and the dropout compensator ---- */
    pr = use(PR.deemph); common(pr, st);
    bindTex(pr, 'u_dem', T.dem.tex, 0);
    f1(pr, 'u_amount', P.deemph);
    f1(pr, 'u_doc', P.doc);
    f1(pr, 'u_noise', P.fmNoise);
    f1(pr, 'u_streak', st.streak);
    bind(T.lum); draw();

    /* ---- 8. the colour-under path ---- */
    pr = use(PR.chroma); common(pr, st);
    bindTex(pr, 'u_enc', T.sig.tex, 0);
    bindTex(pr, 'u_jitter', jitterTex, 1);
    f1(pr, 'u_under', sys.fUnder / sys.fs);
    f1(pr, 'u_scPerSample', sys.fsc / sys.fs);
    fv(pr, 'u_bwLo', FIR.chromaBW);
    f1(pr, 'u_noise', P.chromaNoise);
    f1(pr, 'u_crosstalk', 1 - P.azimuth);
    f1(pr, 'u_level', st.chromaLevel);
    bind(T.chr); draw();

    /* ---- 9. back onto one wire ---- */
    pr = use(PR.composite); common(pr, st);
    bindTex(pr, 'u_luma', T.lum.tex, 0);
    bindTex(pr, 'u_chroma', T.chr.tex, 1);
    bindTex(pr, 'u_enc', T.sig.tex, 2);
    f1(pr, 'u_cLevel', P.chromaOut);
    fv(pr, 'u_lp', FIR.lumaOut);
    fv(pr, 'u_cbp', FIR.chromaOutBP);
    bind(T.cmp); draw();

    /* ---- 10. the receiver hunts for sync ---- */
    pr = use(PR.sync); common(pr, st);
    bindTex(pr, 'u_cmp', T.cmp.tex, 0);
    bindTex(pr, 'u_prevSync', T.syncB.tex, 1);
    f1(pr, 'u_flywheel', P.flywheel);
    f1(pr, 'u_slice', -0.15);
    bind(T.syncA); draw();
    const syTmp = T.syncA; T.syncA = T.syncB; T.syncB = syTmp;

    /* ---- 11. decode ---- */
    pr = use(PR.decode); common(pr, st);
    bindTex(pr, 'u_cmp', T.cmp.tex, 0);
    bindTex(pr, 'u_sync', T.syncB.tex, 1);
    f1(pr, 'u_comb', P.comb);
    f1(pr, 'u_chromaGain', P.chromaGain);
    fv(pr, 'u_notch', FIR.notch);
    fv(pr, 'u_cLP', FIR.chromaLP);
    f1(pr, 'u_hue', P.hue + st.hueErr);
    f1(pr, 'u_delayLine', P.delayLine);
    bind(T.yuv); draw();

    /* ---- 12. the beam paints the field onto the phosphor ---- */
    pr = use(PR.crt); common(pr, st);
    bindTex(pr, 'u_yuv', T.yuv.tex, 0);
    bindTex(pr, 'u_sync', T.syncB.tex, 1);
    bindTex(pr, 'u_prevFrame', T.frameB.tex, 2);
    f2(pr, 'u_out', FRAME_W, FRAME_H);
    f1(pr, 'u_firstActive', sys.firstActive);
    f1(pr, 'u_activeLines', sys.activeLines);
    f1(pr, 'u_persist', P.persist);
    f1(pr, 'u_beam', P.beam);
    f1(pr, 'u_bright', P.bright);
    f1(pr, 'u_contrast', P.contrast);
    f1(pr, 'u_gammaDisp', P.gammaDisp);
    f1(pr, 'u_roll', st.roll);
    f1(pr, 'u_hOffset', st.hOffset);
    f1(pr, 'u_ultraviolet', st.ultraviolet);
    f1(pr, 'u_interlace', P.interlace);
    bind(T.frameA); draw();
    const fTmp = T.frameA; T.frameA = T.frameB; T.frameB = fTmp;

    /* ---- 13. halation inside the glass ---- */
    pr = use(PR.thresh);
    bindTex(pr, 'u_tex', T.frameB.tex, 0);
    f1(pr, 'u_cut', 0.55);
    bind(T.bloom1); draw();

    pr = use(PR.blur);
    bindTex(pr, 'u_tex', T.bloom1.tex, 0);
    f2(pr, 'u_dir', 1 / T.bloom1.w, 0);
    bind(T.bloom2); draw();
    bindTex(pr, 'u_tex', T.bloom2.tex, 0);
    f2(pr, 'u_dir', 0, 1 / T.bloom1.h);
    bind(T.bloom1); draw();

    /* ---- 14. out through the front of the tube ---- */
    pr = use(PR.glass); common(pr, st);
    bindTex(pr, 'u_frame', T.frameB.tex, 0);
    bindTex(pr, 'u_bloom', T.bloom1.tex, 1);
    f2(pr, 'u_res', canvas.width, canvas.height);
    f1(pr, 'u_curve', P.curve);
    f1(pr, 'u_mask', P.mask);
    f1(pr, 'u_scan', P.scan);
    f1(pr, 'u_bloomAmt', P.bloom);
    f1(pr, 'u_vig', P.vig);
    f1(pr, 'u_dpr', Math.min(window.devicePixelRatio || 1, 3));
    f1(pr, 'u_lines', sys.activeLines);
    f1(pr, 'u_flash', st.flash);
    f1(pr, 'u_ultraviolet', st.ultraviolet);
    f1(pr, 'u_converge', P.converge);
    bind(null); draw();
  }

  const frac = x => x - Math.floor(x);

  function uploadOSD(cv){
    gl.bindTexture(gl.TEXTURE_2D, T.osd.tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cv);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  function makeCamTexture(){
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE,
      new Uint8Array([0,0,0,255, 0,0,0,255, 0,0,0,255, 0,0,0,255]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  function uploadCam(tex, source){
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    try{ gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source); }
    catch(e){ /* frame not decodable yet */ }
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  /* Read one scanline back out of any stage. Debugging a signal chain means
     looking at the signal, not at the picture. */
  function probe(name, line, x0, count){
    const t = T[name];
    if(!t) return { error: 'no such stage: ' + Object.keys(T).join(',') };
    line = Math.max(0, Math.min(t.h - 1, line | 0));
    x0 = Math.max(0, x0 | 0);
    count = Math.min(count || 64, t.w - x0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
    const buf = new Float32Array(count * 4);
    let fmt = gl.RGBA, type = gl.FLOAT;
    try{ gl.readPixels(x0, line, count, 1, fmt, type, buf); }
    catch(e){ gl.bindFramebuffer(gl.FRAMEBUFFER, null); return { error: String(e) }; }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const ch = k => Array.from({ length: count }, (_, i) => +buf[i * 4 + k].toFixed(4));
    const stats = a => ({ min: +Math.min(...a).toFixed(3), max: +Math.max(...a).toFixed(3),
                          mean: +(a.reduce((s, v) => s + v, 0) / a.length).toFixed(3) });
    return { stage: name, size: [t.w, t.h], line, x0, count,
             r: stats(ch(0)), g: stats(ch(1)), b: stats(ch(2)),
             head: ch(0).slice(0, 16) };
  }

  return {
    init, setSystem, renderField, uploadOSD, uploadCam, makeCamTexture, probe,
    get gl(){ return gl; },
    get sys(){ return sys; },
    get osdSize(){ return [FRAME_W, FRAME_H]; },
    get JITTER_BIAS(){ return JITTER_BIAS; },
    debug: () => ({ sys: sys && sys.name, spl: sys && sys.spl, lines: sys && sys.fieldLines,
                    fs: sys && sys.fs, targets: Object.keys(T).length })
  };
})();
