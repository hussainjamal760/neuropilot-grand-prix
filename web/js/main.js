// NeuroPilot Grand Prix 3D: boot, race loop, HUD, glass-box panel, input and sound.
import { DT, V_MAX, MAX_STEER, WHEELBASE } from "./sim.js";
import { makePolicy, fuzzyBrake, RULES, FACT_NAMES, makeRuleDriver, DRIVER_DEFAULTS } from "./brain.js";
import { createRace, fmt, DRIVERS, HUMAN } from "./race.js";
import { World } from "./world3d.js";
import { openEditor, loadCustomTracks, deleteCustomTrack } from "./editor.js";
import { initBoard, recordTime, standings, isShared, myName, setMyName } from "./board.js";
import { commentator, STYLE_KNOBS, PRESETS, styleFromWords, styleFromClaude, applyStyle, evolve } from "./lab.js";
import { drawNet, drawCurve } from "./netviz.js";
import { createAudio, revs } from "./audio.js";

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
const SPEEDS = [1, 2, 4];
const TABS = ["net", "rules", "fuzzy", "facts"];
// Training moments, coloured from untrained red to fully trained NeuroPilot purple
const STAGE_COLORS = ["#e8453c", "#ee6a35", "#f28c2e", "#f2b02a", "#c9c22f", "#7fc64a", "#3fb7a0", "#3b8fe0", "#5a62e8", "#7a3cf0"];
const stepsLabel = (t) => (t === 0 ? "Untrained" : t < 1e6 ? `${Math.round(t / 1000)}k steps` : `${(t / 1e6).toFixed(1)}M steps`);

