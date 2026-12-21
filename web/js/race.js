// Race rules and state, independent of how the race is drawn.
import { Car, Track, DT, CAR_COLLISION_RADIUS, obstacleSegments, readSensors, observation, decodeAction } from "./sim.js";
import { decide, shield, ruleDriver } from "./brain.js";

const clip = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export const DRIVERS = [
  { id: "hybrid", name: "NeuroPilot", color: "#7a3cf0", what: "Neural network proposes, 13 rules shield it." },
  { id: "rl", name: "Pure RL", color: "#e8453c", what: "The same PPO network, driving with no rules at all." },
  { id: "rules", name: "Rules only", color: "#2c6be0", what: "A geometric line-follower, shielded by the same rules." },
];
export const HUMAN = { id: "human", name: "You", color: "#f2c230", what: "Lit rules are what NeuroPilot's shield would do for you." };

export const RESPAWN_BACK = 8;
export const RESPAWN_PENALTY = 3;
export const MAX_INCIDENTS = 3;
export const MAX_DROPS = 12;

export const fmt = (t) => {
  const m = Math.floor(t / 60);
  const s = (t - m * 60).toFixed(2).padStart(5, "0");
  return m ? `${m}:${s}` : `${t.toFixed(2)}s`;
};

// drivers: optional list of extra driver definitions, each { id, name, color, what, number, policy },
// raced as pure networks with no shield (the "watch it learn" timeline uses one per training moment)
export function createRace({ spec, policy, mode, laps, onSay, contact = true, grip = 1, driver = null, entrants = null, names = {}, drivers = null }) {
  const track = new Track(spec.controlPoints);
  const obstacles = spec.obstacles.map((o) => [...o]);
  const race = {
    track, obstacles, segments: track.segments.concat(obstacleSegments(obstacles)),
    mode, laps, contact, grip, phase: "grid", raceT: 0, racers: [], dropped: 0, contacts: 0,
    input: { steer: 0, throttle: 0, brake: 0 },
    events: [], // { type: "crash" | "drop" | "finish", x, y, id }
  };
  const say = (text) => onSay(text, race);

  function makeRacer(d, slot) {
    const back = 8 + slot * 7;
    const lat = slot % 2 === 0 ? -2.5 : 2.5;
    const [x, y, h] = track.pointAt(track.totalLength - back, lat);
    const car = new Car(x, y, h);
    car.grip = grip;
    const [s0] = track.project(x, y);
    return {
      ...d, car, prevS: s0, progress: -back, lap: 0, lapStart: 0, bestLap: null,
      crashes: 0, offs: 0, shieldSteps: 0, steps: 0, finished: false, finishT: null, retired: false,
      respawn: 0, respawnPenalty: false, stuck: 0, lastSay: {},
      ctx: { car, track, obstacles, plan: null }, last: null,
    };
  }

  const all = [HUMAN, ...DRIVERS];
  const list = (drivers || (entrants ? entrants.map((id) => all.find((d) => d.id === id)) : mode === "human" ? all : DRIVERS))
    .map((d) => (names[d.id] ? { ...d, ...names[d.id] } : d));
  race.racers = list.map((d, i) => makeRacer(d, i));

  // Compute a racer's action and keep everything the glass box shows
  race.think = (r, dryRun = false) => {
    // With contact on, the rules can see the other cars; the network keeps the input it was trained on (no cars)
    const opponents = race.contact ? race.racers.filter((o) => o !== r && !o.retired && o.respawn <= 0).map((o) => o.car) : null;
    const s = readSensors(r.car, track, race.segments, opponents);
    let proposed;
    let acts = null;
    if (r.id === "rules") proposed = (driver || ruleDriver)(s);
    else if (r.id === "human") proposed = { ...race.input };
    else {
      const net = r.policy || policy;
      acts = net.forward(observation({ ...s, opponentGapInMeter: null, opponentClosingSpeed: 0 }));
      proposed = decodeAction(acts.at(-1).map((v) => clip(v, -1, 1)));
    }
    // Every car is evaluated by the rules, so the panel can show what pure RL ignores
    const out = decide(s, proposed, r.ctx);
    let final = proposed;
    let changed = false;
    if (r.id === "hybrid" || r.id === "rules") {
      const sh = shield(proposed, out.decision);
      final = sh.action;
      changed = sh.changed;
    }
    r.last = { s, proposed, final, out, changed, plan: r.ctx.plan, acts };
    if (!dryRun && changed && !r.finished) r.shieldSteps++;
    return final;
  };

  // Back on the centre line a little behind the incident: a crash never moves a car forward
  function respawnPoint(r) {
    let [s] = track.project(r.car.x, r.car.y);
    s -= RESPAWN_BACK;
    for (let i = 0; i < 40; i++) {
      const [x, y] = track.pointAt(s, 0);
      if (obstacles.every(([ox, oy, rad]) => Math.hypot(x - ox, y - oy) > rad + CAR_COLLISION_RADIUS + 2.5)) return s;
      s -= 2;
    }
    return s;
  }

  function incident(r, kind) {
    race.events.push({ type: "crash", x: r.car.x, y: r.car.y, id: r.id, speed: r.car.velocity });
    if (r.finished) {
      r.respawn = 1.2;
      return;
    }
    r.respawnPenalty = true;
    if (kind === "crash") r.crashes++;
    else r.offs++;
    const where = `${Math.round(clip((r.progress / track.totalLength - r.lap) * 100, 0, 100))}% round lap ${r.lap + 1}`;
    if (kind === "crash") say(`${r.name} hits a tyre stack at ${(r.car.velocity * 3.6).toFixed(0)} km/h, ${where}.`);
    else say(`${r.name} runs wide and leaves the circuit, ${where}.`);
    if (r.crashes + r.offs >= MAX_INCIDENTS) {
      r.retired = true;
      r.car.velocity = 0;
      say(`${r.name} retires after ${MAX_INCIDENTS} incidents.`);
      return;
    }
    r.respawn = RESPAWN_PENALTY;
  }

  function commentOnShield(r, l) {
    if (r.id !== "hybrid" || !l || !l.changed) return;
    const ids = l.out.active;
    const fire = (id, text) => {
      if (ids.includes(id) && race.raceT - (r.lastSay[id] ?? -99) > 6) {
        r.lastSay[id] = race.raceT;
        say(text);
      }
    };
    const side = (v) => `${v >= 0 ? "right" : "left"} ${Math.abs(v).toFixed(2)}`;
    fire("R7", `NeuroPilot: the network steered ${side(l.proposed.steer)}; A* overrides to ${side(l.final.steer)} to clear a tyre stack.`);
    fire("R2", `NeuroPilot: emergency brake, ${l.s.rays[3].toFixed(1)} m of clear road ahead.`);
    fire("R4", `NeuroPilot: fuzzy corner brake at ${(l.final.brake * 100).toFixed(0)}% into a sharp turn.`);
    fire("R5", `NeuroPilot: ${(l.s.speed * 3.6).toFixed(0)} km/h is too fast for this bend; the shield caps throttle.`);
    if (Math.abs(l.final.steer - l.proposed.steer) > 0.4) fire("R6", "NeuroPilot: drifting toward the kerb, steering corrected.");
  }

  function stepRacer(r) {
    if (r.retired) return;
    if (r.respawn > 0) {
      r.respawn -= DT;
      if (r.respawn <= 0) {
        const s = r.respawnPenalty ? respawnPoint(r) : track.project(r.car.x, r.car.y)[0];
        r.respawnPenalty = false;
        const [x, y, h] = track.pointAt(s, 0);
        r.car.reset(x, y, h);
        const [s2] = track.project(x, y);
        r.progress += track.signedProgress(r.prevS, s2);
        r.prevS = s2;
        r.stuck = 0;
      }
      return;
    }
    const a = race.think(r);
    r.car.update(a.steer, a.throttle, a.brake);
    const pt = [Math.round(r.car.x * 100) / 100, Math.round(r.car.y * 100) / 100, Math.round(r.car.heading * 1000) / 1000];
    (r.trace ||= []).push(pt);
    if (!r.finished) r.steps++;
    const [s, lat] = track.project(r.car.x, r.car.y);
    r.progress += track.signedProgress(r.prevS, s);
    r.prevS = s;
    commentOnShield(r, r.last);

    if (obstacles.some(([ox, oy, rad]) => Math.hypot(r.car.x - ox, r.car.y - oy) < rad + CAR_COLLISION_RADIUS)) return incident(r, "crash");
    if (Math.abs(lat) > track.halfWidth + 0.5) return incident(r, "off");

    r.stuck = r.car.velocity < 0.5 ? r.stuck + DT : 0;
    if (r.stuck > 4 && !r.finished) {
      say(`${r.name} has stalled. Marshals push it back onto the line.`);
      r.respawn = 0.6;
      r.stuck = 0;
    }

    const lapsDone = Math.floor(r.progress / track.totalLength);
    if (!r.finished && lapsDone > r.lap && r.progress > 0) {
      const lapTime = race.raceT - r.lapStart;
      const lapTrace = r.trace || [];
      r.trace = [];
      if (r.bestLap === null || lapTime < r.bestLap) r.bestTrace = lapTrace;
      race.events.push({ type: "lap", id: r.id, time: lapTime, trace: lapTrace, clean: r.crashes + r.offs === (r.lapIncidents ?? 0) });
      r.lapIncidents = r.crashes + r.offs;
      r.lap = lapsDone;
      r.lapStart = race.raceT;
      if (r.bestLap === null || lapTime < r.bestLap) r.bestLap = lapTime;
      if (r.lap >= race.laps) {
        r.finished = true;
        r.finishT = race.raceT;
        const pos = race.racers.filter((x) => x.finished).length;
        race.events.push({ type: "finish", id: r.id });
        say(`${r.name} takes the flag in P${pos}: ${fmt(race.raceT)} with ${r.crashes + r.offs} incident${r.crashes + r.offs === 1 ? "" : "s"}.`);
      } else {
        say(`${r.name} completes lap ${r.lap} in ${fmt(lapTime)}.`);
      }
    }
  }

  race.order = () => {
    const rank = (r) => (r.finished ? 0 : r.retired ? 2 : 1);
    return [...race.racers].sort((a, b) => {
      if (rank(a) !== rank(b)) return rank(a) - rank(b);
      if (a.finished && b.finished) return a.finishT - b.finishT;
      return b.progress - a.progress;
    });
  };

  let lastLeader = null;
  // Wheel-to-wheel contact: cars push apart and the one behind loses speed
  function resolveContact() {
    const live = race.racers.filter((r) => !r.retired && r.respawn <= 0);
    const minD = 2 * CAR_COLLISION_RADIUS;
    for (let i = 0; i < live.length; i++) {
      for (let j = i + 1; j < live.length; j++) {
        const a = live[i].car;
        const b = live[j].car;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const d = Math.hypot(dx, dy);
        if (d >= minD || d < 1e-6) continue;
        const push = (minD - d) / 2;
        a.x -= (dx / d) * push;
        a.y -= (dy / d) * push;
        b.x += (dx / d) * push;
        b.y += (dy / d) * push;
        const [behind, ahead] = live[i].progress < live[j].progress ? [live[i], live[j]] : [live[j], live[i]];
        const hit = Math.max(0, behind.car.velocity - ahead.car.velocity);
        behind.car.velocity *= 0.7;
        ahead.car.velocity *= 0.95;
        if (race.raceT - (behind.lastContact ?? -9) > 1.5) {
          race.contacts++;
          race.events.push({ type: "contact", x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
          if (hit > 3 || race.raceT - (race.lastContactSay ?? -9) > 8) {
            race.lastContactSay = race.raceT;
            say(`Contact: ${behind.name} runs into the back of ${ahead.name}${hit > 3 ? ` at ${(hit * 3.6).toFixed(0)} km/h closing speed` : ""}.`);
          }
        }
        behind.lastContact = race.raceT;
      }
    }
  }

  race.tick = () => {
    race.raceT += DT;
    for (const r of race.racers) stepRacer(r);
    if (race.contact) resolveContact();
    // Every tick of every car, for ghosts (index = tick number)
    for (const r of race.racers) if (!r.finished && !r.retired) (r.full ||= []).push([Math.round(r.car.x * 100) / 100, Math.round(r.car.y * 100) / 100, Math.round(r.car.heading * 1000) / 1000]);
    const leader = race.order()[0];
    if (lastLeader && leader.id !== lastLeader && !leader.finished) say(`${leader.name} takes the lead.`);
    lastLeader = leader.id;
    if (race.racers.every((r) => r.finished || r.retired) || race.raceT > 240 * race.laps) race.phase = "done";
  };

  // Drop a tyre stack at a world point on the road; false if it is not allowed there
  race.dropAt = (x, y) => {
    if (race.dropped >= MAX_DROPS) {
      say(`That's ${MAX_DROPS} extra tyre stacks; restart the race to clear them.`);
      return false;
    }
    const [s, lat] = track.project(x, y);
    if (Math.abs(lat) > track.halfWidth - 1.2) return false;
    if (race.racers.some((r) => Math.hypot(r.car.x - x, r.car.y - y) < 4)) return false;
    obstacles.push([x, y, 1.3]);
    race.segments = track.segments.concat(obstacleSegments(obstacles));
    race.dropped++;
    race.events.push({ type: "drop", x, y, r: 1.3 });
    say(`A tyre stack lands on the road, ${Math.round(s)} m round the lap. Nobody trained for this one.`);
    return true;
  };
  race.dropAhead = (id, metres = 24) => {
    const r = race.racers.find((x) => x.id === id);
    const [s, lat] = track.project(r.car.x, r.car.y);
    const [x, y] = track.pointAt(s + metres, lat);
    return race.dropAt(x, y);
  };

  for (const r of race.racers) race.think(r, true);
  return race;
}
