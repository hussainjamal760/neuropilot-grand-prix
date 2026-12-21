// The AI lab: Claude as race commentator (with a voice), driving style from a
// sentence, and a driver that learns a circuit by evolution in a background worker.
import { CONFIG, DRIVER_DEFAULTS } from "./brain.js";

const use = (name) => (window.claude?.use ? window.claude.use(name).catch(() => null) : Promise.resolve(null));

// ---- Claude commentator -----------------------------------------------------------
export const commentator = {
  sample: null, tts: null, enabled: false, voice: false, language: "English",
  busy: false, lastT: -99, pending: [], onLine: null, onStatus: null,
  async init() {
    this.sample = await use("sample");
    this.tts = await use("tts");
    this.onStatus?.();
  },
  available() { return !!this.sample; },
  voiceAvailable() { return !!this.tts || "speechSynthesis" in window; },
  note(text) {
    this.pending.push(text);
    if (this.pending.length > 8) this.pending.shift();
  },
  // Ask for one or two sentences about what just happened; at most every 9 race seconds
  async maybeCall(race, focus, now) {
    if (!this.enabled || !this.sample || this.busy || !this.pending.length) return;
    if (race.raceT - this.lastT < 9 && !this.pending.some((p) => /takes the flag|retires|Contact|hits/.test(p))) return;
    this.busy = true;
    this.lastT = race.raceT;
    const events = this.pending.splice(0);
    const order = race.order().map((r, i) => `P${i + 1} ${r.name}${r.retired ? " (retired)" : r.finished ? " (finished)" : ""} lap ${Math.min(race.laps, r.lap + 1)}/${race.laps}, ${r.crashes + r.offs} incidents`).join("; ");
    const l = focus.last;
    const brain = l ? `${focus.name}: ${(l.s.speed * 3.6).toFixed(0)} km/h, rules active ${l.out.active.join(", ") || "none"}, network asked steer ${l.proposed.steer.toFixed(2)} throttle ${l.proposed.throttle.toFixed(2)} brake ${l.proposed.brake.toFixed(2)}, car did steer ${l.final.steer.toFixed(2)} throttle ${l.final.throttle.toFixed(2)} brake ${l.final.brake.toFixed(2)}.` : "";
    const prompt = [
      "You are the TV commentator for NeuroPilot Grand Prix, a race between AI drivers.",
      "Pure RL is a neural network with no safety rules. Rules only is a hand-written driver checked by 13 rules. NeuroPilot is the same neural network, with the 13 rules (fuzzy braking, A* detours around tyre stacks) checking every action. A human player may be racing as You.",
      `Race time ${race.raceT.toFixed(1)} s. Standings: ${order}.`,
      `What just happened: ${events.join(" | ")}`,
      brain ? `Inside the car on camera: ${brain}` : "",
      `Write one or two short, lively sentences of live commentary in ${this.language === "Roman Urdu" ? "Roman Urdu (Urdu written in Latin letters, with English racing terms)" : "English"}. Mention a rule or the network only if it explains the moment. Use only the facts given. No emoji, no quotation marks.`,
    ].join("\n");
    try {
      const out = await this.sample(prompt, { cache: false, modelTier: "default" });
      const text = (out.text || "").replace(/\s+/g, " ").trim().slice(0, 320);
      if (text) {
        this.onLine?.(text);
        if (this.voice) this.speak(text);
      }
    } catch (err) {
      if (err?.code === "not_granted") { this.enabled = false; this.sample = null; this.onStatus?.("Claude commentary was turned off for this page."); }
      else if (err?.code === "rate_limited") this.lastT = race.raceT + 20;
    } finally {
      this.busy = false;
    }
  },
  speak(text) {
    if (this.tts) {
      this.tts.speak(text, { rate: 1.15, language: this.language === "Roman Urdu" ? "ur" : "en" }).catch((e) => {
        if (e?.code === "not_granted") { this.tts = null; this.onStatus?.(); }
      });
    } else if ("speechSynthesis" in window) {
      try {
        speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(text);
        u.rate = 1.1;
        speechSynthesis.speak(u);
      } catch { /* speech unavailable */ }
    }
  },
  stop() {
    try { this.tts?.stop(); } catch { /* nothing playing */ }
    try { speechSynthesis?.cancel(); } catch { /* nothing playing */ }
  },
};