const state = {
  tracks: [], policy: null, evalData: null,
  trackIndex: 1, circuit: "c1", mode: "watch", laps: 2, speed: 1, camera: "chase", focus: "hybrid", muted: false, sensors: true,
  time: "day", rain: false, quality: "auto", contact: true, claude: false, voice: false, lang: "English",
  driverGenes: { ...DRIVER_DEFAULTS }, evolved: null, style: null,
  screen: "home", tab: "net", learning: null, learnDrivers: null,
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

function circuits() {
  return [
    ...state.tracks.map((t, i) => ({ ...t, key: `c${i}`, name: `Circuit ${i + 1}` })),
    ...loadCustomTracks().map((t) => ({ ...t, key: t.id, custom: true })),
  ];
}
function currentSpec() {
  const list = circuits();
  return list.find((c) => c.key === state.circuit) || list[1] || list[0];
}
function fillCircuits() {
  const list = circuits();
  $("trackSel").innerHTML = list.map((t) => `<option value="${t.key}">${escapeHtml(t.name)} (${Math.round(t.length)} m)</option>`).join("");
  if (!list.some((c) => c.key === state.circuit)) state.circuit = "c1";
  $("trackSel").value = state.circuit;
  $("deleteTrack").hidden = !currentSpec().custom;
}
const escapeHtml = (t) => String(t).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const ttKey = () => `${state.circuit}-${state.laps}`;

// NeuroPilot's own run of this circuit, simulated ahead of time, to race against as a ghost
function aiGhostTrace(spec) {
  const r0 = createRace({ spec, policy: state.policy, mode: "watch", laps: state.laps, onSay: () => {}, contact: false, entrants: ["hybrid"], grip: state.rain ? 0.72 : 1 });
  r0.phase = "racing";
  const r = r0.racers[0];
  while (!r.finished && !r.retired && r0.raceT < 200 * state.laps) r0.tick();
  return { trace: r.full || [], time: r.finished ? r.finishT : null };
}

function setupRace() {
  stick = 0;
  const spec = currentSpec();
  const trial = state.mode === "timetrial";
  const learn = state.mode === "learn" && state.learnDrivers;
  const names = state.evolved ? { rules: { name: "Evolved", what: "A line-follower that learned this circuit by evolution in your browser, shielded by the rules." } } : {};
  state.race = createRace({
    spec, policy: state.policy, mode: trial ? "human" : learn ? "watch" : state.mode, laps: learn ? 1 : state.laps, onSay: say,
    contact: state.contact && !trial && !learn, grip: state.rain ? 0.72 : 1, entrants: trial ? ["human"] : null,
    driver: makeRuleDriver(state.evolved || state.driverGenes), names, drivers: learn ? state.learnDrivers : null,
  });
  if (!state.race.racers.some((r) => r.id === state.focus)) state.focus = defaultFocus();
  world.build(state.race, $("tags"));
  world.setAtmosphere({ time: state.time, rain: state.rain });
  state.ghostInfo = null;
  if (trial) {
    const ghosts = [];
    const ai = aiGhostTrace(spec);
    if (ai.trace.length) ghosts.push({ name: "NeuroPilot ghost", color: "#7a3cf0", number: 7, trace: ai.trace });
    const mine = loadGhost(ttKey());
    if (mine) ghosts.push({ name: "Your best", color: "#f2c230", number: 1, trace: mine.trace });
    world.setGhosts(ghosts);
    state.ghostInfo = { ai: ai.time, mine: mine?.time ?? null };
  }
  prevPose.clear();
  acc = 0;
  state.phase = "grid";
  state.log = [];
  const laps = learn ? 1 : state.laps;
  say(`${spec.name}: ${Math.round(state.race.track.totalLength)} m, ${spec.obstacles.length} tyre stacks on the road, ${laps} lap${laps > 1 ? "s" : ""}${state.rain ? ", wet track" : ""}.`);
  const gi = state.ghostInfo;
  showBanner(learn ? "Watch it learn" : spec.name, learn
    ? "Ten copies of the same network, saved at ten moments of its training, race one lap with no rules to protect them. Early copies barely know where the road is."
    : trial ? `Time trial. Beat the ghosts: NeuroPilot ${gi?.ai ? fmt(gi.ai) : "did not finish"}${gi?.mine ? `, your best ${fmt(gi.mine)}` : ""}.`
      : state.mode === "human" ? "You start from pole. Arrow keys or WASD to drive."
        : `Three drivers, one network, one set of rules${state.contact ? ", and they can touch" : ""}.`, false, true);
  document.body.classList.toggle("learn", !!learn);
  if (learn) renderLearn();
  renderBoard();
  world.setLights(0);
  buildMinimap();
  renderTower();
  renderBrain();
}

function defaultFocus() {
  if (state.mode === "learn" && state.learnDrivers) return state.learnDrivers.at(-1).id;
  return state.mode === "watch" ? "hybrid" : "human";
}

function startLights() {
  if (state.phase !== "grid" || !state.race) setupRace();
  state.phase = "lights";
  state.lightsT = 0;
  showBanner("", "", true, false);
  audio.unlock();
}

// ---- Commentary and banners ---------------------------------------------------
function say(text) {
  const race = state.race;
  const t = race && race.raceT > 0 && state.phase === "racing" ? fmt(race.raceT) + "  " : "";
  if (state.phase === "racing") commentator.note(text);
  state.log.unshift(t + text);
  state.log.length = Math.min(state.log.length, 3);
  const el = $("ticker");
  el.replaceChildren(...state.log.map((line) => Object.assign(document.createElement("p"), { textContent: line })));
}

function sayClaude(text) {
  state.log.unshift(`Claude: ${text}`);
  state.log.length = Math.min(state.log.length, 3);
  $("ticker").replaceChildren(...state.log.map((line) => {
    const p = document.createElement("p");
    if (line.startsWith("Claude: ")) { p.className = "claude"; p.textContent = line.slice(8); } else p.textContent = line;
    return p;
  }));
}

function showBanner(text, sub, lights, cta) {
  $("banner").hidden = !text && !lights;
  $("lights").hidden = !lights;
  $("bannerText").textContent = text;
  $("bannerText").hidden = !text;
  $("bannerSub").textContent = sub;
  $("bannerSub").hidden = !sub;
  $("bannerStart").hidden = !cta;
  if (cta) $("bannerStart").textContent = "Start race";
}

function finishRace() {
  state.phase = "done";
  audio.fanfare();
  const o = state.race.order();
  const human = state.race.racers.find((r) => r.id === "human");
  let sub = o.map((r, i) => `P${i + 1} ${r.name}${r.finished ? "" : r.retired ? " (retired)" : " (DNF)"}`).join(", ");
  if (state.mode === "learn") {
    const done = o.filter((r) => r.finished);
    const first = done.length ? done.reduce((a, b) => (a.trainT < b.trainT ? a : b)) : null;
    showBanner(done.length ? `${done.length} of ${o.length} finished` : "Nobody finished",
      first ? `The least trained copy to finish a lap had ${stepsLabel(first.trainT).replace("Untrained", "no training")}. Copies before that had not yet learned to stay on the road past the tyre stacks.` : "Try another circuit: this one is hard for a network with no rules.", false, true);
    $("bannerStart").textContent = "Race again";
    return;
  }
  if (state.mode === "timetrial") {
    if (human.finished) {
      const t = human.finishT;
      const clean = human.crashes + human.offs === 0;
      const prevGhost = loadGhost(ttKey());
      if (!prevGhost || t < prevGhost.time) saveGhost(ttKey(), { time: t, trace: human.full || [] });
      const gi = state.ghostInfo || {};
      const vsAI = gi.ai ? (t < gi.ai ? `${(gi.ai - t).toFixed(2)}s faster than NeuroPilot` : `${(t - gi.ai).toFixed(2)}s behind NeuroPilot`) : "NeuroPilot did not finish here";
      if (!state.rain && !currentSpec().custom) recordTime(ttKey(), t).then(renderBoard);
      showBanner(fmt(t), `${vsAI}. ${clean ? "Clean run." : `${human.crashes + human.offs} incident${human.crashes + human.offs > 1 ? "s" : ""}.`}${prevGhost ? ` Previous best ${fmt(prevGhost.time)}.` : ""}`, false, false);
    } else showBanner("Run over", "Three incidents end a time trial.", false, true);
    $("bannerStart").textContent = "Try again";
    $("bannerStart").hidden = false;
    return;
  }
  if (human && human.finished) {
    const key = `best-${state.circuit}-${state.laps}`;
    const best = saved()[key];
    if (!best || human.finishT < best) save({ [key]: human.finishT });
    sub += `. Your time ${fmt(human.finishT)}${best ? `, best ${fmt(Math.min(best, human.finishT))}` : ""}.`;
  }
  showBanner(`${o[0].name} wins`, sub, false, true);
  $("bannerStart").textContent = "Race again";
}

function loadGhost(key) {
  try { return JSON.parse(localStorage.getItem(`neuropilot-ghost-${key}`) || "null"); } catch { return null; }
}
function saveGhost(key, g) {
  try { localStorage.setItem(`neuropilot-ghost-${key}`, JSON.stringify(g)); } catch { /* storage full or unavailable */ }
}

// ---- Leaderboard ----------------------------------------------------------------------
function renderBoard() {
  const el = $("boardRows");
  if (!el || !state.tracks.length) return;
  const spec = currentSpec();
  $("boardTitle").textContent = `${spec.name}, ${state.laps} lap${state.laps > 1 ? "s" : ""}`;
  $("boardNote").textContent = spec.custom
    ? "Your own circuits are not on the shared board; times still count as your ghost."
    : isShared() ? "Shared with everyone who can open this page. Dry runs only." : "Your own times on this device. Dry runs only.";
  const rows = standings(ttKey());
  const ai = state.boardAI?.[ttKey()];
  const list = [...rows];
  if (ai) list.push({ name: "NeuroPilot (AI)", time: ai, ai: true });
  list.sort((a, b) => a.time - b.time);
  el.innerHTML = list.length
    ? list.map((r, i) => `<li class="${r.you ? "you" : r.ai ? "ai" : ""}"><span class="num">${i + 1}</span><span>${escapeHtml(r.name)}</span><span class="num">${fmt(r.time)}</span></li>`).join("")
    : `<li class="empty">No times yet. Pick Time trial and set the first one.</li>`;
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
  const { rpm, gear: g } = revs(p.v);
  const gear = g === 0 ? "N" : String(g);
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
  const isNet = !!l.acts;
  const shielded = r.id === "hybrid" || r.id === "rules";
  $("bColor").style.background = r.color;
  $("bName").textContent = r.name;
  $("bWhat").textContent = r.what;
  $("bStrategy").textContent = shielded || r.id === "human" ? STRATEGY[l.out.decision.strategy] || "Cruise" : "No shield";
  $("bStrategy").dataset.alert = String(shielded && l.out.decision.strategy !== "CRUISE");

  if (state.tab === "net") {
    drawNet($("net"), isNet
      ? { acts: l.acts, layers: (r.policy || state.policy).layers, proposed: l.proposed, final: shielded ? l.final : null }
      : { empty: r.id === "human" ? "You are the driver: no network here." : "Rules only: a hand-written line-follower, no network." });
    $("netLegend").innerHTML = isNet
      ? `<b class="pos">Lilac</b> pushes a neuron up, <b class="neg">amber</b> pushes it down. Lines are the strongest signals this frame; brighter nodes fire harder.${r.id === "hybrid" ? ` Yellow numbers are the rules overriding it; so far they changed the answer on ${(100 * r.shieldSteps / Math.max(1, r.steps)).toFixed(0)}% of steps.` : ""}`
      : "Pick NeuroPilot or Pure RL in the timing tower to see a network think.";
    return;
  }
  if (state.tab === "rules") {
    const ghost = r.id === "hybrid";
    $("bControls").innerHTML =
      bar("Steer", l.final.steer, ghost ? l.proposed.steer : null, true) +
      bar("Throttle", l.final.throttle, ghost ? l.proposed.throttle : null, false) +
      bar("Brake", l.final.brake, ghost ? l.proposed.brake : null, false);
    $("bLegend").textContent = r.id === "hybrid"
      ? "Bar: what the car does. Tick: what the network asked for."
      : shielded ? "A hand-written line-follower proposes; the rules shield it."
        : r.id === "human" ? "Your inputs. Lit rules are what the shield would do for you."
          : "The network's raw output, driven as is. Lit rules are warnings it does not hear.";
    const active = new Map(l.out.notes);
    $("bRules").innerHTML = RULES.map((rule) => {
      const on = active.has(rule.id);
      const note = on && active.get(rule.id) ? `<small>${active.get(rule.id)}${shielded ? "" : " (ignored)"}</small>` : "";
      return `<li class="${on ? "on" : ""}"><b>${rule.id}</b><span>${rule.name}${note}</span><span class="num">${rule.priority}</span></li>`;
    }).join("");
    return;
  }
  if (state.tab === "fuzzy") {
    const fz = fuzzyBrake(l.s.speed, l.s.curvatureOfRoad);
    const rows = (v) => Object.keys(v).map((k) => bar(k.replace(/([A-Z])/g, " $1").toLowerCase(), v[k], null, false)).join("");
    $("bFuzzy").innerHTML =
      `<div><h3>Speed ${(l.s.speed * 3.6).toFixed(0)} km/h</h3><div class="bars">${rows(fz.speed)}</div></div>` +
      `<div><h3>Curve ${Math.abs(l.s.curvatureOfRoad).toFixed(3)}</h3><div class="bars">${rows(fz.curve)}</div></div>` +
      `<div class="wide"><h3>Corner brake</h3><div class="bars">${bar("brake", fz.value, null, false)}</div></div>`;
    return;
  }
  $("bFacts").innerHTML = FACT_NAMES.map((f) => `<span class="${l.out.facts[f] ? "on" : ""}">${FACT_LABEL[f]}</span>`).join("");
}

function setTab(tab) {
  state.tab = tab;
  for (const t of TABS) {
    const btn = $(`tab-${t}`);
    btn.setAttribute("aria-selected", String(t === tab));
    btn.tabIndex = t === tab ? 0 : -1;
    $(btn.getAttribute("aria-controls")).hidden = t !== tab;
  }
  if (state.race) renderBrain();
}

// ---- Watch it learn -------------------------------------------------------------------
async function loadLearning() {
  if (state.learning) return state.learning;
  const d = await fetch("data/learning.json").then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!d) return null;
  state.learning = d;
  state.learnDrivers = d.snapshots.map((snap, i) => ({
    id: `t${snap.t}`, name: stepsLabel(snap.t), color: STAGE_COLORS[i % STAGE_COLORS.length], number: i,
    trainT: snap.t, policy: makePolicy(snap),
    what: snap.t === 0 ? "Random weights: the network before its first lesson. No rules, no shield." : `The network after ${stepsLabel(snap.t)} of practice. No rules, no shield: only what it has learned so far.`,
  }));
  return d;
}

