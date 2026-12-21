from dataclasses import dataclass, field

from symbolic.rule.Strategy import Strategy


@dataclass
class Decision:
    activeRules: list[str] = field(default_factory=list)
    throttleMax: float = 1.0
    throttleMin: float = 0.0
    brakeMin: float = 0.0
    brakeMax: float = 1.0
    steerLimit: float = 1.0  # max absolute steering
    steerBias: float = 0.0  # additive, in [-1, 1]
    steerOverride: float | None = None  # replaces the proposed steer (planner takes the wheel)
    strategy: Strategy = Strategy.CRUISE
    explanation: list[str] = field(default_factory=list)
