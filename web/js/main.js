// NeuroPilot Grand Prix 3D: boot, race loop, HUD, glass-box panel, input and sound.
import { DT, V_MAX } from "./sim.js";
import { makePolicy, fuzzyBrake, RULES, FACT_NAMES } from "./brain.js";
import { createRace, fmt, DRIVERS, HUMAN } from "./race.js";
import { World } from "./world3d.js";

const $ = (id) => document.getElementById(id);
const clip = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const lerpAngle = (a, b, t) => a + ((((b - a) % (2 * Math.PI)) + 3 * Math.PI) % (2 * Math.PI) - Math.PI) * t;

const STRATEGY = { CRUISE: "Cruise", EVADE: "Evading", RECOVER: "Recovering", OVERTAKE: "Overtaking" };
const FACT_LABEL = {
  speedHigh: "fast", speedLow: "slow", cornerAhead: "corner ahead", sharpTurn: "sharp turn",
  overspeedForCorner: "too fast for bend", nearEdge: "near edge", outsideTrack: "off track",
  driftingOutward: "drifting out", obstacleAhead: "something ahead", obstacleClose: "under 8 m",
  obstacleInPath: "obstacle in path", opponentNear: "car near", collisionRiskHigh: "collision risk",
  sideFreeLeft: "left free", sideFreeRight: "right free", stalled: "stalled",
  headingMisaligned: "misaligned", clearRoad: "clear road",
};
const CAMERAS = [["chase", "Chase"], ["cockpit", "Cockpit"], ["tv", "Trackside"], ["heli", "Helicopter"]];

const state = {
  tracks: [], policy: null, evalData: null,
  trackIndex: 1, mode: "watch", laps: 2, speed: 1, camera: "chase", focus: "hybrid", muted: false, sensors: true,
  phase: "loading", // loading | grid | lights | racing | done
  lightsT: 0, race: null, log: [],
};
const keys = new Set();
const prevPose = new Map();
let acc = 0;

function saved() {
  try { return JSON.parse(localStorage.getItem("neuropilot-gp3d") || "{}"); } catch { return {}; }
}
function save(patch) {
  try { localStorage.setItem("neuropilot-gp3d", JSON.stringify({ ...saved(), ...patch })); } catch { /* storage unavailable */ }
}

// ---- World ------------------------------------------------------------------
const canvas = $("race");
let world;
try {
  world = new World(canvas);
} catch (err) {
  $("bannerText").textContent = "This browser could not start 3D graphics";
  $("bannerSub").textContent = "Turn on hardware acceleration or WebGL, then reload the page.";
  throw err;
}

function setupRace() {
  const spec = state.tracks[state.trackIndex];
  state.race = createRace({ spec, policy: state.policy, mode: state.mode, laps: state.laps, onSay: say });
  if (!state.race.racers.some((r) => r.id === state.focus)) state.focus = state.mode === "human" ? "human" : "hybrid";
  world.build(state.race, $("tags"));
  prevPose.clear();
  acc = 0;
  state.phase = "grid";
  state.log = [];
  say(`Circuit ${state.trackIndex + 1}: ${Math.round(state.race.track.totalLength)} m, ${spec.obstacles.length} tyre stacks on the road, ${state.laps} lap${state.laps > 1 ? "s" : ""}.`);
  showBanner("Circuit " + (state.trackIndex + 1), state.mode === "human"
    ? "You start from pole. Arrow keys or WASD to drive."
    : "Three drivers, one network, one set of rules. Press Start race.", false, true);
  world.setLights(0);
  buildMinimap();
  renderTower();
  renderBrain();
  $("start").textContent = "Start race";
}

function startLights() {
  if (state.phase === "done" || !state.race) setupRace();
  state.phase = "lights";
  state.lightsT = 0;
  showBanner("", "", true, false);
  audio.start();
}

