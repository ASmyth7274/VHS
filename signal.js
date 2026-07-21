/* ============================================================================
   CAT-9 - the actual signal chain.

   Nothing in here is a "look". Every stage is the physical process, in order,
   operating on a real one-dimensional voltage signal:

     photons -> photocathode charge -> raster scan -> composite video
     -> pre-emphasis -> FM modulation -> record head -> magnetic tape
     -> replay head -> limiter -> discriminator -> de-emphasis
     -> (chroma taken separately: heterodyne down to 627 kHz, record, back up)
     -> composite out -> TV sync separator -> comb filter -> QAM demod
     -> PAL delay line -> RGB matrix -> electron beam -> phosphor

   The signal lives in a texture of SPL samples x FIELD_LINES lines, sampled at
   SYS.fs. One field is processed per tick, because that is how the system runs.
   ============================================================================ */

const SIG = {};

/* ---------------------------------------------------------------------------
   System constants. 625/50 PAL is the default; 525/59.94 NTSC is provided and
   the whole chain reads from this table rather than hard-coding anything.
   fs is chosen so that samples-per-line comes out an exact integer.
   --------------------------------------------------------------------------- */
SIG.SYSTEMS = {
  PAL: {
    name: 'PAL 625/50',
    lines: 625, fieldLines: 313, activeLines: 288, firstActive: 23,
    fH: 15625, spl: 1536,            // fs = fH * spl = 24.000 MHz exactly
    fsc: 4433618.75,
    pal: true,                       // V-axis switch + delay line
    // horizontal layout in samples: sync | back porch | active | front porch
    syncLen: 112, activeStart: 288, activeLen: 1208, frontPorch: 40,
    burstStart: 134, burstLen: 54,
    // VHS luma FM carrier: sync tip -> peak white
    fmSync: 3.8e6, fmWhite: 4.8e6,
    fUnder: 626953.125,              // 40 x fH, the colour-under carrier
    fps: 25
  },
  NTSC: {
    name: 'NTSC 525/59.94',
    lines: 525, fieldLines: 263, activeLines: 240, firstActive: 20,
    fH: 15734.264, spl: 1524,        // keeps fsc/fH at exactly 227.5
    fsc: 3579545.0,
    pal: false,
    syncLen: 112, activeStart: 219, activeLen: 1269, frontPorch: 36,
    burstStart: 130, burstLen: 43,
    fmSync: 3.4e6, fmWhite: 4.4e6,
    fUnder: 629370.6,                // 40 x fH
    fps: 29.97
  }
};

/* fs falls out of the line rate and the sample grid, not the other way round */
for(const k in SIG.SYSTEMS){
  const s = SIG.SYSTEMS[k];
  s.fs = s.fH * s.spl;
}

SIG.VERT = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main(){
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

/* Shared preamble. TAU-based phase is kept in *turns* (0..1) throughout so that
   float32 never has to hold a large radian count. */
SIG.COMMON = `
#define TAU 6.283185307179586

uniform vec2  u_sig;        // samples-per-line, lines-per-field
uniform float u_fs;         // sample rate
uniform float u_fsc;        // colour subcarrier
uniform float u_fH;         // line rate
uniform vec4  u_hlayout;    // activeStart, activeLen, syncLen, backPorch
uniform vec2  u_burst;      // burstStart, burstLen
uniform float u_field;      // 0 or 1
uniform float u_fieldIdx;   // field counter, wrapped to 8 for the subcarrier seq
uniform float u_noiseSeed;  // fresh every field: never reuse for the carrier
uniform float u_pal;        // 1.0 = PAL V-switch
uniform float u_time;

/* sample index and line index for this fragment */
ivec2 sampleCoord(){ return ivec2(gl_FragCoord.xy); }

float hash11(float p){
  p = fract(p * 0.1031); p *= p + 33.33; p *= p + p; return fract(p);
}
float hash21(vec2 p){
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float gauss(vec2 p){
  float a = hash21(p), b = hash21(p + 17.3);
  return sqrt(max(1e-6, -2.0 * log(max(1e-6, a)))) * cos(TAU * b);
}
float vnoise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1,0)), f.x),
             mix(hash21(i + vec2(0,1)), hash21(i + vec2(1,1)), f.x), f.y);
}
float fbm(vec2 p){
  float a = 0.5, s = 0.0;
  for(int i = 0; i < 4; i++){ s += a * vnoise(p); p *= 2.03; a *= 0.5; }
  return s;
}

/* Subcarrier phase in turns, built from the exact fsc/fH and fsc/fs ratios so
   that the 4-frame PAL sequence and the resulting dot pattern are correct. */
uniform vec2 u_scRatio;     // x = fract(fsc/fH) per line, y = fsc/fs per sample
float scPhase(float line, float n, float fieldIdx){
  float absLine = fieldIdx * (u_sig.y - 0.5) + line;
  return fract(u_scRatio.x * absLine + u_scRatio.y * n);
}

/* +1 / -1 PAL V-axis switch, alternating every line */
float vSwitch(float line, float fieldIdx){
  if(u_pal < 0.5) return 1.0;
  float absLine = fieldIdx * (u_sig.y - 0.5) + line;
  return mod(floor(absLine), 2.0) < 0.5 ? 1.0 : -1.0;
}
`;

/* ============================================================================
   STAGE 1 - SENSOR
   Photons land on the target and free charge. The target does not clear
   instantly: it retains a fraction of the previous frame's charge, and it
   retains it for longer in the red channel, which is what makes tube cameras
   smear coloured comet tails behind highlights. Charge above the saturation
   level spreads to neighbouring photosites: blooming.
   ============================================================================ */
SIG.SENSOR = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_cam;
uniform sampler2D u_prev;     // previous target state
uniform vec2  u_res;
uniform vec2  u_camScale;     // cover-fit
uniform float u_camFlip;
uniform float u_dt;
uniform float u_lag;          // target charge retention
uniform float u_bloom;        // charge overflow spread
uniform float u_gain;         // iris / AGC
uniform float u_dark;         // dark current
uniform float u_beamFocus;    // reading-beam spot size

${SIG.COMMON}

vec3 srgbToLinear(vec3 c){
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c));
}

