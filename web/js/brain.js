// The decision stack: facts, fuzzy controllers, the 13 rules, the A* detour
// planner, the safety shield and the PPO policy. Ports of symbolic/, fuzzy/,
// planning/ and integration/ in the Python package.

import { MAX_STEER, WHEELBASE, V_MAX, wrapAngle } from "./sim.js";

const clip = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
// Python round(): halves go to the even neighbour
const pyRound = (v) => {
  const f = Math.floor(v);
  const d = v - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
};

// ---- Facts (symbolic/fact/Config.toml + FactPredicateConfig.py) -----------

export const CONFIG = {
  speedHigh: 20.0,
  speedLow: 8.0,
  cornerAhead: 0.02,
  sharpTurn: 0.04,
  overspeedMargin: 1.15,
  overspeedLatAccel: 6.0,
  nearEdge: 1.5,
  obstacleAhead: 20.0,
  obstacleClose: 8.0,
  opponentNear: 15.0,
  collisionRiskHigh: 1.5,
  sideFree: 15.0,
  stalled: 1.0,
  headingMisaligned: 0.6,
};
const PATH_LOOKAHEAD = 25.0;
const PATH_HALF_WIDTH = 1.6;

export const FACT_NAMES = [
  "speedHigh", "speedLow", "cornerAhead", "sharpTurn", "overspeedForCorner", "nearEdge",
  "outsideTrack", "driftingOutward", "obstacleAhead", "obstacleClose", "obstacleInPath",
  "opponentNear", "collisionRiskHigh", "sideFreeLeft", "sideFreeRight", "stalled",
  "headingMisaligned", "clearRoad",
];

function obstacleInPath(ctx) {
  if (!ctx || !ctx.obstacles || !ctx.obstacles.length) return false;
  const { car, track } = ctx;
  const [carS, carLat] = track.project(car.x, car.y);
  for (const [ox, oy, r] of ctx.obstacles) {
    const [os, olat] = track.project(ox, oy);
    const ds = track.signedProgress(carS, os);
    if (ds > -r && ds < PATH_LOOKAHEAD && Math.abs(olat - carLat) < r + PATH_HALF_WIDTH + 1.5) return true;
  }
  return false;
}

export function resolveFacts(s, ctx) {
  const c = CONFIG;
  const f = {};
  f.speedHigh = s.speed > c.speedHigh;
  f.speedLow = s.speed < c.speedLow;
  const k = Math.abs(s.curvatureOfRoad);
  f.cornerAhead = k > c.cornerAhead;
  f.sharpTurn = k > c.sharpTurn;
  f.overspeedForCorner = k > 1e-6 && s.speed > c.overspeedMargin * Math.sqrt(c.overspeedLatAccel / k);
  f.nearEdge = Math.abs(s.lateralOffset) > s.halfWidth - c.nearEdge;
  f.outsideTrack = Math.abs(s.lateralOffset) > s.halfWidth;
  f.driftingOutward = f.nearEdge && s.headingError * s.lateralOffset > 0;
  f.obstacleAhead = s.rays[3] < c.obstacleAhead;
  f.obstacleClose = s.rays[3] < c.obstacleClose;
  f.obstacleInPath = obstacleInPath(ctx);
  f.collisionRiskHigh = s.timeToCollide > 0 && s.timeToCollide < c.collisionRiskHigh;
  f.sideFreeLeft = s.rays[1] > c.sideFree;
  f.sideFreeRight = s.rays[5] > c.sideFree;
  f.stalled = s.speed < c.stalled;
  f.headingMisaligned = Math.abs(s.headingError) > c.headingMisaligned;
  f.opponentNear = s.opponentGapInMeter !== null && s.opponentGapInMeter < c.opponentNear;
  f.clearRoad = ![
    f.obstacleClose, f.obstacleAhead, f.obstacleInPath, f.opponentNear, f.collisionRiskHigh, f.nearEdge,
    f.outsideTrack, f.driftingOutward, f.headingMisaligned, f.overspeedForCorner, f.stalled,
  ].some(Boolean);
  return f;
}

// ---- Fuzzy logic (scikit-fuzzy semantics) ---------------------------------

