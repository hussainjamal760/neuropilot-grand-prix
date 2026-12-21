// Car physics, track geometry and sensors: a line-for-line port of
// environment/car.py, environment/track.py and sensors/sensor_suite.py.
// web/test/parity.mjs checks this file against a drive recorded in Python.

export const DT = 1 / 30;
export const MAX_STEER = 0.5;
export const STEER_RATE = 2.0;
export const ACCELERATION_RATE = 8.0;
export const BRAKING_MAX = 14.0;
export const DRAG = 0.002;
export const V_MAX = 40.0;
export const WHEELBASE = 2.5;
export const TRACK_WIDTH = 12.0;
export const HALF_TRACK_WIDTH = TRACK_WIDTH / 2;
export const CAR_COLLISION_RADIUS = 1.2;
const WET_LATERAL_LIMIT = 14.0; // m/s^2 at grip 1; rain uses grip 0.72

export const RAY_ANGLES = [-90, -45, -20, 0, 20, 45, 90].map((d) => (d * Math.PI) / 180);
export const MAX_RAY_DISTANCE = 50.0;
const CURVATURE_LOOKAHEAD = 20.0;
const OPPONENT_CONE = (30 * Math.PI) / 180;

const clip = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
// Python's % always returns a value with the sign of the divisor
export const pmod = (a, b) => ((a % b) + b) % b;
export const wrapAngle = (a) => pmod(a + Math.PI, 2 * Math.PI) - Math.PI;

export class Car {
  constructor(x = 0, y = 0, heading = 0) {
    this.reset(x, y, heading);
  }
  reset(x = 0, y = 0, heading = 0) {
    this.x = x;
    this.y = y;
    this.heading = heading;
    this.velocity = 0;
    this.steerAngle = 0;
    if (this.grip === undefined) this.grip = 1; // 1 = the trained physics; below 1 = wet road (game only)
  }
  update(steerCmd, throttleCmd, brakeCmd, dt = DT) {
    const steerTarget = steerCmd * MAX_STEER;
    const maxDelta = STEER_RATE * dt;
    this.steerAngle += clip(steerTarget - this.steerAngle, -maxDelta, maxDelta);

    const g = this.grip;
    const accel = throttleCmd * ACCELERATION_RATE * (g === 1 ? 1 : 0.5 + 0.5 * g) - brakeCmd * BRAKING_MAX * g - DRAG * this.velocity ** 2;
    this.velocity = clip(this.velocity + accel * dt, 0, V_MAX);

    let angularVelocity = (this.velocity / WHEELBASE) * Math.tan(this.steerAngle);
    if (g !== 1 && this.velocity > 1) {
      // On a wet road the tyres give up past a lateral limit and the car understeers
      const maxYaw = (WET_LATERAL_LIMIT * g) / this.velocity;
      this.sliding = Math.abs(angularVelocity) > maxYaw;
      angularVelocity = clip(angularVelocity, -maxYaw, maxYaw);
    } else this.sliding = false;
    this.heading = wrapAngle(this.heading + angularVelocity * dt);
    this.x += this.velocity * Math.cos(this.heading) * dt;
    this.y += this.velocity * Math.sin(this.heading) * dt;
  }
}

function catmullRom(p0, p1, p2, p3, t) {
  const t2 = t * t;
  const t3 = t2 * t;
  return [0, 1].map(
    (i) =>
      0.5 *
      (2 * p1[i] +
        (-p0[i] + p2[i]) * t +
        (2 * p0[i] - 5 * p1[i] + 4 * p2[i] - p3[i]) * t2 +
        (-p0[i] + 3 * p1[i] - 3 * p2[i] + p3[i]) * t3)
  );
}

