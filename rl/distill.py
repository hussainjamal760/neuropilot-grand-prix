"""
Distil the PPO policy into a small decision tree that a person can read.

    python -m rl.distill --model runs/ppo_obstacles/final_model.zip --out web/data/distilled.json

The policy drives (alone, on the training circuits with tyre stacks) and every
state it sees is recorded with what it chose. Two depth-limited trees copy its choice, one for steering (left / straight /
right) and one for the pedals (accelerate / lift / brake). Fidelity is the tree's agreement with the network on
held-out circuits. Each leaf becomes one "when ... the network ..." rule.
"""

import argparse
import json
from pathlib import Path

import numpy as np

from common.domain.constants import MAX_STEER, V_MAX
from environment.racing_env import RacingEnv
from integration.hybrid_agent import sb3_policy

# Observation index -> (readable name, scale back to physical units, unit)
FEATURES = [
    ("speed", V_MAX * 3.6, "km/h"),
    ("steering angle", np.degrees(MAX_STEER), "°"),
    ("heading error", 180.0, "°"),
    ("offset from centre", 6.0, "m"),
    ("clear road, far left", 50.0, "m"),
    ("clear road, front-left", 50.0, "m"),
    ("clear road, slightly left", 50.0, "m"),
    ("clear road ahead", 50.0, "m"),
    ("clear road, slightly right", 50.0, "m"),
    ("clear road, front-right", 50.0, "m"),
    ("clear road, far right", 50.0, "m"),
    ("bend ahead", 0.1, "rad/m"),
    ("gap to car ahead", 50.0, "m"),
    ("closing speed", 15.0, "m/s"),
]


def labels(action: np.ndarray) -> tuple[str, str]:
    steer = float(np.clip(action[0], -1, 1))
    throttle = (float(np.clip(action[1], -1, 1)) + 1) / 2
    brake = (float(np.clip(action[2], -1, 1)) + 1) / 2
    s = "steers left" if steer < -0.2 else "steers right" if steer > 0.2 else "keeps the wheel straight"
    p = "brakes" if brake > 0.3 else "accelerates" if throttle > 0.5 else "lifts off"
    return s, p


def collect(policy, seeds, obstacles, max_steps=1500):
    X, y = [], []
    for seed in seeds:
        env = RacingEnv(track_seed=seed, num_obstacles=obstacles)
        obs, _ = env.reset(seed=seed)
        for _ in range(max_steps):
            a = policy(obs)
            X.append(np.array(obs, dtype=np.float32))
            y.append(labels(a))
            obs, _, terminated, truncated, _ = env.step(a)
            if terminated or truncated:
                break
        env.close()
    return np.array(X), np.array(y)


def describe(bounds: dict) -> str:
    parts = []
    for f, (lo, hi) in sorted(bounds.items()):
        name, scale, unit = FEATURES[f]
        digits = 3 if unit == "rad/m" else 1 if unit == "m" and name.startswith("offset") else 0
        fmt = lambda v: f"{v * scale:+.{digits}f}" if name in ("offset from centre", "heading error") else f"{v * scale:.{digits}f}"
        if lo is not None and hi is not None:
            parts.append(f"{name} between {fmt(lo)} and {fmt(hi)} {unit}")
        elif lo is not None:
            parts.append(f"{name} above {fmt(lo)} {unit}")
        else:
            parts.append(f"{name} at most {fmt(hi)} {unit}")
    return ", ".join(parts) or "always"


def tree_rules(tree, what):
    t = tree.tree_
    out = []

    def walk(node, bounds):
        if t.children_left[node] == -1:
            counts = t.value[node][0]
            cls = tree.classes_[int(np.argmax(counts))]
            out.append({"when": describe(bounds), "then": f"the network {cls}", "share": round(float(t.n_node_samples[node] / t.n_node_samples[0]), 4), "purity": round(float(counts.max() / counts.sum()), 3), "kind": what})
            return
        f, thr = int(t.feature[node]), float(t.threshold[node])
        lo, hi = bounds.get(f, (None, None))
        walk(t.children_left[node], {**bounds, f: (lo, thr if hi is None else min(hi, thr))})
        walk(t.children_right[node], {**bounds, f: (thr if lo is None else max(lo, thr), hi)})

    walk(0, {})
    return out


def main() -> None:
    from sklearn.tree import DecisionTreeClassifier
    from stable_baselines3 import PPO

    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--model", default="runs/ppo_obstacles/final_model.zip")
    ap.add_argument("--out", default="web/data/distilled.json")
    ap.add_argument("--depth", type=int, default=3)
    args = ap.parse_args()

    policy = sb3_policy(PPO.load(args.model, device="cpu"))
    X, y = collect(policy, range(1, 41), 6)
    Xt, yt = collect(policy, range(41, 51), 6)
    result = {"depth": args.depth, "samples": int(len(X)), "rules": []}
    for i, what in enumerate(["steering", "pedals"]):
        tree = DecisionTreeClassifier(max_depth=args.depth, min_samples_leaf=200, random_state=0).fit(X, y[:, i])
        result[f"fidelity_{what}"] = round(float((tree.predict(Xt) == yt[:, i]).mean()), 3)
        # Keep the big, clear branches: at least 60% of the states in a leaf agree with it
        rules = sorted((r for r in tree_rules(tree, what) if r["purity"] >= 0.6), key=lambda r: -r["share"])
        result["rules"] += rules[:5]
    result["fidelity"] = round((result["fidelity_steering"] + result["fidelity_pedals"]) / 2, 3)
    result["target"] = f"steering choice on {result['fidelity_steering']:.0%} and pedal choice on {result['fidelity_pedals']:.0%}"
    Path(args.out).write_text(json.dumps(result, indent=1, ensure_ascii=False))
    print(f"{len(X)} states; fidelity steering {result['fidelity_steering']:.1%}, pedals {result['fidelity_pedals']:.1%} -> {args.out}")
    for r in result["rules"]:
        print(f"  [{r['kind']}] {r['share']:.0%} purity {r['purity']:.0%}: when {r['when']}: {r['then']}")


if __name__ == "__main__":
    main()
