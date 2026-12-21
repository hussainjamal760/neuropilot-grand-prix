"""
Train the PPO driving policy (Stable-Baselines3).

    python -m rl.train --timesteps 2000000 --obstacles 6

Checkpoints go to runs/<name>/checkpoints, TensorBoard logs to runs/<name>/tb,
and the final model to runs/<name>/final_model.zip.
"""

import argparse
from pathlib import Path

from stable_baselines3 import PPO
import json

from stable_baselines3.common.callbacks import BaseCallback, CheckpointCallback
from stable_baselines3.common.env_util import make_vec_env
from stable_baselines3.common.vec_env import SubprocVecEnv, VecNormalize
import torch

from environment.racing_env import RacingEnv

TRAIN_TRACK_SEEDS = list(range(1, 51))  # tracks 51+ are held out for evaluation


def make_env(num_obstacles: int):
    def _init():
        return RacingEnv(track_seeds=TRAIN_TRACK_SEEDS, num_obstacles=num_obstacles)

    return _init


# Moments of training kept for the game's "watch it learn" timeline
SNAPSHOT_STEPS = [0, 16_384, 49_152, 98_304, 196_608, 393_216, 704_512, 1_007_616, 1_499_136, 2_000_000]


def actor_layers(model) -> list:
    layers = []
    for module in model.policy.mlp_extractor.policy_net:
        if isinstance(module, torch.nn.Linear):
            layers.append({"W": module.weight.detach().numpy().round(5).tolist(), "b": module.bias.detach().numpy().round(5).tolist(), "act": "tanh"})
    head = model.policy.action_net
    layers.append({"W": head.weight.detach().numpy().round(5).tolist(), "b": head.bias.detach().numpy().round(5).tolist(), "act": "linear"})
    return layers


class LearningLog(BaseCallback):
    """Write the actor at chosen moments and the per-rollout learning curve. Reads only, so the run is unchanged."""

    def __init__(self, out_dir: Path):
        super().__init__()
        self.out_dir = out_dir
        self.pending = list(SNAPSHOT_STEPS)
        self.curve = []

    def _snap(self):
        while self.pending and self.num_timesteps >= self.pending[0]:
            self.pending.pop(0)
            path = self.out_dir / f"actor_{self.num_timesteps}.json"
            path.write_text(json.dumps({"timesteps": self.num_timesteps, "layers": actor_layers(self.model)}, separators=(",", ":")))

    def _on_training_start(self):
        self.out_dir.mkdir(parents=True, exist_ok=True)
        self._snap()

    def _on_step(self) -> bool:
        return True

    def _on_rollout_end(self):
        buf = self.model.ep_info_buffer
        if buf:
            self.curve.append({
                "t": self.num_timesteps,
                "reward": round(sum(e["r"] for e in buf) / len(buf), 2),
                "length": round(sum(e["l"] for e in buf) / len(buf), 1),
            })
        (self.out_dir / "curve.json").write_text(json.dumps(self.curve, separators=(",", ":")))

    def _on_rollout_start(self):
        self._snap()

    def _on_training_end(self):
        # The final policy is always the last snapshot, whatever step the run stopped on
        self.pending = [min(self.pending[0], self.num_timesteps)] if self.pending else []
        self._snap()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--timesteps", type=int, default=2_000_000)
    parser.add_argument("--obstacles", type=int, default=6, help="obstacles per track during training")
    parser.add_argument("--envs", type=int, default=4, help="parallel environments")
    parser.add_argument("--name", default="ppo_racing")
    parser.add_argument("--seed", type=int, default=0)
    args = parser.parse_args()

    run_dir = Path("runs") / args.name
    run_dir.mkdir(parents=True, exist_ok=True)
    torch.set_num_threads(1)

    vec_env = make_vec_env(make_env(args.obstacles), n_envs=args.envs, seed=args.seed, vec_env_cls=SubprocVecEnv)
    # Observations are already in [-1, 1]; only rewards are normalised, so the
    # exported policy needs no observation statistics.
    vec_env = VecNormalize(vec_env, norm_obs=False, norm_reward=True, gamma=0.99)

    model = PPO(
        "MlpPolicy",
        vec_env,
        learning_rate=3e-4,
        n_steps=2048,
        batch_size=512,
        n_epochs=10,
        gamma=0.99,
        gae_lambda=0.95,
        clip_range=0.2,
        ent_coef=0.0,
        policy_kwargs=dict(net_arch=dict(pi=[64, 64], vf=[64, 64]), activation_fn=torch.nn.Tanh),
        tensorboard_log=str(run_dir / "tb"),
        seed=args.seed,
        verbose=1,
    )

    checkpoints = CheckpointCallback(
        save_freq=max(1, 200_000 // args.envs),
        save_path=str(run_dir / "checkpoints"),
        name_prefix="ppo",
    )
    model.learn(total_timesteps=args.timesteps, callback=[checkpoints, LearningLog(run_dir / "learning")], progress_bar=False)
    model.save(run_dir / "final_model")
    vec_env.close()
    print(f"Saved {run_dir / 'final_model.zip'}")


if __name__ == "__main__":
    main()