// First index i with arr[i] > value (numpy searchsorted side="right")
function searchRight(arr, value) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class Track {
  constructor(controlPoints, width = TRACK_WIDTH, samplesPerSegment = 20) {
    this.halfWidth = width / 2;
    const n = controlPoints.length;
    const pts = [];
    for (let i = 0; i < n; i++) {
      const p0 = controlPoints[pmod(i - 1, n)];
      const p1 = controlPoints[i];
      const p2 = controlPoints[(i + 1) % n];
      const p3 = controlPoints[(i + 2) % n];
      for (let step = 0; step < samplesPerSegment; step++) pts.push(catmullRom(p0, p1, p2, p3, step / samplesPerSegment));
    }
    this.centerline = pts;
    const N = pts.length;
    this.arcLengths = new Float64Array(N);
    this.tangents = [];
    this.normals = [];
    this.headings = new Float64Array(N);
    let total = 0;
    for (let i = 0; i < N; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % N];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.hypot(dx, dy);
      if (i > 0) this.arcLengths[i] = total;
      total += len;
      const safe = Math.max(len, 1e-8);
      const t = [dx / safe, dy / safe];
      this.tangents.push(t);
      this.normals.push([-t[1], t[0]]);
      this.headings[i] = Math.atan2(t[1], t[0]);
    }
    this.totalLength = total;
    this.left = pts.map((p, i) => [p[0] - this.halfWidth * this.normals[i][0], p[1] - this.halfWidth * this.normals[i][1]]);
    this.right = pts.map((p, i) => [p[0] + this.halfWidth * this.normals[i][0], p[1] + this.halfWidth * this.normals[i][1]]);
    this.segments = [];
    for (const edge of [this.left, this.right]) {
      for (let i = 0; i < N; i++) {
        const a = edge[i];
        const b = edge[(i + 1) % N];
        this.segments.push([a[0], a[1], b[0], b[1]]);
      }
    }
  }

  startPose() {
    return [this.centerline[0][0], this.centerline[0][1], this.headings[0]];
  }

  nearestIndex(x, y) {
    let best = 0;
    let bestD = Infinity;
    const c = this.centerline;
    for (let i = 0; i < c.length; i++) {
      const dx = x - c[i][0];
      const dy = y - c[i][1];
      const d = dx * dx + dy * dy;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  }

  // [arc length s, signed lateral offset (+ right), tangent heading]
  project(x, y) {
    const i = this.nearestIndex(x, y);
    const dx = x - this.centerline[i][0];
    const dy = y - this.centerline[i][1];
    const along = dx * this.tangents[i][0] + dy * this.tangents[i][1];
    const lateral = dx * this.normals[i][0] + dy * this.normals[i][1];
    return [pmod(this.arcLengths[i] + along, this.totalLength), lateral, this.headings[i]];
  }

  signedProgress(prevS, currS) {
    let ds = currS - prevS;
    const half = 0.5 * this.totalLength;
    if (ds < -half) ds += this.totalLength;
    else if (ds > half) ds -= this.totalLength;
    return ds;
  }

  indexAt(s) {
    return pmod(searchRight(this.arcLengths, pmod(s, this.totalLength)) - 1, this.centerline.length);
  }

  headingAt(s) {
    return this.headings[this.indexAt(s)];
  }

  pointAt(s, lateral = 0) {
    const i = this.indexAt(s);
    const p = this.centerline[i];
    const n = this.normals[i];
    return [p[0] + lateral * n[0], p[1] + lateral * n[1], this.headings[i]];
  }

  curvatureAhead(s, lookahead = CURVATURE_LOOKAHEAD) {
    return wrapAngle(this.headingAt(s + lookahead) - this.headingAt(s)) / lookahead;
  }
}

export function obstacleSegments(obstacles) {
  const segs = [];
  for (const [cx, cy, r] of obstacles) {
    const ring = [];
    for (let k = 0; k <= 8; k++) {
      const a = (2 * Math.PI * k) / 8;
      ring.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
    }
    for (let k = 0; k < 8; k++) segs.push([ring[k][0], ring[k][1], ring[k + 1][0], ring[k + 1][1]]);
  }
  return segs;
}

export function castRay(ox, oy, angle, segments, maxDistance = MAX_RAY_DISTANCE) {
  const dx = Math.cos(angle);
  const dy = Math.sin(angle);
  let best = maxDistance;
  for (const [ax, ay, bx, by] of segments) {
    const sx = bx - ax;
    const sy = by - ay;
    const denom = dx * sy - dy * sx;
    if (Math.abs(denom) <= 1e-8) continue;
    const rx = ax - ox;
    const ry = ay - oy;
    const t = (rx * sy - ry * sx) / denom;
    const u = (rx * dy - ry * dx) / denom;
    if (t >= 0 && t <= maxDistance && u >= 0 && u <= 1 && t < best) best = t;
  }
  return best;
}

export function nearestOpponent(car, opponents) {
  let gap = null;
  let closing = 0;
  for (const opp of opponents || []) {
    const dx = opp.x - car.x;
    const dy = opp.y - car.y;
    const dist = Math.hypot(dx, dy);
    if (dist > 50 || dist < 1e-6) continue;
    const bearing = wrapAngle(Math.atan2(dy, dx) - car.heading);
    if (Math.abs(bearing) > OPPONENT_CONE) continue;
    if (gap === null || dist < gap) {
      gap = dist;
      closing = car.velocity - opp.velocity * Math.cos(opp.heading - car.heading);
    }
  }
  if (gap === null) return [null, 0, 0];
  const ttc = closing > 0 ? gap / Math.max(closing, 0.1) : 0;
  return [gap, closing, ttc];
}

export function readSensors(car, track, segments, opponents = null) {
  const [s, lateralOffset, trackHeading] = track.project(car.x, car.y);
  const rays = RAY_ANGLES.map((a) => castRay(car.x, car.y, car.heading + a, segments));
  const [gap, closing, ttc] = nearestOpponent(car, opponents);
  return {
    s,
    speed: car.velocity,
    steer: car.steerAngle,
    headingError: wrapAngle(car.heading - trackHeading),
    lateralOffset,
    halfWidth: track.halfWidth,
    rays,
    curvatureOfRoad: track.curvatureAhead(s),
    opponentGapInMeter: gap,
    opponentClosingSpeed: closing,
    timeToCollide: ttc,
  };
}

// RacingEnv._normalize_observation
export function observation(s) {
  return [
    clip(s.speed / V_MAX, 0, 1),
    clip(s.steer / MAX_STEER, -1, 1),
    clip(s.headingError / Math.PI, -1, 1),
    clip(s.lateralOffset / HALF_TRACK_WIDTH, -1, 1),
    ...s.rays.map((r) => clip(r / 50, 0, 1)),
    clip(s.curvatureOfRoad / 0.1, -1, 1),
    clip((s.opponentGapInMeter ?? 50) / 50, 0, 1),
    clip(s.opponentClosingSpeed / 15, -1, 1),
  ];
}

export function decodeAction(a) {
  return {
    steer: clip(a[0], -1, 1),
    throttle: clip((a[1] + 1) / 2, 0, 1),
    brake: clip((a[2] + 1) / 2, 0, 1),
  };
}
