import math
from typing import Any, Callable

from common.domain.constants import HALF_TRACK_WIDTH, MAX_STEER, OBSTACLE_RADIUS, WHEELBASE
from common.domain.domain.SensorReading import SensorReading
from planning.Planner import getSteerBias, planLateralTarget
from symbolic.rule.Decision import Decision
from symbolic.rule.Rule import Rule
from symbolic.rule.Strategy import Strategy

# Gain that turns the heading we want versus the heading we have into steering
K_HEADING_TRACK = 2.2
DETOUR_LOOKAHEAD = 5.0
DETOUR_THROTTLE_MAX = 0.55
# Above this speed a swerve runs wide: brake while detouring (needed since V_MAX went to 40 m/s)
DETOUR_SPEED_MAX = 24.0


def steerToLateralTarget(sensorReading: SensorReading, targetLateral: float) -> float:
    """Steer toward a lateral offset on the track, with curvature feed-forward."""
    feedForward = math.atan(WHEELBASE * sensorReading.curvatureOfRoad) / MAX_STEER
    # Look further ahead when fast, so the swerve does not overshoot (no change below 20 m/s)
    lookahead = max(DETOUR_LOOKAHEAD, 0.25 * sensorReading.speed)
    desiredHeadingError = math.atan2(targetLateral - sensorReading.lateralOffset, lookahead)
    steer = feedForward + K_HEADING_TRACK * (desiredHeadingError - sensorReading.headingError)
    return max(-1.0, min(1.0, steer))


def ObstacleDetourAction(
    racingEnvironment: Any,
    sensorReading: SensorReading,
    steeringBiasLogic: Callable[..., float],
) -> Decision:
    decision = Decision()
    obstacles = getattr(racingEnvironment, "obstacles", None) if racingEnvironment is not None else None
    if not obstacles:
        # No planner input: fall back to steering toward the freer side
        decision.steerBias = -0.3 if sensorReading.rays[1] >= sensorReading.rays[5] else 0.3
        return decision

    decision.strategy = Strategy.EVADE
    track = getattr(racingEnvironment, "track", None)
    car = racingEnvironment.car

    if track is not None:
        # A* in the track frame: robust through corners
        carS, _, _ = track.project_point(car.x, car.y)
        plan = planLateralTarget(track, carS, sensorReading.lateralOffset, obstacles)
        if plan is not None:
            targetLateral, path = plan
            decision.steerOverride = steerToLateralTarget(sensorReading, targetLateral)
            decision.throttleMax = DETOUR_THROTTLE_MAX
            if sensorReading.speed > DETOUR_SPEED_MAX:
                decision.throttleMax = 0.0
                decision.brakeMin = min(1.0, (sensorReading.speed - DETOUR_SPEED_MAX) / 10.0)
            decision.explanation.append(f"A* detour to lateral {targetLateral:+.1f} m")
            if racingEnvironment is not None:
                racingEnvironment.last_plan = path
        return decision

    # No track model: the original car-frame planner
    decision.steerOverride = steeringBiasLogic(
        carXCord = car.x,
        carYCord = car.y,
        carDirection = car.heading,
        obstacles = obstacles,
        obstacleRadius = OBSTACLE_RADIUS,
        trackHalfWidth = HALF_TRACK_WIDTH,
        lateralOffset = sensorReading.lateralOffset,
    )
    return decision

ObstacleDetour = Rule(
    id = "R7 ObstacleDetour",
    priority = 65,
    condition = lambda fact, sensor, action: fact.obstacleInPath or (fact.obstacleAhead and not fact.obstacleClose),
    action = lambda fact, sensor, racingEnvironment: ObstacleDetourAction(racingEnvironment, sensor, getSteerBias)
)