void main(){
  vec2 uv = (v_uv - 0.5) * u_camScale + 0.5;
  uv.x = mix(uv.x, 1.0 - uv.x, u_camFlip);
  uv = clamp(uv, vec2(0.001), vec2(0.999));

  /* the lens is not perfect: a soft spot integrates over the photosite */
  vec2 tx = u_beamFocus / u_res;
  vec3 light = texture(u_cam, uv).rgb * 0.4;
  light += texture(u_cam, uv + vec2( tx.x, 0.0)).rgb * 0.15;
  light += texture(u_cam, uv + vec2(-tx.x, 0.0)).rgb * 0.15;
  light += texture(u_cam, uv + vec2(0.0,  tx.y)).rgb * 0.15;
  light += texture(u_cam, uv + vec2(0.0, -tx.y)).rgb * 0.15;

  /* the camera measures light, not display code values */
  light = srgbToLinear(clamp(light, 0.0, 1.0)) * u_gain;

  vec3 prev = texture(u_prev, v_uv).rgb;

  /* charge overflow bleeding into neighbours */
  if(u_bloom > 0.001){
    vec3 spill = vec3(0.0);
    for(int i = 1; i <= 3; i++){
      float d = float(i) * 1.6;
      spill += max(vec3(0.0), texture(u_prev, v_uv + vec2( d, 0.0) / u_res).rgb - 1.0);
      spill += max(vec3(0.0), texture(u_prev, v_uv + vec2(-d, 0.0) / u_res).rgb - 1.0);
      spill += max(vec3(0.0), texture(u_prev, v_uv + vec2(0.0,  d) / u_res).rgb - 1.0);
      spill += max(vec3(0.0), texture(u_prev, v_uv + vec2(0.0, -d) / u_res).rgb - 1.0);
    }
    light += spill * u_bloom * 0.09;
  }

  /* Target lag. Retention is per-channel and rises with charge, so bright
     highlights trail further than the rest of the picture. */
  vec3 tau = vec3(0.055, 0.030, 0.022) * (u_lag * 4.0 + 0.001);
  tau *= 1.0 + clamp(prev, 0.0, 3.0) * 0.55;
  vec3 k = exp(-vec3(u_dt) / max(tau, vec3(1e-5)));
  vec3 charge = light + (prev - light) * k;

  /* Amplifier and dark-current noise sit at a fixed level, so they read as a
     bigger fraction of the signal the darker the picture is: the shadows crawl
     while the highlights look clean. Reseeded every field so it is never a
     frozen dither. */
  float sig = dot(charge, vec3(0.30, 0.59, 0.11));
  float shadow = 0.35 + (1.0 - smoothstep(0.0, 0.42, sig)) * 1.9;
  vec3 grain = vec3(hash21(v_uv * 913.0 + u_noiseSeed * 51.0),
                    hash21(v_uv * 731.0 + u_noiseSeed * 83.0),
                    hash21(v_uv * 517.0 + u_noiseSeed * 29.0)) - 0.5;
  charge += u_dark * grain * 0.05 * shadow;

  fragColor = vec4(max(charge, vec3(0.0)), 1.0);
}`;

/* ============================================================================
   STAGE 2 - SCAN AND ENCODE
   The reading beam sweeps the target. Every sample of the output signal is a
   different instant in time, so this is where interlace, scan skew and the
   line/field structure physically come from - not from a filter applied after.

   Output: .r = baseband luma with sync and blanking (IRE-ish, -0.3 = sync tip)
           .g = chroma modulated onto the subcarrier (QAM, PAL V-switched)
           .b = 1.0 while the beam is on active picture
           .a = local subcarrier phase, kept for the burst reference
   ============================================================================ */
SIG.ENCODE = `#version 300 es
precision highp float;
out vec4 fragColor;

uniform sampler2D u_sensorA;   // most recent target read
uniform sampler2D u_sensorB;   // one tick older
uniform float u_blend;         // where we are between the two reads
uniform float u_firstActive;
uniform float u_activeLines;
uniform float u_gammaEnc;
uniform float u_chromaLP;      // encoder U/V bandwidth
uniform float u_setup;         // pedestal
uniform float u_vsyncOK;       // 1.0 = vertical sync present
uniform sampler2D u_osd;       // character generator output
uniform float u_osdOn;

${SIG.COMMON}

vec3 readTarget(vec2 uv, float bl){
  /* Each scanline is read at its own instant: the beam needs the whole field
     to get from the top of the target to the bottom. Interpolating between the
     two most recent target states by how far down the field we are makes
     movement shear exactly as it does on a real scan. */
  vec3 a = texture(u_sensorA, uv).rgb;
  vec3 b = texture(u_sensorB, uv).rgb;
  return mix(b, a, clamp(bl, 0.0, 1.0));
}

