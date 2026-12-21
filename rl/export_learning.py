"""
Package the "watch it learn" timeline for the browser game.

    python -m rl.export_learning runs/ppo_v40b web/data/learning.json --tracks 51-100

Reads the actor snapshots and learning curve that rl.train writes to <run>/learning,
drives each snapshot alone (pure network, no rules) on held-out circuits, and writes
one JSON with the weights, the per-snapshot results and the training reward curve.
"""

import argparse
import json
from multiprocessing import Pool
from pathlib import Path

import numpy as np

from rl.evaluate import parse_range, run_episode, summarise
from integration.hybrid_agent import Agent


def numpy_policy(layers):
    Ws = [np.asarray(l["W"], dtype=np.float32) for l in layers]
    bs = [np.asarray(l["b"], dtype=np.float32) for l in layers]
    acts = [l["act"] for l in layers]

    def policy(obs):
        x = np.asarray(obs, dtype=np.float32)
        for W, b, act in zip(Ws, bs, acts):
            x = W @ x + b
            if act == "tanh":
                x = np.tanh(x)
        return np.clip(x, -1, 1)

    return policy


def evaluate_snapshot(job):
    path, tracks, obstacles = job
    snap = json.loads(Path(path).read_text())
    agent = Agent("rl", numpy_policy(snap["layers"]))
    s = summarise([run_episode(agent, seed, obstacles) for seed in tracks])
    return snap, s


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("run")
    parser.add_argument("out")
    parser.add_argument("--tracks", default="51-70")
    parser.add_argument("--obstacles", type=int, default=6)
    parser.add_argument("--workers", type=int, default=4)
    args = parser.parse_args()

    learn_dir = Path(args.run) / "learning"
    paths = sorted(learn_dir.glob("actor_*.json"), key=lambda p: int(p.stem.split("_")[1]))
    tracks = parse_range(args.tracks)
    with Pool(args.workers) as pool:
        results = pool.map(evaluate_snapshot, [(str(p), tracks, args.obstacles) for p in paths])

    snapshots = []
    for snap, s in results:
        snapshots.append({
            "t": snap["timesteps"],
            "completion": round(s["lap_completion"], 3),
            "crash": round(s["crash_rate"], 3),
            "off": round(s["off_track_rate"], 3),
            "lap_time": round(s["mean_lap_time"], 2) if s["mean_lap_time"] else None,
            "progress": round(s["mean_progress"], 3),
            "layers": snap["layers"],
        })
        print(f"{snap['timesteps']:>9} steps: laps {s['lap_completion']:.0%}, crashes {s['crash_rate']:.0%}, off {s['off_track_rate']:.0%}")

    curve = json.loads((learn_dir / "curve.json").read_text())
    # Thin the curve to about 120 points for the chart
    step = max(1, len(curve) // 120)
    curve = curve[::step] + ([curve[-1]] if (len(curve) - 1) % step else [])
    out = {"tracks": len(tracks), "range": args.tracks, "obstacles": args.obstacles, "snapshots": snapshots, "curve": curve}
    Path(args.out).write_text(json.dumps(out, separators=(",", ":")))
    print(f"Wrote {args.out} ({Path(args.out).stat().st_size // 1024} KB)")


if __name__ == "__main__":
    main()
