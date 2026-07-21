/* CAT-9 — character generator.

   This canvas is keyed into the composite video back at the encoder, before
   the tape, exactly as a camcorder burns in its datestamp. So from the moment
   it is drawn it is part of the signal: it is FM-modulated, band limited,
   taped, torn by the same faults, and the receiver's Y/C separator throws
   colour fringes onto its sharp edges. It degrades with the picture because it
   IS the picture.

   Square raster, monochrome white, the way the unit's own display is. Every
   mark carries a dark keyline so the white survives being keyed over a white
   background — the way a real CG does. */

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
    const { size = 14, color = W_, align = 'left', weight = 'normal', alpha = 1, track = 0, outline = true } = o;
    ctx.font = `${weight} ${size}px ui-monospace, "SF Mono", Menlo, Consolas, monospace`;
    ctx.textBaseline = 'top';
    ctx.globalAlpha = alpha;
    /* Real character generators draw a dark keyline around the glyphs so white
       text survives over a white background. Without it, keying white onto a
       highlight is invisible - which is the giveaway we are avoiding. */
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(1.5, size * 0.16);
    ctx.strokeStyle = 'rgba(0,0,0,0.85)';
    const put = (c, cx) => {
      if(outline) ctx.strokeText(c, cx, y);
      ctx.fillText(c, cx, y);
    };
    ctx.fillStyle = color;
    if(track){
      const chars = [...str];
      const total = chars.reduce((a, c) => a + ctx.measureText(c).width + track, -track);
      let cx = align === 'right' ? x - total : align === 'center' ? x - total / 2 : x;
      ctx.textAlign = 'left';
      for(const c of chars){ put(c, cx); cx += ctx.measureText(c).width + track; }
    } else {
      ctx.textAlign = align;
      put(str, x);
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

  /* a bracketed readout box, the way the CAT frames its numbers:  < 000M > */
  function readout(cx, y, val, F, color, big){
    const size = big ? F(19) : F(15);
    ctx.font = `${size}px ui-monospace, "SF Mono", Menlo, Consolas, monospace`;
    const tw = ctx.measureText(val).width + F(4);
    const bw = tw + F(30), bh = big ? F(30) : F(26);
    const x = cx - bw / 2;
    const chY = y + bh / 2;
    const frame = () => {
      ctx.strokeRect(x, y, bw, bh);
      ctx.beginPath();
      ctx.moveTo(x + F(11), chY - F(5)); ctx.lineTo(x + F(6), chY); ctx.lineTo(x + F(11), chY + F(5));
      ctx.moveTo(x + bw - F(11), chY - F(5)); ctx.lineTo(x + bw - F(6), chY); ctx.lineTo(x + bw - F(11), chY + F(5));
      ctx.stroke();
    };
    // dark keyline then the bright frame
    ctx.strokeStyle = 'rgba(0,0,0,0.8)'; ctx.lineWidth = Math.max(2, F(3.2)); frame();
    ctx.globalAlpha = 0.7;
    ctx.strokeStyle = color; ctx.lineWidth = Math.max(1, F(1.4)); frame();
    ctx.globalAlpha = 1;
    text(val, cx, y + (bh - size) / 2, { size, color, align: 'center', track: F(1) });
  }

  function draw(s){
    ctx.clearRect(0, 0, W, H);

    const u = Math.min(W, H) / 576;
    const F = n => Math.round(n * u);
    const t = s.time;
    const g = s.glitch || 0;
    const primary = s.ultraviolet > 0.5 ? UV : W_;
    const d = s.date;

    /* the insert jitters with the machine as a whole - it is not on the tape,
       so it shifts bodily rather than tearing line by line */
    const jx = g > 0.01 ? (Math.random() - 0.5) * 5 * g : 0;
    ctx.save();
    ctx.translate(jx, 0);

    const M = F(34);
    const gridTop = F(56), gridBot = H - F(76);

    /* ---- dot-matrix grid: the CAT's scanning graticule ---- */
    const step = F(42);
    const r = Math.max(1, F(1.6));
    for(let gy = gridTop; gy <= gridBot; gy += step){
      for(let gx = M; gx <= W - M; gx += step){
        ctx.globalAlpha = 0.5;
        ctx.fillStyle = 'rgba(0,0,0,0.7)';
        ctx.fillRect(gx - r - 1, gy - r - 1, (r + 1) * 2, (r + 1) * 2);
        ctx.globalAlpha = 0.5;
        ctx.fillStyle = primary;
        ctx.fillRect(gx - r, gy - r, r * 2, r * 2);
      }
    }
    ctx.globalAlpha = 1;

    /* ---- centre crosshair (dark keyline, then the bright mark) ---- */
    const cx = W / 2, cy = (gridTop + gridBot) / 2;
    const cross = () => {
      ctx.beginPath();
      ctx.moveTo(cx - F(16), cy); ctx.lineTo(cx - F(5), cy);
      ctx.moveTo(cx + F(5), cy);  ctx.lineTo(cx + F(16), cy);
      ctx.moveTo(cx, cy - F(16)); ctx.lineTo(cx, cy - F(5));
      ctx.moveTo(cx, cy + F(5));  ctx.lineTo(cx, cy + F(16));
      ctx.stroke();
    };
    ctx.strokeStyle = 'rgba(0,0,0,0.8)'; ctx.lineWidth = Math.max(2, F(3)); cross();
    ctx.strokeStyle = primary; ctx.lineWidth = Math.max(1, F(1.4)); cross();

    /* ---- top left: mode + timecode ---- */
    if(s.recording){
      if(Math.floor(t * 1.6) % 2 === 0){
        ctx.fillStyle = RED;
        ctx.beginPath(); ctx.arc(M + F(6), F(28), F(6), 0, Math.PI * 2); ctx.fill();
      }
      text('REC', M + F(18), F(20), { size: F(15), color: RED, track: F(2) });
    } else {
      ctx.fillStyle = primary; ctx.fillRect(M, F(22), F(11), F(11));
      text(s.mode, M + F(18), F(20), { size: F(14), color: primary, track: F(1.6) });
    }
    text(corrupt(fmtTC(s.tcSec, s.fps), g * 0.3, t + 7), M, F(40),
      { size: F(17), color: primary, track: F(1.4) });

    /* ---- top right: date stamp + battery ---- */
    const rx = W - M;
    text(`${MONTHS[d.getMonth()]} ${pad(d.getDate())} '${pad(d.getFullYear() % 100)}`,
      rx, F(20), { size: F(13), color: primary, align: 'right', track: F(1.2) });
    text(`${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
      rx, F(38), { size: F(12), color: DIM, align: 'right', track: F(1.2) });

    const bw2 = F(26), by = F(58), bxx = rx - bw2;
    ctx.strokeStyle = DIM; ctx.lineWidth = Math.max(1, F(1.2));
    ctx.strokeRect(bxx, by, bw2, F(12));
    ctx.fillStyle = DIM; ctx.fillRect(bxx + bw2, by + F(3.5), F(2.5), F(5));
    ctx.fillStyle = s.battery < 0.18 ? RED : primary;
    ctx.fillRect(bxx + F(2), by + F(2), (bw2 - F(4)) * s.battery, F(12) - F(4));

    if(s.ultraviolet > 0.5){
      text('ULTRAVIEW', rx, by + F(20),
        { size: F(10), color: UV, align: 'right', track: F(1.4),
          alpha: 0.6 + 0.4 * Math.sin(t * 5) });
    }

    /* ---- messages, top left under the timecode ---- */
    if(s.messages && s.messages.length){
      let my = F(64);
      for(const m of s.messages){
        text(corrupt(m.text, g * 0.5, t + my), M, my,
          { size: F(11), color: m.err ? RED : primary, track: F(1.1),
            alpha: Math.min(1, m.life) * (Math.random() < 0.10 ? 0.35 : 1) });
        my += F(16);
      }
    }

    /* ---- the two bottom readout boxes, the CAT's signature ---- */
    const by2 = H - F(60);
    // left: elapsed tape counter, in minutes
    readout(W * 0.30, by2, `${pad(s.counter / 60, 3)}M`, F, primary, true);
    // right: seconds, and the tape speed beneath
    readout(W * 0.70, by2, pad(s.counter % 60), F, primary, true);
    text(`${s.tapeName}  ${s.speed}`, cx, H - F(24),
      { size: F(11), color: DIM, align: 'center', track: F(1.4) });

    /* ---- tracking readout ---- */
    if(s.showTracking > 0){
      const a = Math.min(1, s.showTracking);
      const tw = W * 0.5, tx = (W - tw) / 2, ty = cy + F(46);
      ctx.globalAlpha = a;
      ctx.fillStyle = 'rgba(0,0,0,0.55)';
      ctx.fillRect(tx - F(10), ty - F(16), tw + F(20), F(36));
      ctx.strokeStyle = DIM; ctx.lineWidth = Math.max(1, F(1));
      ctx.strokeRect(tx - F(10), ty - F(16), tw + F(20), F(36));
      text('TRACKING', tx, ty - F(13), { size: F(9), color: DIM, track: F(1.8) });
      ctx.fillStyle = 'rgba(255,255,255,0.18)'; ctx.fillRect(tx, ty + F(4), tw, F(6));
      ctx.fillStyle = primary; ctx.fillRect(tx, ty + F(4), tw * (s.tracking + 1) / 2, F(6));
      ctx.fillStyle = primary; ctx.fillRect(tx + tw / 2 - F(1), ty + F(1), F(2), F(12));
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
