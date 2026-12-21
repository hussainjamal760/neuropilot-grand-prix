// NeuroPilot Grand Prix: race loop, rendering, glass-box panel and commentary.
import {
  Car, Track, DT, V_MAX, CAR_COLLISION_RADIUS, RAY_ANGLES,
  obstacleSegments, readSensors, observation, decodeAction,
} from "./sim.js";
import { decide, shield, ruleDriver, makePolicy, fuzzyBrake, RULES, FACT_NAMES, SPEED, CURVE } from "./brain.js";

{
  const $ = (id) => document.getElementById(id);
  const clip = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

  const DRIVERS = [
    { id: "hybrid", name: "NeuroPilot", color: "#7a3cf0", what: "Neural network proposes, 13 rules shield it." },
    { id: "rl", name: "Pure RL", color: "#e8453c", what: "The same PPO network, driving with no rules at all." },
    { id: "rules", name: "Rules only", color: "#2c6be0", what: "A geometric line-follower, shielded by the same rules." },
  ];
  const HUMAN = { id: "human", name: "You", color: "#f2c230", what: "The rules watch you too. Lit rules are what NeuroPilot's shield would do." };
  const STRATEGY = { CRUISE: "Cruise", EVADE: "Evading", RECOVER: "Recovering", OVERTAKE: "Overtaking" };
  const FACT_LABEL = {
    speedHigh: "fast", speedLow: "slow", cornerAhead: "corner ahead", sharpTurn: "sharp turn",
    overspeedForCorner: "too fast for bend", nearEdge: "near edge", outsideTrack: "off track",
    driftingOutward: "drifting out", obstacleAhead: "something ahead", obstacleClose: "under 8 m",
    obstacleInPath: "obstacle in path", opponentNear: "car near", collisionRiskHigh: "collision risk",
    sideFreeLeft: "left free", sideFreeRight: "right free", stalled: "stalled",
    headingMisaligned: "misaligned", clearRoad: "clear road",
  };

  // ---- State -------------------------------------------------------------
  const state = {
    tracks: [], policy: null, evalData: null,
    trackIndex: 0, mode: "watch", laps: 2, speed: 1, wholeView: false, focus: "hybrid",
    phase: "loading", // loading | grid | lights | racing | done
    lightsT: 0, raceT: 0, racers: [], track: null, obstacles: [], segments: [],
    skids: [], bursts: [], log: [],
  };
  const keys = new Set();

  function saved() {
    try { return JSON.parse(localStorage.getItem("neuropilot-gp") || "{}"); } catch { return {}; }
  }
  function save(patch) {
    try { localStorage.setItem("neuropilot-gp", JSON.stringify({ ...saved(), ...patch })); } catch { /* storage unavailable */ }
  }

  // ---- Race setup --------------------------------------------------------
  function buildTrack() {
    const spec = state.tracks[state.trackIndex];
    state.track = new Track(spec.controlPoints);
    state.obstacles = spec.obstacles.map((o) => [...o]);
    state.segments = state.track.segments.concat(obstacleSegments(state.obstacles));
    state.dropped = 0;
    trackPaths = null;
  }

  function makeRacer(d, slot) {
    const t = state.track;
    // Grid: staggered two-wide behind the line, pole for slot 0
    const back = 8 + slot * 7;
    const lat = slot % 2 === 0 ? -2.5 : 2.5;
    const [x, y, h] = t.pointAt(t.totalLength - back, lat);
    const car = new Car(x, y, h);
    const [s0] = t.project(x, y);
    return {
      ...d, car, prevS: s0, progress: -back, lap: 0, lapStart: 0, bestLap: null,
      crashes: 0, offs: 0, shieldSteps: 0, steps: 0, finished: false, finishT: null, retired: false,
      respawn: 0, stuck: 0, ctx: { car, track: t, obstacles: state.obstacles, plan: null },
      last: null,
    };
  }

  function setupRace() {
    buildTrack();
    const list = state.mode === "human" ? [HUMAN, ...DRIVERS] : DRIVERS;
    state.racers = list.map((d, i) => makeRacer(d, i));
    if (!state.racers.some((r) => r.id === state.focus)) state.focus = state.racers[0].id;
    state.phase = "grid";
    state.raceT = 0;
    state.skids = [];
    state.bursts = [];
    state.log = [];
    for (const r of state.racers) think(r, true);
    say(`Circuit ${state.trackIndex + 1}: ${Math.round(state.track.totalLength)} m, ${state.obstacles.length} tyre stacks, ${state.laps} lap${state.laps > 1 ? "s" : ""}.`);
    say(state.mode === "human" ? "You start from pole. Arrow keys or WASD to drive." : "Press Start race. Click a car or its row to read its mind.");
    showBanner("On the grid", state.mode === "human" ? "Press Start race, then drive with the arrow keys" : "Press Start race", false);
    renderTower();
    renderBrain();
  }

  function startLights() {
    if (state.phase === "racing") { setupRace(); }
    state.phase = "lights";
    state.lightsT = 0;
    showBanner("", "", true);
    if (state.mode === "human") $("race").focus();
  }

  // ---- Driving -----------------------------------------------------------
  function humanAction() {
    const left = keys.has("ArrowLeft") || keys.has("a") || keys.has("A") || keys.has("tLeft");
    const right = keys.has("ArrowRight") || keys.has("d") || keys.has("D") || keys.has("tRight");
    const gas = keys.has("ArrowUp") || keys.has("w") || keys.has("W") || keys.has("tGas");
    const brake = keys.has("ArrowDown") || keys.has("s") || keys.has("S") || keys.has("tBrake");
    return { steer: (right ? 1 : 0) - (left ? 1 : 0), throttle: gas ? 1 : 0, brake: brake ? 1 : 0 };
  }

  // Compute the racer's action and keep everything the glass box shows
  function think(r, dryRun = false) {
    const s = readSensors(r.car, state.track, state.segments);
    let proposed;
    if (r.id === "rules") proposed = ruleDriver(s);
    else if (r.id === "human") proposed = humanAction();
    else proposed = decodeAction(state.policy(observation(s)));

    let final = proposed;
    let out = null;
    let changed = false;
    // Pure RL is still evaluated by the rules so the panel can show what it ignores
    out = decide(s, proposed, r.ctx);
    if (r.id === "hybrid" || r.id === "rules") {
      const sh = shield(proposed, out.decision);
      final = sh.action;
      changed = sh.changed;
    }
    r.last = { s, proposed, final, out, changed, plan: r.ctx.plan };
    if (!dryRun && changed && !r.finished) r.shieldSteps++;
    return final;
  }

  // Back on the centre line a little behind the incident, clear of any stack:
  // a crash never moves a car forward
  function respawnPoint(r) {
    const t = state.track;
    let [s] = t.project(r.car.x, r.car.y);
    s -= RESPAWN_BACK;
    for (let tries = 0; tries < 40; tries++) {
      const [x, y] = t.pointAt(s, 0);
      const clear = state.obstacles.every(([ox, oy, rad]) => Math.hypot(x - ox, y - oy) > rad + CAR_COLLISION_RADIUS + 2.5);
      if (clear) return s;
      s -= 2;
    }
    return s;
  }

  function incident(r, kind) {
    if (r.finished) { r.respawn = 1.2; return; }
    r.respawnPenalty = true;
    if (kind === "crash") r.crashes++;
    else r.offs++;
    state.bursts.push({ x: r.car.x, y: r.car.y, t: 0, color: r.color });
    const where = `${Math.round(clip((r.progress / state.track.totalLength - r.lap) * 100, 0, 100))}% round lap ${r.lap + 1}`;
    if (kind === "crash") say(`${r.name} hits a tyre stack at ${(r.car.velocity * 3.6).toFixed(0)} km/h, ${where}.`, r);
    else say(`${r.name} runs wide and leaves the circuit, ${where}.`, r);
    if (r.crashes + r.offs >= MAX_INCIDENTS) {
      r.retired = true;
      r.car.velocity = 0;
      say(`${r.name} retires after ${MAX_INCIDENTS} incidents.`, r);
      return;
    }
    r.respawn = RESPAWN_PENALTY;
  }

  function stepRacer(r) {
    const t = state.track;
    if (r.retired) return;
    if (r.respawn > 0) {
      r.respawn -= DT;
      if (r.respawn <= 0) {
        const s = r.respawnPenalty ? respawnPoint(r) : t.project(r.car.x, r.car.y)[0];
        r.respawnPenalty = false;
        const [x, y, h] = t.pointAt(s, 0);
        r.car.reset(x, y, h);
        const [s2] = t.project(x, y);
        r.progress += t.signedProgress(r.prevS, s2);
        r.prevS = s2;
        r.stuck = 0;
      }
      return;
    }
    const a = think(r);
    const before = r.last;
    r.car.update(a.steer, a.throttle, a.brake);
    if (!r.finished) r.steps++;

    const [s, lat] = t.project(r.car.x, r.car.y);
    r.progress += t.signedProgress(r.prevS, s);
    r.prevS = s;

    if (a.brake > 0.55 && r.car.velocity > 8) state.skids.push({ x: r.car.x, y: r.car.y, h: r.car.heading, t: 0 });
    commentOnShield(r, before);

    if (state.obstacles.some(([ox, oy, rad]) => Math.hypot(r.car.x - ox, r.car.y - oy) < rad + CAR_COLLISION_RADIUS)) {
      incident(r, "crash");
      return;
    }
    if (Math.abs(lat) > t.halfWidth + 0.5) {
      incident(r, "off");
      return;
    }
    r.stuck = r.car.velocity < 0.5 ? r.stuck + DT : 0;
    if (r.stuck > 4 && !r.finished) {
      say(`${r.name} has stalled. Marshals push it back onto the line.`, r);
      r.respawn = 0.6;
      r.stuck = 0;
    }

    const lapsDone = Math.floor(r.progress / t.totalLength);
    if (!r.finished && lapsDone > r.lap && r.progress > 0) {
      const lapTime = state.raceT - r.lapStart;
      r.lap = lapsDone;
      r.lapStart = state.raceT;
      if (r.bestLap === null || lapTime < r.bestLap) r.bestLap = lapTime;
      if (r.lap >= state.laps) {
        r.finished = true;
        r.finishT = state.raceT;
        const pos = state.racers.filter((x) => x.finished).length;
        say(`${r.name} takes the flag in P${pos}: ${fmt(state.raceT)} with ${r.crashes + r.offs} incident${r.crashes + r.offs === 1 ? "" : "s"}.`, r);
        if (r.id === "human") {
          const key = `best-${state.trackIndex}-${state.laps}`;
          const prev = saved()[key];
          if (!prev || state.raceT < prev) save({ [key]: state.raceT });
        }
      } else {
        say(`${r.name} completes lap ${r.lap} in ${fmt(lapTime)}.`, r);
      }
    }
  }

  // Narrate the moments the shield changes what the network wanted
  function commentOnShield(r, l) {
    if (r.id !== "hybrid" || !l || !l.changed) return;
    const ids = l.out.active;
    const now = state.raceT;
    r.lastSay ??= {};
    const fire = (id, text) => {
      if (ids.includes(id) && now - (r.lastSay[id] ?? -99) > 6) {
        r.lastSay[id] = now;
        say(text, r);
      }
    };
    const dSteer = l.final.steer - l.proposed.steer;
    fire("R7", `NeuroPilot: the network steered ${l.proposed.steer >= 0 ? "right" : "left"} ${Math.abs(l.proposed.steer).toFixed(2)}; A* overrides to ${l.final.steer >= 0 ? "right" : "left"} ${Math.abs(l.final.steer).toFixed(2)} to clear a tyre stack.`);
    fire("R2", `NeuroPilot: emergency brake, ${(l.s.rays[3]).toFixed(1)} m of clear road ahead.`);
    fire("R4", `NeuroPilot: fuzzy corner brake at ${(l.final.brake * 100).toFixed(0)}% into a sharp turn.`);
    fire("R5", `NeuroPilot: ${(l.s.speed * 3.6).toFixed(0)} km/h is too fast for this bend; the shield caps throttle.`);
    if (Math.abs(dSteer) > 0.4) fire("R6", `NeuroPilot: drifting toward the kerb, steering corrected by ${dSteer.toFixed(2)}.`);
  }

  const RESPAWN_BACK = 8;
  const RESPAWN_PENALTY = 3;
  const MAX_INCIDENTS = 3;

  const fmt = (t) => {
    const m = Math.floor(t / 60);
    const s = (t - m * 60).toFixed(2).padStart(5, "0");
    return m ? `${m}:${s}` : `${(t).toFixed(2)}s`;
  };

  function order() {
    const rank = (r) => (r.finished ? 0 : r.retired ? 2 : 1);
    return [...state.racers].sort((a, b) => {
      if (rank(a) !== rank(b)) return rank(a) - rank(b);
      if (a.finished && b.finished) return a.finishT - b.finishT;
      return b.progress - a.progress;
    });
  }

  let lastLeader = null;
  function tick() {
    state.raceT += DT;
    for (const r of state.racers) stepRacer(r);
    const leader = order()[0];
    if (lastLeader && leader.id !== lastLeader && !leader.finished) say(`${leader.name} takes the lead.`, leader);
    lastLeader = leader.id;
    if (state.racers.every((r) => r.finished || r.retired) || state.raceT > 60 * 4 * state.laps) finishRace();
  }

  function finishRace() {
    state.phase = "done";
    const o = order();
    const win = o[0];
    const human = state.racers.find((r) => r.id === "human");
    let sub = o.map((r, i) => `P${i + 1} ${r.name}${r.finished ? "" : r.retired ? " (retired)" : " (DNF)"}`).join(", ");
    if (human) {
      const best = saved()[`best-${state.trackIndex}-${state.laps}`];
      if (best) sub += `. Your best here: ${fmt(best)}`;
    }
    showBanner(`${win.name} wins`, sub, false);
    $("start").textContent = "Race again";
  }

  // ---- Commentary --------------------------------------------------------
  function say(text) {
    state.log.unshift(`${state.phase === "racing" ? fmt(state.raceT) + "  " : ""}${text}`);
    state.log.length = Math.min(state.log.length, 4);
    const el = $("ticker");
    el.replaceChildren(Object.assign(document.createElement("b"), { textContent: "Race control" }));
    for (const line of state.log) el.append(Object.assign(document.createElement("p"), { textContent: line }));
  }

  function showBanner(text, sub, lights) {
    $("banner").hidden = !text && !lights;
    $("lights").hidden = !lights;
    $("bannerText").textContent = text;
    $("bannerSub").textContent = sub;
  }

  // ---- Rendering ---------------------------------------------------------
  const canvas = $("race");
  const ctx = canvas.getContext("2d");
  const mini = $("mini");
  const mctx = mini.getContext("2d");
  let trackPaths = null;
  let cam = { x: 0, y: 0, scale: 6 };

  function sizeCanvas(c) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = c.clientWidth;
    const h = c.clientHeight;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
    }
    return { w, h, dpr };
  }

  function buildPaths() {
    const t = state.track;
    const ring = (pts) => {
      const p = new Path2D();
      pts.forEach(([x, y], i) => (i ? p.lineTo(x, y) : p.moveTo(x, y)));
      p.closePath();
      return p;
    };
    const road = new Path2D();
    road.addPath(ring(t.left));
    road.addPath(ring(t.right));
    // Kerbs only on the outside of bends, like a real circuit
    const kerbL = new Path2D();
    const kerbR = new Path2D();
    const N = t.centerline.length;
    for (let i = 0; i < N; i += 1) {
      const k = (t.headings[(i + 3) % N] - t.headings[i] + 3 * Math.PI) % (2 * Math.PI) - Math.PI;
      const edge = k > 0.01 ? t.left : k < -0.01 ? t.right : null;
      const path = k > 0.01 ? kerbL : kerbR;
      if (!edge) continue;
      const a = edge[i];
      const b = edge[(i + 1) % N];
      path.moveTo(a[0], a[1]);
      path.lineTo(b[0], b[1]);
    }
    trackPaths = { road, left: ring(t.left), right: ring(t.right), center: ring(t.centerline), kerbL, kerbR };
    const xs = t.centerline.map((p) => p[0]);
    const ys = t.centerline.map((p) => p[1]);
    trackPaths.bounds = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }

  function drawWorld(c, w, h, scale, cx, cy, detail) {
    const t = state.track;
    if (!trackPaths) buildPaths();
    c.save();
    c.translate(w / 2, h / 2);
    c.scale(scale, scale);
    c.translate(-cx, -cy);

    // Grass with mowing stripes
    const [bx0, by0, bx1, by1] = trackPaths.bounds;
    if (detail) {
      const left = cx - w / 2 / scale - 20;
      const right = cx + w / 2 / scale + 20;
      const top = cy - h / 2 / scale - 20;
      const bottom = cy + h / 2 / scale + 20;
      c.fillStyle = "#3f7b35";
      c.fillRect(left, top, right - left, bottom - top);
      c.fillStyle = "#468a3b";
      for (let x = Math.floor(left / 16) * 16; x < right; x += 32) c.fillRect(x, top, 16, bottom - top);
      // Run-off: a sand trap band just outside the asphalt
      c.lineJoin = "round";
      c.strokeStyle = "#c9b48a";
      c.lineWidth = 4;
      c.stroke(trackPaths.left);
      c.stroke(trackPaths.right);
    }
    c.fillStyle = "#2e3135";
    c.fill(trackPaths.road, "evenodd");
    c.lineWidth = detail ? 0.35 : 1.2 / scale;
    c.strokeStyle = "#f2f2f2";
    c.stroke(trackPaths.left);
    c.stroke(trackPaths.right);

    if (detail) {
      c.lineWidth = 1.1;
      c.lineCap = "butt";
      for (const kp of [trackPaths.kerbL, trackPaths.kerbR]) {
        c.strokeStyle = "#ffffff";
        c.setLineDash([]);
        c.stroke(kp);
        c.strokeStyle = "#d7262b";
        c.setLineDash([2.2, 2.2]);
        c.stroke(kp);
      }
      c.setLineDash([3, 5]);
      c.lineWidth = 0.18;
      c.strokeStyle = "rgba(255,255,255,.35)";
      c.stroke(trackPaths.center);
      c.setLineDash([]);

      // Chequered start line
      const p = t.centerline[0];
      const n = t.normals[0];
      const tg = t.tangents[0];
      const sq = 1;
      for (let i = -6; i < 6; i++) {
        for (let j = 0; j < 2; j++) {
          c.fillStyle = (i + j) % 2 === 0 ? "#fff" : "#111";
          const x = p[0] + n[0] * i * sq + tg[0] * j * sq;
          const y = p[1] + n[1] * i * sq + tg[1] * j * sq;
          c.beginPath();
          c.moveTo(x, y);
          c.lineTo(x + n[0] * sq, y + n[1] * sq);
          c.lineTo(x + n[0] * sq + tg[0] * sq, y + n[1] * sq + tg[1] * sq);
          c.lineTo(x + tg[0] * sq, y + tg[1] * sq);
          c.fill();
        }
      }

      // Skid marks
      c.fillStyle = "rgba(15,15,15,.35)";
      for (const sk of state.skids) {
        c.save();
        c.translate(sk.x, sk.y);
        c.rotate(sk.h);
        c.globalAlpha = Math.max(0, 1 - sk.t / 8);
        c.fillRect(-1.6, -0.85, 0.9, 0.3);
        c.fillRect(-1.6, 0.55, 0.9, 0.3);
        c.restore();
      }
      c.globalAlpha = 1;
    }

    // Tyre stacks: a ring of tyres with a red-and-white wrap
    for (const [ox, oy, r] of state.obstacles) {
      if (detail) {
        c.fillStyle = "rgba(0,0,0,.3)";
        c.beginPath();
        c.arc(ox + 0.35, oy + 0.45, r, 0, Math.PI * 2);
        c.fill();
      }
      c.fillStyle = "#1d1f22";
      c.beginPath();
      c.arc(ox, oy, r, 0, Math.PI * 2);
      c.fill();
      c.lineWidth = r * 0.34;
      c.strokeStyle = "#f4f4f4";
      c.setLineDash([r * 0.7, r * 0.7]);
      c.beginPath();
      c.arc(ox, oy, r * 0.8, 0, Math.PI * 2);
      c.stroke();
      c.strokeStyle = "#d7262b";
      c.lineDashOffset = r * 0.7;
      c.stroke();
      c.setLineDash([]);
      c.lineDashOffset = 0;
      if (detail) {
        c.fillStyle = "#3a3d42";
        c.beginPath();
        c.arc(ox, oy, r * 0.42, 0, Math.PI * 2);
        c.fill();
      }
    }
    c.restore();
  }

  function drawCar(c, r, focus) {
    const car = r.car;
    c.save();
    c.translate(car.x, car.y);
    c.rotate(car.heading);
    if (r.respawn > 0) c.globalAlpha = 0.35 + 0.3 * Math.sin(state.raceT * 20);
    // Shadow
    c.fillStyle = "rgba(0,0,0,.35)";
    c.fillRect(-2.0, -0.75, 4.4, 1.8);
    // Wheels
    c.fillStyle = "#111";
    for (const [x, y] of [[1.25, -0.95], [1.25, 0.6], [-1.35, -1.0], [-1.35, 0.6]]) c.fillRect(x - 0.4, y, 0.8, 0.4);
    // Body: a tapered single-seater
    c.fillStyle = r.color;
    c.beginPath();
    c.moveTo(2.1, 0);
    c.lineTo(1.4, -0.35);
    c.lineTo(0.2, -0.55);
    c.lineTo(-1.7, -0.62);
    c.lineTo(-1.95, -0.4);
    c.lineTo(-1.95, 0.4);
    c.lineTo(-1.7, 0.62);
    c.lineTo(0.2, 0.55);
    c.lineTo(1.4, 0.35);
    c.closePath();
    c.fill();
    // Front and rear wings
    c.fillRect(1.75, -0.95, 0.35, 1.9);
    c.fillStyle = "#16181b";
    c.fillRect(-2.15, -0.85, 0.35, 1.7);
    // Cockpit and helmet
    c.fillStyle = "#16181b";
    c.beginPath();
    c.ellipse(-0.25, 0, 0.55, 0.28, 0, 0, Math.PI * 2);
    c.fill();
    c.fillStyle = "#f4f4f4";
    c.beginPath();
    c.arc(-0.2, 0, 0.18, 0, Math.PI * 2);
    c.fill();
    // Light edge along the body
    c.strokeStyle = "rgba(255,255,255,.45)";
    c.lineWidth = 0.08;
    c.beginPath();
    c.moveTo(1.4, -0.33);
    c.lineTo(-1.6, -0.58);
    c.stroke();
    if (focus) {
      c.strokeStyle = "#ffffff";
      c.lineWidth = 0.15;
      c.beginPath();
      c.arc(0, 0, 3.2, 0, Math.PI * 2);
      c.stroke();
    }
    c.restore();
  }

  function drawFocusOverlays(c, r) {
    const l = r.last;
    if (!l) return;
    const car = r.car;
    // Sensor rays
    c.lineWidth = 0.12;
    l.s.rays.forEach((d, i) => {
      const a = car.heading + RAY_ANGLES[i];
      const near = d < 20;
      c.strokeStyle = near ? "rgba(255,90,80,.85)" : "rgba(255,255,255,.4)";
      c.beginPath();
      c.moveTo(car.x, car.y);
      c.lineTo(car.x + Math.cos(a) * d, car.y + Math.sin(a) * d);
      c.stroke();
      if (d < 50) {
        c.fillStyle = c.strokeStyle;
        c.beginPath();
        c.arc(car.x + Math.cos(a) * d, car.y + Math.sin(a) * d, 0.35, 0, Math.PI * 2);
        c.fill();
      }
    });
    // A* detour line, drawn in the track frame
    if (l.plan) {
      const t = state.track;
      c.strokeStyle = "#c9a8ff";
      c.lineWidth = 0.5;
      c.setLineDash([1, 0.8]);
      c.beginPath();
      l.plan.path.forEach(([ds, lat], i) => {
        const [x, y] = t.pointAt(l.s.s + ds, lat);
        i ? c.lineTo(x, y) : c.moveTo(x, y);
      });
      c.stroke();
      c.setLineDash([]);
      const end = l.plan.path.find(([, lat]) => lat === l.plan.target) || l.plan.path[l.plan.path.length - 1];
      const [tx, ty] = t.pointAt(l.s.s + end[0], l.plan.target);
      c.fillStyle = "#c9a8ff";
      c.beginPath();
      c.arc(tx, ty, 0.6, 0, Math.PI * 2);
      c.fill();
    }
  }

  function draw() {
    const { w, h, dpr } = sizeCanvas(canvas);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const focus = state.racers.find((r) => r.id === state.focus) || state.racers[0];
    if (!state.track || !focus) return;

    let scale;
    let cx;
    let cy;
    if (state.wholeView) {
      if (!trackPaths) buildPaths();
      const [x0, y0, x1, y1] = trackPaths.bounds;
      scale = Math.min(w / (x1 - x0 + 30), h / (y1 - y0 + 30));
      cx = (x0 + x1) / 2;
      cy = (y0 + y1) / 2;
    } else {
      scale = clip(Math.min(w, h) / 85, 4.5, 9);
      // Look a little ahead of the car
      const lead = focus.car.velocity * 0.6;
      const tx = focus.car.x + Math.cos(focus.car.heading) * lead;
      const ty = focus.car.y + Math.sin(focus.car.heading) * lead;
      const k = reduceMotion ? 1 : 0.15;
      cam.x += (tx - cam.x) * k;
      cam.y += (ty - cam.y) * k;
      cx = cam.x;
      cy = cam.y;
    }
    drawWorld(ctx, w, h, scale, cx, cy, true);

    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.scale(scale, scale);
    ctx.translate(-cx, -cy);
    drawFocusOverlays(ctx, focus);
    for (const r of state.racers) if (r !== focus) drawCar(ctx, r, false);
    drawCar(ctx, focus, true);
    // Crash bursts
    for (const b of state.bursts) {
      const k = b.t / 0.8;
      ctx.strokeStyle = `rgba(255,255,255,${1 - k})`;
      ctx.lineWidth = 0.3;
      for (let i = 0; i < 10; i++) {
        const a = (i / 10) * Math.PI * 2;
        ctx.beginPath();
        ctx.moveTo(b.x + Math.cos(a) * (1 + k * 2), b.y + Math.sin(a) * (1 + k * 2));
        ctx.lineTo(b.x + Math.cos(a) * (1.8 + k * 5), b.y + Math.sin(a) * (1.8 + k * 5));
        ctx.stroke();
      }
    }
    ctx.restore();

    // Name tags in screen space, nudged apart when cars bunch up
    ctx.font = "600 13px Saira, system-ui, sans-serif";
    ctx.textAlign = "center";
    const tags = state.racers.map((r) => ({
      r,
      x: (r.car.x - cx) * scale + w / 2,
      y: (r.car.y - cy) * scale + h / 2 - 3.4 * scale - 6,
      w: ctx.measureText(r.name).width + 12,
    })).sort((a, b) => a.y - b.y);
    for (let i = 1; i < tags.length; i++) {
      for (let j = 0; j < i; j++) {
        const a = tags[j];
        const b = tags[i];
        if (Math.abs(a.x - b.x) < (a.w + b.w) / 2 && Math.abs(a.y - b.y) < 24) b.y = a.y + 24;
      }
    }
    for (const tg of tags) {
      const { r, x: sx, y: sy, w: tw } = tg;
      if (sx < -40 || sx > w + 40 || sy < -20 || sy > h + 20) continue;
      ctx.fillStyle = "rgba(22,24,27,.85)";
      ctx.fillRect(sx - tw / 2, sy - 16, tw, 20);
      ctx.fillStyle = r.color;
      ctx.fillRect(sx - tw / 2, sy + 2, tw, 3);
      ctx.fillStyle = "#fff";
      ctx.fillText(r.name, sx, sy - 1);
    }

    // Minimap
    const m = sizeCanvas(mini);
    mctx.setTransform(m.dpr, 0, 0, m.dpr, 0, 0);
    mctx.clearRect(0, 0, m.w, m.h);
    const [x0, y0, x1, y1] = trackPaths.bounds;
    const ms = Math.min(m.w / (x1 - x0 + 20), m.h / (y1 - y0 + 20));
    drawWorld(mctx, m.w, m.h, ms, (x0 + x1) / 2, (y0 + y1) / 2, false);
    mctx.save();
    mctx.translate(m.w / 2, m.h / 2);
    mctx.scale(ms, ms);
    mctx.translate(-(x0 + x1) / 2, -(y0 + y1) / 2);
    for (const r of state.racers) {
      mctx.fillStyle = r.color;
      mctx.strokeStyle = "#fff";
      mctx.lineWidth = 1.5 / ms;
      mctx.beginPath();
      mctx.arc(r.car.x, r.car.y, (r.id === state.focus ? 6 : 4.5) / ms, 0, Math.PI * 2);
      mctx.fill();
      mctx.stroke();
    }
    mctx.restore();
  }

  // ---- Timing tower and glass box -----------------------------------------
  function renderTower() {
    const el = $("tower");
    const o = order();
    const leader = o[0];
    el.replaceChildren(...o.map((r, i) => {
      const row = document.createElement("div");
      row.dataset.focus = String(r.id === state.focus);
      row.dataset.id = r.id;
      const gap = r.retired ? "Retired" : i === 0
        ? (r.finished ? fmt(r.finishT) : `Lap ${Math.min(state.laps, r.lap + 1)}/${state.laps}`)
        : r.finished ? `+${(r.finishT - leader.finishT).toFixed(2)}s`
          : `-${Math.max(0, leader.progress - r.progress).toFixed(0)} m`;
      const inc = r.crashes + r.offs;
      const pos = document.createElement("span");
      pos.textContent = String(i + 1);
      const bar = document.createElement("i");
      bar.style.background = r.color;
      const name = document.createElement("span");
      name.textContent = r.name;
      if (inc) name.append(Object.assign(document.createElement("small"), { textContent: `  ${inc}×` , title: `${inc} incidents` }));
      const g = document.createElement("small");
      g.textContent = gap;
      row.append(pos, bar, name, g);
      return row;
    }));
  }

  function bar(label, value, ghost, signed) {
    // value and ghost in [0,1] or [-1,1] when signed
    const pct = (v) => (signed ? (v + 1) * 50 : v * 100);
    const left = signed ? Math.min(50, pct(value)) : 0;
    const width = signed ? Math.abs(pct(value) - 50) : pct(value);
    return `<span>${label}</span><span class="track">${signed ? "<em></em>" : ""}<b style="left:${left}%;width:${width}%"></b>${ghost === null ? "" : `<u style="left:calc(${pct(ghost)}% - 1px)"></u>`}</span><span class="num">${(signed && value > 0 ? "+" : "") + value.toFixed(2)}</span>`;
  }

  function renderBrain() {
    const r = state.racers.find((x) => x.id === state.focus);
    if (!r || !r.last) return;
    const l = r.last;
    $("bColor").style.background = r.color;
    $("bName").textContent = r.name;
    $("bWhat").textContent = `${r.what} ${(l.s.speed * 3.6).toFixed(0)} km/h.`;
    const shielded = r.id === "hybrid" || r.id === "rules";
    $("bStrategy").textContent = r.id === "rl" ? "No shield" : STRATEGY[l.out.decision.strategy] || "Cruise";
    const ghost = r.id === "hybrid";
    $("bControls").innerHTML =
      bar("Steer", l.final.steer, ghost ? l.proposed.steer : null, true) +
      bar("Throttle", l.final.throttle, ghost ? l.proposed.throttle : null, false) +
      bar("Brake", l.final.brake, ghost ? l.proposed.brake : null, false);
    $("bLegend").textContent = r.id === "hybrid"
      ? `Bar is what the car does; the tick is what the network asked for. Shield changed ${(100 * r.shieldSteps / Math.max(1, r.steps)).toFixed(0)}% of steps so far.`
      : r.id === "rl" ? "The network's raw output, driven as is. Lit rules below are warnings it does not hear."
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
      `<div><div class="bars">${rows(fz.speed)}</div><p class="legend">Speed ${(l.s.speed).toFixed(1)} m/s</p></div>` +
      `<div><div class="bars">${rows(fz.curve)}</div><p class="legend">Curve ${Math.abs(l.s.curvatureOfRoad).toFixed(3)} rad/m</p></div>` +
      `<div style="grid-column:1/-1"><div class="bars">${bar("brake out", fz.value, null, false)}</div></div>`;

    $("bFacts").innerHTML = FACT_NAMES.map((f) => `<span class="${l.out.facts[f] ? "on" : ""}">${FACT_LABEL[f]}</span>`).join("");
  }

  // ---- Main loop ---------------------------------------------------------
  let acc = 0;
  let lastT = performance.now();
  let uiT = 0;
  function frame(now) {
    const dt = Math.min(0.1, (now - lastT) / 1000);
    lastT = now;
    if (state.phase === "lights") {
      state.lightsT += dt;
      const on = Math.min(5, Math.floor(state.lightsT / 0.6));
      [...$("lights").children].forEach((el, i) => el.classList.toggle("on", i < on));
      if (state.lightsT > 3.0 + 0.4) {
        state.phase = "racing";
        showBanner("", "", false);
        say("Lights out and away we go.");
      }
    } else if (state.phase === "racing") {
      acc += dt * state.speed;
      let n = 0;
      while (acc >= DT && n < 40) {
        tick();
        acc -= DT;
        n++;
        if (state.phase !== "racing") break;
      }
    }
    for (const s of state.skids) s.t += dt;
    state.skids = state.skids.filter((s) => s.t < 8).slice(-600);
    for (const b of state.bursts) b.t += dt;
    state.bursts = state.bursts.filter((b) => b.t < 0.8);
    if (state.phase === "grid") for (const r of state.racers) think(r, true);
    draw();
    uiT += dt;
    if (uiT > 0.1) {
      uiT = 0;
      renderTower();
      renderBrain();
    }
    requestAnimationFrame(frame);
  }

  // ---- Results band (Python evaluation) ------------------------------------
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
        return `<span>${name.replace(" (PPO)", "").replace(" (hybrid)", "")}</span><span class="track"><b class="${names[name]}" style="width:${w}%"></b></span><span class="num">${show(v)}</span>`;
      }).join("");
      return `<div><h3>${title}</h3><div class="bars">${rows}</div></div>`;
    }).join("");
  }

  // ---- Input -------------------------------------------------------------
  function bindInput() {
    addEventListener("keydown", (e) => {
      if (e.target instanceof HTMLSelectElement) return;
      if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", " "].includes(e.key) && state.mode === "human" && state.phase === "racing") e.preventDefault();
      keys.add(e.key);
      if (e.key >= "1" && e.key <= "4") {
        const r = order()[Number(e.key) - 1];
        if (r) setFocus(r.id);
      }
      if (e.key === "v" || e.key === "V") toggleView();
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
      // Pick the car nearest the click
      const rect = canvas.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      let best = null;
      let bestD = 40;
      for (const r of state.racers) {
        const p = screenPos(r.car.x, r.car.y, rect.width, rect.height);
        const d = Math.hypot(p[0] - px, p[1] - py);
        if (d < bestD) { bestD = d; best = r; }
      }
      if (best) { setFocus(best.id); return; }
      dropStack(px, py, rect.width, rect.height);
    });
    $("start").addEventListener("click", () => {
      if (state.phase === "done") setupRace();
      startLights();
      $("start").textContent = "Restart";
    });
    $("view").addEventListener("click", toggleView);
    $("mode").addEventListener("change", (e) => { state.mode = e.target.value; document.body.classList.toggle("human-mode", state.mode === "human"); if (state.mode === "human") state.focus = "human"; persist(); setupRace(); $("start").textContent = "Start race"; });
    $("trackSel").addEventListener("change", (e) => { state.trackIndex = Number(e.target.value); persist(); setupRace(); $("start").textContent = "Start race"; });
    $("laps").addEventListener("change", (e) => { state.laps = Number(e.target.value); persist(); setupRace(); $("start").textContent = "Start race"; });
    $("speed").addEventListener("change", (e) => { state.speed = Number(e.target.value); persist(); });
  }

  const MAX_DROPS = 12;
  function dropStack(px, py, w, h) {
    if (!state.track || state.phase === "loading") return;
    if (state.dropped >= MAX_DROPS) { say(`That's ${MAX_DROPS} extra tyre stacks; restart the race to clear them.`); return; }
    screenPos(0, 0, w, h);
    const x = (px - w / 2) / lastView.scale + lastView.cx;
    const y = (py - h / 2) / lastView.scale + lastView.cy;
    const [s, lat] = state.track.project(x, y);
    if (Math.abs(lat) > state.track.halfWidth - 1.2) return;
    const tooClose = state.racers.some((r) => Math.hypot(r.car.x - x, r.car.y - y) < 4);
    if (tooClose) return;
    state.obstacles.push([x, y, 1.3]);
    state.segments = state.track.segments.concat(obstacleSegments(state.obstacles));
    state.dropped++;
    state.bursts.push({ x, y, t: 0 });
    say(`A tyre stack lands on the road, ${Math.round(s)} m round the lap. Nobody trained for this one.`);
  }

  let lastView = null;
  function screenPos(x, y, w, h) {
    // Recompute the same transform draw() used
    let scale;
    let cx;
    let cy;
    if (state.wholeView) {
      const [x0, y0, x1, y1] = trackPaths.bounds;
      scale = Math.min(w / (x1 - x0 + 30), h / (y1 - y0 + 30));
      cx = (x0 + x1) / 2;
      cy = (y0 + y1) / 2;
    } else {
      scale = clip(Math.min(w, h) / 85, 4.5, 9);
      cx = cam.x;
      cy = cam.y;
    }
    lastView = { scale, cx, cy };
    return [(x - cx) * scale + w / 2, (y - cy) * scale + h / 2];
  }

  function setFocus(id) {
    state.focus = id;
    persist();
    renderTower();
    renderBrain();
  }
  function toggleView() {
    state.wholeView = !state.wholeView;
    $("view").setAttribute("aria-pressed", String(state.wholeView));
    persist();
  }
  function persist() {
    const snap = { trackIndex: state.trackIndex, mode: state.mode, laps: state.laps, speed: state.speed, wholeView: state.wholeView, focus: state.focus };
    save(snap);
    hotState = snap;
  }

  let hotState = {};
  window.claude?.hot?.snapshot?.(() => hotState);

  // ---- Boot --------------------------------------------------------------
  async function boot(restored) {
    showBanner("Loading the circuit…", "", false);
    try {
      const [tracks, policy, evalData] = await Promise.all([
        fetch("data/tracks.json").then((r) => r.json()),
        fetch("data/policy.json").then((r) => r.json()),
        fetch("data/eval.json").then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      state.tracks = tracks;
      state.policy = makePolicy(policy);
      state.evalData = evalData;
    } catch (err) {
      showBanner("Could not load the race data", "Serve the web folder over HTTP (python -m http.server) and reload.", false);
      return;
    }
    const pref = { ...saved(), ...(restored || {}) };
    // First visit opens on circuit 2: a typical one, where pure RL crashes (as on 72% of held-out circuits)
    state.trackIndex = clip(Number(pref.trackIndex ?? 1) || 0, 0, state.tracks.length - 1);
    state.mode = pref.mode === "human" ? "human" : "watch";
    state.laps = [1, 2, 3].includes(Number(pref.laps)) ? Number(pref.laps) : 2;
    state.speed = [1, 2, 4].includes(Number(pref.speed)) ? Number(pref.speed) : 1;
    state.wholeView = !!pref.wholeView;
    state.focus = pref.focus || (state.mode === "human" ? "human" : "hybrid");
    $("trackSel").innerHTML = state.tracks.map((t, i) => `<option value="${i}">Circuit ${i + 1} (${Math.round(t.length)} m)</option>`).join("");
    $("trackSel").value = String(state.trackIndex);
    $("mode").value = state.mode;
    $("laps").value = String(state.laps);
    $("speed").value = String(state.speed);
    $("view").setAttribute("aria-pressed", String(state.wholeView));
    document.body.classList.toggle("human-mode", state.mode === "human");
    persist();
    bindInput();
    setupRace();
    renderResults();
    const r0 = state.racers.find((r) => r.id === state.focus);
    if (r0) { cam.x = r0.car.x; cam.y = r0.car.y; }
    requestAnimationFrame(frame);
  }

  // Read-only handle for tests and the curious
  window.neuropilot = { state, dropAhead: (id, metres = 22) => {
    const r = state.racers.find((x) => x.id === id);
    const [s, lat] = state.track.project(r.car.x, r.car.y);
    const [x, y] = state.track.pointAt(s + metres, lat);
    state.obstacles.push([x, y, 1.3]);
    state.segments = state.track.segments.concat(obstacleSegments(state.obstacles));
    state.dropped++;
  } };

  const hot = window.claude?.hot;
  if (hot?.ready) hot.ready((d) => boot(d)); else boot(hot?.data);
}