function renderLearn() {
  const d = state.learning;
  if (!d || state.mode !== "learn") return;
  const focus = state.learnDrivers.find((x) => x.id === state.focus) || state.learnDrivers.at(-1);
  const marks = d.snapshots.map((snap, i) => ({ t: snap.t, value: snap.progress, color: STAGE_COLORS[i % STAGE_COLORS.length] }));
  drawCurve($("curve"), d.curve, marks, focus.trainT);
  $("learnSub").textContent = `share of a lap driven on ${d.tracks} unseen circuits`;
  const chips = $("learnChips");
  if (chips.childElementCount !== d.snapshots.length) {
    chips.innerHTML = state.learnDrivers.map((x) => `<button type="button" data-id="${x.id}" aria-pressed="false"><i style="background:${x.color}"></i>${x.name.replace(" steps", "")}</button>`).join("");
  }
  for (const b of chips.children) b.setAttribute("aria-pressed", String(b.dataset.id === focus.id));
  const snap = d.snapshots.find((x) => x.t === focus.trainT);
  $("learnNote").textContent = `${focus.name}: ${snap.progress < 0.01 ? "barely gets off the grid: it has not learned to drive yet" : `on average drives ${Math.round(snap.progress * 100)}% of the way round a circuit it has never seen before it crashes or runs off`}. Faint line: the reward it was chasing during training.`;
}

