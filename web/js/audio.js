// All game sound, synthesised with the Web Audio API: no audio files.
// Engines (focused car plus the nearest rivals), tyres, wind, kerbs, rain, impacts,
// start lights, a finish sting, and an original synthwave soundtrack.
import { V_MAX, WHEELBASE } from "./sim.js";

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const mtof = (m) => 440 * 2 ** ((m - 69) / 12);
const GEARS = 6;

// Engine speed from road speed: six gears, each sweeping 30-100% of the rev range
export function revs(v) {
  if (v < 0.3) return { rpm: 0.12, gear: 0 };
  const span = V_MAX / GEARS;
  const gear = Math.min(GEARS, 1 + Math.floor(v / span));
  const frac = gear === GEARS ? Math.min(1, (v - span * (GEARS - 1)) / span) : (v % span) / span;
  return { rpm: clamp(0.3 + frac * 0.7, 0, 1), gear };
}

function noiseBuffer(ctx, seconds = 2) {
  const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * seconds), ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  return buf;
}

function impulse(ctx, seconds = 2.4, decay = 3) {
  const len = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len) ** decay;
  }
  return buf;
}

function shaperCurve(k) {
  const n = 1024;
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.tanh(k * x) / Math.tanh(k);
  }
  return curve;
}

// ---- One engine ---------------------------------------------------------------------------
class EngineVoice {
  constructor(ctx, out, noise, rich) {
    this.ctx = ctx;
    // A raspy harmonic stack for the exhaust note
    const real = new Float32Array(16);
    const imag = new Float32Array(16);
    const amps = [0, 1, 0.75, 0.55, 0.42, 0.36, 0.22, 0.2, 0.12, 0.1, 0.07, 0.06, 0.04, 0.03, 0.02, 0.02];
    amps.forEach((a, i) => (imag[i] = a));
    const wave = ctx.createPeriodicWave(real, imag);

    this.mix = ctx.createGain();
    this.main = ctx.createOscillator();
    this.main.setPeriodicWave(wave);
    this.main.connect(this.mix);
    this.sub = ctx.createOscillator();
    this.sub.type = "sine";
    const subG = ctx.createGain();
    subG.gain.value = 0.7;
    this.sub.connect(subG).connect(this.mix);
    this.oscs = [this.main, this.sub];
    if (rich) {
      this.top = ctx.createOscillator();
      this.top.type = "sawtooth";
      this.top.detune.value = 7;
      const topG = ctx.createGain();
      topG.gain.value = 0.22;
      this.top.connect(topG).connect(this.mix);
      this.oscs.push(this.top);
      // Gear whine, quiet and high
      this.whine = ctx.createOscillator();
      this.whine.type = "sine";
      this.whineG = ctx.createGain();
      this.whineG.gain.value = 0;
      this.whine.connect(this.whineG);
      this.oscs.push(this.whine);
    }
    // Intake roar: band-passed noise
    this.intake = ctx.createBufferSource();
    this.intake.buffer = noise;
    this.intake.loop = true;
    this.intakeF = ctx.createBiquadFilter();
    this.intakeF.type = "bandpass";
    this.intakeF.Q.value = 1.2;
    this.intakeG = ctx.createGain();
    this.intakeG.gain.value = 0;
    this.intake.connect(this.intakeF).connect(this.intakeG).connect(this.mix);

    this.shaper = ctx.createWaveShaper();
    this.shaper.curve = shaperCurve(2.2);
    this.shaper.oversample = "2x";
    this.filter = ctx.createBiquadFilter();
    this.filter.type = "lowpass";
    this.filter.Q.value = 1.6;
    this.gain = ctx.createGain();
    this.gain.gain.value = 0;
    this.pan = ctx.createStereoPanner();
    this.mix.connect(this.shaper).connect(this.filter).connect(this.gain).connect(this.pan).connect(out);
    if (this.whineG) this.whineG.connect(this.pan);
    for (const o of this.oscs) o.start();
    this.intake.start(0, Math.random() * 1.5);
    this.lastGear = 0;
    this.lastThrottle = 0;
    this.noise = noise;
    this.out = out;
  }

