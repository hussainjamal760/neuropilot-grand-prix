// Evolves the line-follower's four gains on one circuit, in the background.
// A (1+8) evolution strategy: each generation tries eight mutations of the best
// driver so far and keeps the fastest clean lap.
import { createRace } from "./race.js";
import { DT } from "./sim.js";
import { makeRuleDriver } from "./brain.js";

const BOUNDS = { kOffset: [0.05, 1.2], kHeading: [0.4, 3.5], aLat: [2.0, 12.0], cap: [0.5, 1.0] };
const clip = (v, [lo, hi]) => Math.max(lo, Math.min(hi, v));
let rand = 1;
const rnd = () => ((rand = (rand * 1103515245 + 12345) % 2147483648) / 2147483648);
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-9)) * Math.cos(2 * Math.PI * rnd());

// Fitness: lap time for a clean lap; otherwise a large penalty minus progress made
function evaluate(spec, genes, shielded) {
  const race = createRace({ spec, policy: null, mode: "watch", laps: 1, onSay: () => {}, contact: false, entrants: ["rules"], driver: makeRuleDriver(genes) });
  const r = race.racers[0];
  if (!shielded) {
    // Without the shield: drive the raw proposal
    const think = race.think;
    race.think = (x, dry) => { think(x, dry); x.last.final = x.last.proposed; return x.last.proposed; };
  }
  race.phase = "racing";
  const maxT = 120;
  while (!r.finished && race.raceT < maxT) {
    race.tick();
    if (r.crashes + r.offs > 0) break;
  }
  const clean = r.finished && r.crashes + r.offs === 0;
  const progress = Math.max(0, r.progress) / race.track.totalLength;
  return { fitness: clean ? r.finishT : 1000 - progress * 100, time: clean ? r.finishT : null, progress, crashed: r.crashes > 0, off: r.offs > 0 };
}

self.onmessage = ({ data }) => {
  const { spec, generations = 12, start, seed = 7, shielded = true } = data;
  rand = seed;
  let best = { ...start };
  let bestScore = evaluate(spec, best, shielded);
  postMessage({ type: "gen", gen: 0, genes: best, score: bestScore, tried: [bestScore] });
  let sigma = 0.25;
  for (let g = 1; g <= generations; g++) {
    const tried = [];
    let improved = false;
    for (let k = 0; k < 8; k++) {
      const child = {};
      for (const key of Object.keys(BOUNDS)) {
        const [lo, hi] = BOUNDS[key];
        child[key] = clip(best[key] + gauss() * sigma * (hi - lo), BOUNDS[key]);
      }
      const sc = evaluate(spec, child, shielded);
      tried.push(sc);
      if (sc.fitness < bestScore.fitness) {
        best = child;
        bestScore = sc;
        improved = true;
      }
    }
    sigma = improved ? Math.min(0.4, sigma * 1.2) : Math.max(0.03, sigma * 0.7);
    postMessage({ type: "gen", gen: g, genes: best, score: bestScore, tried });
  }
  postMessage({ type: "done", genes: best, score: bestScore });
};
export { DT };
