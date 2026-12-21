from symbolic.rule.Decision import Decision
from symbolic.rule.Rule import Rule

EmergencyBrake = Rule(
    id = "R2 EmergencyBrake",
    priority = 95,
    condition = lambda fact, sensor, _: fact.obstacleClose and sensor.speed > 6.0,
    action = lambda fact, sensor, context: Decision(
        throttleMax = 0.0,
        brakeMin = 0.8
    )
)