const arange = (start, stop, step) => {
  const out = [];
  const n = Math.ceil((stop - start) / step);
  for (let i = 0; i < n; i++) out.push(start + i * step);
  return out;
};

function trimf(x, [a, b, c]) {
  return x.map((v) => {
    if (v === b) return 1;
    if (a !== b && a < v && v < b) return (v - a) / (b - a);
    if (b !== c && b < v && v < c) return (c - v) / (c - b);
    return 0;
  });
}

function trapmf(x, [a, b, c, d]) {
  const left = trimf(x, [a, b, b]);
  const right = trimf(x, [c, c, d]);
  return x.map((v, i) => {
    if (v < a || v > d) return 0;
    if (v <= b) return left[i];
    if (v >= c) return right[i];
    return 1;
  });
}

function interp(xv, xs, ys) {
  if (xv <= xs[0]) return ys[0];
  if (xv >= xs[xs.length - 1]) return ys[ys.length - 1];
  let lo = 0;
  let hi = xs.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= xv) lo = mid;
    else hi = mid;
  }
  const t = (xv - xs[lo]) / (xs[hi] - xs[lo]);
  return ys[lo] + t * (ys[hi] - ys[lo]);
}

function centroid(x, mf) {
  let moment = 0;
  let area = 0;
  for (let i = 1; i < x.length; i++) {
    const x1 = x[i - 1];
    const x2 = x[i];
    const y1 = mf[i - 1];
    const y2 = mf[i];
    if ((y1 === 0 && y2 === 0) || x1 === x2) continue;
    let m;
    let a;
    if (y1 === y2) {
      m = 0.5 * (x1 + x2);
      a = (x2 - x1) * y1;
    } else if (y1 === 0) {
      m = (2 / 3) * (x2 - x1) + x1;
      a = 0.5 * (x2 - x1) * y2;
    } else if (y2 === 0) {
      m = (1 / 3) * (x2 - x1) + x1;
      a = 0.5 * (x2 - x1) * y1;
    } else {
      m = ((2 / 3) * (x2 - x1) * (y2 + 0.5 * y1)) / (y1 + y2) + x1;
      a = 0.5 * (x2 - x1) * (y1 + y2);
    }
    moment += m * a;
    area += a;
  }
  return moment / Math.max(area, Number.EPSILON);
}

function variable(universe, terms) {
  const mfs = {};
  for (const [name, kind, params] of terms) mfs[name] = kind === "tri" ? trimf(universe, params) : trapmf(universe, params);
  return { universe, mfs };
}

const degrees = (v, x) => Object.fromEntries(Object.entries(v.mfs).map(([k, mf]) => [k, interp(x, v.universe, mf)]));

// Mamdani: AND = min, clip each consequent at its rule strength, aggregate with max, centroid
function mamdani(inputs, output, rules) {
  const agg = new Float64Array(output.universe.length);
  for (const [terms, out] of rules) {
    const w = Math.min(...terms.map(([v, t]) => inputs[v][t]));
    if (w <= 0) continue;
    const mf = output.mfs[out];
    for (let i = 0; i < agg.length; i++) agg[i] = Math.max(agg[i], Math.min(w, mf[i]));
  }
  return centroid(output.universe, agg);
}

export const SPEED = variable(arange(0, 31, 1), [
  ["low", "trap", [0, 0, 6, 7.5]], ["medium", "tri", [7, 12, 17]],
  ["high", "tri", [13, 17, 23]], ["extreme", "trap", [22.5, 24, 30, 30]],
]);
export const CURVE = variable(arange(0, 0.101, 0.001), [
  ["straight", "tri", [0, 0, 0.015]], ["nearlyStraight", "tri", [0.013, 0.018, 0.028]],
  ["moderate", "tri", [0.02, 0.035, 0.05]], ["sharp", "tri", [0.042, 0.06, 0.078]],
  ["verySharp", "trap", [0.07, 0.085, 0.1, 0.1]],
]);
export const BRAKE = variable(arange(0, 1.001, 0.001), [
  ["none", "tri", [0, 0, 0.005]], ["slight", "tri", [0.005, 0.15, 0.3]],
  ["light", "tri", [0.2, 0.375, 0.55]], ["medium", "tri", [0.45, 0.625, 0.8]],
  ["hard", "trap", [0.7, 0.85, 1, 1]],
]);
const BRAKE_TABLE = {
  nearlyStraight: ["none", "none", "slight", "light"],
  moderate: ["slight", "slight", "light", "medium"],
  sharp: ["slight", "light", "medium", "hard"],
  verySharp: ["light", "medium", "hard", "hard"],
};
const SPEED_TERMS = ["low", "medium", "high", "extreme"];
const BRAKE_RULES = [[[["c", "straight"]], "none"]];
for (const [curve, outs] of Object.entries(BRAKE_TABLE)) {
  SPEED_TERMS.forEach((sp, i) => BRAKE_RULES.push([[["c", curve], ["s", sp]], outs[i]]));
}