  set(now, v, throttle, level, pan) {
    const { rpm, gear } = revs(v);
    const f = 42 + rpm * 215;
    const t = this.ctx.currentTime;
    const glide = gear !== this.lastGear ? 0.05 : 0.035;
    this.main.frequency.setTargetAtTime(f, t, glide);
    this.sub.frequency.setTargetAtTime(f / 2, t, glide);
    if (this.top) this.top.frequency.setTargetAtTime(f * 2, t, glide);
    if (this.whine) {
      this.whine.frequency.setTargetAtTime(900 + v * 55, t, 0.1);
      this.whineG.gain.setTargetAtTime(level * 0.012 * (v / V_MAX), t, 0.1);
    }
    this.intakeF.frequency.setTargetAtTime(300 + rpm * 1400, t, 0.05);
    this.intakeG.gain.setTargetAtTime(0.05 + throttle * 0.35, t, 0.06);
    this.filter.frequency.setTargetAtTime(380 + rpm * 900 + throttle * 2100, t, 0.06);
    let g = level * (0.45 + throttle * 0.4 + rpm * 0.25);
    // Upshift: the ignition cuts for an instant
    if (gear > this.lastGear && this.lastGear > 0 && throttle > 0.4) {
      this.gain.gain.cancelScheduledValues(t);
      this.gain.gain.setValueAtTime(this.gain.gain.value, t);
      this.gain.gain.linearRampToValueAtTime(g * 0.35, t + 0.03);
      this.gain.gain.linearRampToValueAtTime(g, t + 0.11);
    } else {
      this.gain.gain.setTargetAtTime(g, t, 0.05);
    }
    // Lifting off at high revs: a few exhaust pops
    if (this.lastThrottle > 0.65 && throttle < 0.15 && rpm > 0.55 && level > 0.05) this.pops(level);
    this.pan.pan.setTargetAtTime(pan, t, 0.05);
    this.lastGear = gear;
    this.lastThrottle = throttle;
  }

  pops(level) {
    const ctx = this.ctx;
    const n = 2 + Math.floor(Math.random() * 3);
    for (let i = 0; i < n; i++) {
      const t = ctx.currentTime + 0.04 + Math.random() * 0.35;
      const src = ctx.createBufferSource();
      src.buffer = this.noise;
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.value = 220 + Math.random() * 260;
      bp.Q.value = 2;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(level * 1.4, t + 0.004);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.07);
      src.connect(bp).connect(g).connect(this.pan);
      src.start(t, Math.random(), 0.09);
    }
  }

  silence() {
    this.gain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.08);
    if (this.whineG) this.whineG.gain.setTargetAtTime(0, this.ctx.currentTime, 0.08);
  }
}

// ---- Soundtrack -----------------------------------------------------------------------------
// An original 16-bar loop in A minor at 116 bpm: Am F C G, with arpeggios, a pad, a bass line,
// drums, and a lead melody in the second half.
const CHORDS = [
  { root: 45, tones: [57, 60, 64] }, // Am
  { root: 41, tones: [53, 57, 60] }, // F
  { root: 48, tones: [55, 60, 64] }, // C
  { root: 43, tones: [55, 59, 62] }, // G
];
const ARP = [0, 1, 2, 3, 2, 1, 0, 1, 0, 1, 2, 3, 2, 3, 2, 1];
const BASS = [0, 0, 12, 0, 0, 12, 0, 7];
// [step within the 8 lead bars (16ths), midi note, length in steps]
const LEAD = [
  [0, 76, 4], [4, 74, 2], [6, 72, 2], [8, 69, 6], [14, 72, 2],
  [16, 69, 4], [20, 72, 4], [24, 74, 4], [28, 72, 4],
  [32, 76, 6], [38, 79, 2], [40, 76, 4], [44, 74, 4],
  [48, 74, 8], [56, 71, 4], [60, 74, 4],
  [64, 76, 4], [68, 81, 4], [72, 79, 4], [76, 76, 4],
  [80, 77, 6], [86, 76, 2], [88, 72, 8],
  [96, 79, 4], [100, 76, 4], [104, 72, 4], [108, 76, 4],
  [112, 74, 12],
];
const BPM = 116;