// ---- Commentary and banners ---------------------------------------------------
function say(text) {
  const race = state.race;
  const t = race && race.raceT > 0 && state.phase === "racing" ? fmt(race.raceT) + "  " : "";
  state.log.unshift(t + text);
  state.log.length = Math.min(state.log.length, 3);
  const el = $("ticker");
  el.replaceChildren(...state.log.map((line) => Object.assign(document.createElement("p"), { textContent: line })));
}

function showBanner(text, sub, lights, cta) {
  $("banner").hidden = !text && !lights;
  $("lights").hidden = !lights;
  $("bannerText").textContent = text;
  $("bannerText").hidden = !text;
  $("bannerSub").textContent = sub;
  $("bannerSub").hidden = !sub;
  $("bannerStart").hidden = !cta;
}

function finishRace() {
  state.phase = "done";
  const o = state.race.order();
  const human = state.race.racers.find((r) => r.id === "human");
  let sub = o.map((r, i) => `P${i + 1} ${r.name}${r.finished ? "" : r.retired ? " (retired)" : " (DNF)"}`).join(", ");
  if (human && human.finished) {
    const key = `best-${state.trackIndex}-${state.laps}`;
    const best = saved()[key];
    if (!best || human.finishT < best) save({ [key]: human.finishT });
    sub += `. Your time ${fmt(human.finishT)}${best ? `, best ${fmt(Math.min(best, human.finishT))}` : ""}.`;
  }
  showBanner(`${o[0].name} wins`, sub, false, false);
  $("start").textContent = "Race again";
}

// ---- HUD: timing tower, speedometer, minimap -----------------------------------
function renderTower() {
  const race = state.race;
  const o = race.order();
  const leader = o[0];
  $("towerRows").replaceChildren(...o.map((r, i) => {
    const row = document.createElement("button");
    row.type = "button";
    row.dataset.id = r.id;
    row.setAttribute("aria-pressed", String(r.id === state.focus));
    const gap = r.retired ? "Retired" : i === 0
      ? (r.finished ? fmt(r.finishT) : `Lap ${Math.min(state.laps, r.lap + 1)}/${state.laps}`)
      : r.finished ? `+${(r.finishT - leader.finishT).toFixed(2)}s`
        : `-${Math.max(0, leader.progress - r.progress).toFixed(0)} m`;
    const inc = r.crashes + r.offs;
    const pos = Object.assign(document.createElement("span"), { textContent: String(i + 1), className: "pos" });
    const bar = document.createElement("i");
    bar.style.background = r.color;
    const name = Object.assign(document.createElement("span"), { textContent: r.name });
    if (inc) name.append(Object.assign(document.createElement("small"), { textContent: ` ${inc}×`, title: `${inc} incident${inc > 1 ? "s" : ""}` }));
    const g = Object.assign(document.createElement("small"), { textContent: gap, className: "gap" });
    row.append(pos, bar, name, g);
    return row;
  }));
  $("raceClock").textContent = state.phase === "racing" || state.phase === "done" ? fmt(race.raceT) : "0.00s";
}

const GAUGE_LEN = 2 * Math.PI * 62 * 0.75;
function renderGauge(r, p) {
  const kmh = p.v * 3.6;
  const gearSpan = V_MAX / 6;
  const gear = p.v < 0.3 ? "N" : String(Math.min(6, 1 + Math.floor(p.v / gearSpan)));
  const rpm = p.v < 0.3 ? 0.12 : clip(0.3 + ((p.v % gearSpan) / gearSpan) * 0.7, 0, 1);
  $("kmh").textContent = kmh.toFixed(0);
  $("gear").textContent = gear;
  $("rpmArc").style.strokeDashoffset = String(GAUGE_LEN * (1 - rpm));
  $("rpmArc").style.stroke = rpm > 0.9 ? "#ff3b3b" : r.color;
  const l = r.last;
  $("gThrottle").style.height = `${((l?.final.throttle ?? 0) * 100).toFixed(0)}%`;
  $("gBrake").style.height = `${((l?.final.brake ?? 0) * 100).toFixed(0)}%`;
  $("gaugeName").textContent = r.name;
  $("gaugeName").style.color = r.color;
}

