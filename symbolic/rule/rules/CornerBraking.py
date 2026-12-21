from common.domain.domain.SensorReading import SensorReading
from fuzzy.FuzzyEngine import FuzzyEngine
from symbolic.rule.Decision import Decision
from symbolic.rule.Rule import Rule
from typing import Callable

def CornerBrakingAction(
    sensorReading: SensorReading,
    brakingFuzzyLogic: Callable[[float, float], float]
) -> Decision:
    decision = Decision()

    decision.throttleMax = 0.0
    decision.brakeMin = brakingFuzzyLogic(sensorReading.speed, sensorReading.curvatureOfRoad)

    return decision


CornerBraking = Rule(
    id = "R4 CornerBraking",
    priority = 85,
    condition = lambda fact, sensor, action: fact.sharpTurn and fact.speedHigh,
    action = lambda fact, sensor, _: CornerBrakingAction(sensor, FuzzyEngine.breakEngine)
)