export function fuzzyBrake(speed, curvature) {
  const s = degrees(SPEED, clip(speed, 0, 30));
  const c = degrees(CURVE, clip(Math.abs(curvature), 0, 0.1));
  return { value: mamdani({ s, c }, BRAKE, BRAKE_RULES), speed: s, curve: c };
}

const GAP = variable(arange(0, 1.001, 0.001), [
  ["veryClose", "trap", [0, 0, 0.1, 0.25]], ["close", "tri", [0.15, 0.3, 0.45]],
  ["moderate", "tri", [0.35, 0.5, 0.65]], ["far", "tri", [0.55, 0.7, 0.85]],
  ["veryFar", "trap", [0.75, 0.9, 1, 1]],
]);
const CLOSING = variable(arange(-1, 1.001, 0.005), [
  ["increasingFast", "trap", [-1, -1, -0.55, -0.45]], ["increasingSlow", "tri", [-0.55, -0.25, 0.05]],
  ["noChange", "tri", [-0.015, 0, 0.015]], ["decreasingSlow", "tri", [-0.05, 0.125, 0.3]],
  ["decreasingMedium", "tri", [0.2, 0.375, 0.6]], ["decreasingFast", "tri", [0.45, 0.625, 0.8]],
  ["decreasingVeryFast", "trap", [0.7, 0.875, 1, 1]],
]);
const RISK = variable(arange(0, 1.001, 0.001), [
  ["veryLow", "trap", [0, 0, 0.01, 0.072]], ["low", "tri", [0.052, 0.124, 0.197]],
  ["slightlyLow", "tri", [0.177, 0.28, 0.384]], ["medium", "tri", [0.364, 0.5, 0.636]],
  ["slightlyHigh", "tri", [0.616, 0.72, 0.823]], ["high", "tri", [0.803, 0.876, 0.948]],
  ["veryHigh", "trap", [0.928, 0.99, 1, 1]],
]);
const CLOSING_TERMS = Object.keys(CLOSING.mfs);
const RISK_TABLE = {
  veryClose: ["veryHigh", "veryHigh", "high", "medium", "slightlyLow", "low", "veryLow"],
  close: ["veryHigh", "high", "slightlyHigh", "medium", "low", "low", "veryLow"],
  moderate: ["high", "slightlyHigh", "medium", "slightlyLow", "low", "veryLow", "veryLow"],
  far: ["slightlyHigh", "slightlyHigh", "slightlyLow", "low", "low", "veryLow", "veryLow"],
  veryFar: ["medium", "medium", "slightlyLow", "low", "low", "veryLow", "veryLow"],
};
const RISK_RULES = [];
for (const [gap, outs] of Object.entries(RISK_TABLE)) {
  CLOSING_TERMS.forEach((cl, i) => RISK_RULES.push([[["g", gap], ["v", cl]], outs[i]]));
}

export function fuzzyCollisionRisk(gap, closing) {
  if (gap === null) return 0;
  const g = degrees(GAP, clip(gap / 50, 0, 1));
  // Sign flipped to match the rule table (see fuzzy/FuzzyEngine.py)
  const v = degrees(CLOSING, clip(-closing / 15, -1, 1));
  return mamdani({ g, v }, RISK, RISK_RULES);
}

