"""
Compare the three drivers on held-out tracks.

    python -m rl.evaluate --model runs/ppo_obstacles/final_model.zip --tracks 51-70 --obstacles 6

Prints a markdown table and writes runs/eval_results.json.
"""

import argparse
import json
from pathlib import Path

import numpy as np

from common.domain.constants import DT
from environment.racing_env import RacingEnv
from integration.hybrid_agent import Agent, sb3_policy


def parse_range(text: str) -> list[int]:
    start, _, end = text.partition("-")
    return list(range(int(start), int(end or start) + 1))


def run_episode(agent: Agent, track_seed: int, num_obstacles: int) -> dict:
    env = RacingEnv(track_seed=track_seed, num_obstacles=num_obstacles)
    obs, _ = env.reset(seed=track_seed)
    interventions = 0
    while True:
        action = agent.act(env, obs)
        interventions += int(bool(agent.last and agent.last.intervened))
        obs, _, terminated, truncated, info = env.step(action)
        if terminated or truncated:
            break
    env.close()
    return {
        "track": track_seed,
        "lap": bool(info["lap_completed"]),
        "crashed": bool(info["crashed"]),
        "off_track": bool(info["off_track"]),
        "steps": int(info["step"]),
        "lap_time": float(info["step"] * DT) if info["lap_completed"] else None,
        "progress": float(info["lap_progress"]),
        "intervention_rate": interventions / max(1, info["step"]),
    }


def summarise(results: list[dict]) -> dict:
    lap_times = [r["lap_time"] for r in results if r["lap_time"] is not None]
    n = len(results)
    return {
        "lap_completion": sum(r["lap"] for r in results) / n,
        "crash_rate": sum(r["crashed"] for r in results) / n,
        "off_track_rate": sum(r["off_track"] for r in results) / n,
        "mean_lap_time": float(np.mean(lap_times)) if lap_times else None,
        "mean_progress": float(np.mean([r["progress"] for r in results])),
        "intervention_rate": float(np.mean([r["intervention_rate"] for r in results])),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--model", default="runs/ppo_obstacles/final_model.zip")
    parser.add_argument("--tracks", default="51-70")
    parser.add_argument("--obstacles", type=int, default=6)
    parser.add_argument("--out", default="runs/eval_results.json")
    parser.add_argument("--web-out", default="web/data/eval.json", help="summary for the game's results band")
    args = parser.parse_args()

    from stable_baselines3 import PPO

    policy = sb3_policy(PPO.load(args.model, device="cpu"))
    agents = {
        "Pure RL (PPO)": Agent("rl", policy),
        "Rules only": Agent("rules"),
        "NeuroPilot (hybrid)": Agent("hybrid", policy),
    }

    tracks = parse_range(args.tracks)
    report = {}
    for name, agent in agents.items():
        results = [run_episode(agent, seed, args.obstacles) for seed in tracks]
        report[name] = {"summary": summarise(results), "episodes": results}

    print(f"\nTracks {args.tracks} (held out), {args.obstacles} obstacles each\n")
    print("| Driver | Lap completion | Crash rate | Off-track | Mean lap time (s) | Shield active |")
    print("|---|---|---|---|---|---|")
    for name, data in report.items():
        s = data["summary"]
        lap_time = f"{s['mean_lap_time']:.1f}" if s["mean_lap_time"] else "-"
        print(
            f"| {name} | {s['lap_completion']:.0%} | {s['crash_rate']:.0%} | {s['off_track_rate']:.0%} "
            f"| {lap_time} | {s['intervention_rate']:.0%} |"
        )

    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(report, indent=2))
    if args.web_out:
        web = {
            "tracks": len(tracks),
            "range": args.tracks,
            "obstacles": args.obstacles,
            "summary": {name: data["summary"] for name, data in report.items()},
        }
        Path(args.web_out).write_text(json.dumps(web, indent=2))


if __name__ == "__main__":
    main()
