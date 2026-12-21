from common.domain.domain.SensorReading import SensorReading
from symbolic.fact.Fact import Fact
from symbolic.fact.FactConfig import FactConfig
from math import cos, sin, sqrt
from typing import Any

# Corridor used by obstacleInPath: look-ahead (m) and car half width plus margin (m)
PATH_LOOKAHEAD = 25.0
PATH_HALF_WIDTH = 1.6


def obstacleInPath(context: Any) -> bool:
    car = getattr(context, "car", None)
    obstacles = getattr(context, "obstacles", None)
    if car is None or not obstacles:
        return False

    track = getattr(context, "track", None)
    if track is not None:
        # Track frame: stable through corners, where a straight corridor is not
        carS, carLateral, _ = track.project_point(car.x, car.y)
        for ox, oy, radius in obstacles:
            obstacleS, obstacleLateral, _ = track.project_point(ox, oy)
            ds = track.signed_progress(carS, obstacleS)
            if -radius < ds < PATH_LOOKAHEAD and abs(obstacleLateral - carLateral) < radius + PATH_HALF_WIDTH + 1.5:
                return True
        return False

    for ox, oy, radius in obstacles:
        dx, dy = ox - car.x, oy - car.y
        ahead = dx * cos(car.heading) + dy * sin(car.heading)
        side = -dx * sin(car.heading) + dy * cos(car.heading)
        if 0.0 < ahead < PATH_LOOKAHEAD and abs(side) < radius + PATH_HALF_WIDTH:
            return True
    return False


def resolveFacts(sensorReading: SensorReading, context: Any = None) -> Fact:
    factConfig = FactConfig.readConfig()
    fact = Fact()

    if (sensorReading.speed > factConfig.HighSpeedThershold):
        fact.speedHigh = True

    if (sensorReading.speed < factConfig.LowSpeedThreshold):
        fact.speedLow = True

    if (abs(sensorReading.curvatureOfRoad) > factConfig.CornerAheadCurvatureThreshold):
        fact.cornerAhead = True

    if (abs(sensorReading.curvatureOfRoad) > factConfig.SharpTurnCurvatureThreshold):
        fact.sharpTurn = True

    absCurvature = abs(sensorReading.curvatureOfRoad)
    if absCurvature > 1e-6:
        safeSpeed = sqrt(factConfig.OverspeedMaxLateralAcceleration / absCurvature)
        fact.overspeedForCorner = sensorReading.speed > factConfig.OverspeedSafetyMargin * safeSpeed

    if (abs(sensorReading.lateralOffset) >  sensorReading.halfWidth - factConfig.NearEdgeThreshold):
        fact.nearEdge = True

    if (abs(sensorReading.lateralOffset) > sensorReading.halfWidth):
        fact.outsideTrack = True

    if (fact.nearEdge and (sensorReading.headingError * sensorReading.lateralOffset > 0)):
        fact.driftingOutward = True 

    if (sensorReading.rays[3] < factConfig.ObstacleAheadThreshold):
        fact.obstacleAhead = True

    if (sensorReading.rays[3] < factConfig.ObstacleCloseThreshold):
        fact.obstacleClose = True

    fact.obstacleInPath = obstacleInPath(context)

    if (sensorReading.timeToCollide > 0.0 and sensorReading.timeToCollide < factConfig.CollisionRiskHighThreshold):
        fact.collisionRiskHigh = True

    if (sensorReading.rays[1] > factConfig.SideFreeLeftThreshold):
        fact.sideFreeLeft = True

    if (sensorReading.rays[5] > factConfig.SideFreeRightThreshold):
        fact.sideFreeRight = True

    if (sensorReading.speed < factConfig.StalledThreshold):
        fact.stalled = True

    if (abs(sensorReading.headingError) > factConfig.HeadingMisalignedThreshold):
        fact.headingMisaligned = True

    if (sensorReading.opponentGapInMeter is not None and sensorReading.opponentGapInMeter < factConfig.OpponentNear):
        fact.opponentNear = True

    fact.clearRoad = not any(
        [
            fact.obstacleClose,
            fact.obstacleAhead,
            fact.obstacleInPath,
            fact.opponentNear,
            fact.collisionRiskHigh,
            fact.nearEdge,
            fact.outsideTrack,
            fact.driftingOutward,
            fact.headingMisaligned,
            fact.overspeedForCorner,
            fact.stalled
        ]
    )

    return fact