// ---- Sound ---------------------------------------------------------------------------
const audio = createAudio();
function listener() {
  const c = world.camera.position;
  const l = world.camState.look;
  return { x: c.x, y: c.z, h: Math.atan2(l.z - c.z, l.x - c.x) };
}
world.onEvent = (ev) => audio.event(ev, listener());
// Browsers only allow sound after a click or key press
for (const ev of ["pointerdown", "keydown"]) addEventListener(ev, () => audio.unlock(), { capture: true });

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

// Keyboard and touch steering. A key is all-or-nothing, so the wheel is turned in gradually
// and the most the wheel can turn shrinks with speed: at 144 km/h full lock would spin the car
// in a few metres, so the player gets the angle that holds about 1.2 g of cornering instead.
const HUMAN_LAT_ACCEL = 12; // m/s^2
const STEER_IN = 2.6; // stick units per second when turning in (~0.4 s to the limit)
const STEER_OUT = 6.0; // faster back to centre when the key is released
let stick = 0;
function humanInput(dt) {
  const k = (...names) => names.some((n) => keys.has(n));
  const inp = state.race.input;
  const target = (k("ArrowLeft", "a", "A", "tLeft") ? -1 : 0) + (k("ArrowRight", "d", "D", "tRight") ? 1 : 0);
  const rate = target === 0 || Math.sign(target) !== Math.sign(stick) ? STEER_OUT : STEER_IN;
  stick += clip(target - stick, -rate * dt, rate * dt);
  const car = state.race.racers.find((r) => r.id === "human")?.car;
  const v = car ? car.velocity : 0;
  const limit = v < 1 ? 1 : clip(Math.atan((HUMAN_LAT_ACCEL * WHEELBASE) / (v * v)) / MAX_STEER, 0.04, 1);
  inp.steer = clip(stick, -1, 1) * limit;
  inp.throttle = k("ArrowUp", "w", "W", "tGas") ? 1 : 0;
  inp.brake = k("ArrowDown", "s", "S", " ", "tBrake") ? 1 : 0;
}