// ---- A* in the track frame (planning/AStar.py + Planner.py) ---------------

const OPERATIONS = [
  [-1, 0, 1.0], [1, 0, 1.0], [0, -1, 1.0], [0, 1, 1.0],
  [-1, -1, 1.414], [-1, 1, 1.414], [1, -1, 1.414], [1, 1, 1.414],
];

// Min-heap ordered like Python tuples (f, g, (x, y))
class Heap {
  constructor() {
    this.a = [];
  }
  static less(p, q) {
    for (let i = 0; i < 4; i++) if (p[i] !== q[i]) return p[i] < q[i];
    return false;
  }
  push(item) {
    const a = this.a;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!Heap.less(a[i], a[parent])) break;
      [a[i], a[parent]] = [a[parent], a[i]];
      i = parent;
    }
  }
  pop() {
    const a = this.a;
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && Heap.less(a[l], a[m])) m = l;
        if (r < a.length && Heap.less(a[r], a[m])) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m], a[i]];
        i = m;
      }
    }
    return top;
  }
  get size() {
    return this.a.length;
  }
}

function aStar(grid, start, goal, heuristic) {
  const key = (x, y) => x * 1000 + y;
  const heap = new Heap();
  heap.push([heuristic(start), 0, start[0], start[1]]);
  const visited = new Set();
  const best = new Map([[key(...start), 0]]);
  const edges = [];
  while (heap.size) {
    const [, cost, x, y] = heap.pop();
    const k = key(x, y);
    if (visited.has(k)) continue;
    visited.add(k);
    if (x === goal[0] && y === goal[1]) {
      // reconstructPath: walk the edge log backwards
      const path = [[[x, y], cost]];
      let cur = k;
      for (let i = edges.length - 1; i >= 0; i--) {
        const [px, py, nx, ny, c] = edges[i];
        if (key(nx, ny) === cur) {
          cur = key(px, py);
          path.unshift([[px, py], c]);
        }
      }
      return path;
    }
    for (const [dx, dy, w0] of OPERATIONS) {
      const nx = x + dx;
      const ny = y + dy;
      if (ny < 0 || ny >= grid.length || nx < 0 || nx >= grid[ny].length || grid[ny][nx] === 1) continue;
      if (nx < x) continue; // never plan backwards along the road
      const w = w0 * (ny === y ? 1.0 : 1.2);
      const nk = key(nx, ny);
      if (visited.has(nk)) continue;
      const g = cost + w;
      if (g < (best.get(nk) ?? Infinity)) {
        best.set(nk, g);
        edges.push([x, y, nx, ny, cost]);
        heap.push([g + heuristic([nx, ny]), g, nx, ny]);
      }
    }
  }
  return [];
}

function chooseGoal(grid, cols, rows) {
  for (let col = cols - 1; col > 0; col--) {
    const runs = [];
    for (let row = 0; row < rows; row++) {
      if (grid[row][col] !== 0) continue;
      const lastRun = runs[runs.length - 1];
      if (lastRun && lastRun[lastRun.length - 1] === row - 1) lastRun.push(row);
      else runs.push([row]);
    }
    if (runs.length) {
      const widest = runs.reduce((a, b) => (b.length > a.length ? b : a));
      return [col, widest[Math.floor(widest.length / 2)]];
    }
  }
  return null;
}

function lineOfSight(grid, [x0, y0], [x1, y1]) {
  const steps = Math.max(1, Math.floor(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * 4));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const col = pyRound(x0 + (x1 - x0) * t);
    const row = pyRound(y0 + (y1 - y0) * t);
    if (grid[row][col] === 1) return false;
  }
  return true;
}

const FRENET_COLS = 24;
const ROW_STEP = 0.5;
const CAR_MARGIN = 2.0;