void main(){
  ivec2 p = sampleCoord();
  float n = float(p.x);
  float line = float(p.y);

  float syncEnd  = u_hlayout.z;
  float actStart = u_hlayout.x;
  float actLen   = u_hlayout.y;

  /* ---------------- vertical blanking and field sync ---------------- */
  bool vblank = line < u_firstActive || line >= u_firstActive + u_activeLines;

  float luma = 0.0;
  float chroma = 0.0;
  float onPicture = 0.0;
  float ph = scPhase(line, n, u_fieldIdx);

  /* how far into the field the beam has travelled by the time it reaches here */
  float bl = (line + n / u_sig.x) / u_sig.y * u_blend;

  if(!vblank){
    /* which picture row this line lands on - interlaced, field offset */
    float k = line - u_firstActive;
    float py = (k * 2.0 + u_field) / (u_activeLines * 2.0);

    if(n >= actStart && n < actStart + actLen){
      float px = (n - actStart) / actLen;
      vec2 uv = vec2(px, py);

      vec3 lin = readTarget(uv, bl);

      /* camera transfer characteristic: the tube is driven through a ~0.45
         gamma so that a CRT's ~2.2 law puts it back */
      vec3 e = pow(clamp(lin, 0.0, 4.0), vec3(u_gammaEnc));
      /* white clip / knee */
      e = mix(e, 1.0 + (e - 1.0) * 0.25, step(1.0, e));

      float Y = dot(e, vec3(0.299, 0.587, 0.114));

      /* U and V are band limited before modulation. Sample the target with a
         wide horizontal kernel to do it in the place it actually happens. */
      vec3 cAcc = vec3(0.0);
      float wsum = 0.0;
      for(int i = -4; i <= 4; i++){
        float o = float(i) * u_chromaLP / actLen;
        vec3 s = pow(clamp(readTarget(vec2(clamp(px + o, 0.0, 1.0), py), bl), 0.0, 4.0), vec3(u_gammaEnc));
        float w = 1.0 - abs(float(i)) / 5.0;
        cAcc += s * w; wsum += w;
      }
      cAcc /= wsum;
      float Yc = dot(cAcc, vec3(0.299, 0.587, 0.114));
      float U = 0.492 * (cAcc.b - Yc);
      float V = 0.877 * (cAcc.r - Yc);

      luma = u_setup + Y * (1.0 - u_setup);
      chroma = U * sin(TAU * ph) + V * cos(TAU * ph) * vSwitch(line, u_fieldIdx);
      onPicture = 1.0;

      /* Character generator. The viewfinder CG keys its output straight into
         the video here, before the tape, exactly as a camcorder burns in its
         datestamp. It writes luma only and no chroma, so from this point it is
         indistinguishable from picture: it gets FM-modulated, band limited,
         taped, and torn by the same faults, and the receiver's Y/C separator
         later throws colour fringes onto its sharp edges all by itself. */
      if(u_osdOn > 0.5){
        vec4 o = texture(u_osd, vec2(px, py));
        if(o.a > 0.003){
          luma = mix(luma, o.r * (1.0 - u_setup) + u_setup, o.a);
          chroma *= 1.0 - o.a;      // the CG overwrites colour with white
        }
      }
    }
  }

  /* ---------------- sync and burst insertion ----------------
     Line layout: sync | back porch | active picture | front porch */
  if(n >= actStart + actLen){        // front porch
    luma = 0.0; chroma = 0.0; onPicture = 0.0;
  }
  if(n < syncEnd){                   // horizontal sync pulse
    luma = -0.30;                    // sync tip
    chroma = 0.0; onPicture = 0.0;
  }

  /* vertical sync: broad pulses at the head of the field. Dropping u_vsyncOK
     removes them, and the receiver then genuinely cannot find the field. */
  if(line < 3.0){
    float broad = (mod(n, u_sig.x * 0.5) < u_sig.x * 0.5 - syncEnd) ? -0.30 : 0.0;
    luma = mix(0.0, broad, u_vsyncOK);
    chroma = 0.0; onPicture = 0.0;
  } else if(line < 6.0){
    luma = (mod(n, u_sig.x * 0.5) < syncEnd * 0.5) ? -0.30 : 0.0;
    chroma = 0.0; onPicture = 0.0;
  }

  /* colour burst on the back porch: 10 cycles at +-135 degrees from +U */
  if(!vblank && n >= u_burst.x && n < u_burst.x + u_burst.y && line >= 6.0){
    float sw = vSwitch(line, u_fieldIdx);
    float bu = -0.3 * 0.7071;
    float bv =  0.3 * 0.7071 * sw;
    chroma = bu * sin(TAU * ph) + bv * cos(TAU * ph);
  }

  fragColor = vec4(luma, chroma, onPicture, ph);
}`;

/* ============================================================================
   STAGE 3 - PRE-EMPHASIS
   VHS boosts the high frequencies before modulating, then cuts them again on
   replay. The boost is deliberately more than the cut can undo cleanly, and
   the residue is the overshoot that outlines every hard edge on a VHS tape.
   The non-linear "dark and white clip" stops the boosted overshoot from
   over-deviating the carrier.
   ============================================================================ */
SIG.PREEMPH = `#version 300 es
precision highp float;
out vec4 fragColor;
uniform sampler2D u_enc;
uniform float u_amount;
uniform float u_clip;
${SIG.COMMON}

float fetch(int x, int y){
  return texelFetch(u_enc, ivec2(clamp(x, 0, int(u_sig.x) - 1), y), 0).r;
}

void main(){
  ivec2 p = sampleCoord();
  float y = fetch(p.x, p.y);

  /* first-order HF shelf: y + a*(y - lowpass(y)) */
  float lp = 0.0;
  lp += fetch(p.x - 3, p.y) * 0.06;
  lp += fetch(p.x - 2, p.y) * 0.16;
  lp += fetch(p.x - 1, p.y) * 0.25;
  lp += y                    * 0.26;
  lp += fetch(p.x + 1, p.y) * 0.15;
  lp += fetch(p.x + 2, p.y) * 0.08;
  lp += fetch(p.x + 3, p.y) * 0.04;

  float hf = y - lp;
  float boosted = y + hf * u_amount * 3.0;

  /* white / dark clip on the emphasised overshoot only */
  float over = boosted - y;
  float lim = u_clip;
  over = clamp(over, -lim, lim);
  fragColor = vec4(y + over, 0.0, 0.0, 1.0);
}`;

/* ============================================================================
   STAGE 4 - PHASE INTEGRAL
   Instantaneous frequency has to be integrated to get phase before anything
   can be modulated. Hillis-Steele inclusive scan along each line; the constant
   carrier term is analytic and is added later, so only the small deviation
   term accumulates here and float32 holds it comfortably.
   ============================================================================ */
SIG.SCAN_SEED = `#version 300 es
precision highp float;
out vec4 fragColor;
uniform sampler2D u_pre;
uniform float u_dev;        // peak deviation / fs, in turns per sample
${SIG.COMMON}
void main(){
  ivec2 p = sampleCoord();
  float y = texelFetch(u_pre, p, 0).r;
  /* map sync tip..peak white onto the deviation range */
  float norm = clamp((y + 0.3) / 1.3, -0.2, 1.25);
  fragColor = vec4(norm * u_dev, 0.0, 0.0, 1.0);
}`;

SIG.SCAN_STEP = `#version 300 es
precision highp float;
out vec4 fragColor;
uniform sampler2D u_src;
uniform int u_step;
${SIG.COMMON}
void main(){
  ivec2 p = sampleCoord();
  float a = texelFetch(u_src, p, 0).r;
  int q = p.x - u_step;
  float b = q >= 0 ? texelFetch(u_src, ivec2(q, p.y), 0).r : 0.0;
  fragColor = vec4(a + b, 0.0, 0.0, 1.0);
}`;

/* ============================================================================
   STAGE 5 - MODULATOR, RECORD HEAD, TAPE, REPLAY HEAD
   The carrier is generated from the accumulated phase, then put through what
   the magnetics actually do to it: a bandpass with a low-frequency
   differentiating slope (the head reads dPhi/dt), gap loss at the top end,
   additive noise from the particle distribution, and multiplicative loss of
   contact where the oxide has shed.
   ============================================================================ */
SIG.RECORD = `#version 300 es
precision highp float;
out vec4 fragColor;

uniform sampler2D u_phase;
uniform sampler2D u_jitter;  // transport timing error, one texel per line
uniform float u_carrier;     // fmSync / fs, turns per sample
uniform float u_headBP[25];  // record+replay channel response
uniform float u_noise;
uniform float u_dropout;
uniform float u_wear;
uniform float u_wearScroll;
uniform float u_contact;     // head-to-tape contact quality
uniform float u_clogY;
uniform float u_clog;
uniform float u_azimuth;     // adjacent-track crosstalk rejection
uniform float u_headSwitch;  // the moment the drum swaps heads
uniform float u_dropoutDrift; // tape creep: makes dropouts persist and drift, not flicker

${SIG.COMMON}