class Music {
  constructor(ctx, out, noise) {
    this.ctx = ctx;
    this.noise = noise;
    this.bus = ctx.createGain();
    this.bus.gain.value = 0;
    this.bus.connect(out);
    this.verb = ctx.createConvolver();
    this.verb.buffer = impulse(ctx);
    const verbG = ctx.createGain();
    verbG.gain.value = 0.32;
    this.verb.connect(verbG).connect(this.bus);
    this.delay = ctx.createDelay(1);
    this.delay.delayTime.value = (60 / BPM) * 0.75;
    const fb = ctx.createGain();
    fb.gain.value = 0.32;
    const delG = ctx.createGain();
    delG.gain.value = 0.3;
    this.delay.connect(fb).connect(this.delay);
    this.delay.connect(delG).connect(this.bus);
    this.step = 0;
    this.next = 0;
    this.timer = null;
    this.intensity = "menu";
  }

  start() {
    if (this.timer) return;
    this.next = this.ctx.currentTime + 0.1;
    this.timer = setInterval(() => this.schedule(), 25);
  }
  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }
  setLevel(level, fade = 0.8) {
    if (level === this.level) return;
    this.level = level;
    this.bus.gain.cancelScheduledValues(this.ctx.currentTime);
    this.bus.gain.setTargetAtTime(level, this.ctx.currentTime, fade / 3);
  }

  schedule() {
    const sixteenth = 60 / BPM / 4;
    while (this.next < this.ctx.currentTime + 0.12) {
      this.play(this.step, this.next, sixteenth);
      this.next += sixteenth;
      this.step = (this.step + 1) % 256;
    }
  }

  env(g, t, peak, attack, hold, release) {
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(peak, t + attack);
    g.gain.setValueAtTime(peak, t + attack + hold);
    g.gain.exponentialRampToValueAtTime(0.0001, t + attack + hold + release);
  }

  tone(type, freq, t, dur, peak, { attack = 0.005, release = 0.08, cutoff = 4000, detune = 0, verb = 0, delay = 0 } = {}) {
    const ctx = this.ctx;
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.value = freq;
    o.detune.value = detune;
    const f = ctx.createBiquadFilter();
    f.type = "lowpass";
    f.frequency.value = cutoff;
    const g = ctx.createGain();
    this.env(g, t, peak, attack, Math.max(0, dur - attack), release);
    o.connect(f).connect(g).connect(this.bus);
    if (verb) { const s = ctx.createGain(); s.gain.value = verb; g.connect(s).connect(this.verb); }
    if (delay) { const s = ctx.createGain(); s.gain.value = delay; g.connect(s).connect(this.delay); }
    o.start(t);
    o.stop(t + dur + release + 0.05);
  }

  hit(t, { freq, type = "bandpass", q = 0.8, peak, decay }) {
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    const g = ctx.createGain();
    g.gain.setValueAtTime(peak, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + decay);
    src.connect(f).connect(g).connect(this.bus);
    src.start(t, Math.random() * 1.5, decay + 0.05);
  }

  kick(t, peak) {
    const ctx = this.ctx;
    const o = ctx.createOscillator();
    o.frequency.setValueAtTime(150, t);
    o.frequency.exponentialRampToValueAtTime(42, t + 0.12);
    const g = ctx.createGain();
    g.gain.setValueAtTime(peak, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.32);
    o.connect(g).connect(this.bus);
    o.start(t);
    o.stop(t + 0.35);
  }

  play(step, t, s16) {
    const race = this.intensity === "race";
    const bar = Math.floor(step / 16);
    const inBar = step % 16;
    const chord = CHORDS[bar % 4];
    const leadHalf = bar >= 8;

    // Drums
    if (inBar % 4 === 0) this.kick(t, race ? 0.9 : bar % 8 < 2 ? 0 : 0.55);
    if (inBar === 4 || inBar === 12) {
      this.hit(t, { freq: 1800, peak: race ? 0.35 : 0.22, decay: 0.16 });
      this.tone("triangle", 190, t, 0.02, race ? 0.18 : 0.1, { release: 0.06 });
    }
    if (inBar % 2 === 0 || race) this.hit(t, { freq: 8000, type: "highpass", q: 0.5, peak: inBar % 4 === 2 ? 0.12 : 0.06, decay: 0.04 });

    // Bass, eighth notes
    if (inBar % 2 === 0) {
      const n = chord.root + BASS[inBar / 2];
      this.tone("sawtooth", mtof(n), t, s16 * 1.6, 0.2, { cutoff: 420 + (inBar === 0 ? 300 : 0), release: 0.06 });
    }

    // Pad, held for the bar
    if (inBar === 0) {
      const dur = s16 * 16;
      for (const m of chord.tones) {
        for (const d of [-9, 9]) this.tone("sawtooth", mtof(m), t, dur * 0.95, 0.035, { attack: 0.35, release: 0.7, cutoff: 1300, detune: d, verb: 0.9 });
      }
    }

    // Arpeggio, sixteenths, one octave up
    const tones = [...chord.tones, chord.tones[0] + 12];
    const arpOn = bar % 16 >= 2;
    if (arpOn) this.tone("square", mtof(tones[ARP[inBar]] + 12), t, s16 * 0.55, 0.045, { cutoff: 2600, release: 0.05, delay: 0.7 });

    // Lead melody in bars 9-16
    if (leadHalf) {
      const local = step - 128;
      for (const [at, m, len] of LEAD) {
        if (at === local) {
          this.tone("sawtooth", mtof(m), t, s16 * len * 0.92, 0.07, { attack: 0.02, release: 0.18, cutoff: 3000, verb: 0.6, delay: 0.25 });
          this.tone("square", mtof(m), t, s16 * len * 0.92, 0.03, { attack: 0.02, release: 0.18, cutoff: 2200, detune: 6 });
        }
      }
    }
  }
}

