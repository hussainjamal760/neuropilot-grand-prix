"""Three drivers with one interface: pure RL, rules only, and the hybrid NeuroPilot."""

from dataclasses import dataclass, field
from typing import Any, Callable

import numpy as np

from common.domain.domain.PhysicalAction import PhysicalAction
from integration.rule_driver import propose as rule_propose
from integration.safety_layer import apply_decision, encode_action
from symbolic.Engine import decide
from symbolic.rule.Decision import Decision

Policy = Callable[[np.ndarray], np.ndarray]


@dataclass
class StepExplanation:
    proposed: PhysicalAction
    final: PhysicalAction
    decision: Decision | None
    intervened: bool
    active_rules: list[str] = field(default_factory=list)


class Agent:
    """
    mode = "rl":     the policy drives alone
    mode = "rules":  a geometric driver proposes, the rule engine shields it
    mode = "hybrid": the policy proposes, the rule engine shields it
    """

    def __init__(self, mode: str, policy: Policy | None = None):
        if mode not in ("rl", "rules", "hybrid"):
            raise ValueError(f"Unknown mode: {mode}")
        if mode in ("rl", "hybrid") and policy is None:
            raise ValueError(f"mode={mode} needs a policy")
        self.mode = mode
        self.policy = policy
        self.last: StepExplanation | None = None

    def act(self, env: Any, obs: np.ndarray) -> np.ndarray:
        sensor = env.last_sensors
        if self.mode == "rules":
            proposed = rule_propose(sensor)
        else:
            proposed = env.decode_action(np.asarray(self.policy(obs), dtype=np.float32))

        if self.mode == "rl":
            self.last = StepExplanation(proposed, proposed, None, False)
            return encode_action(proposed)

        decision = decide(sensor, proposed, context=env)
        shield = apply_decision(proposed, decision)
        self.last = StepExplanation(proposed, shield.action, decision, shield.intervened, decision.activeRules)
        return encode_action(shield.action)


def sb3_policy(model) -> Policy:
    """Wrap a Stable-Baselines3 model as a deterministic policy function."""
    return lambda obs: model.predict(obs, deterministic=True)[0]
