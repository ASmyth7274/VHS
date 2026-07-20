/* CAT-9 — character generator.

   The viewfinder insert is added after the tape, in the camera, so it never
   went through the head: it stays clean where the picture does not. It is
   still drawn onto the same phosphor, so the CRT stage scans, bends and blooms
   it along with everything else.

   Square raster, monochrome white, the way the unit's own display is. */

const OSD = (() => {
  const W_ = '#ffffff';
  const DIM = '#9aa0a8';
  const FAINT = '#5c6169';
  const RED = '#ff5a44';
  const UV = '#cbb6ff';

  const MONTHS = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
  const GLITCH_CHARS = '@#%&*+=<>/\\|_-01';

  let cv = null, ctx = null, W = 0, H = 0;

  function init(w, h){
    cv = cv || document.createElement('canvas');
    cv.width = w; cv.height = h;
    W = w; H = h;
    ctx = cv.getContext('2d');
    return ctx;
  }

  const pad = (n, l = 2) => String(Math.floor(n)).padStart(l, '0');

  function fmtTC(sec, fps = 25){
    const t = Math.max(0, sec);
    return `${pad(t / 3600)}:${pad((t / 60) % 60)}:${pad(t % 60)}:${pad((t % 1) * fps)}`;
  }

  /* the character generator drops bits when the machine is unhappy */
  function corrupt(str, amount, seed){
    if(amount <= 0) return str;
    let out = '';
    for(let i = 0; i < str.length; i++){
      const r = Math.abs(Math.sin(i * 12.9898 + seed * 78.233) * 43758.5453) % 1;
      out += r < amount ? GLITCH_CHARS[(i * 7 + Math.floor(seed * 31)) % GLITCH_CHARS.length] : str[i];
    }
    return out;
  }

  function text(str, x, y, o = {}){
    const { size = 14, color = W_, align = 'left', weight = 'normal', alpha = 1, track = 0 } = o;
    ctx.font = `${weight} ${size}px ui-monospace, "SF Mono", Menlo, Consolas, monospace`;
    ctx.textBaseline = 'top';
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    if(track){
      const chars = [...str];
      const total = chars.reduce((a, c) => a + ctx.measureText(c).width + track, -track);
      let cx = align === 'right' ? x - total : align === 'center' ? x - total / 2 : x;
      ctx.textAlign = 'left';
      for(const c of chars){ ctx.fillText(c, cx, y); cx += ctx.measureText(c).width + track; }
    } else {
      ctx.textAlign = align;
      ctx.fillText(str, x, y);
    }
    ctx.globalAlpha = 1;
  }

  function bracket(x, y, w, h, len, color, lw){
    ctx.strokeStyle = color; ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.moveTo(x, y + len);         ctx.lineTo(x, y);         ctx.lineTo(x + len, y);
    ctx.moveTo(x + w - len, y);     ctx.lineTo(x + w, y);     ctx.lineTo(x + w, y + len);
    ctx.moveTo(x + w, y + h - len); ctx.lineTo(x + w, y + h); ctx.lineTo(x + w - len, y + h);
    ctx.moveTo(x + len, y + h);     ctx.lineTo(x, y + h);     ctx.lineTo(x, y + h - len);
    ctx.stroke();
  }

  function segbar(x, y, w, h, frac, segs, color){
    const gap = Math.max(1, w * 0.02);
    const sw = (w - gap * (segs - 1)) / segs;
    const lit = Math.round(Math.max(0, Math.min(1, frac)) * segs);
    for(let i = 0; i < segs; i++){
      ctx.fillStyle = i < lit ? color : 'rgba(255,255,255,0.14)';
      ctx.fillRect(x + i * (sw + gap), y, sw, h);
    }
  }

  function draw(s){
    ctx.clearRect(0, 0, W, H);

    const u = Math.min(W, H) / 576;
    const F = n => Math.round(n * u);
    const t = s.time;
    const g = s.glitch || 0;
    const primary = s.ultraviolet > 0.5 ? UV : W_;

    /* the insert jitters with the machine, but it is not on the tape, so it
       jitters as a whole rather than tearing line by line */
    const jx = g > 0.01 ? (Math.random() - 0.5) * 5 * g : 0;
    ctx.save();
    ctx.translate(jx, 0);

    const M = F(30);
    const topH = F(72), botH = F(96);

    /* ---- framing ---- */
    ctx.globalAlpha = 0.42;
    bracket(M, topH, W - M * 2, H - topH - botH, F(20), primary, Math.max(1, F(1.4)));
    ctx.globalAlpha = 1;

    const cx = W / 2, cy = (topH + (H - botH)) / 2;
    ctx.strokeStyle = primary; ctx.lineWidth = Math.max(1, F(1));
    ctx.globalAlpha = 0.38;
    ctx.beginPath();
    ctx.moveTo(cx - F(13), cy); ctx.lineTo(cx - F(5), cy);
    ctx.moveTo(cx + F(5), cy);  ctx.lineTo(cx + F(13), cy);
    ctx.moveTo(cx, cy - F(13)); ctx.lineTo(cx, cy - F(5));
    ctx.moveTo(cx, cy + F(5));  ctx.lineTo(cx, cy + F(13));
    ctx.stroke();
    ctx.globalAlpha = 1;

    /* ---- top rail ---- */
    text(corrupt('C.A.T.', g * 0.35, t), M, F(22), { size: F(19), color: primary, track: F(3) });
    text('MK9', M + F(104), F(28), { size: F(10), color: DIM, track: F(1.4) });
    text(s.system, M, F(46), { size: F(9), color: FAINT, track: F(1.2) });

    // battery
    const bx = W - M - F(34), by = F(20);
    ctx.strokeStyle = DIM; ctx.lineWidth = Math.max(1, F(1.3));
    ctx.strokeRect(bx, by, F(31), F(14));
    ctx.fillStyle = DIM; ctx.fillRect(bx + F(31), by + F(4), F(3), F(6));
    ctx.fillStyle = s.battery < 0.18 ? RED : primary;
    ctx.fillRect(bx + F(2.5), by + F(2.5), (F(31) - F(5)) * s.battery, F(14) - F(5));

    // mode
    const modeTxt = s.recording ? 'REC' : s.mode;
    if(s.recording && Math.floor(t * 1.6) % 2 === 0){
      ctx.fillStyle = RED;
      ctx.beginPath(); ctx.arc(W - M - F(62), F(50), F(5.5), 0, Math.PI * 2); ctx.fill();
    }
    text(corrupt(modeTxt, g * 0.4, t + 3), W - M, F(42),
      { size: F(15), color: s.recording ? RED : primary, align: 'right', track: F(2) });

    /* ---- left telemetry ---- */
    const lx = M + F(8);
    let ly = topH + F(14);
    for(const [label, v] of [['RF', s.signal], ['TRK', 0.5 + s.tracking * 0.5], ['OXD', 1 - s.wear]]){
      text(label, lx, ly, { size: F(9), color: DIM, track: F(1) });
      segbar(lx + F(30), ly + F(1), F(58), F(6), v, 10, v < 0.3 ? RED : primary);
      ly += F(16);
    }

    /* ---- right status ---- */
    const rx = W - M - F(8);
    text(s.speed, rx, topH + F(14), { size: F(11), color: DIM, align: 'right', track: F(1.4) });
    const locked = Math.abs(s.tracking) < 0.25 && s.signal > 0.4;
    text(locked ? 'SERVO LOCK' : 'SERVO ----', rx, topH + F(31),
      { size: F(9), color: locked ? primary : RED, align: 'right', track: F(1.2),
        alpha: locked ? 0.75 : (Math.floor(t * 4) % 2 ? 1 : 0.25) });
    if(s.ultraviolet > 0.5){
      text('ULTRAVIEW', rx, topH + F(48),
        { size: F(9), color: UV, align: 'right', track: F(1.4),
          alpha: 0.6 + 0.4 * Math.sin(t * 5) });
    }

    /* ---- messages ---- */
    if(s.messages && s.messages.length){
      let my = topH + F(74);
      for(const m of s.messages){
        text(corrupt(m.text, g * 0.5, t + my), lx, my,
          { size: F(11), color: m.err ? RED : primary, track: F(1.2),
            alpha: Math.min(1, m.life) * (Math.random() < 0.10 ? 0.35 : 1) });
        my += F(17);
      }
    }

    /* ---- bottom rail ---- */
    const d = s.date;
    const b0 = H - F(84);
    text(corrupt(fmtTC(s.tcSec, s.fps), g * 0.3, t + 7), M, b0,
      { size: F(21), color: primary, track: F(1.6) });
    text('TC', W - M, b0 + F(7), { size: F(9), color: DIM, align: 'right', track: F(1) });

    text(`C ${pad(s.counter / 3600, 1)}:${pad((s.counter / 60) % 60)}:${pad(s.counter % 60)}`,
      M, b0 + F(28), { size: F(11), color: DIM, track: F(1) });
    text(`${s.tapeName}`, W - M, b0 + F(28),
      { size: F(11), color: DIM, align: 'right', track: F(1) });

    text(`${MONTHS[d.getMonth()]} ${pad(d.getDate())} ${d.getFullYear()}  ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
      M, b0 + F(48), { size: F(11), color: FAINT, track: F(1.2) });

    /* ---- tracking readout ---- */
    if(s.showTracking > 0){
      const a = Math.min(1, s.showTracking);
      const tw = W * 0.52, tx = (W - tw) / 2, ty = H - botH - F(30);
      ctx.globalAlpha = a;
      ctx.fillStyle = 'rgba(0,0,0,0.55)';
      ctx.fillRect(tx - F(10), ty - F(17), tw + F(20), F(38));
      ctx.strokeStyle = DIM; ctx.lineWidth = Math.max(1, F(1));
      ctx.strokeRect(tx - F(10), ty - F(17), tw + F(20), F(38));
      text('TRACKING', tx, ty - F(14), { size: F(9), color: DIM, track: F(1.8) });
      ctx.fillStyle = 'rgba(255,255,255,0.18)'; ctx.fillRect(tx, ty + F(3), tw, F(6));
      ctx.fillStyle = primary; ctx.fillRect(tx, ty + F(3), tw * (s.tracking + 1) / 2, F(6));
      ctx.fillStyle = primary; ctx.fillRect(tx + tw / 2 - F(1), ty, F(2), F(12));
      ctx.globalAlpha = 1;
    }

    ctx.restore();

    /* ---- warning ---- */
    if(s.warn > 0){
      ctx.globalAlpha = Math.min(1, s.warn) * (Math.floor(t * 8) % 2 ? 1 : 0.3);
      text(s.warnText || 'TAPE FAULT', W / 2, H / 2 - F(12),
        { size: F(23), color: RED, align: 'center', track: F(3.5) });
      ctx.globalAlpha = 1;
    }
  }

  return { init, draw, fmtTC, get canvas(){ return cv; } };
})();