let mini = null;
function buildMinimap() {
  const c = $("mini");
  const t = state.race.track;
  const xs = t.centerline.map((p) => p[0]);
  const ys = t.centerline.map((p) => p[1]);
  const x0 = Math.min(...xs) - 10;
  const y0 = Math.min(...ys) - 10;
  const span = Math.max(Math.max(...xs) - x0, Math.max(...ys) - y0) + 10;
  mini = { x0, y0, span };
}
function drawMinimap(pose) {
  const c = $("mini");
  const dpr = Math.min(2, devicePixelRatio || 1);
  const w = c.clientWidth;
  if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(w * dpr); }
  const g = c.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, w);
  const k = (w - 16) / mini.span;
  const P = (x, y) => [8 + (x - mini.x0) * k, 8 + (y - mini.y0) * k];
  const t = state.race.track;
  g.lineJoin = "round";
  g.beginPath();
  t.centerline.forEach(([x, y], i) => { const [a, b] = P(x, y); i ? g.lineTo(a, b) : g.moveTo(a, b); });
  g.closePath();
  g.strokeStyle = "rgba(255,255,255,.85)";
  g.lineWidth = 5;
  g.stroke();
  g.strokeStyle = "#2e3135";
  g.lineWidth = 3;
  g.stroke();
  const [sx, sy] = P(...t.centerline[0]);
  g.fillStyle = "#fff";
  g.fillRect(sx - 2, sy - 2, 4, 4);
  for (const [ox, oy] of state.race.obstacles) {
    const [a, b] = P(ox, oy);
    g.fillStyle = "#d7262b";
    g.fillRect(a - 1.5, b - 1.5, 3, 3);
  }
  for (const r of [...state.race.racers].sort((a) => (a.id === state.focus ? 1 : -1))) {
    const p = pose(r);
    const [a, b] = P(p.x, p.y);
    g.beginPath();
    g.arc(a, b, r.id === state.focus ? 5.5 : 4, 0, Math.PI * 2);
    g.fillStyle = r.color;
    g.fill();
    g.strokeStyle = "#fff";
    g.lineWidth = 1.5;
    g.stroke();
  }
}

// ---- Glass box ------------------------------------------------------------------
function bar(label, value, ghost, signed) {
  const pct = (v) => (signed ? (v + 1) * 50 : v * 100);
  const left = signed ? Math.min(50, pct(value)) : 0;
  const width = signed ? Math.abs(pct(value) - 50) : pct(value);
  return `<span>${label}</span><span class="meter">${signed ? "<em></em>" : ""}<b style="left:${left}%;width:${width}%"></b>${ghost === null ? "" : `<u style="left:calc(${pct(ghost)}% - 1px)"></u>`}</span><span class="num">${(signed && value > 0 ? "+" : "") + value.toFixed(2)}</span>`;
}

