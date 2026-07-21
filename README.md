# C.A.T. MK9 — Portable Video Unit

A PWA that does not apply a VHS *look*. It simulates the machine.

The iPhone camera is treated as the light falling on a camera tube. That light
becomes charge, the charge is scanned out by a beam into a one-dimensional
composite video signal complete with sync pulses and a colour burst, the signal
is pre-emphasised and used to frequency-modulate a carrier, the carrier is
written to and read back off a magnetic tape, demodulated, and handed to a
television that has to find the sync for itself before it can draw anything.

Every artefact you see is a consequence of that chain rather than a drawing of
one. There is no "dropout shader" and no "tracking warp". Tape damage removes RF
from the carrier and the limiter turns what's left into noise. Timing error
displaces the sync pulse and the receiver draws the line where it thinks it
found it. Colour smears sideways because the colour-under bandwidth genuinely
only carries about 500 kHz.

## Running it on the iPhone

iOS will not give a web page the camera, a service worker, or Add-to-Home-Screen
over plain `http` on a LAN address, so the dev server runs HTTPS with a
self-signed certificate.

```
node serve.js
```

On the phone, same Wi-Fi:

1. Open **https://192.168.0.10:8443**
2. Safari warns about the certificate → **Show Details → visit this website**
3. **Load cassette & power on**, allow camera access
4. Share → **Add to Home Screen**

The certificate is generated into `.certs/` on first run and covers `localhost`
plus every LAN IP the machine has. Delete `.certs/` and restart if your IP moves.
`http://localhost:8080` also serves, for desktop work.

**Requires WebGL2 with `EXT_color_buffer_float`.** The signal is carried in float
render targets; there is no 8-bit fallback, and the unit says so rather than
pretending.

## The chain

`signal.js` holds the stages, `chain.js` runs them in order. One field of video
goes through the whole thing per tick, at the system's real field rate.

The signal buffer is **1536 samples × 313 lines** for PAL. That is not an
arbitrary raster: PAL's line rate is exactly 15625 Hz, so sampling at 24.000 MHz
gives exactly 1536 samples per 64 µs line. NTSC uses 1524 samples at 23.979 MHz,
chosen to keep `fsc/fH` at exactly 227.5 so the four-field sequence closes
properly.

**1. Sensor.** Camera frames are linearised out of sRGB into light. The target
retains charge between reads, more in red than in blue and more where it is
already bright, which is where tube smear and coloured comet tails come from.
Charge above saturation spills into neighbours: blooming.

**2. Scan and encode.** Each output sample is a different instant. The line and
sample index give a time, the time gives a position on the target, and the two
most recent target states are interpolated by how far down the field the beam
has got — so movement shears across the field the way a 20 ms scan makes it.
Luma goes out as a voltage; U and V are band-limited and quadrature-modulated
onto the subcarrier with PAL's line-alternating V axis. Sync pulses, broad
field-sync pulses and a ten-cycle colour burst are inserted at their real
positions in the line.

This is also where the **character generator is keyed in** — the timecode, the
dot graticule, the readout boxes. A camcorder burns its datestamp onto the tape
here, before the head, so the OSD is written as luma with its chroma killed and
from this point is indistinguishable from picture. It gets FM-modulated, band
limited, taped and torn by every fault, and the receiver's imperfect Y/C
separation later throws colour fringes onto its sharp edges by itself. There is
no clean overlay anywhere downstream: the text bleeds and smears because it is
genuinely in the signal. (You can watch the encoder luma of a line rise when the
OSD is switched on: `probe('sig', …)` reads ~0.15 → ~0.20 over a readout box.)

**3. Pre-emphasis.** HF shelf plus the non-linear dark/white clip that stops the
boosted overshoot over-deviating the carrier. The clip is why de-emphasis later
cannot undo the boost cleanly, and that residue is the bright outline along
every hard edge on a VHS tape.

**4. Phase integral.** Frequency has to be integrated before anything can be
modulated. Hillis-Steele inclusive scan along each line, 11 passes. Only the
deviation term accumulates; the carrier term stays analytic so float32 never has
to hold a large phase.

**5. Modulator, heads, tape.** The carrier is generated from the accumulated
phase and put through what the magnetics do: a bandpass with a rising
differentiating slope and gap loss at the top, particle noise, azimuth-rejected
crosstalk from the neighbouring track, and envelope loss where the oxide has
shed. The transport's timing error is applied *here*, by reading the tape at a
fractional sample offset — which displaces sync, picture and burst together.

**6. Limiter and discriminator.** The limiter normalises to unit amplitude,
discarding amplitude entirely. A delay-line discriminator multiplies the carrier
by itself delayed one sample; low-passed that gives `cos(2πf/fs)`, and `acos`
inverts the modulator exactly. Because amplitude is gone, a dropout does not go
dark — there is only noise left to normalise, and it comes up full scale.

**7. De-emphasis and dropout compensation.** The inverse shelf, plus the 1H
delay line that substitutes the previous line where the RF envelope collapsed.

**8. Colour under.** Chroma never sees the modulator. It is heterodyned down to
627 kHz, band-limited to about ±500 kHz — roughly 40 lines of colour resolution
against 240 for luma — recorded direct, and heterodyned back up. The local
oscillator carries the transport's timing error, so speed instability lands on
subcarrier phase.

**9. Composite out.** Luma and chroma are summed onto one wire, through the
machine's own chroma output bandpass. Cross-colour and dot crawl follow from the
sum, not from a pattern.

**10. Sync separator.** The receiver slices below blanking and hunts for the
edge. An AFC flywheel smooths the correction, which is why the picture bends
rather than every line jumping independently.