export function planLateralTarget(track, carS, carLat, obstacles, wallMargin = 1.2, pursuit = 9.0) {
  const cols = FRENET_COLS;
  const hw = track.halfWidth;
  const rows = pyRound((2 * hw) / ROW_STEP) + 1;
  const latOf = (r) => r * ROW_STEP - hw;
  const grid = [];
  for (let r = 0; r < rows; r++) grid.push(new Array(cols).fill(Math.abs(latOf(r)) > hw - wallMargin ? 1 : 0));

  let any = false;
  let nearestDs = Infinity;
  for (const [ox, oy, radius] of obstacles) {
    const [os, olat] = track.project(ox, oy);
    const ds = track.signedProgress(carS, os);
    if (ds < -radius - 2 || ds > cols + radius) continue;
    any = true;
    if (ds >= 0) nearestDs = Math.min(nearestDs, ds);
    const reach = radius + CAR_MARGIN;
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) if (Math.hypot(c - ds, latOf(r) - olat) <= reach) grid[r][c] = 1;
  }
  if (!any) return null;

  const startRow = clip(pyRound((carLat + hw) / ROW_STEP), 0, rows - 1);
  const start = [0, startRow];
  grid[startRow][0] = 0;
  const goal = chooseGoal(grid, cols, rows);
  if (!goal) return null;
  const path = aStar(grid, start, goal, ([x, y]) => Math.hypot(x - goal[0], y - goal[1]) * 0.5);
  if (path.length < 2) return null;

  const metres = path.map(([[c, r]]) => [c, latOf(r)]);
  if (nearestDs < Infinity) {
    const passing = metres.filter(([ds]) => Math.abs(ds - nearestDs) <= 1).map(([, lat]) => lat);
    if (passing.length) {
      const target = passing.reduce((a, b) => (Math.abs(b - carLat) > Math.abs(a - carLat) ? b : a));
      return { target, path: metres };
    }
  }
  let target = path[1][0];
  for (const [point] of path.slice(1)) {
    if (point[0] > pursuit || !lineOfSight(grid, start, point)) break;
    target = point;
  }
  return { target: latOf(target[1]), path: metres };
}

// ---- Rules (symbolic/rule/rules/*.py) --------------------------------------

const decision = (o = {}) => ({
  throttleMax: 1, throttleMin: 0, brakeMin: 0, brakeMax: 1,
  steerLimit: 1, steerBias: 0, steerOverride: null, strategy: "CRUISE", note: "", ...o,
});

const freerSideBias = (s, mag) => (s.rays[1] >= s.rays[5] ? -mag : mag);
const sideBias = (f, s, mag) => {
  if (f.sideFreeLeft && !f.sideFreeRight) return -mag;
  if (f.sideFreeRight && !f.sideFreeLeft) return mag;
  if (f.sideFreeLeft && f.sideFreeRight) return freerSideBias(s, mag);
  return 0;
};

function steerToLateral(s, target) {
  const ff = Math.atan(WHEELBASE * s.curvatureOfRoad) / MAX_STEER;
  const desired = Math.atan2(target - s.lateralOffset, Math.max(5.0, 0.25 * s.speed)); // look further ahead when fast
  return clip(ff + 2.2 * (desired - s.headingError), -1, 1);
}