float devAt(int x, int y){
  return texelFetch(u_phase, ivec2(clamp(x, 0, int(u_sig.x) - 1),
                                   clamp(y, 0, int(u_sig.y) - 1)), 0).r;
}

/* The tape does not arrive at the head on schedule. Reading at a fractional
   sample offset is the whole of timebase error: it displaces sync, picture and
   burst together, which is what makes the sync separator downstream find the
   line in the wrong place instead of us simply drawing it there. */
float rfAt(float xf, int y){
  int i = int(floor(xf));
  float f = xf - float(i);
  float dev = mix(devAt(i, y), devAt(i + 1, y), f);
  return cos(TAU * fract(u_carrier * xf + dev));
}

void main(){
  ivec2 p = sampleCoord();
  float line = float(p.y);
  float jit = texelFetch(u_jitter, ivec2(p.y, 0), 0).r;

  /* ---- channel response of head + tape + head ---- */
  float rf = 0.0;
  for(int i = 0; i < 25; i++){
    rf += u_headBP[i] * rfAt(float(p.x + i - 12) + jit, p.y);
  }

  /* ---- envelope: how much RF actually came back off the tape ---- */
  float env = 1.0;

  /* oxide shedding. Worn regions scroll past with the reel; where the coating
     has gone, the head reads nothing at all. */
  float wearField = fbm(vec2(float(p.x) / u_sig.x * 3.0, line * 0.06 + u_wearScroll));
  float shed = smoothstep(0.62, 0.95, wearField) * u_wear;
  env *= 1.0 - shed * 0.9;

  /* Discrete dropouts: a flake of shed oxide, or a speck of dirt, lifts the
     tape off the head for a few microseconds. It is a PHYSICAL mark at a fixed
     spot on the tape, so it sits on the same line and drifts slowly upward as
     the tape creeps past the head over several fields - it does NOT re-roll
     every field. Seeding by absolute tape-line (screen line + slow drift), not
     by the per-field noise seed, is what keeps it from flickering as snow. */
  float band = floor(line + u_dropoutDrift);
  float chance = hash11(band * 7.13);
  if(chance < u_dropout * 0.10){
    float x0 = hash11(band * 3.71 + 5.0) * u_sig.x;
    float len = (0.01 + hash11(band * 11.3) * 0.10) * u_sig.x * (0.5 + u_dropout);
    float d = float(p.x) - x0;
    if(d > 0.0 && d < len) env *= 0.02;
  }

  /* head clog: oxide packed into the gap, one head only, so it appears on
     alternate fields */
  float clogD = abs(line / u_sig.y - u_clogY);
  env *= 1.0 - smoothstep(0.045, 0.0, clogD) * u_clog * 0.95;

  /* imperfect head-to-tape contact modulates the envelope continuously */
  env *= 1.0 - (1.0 - u_contact) * 0.5 * (0.5 + 0.5 * sin(line * 2.1 + u_wearScroll * 9.0));

  /* Head switching. Neither head is on the tape for the moment the drum hands
     over, so the RF simply stops for the last few lines of the field. Those
     lines are below the bottom of the picture on a correctly set up TV, which
     is why you only see the torn band when the vertical hold is off or the
     picture is overscanned less than it should be. */
  float fromEnd = u_sig.y - line;
  if(fromEnd < 7.0){
    env *= 1.0 - u_headSwitch * (1.0 - fromEnd / 7.0) * 0.98;
  }

  rf *= env;

  /* particle noise: the tape's own magnetic grain, independent of signal */
  rf += gauss(vec2(float(p.x) + u_noiseSeed * 371.0, line * 3.1 + u_noiseSeed * 7.0)) * u_noise * 0.11;

  /* crosstalk from the neighbouring track. Azimuth recording rejects most of
     it, and the rejection is worse at low frequencies. */
  if(u_azimuth < 0.999){
    float adj = rfAt(float(p.x + 7) + jit, p.y + 1) + rfAt(float(p.x - 7) + jit, p.y - 1);
    rf += adj * (1.0 - u_azimuth) * 0.06;
  }

  fragColor = vec4(rf, env, 0.0, 1.0);
}`;

/* ============================================================================
   STAGE 6 - LIMITER AND DISCRIMINATOR
   FM is decoded by throwing away amplitude entirely (the limiter) and then
   measuring how far the phase moved between adjacent samples. Because the
   limiter has no amplitude information left, a dropout does not darken the
   picture: it makes the demodulator output noise. That is why VHS dropouts
   are bright hash rather than black gaps.
   ============================================================================ */
SIG.DEMOD = `#version 300 es
precision highp float;
out vec4 fragColor;

uniform sampler2D u_rf;
uniform float u_carrier;
uniform float u_dev;
uniform float u_lp[15];      // post-detector low pass
uniform float u_limiter;

${SIG.COMMON}

float rfAt(int x, int y){
  return texelFetch(u_rf, ivec2(clamp(x, 0, int(u_sig.x) - 1), y), 0).r;
}

void main(){
  ivec2 p = sampleCoord();

  /* The limiter is an amplitude-blind stage: it normalises whatever comes off
     the head to full swing. Measuring the local RMS is how it finds the level,
     and it is why a dropout does not go dark — with no carrier left there is
     only noise to normalise, and the noise comes up at full scale. */
  /* RMS over 11 samples, which is close to two whole carrier cycles at this
     sample rate, so the estimate does not breathe with the carrier phase. */
  float rms = 0.0;
  for(int i = -5; i <= 5; i++){
    float v = rfAt(p.x + i, p.y);
    rms += v * v;
  }
  rms = sqrt(rms / 11.0);

  /* Normalise to unit amplitude rather than clipping to a square. Clipping is
     what the real limiter does, but a squared-up carrier only carries its
     frequency in its zero crossings, and at 24 MHz there are barely five
     samples per cycle to find them in - the recovered luma would quantise to a
     handful of levels. Normalising discards amplitude just as completely and
     leaves the phase intact for the discriminator to measure properly. */
  /* The carrier must come out of this at unit amplitude and nothing else, or
     the detector characteristic below stops being the inverse of the
     modulator. u_limiter is the level the stage gives up at: a good limiter
     keeps normalising down into the noise, a tired one lets the picture go
     dark instead of going to hash. */
  float floorLvl = mix(6.0e-2, 2.0e-3, clamp(u_limiter, 0.0, 1.0));
  float scale = 1.0 / max(floorLvl, rms * 1.41421356);

  /* delay-line discriminator: s[n] * s[n-1] low-passed gives cos(2*pi*f/fs) */
  float prod = 0.0;
  for(int i = 0; i < 15; i++){
    int x = p.x + i - 7;
    float a = clamp(rfAt(x, p.y)     * scale, -3.0, 3.0);
    float b = clamp(rfAt(x - 1, p.y) * scale, -3.0, 3.0);
    prod += u_lp[i] * a * b;
  }

  /* invert the detector characteristic exactly rather than approximating it */
  float c = clamp(prod * 2.0, -0.999, 0.999);
  float fOverFs = acos(c) / TAU;

  /* frequency back to video level */
  float norm = (fOverFs - u_carrier) / u_dev;
  float y = norm * 1.3 - 0.3;

  float env = texelFetch(u_rf, p, 0).g;
  fragColor = vec4(y, env, 0.0, 1.0);
}`;

/* ============================================================================
   STAGE 7 - DE-EMPHASIS AND DROPOUT COMPENSATION
   The de-emphasis network is the inverse of the pre-emphasis, but it cannot
   undo the clipping that happened in between, so edges keep their overshoot.
   The dropout compensator is a one-line delay: when the RF envelope collapses
   the machine replays the previous line instead, which is why dropouts look
   like short horizontal smears of slightly stale picture.
   ============================================================================ */
SIG.DEEMPH = `#version 300 es
precision highp float;
out vec4 fragColor;

