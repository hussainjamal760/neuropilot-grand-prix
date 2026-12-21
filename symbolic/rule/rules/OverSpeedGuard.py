from common.domain.domain.SensorReading import SensorReading
from fuzzy.FuzzyEngine import FuzzyEngine
from symbolic.rule.Decision import Decision
from symbolic.rule.Rule import Rule
from typing import Callable


def OverSpeedGuardAction(
    sensorReading: SensorReading,
    brakingFuzzyLogic: Callable[[float, float], float]
) -> Decision:
    decision = Decision()

    decision.throttleMax = 0.2
    decision.brakeMin = brakingFuzzyLogic(sensorReading.speed, sensorReading.curvatureOfRoad)

    return decision


OverSpeedGuard = Rule(
    id = "R5 OverSpeedGuard",
    priority = 80,
    condition = lambda fact, sensor, action: fact.overspeedForCorner,
    action = lambda fact, sensor, _: OverSpeedGuardAction(sensor, FuzzyEngine.breakEngine)
)