export const RULES = [
  {
    id: "R1", name: "Recovery", priority: 100,
    when: (f) => f.outsideTrack,
    then: (f, s) => decision({
      strategy: "RECOVER", throttleMax: 0.3,
      steerBias: clip(-0.6 * (s.lateralOffset / s.halfWidth) - 0.5 * s.headingError, -1, 1),
      brakeMin: s.speed > 5 ? 0.2 : 0, note: "off the road, steering back",
    }),
  },
  {
    id: "R2", name: "Emergency brake", priority: 95,
    when: (f, s) => f.obstacleClose && s.speed > 6,
    then: () => decision({ throttleMax: 0, brakeMin: 0.8, note: "something under 8 m ahead" }),
  },
  {
    id: "R3", name: "Collision avoidance", priority: 90,
    when: (f) => f.opponentNear && f.collisionRiskHigh,
    then: (f, s) => decision({
      strategy: "EVADE", throttleMax: 0.2,
      brakeMin: fuzzyCollisionRisk(s.opponentGapInMeter, s.opponentClosingSpeed),
      steerBias: sideBias(f, s, 0.4), note: "car ahead closing fast",
    }),
  },
  {
    id: "R4", name: "Corner braking", priority: 85,
    when: (f) => f.sharpTurn && f.speedHigh,
    then: (f, s) => decision({ throttleMax: 0, brakeMin: fuzzyBrake(s.speed, s.curvatureOfRoad).value, note: "sharp turn at speed" }),
  },
  {
    id: "R5", name: "Overspeed guard", priority: 80,
    when: (f) => f.overspeedForCorner,
    then: (f, s) => decision({ throttleMax: 0.2, brakeMin: fuzzyBrake(s.speed, s.curvatureOfRoad).value, note: "too fast for the bend" }),
  },
  {
    id: "R6", name: "Edge correction", priority: 70,
    when: (f) => f.nearEdge && f.driftingOutward,
    then: (f, s) => decision({ steerBias: s.lateralOffset < 0 ? 0.3 : s.lateralOffset > 0 ? -0.3 : 0, note: "drifting toward the kerb" }),
  },
  {
    id: "R7", name: "Obstacle detour (A*)", priority: 65,
    when: (f) => f.obstacleInPath || (f.obstacleAhead && !f.obstacleClose),
    then: (f, s, ctx) => {
      if (!ctx || !ctx.obstacles.length) return decision({ steerBias: freerSideBias(s, 0.3), note: "blocked, taking the freer side" });
      const d = decision({ strategy: "EVADE" });
      const plan = planLateralTarget(ctx.track, s.s, s.lateralOffset, ctx.obstacles);
      if (plan) {
        d.steerOverride = steerToLateral(s, plan.target);
        d.throttleMax = 0.55;
        if (s.speed > 24.0) {
          // Too fast to swerve cleanly: brake while detouring
          d.throttleMax = 0.0;
          d.brakeMin = Math.min(1.0, (s.speed - 24.0) / 10.0);
        }
        d.note = `A* line ${plan.target >= 0 ? "right" : "left"} ${Math.abs(plan.target).toFixed(1)} m`;
        ctx.plan = plan;
      }
      return d;
    },
  },
  {
    id: "R8", name: "Overtake", priority: 60,
    when: (f, s) => f.opponentNear && s.opponentClosingSpeed > 0 && (f.sideFreeRight || f.sideFreeLeft) && !f.collisionRiskHigh,
    then: (f, s) => decision({ strategy: "OVERTAKE", steerBias: sideBias(f, s, 0.3), note: "pulling out to pass" }),
  },
  {
    id: "R9", name: "Anti-spin", priority: 50,
    when: (f, s, a) => f.speedHigh && Math.abs(a.steer) > 0.6,
    then: () => decision({ steerLimit: 0.6, note: "steering capped at speed" }),
  },
  {
    id: "R10", name: "Misalignment", priority: 45,
    when: (f) => f.headingMisaligned && f.speedHigh,
    then: () => decision({ throttleMax: 0.5, note: "pointing the wrong way" }),
  },
  {
    id: "R11", name: "Corner entry", priority: 40,
    when: (f) => f.cornerAhead && f.speedHigh && !f.sharpTurn,
    then: () => decision({ brakeMin: 0.15, note: "trail-braking into a bend" }),
  },
  {
    id: "R12", name: "Anti-timidity", priority: 20,
    when: (f) => f.clearRoad && f.speedLow,
    then: () => decision({ throttleMin: 0.5, note: "clear road, too slow" }),
  },
  {
    id: "R13", name: "Stall recovery", priority: 15,
    when: (f) => f.stalled && f.clearRoad,
    then: () => decision({ throttleMin: 0.6, note: "stopped, pulling away" }),
  },
];

