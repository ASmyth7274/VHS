# CAT-9 — Portable Video Unit

A PWA that emulates a VHS camcorder end to end: the camera feed is pushed
through a software model of the recording chain — FM luma, colour-under
chroma, tape wear, servo faults — and displayed on a simulated CRT
viewfinder with a retro-future character generator over the top.

## Running it on the iPhone

iOS will not give a web page the camera, a service worker, or Add-to-Home-Screen
on a plain-`http` LAN origin, so the dev server runs HTTPS with a self-signed
certificate.

```
node serve.js
```

Then on the phone (same Wi-Fi):

1. Open **https://192.168.0.10:8443**
2. Safari warns about the certificate → **Show Details → visit this website → Visit Website**
3. Tap **Insert tape & power on** and allow camera access
4. Share → **Add to Home Screen** to install it

The certificate is generated on first run into `.certs/` and covers `localhost`
plus every LAN IP the machine has. If your IP changes, delete `.certs/` and
restart to regenerate.

`http://localhost:8080` also runs, for desktop testing only — the camera works
there because `localhost` counts as a secure origin.

### If Safari refuses to register the service worker
A manually-accepted self-signed cert is enough for the camera but WebKit is
occasionally stricter about service workers. The app runs fine without one; you
just lose offline capability. To get a fully trusted origin, either install the
generated `.certs/cert.pem` as a trusted root profile on the phone
(Settings → General → VPN & Device Management, then Settings → General → About →
Certificate Trust Settings), or host the folder on any static HTTPS host.

## The signal chain

Four GPU passes in `shaders.js`, in the order the real hardware does it.

**SOURCE** — cover-fits the camera into the tape raster, mirrors the front
camera, and adds the optical softness of a tube camera head.

**TAPE** — where the VHS actually happens:

- *Vertical resolution* is quantised to the field the tape resolves (240/288/480
  lines), with the field offset alternating each frame.
- *Time-base error* displaces every scanline horizontally — a per-line random
  component plus two slow sine terms, which is what makes the verticals wobble.
- *Luma* is band-limited by a gaussian to roughly 3 MHz (~240 lines of horizontal
  detail), then run through an unsharp mask to reproduce the edge-enhancement
  halos every VCR added, plus an asymmetric echo trailing hard edges.
- *Chroma* uses the real colour-under model: heterodyned down to 629 kHz, so it
  gets a 17-tap horizontal filter (roughly 40 lines of colour resolution), a
  delay against luma, and a 2H comb filter averaging it with the line above.
  Colour smears sideways out of objects — the signature VHS tell.
- *FM noise* is level-dependent, so the blacks hiss hardest, and chroma noise is
  coarser and blotchier than luma noise.
- *Dropouts* are per-line: oxide shed from the tape gives bright horizontal
  dashes with a dark leading lip and dead colour.
- *Head switching* tears the bottom few lines where the heads swap.
- *Head clog* and *tape crease* are positioned bands that tear geometry.

Bandwidth is expressed in cycles-per-picture-width rather than texels, so the
look is identical whatever raster the phone allocates.

**DEGRADE** — the magnetic side:

- *Generation loss* feeds the previous frame back with three offset taps,
  desaturated, so each "dub" smears further and loses colour before luma.
- *Tape wear* is fbm noise scrolling with the reel, eating chroma first, then
  luma, and burning in fine horizontal scratches. It compounds with runtime —
  leave the unit running and the tape genuinely gets worse.
- *Dot crawl* adds composite cross-luminance on vertical colour edges.
- Chroma-dropout and AGC-pump events.

**CRT** — curvature, scanlines, an aperture grille sized in CSS pixels (sizing
it in device pixels turns a retina panel into a moiré screen door), phosphor
bloom, interlace shimmer, vignette, glass sheen, dust and grain.

## Faults

A scheduler in `app.js` fires random faults, each on its own mean interval,
scaled by the **Fault rate** control and by how worn the tape is:

| Fault | What it does |
|---|---|
| Servo unlock | Tracking bursts — the picture tears into noise bands |
| V-hold loss | Picture rolls vertically |
| Chroma circuit fail | Colour drops out entirely for a beat |
| Head clog | A band of white noise parks across the picture |
| Tape stutter | Transport freezes a frame, jitter spikes |
| Tape crease | A fold sweeps up the frame, tearing geometry |
| Dropout burst | Oxide shedding intensifies |
| AGC hunt | Exposure pumps |
| Warning flash | `TAPE FAULT` / `RF LOW` / `DEW` over the picture |

Each one also corrupts the character generator and triggers a matching sound.
All are firable by hand from Menu → Faults.

## Controls

**REC** starts a recording (MP4 on Safari, WebM elsewhere) captured off the
final canvas with the tape audio mixed in; stopping opens the iOS share sheet.
**STILL** grabs a PNG. **CAM** flips front/rear. **TRACK** runs an auto-tracking
sweep that hunts, overshoots and settles. **MENU** opens the service menu —
tape stock presets, every parameter of the chain, and the fault triggers.

Tape stocks: `FRESH E-180`, `SP PLAYED`, `EP WORN`, `3rd GEN DUB`, `DECAYED`,
`CAT-9 ARCHIVE`.

Settings persist to localStorage. `window.__cat` exposes `{S, P, FAULTS,
applyPreset, info}` for debugging.

## Files

```
index.html      shell, chassis CSS, service menu
shaders.js      the five GLSL passes
osd.js          character generator (2D canvas -> texture)
app.js          transport, fault scheduler, audio, capture, UI
sw.js           network-first service worker
serve.js        HTTPS dev server + cert generation
tools/gen-icons.js   procedural PWA icons
```

Bump `APP_VER` in `app.js` and `CACHE` in `sw.js` together on every change —
the phone will otherwise happily run a cached build and look unfixed.