uniform sampler2D u_dem;
uniform sampler2D u_prevField;   // for the 1H delay across field boundaries
uniform float u_amount;
uniform float u_doc;             // dropout compensator enabled
uniform float u_noise;
uniform float u_streak;          // highlight bloom trailing the scan

${SIG.COMMON}

vec2 fetch(int x, int y){
  return texelFetch(u_dem, ivec2(clamp(x, 0, int(u_sig.x) - 1),
                                 clamp(y, 0, int(u_sig.y) - 1)), 0).rg;
}

void main(){
  ivec2 p = sampleCoord();
  vec2 s = fetch(p.x, p.y);
  float y = s.r;
  float env = s.g;

  /* de-emphasis: cut back the HF that pre-emphasis lifted */
  float lp = 0.0;
  lp += fetch(p.x - 3, p.y).r * 0.06;
  lp += fetch(p.x - 2, p.y).r * 0.16;
  lp += fetch(p.x - 1, p.y).r * 0.25;
  lp += y * 0.26;
  lp += fetch(p.x + 1, p.y).r * 0.15;
  lp += fetch(p.x + 2, p.y).r * 0.08;
  lp += fetch(p.x + 3, p.y).r * 0.04;
  float deemph = mix(y, lp, clamp(u_amount, 0.0, 1.0));

  /* FM noise is triangular with frequency and rides on the recovered signal;
     it is worst where the carrier deviation is lowest, i.e. in the blacks */
  float lvl = clamp(deemph, 0.0, 1.0);
  float n = gauss(vec2(float(p.x) * 1.7 + u_noiseSeed * 213.0, float(p.y) + u_noiseSeed * 3.0));
  deemph += n * u_noise * 0.055 * mix(1.7, 0.5, lvl);

  /* Highlight streaking. A very bright object overdeviates the carrier and the
     video amplifier cannot slew back down fast enough as the beam leaves it, so
     a bright tail drags to the right, along the scan, out of every hot edge.
     This is the classic tape smear behind a ceiling light or a window. */
  if(u_streak > 0.001){
    float tail = 0.0;
    for(int i = 1; i <= 18; i++){
      float src = fetch(p.x - i * 2, p.y).r;
      tail = max(tail, max(0.0, src - 0.72) * exp(-float(i) / 9.0));
    }
    deemph += tail * u_streak * 1.4;
  }

  /* dropout compensation from the line above */
  float bad = 1.0 - smoothstep(0.06, 0.30, env);
  if(u_doc > 0.5 && bad > 0.01){
    float above = fetch(p.x, p.y - 1).r;
    deemph = mix(deemph, above, bad * 0.92);
  }

  fragColor = vec4(deemph, env, 0.0, 1.0);
}`;

/* ============================================================================
   STAGE 8 - COLOUR UNDER
   The chroma never gets FM treatment. It is heterodyned down to 627 kHz, sat
   underneath the luma FM spectrum on the same track, and comes back up on
   replay. The recorded bandwidth is about +-500 kHz, which is where the whole
   of VHS's colour smear comes from: roughly 40 lines of colour resolution
   against 240 for luma.

   The down/up conversion uses a local oscillator that carries the transport's
   timing error, so any speed instability lands directly on the subcarrier
   phase. PAL's line-alternating V axis then converts that phase error into a
   saturation error instead of a hue error, which is exactly the difference
   between a wobbly PAL tape and a wobbly NTSC one.
   ============================================================================ */
SIG.CHROMA = `#version 300 es
precision highp float;
out vec4 fragColor;

uniform sampler2D u_enc;      // encoder output (.g = chroma at fsc)
uniform sampler2D u_jitter;   // per-line transport timing error
uniform float u_under;        // fUnder / fs
uniform float u_scPerSample;  // fsc / fs
uniform float u_bwLo[21];     // the +-500 kHz record filter
uniform float u_noise;
uniform float u_crosstalk;
uniform float u_level;

${SIG.COMMON}