// symbolic/Engine.py: intersect limits, priority-weighted steer bias
export function decide(s, proposed, ctx) {
  const facts = resolveFacts(s, ctx);
  if (ctx) ctx.plan = null;
  const active = RULES.filter((r) => r.when(facts, s, proposed)).sort((a, b) => b.priority - a.priority);
  let d = decision();
  if (!active.length) return { decision: d, facts, active: [], notes: [] };

  const results = active.map((r) => [r, r.then(facts, s, ctx)]);
  const total = active.reduce((n, r) => n + r.priority, 0);
  let throttleMin = 0;
  let bias = 0;
  let strategy = "CRUISE";
  for (const [r, rd] of results) {
    d.brakeMax = Math.min(d.brakeMax, rd.brakeMax);
    d.brakeMin = Math.max(d.brakeMin, rd.brakeMin);
    d.steerLimit = Math.min(d.steerLimit, rd.steerLimit);
    d.throttleMax = Math.min(d.throttleMax, rd.throttleMax);
    throttleMin = Math.max(throttleMin, rd.throttleMin);
    bias += rd.steerBias * (r.priority / total);
    if (d.steerOverride === null && rd.steerOverride !== null) d.steerOverride = rd.steerOverride;
    if (strategy === "CRUISE") strategy = rd.strategy;
  }
  d.steerBias = clip(bias, -1, 1);
  d.strategy = strategy;
  if (throttleMin <= d.throttleMax) d.throttleMin = throttleMin;
  let used = active;
  if (d.throttleMin > d.throttleMax || d.brakeMin > d.brakeMax) {
    d = results[0][1];
    used = active.slice(0, 1);
  }
  return { decision: d, facts, active: used.map((r) => r.id), notes: results.filter(([r]) => used.includes(r)).map(([r, rd]) => [r.id, rd.note]) };
}

// integration/safety_layer.py
export function shield(p, d) {
  const base = d.steerOverride === null ? p.steer : d.steerOverride;
  const steer = clip(base + d.steerBias, -d.steerLimit, d.steerLimit);
  let throttle = clip(p.throttle, d.throttleMin, d.throttleMax);
  const brake = clip(p.brake, d.brakeMin, d.brakeMax);
  if (d.brakeMin > 0) throttle = Math.min(throttle, Math.max(d.throttleMin, 1 - brake));
  const changed = Math.abs(steer - p.steer) > 1e-3 || Math.abs(throttle - p.throttle) > 1e-3 || Math.abs(brake - p.brake) > 1e-3;
  return { action: { steer, throttle, brake }, changed };
}

// integration/rule_driver.py
export const DRIVER_DEFAULTS = { kOffset: 0.35, kHeading: 1.6, aLat: 5.0, cap: 0.8 };

// The line-follower with its gains as parameters (the game can tune or evolve them)
export function makeRuleDriver(g = DRIVER_DEFAULTS) {
  return (s) => {
    const ff = Math.atan(WHEELBASE * s.curvatureOfRoad) / MAX_STEER;
    const fb = -g.kOffset * (s.lateralOffset / Math.max(s.halfWidth, 1e-6)) - g.kHeading * s.headingError;
    const steer = clip(ff + fb, -1, 1);
    const k = Math.abs(s.curvatureOfRoad);
    const cap = g.cap * V_MAX;
    const vt = k < 1e-4 ? cap : Math.min(cap, Math.sqrt(g.aLat / k));
    if (s.speed < vt) return { steer, throttle: Math.min(1, 0.3 + (vt - s.speed) / 4), brake: 0 };
    if (s.speed > vt + 1.5) return { steer, throttle: 0, brake: Math.min(1, (s.speed - vt) / 8) };
    return { steer, throttle: 0.25, brake: 0 };
  };
}
export const ruleDriver = makeRuleDriver();

// ---- PPO actor (rl/export_policy.py) ---------------------------------------

export function makePolicy(json) {
  const layers = json.layers.map((l) => ({ W: l.W, b: l.b, tanh: l.act === "tanh" }));
  // Every layer's output, input first: what the network visualisation draws
  const forward = (obs) => {
    const acts = [obs];
    let x = obs;
    for (const { W, b, tanh } of layers) {
      const y = new Array(b.length);
      for (let i = 0; i < b.length; i++) {
        let sum = b[i];
        const row = W[i];
        for (let j = 0; j < x.length; j++) sum += row[j] * x[j];
        y[i] = tanh ? Math.tanh(sum) : sum;
      }
      acts.push(y);
      x = y;
    }
    return acts;
  };
  const policy = (obs) => forward(obs).at(-1).map((v) => clip(v, -1, 1));
  policy.forward = forward;
  policy.layers = layers;
  return policy;
}

export { wrapAngle };