**11. Decoder.** Notch or comb Y/C separation, quadrature demodulation against a
subcarrier regenerated from the burst, then the PAL delay line. Because V is
transmitted with alternating sign, phase error rotates adjacent lines in
opposite directions and cancels in the sum — a saturation error instead of a hue
error. Detune the delay line and the cancellation fails on alternate lines:
Hanover bars.

**12. CRT and glass.** The beam lands where the sync separator said the line
starts. The screen is 2×288 = 576 display lines; each field scans only its own
alternate set, and the other set is the previous field's phosphor still glowing.
Because the two fields were scanned a field-time (20 ms) apart, a moving edge
sits at a different place on line *n* than on line *n+1* — that offset between
alternate lines is **combing**, and it falls out of the weave rather than being
drawn on. Static content shows the interline shimmer (line twitter); motion
shows combing. The **Interlace** control (Monitor group) blends between this
woven output and a progressive one that scans every line every field — with it
at 0, adjacent output lines are byte-identical; at 1 they differ by the two
fields (measured line-to-line mean difference ~0.25 on picture content). The front of the tube adds beam misconvergence that grows toward the
corners (a real registration error, so it fringes the burned-in OSD too), a
shadow mask and a raster that are *not* mathematically uniform — line spacing
wanders, beam current varies line to line, mask cells vary and stagger — and
both the mask and the scanlines wash out where the beam runs hot, the way a real
tube blooms. Nothing in the grid is a clean repeating pattern.

Every noise source — sensor grain, FM hash, particle noise, dropouts, front
grain — is reseeded every field, so the static genuinely changes frame to frame
instead of cycling. (An earlier build reused the 8-field subcarrier counter as
the noise seed, which made the grain repeat every 8 fields; the seed is now
independent of the carrier.) Sensor noise is weighted into the shadows, where a
fixed noise floor is a bigger fraction of the signal, and a bright highlight
drags a horizontal comet to the right as the video amplifier fails to slew back
down — the classic streak off a ceiling light.

### Does it actually work?

`E-E BYPASS` is the machine's electronics-to-electronics mode — the signal goes
through everything except the tape. With the PAL comb decoder, a flat colour bar
comes back out at **0.549–0.554** where it went in at 0.552. That 0.5% ripple is
the whole encode/modulate/demodulate/decode round trip, and it is the reason to
believe the degradation in the other presets is coming from the tape and not
from a bug.

Switch that same setup to the notch decoder and the bar spreads to 0.35–0.749.
That is genuine cross-luminance, and it is what a notch decoder does.

`CHAIN.probe(stage, line, x0, count)` reads any stage's waveform back out —
`sig`, `pre`, `rf`, `dem`, `lum`, `chr`, `cmp`, `yuv`, `sensorA`. Debugging a
signal chain means looking at the signal.

## The C.A.T.

Modelled on the Cosmonaut Assistance Tool from Lunar Software's *Routine* — the
handheld the game describes as a cross between a VHS camera and a radar speed
gun, bulky 1980s hardware that happens to be on the moon. Square screen,
monochrome white character generator, everything diegetic. The **UV** button is
the Ultraview module: the tube swaps for a UV-sensitive one, the picture goes
purple monochrome and short-wavelength returns come back bright.

The OSD is deliberately sparse: mode + timecode top-left, datestamp and battery
top-right, and two bracketed readout boxes at the bottom (tape-counter minutes
and seconds). It is keyed into the video at the encoder, not overlaid at the
end, so it bleeds, smears and picks up colour fringing exactly like a burned-in
camcorder datestamp — the whole point of the CAT's diegetic display. Every mark
carries a dark keyline so the white survives being keyed over a white
background, the way a real character generator did.

## Controls

**REC** records off the final canvas (MP4 on Safari, WebM elsewhere) with the
tape audio mixed in. **FRAME** grabs a PNG. **CAM** flips front/rear. **UV**
toggles Ultraview. **TRK** is a real tracking control — it moves the head off
the centre of the track, and everything downstream reacts. **SERVICE** opens the
full parameter set, grouped as a service manual would group it: camera head,
record chain (including *Highlight streak*), bandwidth, transport, receiver,
monitor (including *Interlace* and *Misconverge*).

Tape stocks: `NEW STOCK`, `SP PLAYED`, `LP WORN`, `ARCHIVE 82`, `BAD SPLICE`,
`E-E BYPASS`.

Faults perturb physical quantities and let the chain decide what that looks
like — servo unlock, field sync loss, chroma circuit failure, head clog, oxide
shed, tape damage, transport stall, AGC hunt, burst phase error. All firable by
hand from the service menu.

## Honest limits

- The tape is modelled at the level of its transfer function and noise, not as
  magnetic domains. There is no hysteresis or Preisach model.
- The head channel is a windowed-sinc FIR fitted to the shape of the real
  response (rising slope, gap loss), not a derivation from head geometry.
- Vertical sync is simplified: broad and equalising pulses are present and
  removing them genuinely breaks the field lock, but the full 625-line
  equalising sequence is not reproduced line for line.
- Luma and chroma are recorded to one track rather than modelling the helical
  scan's two heads as separate physical paths; head switching is applied as an
  envelope and timing discontinuity at the field boundary.

## Files

```
index.html      shell, chassis CSS, service menu
signal.js       the stages, as GLSL, with the system constants
chain.js        buffers, filter design, stage order, probe
osd.js          character generator
app.js          transport, faults, audio, capture, panel
sw.js           network-first service worker
serve.js        HTTPS dev server + cert generation
tools/gen-icons.js
```

Bump `APP_VER` in `app.js` and `CACHE` in `sw.js` together on every change, or
the phone will run a cached build and look unfixed.
