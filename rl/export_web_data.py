"""
Export tracks, obstacles and a reference drive for the browser game.

    python -m rl.export_web_data web/data

tracks.json     control points and obstacles for the held-out tracks the game uses
../test/reference.json  a rules-only drive on the first track, step by step, which the
                JavaScript port is checked against (web/test/parity.mjs)
"""

import json
import sys
from pathlib import Path

from environment.racing_env import RacingEnv
from integration.hybrid_agent import Agent

GAME_TRACK_SEEDS = list(range(51, 63))  # never seen in training (rl/train.py uses 1-50)
NUM_OBSTACLES = 6
REFERENCE_STEPS = 600


def main(out_dir: str) -> None:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)

    tracks = []
    for seed in GAME_TRACK_SEEDS:
        env = RacingEnv(track_seed=seed, num_obstacles=NUM_OBSTACLES)
        env.reset()
        tracks.append(
            {
                "seed": seed,
                "controlPoints": env.track.control_points.round(6).tolist(),
                "obstacles": [[round(x, 6), round(y, 6), round(r, 6)] for x, y, r in env.obstacles],
                "length": round(env.track.total_length, 3),
            }
        )
    (out / "tracks.json").write_text(json.dumps(tracks, separators=(",", ":")))

    env = RacingEnv(track_seed=GAME_TRACK_SEEDS[0], num_obstacles=NUM_OBSTACLES, enable_stall_truncation=False)
    obs, _ = env.reset()
    agent = Agent("rules")
    steps = []
    for _ in range(REFERENCE_STEPS):
        action = agent.act(env, obs)
        s = env.last_sensors
        steps.append(
            {
                "x": env.car.x, "y": env.car.y, "h": env.car.heading, "v": env.car.velocity,
                "rays": [round(float(r), 6) for r in s.rays],
                "lat": s.lateralOffset, "he": s.headingError, "k": s.curvatureOfRoad,
                "act": [agent.last.final.steer, agent.last.final.throttle, agent.last.final.brake],
                "rules": agent.last.active_rules,
            }
        )
        obs, _, terminated, truncated, _ = env.step(action)
        if terminated or truncated:
            break
    reference = out.parent / "test" / "reference.json"
    reference.parent.mkdir(parents=True, exist_ok=True)
    reference.write_text(json.dumps({"seed": GAME_TRACK_SEEDS[0], "steps": steps}))
    print(f"Wrote {len(tracks)} tracks and a {len(steps)}-step reference drive to {out}")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "web/data")