// ---- The mixer ------------------------------------------------------------------------------
export function createAudio() {
  const a = {
    ctx: null, sfxOn: true, musicOn: true, sfxVolume: 0.8, musicVolume: 0.6,
    engines: new Map(), wasLights: 0,

    unlock() {
      if (this.ctx) {
        if (this.ctx.state === "suspended") this.ctx.resume();
        return;
      }
      try { this.build(); } catch { this.ctx = null; }
    },

    build() {
      const ctx = (this.ctx = new AudioContext());
      this.noise = noiseBuffer(ctx);
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -14;
      comp.ratio.value = 4;
      comp.connect(ctx.destination);
      this.master = ctx.createGain();
      this.master.gain.value = 0.9;
      this.master.connect(comp);
      this.out = comp;
      this.sfx = ctx.createGain();
      this.sfx.gain.value = this.sfxOn ? this.sfxVolume : 0;
      this.sfx.connect(this.master);
      this.music = new Music(ctx, this.master, this.noise);
      this.music.start();

      const loop = (filterType, freq, q) => {
        const src = ctx.createBufferSource();
        src.buffer = this.noise;
        src.loop = true;
        const f = ctx.createBiquadFilter();
        f.type = filterType;
        f.frequency.value = freq;
        f.Q.value = q;
        const g = ctx.createGain();
        g.gain.value = 0;
        src.connect(f).connect(g).connect(this.sfx);
        src.start(0, Math.random());
        return { f, g };
      };
      this.wind = loop("lowpass", 700, 0.4);
      this.rain = loop("highpass", 3500, 0.3);
      // Tyre squeal: resonant noise with a wobble
      this.squeal = loop("bandpass", 1500, 9);
      const lfo = ctx.createOscillator();
      lfo.frequency.value = 6.5;
      const lfoG = ctx.createGain();
      lfoG.gain.value = 180;
      lfo.connect(lfoG).connect(this.squeal.f.frequency);
      lfo.start();
      // Kerb rumble: a fast buzz
      const kerbO = ctx.createOscillator();
      kerbO.type = "square";
      kerbO.frequency.value = 38;
      const kerbF = ctx.createBiquadFilter();
      kerbF.type = "lowpass";
      kerbF.frequency.value = 260;
      this.kerbG = ctx.createGain();
      this.kerbG.gain.value = 0;
      kerbO.connect(kerbF).connect(this.kerbG).connect(this.sfx);
      kerbO.start();
      this.kerbO = kerbO;
      this.applyLevels();
    },

    applyLevels() {
      if (!this.ctx) return;
      const t = this.ctx.currentTime;
      this.sfx.gain.setTargetAtTime(this.sfxOn ? this.sfxVolume : 0, t, 0.1);
    },
    setSfx(on) { this.sfxOn = on; this.applyLevels(); },
    setMusic(on) { this.musicOn = on; },
    suspend() { this.ctx?.suspend(); },
    resume() { this.ctx?.resume(); },

    engine(id, rich) {
      let e = this.engines.get(id);
      if (!e) {
        e = new EngineVoice(this.ctx, this.sfx, this.noise, rich);
        this.engines.set(id, e);
      }
      return e;
    },

    // Called every frame
    update({ race, focusId, pose, listener, screen, phase, rain, camera }) {
      if (!this.ctx) return;
      const t = this.ctx.currentTime;
      // Music: full in the menu, ducked under the engines in a race
      const musicLevel = !this.musicOn ? 0 : (screen === "home" ? 0.55 : phase === "racing" ? 0.22 : 0.4) * this.musicVolume;
      this.music.intensity = screen === "home" ? "menu" : "race";
      this.music.setLevel(musicLevel);

      const active = screen === "race" && race && phase !== "loading";
      const focus = active ? race.racers.find((r) => r.id === focusId) : null;
      const used = new Set();
      if (focus) {
        // Focused car, close up; the nearest three rivals by distance to the camera
        const fp = pose(focus);
        const thr = focus.respawn > 0 || focus.retired ? 0 : focus.last?.final.throttle ?? 0;
        const near = camera === "cockpit" ? 1.15 : camera === "tv" || camera === "heli" ? 0.55 : 0.9;
        this.engine(focus.id, true).set(t, focus.retired ? 0 : fp.v, thr, 0.2 * near, 0);
        used.add(focus.id);
        const others = race.racers
          .filter((r) => r !== focus && !r.retired && r.respawn <= 0)
          .map((r) => ({ r, p: pose(r) }))
          .map((o) => ({ ...o, d: Math.hypot(o.p.x - listener.x, o.p.y - listener.y) }))
          .filter((o) => o.d < 70)
          .sort((x, y) => x.d - y.d)
          .slice(0, 3);
        for (const { r, p, d } of others) {
          const level = 0.16 / (1 + d / 7);
          const ang = Math.atan2(p.y - listener.y, p.x - listener.x) - listener.h;
          this.engine(r.id, false).set(t, p.v, r.last?.final.throttle ?? 0, level, clamp(Math.sin(ang), -0.8, 0.8));
          used.add(r.id);
        }
        // Tyres: lateral load beyond grip, wet sliding, or locked brakes
        const latAcc = (fp.v * fp.v / WHEELBASE) * Math.abs(Math.tan(fp.steer || 0));
        const lock = (focus.last?.final.brake ?? 0) > 0.7 && fp.v > 14 ? 0.55 : 0;
        const squeal = focus.respawn > 0 ? 0 : Math.max(clamp((latAcc - 9) / 7, 0, 1), focus.car.sliding ? 0.9 : 0, lock);
        this.squeal.g.gain.setTargetAtTime(squeal * 0.09, t, 0.06);
        this.squeal.f.frequency.setTargetAtTime(1300 + fp.v * 12, t, 0.1);
        // Wind and rain
        const sp = fp.v / V_MAX;
        this.wind.g.gain.setTargetAtTime(sp * sp * 0.16, t, 0.2);
        this.wind.f.frequency.setTargetAtTime(400 + sp * 1600, t, 0.2);
        // Kerbs: the last metre of road on either side
        const lat = Math.abs(focus.last?.s.lateralOffset ?? 0);
        const hw = race.track.halfWidth;
        const onKerb = lat > hw - 1.1 && fp.v > 4 && focus.respawn <= 0;
        this.kerbG.gain.setTargetAtTime(onKerb ? 0.09 : 0, t, 0.03);
        this.kerbO.frequency.setTargetAtTime(20 + fp.v * 1.4, t, 0.05);
      } else {
        this.squeal.g.gain.setTargetAtTime(0, t, 0.1);
        this.wind.g.gain.setTargetAtTime(0, t, 0.2);
        this.kerbG.gain.setTargetAtTime(0, t, 0.05);
      }
      this.rain.g.gain.setTargetAtTime(rain && screen === "race" ? 0.05 : rain ? 0.025 : 0, t, 0.4);
      for (const [id, e] of this.engines) if (!used.has(id)) e.silence();
      // Voices for cars no longer in the race are dropped
      if (race && this.engines.size > 14) {
        for (const [id] of this.engines) if (!race.racers.some((r) => r.id === id)) this.engines.delete(id);
      }
    },

    // Crashes, contact, dropped tyre stacks: louder when close to the camera
    event(ev, listener) {
      if (!this.ctx || !this.sfxOn) return;
      const d = Math.hypot(ev.x - listener.x, ev.y - listener.y);
      const level = 1 / (1 + d / 12);
      if (level < 0.04) return;
      const ctx = this.ctx;
      const t = ctx.currentTime;
      const burst = (freq, q, peak, decay, type = "lowpass") => {
        const src = ctx.createBufferSource();
        src.buffer = this.noise;
        const f = ctx.createBiquadFilter();
        f.type = type;
        f.frequency.value = freq;
        f.Q.value = q;
        const g = ctx.createGain();
        g.gain.setValueAtTime(peak * level, t);
        g.gain.exponentialRampToValueAtTime(0.0001, t + decay);
        src.connect(f).connect(g).connect(this.sfx);
        src.start(t, Math.random(), decay + 0.05);
      };
      const thump = (from, to, peak, decay) => {
        const o = ctx.createOscillator();
        o.frequency.setValueAtTime(from, t);
        o.frequency.exponentialRampToValueAtTime(to, t + decay * 0.6);
        const g = ctx.createGain();
        g.gain.setValueAtTime(peak * level, t);
        g.gain.exponentialRampToValueAtTime(0.0001, t + decay);
        o.connect(g).connect(this.sfx);
        o.start(t);
        o.stop(t + decay + 0.05);
      };
      if (ev.type === "crash") {
        thump(130, 38, 0.9, 0.5);
        burst(900, 0.7, 0.8, 0.45);
        burst(3200, 1.5, 0.25, 0.25, "bandpass");
      } else if (ev.type === "contact") {
        thump(220, 90, 0.4, 0.15);
        burst(1400, 3, 0.45, 0.12, "bandpass");
      } else if (ev.type === "drop") {
        thump(90, 45, 0.6, 0.3);
        burst(400, 0.8, 0.35, 0.25);
      }
    },

    // Start lights: a beep per red light, a higher one for lights out
    lights(on) {
      if (!this.ctx || on === this.wasLights) return;
      const go = on === 0 && this.wasLights === 5;
      this.wasLights = on;
      if (on === 0 && !go) return;
      this.beep(go ? 880 : 440, go ? 0.45 : 0.16, go ? 0.22 : 0.16);
    },
    beep(freq, dur, peak) {
      if (!this.ctx || !this.sfxOn) return;
      const ctx = this.ctx;
      const t = ctx.currentTime;
      const o = ctx.createOscillator();
      o.type = "square";
      o.frequency.value = freq;
      const f = ctx.createBiquadFilter();
      f.type = "lowpass";
      f.frequency.value = 2400;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(peak, t + 0.008);
      g.gain.setValueAtTime(peak, t + dur - 0.03);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(f).connect(g).connect(this.master);
      o.start(t);
      o.stop(t + dur + 0.05);
    },

    // Chequered flag: a short rising arpeggio
    fanfare() {
      if (!this.ctx || !this.sfxOn) return;
      [69, 73, 76, 81].forEach((m, i) => setTimeout(() => this.beep(mtof(m), i === 3 ? 0.6 : 0.14, 0.12), i * 120));
    },
  };
  return a;
}
