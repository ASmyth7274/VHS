/* CAT-9 — VHS signal chain shaders (WebGL2 / GLSL ES 3.00)
   Pipeline:  source -> TAPE (FM/colour-under) -> DEGRADE (wear/feedback)
              -> BLUR (bloom) -> CRT (monitor + OSD)
*/
const SH = {};

SH.VERT = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main(){
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

/* shared helpers injected into every fragment shader */
SH.COMMON = `
const mat3 RGB2YIQ = mat3(
  0.2990,  0.5959,  0.2115,
  0.5870, -0.2746, -0.5227,
  0.1140, -0.3213,  0.3112);
const mat3 YIQ2RGB = mat3(
  1.0,    1.0,    1.0,
  0.9560,-0.2720,-1.1060,
  0.6190,-0.6470, 1.7030);

float hash11(float p){
  p = fract(p * 0.1031);
  p *= p + 33.33;
  p *= p + p;
  return fract(p);
}
float hash21(vec2 p){
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vnoise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1,0)), f.x),
             mix(hash21(i + vec2(0,1)), hash21(i + vec2(1,1)), f.x), f.y);
}
float fbm(vec2 p){
  float a = 0.5, s = 0.0;
  for(int i = 0; i < 4; i++){ s += a * vnoise(p); p *= 2.02; a *= 0.5; }
  return s;
}
`;

/* ============================================================
   PASS 1 — TAPE
   Time-base error, head switching, luma FM bandwidth + ringing,
   colour-under chroma (heavy horizontal LPF + delay + 2H comb),
   dropouts, FM snow.
   ============================================================ */
SH.TAPE = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_src;
uniform vec2  u_res;        // processing resolution
uniform float u_time;
uniform float u_frame;
uniform float u_srcFlip;    // 1.0 = mirror horizontally (front camera)

uniform float u_lumaBw;     // 0..1  (1 = full bandwidth)
uniform float u_chromaBw;
uniform float u_chromaDly;
uniform float u_sharp;
uniform float u_noise;
uniform float u_sat;
uniform float u_level;
uniform float u_jitter;
uniform float u_headsw;
uniform float u_dropout;
uniform float u_tracking;   // -1..1 manual tracking knob
uniform float u_roll;       // vertical roll offset
uniform float u_fieldLines; // vertical resolution the tape resolves
uniform float u_clog;       // head clog band strength
uniform float u_clogY;
uniform float u_crease;     // tape crease strength
uniform float u_creaseY;
uniform float u_trkBurst;   // transient tracking-error burst 0..1
uniform float u_lumaNoiseSeed;

${SH.COMMON}

vec3 sampleSrc(vec2 uv){
  uv.x = mix(uv.x, 1.0 - uv.x, u_srcFlip);
  return texture(u_src, clamp(uv, vec2(0.0015), vec2(0.9985))).rgb;
}

void main(){
  vec2 uv = v_uv;
  float px = 1.0 / u_res.x;

  /* ---- vertical roll (loss of vertical sync) ---- */
  uv.y = fract(uv.y + u_roll);

  /* ---- quantise to the tape's real vertical resolution (field) ---- */
  float field = mod(u_frame, 2.0);
  float lineF = uv.y * u_fieldLines;
  float line  = floor(lineF);
  uv.y = (line + 0.5 + field * 0.5) / u_fieldLines;

  /* ---- time base error: per-line horizontal displacement ---- */
  float t = u_time;
  float lineRnd = hash21(vec2(line, floor(t * 59.94))) * 2.0 - 1.0;
  float slow    = sin(uv.y * 9.0 + t * 1.7) * 0.5 + sin(uv.y * 31.0 - t * 0.9) * 0.25;
  float tbe = (lineRnd * 0.35 + slow) * u_jitter * 0.010;

  /* manual tracking: skews the whole picture and rips the head-switch band */
  tbe += u_tracking * 0.006 * (0.35 + 0.65 * smoothstep(0.0, 0.35, uv.y));

  /* tracking burst — the tape briefly loses the servo lock */
  float burst = u_trkBurst;
  if(burst > 0.001){
    float bandY = fract(uv.y * 1.3 - t * 0.55);
    float band  = smoothstep(0.62, 0.30, bandY);
    tbe += (hash21(vec2(line, floor(t * 120.0))) * 2.0 - 1.0) * burst * band * 0.075;
    tbe += band * burst * 0.02;
  }

  /* tape crease: a folded band that stretches and tears the line geometry */
  float creaseD = abs(uv.y - u_creaseY);
  float creaseM = smoothstep(0.035, 0.0, creaseD) * u_crease;
  tbe += creaseM * (0.03 + 0.05 * (hash11(line * 3.7 + t) - 0.5));

  /* head switching noise: the bottom lines are torn where heads swap */
  float swY = 1.0 - (0.018 + 0.012 * u_headsw);
  float swMask = smoothstep(swY, 1.0, uv.y);
  tbe += swMask * u_headsw * (0.055 + 0.03 * sin(t * 7.0));

  uv.x += tbe;

  /* bandwidth is defined in cycles-per-picture-width, not in texels, so the
     look stays identical whatever raster the phone ends up allocating */
  float bw = u_res.x / 640.0;

  /* ================= LUMA ================= */
  /* FM luma is band limited to ~3MHz -> ~240 lines of horizontal detail */
  float lw = mix(4.2, 0.55, u_lumaBw);   // filter radius, 640-px reference
  float y = 0.0, wsum = 0.0;
  for(int i = -4; i <= 4; i++){
    float fi = float(i);
    float w = exp(-(fi * fi) / (2.0 * lw * lw));
    y += dot(sampleSrc(uv + vec2(fi * lw * 0.55 * bw * px, 0.0)), vec3(0.299, 0.587, 0.114)) * w;
    wsum += w;
  }
  y /= wsum;

  /* wide luma average for the unsharp mask -> VCR edge enhancement halos */
  float ywide = 0.0;
  for(int i = -3; i <= 3; i++){
    ywide += dot(sampleSrc(uv + vec2(float(i) * 3.0 * bw * px, 0.0)), vec3(0.299, 0.587, 0.114));
  }
  ywide /= 7.0;
  y += (y - ywide) * u_sharp * 2.2;

  /* asymmetric ringing echo trailing to the right of hard edges */
  float yEcho = dot(sampleSrc(uv - vec2(2.5 * bw * px, 0.0)), vec3(0.299, 0.587, 0.114));
  y += (yEcho - y) * u_sharp * 0.28;

  /* ================= CHROMA (colour-under) ================= */
  /* chroma is heterodyned to 629kHz: brutal horizontal bandwidth loss */
  float cw = mix(22.0, 2.0, u_chromaBw);
  vec2 iq = vec2(0.0);
  float cwsum = 0.0;
  vec2 cuv = uv + vec2(u_chromaDly * 5.0 * bw * px, 0.0);   // chroma lags luma
  for(int i = -8; i <= 8; i++){
    float fi = float(i);
    float w = 1.0 - abs(fi) / 9.0;
    vec3 c = sampleSrc(cuv + vec2(fi * cw * 0.13 * bw * px, 0.0));
    iq += (RGB2YIQ * c).yz * w;
    cwsum += w;
  }
  iq /= cwsum;

  /* 2H comb filter: chroma is averaged with the previous line */
  vec2 iq2 = vec2(0.0);
  float c2 = 0.0;
  vec2 puv = cuv - vec2(0.0, 1.0 / u_fieldLines);
  for(int i = -4; i <= 4; i++){
    vec3 c = sampleSrc(puv + vec2(float(i) * cw * 0.26 * bw * px, 0.0));
    iq2 += (RGB2YIQ * c).yz;
    c2 += 1.0;
  }
  iq = mix(iq, (iq + iq2 / c2) * 0.5, 0.55);
  iq *= u_sat;

  /* ================= FM NOISE ================= */
  float seed = u_lumaNoiseSeed;
  float n = hash21(vec2(v_uv.x * u_res.x + seed, line * 7.1 + seed * 3.0)) - 0.5;
  /* FM noise is level dependent — the blacks hiss hardest */
  float lumaNoiseGain = mix(1.6, 0.45, smoothstep(0.0, 0.7, y));
  y += n * u_noise * 0.16 * lumaNoiseGain;
  /* chroma noise is coarser and blotchier */
  float cn = vnoise(vec2(v_uv.x * 55.0, line * 0.55 + t * 20.0)) - 0.5;
  iq += cn * u_noise * 0.12;

  /* ================= DROPOUTS ================= */
  /* oxide shed from the tape: bright horizontal dashes, chroma killed */
  float doSeed = floor(t * 24.0);
  float lineHash = hash21(vec2(line * 1.7, doSeed));
  float chance = u_dropout * 0.09;
  if(lineHash < chance){
    float x0  = hash21(vec2(line, doSeed + 11.0));
    float len = 0.02 + hash21(vec2(line, doSeed + 23.0)) * 0.16 * (0.4 + u_dropout);
    float d = uv.x - x0;
    if(d > 0.0 && d < len){
      float edge = smoothstep(0.0, 0.006, d) * smoothstep(len, len - 0.02, uv.x - x0);
      y = mix(y, 0.92 + 0.08 * hash11(uv.x * 400.0 + line), edge);
      iq *= 1.0 - edge;
    } else if(d > -0.004 && d <= 0.0){
      y *= 0.25;                    // dark leading lip
      iq *= 0.3;
    }
  }

  /* ================= HEAD CLOG ================= */
  float clogD = abs(v_uv.y - u_clogY);
  float clogM = smoothstep(0.030, 0.0, clogD) * u_clog;
  if(clogM > 0.001){
    float sn = hash21(vec2(v_uv.x * u_res.x * 0.7, line + floor(t * 60.0)));
    y = mix(y, 0.35 + sn * 0.65, clogM);
    iq = mix(iq, vec2(0.0), clogM);
  }

  /* ================= HEAD SWITCH BAND ================= */
  if(swMask > 0.001){
    float sn = hash21(vec2(v_uv.x * u_res.x, line + floor(t * 60.0)));
    y = mix(y, sn * 0.55 + 0.12, swMask * 0.85);
    iq = mix(iq, vec2(0.0), swMask * 0.9);
  }

  /* ================= VIDEO LEVEL / FM CLIP ================= */
  y = (y - 0.5) * mix(0.72, 1.35, u_level) + 0.5 + (u_level - 0.5) * 0.08;
  y = clamp(y, -0.06, 1.12);
  /* soft FM limiting on the whites */
  y = y > 0.92 ? 0.92 + (y - 0.92) * 0.35 : y;

  vec3 rgb = YIQ2RGB * vec3(y, iq);
  fragColor = vec4(clamp(rgb, 0.0, 1.4), 1.0);
}`;

/* ============================================================
   PASS 2 — DEGRADE
   Generation loss (frame feedback), magnetic wear bands,
   print-through ghosting, AGC pump, chroma dropout events.
   ============================================================ */
SH.DEGRADE = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_tape;
uniform sampler2D u_prev;
uniform vec2  u_res;
uniform float u_time;
uniform float u_gen;        // generation loss / dubbing
uniform float u_wear;       // magnetic reel degradation
uniform float u_chromaKill; // chroma dropout event 0..1
uniform float u_agc;        // auto gain pump
uniform float u_dotcrawl;
uniform float u_wearScroll;

${SH.COMMON}

void main(){
  vec2 uv = v_uv;
  float bw = u_res.x / 640.0;
  float px = bw / u_res.x;

  vec3 cur = texture(u_tape, uv).rgb;

  /* ---- generation loss: each dub smears and ghosts the last ---- */
  if(u_gen > 0.001){
    vec3 g = vec3(0.0);
    g += texture(u_prev, uv + vec2( 2.5 * px, 0.0)).rgb * 0.45;
    g += texture(u_prev, uv + vec2( 6.0 * px, 0.0)).rgb * 0.30;
    g += texture(u_prev, uv + vec2(11.0 * px, 0.0)).rgb * 0.25;
    /* trailing smear is luma-dominant — colour dies first in a dub */
    vec3 gy = vec3(dot(g, vec3(0.299, 0.587, 0.114)));
    g = mix(g, gy, 0.55);
    cur = mix(cur, max(cur, g * 0.92), u_gen * 0.55);
    cur = mix(cur, cur * 0.94 + g * 0.10, u_gen * 0.5);
  }

  /* ---- magnetic degradation: worn oxide bands scroll with the reel ---- */
  if(u_wear > 0.001){
    float wy = uv.y * 3.0 + u_wearScroll;
    float bands = fbm(vec2(uv.y * 26.0, u_wearScroll * 0.7));
    float streak = fbm(vec2(uv.x * 2.5, wy * 8.0));
    float loss = smoothstep(0.55, 0.95, bands * 0.65 + streak * 0.5) * u_wear;

    vec3 yiq = RGB2YIQ * cur;
    yiq.x *= 1.0 - loss * 0.35;              // luma drop out of worn oxide
    yiq.yz *= 1.0 - loss * 0.85;             // colour goes first
    yiq.x += loss * 0.10 * (hash21(vec2(uv.x * u_res.x, floor(uv.y * u_res.y) + floor(u_time * 60.0))) - 0.3);
    cur = YIQ2RGB * yiq;

    /* fine horizontal scratch lines burnt into the tape */
    float scr = step(0.9965, hash21(vec2(floor(uv.y * u_res.y), floor(u_wearScroll * 3.0))));
    cur += scr * u_wear * 0.22 * vec3(1.0, 0.95, 0.85);
  }

  /* ---- dot crawl: composite cross-luminance on vertical colour edges ---- */
  if(u_dotcrawl > 0.001){
    vec3 l = texture(u_tape, uv - vec2(2.0 * px, 0.0)).rgb;
    vec3 r = texture(u_tape, uv + vec2(2.0 * px, 0.0)).rgb;
    float edge = length(r - l);
    float phase = (uv.x * u_res.x * 0.5 + floor(uv.y * u_res.y) * 0.5 + u_time * 30.0);
    float crawl = sin(phase * 3.14159) * edge * u_dotcrawl * 0.55;
    vec3 yiq = RGB2YIQ * cur;
    yiq.yz += vec2(crawl, -crawl * 0.7);
    cur = YIQ2RGB * yiq;
  }

  /* ---- chroma dropout event: the colour circuit gives up ---- */
  if(u_chromaKill > 0.001){
    vec3 yiq = RGB2YIQ * cur;
    yiq.yz *= 1.0 - u_chromaKill;
    cur = YIQ2RGB * yiq;
  }

  /* ---- AGC hunting: the camera's gain pumps hunting for exposure ---- */
  cur *= u_agc;

  fragColor = vec4(clamp(cur, 0.0, 1.5), 1.0);
}`;

/* ============================================================
   PASS 3 — BLUR (separable, used for phosphor bloom)
   ============================================================ */
SH.BLUR = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;
uniform sampler2D u_tex;
uniform vec2 u_dir;      // texel-sized direction
void main(){
  vec3 s = texture(u_tex, v_uv).rgb * 0.2270270270;
  s += texture(u_tex, v_uv + u_dir * 1.3846153846).rgb * 0.3162162162;
  s += texture(u_tex, v_uv - u_dir * 1.3846153846).rgb * 0.3162162162;
  s += texture(u_tex, v_uv + u_dir * 3.2307692308).rgb * 0.0702702703;
  s += texture(u_tex, v_uv - u_dir * 3.2307692308).rgb * 0.0702702703;
  fragColor = vec4(s, 1.0);
}`;

/* ============================================================
   PASS 4 — CRT
   Curvature, scanlines, aperture grille, bloom, vignette,
   glass reflection, and the CAT OSD burned into the same glass.
   ============================================================ */
SH.CRT = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_tex;
uniform sampler2D u_bloom;
uniform sampler2D u_osd;
uniform vec2  u_res;        // canvas resolution
uniform float u_time;
uniform float u_curve;
uniform float u_scan;
uniform float u_mask;
uniform float u_bloomAmt;
uniform float u_vig;
uniform float u_osdOn;
uniform float u_bright;
uniform float u_lines;      // scanline count
uniform float u_dpr;        // device pixel ratio

${SH.COMMON}

vec2 warp(vec2 uv){
  uv = uv * 2.0 - 1.0;
  vec2 off = abs(uv.yx) / vec2(5.0, 4.0);
  uv += uv * off * off * u_curve;
  return uv * 0.5 + 0.5;
}

void main(){
  vec2 uv = warp(v_uv);

  /* off-screen -> bezel black */
  if(uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0){
    fragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  vec3 col = texture(u_tex, uv).rgb;

  /* ---- OSD lives on the same phosphor as the picture ---- */
  vec4 osd = texture(u_osd, uv);
  col = mix(col, osd.rgb, osd.a * u_osdOn);

  /* ---- phosphor bloom ---- */
  vec3 bl = texture(u_bloom, uv).rgb;
  vec3 osdBloomSrc = osd.rgb * osd.a * u_osdOn;
  col += bl * u_bloomAmt * 0.85;
  col += osdBloomSrc * u_bloomAmt * 0.35;

  /* ---- scanlines ---- */
  float sl = sin(uv.y * u_lines * 3.14159265) * 0.5 + 0.5;
  sl = pow(sl, 1.35);
  col *= mix(1.0, 0.45 + 0.55 * sl, u_scan);

  /* ---- aperture grille: one RGB triad every ~3 CSS px, not 3 device px,
         otherwise a retina panel turns it into a moire screen door ---- */
  float triad = max(3.0, 3.0 * u_dpr);
  float mx = fract(v_uv.x * u_res.x / triad);
  vec3 mask = vec3(
    0.5 + 0.5 * cos((mx - 0.1666) * 6.2831853),
    0.5 + 0.5 * cos((mx - 0.5000) * 6.2831853),
    0.5 + 0.5 * cos((mx - 0.8333) * 6.2831853));
  mask = mask * 0.45 + 0.72;
  col *= mix(vec3(1.0), mask, u_mask);

  /* ---- interlace shimmer ---- */
  float ilace = mod(floor(uv.y * u_lines) + floor(u_time * 60.0), 2.0);
  col *= 1.0 - ilace * 0.018;

  /* ---- vignette + corner darkening ---- */
  vec2 vd = uv - 0.5;
  float vig = 1.0 - dot(vd, vd) * 1.55 * u_vig;
  col *= clamp(vig, 0.0, 1.0);

  /* ---- glass: faint reflected sheen + dust ---- */
  float sheen = smoothstep(0.85, 0.0, length((v_uv - vec2(0.28, 0.86)) * vec2(1.4, 2.6)));
  col += sheen * 0.035;
  float dust = step(0.9993, hash21(floor(v_uv * u_res * 0.5)));
  col += dust * 0.05;

  /* ---- analogue grain over everything ---- */
  float g = hash21(v_uv * u_res + floor(u_time * 60.0)) - 0.5;
  col += g * 0.026;

  col *= u_bright;

  /* gentle S-curve — CRTs never showed true black or clean white */
  col = clamp(col, 0.0, 1.0);
  col = col * col * (3.0 - 2.0 * col) * 0.92 + col * 0.08;
  col = max(col, vec3(0.012, 0.011, 0.014));

  fragColor = vec4(col, 1.0);
}`;

/* ============================================================
   PASS 0 — SOURCE
   Cover-fit the camera/test signal into the tape raster, mirror the
   front camera, and apply the camera head's own optical softness.
   ============================================================ */
SH.SOURCE = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;
uniform sampler2D u_tex;
uniform vec2  u_scale;      // crop region size in source UV
uniform vec2  u_off;
uniform float u_flip;
uniform float u_lens;       // tube-camera softness / smear
uniform vec2  u_texel;
void main(){
  vec2 uv = (v_uv - 0.5) * u_scale + 0.5 + u_off;
  uv.x = mix(uv.x, 1.0 - uv.x, u_flip);
  uv = clamp(uv, vec2(0.001), vec2(0.999));
  vec3 c = texture(u_tex, uv).rgb;
  if(u_lens > 0.001){
    vec3 b = texture(u_tex, uv + vec2( u_texel.x, 0.0) * 1.5).rgb
           + texture(u_tex, uv + vec2(-u_texel.x, 0.0) * 1.5).rgb
           + texture(u_tex, uv + vec2(0.0,  u_texel.y) * 1.5).rgb
           + texture(u_tex, uv + vec2(0.0, -u_texel.y) * 1.5).rgb;
    c = mix(c, b * 0.25, u_lens * 0.6);
  }
  fragColor = vec4(c, 1.0);
}`;

/* simple pass-through blit */
SH.BLIT = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;
uniform sampler2D u_tex;
void main(){ fragColor = texture(u_tex, v_uv); }`;

/* threshold for bloom source */
SH.THRESH = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;
uniform sampler2D u_tex;
uniform float u_cut;
void main(){
  vec3 c = texture(u_tex, v_uv).rgb;
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  fragColor = vec4(c * smoothstep(u_cut, u_cut + 0.35, l), 1.0);
}`;