function renderBrain() {
  const race = state.race;
  const r = race.racers.find((x) => x.id === state.focus);
  if (!r || !r.last) return;
  const l = r.last;
  $("bColor").style.background = r.color;
  $("bName").textContent = r.name;
  $("bWhat").textContent = r.what;
  const shielded = r.id === "hybrid" || r.id === "rules";
  $("bStrategy").textContent = r.id === "rl" ? "No shield" : STRATEGY[l.out.decision.strategy] || "Cruise";
  $("bStrategy").dataset.alert = String(r.id !== "rl" && l.out.decision.strategy !== "CRUISE");
  const ghost = r.id === "hybrid";
  $("bControls").innerHTML =
    bar("Steer", l.final.steer, ghost ? l.proposed.steer : null, true) +
    bar("Throttle", l.final.throttle, ghost ? l.proposed.throttle : null, false) +
    bar("Brake", l.final.brake, ghost ? l.proposed.brake : null, false);
  $("bLegend").textContent = r.id === "hybrid"
    ? `Bar: what the car does. Tick: what the network asked for. The shield has changed ${(100 * r.shieldSteps / Math.max(1, r.steps)).toFixed(0)}% of steps.`
    : r.id === "rl" ? "The network's raw output, driven as is. Lit rules are warnings it does not hear."
      : r.id === "rules" ? "A hand-written line-follower proposes; the rules shield it."
        : "Your inputs. Lit rules are what the shield would do for you.";

  const active = new Map(l.out.notes);
  $("bRules").innerHTML = RULES.map((rule) => {
    const on = active.has(rule.id);
    const note = on && active.get(rule.id) ? `<small>${active.get(rule.id)}${shielded ? "" : " (ignored)"}</small>` : "";
    return `<li class="${on ? "on" : ""}"><b>${rule.id}</b><span>${rule.name}${note}</span><span class="num">${rule.priority}</span></li>`;
  }).join("");

  const fz = fuzzyBrake(l.s.speed, l.s.curvatureOfRoad);
  const rows = (v) => Object.keys(v).map((k) => bar(k.replace(/([A-Z])/g, " $1").toLowerCase(), v[k], null, false)).join("");
  $("bFuzzy").innerHTML =
    `<div><div class="bars">${rows(fz.speed)}</div><p class="legend">Speed ${l.s.speed.toFixed(1)} m/s</p></div>` +
    `<div><div class="bars">${rows(fz.curve)}</div><p class="legend">Curve ${Math.abs(l.s.curvatureOfRoad).toFixed(3)} rad/m</p></div>` +
    `<div class="wide"><div class="bars">${bar("brake out", fz.value, null, false)}</div></div>`;
  $("bFacts").innerHTML = FACT_NAMES.map((f) => `<span class="${l.out.facts[f] ? "on" : ""}">${FACT_LABEL[f]}</span>`).join("");
}

// ---- Engine sound -----------------------------------------------------------------
const audio = {
  ctx: null, osc: null, osc2: null, gain: null, filter: null,
  start() {
    if (this.ctx || state.muted) return;
    try {
      const ctx = (this.ctx = new AudioContext());
      this.osc = ctx.createOscillator();
      this.osc.type = "sawtooth";
      this.osc2 = ctx.createOscillator();
      this.osc2.type = "square";
      this.filter = ctx.createBiquadFilter();
      this.filter.type = "lowpass";
      this.filter.frequency.value = 900;
      this.gain = ctx.createGain();
      this.gain.gain.value = 0;
      const g2 = ctx.createGain();
      g2.gain.value = 0.35;
      this.osc.connect(this.filter);
      this.osc2.connect(g2).connect(this.filter);
      this.filter.connect(this.gain).connect(ctx.destination);
      this.osc.start();
      this.osc2.start();
    } catch { this.ctx = null; }
  },
  update(r, p) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const gearSpan = V_MAX / 6;
    const rpm = p.v < 0.3 ? 0.12 : 0.3 + ((p.v % gearSpan) / gearSpan) * 0.7;
    const f = 55 + rpm * 190;
    this.osc.frequency.setTargetAtTime(f, t, 0.05);
    this.osc2.frequency.setTargetAtTime(f * 0.5, t, 0.05);
    const thr = r.last?.final.throttle ?? 0;
    this.filter.frequency.setTargetAtTime(500 + thr * 1500, t, 0.08);
    const on = !state.muted && state.phase !== "loading" && !document.hidden;
    this.gain.gain.setTargetAtTime(on ? 0.05 + thr * 0.06 : 0, t, 0.1);
  },
};

// ---- Main loop -------------------------------------------------------------------
function poseNow(r) {
  return { x: r.car.x, y: r.car.y, h: r.car.heading, v: r.car.velocity, steer: r.car.steerAngle };
}
let alpha = 0;
function pose(r) {
  const b = poseNow(r);
  const a = prevPose.get(r.id);
  if (!a || r.respawn > 0) return b;
  return { x: a.x + (b.x - a.x) * alpha, y: a.y + (b.y - a.y) * alpha, h: lerpAngle(a.h, b.h, alpha), v: a.v + (b.v - a.v) * alpha, steer: a.steer + (b.steer - a.steer) * alpha };
}