const driving = () => state.mode === "human" || state.mode === "timetrial";
let lastT = performance.now();
let uiT = 0;
// Auto quality: if the frame rate stays low for three seconds, drop bloom, shadows and resolution
let slowT = 0;
let fpsAvg = 60;
function adaptQuality(dt) {
  fpsAvg = fpsAvg * 0.95 + (1 / Math.max(dt, 1e-3)) * 0.05;
  if (state.quality !== "auto" || world.quality === "low") return;
  slowT = fpsAvg < 32 ? slowT + dt : 0;
  if (slowT > 3) {
    world.setQuality("low");
    say("Graphics set to Low to keep the race smooth. Change it in Settings.");
  }
}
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
      audio.lights(on);
      if (state.lightsT > 3.4) {
        audio.lights(0);
        state.phase = "racing";
        race.phase = "racing";
        world.setLights(0);
        showBanner("", "", false, false);
        say("Lights out and away we go.");
      }
    } else if (state.phase === "racing") {
      if (driving()) humanInput(dt);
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
    const home = state.screen === "home";
    world.cameraMode = state.camera === "heli" ? "chase" : state.camera;
    world.render(race, focus.id, pose, dt, { sensors: state.sensors && !home, overview: home || state.camera === "heli" });
    if (home) {
      audio.update({ race, focusId: null, pose, listener: listener(), screen: "home", phase: state.phase, rain: state.rain, camera: "heli" });
      requestAnimationFrame(frame);
      return;
    }
    const fp = pose(focus);
    renderGauge(focus, fp);
    drawMinimap(pose);
    audio.update({ race, focusId: focus.id, pose, listener: listener(), screen: state.screen, phase: state.phase, rain: state.rain, camera: state.camera });
    if (state.phase === "racing") commentator.maybeCall(race, focus, now);
    adaptQuality(dt);
    uiT += dt;
    if (uiT > 0.1) {
      uiT = 0;
      renderTower();
      renderBrain();
      if (state.mode === "learn") renderLearn();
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

// ---- Rules distilled from the network (Python, decision tree) ---------------------------
async function renderDistilled() {
  let d = null;
  try { d = await fetch("data/distilled.json").then((r) => (r.ok ? r.json() : null)); } catch { d = null; }
  if (!d) { $("distilled").hidden = true; return; }
  $("distilledLead").textContent = `Two decision trees of depth ${d.depth} were trained in Python to copy the PPO network on ${d.samples.toLocaleString("en")} driving states. On circuits they never saw, they match the network's steering choice ${Math.round(d.fidelity_steering * 100)}% of the time and its pedal choice ${Math.round(d.fidelity_pedals * 100)}% of the time. The biggest branches read like rules a driving coach would write.`;
  $("distilledRules").innerHTML = d.rules.map((r) => `<li><span>When ${escapeHtml(r.when)}</span><b>${escapeHtml(r.then.replace("the network ", ""))}</b><small>${Math.round(r.share * 100)}% of states, ${Math.round(r.purity * 100)}% agree</small></li>`).join("");
}

// ---- Screens and navigation ---------------------------------------------------------
function setScreen(screen) {
  state.screen = screen;
  document.body.dataset.screen = screen;
  if (screen === "home") {
    showBanner("", "", false, false);
    document.body.classList.remove("learn", "human-mode");
    if (state.race && state.phase !== "grid") setupHomeScene();
  }
}

// The lobby shows the chosen circuit from the helicopter, cars waiting on the grid
function setupHomeScene() {
  const mode = state.mode;
  state.mode = "watch";
  setupRace();
  state.mode = mode;
  showBanner("", "", false, false);
  document.body.classList.remove("learn");
}

async function go(target) {
  for (const d of document.querySelectorAll("dialog[open]")) d.close();
  if (target === "lab") { renderStyle(); $("lab").showModal(); return; }
  if (target === "editor") {
    openEditor({ dialog: $("editor"), onUse: (spec) => { state.circuit = spec.id; fillCircuits(); persist(); if (state.screen === "home") setupHomeScene(); else setupRace(); } });
    return;
  }
  if (target === "learn" && !(await loadLearning())) {
    alert("The training snapshots are not bundled with this build.");
    return;
  }
  state.mode = target;
  state.focus = defaultFocus();
  document.body.classList.toggle("human-mode", driving());
  if (driving()) setCamera("chase");
  persist();
  setScreen("race");
  setupRace();
  $("race").focus({ preventScroll: true });
}

function openPanel(name) {
  if (name === "settings") openSettings();
  else if (name === "how") $("how").showModal();
  else if (name === "board") { renderBoard(); $("board").showModal(); }
}

function setFocus(id) {
  state.focus = id;
  persist();
  renderTower();
  renderBrain();
  renderLearn();
}
function setCamera(id) {
  state.camera = id;
  $("camLabel").textContent = CAMERAS.find(([c]) => c === id)[1];
  persist();
}
function setSpeed(v) {
  state.speed = v;
  $("speedLabel").textContent = `${v}×`;
  persist();
}
function setMuted(m) {
  state.muted = m;
  $("mute").setAttribute("aria-pressed", String(!m));
  $("muteIcon").setAttribute("href", m ? "#i-mute" : "#i-sound");
  $("mute").title = m ? "Engine and effects are off" : "Engine and effects are on";
  audio.setSfx(!m);
  persist();
}
function setMusic(on) {
  state.music = on;
  for (const b of document.querySelectorAll("[data-music]")) {
    b.setAttribute("aria-pressed", String(on));
    b.title = on ? "Music is on" : "Music is off";
  }
  audio.setMusic(on);
  persist();
}
function setBrain(open) {
  document.body.classList.toggle("brain-closed", !open);
  if (open && state.race) renderBrain();
}

function openSettings() {
  $("setQuality").value = state.quality;
  $("setContact").checked = state.contact;
  $("setClaude").checked = state.claude;
  $("setVoice").checked = state.voice;
  $("setLang").value = state.lang;
  $("setMusicVol").value = String(Math.round(state.musicVolume * 100));
  $("setSfxVol").value = String(Math.round(state.sfxVolume * 100));
  $("claudeNote").textContent = commentator.available()
    ? "Claude watches the race and writes a line every few seconds. The first time, you are asked to allow it."
    : "Claude commentary works when this page is opened on claude.ai. The built-in commentary still runs.";
  $("setClaude").disabled = !commentator.available();
  $("setVoice").disabled = !commentator.voiceAvailable();
  $("settings").showModal();
}

function rebuildAfterSetup() {
  if (state.screen === "home") setupHomeScene();
  else if (state.phase !== "racing" && state.phase !== "lights") setupRace();
  else say("This change applies from the next race.");
}

function bindInput() {
  addEventListener("keydown", (e) => {
    if (e.target instanceof HTMLSelectElement || e.target instanceof HTMLInputElement || e.metaKey || e.ctrlKey) return;
    if (document.querySelector("dialog[open]")) return;
    const drivingNow = driving() && state.phase === "racing";
    if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", " "].includes(e.key) && drivingNow) e.preventDefault();
    keys.add(e.key);
    if (state.screen !== "race") return;
    if (e.key === "Escape") { setScreen("home"); return; }
    if (e.key >= "1" && e.key <= "9") {
      const r = state.race?.order()[Number(e.key) - 1];
      if (r) setFocus(r.id);
    }
    if (e.key === "c" || e.key === "C") {
      const i = CAMERAS.findIndex(([id]) => id === state.camera);
      setCamera(CAMERAS[(i + 1) % CAMERAS.length][0]);
    }
    if ((e.key === "Enter") && (state.phase === "grid" || state.phase === "done") && (e.target === document.body || e.target === canvas)) startLights();
  });
  addEventListener("keyup", (e) => keys.delete(e.key));
  addEventListener("blur", () => keys.clear());
  for (const id of ["tLeft", "tRight", "tGas", "tBrake"]) {
    const b = $(id);
    b.addEventListener("pointerdown", (e) => { e.preventDefault(); keys.add(id); b.setPointerCapture(e.pointerId); });
    for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) b.addEventListener(ev, () => keys.delete(id));
  }

  // Navigation
  document.addEventListener("click", (e) => {
    const g = e.target.closest("[data-go]");
    if (g) { go(g.dataset.go); return; }
    const o = e.target.closest("[data-open]");
    if (o) openPanel(o.dataset.open);
  });
  $("menuBtn").addEventListener("click", () => setScreen("home"));

  // Race view
  $("tower").addEventListener("click", (e) => {
    const row = e.target.closest("[data-id]");
    if (row) setFocus(row.dataset.id);
  });
  $("learnChips").addEventListener("click", (e) => {
    const b = e.target.closest("[data-id]");
    if (b) setFocus(b.dataset.id);
  });
  canvas.addEventListener("click", (e) => {
    if (!state.race || state.phase === "loading" || state.screen !== "race") return;
    const hit = world.pick(e.clientX, e.clientY);
    if (!hit) return;
    if (hit.id) setFocus(hit.id);
    else state.race.dropAt(hit.x, hit.y);
  });
  $("dropAhead").addEventListener("click", () => {
    if (state.race && state.phase === "racing") state.race.dropAhead(state.focus, 26);
  });
  $("start").addEventListener("click", () => { setupRace(); });
  $("bannerStart").addEventListener("click", () => startLights());
  $("camBtn").addEventListener("click", () => {
    const i = CAMERAS.findIndex(([id]) => id === state.camera);
    setCamera(CAMERAS[(i + 1) % CAMERAS.length][0]);
  });
  $("speedBtn").addEventListener("click", () => setSpeed(SPEEDS[(SPEEDS.indexOf(state.speed) + 1) % SPEEDS.length]));
  $("mute").addEventListener("click", () => setMuted(!state.muted));
  for (const b of document.querySelectorAll("[data-music]")) b.addEventListener("click", () => setMusic(!state.music));
  for (const [id, key] of [["setMusicVol", "musicVolume"], ["setSfxVol", "sfxVolume"]]) $(id).addEventListener("input", (e) => {
    state[key] = Number(e.target.value) / 100;
    audio[key] = state[key];
    audio.applyLevels();
    persist();
  });
  $("sensors").addEventListener("click", () => {
    state.sensors = !state.sensors;
    $("sensors").setAttribute("aria-pressed", String(state.sensors));
    persist();
  });
  $("brainOpen").addEventListener("click", () => setBrain(true));
  $("brainClose").addEventListener("click", () => setBrain(false));

  // Brain tabs, with arrow keys between them
  const tablist = document.querySelector("[role=tablist]");
  tablist.addEventListener("click", (e) => {
    const t = e.target.closest("[role=tab]");
    if (t) setTab(t.id.slice(4));
  });
  tablist.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    const i = TABS.indexOf(state.tab);
    const next = TABS[(i + (e.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length];
    setTab(next);
    $(`tab-${next}`).focus();
  });

  // Race setup on the home screen
  $("trackSel").addEventListener("change", (e) => { state.circuit = e.target.value; $("deleteTrack").hidden = !currentSpec().custom; persist(); rebuildAfterSetup(); });
  $("deleteTrack").addEventListener("click", () => {
    const spec = currentSpec();
    if (!spec.custom) return;
    deleteCustomTrack(spec.id);
    state.circuit = "c1";
    fillCircuits();
    persist();
    rebuildAfterSetup();
  });
  $("laps").addEventListener("change", (e) => { state.laps = Number(e.target.value); persist(); rebuildAfterSetup(); });
  $("setTime").addEventListener("change", (e) => { state.time = e.target.value; world.setAtmosphere({ time: state.time, rain: state.rain }); persist(); });
  $("setWeather").addEventListener("change", (e) => { state.rain = e.target.value === "rain"; world.setAtmosphere({ time: state.time, rain: state.rain }); persist(); rebuildAfterSetup(); });

  // Settings dialog
  for (const id of ["setQuality", "setContact", "setClaude", "setVoice", "setLang"]) $(id).addEventListener("change", () => {
    const rebuild = state.contact !== $("setContact").checked;
    state.quality = $("setQuality").value;
    state.contact = $("setContact").checked;
    state.claude = $("setClaude").checked && commentator.available();
    state.voice = $("setVoice").checked;
    state.lang = $("setLang").value;
    commentator.enabled = state.claude;
    commentator.voice = state.voice;
    commentator.language = state.lang;
    if (!state.voice) commentator.stop();
    world.setQuality(state.quality === "low" ? "low" : "high");
    persist();
    if (rebuild) rebuildAfterSetup();
  });

  // AI lab: style
  for (const b of document.querySelectorAll("[data-preset]")) b.addEventListener("click", () => setStyle(PRESETS[b.dataset.preset], b.dataset.preset === "default" ? "Back to the trained settings." : `Preset: ${b.textContent}.`));
  $("styleForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = $("styleText").value.trim();
    if (!text) return;
    $("styleWhy").textContent = "Reading your instruction…";
    let out = null;
    try { out = await styleFromClaude(text); } catch { out = null; }
    if (!out) out = styleFromWords(text);
    if (!out) { $("styleWhy").textContent = "Try words like faster, aggressive, careful or safe. Claude reads full sentences when the page is opened on claude.ai."; return; }
    setStyle(out.values, out.why);
  });

  // AI lab: evolution
  let stopEvo = null;
  $("evoStart").addEventListener("click", () => {
    if (stopEvo) { stopEvo(); stopEvo = null; $("evoStart").textContent = "Start evolving"; return; }
    const spec = currentSpec();
    const gens = [];
    $("evoChart").replaceChildren();
    $("evoRace").disabled = true;
    $("evoStatus").textContent = `Learning ${spec.name} (no tyre stacks, no rules)…`;
    $("evoStart").textContent = "Stop";
    stopEvo = evolve(spec, {
      generations: 14,
      onGen: (d) => {
        gens.push(d);
        drawEvo(gens);
        const sc = d.score;
        $("evoStatus").textContent = `Generation ${d.gen}: ${sc.time ? `best lap ${sc.time.toFixed(2)}s` : `best attempt crashed at ${Math.round(sc.progress * 100)}% of the lap`}. Gains: offset ${d.genes.kOffset.toFixed(2)}, heading ${d.genes.kHeading.toFixed(2)}, corner grip ${d.genes.aLat.toFixed(1)}, top speed ${(d.genes.cap * 100).toFixed(0)}%.`;
        state.evoBest = d.genes;
      },
      onDone: (d) => {
        stopEvo = null;
        $("evoStart").textContent = "Evolve again";
        if (d.error) { $("evoStatus").textContent = d.error; return; }
        $("evoRace").disabled = !d.score.time;
        if (!d.score.time) $("evoStatus").textContent += " It never finished a clean lap; evolve again.";
      },
    });
  });
  $("evoRace").addEventListener("click", () => {
    state.evolved = state.evoBest;
    go("watch");
    say("The evolved driver takes the place of Rules only, still shielded by the 13 rules.");
  });
  $("evoReset").addEventListener("click", () => { state.evolved = null; $("lab").close(); rebuildAfterSetup(); });

  $("boardName").value = myName();
  $("boardName").addEventListener("change", (e) => setMyName(e.target.value.trim()));
  for (const d of document.querySelectorAll("dialog")) d.addEventListener("click", (e) => { if (e.target === d) d.close(); });
  document.addEventListener("visibilitychange", () => (document.hidden ? audio.suspend() : audio.resume()));
}

