"""
Export a trained PPO actor to plain JSON for the browser game.

    python -m rl.export_policy runs/ppo_obstacles/final_model.zip web/policy.json

The file holds the actor MLP (tanh hidden layers, linear output). The
deterministic action is the output mean clipped to [-1, 1], exactly what
`model.predict(obs, deterministic=True)` returns.
"""

import json
import sys

import numpy as np
import torch


def export(model_path: str, out_path: str) -> None:
    from stable_baselines3 import PPO

    model = PPO.load(model_path, device="cpu")
    layers = []
    for module in model.policy.mlp_extractor.policy_net:
        if isinstance(module, torch.nn.Linear):
            layers.append({"W": module.weight.detach().numpy().round(6).tolist(), "b": module.bias.detach().numpy().round(6).tolist(), "act": "tanh"})
    head = model.policy.action_net
    layers.append({"W": head.weight.detach().numpy().round(6).tolist(), "b": head.bias.detach().numpy().round(6).tolist(), "act": "linear"})

    # Self-check against SB3 on random observations
    rng = np.random.default_rng(0)
    for _ in range(50):
        obs = rng.uniform(-1, 1, 14).astype(np.float32)
        x = obs.astype(np.float64)
        for layer in layers:
            x = np.asarray(layer["W"]) @ x + np.asarray(layer["b"])
            if layer["act"] == "tanh":
                x = np.tanh(x)
        mine = np.clip(x, -1, 1)
        theirs = model.predict(obs, deterministic=True)[0]
        assert np.allclose(mine, theirs, atol=1e-4), (mine, theirs)

    with open(out_path, "w") as f:
        json.dump({"obs_dim": 14, "act_dim": 3, "layers": layers}, f, separators=(",", ":"))
    print(f"Wrote {out_path} ({len(layers)} layers), matches SB3 predictions")


if __name__ == "__main__":
    export(sys.argv[1], sys.argv[2])