function humanInput() {
  const k = (...names) => names.some((n) => keys.has(n));
  const inp = state.race.input;
  const target = (k("ArrowLeft", "a", "A", "tLeft") ? -1 : 0) + (k("ArrowRight", "d", "D", "tRight") ? 1 : 0);
  inp.steer = clip(inp.steer + (target - inp.steer) * 0.35, -1, 1);
  inp.throttle = k("ArrowUp", "w", "W", "tGas") ? 1 : 0;
  inp.brake = k("ArrowDown", "s", "S", " ", "tBrake") ? 1 : 0;
}

let lastT = performance.now();
let uiT = 0;
function frame(now) {
  const dt = Math.min(0.1, (now - lastT) / 1000);
  lastT = now;
  const race = state.race;
  if (race) {
    if (state.phase === "lights") {
      state.lightsT += dt;
      const on = Math.min(5, Math.floor(state.lightsT / 0.6));
      [...$("lights").children].forEach((el, i) => el.classList.toggle("on", i < on));
      world.setLights(on);
      if (state.lightsT > 3.4) {
        state.phase = "racing";
        race.phase = "racing";
        world.setLights(0);
        showBanner("", "", false, false);
        say("Lights out and away we go.");
      }
    } else if (state.phase === "racing") {
      if (state.mode === "human") humanInput();
      acc += dt * state.speed;
      let n = 0;
      while (acc >= DT && n < 40) {
        for (const r of race.racers) prevPose.set(r.id, poseNow(r));
        race.tick();
        acc -= DT;
        n++;
        if (race.phase === "done") { finishRace(); break; }
      }
      alpha = clip(acc / DT, 0, 1);
    } else if (state.phase === "grid") {
      for (const r of race.racers) race.think(r, true);
      alpha = 1;
    }
    const focus = race.racers.find((r) => r.id === state.focus) || race.racers[0];
    world.cameraMode = state.camera === "heli" ? "chase" : state.camera;
    world.render(race, focus.id, pose, dt, { sensors: state.sensors, overview: state.camera === "heli" });
    const fp = pose(focus);
    renderGauge(focus, fp);
    drawMinimap(pose);
    audio.update(focus, fp);
    uiT += dt;
    if (uiT > 0.1) {
      uiT = 0;
      renderTower();
      renderBrain();
    }
  }
  requestAnimationFrame(frame);
}

// ---- Results band (Python evaluation) ------------------------------------------------
function renderResults() {
  const data = state.evalData;
  if (!data) {
    $("resultsBars").textContent = "Evaluation results are not bundled with this build.";
    return;
  }
  $("resultsLead").textContent = `Measured in Python on ${data.tracks} held-out circuits (seeds ${data.range}) with ${data.obstacles} tyre stacks each, one lap per run. Training used circuits 1–50 only.`;
  const names = { "Pure RL (PPO)": "rl", "Rules only": "rules", "NeuroPilot (hybrid)": "hybrid" };
  const metrics = [
    ["Laps finished", (s) => s.lap_completion, (v) => `${Math.round(v * 100)}%`, 1],
    ["Crashed into a tyre stack", (s) => s.crash_rate, (v) => `${Math.round(v * 100)}%`, 1],
    ["Lap time on finished laps (shorter is faster)", (s) => s.mean_lap_time ?? 0, (v) => (v ? `${v.toFixed(1)}s` : "none"), null],
  ];
  const maxLap = Math.max(...Object.values(data.summary).map((s) => s.mean_lap_time || 0));
  $("resultsBars").innerHTML = metrics.map(([title, get, show, max]) => {
    const rows = Object.entries(data.summary).map(([name, s]) => {
      const v = get(s);
      const w = (v / (max ?? (maxLap || 1))) * 100;
      return `<span>${name.replace(" (PPO)", "").replace(" (hybrid)", "")}</span><span class="meter"><b class="${names[name]}" style="width:${w}%"></b></span><span class="num">${show(v)}</span>`;
    }).join("");
    return `<div><h3>${title}</h3><div class="bars">${rows}</div></div>`;
  }).join("");
}