function setStyle(values, why) {
  const applied = applyStyle(values, state.driverGenes);
  state.style = { ...(state.style || {}), ...applied };
  $("styleWhy").textContent = why || "";
  renderStyle();
  persist();
  if (state.race && state.phase !== "racing") setupRace();
  else say("New driving style is live for the rules; the Rules only car uses it from the next race.");
}
function renderStyle() {
  $("styleKnobs").innerHTML = Object.entries(STYLE_KNOBS).map(([k, knob]) => {
    const v = knob.target === "driver" ? state.driverGenes[k] : knob.target[k];
    const pct = ((v - knob.min) / (knob.max - knob.min)) * 100;
    const changed = Math.abs(v - knob.def) > 1e-6;
    return `<span>${knob.label}</span><span class="meter"><b style="width:${pct}%"></b><u style="left:calc(${((knob.def - knob.min) / (knob.max - knob.min)) * 100}% - 1px)"></u></span><span class="num${changed ? " changed" : ""}">${v.toFixed(knob.max > 5 ? 1 : 2)}</span>`;
  }).join("");
}
function drawEvo(gens) {
  const times = gens.map((g) => g.score.time);
  const valid = times.filter(Boolean);
  const hi = Math.max(...valid, 1);
  const lo = Math.min(...valid, hi) * 0.9;
  $("evoChart").innerHTML = gens.map((g) => {
    const t = g.score.time;
    const h = t ? 20 + ((hi - t) / Math.max(hi - lo, 0.01)) * 80 : 8;
    return `<span title="Generation ${g.gen}: ${t ? t.toFixed(2) + "s" : "crashed"}" class="${t ? "" : "crash"}" style="height:${h}%"></span>`;
  }).join("");
}