void main(){
  ivec2 p = sampleCoord();
  float line = float(p.y);

  /* timing error of the transport at this point on the line */
  float jit = texelFetch(u_jitter, ivec2(p.y, 0), 0).r;

  /* --- heterodyne down: multiply by an LO at (fsc + fUnder) and keep the
         difference term, then band limit hard --- */
  float acc = 0.0;
  for(int i = 0; i < 21; i++){
    int x = clamp(p.x + i - 10, 0, int(u_sig.x) - 1);
    float c = texelFetch(u_enc, ivec2(x, p.y), 0).g;
    float t = float(x) + jit;
    float loPh = fract((u_scPerSample + u_under) * t + scPhase(line, 0.0, u_fieldIdx));
    acc += u_bwLo[i] * c * cos(TAU * loPh) * 2.0;
  }
  float under = acc * u_level;

  /* tape noise on the direct-recorded chroma: coarse, blotchy, and nothing
     like the fine FM hash on the luma */
  under += (fbm(vec2(float(p.x) * 0.06 + u_noiseSeed, line * 0.5 + u_noiseSeed * 5.0)) - 0.5) * u_noise * 0.25;

  /* leakage from the adjacent track, only partly rejected by azimuth */
  if(u_crosstalk > 0.001){
    int yp = clamp(p.y - 1, 0, int(u_sig.y) - 1);
    float adj = texelFetch(u_enc, ivec2(p.x, yp), 0).g;
    under += adj * u_crosstalk * 0.10;
  }

  /* --- heterodyne back up to fsc for the composite output --- */
  float t2 = float(p.x) + jit;
  float loPh2 = fract((u_scPerSample + u_under) * t2 + scPhase(line, 0.0, u_fieldIdx));
  float back = under * cos(TAU * loPh2) * 2.0;

  fragColor = vec4(back, under, 0.0, 1.0);
}`;

/* ============================================================================
   STAGE 9 - COMPOSITE OUT
   Luma and chroma are added back onto one wire. They now overlap in frequency,
   and every artefact that follows from that overlap - dot crawl, cross colour
   on fine detail - appears here for free because the signals really are summed.
   ============================================================================ */
SIG.COMPOSITE = `#version 300 es
precision highp float;
out vec4 fragColor;
uniform sampler2D u_luma;
uniform sampler2D u_chroma;
uniform sampler2D u_enc;
uniform float u_cLevel;
uniform float u_lp[21];     // luma output filter, ~3 MHz
uniform float u_cbp[21];    // chroma output bandpass around the subcarrier
${SIG.COMMON}
void main(){
  ivec2 p = sampleCoord();

  float y = 0.0;
  for(int i = 0; i < 21; i++){
    int x = clamp(p.x + i - 10, 0, int(u_sig.x) - 1);
    y += u_lp[i] * texelFetch(u_luma, ivec2(x, p.y), 0).r;
  }

  /* The up-converter leaves a sum product at fsc + 2*fUnder as well as the
     wanted difference at fsc. Without the machine's own chroma output filter
     that spur sails past the receiver's subcarrier trap and lands in the luma. */
  float c = 0.0;
  for(int i = 0; i < 21; i++){
    int x = clamp(p.x + i - 10, 0, int(u_sig.x) - 1);
    c += u_cbp[i] * texelFetch(u_chroma, ivec2(x, p.y), 0).r;
  }
  c *= u_cLevel;
  float env = texelFetch(u_luma, p, 0).g;
  float onPicture = texelFetch(u_enc, p, 0).b;

  fragColor = vec4(y + c, env, onPicture, y);
}`;

/* ============================================================================
   STAGE 10 - SYNC SEPARATOR
   The receiver has no idea where the lines are: it has to find them. It slices
   the composite below blanking and looks for the sync edge. When the tape's
   timebase wanders, the edge moves, and the picture moves with it. The
   flywheel (a real AFC loop) smooths the correction, which is why the top of
   a VHS picture bends instead of every line jumping independently.

   One texel per line: .r = detected sync position, .g = confidence.
   ============================================================================ */
SIG.SYNC = `#version 300 es
precision highp float;
out vec4 fragColor;
uniform sampler2D u_cmp;
uniform sampler2D u_prevSync;
uniform float u_flywheel;
uniform float u_slice;
${SIG.COMMON}
void main(){
  int line = int(gl_FragCoord.x);
  if(line >= int(u_sig.y)){ fragColor = vec4(0.0); return; }

  /* hunt for the falling edge through sync within a window */
  float found = -1.0;
  float conf = 0.0;
  for(int i = 0; i < 96; i++){
    int x = i * 2;
    float v = texelFetch(u_cmp, ivec2(x, line), 0).r;
    if(v < u_slice && found < 0.0){
      found = float(x);
      conf = clamp((u_slice - v) * 6.0, 0.0, 1.0);
    }
  }
  if(found < 0.0){ found = 0.0; conf = 0.0; }

  /* AFC flywheel: the line oscillator is pulled towards the measured edge but
     cannot follow it instantly */
  float prev = texelFetch(u_prevSync, ivec2(line, 0), 0).r;
  float pulled = mix(found, prev, clamp(u_flywheel, 0.0, 0.99));

  fragColor = vec4(pulled, conf, found, 1.0);
}`;

/* ============================================================================
   STAGE 11 - DECODER
   Y/C separation, then quadrature demodulation against a subcarrier
   regenerated from the burst, then the PAL delay line which averages this line
   with the last to cancel differential phase. Mismatch the delay line and you
   get Hanover bars, which is the correct failure mode and not a decoration.
   ============================================================================ */
SIG.DECODE = `#version 300 es
precision highp float;
out vec4 fragColor;

uniform sampler2D u_cmp;
uniform sampler2D u_sync;
uniform float u_comb;         // 0 = notch filter, 1 = line comb
uniform float u_chromaGain;
uniform float u_notch[31];
uniform float u_cLP[15];
uniform float u_hue;
uniform float u_delayLine;    // PAL delay line accuracy

${SIG.COMMON}

float cmp(int x, int y){
  return texelFetch(u_cmp, ivec2(clamp(x, 0, int(u_sig.x) - 1),
                                 clamp(y, 0, int(u_sig.y) - 1)), 0).r;
}

/* Quadrature demodulation against the regenerated subcarrier. In notch mode
   the whole composite goes into the multiplier and the post-detector low pass
   does the separating - which is why luma detail near the subcarrier comes out
   as cross colour. */
vec2 demodLine(int x, int y){
  float u = 0.0, v = 0.0;
  for(int i = 0; i < 15; i++){
    int xx = x + i - 7;
    float ph = scPhase(float(y), float(xx), u_fieldIdx) + u_hue;
    float tot = cmp(xx, y);
        /* NTSC puts the subcarrier in antiphase on adjacent lines, so a 1H comb
       cancels it. PAL's V-switch breaks that: the phase only repeats two lines
       away, so a PAL comb has to reach across 2H. */
    int cs = u_pal > 0.5 ? 2 : 1;
    float combLuma = (cmp(xx, y - cs) + cmp(xx, y + cs)) * 0.5;
    float c = mix(tot, tot - combLuma, u_comb);
    u += u_cLP[i] * c * sin(TAU * ph) * 2.0;
    v += u_cLP[i] * c * cos(TAU * ph) * 2.0;
  }
  return vec2(u, v);
}