// ---- Input -------------------------------------------------------------------------
function setFocus(id) {
  state.focus = id;
  persist();
  renderTower();
  renderBrain();
}
function setCamera(id) {
  state.camera = id;
  for (const b of $("cams").children) b.setAttribute("aria-pressed", String(b.dataset.cam === id));
  persist();
}
function setMuted(m) {
  state.muted = m;
  $("mute").setAttribute("aria-pressed", String(m));
  $("mute").textContent = m ? "Sound off" : "Sound on";
  if (!m && state.phase !== "loading") audio.start();
  persist();
}

function bindInput() {
  addEventListener("keydown", (e) => {
    if (e.target instanceof HTMLSelectElement || e.metaKey || e.ctrlKey) return;
    const driving = state.mode === "human" && state.phase === "racing";
    if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", " "].includes(e.key) && driving) e.preventDefault();
    keys.add(e.key);
    if (e.key >= "1" && e.key <= "4") {
      const r = state.race?.order()[Number(e.key) - 1];
      if (r) setFocus(r.id);
    }
    if (e.key === "c" || e.key === "C") {
      const i = CAMERAS.findIndex(([id]) => id === state.camera);
      setCamera(CAMERAS[(i + 1) % CAMERAS.length][0]);
    }
    if (e.key === "v" || e.key === "V") setCamera(state.camera === "heli" ? "chase" : "heli");
    if ((e.key === "Enter") && (state.phase === "grid" || state.phase === "done") && e.target === document.body) startLights();
  });
  addEventListener("keyup", (e) => keys.delete(e.key));
  addEventListener("blur", () => keys.clear());
  for (const id of ["tLeft", "tRight", "tGas", "tBrake"]) {
    const b = $(id);
    b.addEventListener("pointerdown", (e) => { e.preventDefault(); keys.add(id); b.setPointerCapture(e.pointerId); });
    for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) b.addEventListener(ev, () => keys.delete(id));
  }
  $("tower").addEventListener("click", (e) => {
    const row = e.target.closest("[data-id]");
    if (row) setFocus(row.dataset.id);
  });
  canvas.addEventListener("click", (e) => {
    if (!state.race || state.phase === "loading") return;
    const hit = world.pick(e.clientX, e.clientY);
    if (!hit) return;
    if (hit.id) setFocus(hit.id);
    else state.race.dropAt(hit.x, hit.y);
  });
  $("dropAhead").addEventListener("click", () => {
    if (state.race && state.phase === "racing") state.race.dropAhead(state.focus, 26);
  });
  const go = () => { startLights(); $("start").textContent = "Restart"; };
  $("start").addEventListener("click", go);
  $("bannerStart").addEventListener("click", go);
  $("cams").addEventListener("click", (e) => {
    const b = e.target.closest("[data-cam]");
    if (b) setCamera(b.dataset.cam);
  });
  $("mute").addEventListener("click", () => setMuted(!state.muted));
  $("sensors").addEventListener("click", () => {
    state.sensors = !state.sensors;
    $("sensors").setAttribute("aria-pressed", String(state.sensors));
    persist();
  });
  const setBrain = (open) => {
    document.body.classList.toggle("brain-closed", !open);
    $("brainToggle").setAttribute("aria-expanded", String(open));
  };
  $("brainToggle").addEventListener("click", () => setBrain(true));
  $("brainClose").addEventListener("click", () => setBrain(false));
  $("mode").addEventListener("change", (e) => { state.mode = e.target.value; document.body.classList.toggle("human-mode", state.mode === "human"); state.focus = state.mode === "human" ? "human" : "hybrid"; if (state.mode === "human") setCamera("chase"); persist(); setupRace(); });
  $("trackSel").addEventListener("change", (e) => { state.trackIndex = Number(e.target.value); persist(); setupRace(); });
  $("laps").addEventListener("change", (e) => { state.laps = Number(e.target.value); persist(); setupRace(); });
  $("speed").addEventListener("change", (e) => { state.speed = Number(e.target.value); persist(); });
  // Keep the speed menu honest if the speed is changed from outside (tests, restored state)
  setInterval(() => { if ($("speed").value !== String(state.speed)) $("speed").value = String(state.speed); }, 500);
  document.addEventListener("visibilitychange", () => { if (audio.ctx) document.hidden ? audio.ctx.suspend() : audio.ctx.resume(); });
}