// ---- Driving style from a sentence ---------------------------------------------------
// The knobs a sentence can turn, with safe ranges. Rules settings apply to every shielded car.
export const STYLE_KNOBS = {
  overspeedLatAccel: { label: "Corner speed the rules allow", unit: "m/s²", min: 4, max: 9, def: CONFIG.overspeedLatAccel, target: CONFIG },
  overspeedMargin: { label: "Overspeed tolerance", unit: "×", min: 1.0, max: 1.4, def: CONFIG.overspeedMargin, target: CONFIG },
  obstacleAhead: { label: "Reacts to obstacles from", unit: "m", min: 12, max: 35, def: CONFIG.obstacleAhead, target: CONFIG },
  nearEdge: { label: "Edge safety margin", unit: "m", min: 0.8, max: 2.5, def: CONFIG.nearEdge, target: CONFIG },
  aLat: { label: "Rules-only corner grip", unit: "m/s²", min: 3, max: 9, def: DRIVER_DEFAULTS.aLat, target: "driver" },
  cap: { label: "Rules-only top speed", unit: "of max", min: 0.6, max: 1.0, def: DRIVER_DEFAULTS.cap, target: "driver" },
};

export const PRESETS = {
  aggressive: { overspeedLatAccel: 8, overspeedMargin: 1.3, obstacleAhead: 16, nearEdge: 1.0, aLat: 7.5, cap: 0.95 },
  careful: { overspeedLatAccel: 4.5, overspeedMargin: 1.05, obstacleAhead: 30, nearEdge: 2.2, aLat: 3.8, cap: 0.7 },
  default: Object.fromEntries(Object.entries(STYLE_KNOBS).map(([k, v]) => [k, v.def])),
};

// Offline: a few words map to presets
export function styleFromWords(text) {
  const t = text.toLowerCase();
  if (/(aggress|fast|faster|tez|attack|push|risk|bold|jaldi)/.test(t)) return { values: PRESETS.aggressive, why: "Read as: drive faster and brake later." };
  if (/(careful|safe|slow|dheere|ahista|calm|gentle|cautious|bacha)/.test(t)) return { values: PRESETS.careful, why: "Read as: slow down and leave more room." };
  if (/(reset|default|normal|wapis)/.test(t)) return { values: PRESETS.default, why: "Back to the trained settings." };
  return null;
}

export async function styleFromClaude(text) {
  const sample = await use("sample");
  if (!sample) return null;
  const knobs = Object.entries(STYLE_KNOBS).map(([k, v]) => `${k}: ${v.label}, ${v.min} to ${v.max} ${v.unit}, default ${v.def}`).join("\n");
  const prompt = [
    "Turn a racing team's instruction into settings for an AI race car's safety rules.",
    `Settings (higher corner speed and tolerance = more aggressive; larger obstacle distance and edge margin = more careful):\n${knobs}`,
    `Instruction (may be English or Roman Urdu): ${text.slice(0, 300)}`,
    'Reply with JSON only: {"values": {every setting name: number in range}, "why": "one short sentence in the instruction\'s language explaining what changes"}',
  ].join("\n\n");
  const out = await sample.json(prompt, { modelTier: "default" });
  if (!out || typeof out !== "object" || typeof out.values !== "object") return null;
  return out;
}

export function applyStyle(values, driverGenes) {
  const applied = {};
  for (const [k, knob] of Object.entries(STYLE_KNOBS)) {
    const v = Number(values?.[k]);
    if (!isFinite(v)) continue;
    const x = Math.max(knob.min, Math.min(knob.max, v));
    if (knob.target === "driver") driverGenes[k] = x;
    else knob.target[k] = x;
    applied[k] = x;
  }
  return applied;
}

// ---- Evolution -------------------------------------------------------------------------
export const LEARNER_START = { kOffset: 1.1, kHeading: 0.45, aLat: 2.6, cap: 0.55 };

export function evolve(spec, { generations = 14, onGen, onDone }) {
  const worker = new Worker(new URL("./evolve-worker.js", import.meta.url), { type: "module" });
  worker.onmessage = ({ data }) => (data.type === "gen" ? onGen(data) : (onDone(data), worker.terminate()));
  worker.onerror = (e) => { onDone({ error: e.message || "The training worker stopped." }); worker.terminate(); };
  worker.postMessage({ spec: { ...spec, obstacles: [] }, generations, start: LEARNER_START, shielded: false, seed: Math.floor(Math.random() * 1e6) });
  return () => worker.terminate();
}