void main(){
  ivec2 p = sampleCoord();

  /* ---- Y / C separation ---- */
  int cspan = u_pal > 0.5 ? 2 : 1;
  float total = cmp(p.x, p.y);
  float lumaComb = (cmp(p.x, p.y - cspan) + cmp(p.x, p.y + cspan)) * 0.5;

  /* A real subcarrier trap is a deep, narrow analogue notch. A short FIR is a
     shallow one, and everything it fails to reject turns up in the luma as
     cross-luminance, so this one is long enough to actually trap. */
  float lumaNotch = 0.0;
  for(int i = 0; i < 31; i++) lumaNotch += u_notch[i] * cmp(p.x + i - 15, p.y);

  /* The comb only works where the subcarrier is in antiphase line to line.
     Where it is not - on vertical colour transitions - it fails and leaves
     hanging dots, exactly like the real thing. */
  float Y = mix(lumaNotch, (total + lumaComb) * 0.5, u_comb);
  float C = mix(total - lumaNotch, (total - lumaComb), u_comb);

  vec2 uv0 = demodLine(p.x, p.y);

  /* ---- PAL delay line ----
     This line is averaged with the last one. Because V was transmitted with
     its sign flipped between them, any phase error picked up on the way rotates
     the two in opposite directions and cancels in the sum, leaving a saturation
     error instead of a hue error. Detune the delay line and the cancellation
     fails on alternate lines: Hanover bars. */
  vec2 uvOut = uv0;
  if(u_pal > 0.5){
    vec2 uv1 = demodLine(p.x, p.y - 1);
    float sw  = vSwitch(float(p.y), u_fieldIdx);
    float swP = vSwitch(float(p.y - 1), u_fieldIdx);
    vec2 aligned = vec2(uv1.x, uv1.y * sw * swP);
    uvOut = mix(uv0, (uv0 + aligned) * 0.5, u_delayLine);
    uvOut.y *= sw;
  }

  fragColor = vec4(Y, uvOut * u_chromaGain, C);
}`;

/* ============================================================================
   STAGE 12 - CRT
   The beam lands where the sync separator says the line starts, so timebase
   error becomes real geometric displacement. Only the lines of the current
   field are painted; the rest is the phosphor of the previous field still
   glowing, which is where interlace flicker and line twitter come from.
   ============================================================================ */
SIG.CRT = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_yuv;
uniform sampler2D u_sync;
uniform sampler2D u_prevFrame;
uniform vec2  u_out;             // output resolution
uniform float u_firstActive;
uniform float u_activeLines;
uniform float u_persist;         // phosphor decay
uniform float u_beam;            // beam spot height in scanlines
uniform float u_bright;
uniform float u_contrast;
uniform float u_gammaDisp;
uniform float u_roll;            // vertical hold error, in lines
uniform float u_hOffset;
uniform float u_ultraviolet;     // UltraView module
uniform float u_interlace;       // 1 = interlaced weave, 0 = progressive

${SIG.COMMON}

vec3 yuv2rgb(vec3 yuv){
  float Y = yuv.x, U = yuv.y, V = yuv.z;
  return vec3(
    Y + 1.140 * V,
    Y - 0.395 * U - 0.581 * V,
    Y + 2.032 * U);
}

void main(){
  /* The screen is 2*activeLines display lines tall. Which one is the beam on? */
  float row = v_uv.y * (u_activeLines * 2.0) + u_roll * 2.0;
  row = mod(row, u_activeLines * 2.0);

  /* Interlace: even display lines are one field, odd lines the other. Only the
     lines of the field being scanned right now are written; the other set is
     the previous field's phosphor still glowing. Because the two fields were
     scanned a field-time apart, a moving edge lands at a different place on
     line n than on line n+1 - that offset between alternate lines is combing,
     and it falls straight out of the weave rather than being drawn on. */
  float fieldOfRow = mod(floor(row), 2.0);
  float k = floor(row * 0.5);
  float sigLine = k + u_firstActive;
  float own = abs(fieldOfRow - u_field) < 0.5 ? 1.0 : 0.0;

  vec3 prev = texture(u_prevFrame, v_uv).rgb;

  /* the line starts where the receiver found sync, not where we wish it were */
  float syncPos = texelFetch(u_sync, ivec2(int(sigLine), 0), 0).r;
  float actStart = u_hlayout.x + syncPos + u_hOffset;
  float xs = actStart + v_uv.x * u_hlayout.y;

  /* the beam has finite height: it lights a little more than one line */
  vec3 acc = vec3(0.0);
  float wsum = 0.0;
  for(int i = -1; i <= 1; i++){
    float ln = sigLine + float(i);
    float d = float(i) / max(0.35, u_beam);
    float w = exp(-d * d * 2.0);
    vec3 yuv = texture(u_yuv, vec2(xs / u_sig.x, (ln + 0.5) / u_sig.y)).rgb;
    acc += yuv * w;
    wsum += w;
  }
  vec3 yuv = acc / wsum;

  vec3 rgb = yuv2rgb(vec3(yuv.x * u_contrast, yuv.yz));
  rgb = max(rgb, vec3(0.0));
  rgb = pow(rgb, vec3(u_gammaDisp)) * u_bright;

  /* UltraView: the module swaps the tube for a UV-sensitive one. Everything
     collapses to a purple monochrome and only the short-wavelength returns
     come back bright. */
  if(u_ultraviolet > 0.001){
    float lum = dot(rgb, vec3(0.30, 0.59, 0.11));
    float uvResp = clamp(rgb.b * 1.5 - lum * 0.35, 0.0, 2.0);
    vec3 uvCol = vec3(0.42, 0.16, 0.85) * (0.16 + lum * 0.35)
               + vec3(0.72, 0.88, 1.0) * uvResp * 1.25;
    rgb = mix(rgb, uvCol, u_ultraviolet);
  }

  /* fresh phosphor excitation adds to whatever is still glowing */
  vec3 fresh = max(rgb, prev * u_persist * 0.72);

  /* Off-field lines: in interlaced mode they are not re-scanned this field, so
     they show the decaying previous field. In progressive mode every line is
     scanned every field, so there is no weave and no combing. */
  vec3 outCol = mix(fresh, mix(fresh, prev * u_persist, u_interlace), 1.0 - own);
  fragColor = vec4(outCol, 1.0);
}`;

/* ============================================================================
   STAGE 13 - GLASS
   The front of the tube and the room it is in: beam misconvergence, the shadow
   mask, the curvature of the glass and the halation inside it. Nothing here is
   mathematically uniform - the mask and the raster both carry cell-to-cell and
   line-to-line variation, and both wash out where the beam runs hot. The OSD is
   not composited here: it was keyed into the video back at the encoder, so by
   now it is just part of the picture.
   ============================================================================ */
SIG.GLASS = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_frame;
uniform sampler2D u_bloom;
uniform vec2  u_res;
uniform float u_curve;
uniform float u_mask;
uniform float u_scan;
uniform float u_bloomAmt;
uniform float u_vig;
uniform float u_dpr;
uniform float u_lines;
uniform float u_flash;
uniform float u_ultraviolet;
uniform float u_converge;   // beam misconvergence, grows toward the edges

${SIG.COMMON}

vec2 warp(vec2 uv){
  uv = uv * 2.0 - 1.0;
  vec2 off = abs(uv.yx) / vec2(5.5, 4.5);
  uv += uv * off * off * u_curve;
  return uv * 0.5 + 0.5;
}

