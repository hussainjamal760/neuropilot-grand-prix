"""A plain geometric driver used as the proposer for the rules-only agent."""

import math

from common.domain.constants import MAX_STEER, V_MAX, WHEELBASE
from common.domain.domain.PhysicalAction import PhysicalAction
from common.domain.domain.SensorReading import SensorReading

K_OFFSET = 0.35
K_HEADING = 1.6
A_LAT_TARGET = 5.0
SPEED_CAP = 0.8 * V_MAX


def target_speed(curvature: float) -> float:
    abs_k = abs(curvature)
    if abs_k < 1e-4:
        return SPEED_CAP
    return min(SPEED_CAP, math.sqrt(A_LAT_TARGET / abs_k))


def propose(sensor: SensorReading) -> PhysicalAction:
    """Track the centerline: feed-forward on curvature plus offset and heading feedback."""
    feed_forward = math.atan(WHEELBASE * sensor.curvatureOfRoad) / MAX_STEER
    feedback = -K_OFFSET * (sensor.lateralOffset / max(sensor.halfWidth, 1e-6)) - K_HEADING * sensor.headingError
    steer = max(-1.0, min(1.0, feed_forward + feedback))

    v_target = target_speed(sensor.curvatureOfRoad)
    if sensor.speed < v_target:
        throttle, brake = min(1.0, 0.3 + (v_target - sensor.speed) / 4.0), 0.0
    elif sensor.speed > v_target + 1.5:
        throttle, brake = 0.0, min(1.0, (sensor.speed - v_target) / 8.0)
    else:
        throttle, brake = 0.25, 0.0
    return PhysicalAction(steer=steer, throttle=throttle, brake=brake)