let hotState = {};
function persist() {
  const snap = { trackIndex: state.trackIndex, mode: state.mode, laps: state.laps, speed: state.speed, camera: state.camera, focus: state.focus, muted: state.muted, sensors: state.sensors };
  save(snap);
  hotState = snap;
}
window.claude?.hot?.snapshot?.(() => hotState);

// ---- Boot ----------------------------------------------------------------------------
async function boot(restored) {
  showBanner("Loading the circuit…", "", false, false);
  try {
    const [tracks, policy, evalData] = await Promise.all([
      fetch("data/tracks.json").then((r) => r.json()),
      fetch("data/policy.json").then((r) => r.json()),
      fetch("data/eval.json").then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    state.tracks = tracks;
    state.policy = makePolicy(policy);
    state.evalData = evalData;
  } catch {
    showBanner("Could not load the race data", "Serve the web folder over HTTP (python -m http.server) and reload.", false, false);
    return;
  }
  const pref = { ...saved(), ...(restored || {}) };
  // First visit opens on circuit 2, a typical one where pure RL crashes
  state.trackIndex = clip(Number(pref.trackIndex ?? 1) || 0, 0, state.tracks.length - 1);
  state.mode = pref.mode === "human" ? "human" : "watch";
  state.laps = [1, 2, 3].includes(Number(pref.laps)) ? Number(pref.laps) : 2;
  state.speed = [1, 2, 4].includes(Number(pref.speed)) ? Number(pref.speed) : 1;
  state.camera = CAMERAS.some(([id]) => id === pref.camera) ? pref.camera : "chase";
  state.focus = pref.focus || (state.mode === "human" ? "human" : "hybrid");
  state.muted = !!pref.muted;
  state.sensors = pref.sensors !== false;
  $("trackSel").innerHTML = state.tracks.map((t, i) => `<option value="${i}">Circuit ${i + 1} (${Math.round(t.length)} m)</option>`).join("");
  $("trackSel").value = String(state.trackIndex);
  $("mode").value = state.mode;
  $("laps").value = String(state.laps);
  $("speed").value = String(state.speed);
  $("cams").innerHTML = CAMERAS.map(([id, label]) => `<button type="button" data-cam="${id}" aria-pressed="${id === state.camera}">${label}</button>`).join("");
  $("sensors").setAttribute("aria-pressed", String(state.sensors));
  document.body.classList.toggle("human-mode", state.mode === "human");
  if (matchMedia("(max-width: 900px)").matches) document.body.classList.add("brain-closed");
  $("brainToggle").setAttribute("aria-expanded", String(!document.body.classList.contains("brain-closed")));
  setMuted(state.muted);
  persist();
  bindInput();
  setupRace();
  renderResults();
  requestAnimationFrame(frame);
}

// Read-only handle for tests and the curious
window.neuropilot = {
  state,
  get race() { return state.race; },
  start: startLights,
  dropAhead: (id, metres = 24) => state.race.dropAhead(id, metres),
  drivers: [...DRIVERS, HUMAN],
};

const hot = window.claude?.hot;
if (hot?.ready) hot.ready((d) => boot(d)); else boot(hot?.data);