void main(){
  vec2 uv = warp(v_uv);
  if(uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0){
    fragColor = vec4(0.0, 0.0, 0.0, 1.0); return;
  }

  /* Misconvergence: the three electron beams do not land on exactly the same
     spot, and the error grows with deflection, so it is near zero at the centre
     and worst in the corners - a couple of lines of red/blue fringing at the
     edge, not a rainbow. This is a real registration error, not a post CA
     filter, so it also colours the edges of the burned-in OSD. */
  vec2 fromC = uv - 0.5;
  vec2 cak = fromC * dot(fromC, fromC) * u_converge * 0.05;
  vec3 col;
  col.r = texture(u_frame, uv + cak).r;
  col.g = texture(u_frame, uv).g;
  col.b = texture(u_frame, uv - cak).b;

  col += texture(u_bloom, uv).rgb * u_bloomAmt * 0.9;

  /* how bright this spot is decides how much of the fine structure survives:
     a hot beam blooms and swallows its own scanline and the mask around it */
  float lum = dot(col, vec3(0.30, 0.59, 0.11));
  float hot = smoothstep(0.55, 1.05, lum);

  /* Scanlines. The raster is not a perfect comb: line spacing wanders a little
     with the deflection non-linearity, each line carries slightly different
     beam current, and bright lines bloom wide enough to fill the gap. */
  float wob = (vnoise(vec2(v_uv.x * 26.0, floor(uv.y * u_lines))) - 0.5) * 0.16;
  float yl = uv.y * u_lines + wob;
  float sl = 0.5 + 0.5 * cos(yl * TAU);
  float lineGain = 0.82 + 0.18 * vnoise(vec2(floor(yl) * 1.7, 4.3));
  float scanDepth = u_scan * (1.0 - hot * 0.85);
  col *= mix(1.0, (0.5 + 0.5 * (1.0 - sl)) * lineGain, scanDepth);

  /* Aperture / shadow mask, sized in CSS pixels. The cells are not identical:
     phosphor deposition varies cell to cell, the columns stagger slightly, and
     the mask likewise disappears where the beam is hot. */
  float triad = max(3.0, 3.0 * u_dpr);
  float colId = floor(v_uv.x * u_res.x / triad);
  float stagger = (hash11(colId) - 0.5) * 0.25;
  float mx = fract(v_uv.x * u_res.x / triad + stagger);
  vec3 mask = vec3(
    0.5 + 0.5 * cos((mx - 0.1666) * TAU),
    0.5 + 0.5 * cos((mx - 0.5000) * TAU),
    0.5 + 0.5 * cos((mx - 0.8333) * TAU));
  float cellVar = 0.86 + 0.14 * hash21(vec2(colId, floor(v_uv.y * u_res.y / triad)));
  mask *= cellVar;
  float maskAmt = u_mask * (1.0 - hot * 0.8);
  col *= mix(vec3(1.0), mask * 0.42 + 0.74, maskAmt);

  vec2 vd = uv - 0.5;
  col *= clamp(1.0 - dot(vd, vd) * 1.5 * u_vig, 0.0, 1.0);

  /* glass sheen and fixed dust on the front of the tube */
  float sheen = smoothstep(0.9, 0.0, length((v_uv - vec2(0.3, 0.88)) * vec2(1.3, 2.5)));
  col += sheen * (u_ultraviolet > 0.5 ? 0.05 : 0.032);
  col += step(0.9994, hash21(floor(v_uv * u_res * 0.5))) * 0.045;

  /* front-surface grain, reseeded every field so it is never frozen */
  col += (hash21(v_uv * u_res + u_noiseSeed * 97.0) - 0.5) * 0.016;
  col *= u_flash;

  col = clamp(col, 0.0, 1.0);
  fragColor = vec4(max(col, vec3(0.010, 0.010, 0.013)), 1.0);
}`;

/* small utility passes */
SIG.BLIT = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;
uniform sampler2D u_tex;
void main(){ fragColor = texture(u_tex, v_uv); }`;

SIG.THRESH = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;
uniform sampler2D u_tex;
uniform float u_cut;
void main(){
  vec3 c = texture(u_tex, v_uv).rgb;
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  fragColor = vec4(c * smoothstep(u_cut, u_cut + 0.3, l), 1.0);
}`;

SIG.BLUR = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;
uniform sampler2D u_tex;
uniform vec2 u_dir;
void main(){
  vec3 s = texture(u_tex, v_uv).rgb * 0.227027;
  s += (texture(u_tex, v_uv + u_dir * 1.3846).rgb + texture(u_tex, v_uv - u_dir * 1.3846).rgb) * 0.316216;
  s += (texture(u_tex, v_uv + u_dir * 3.2308).rgb + texture(u_tex, v_uv - u_dir * 3.2308).rgb) * 0.070270;
  fragColor = vec4(s, 1.0);
}`;

/* ---------------------------------------------------------------------------
   FIR design helpers. Filters are real windowed-sinc designs computed from the
   system's own frequencies rather than hand-tuned blur kernels.
   --------------------------------------------------------------------------- */
SIG.lowpass = function(n, fc, fs){
  const taps = new Float32Array(n), m = (n - 1) / 2;
  let sum = 0;
  for(let i = 0; i < n; i++){
    const k = i - m;
    const x = 2 * Math.PI * (fc / fs) * k;
    const s = k === 0 ? 2 * (fc / fs) : Math.sin(x) / (Math.PI * k);
    const w = 0.54 - 0.46 * Math.cos(2 * Math.PI * i / (n - 1));  // Hamming
    taps[i] = s * w;
    sum += taps[i];
  }
  for(let i = 0; i < n; i++) taps[i] /= sum;
  return taps;
};

SIG.bandpass = function(n, lo, hi, fs){
  const a = SIG.lowpass(n, hi, fs), b = SIG.lowpass(n, lo, fs);
  const taps = new Float32Array(n);
  for(let i = 0; i < n; i++) taps[i] = a[i] - b[i];
  return taps;
};

SIG.bandstop = function(n, lo, hi, fs){
  const bp = SIG.bandpass(n, lo, hi, fs);
  const taps = new Float32Array(n), m = (n - 1) / 2;
  for(let i = 0; i < n; i++) taps[i] = (i === m ? 1 : 0) - bp[i];
  return taps;
};

/* The replay channel: a differentiating head (rising response) into gap loss
   at the top. Built as a bandpass then tilted, which is what the magnetics
   actually do to the spectrum. */
SIG.headResponse = function(n, lo, hi, fs, tilt){
  const bp = SIG.bandpass(n, lo, hi, fs);
  const taps = new Float32Array(n), m = (n - 1) / 2;
  for(let i = 0; i < n; i++){
    const k = (i - m) / m;
    taps[i] = bp[i] * (1 + tilt * Math.abs(k) * 0.5);
  }
  return taps;
};

