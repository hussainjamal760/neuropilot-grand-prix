"""Final safety layer: clamps a proposed action into the envelope the rules allow."""

from dataclasses import dataclass

import numpy as np

from common.domain.domain.PhysicalAction import PhysicalAction
from symbolic.rule.Decision import Decision


def _clip(value: float, low: float, high: float) -> float:
    return float(max(low, min(high, value)))


@dataclass
class ShieldResult:
    action: PhysicalAction
    intervened: bool


def apply_decision(proposed: PhysicalAction, decision: Decision) -> ShieldResult:
    """
    Steering gets the rules' bias added and is then limited to steerLimit.
    Throttle and brake are clamped into [min, max] from the decision. When
    the rules demand braking, throttle is cut so the two never fight.
    """
    base_steer = proposed.steer if decision.steerOverride is None else decision.steerOverride
    steer = _clip(base_steer + decision.steerBias, -decision.steerLimit, decision.steerLimit)
    throttle = _clip(proposed.throttle, decision.throttleMin, decision.throttleMax)
    brake = _clip(proposed.brake, decision.brakeMin, decision.brakeMax)
    if decision.brakeMin > 0.0:
        throttle = min(throttle, max(decision.throttleMin, 1.0 - brake))

    action = PhysicalAction(steer=steer, throttle=throttle, brake=brake)
    intervened = (
        abs(steer - proposed.steer) > 1e-3
        or abs(throttle - proposed.throttle) > 1e-3
        or abs(brake - proposed.brake) > 1e-3
    )
    return ShieldResult(action=action, intervened=intervened)


def encode_action(action: PhysicalAction) -> np.ndarray:
    """Inverse of RacingEnv.decode_action: physical action back to the [-1, 1] policy space."""
    return np.array(
        [action.steer, action.throttle * 2.0 - 1.0, action.brake * 2.0 - 1.0],
        dtype=np.float32,
    )
