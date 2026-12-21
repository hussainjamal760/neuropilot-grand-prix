// Drive the JavaScript port with the same rules-only agent as the Python
// reference (rl/export_web_data.py) and compare every step.
//   node web/test/parity.mjs
import { readFileSync } from "node:fs";
import { Car, Track, obstacleSegments, readSensors } from "../js/sim.js";
import { decide, ruleDriver, shield } from "../js/brain.js";

const here = new URL(".", import.meta.url);
const ref = JSON.parse(readFileSync(new URL("reference.json", here)));
const tracks = JSON.parse(readFileSync(new URL("../data/tracks.json", here)));
const spec = tracks.find((t) => t.seed === ref.seed);
const track = new Track(spec.controlPoints);
const obstacles = spec.obstacles;
const segments = track.segments.concat(obstacleSegments(obstacles));

const lengthError = Math.abs(track.totalLength - spec.length);
const [x, y, h] = track.startPose();
const car = new Car(x, y, h);
const ctx = { car, track, obstacles, plan: null };

let worstPos = 0;
let worstAct = 0;
let ruleMismatches = 0;
let firstMismatch = null;
for (let i = 0; i < ref.steps.length; i++) {
  const r = ref.steps[i];
  const s = readSensors(car, track, segments);
  const proposed = ruleDriver(s);
  const out = decide(s, proposed, ctx);
  const a = shield(proposed, out.decision).action;
  worstPos = Math.max(worstPos, Math.hypot(car.x - r.x, car.y - r.y));
  worstAct = Math.max(worstAct, Math.abs(a.steer - r.act[0]), Math.abs(a.throttle - r.act[1]), Math.abs(a.brake - r.act[2]));
  const mine = out.active.map((id) => id).join(",");
  const theirs = r.rules.map((id) => id.split(" ")[0]).join(",");
  if (mine !== theirs) {
    ruleMismatches++;
    firstMismatch ??= { step: i, mine, theirs };
  }
  car.update(a.steer, a.throttle, a.brake);
}

console.log(`track length error   ${lengthError.toExponential(2)} m`);
console.log(`steps compared       ${ref.steps.length}`);
console.log(`worst position error ${worstPos.toExponential(2)} m`);
console.log(`worst action error   ${worstAct.toExponential(2)}`);
console.log(`rule-set mismatches  ${ruleMismatches}`, firstMismatch ?? "");
const ok = lengthError < 1e-3 && worstPos < 0.05 && ruleMismatches <= 2;
console.log(ok ? "PASS" : "FAIL");
process.exit(ok ? 0 : 1);
