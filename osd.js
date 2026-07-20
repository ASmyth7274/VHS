/* CAT-9 — on-screen display.
   Rendered to a 2D canvas at tape resolution, then uploaded as a texture so
   the CRT pass bends, blooms and scans it exactly like the picture. */

const OSD = (() => {
  const AMBER = '#ffb23c';
  const AMBER_D = '#c07d20';
  const RED = '#ff4a2f';
  const GREEN = '#8dff6a';

  const MONTHS = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
  const GLITCH_CHARS = '@#%&*+=<>/\\|_-01';

  let ctx = null, W = 0, H = 0;

  function init(canvas, w, h){
    canvas.width = w; canvas.height = h;
    W = w; H = h;
    ctx = canvas.getContext('2d');
    return ctx;
  }

  const pad = (n, l = 2) => String(Math.floor(n)).padStart(l, '0');

  function fmtTC(sec, fps = 25){
    const t = Math.max(0, sec);
    const h = Math.floor(t / 3600);
    const m = Math.floor(t / 60) % 60;
    const s = Math.floor(t) % 60;
    const f = Math.floor((t % 1) * fps);
    return `${pad(h)}:${pad(m)}:${pad(s)}:${pad(f)}`;
  }

  /* text corruption — the character generator drops bits when the tape is bad */
  function corrupt(str, amount, seed){
    if(amount <= 0) return str;
    let out = '';
    for(let i = 0; i < str.length; i++){
      const r = Math.abs(Math.sin((i * 12.9898 + seed * 78.233)) * 43758.5453) % 1;
      out += r < amount ? GLITCH_CHARS[(i * 7 + Math.floor(seed * 31)) % GLITCH_CHARS.length] : str[i];
    }
    return out;
  }

  function setFont(size, weight = 'normal'){
    ctx.font = `${weight} ${size}px ui-monospace, "SF Mono", Menlo, Consolas, monospace`;
  }

  function text(str, x, y, opts = {}){
    const { size = 14, color = AMBER, align = 'left', baseline = 'top', weight = 'normal', alpha = 1, track = 0 } = opts;
    setFont(size, weight);
    ctx.textAlign = track ? 'left' : align;
    ctx.textBaseline = baseline;
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    if(track){
      // manual letter-spacing (canvas letterSpacing is unreliable on iOS)
      const chars = [...str];
      const total = chars.reduce((a, c) => a + ctx.measureText(c).width + track, -track);
      let cx = align === 'right' ? x - total : align === 'center' ? x - total / 2 : x;
      for(const c of chars){
        ctx.fillText(c, cx, y);
        cx += ctx.measureText(c).width + track;
      }
    } else {
      ctx.fillText(str, x, y);
    }
    ctx.globalAlpha = 1;
  }

  function bracket(x, y, w, h, len, color, lw){
    ctx.strokeStyle = color; ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.moveTo(x, y + len);           ctx.lineTo(x, y);           ctx.lineTo(x + len, y);
    ctx.moveTo(x + w - len, y);       ctx.lineTo(x + w, y);       ctx.lineTo(x + w, y + len);
    ctx.moveTo(x + w, y + h - len);   ctx.lineTo(x + w, y + h);   ctx.lineTo(x + w - len, y + h);
    ctx.moveTo(x + len, y + h);       ctx.lineTo(x, y + h);       ctx.lineTo(x, y + h - len);
    ctx.stroke();
  }

  function bar(x, y, w, h, frac, color, dim = '#4a3418'){
    ctx.fillStyle = dim; ctx.fillRect(x, y, w, h);
    ctx.fillStyle = color; ctx.fillRect(x, y, w * Math.max(0, Math.min(1, frac)), h);
  }

  /* segmented meter, the kind that was always on 80s gear */
  function segbar(x, y, w, h, frac, segs, color){
    const gap = 2;
    const sw = (w - gap * (segs - 1)) / segs;
    const lit = Math.round(frac * segs);
    for(let i = 0; i < segs; i++){
      ctx.fillStyle = i < lit ? color : '#3a2a12';
      ctx.fillRect(x + i * (sw + gap), y, sw, h);
    }
  }

  /*  s = {
        mode, recording, tcSec, counter, battery, signal, tracking, showTracking,
        date, glitch, messages[], tapeName, speed, wear, faults{}, fps
      } */
  function draw(s){
    ctx.clearRect(0, 0, W, H);

    /* Scale from whichever axis is tighter — a phone in portrait gives the
       character generator a much narrower raster than a 4:3 viewfinder. */
    const port = W / H < 1.05;         // portrait: stack the rails
    const u = port ? Math.min(W / 400, H / 900) : Math.min(W / 640, H / 480);
    const F = (n) => Math.round(n * u);
    const t = s.time;
    const g = s.glitch || 0;

    /* whole-OSD horizontal jitter when the tape is unstable */
    const jx = g > 0.01 ? (Math.random() - 0.5) * 8 * g : 0;
    ctx.save();
    ctx.translate(jx, 0);

    const M = F(26);                   // margin (inside the action-safe area)
    const topH = port ? F(74) : F(60);         // space reserved for the top rail
    const botH = port ? F(112) : F(78);        // ...and for the bottom rail

    /* ============ viewfinder reticle ============ */
    ctx.globalAlpha = 0.55;
    bracket(M, topH, W - M * 2, H - topH - botH, F(18), AMBER_D, Math.max(1, F(1.5)));
    ctx.globalAlpha = 1;

    // centre cross
    const cx = W / 2, cy = H / 2;
    ctx.strokeStyle = AMBER_D; ctx.lineWidth = Math.max(1, F(1));
    ctx.globalAlpha = 0.5;
    ctx.beginPath();
    ctx.moveTo(cx - F(11), cy); ctx.lineTo(cx - F(4), cy);
    ctx.moveTo(cx + F(4), cy);  ctx.lineTo(cx + F(11), cy);
    ctx.moveTo(cx, cy - F(11)); ctx.lineTo(cx, cy - F(4));
    ctx.moveTo(cx, cy + F(4));  ctx.lineTo(cx, cy + F(11));
    ctx.stroke();
    ctx.globalAlpha = 1;

    /* ============ top rail ============ */
    text(corrupt('CAT-9', g * 0.4, t), M, F(20), { size: F(17), color: AMBER, track: F(2) });
    if(port){
      text('PORTABLE VIDEO UNIT', M, F(42), { size: F(8), color: AMBER_D, track: F(1) });
    } else {
      text('PORTABLE VIDEO UNIT', M + F(62), F(24), { size: F(9), color: AMBER_D, track: F(1.2) });
    }

    // mode flag — sits under the battery in portrait, beside it otherwise
    const modeTxt = s.recording ? 'REC' : s.mode;
    const modeX = port ? W - M : W - M - F(80);
    const modeY = port ? F(40) : F(17);
    const blink = s.recording ? (Math.floor(t * 1.6) % 2 === 0) : true;
    if(s.recording && blink){
      ctx.fillStyle = RED;
      ctx.beginPath();
      ctx.arc(port ? W - M - F(66) : W - M - F(96), modeY + F(8), F(5.5), 0, Math.PI * 2);
      ctx.fill();
    }
    text(corrupt(modeTxt, g * 0.5, t + 3), modeX, modeY,
      { size: F(15), color: s.recording ? RED : AMBER, track: F(2),
        align: port ? 'right' : 'left' });

    // battery
    const bx = W - M - F(33), by = F(16);
    ctx.strokeStyle = AMBER_D; ctx.lineWidth = Math.max(1, F(1.4));
    ctx.strokeRect(bx, by, F(30), F(14));
    ctx.fillStyle = AMBER_D;
    ctx.fillRect(bx + F(30), by + F(4), F(3), F(6));
    const batCol = s.battery < 0.18 ? RED : AMBER;
    ctx.fillStyle = batCol;
    ctx.fillRect(bx + F(2.5), by + F(2.5), (F(30) - F(5)) * s.battery, F(14) - F(5));

    /* ============ left column — signal telemetry ============ */
    const lx = M + F(6);
    let ly = topH + F(12);
    const rowGap = F(15);
    const telem = [
      ['RF', s.signal],
      ['TRK', 0.5 + s.tracking * 0.5],
      ['OXD', 1 - s.wear]
    ];
    for(const [label, v] of telem){
      text(label, lx, ly, { size: F(9), color: AMBER_D, track: F(1) });
      segbar(lx + F(26), ly + F(1), F(52), F(6), v, 10, v < 0.3 ? RED : AMBER);
      ly += rowGap;
    }

    /* ============ bottom rail ============ */
    const d = s.date;
    const dateStr = `${MONTHS[d.getMonth()]} ${pad(d.getDate())} ${d.getFullYear()}`;
    const clockStr = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    const tcStr = corrupt(fmtTC(s.tcSec, s.fps), g * 0.35, t + 7);
    const ctrStr = `C ${pad(s.counter / 3600, 1)}:${pad((s.counter / 60) % 60)}:${pad(s.counter % 60)}`;

    if(port){
      // stacked: date block over the transport block, nothing shares a line
      const b0 = H - F(104);
      text(dateStr,  W - M, b0,          { size: F(14), color: AMBER,   align: 'right', track: F(1.4) });
      text(clockStr, W - M, b0 + F(20),  { size: F(11), color: AMBER_D, align: 'right', track: F(1.4) });
      text(tcStr,    M,     b0 + F(42),  { size: F(19), color: AMBER,   track: F(1.4) });
      text('TC',     W - M, b0 + F(48),  { size: F(9),  color: AMBER_D, align: 'right', track: F(1) });
      text(ctrStr,   M,     b0 + F(68),  { size: F(10), color: AMBER_D, track: F(1) });
      text(`${s.tapeName} ${s.speed}`, W - M, b0 + F(68),
        { size: F(10), color: AMBER_D, align: 'right', track: F(1) });
    } else {
      const byy = H - F(64);
      text(tcStr, M, byy, { size: F(20), color: AMBER, track: F(1.5) });
      text('TC', M + F(158), byy + F(8), { size: F(9), color: AMBER_D, track: F(1) });
      text(ctrStr, M, byy + F(26), { size: F(11), color: AMBER_D, track: F(1) });
      text(`${s.tapeName}  ${s.speed}`, M + F(112), byy + F(26),
        { size: F(11), color: AMBER_D, track: F(1) });
      text(dateStr,  W - M, byy + F(2),  { size: F(15), color: AMBER,   align: 'right', track: F(1.5) });
      text(clockStr, W - M, byy + F(24), { size: F(12), color: AMBER_D, align: 'right', track: F(1.5) });
    }

    /* ============ tracking adjust overlay ============ */
    if(s.showTracking > 0){
      const a = Math.min(1, s.showTracking);
      const tw = W * 0.5, tx = (W - tw) / 2, ty = H - botH - F(34);
      ctx.globalAlpha = a;
      ctx.fillStyle = 'rgba(10,8,4,0.65)';
      ctx.fillRect(tx - F(10), ty - F(16), tw + F(20), F(38));
      ctx.strokeStyle = AMBER_D; ctx.lineWidth = Math.max(1, F(1));
      ctx.strokeRect(tx - F(10), ty - F(16), tw + F(20), F(38));
      text('TRACKING', tx, ty - F(13), { size: F(9), color: AMBER_D, track: F(1.6) });
      bar(tx, ty + F(2), tw, F(6), (s.tracking + 1) / 2, AMBER);
      // centre detent
      ctx.fillStyle = GREEN;
      ctx.fillRect(tx + tw / 2 - F(1), ty, F(2), F(10));
      ctx.globalAlpha = 1;
    }

    /* ============ fault / status messages ============ */
    if(s.messages && s.messages.length){
      let my = topH + F(70);
      for(const m of s.messages){
        const a = Math.min(1, m.life);
        const flick = Math.random() < 0.12 ? 0.3 : 1;
        text(corrupt(m.text, g * 0.6 + (m.err ? 0.06 : 0), t + my),
          lx, my, { size: F(11), color: m.err ? RED : AMBER, alpha: a * flick, track: F(1.2) });
        my += F(16);
      }
    }

    /* ============ SP/EP + servo strip down the right ============ */
    const rx = W - M - F(10);
    text(s.speed, rx, topH + F(12), { size: F(11), color: AMBER_D, align: 'right', track: F(1.4) });
    // servo lock indicator
    const locked = Math.abs(s.tracking) < 0.25 && s.signal > 0.4;
    text(locked ? 'SERVO LOCK' : 'SERVO ---', rx, topH + F(28),
      { size: F(9), color: locked ? GREEN : RED, align: 'right', track: F(1.2),
        alpha: locked ? 0.8 : (Math.floor(t * 4) % 2 ? 1 : 0.25) });

    ctx.restore();

    /* ============ full-frame warning flash ============ */
    if(s.warn > 0){
      ctx.globalAlpha = Math.min(1, s.warn) * (Math.floor(t * 8) % 2 ? 1 : 0.35);
      text(s.warnText || 'TAPE FAULT', W / 2, H / 2 - F(10),
        { size: F(22), color: RED, align: 'center', track: F(3) });
      ctx.globalAlpha = 1;
    }
  }

  return { init, draw, fmtTC };
})();
