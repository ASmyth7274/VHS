/* Generates the PWA icon set procedurally — a VHS cassette in phosphor amber.
   Run:  node tools/gen-icons.js                                                */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT = path.join(__dirname, '..', 'icons');
fs.mkdirSync(OUT, { recursive: true });

/* ---------- minimal PNG encoder ---------- */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for(let n = 0; n < 256; n++){
    let c = n;
    for(let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(buf){
  let c = 0xFFFFFFFF;
  for(let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function chunk(type, data){
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function encodePNG(w, h, rgba){
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for(let y = 0; y < h; y++){
    raw[y * (w * 4 + 1)] = 0;                              // filter: none
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

/* ---------- drawing ---------- */
const clamp01 = v => Math.max(0, Math.min(1, v));
const AMBER = [0.949, 0.957, 0.965];      // C.A.T. phosphor white
const AMBER_D = [0.44, 0.47, 0.50];
const BG = [0.043, 0.047, 0.051];
const BG_HI = [0.117, 0.128, 0.141];

function sdRoundRect(px, py, cx, cy, hw, hh, r){
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  const ax = Math.max(qx, 0), ay = Math.max(qy, 0);
  return Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - r;
}
const sdCircle = (px, py, cx, cy, r) => Math.hypot(px - cx, py - cy) - r;

// anti-aliased coverage from a signed distance
const cov = (d, aa) => clamp01(0.5 - d / aa);

function mixc(a, b, t){
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function render(size, maskable){
  const buf = Buffer.alloc(size * size * 4);
  const aa = size / 200;
  const pad = maskable ? size * 0.20 : size * 0.13;   // maskable needs a safe zone
  const S = size;

  for(let y = 0; y < S; y++){
    for(let x = 0; x < S; x++){
      const px = x + 0.5, py = y + 0.5;

      // chassis background with a soft top-lit gradient
      const g = clamp01(1 - (py / S) * 1.15);
      let col = mixc(BG, BG_HI, g * 0.9);
      let alpha = 1;

      if(!maskable){
        const dOuter = sdRoundRect(px, py, S / 2, S / 2, S / 2, S / 2, S * 0.22);
        alpha = cov(dOuter, aa);
      }

      // cassette shell
      const shellW = (S - pad * 2) / 2, shellH = shellW * 0.62;
      const dShell = sdRoundRect(px, py, S / 2, S / 2, shellW, shellH, S * 0.035);
      const shell = cov(dShell, aa);
      const shellEdge = cov(Math.abs(dShell) - S * 0.010, aa);
      col = mixc(col, [0.09, 0.075, 0.055], shell);
      col = mixc(col, AMBER_D, shellEdge);

      // tape window
      const winW = shellW * 0.72, winH = shellH * 0.46;
      const dWin = sdRoundRect(px, py, S / 2, S / 2 - shellH * 0.10, winW, winH, S * 0.018);
      col = mixc(col, [0.02, 0.018, 0.014], cov(dWin, aa));
      col = mixc(col, AMBER_D, cov(Math.abs(dWin) - S * 0.006, aa) * 0.85);

      // the two reels — one full, one nearly spent
      const reelY = S / 2 - shellH * 0.10;
      const rl = sdCircle(px, py, S / 2 - winW * 0.44, reelY, winH * 0.72);
      const rr = sdCircle(px, py, S / 2 + winW * 0.44, reelY, winH * 0.44);
      col = mixc(col, AMBER, cov(rl, aa) * 0.92);
      col = mixc(col, AMBER, cov(rr, aa) * 0.92);
      // hubs
      col = mixc(col, [0.05, 0.04, 0.03], cov(sdCircle(px, py, S / 2 - winW * 0.44, reelY, winH * 0.26), aa));
      col = mixc(col, [0.05, 0.04, 0.03], cov(sdCircle(px, py, S / 2 + winW * 0.44, reelY, winH * 0.22), aa));

      // tape path between the reels
      const bandT = Math.abs(py - (reelY + winH * 0.80)) - S * 0.008;
      const inSpan = px > S / 2 - winW * 0.86 && px < S / 2 + winW * 0.86;
      if(inSpan) col = mixc(col, AMBER, cov(bandT, aa) * 0.8);

      // label strip along the bottom of the shell
      const dLab = sdRoundRect(px, py, S / 2, S / 2 + shellH * 0.66, shellW * 0.80, shellH * 0.16, S * 0.012);
      col = mixc(col, AMBER_D, cov(dLab, aa) * 0.55);

      // scanlines across the whole face
      if(Math.floor(py / Math.max(1, S / 64)) % 2 === 0){
        col = [col[0] * 0.90, col[1] * 0.90, col[2] * 0.90];
      }

      const o = (y * S + x) * 4;
      buf[o]     = Math.round(clamp01(col[0]) * 255);
      buf[o + 1] = Math.round(clamp01(col[1]) * 255);
      buf[o + 2] = Math.round(clamp01(col[2]) * 255);
      buf[o + 3] = Math.round(alpha * 255);
    }
  }
  return encodePNG(S, S, buf);
}

const jobs = [
  ['icon-180.png', 180, false],
  ['icon-192.png', 192, false],
  ['icon-512.png', 512, false],
  ['icon-512-maskable.png', 512, true]
];

for(const [name, size, maskable] of jobs){
  const png = render(size, maskable);
  fs.writeFileSync(path.join(OUT, name), png);
  console.log('wrote', name, size + 'x' + size, (png.length / 1024).toFixed(1) + 'kB');
}