let hotState = {};
function persist() {
  const snap = { circuit: state.circuit, mode: state.mode, laps: state.laps, speed: state.speed, camera: state.camera, focus: state.focus, muted: state.muted, music: state.music, musicVolume: state.musicVolume, sfxVolume: state.sfxVolume, sensors: state.sensors, time: state.time, rain: state.rain, quality: state.quality, contact: state.contact, voice: state.voice, lang: state.lang, style: state.style };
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
  state.circuit = typeof pref.circuit === "string" ? pref.circuit : `c${clip(Number(pref.trackIndex ?? 1) || 0, 0, state.tracks.length - 1)}`;
  state.mode = "watch";
  state.time = ["day", "sunset", "night"].includes(pref.time) ? pref.time : "day";
  state.rain = !!pref.rain;
  state.quality = ["auto", "high", "low"].includes(pref.quality) ? pref.quality : "auto";
  state.contact = pref.contact !== false;
  state.voice = !!pref.voice;
  state.lang = pref.lang === "Roman Urdu" ? "Roman Urdu" : "English";
  if (pref.style && typeof pref.style === "object") applyStyle(pref.style, state.driverGenes), (state.style = pref.style);
  commentator.voice = state.voice;
  commentator.language = state.lang;
  commentator.onLine = sayClaude;
  commentator.init();
  world.setQuality(state.quality === "low" ? "low" : "high");
  state.laps = [1, 2, 3].includes(Number(pref.laps)) ? Number(pref.laps) : 2;
  state.speed = [1, 2, 4].includes(Number(pref.speed)) ? Number(pref.speed) : 1;
  state.camera = CAMERAS.some(([id]) => id === pref.camera) ? pref.camera : "chase";
  state.focus = pref.focus || (state.mode === "human" ? "human" : "hybrid");
  state.muted = !!pref.muted;
  state.music = pref.music !== false;
  state.musicVolume = clip(Number(pref.musicVolume ?? 0.6), 0, 1);
  state.sfxVolume = clip(Number(pref.sfxVolume ?? 0.8), 0, 1);
  audio.musicVolume = state.musicVolume;
  audio.sfxVolume = state.sfxVolume;
  state.sensors = pref.sensors !== false;
  fillCircuits();
  $("laps").value = String(state.laps);
  $("setTime").value = state.time;
  $("setWeather").value = state.rain ? "rain" : "dry";
  $("sensors").setAttribute("aria-pressed", String(state.sensors));
  setCamera(state.camera);
  setSpeed(state.speed);
  if (matchMedia("(max-width: 1100px) and (min-width: 901px)").matches) document.body.classList.add("brain-closed");
  setMuted(state.muted);
  setMusic(state.music);
  persist();
  bindInput();
  setTab("net");
  state.mode = "watch";
  setScreen("home");
  setupHomeScene();
  loadLearning();
  renderResults();
  renderDistilled();
  // NeuroPilot's time on each built-in circuit joins the leaderboard (computed lazily, one at a time)
  state.boardAI = {};
  initBoard(renderBoard);
  setTimeout(() => {
    const spec = currentSpec();
    if (!spec.custom && !state.rain) {
      const ai = aiGhostTrace(spec);
      if (ai.time) state.boardAI[ttKey()] = ai.time;
      renderBoard();
    }
  }, 1500);
  requestAnimationFrame(frame);
}

// Read-only handle for tests and the curious
window.neuropilot = {
  state,
  get race() { return state.race; },
  start: startLights,
  dropAhead: (id, metres = 24) => state.race.dropAhead(id, metres),
  drivers: [...DRIVERS, HUMAN],
  audio,
};

const hot = window.claude?.hot;
if (hot?.ready) hot.ready((d) => boot(d)); else boot(hot?.data);
