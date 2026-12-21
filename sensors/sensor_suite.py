import numpy as np
from common.domain.domain.SensorReading import SensorReading
from environment.track import wrap_angle

# Seven ray angles relative to the car's heading (degrees)
RAY_ANGLES_DEG = np.array([-90.0, -45.0, -20.0, 0.0, 20.0, 45.0, 90.0], dtype=np.float64)
RAY_ANGLES_RAD = np.deg2rad(RAY_ANGLES_DEG)

MAX_RAY_DISTANCE = 50.0
CURVATURE_LOOKAHEAD = 20.0
MAX_OPPONENT_DISTANCE = 50.0
OPPONENT_CONE_HALF_ANGLE = np.deg2rad(30.0)


def cast_single_ray(
    origin_x: float,
    origin_y: float,
    ray_angle: float,
    segments: np.ndarray,
    max_distance: float = MAX_RAY_DISTANCE,
) -> float:
    """
    Cast one ray from (origin_x, origin_y) at `ray_angle` against line segments.

    Each segment row in `segments` is [x1, y1, x2, y2].
    Returns the nearest hit distance in [0, max_distance], or max_distance if no hit.
    """
    if len(segments) == 0:
        return max_distance

    dx = np.cos(ray_angle)
    dy = np.sin(ray_angle)

    ax = segments[:, 0]
    ay = segments[:, 1]
    sx = segments[:, 2] - ax
    sy = segments[:, 3] - ay

    # Solve P + t * D = A + u * S using 2D cross products
    denom = dx * sy - dy * sx
    valid = np.abs(denom) > 1e-8

    if not np.any(valid):
        return max_distance

    rx = ax[valid] - origin_x
    ry = ay[valid] - origin_y
    denom_v = denom[valid]

    t = (rx * sy[valid] - ry * sx[valid]) / denom_v
    u = (rx * dy - ry * dx) / denom_v

    hits = t[(t >= 0.0) & (t <= max_distance) & (u >= 0.0) & (u <= 1.0)]
    if len(hits) == 0:
        return max_distance
    return float(np.min(hits))


class SensorSuite:
    """Computes ray-cast distances, track alignment, curvature, and opponent readings."""

    def __init__(self, max_ray_distance: float = MAX_RAY_DISTANCE):
        self.max_ray_distance = float(max_ray_distance)

    def cast_rays(
        self,
        x: float,
        y: float,
        heading: float,
        segments: np.ndarray,
    ) -> np.ndarray:
        """Cast all 7 rays and return their distances in meters (shape (7,))."""
        distances = np.empty(len(RAY_ANGLES_RAD), dtype=np.float64)
        for i, offset_rad in enumerate(RAY_ANGLES_RAD):
            distances[i] = cast_single_ray(
                x, y, heading + offset_rad, segments, self.max_ray_distance
            )
        return distances

    def _read_nearest_opponent(
        self,
        car,
        opponents: list | None,
    ) -> tuple[float | None, float, float]:
        """
        Find the nearest opponent inside a +-30 deg forward cone within 50 m.

        Returns:
            (opp_gap, opp_closing_speed, time_to_collide)
        """
        if not opponents:
            return None, 0.0, 0.0

        nearest_gap = None
        nearest_closing = 0.0

        for opp in opponents:
            dx = opp.x - car.x
            dy = opp.y - car.y
            dist = float(np.hypot(dx, dy))
            if dist > MAX_OPPONENT_DISTANCE or dist < 1e-6:
                continue

            bearing = wrap_angle(float(np.arctan2(dy, dx)) - car.heading)
            if abs(bearing) > OPPONENT_CONE_HALF_ANGLE:
                continue

            if nearest_gap is None or dist < nearest_gap:
                nearest_gap = dist
                opp_speed_along = opp.velocity * float(np.cos(opp.heading - car.heading))
                nearest_closing = float(car.velocity - opp_speed_along)

        if nearest_gap is None:
            return None, 0.0, 0.0

        ttc = float(nearest_gap / max(nearest_closing, 0.1)) if nearest_closing > 0.0 else 0.0
        return nearest_gap, nearest_closing, ttc

    def read(
        self,
        car,
        track,
        opponents: list | None = None,
        obstacle_segments: np.ndarray | None = None,
    ) -> SensorReading:
        """Build a full SensorReading from current car, track, and optional opponents/obstacles."""
        s, lateral_offset, track_heading = track.project_point(car.x, car.y)
        heading_error = wrap_angle(car.heading - track_heading)
        curvature_ahead = track.get_curvature_ahead(s, CURVATURE_LOOKAHEAD)

        segments = track.boundary_segments
        if obstacle_segments is not None and len(obstacle_segments) > 0:
            segments = np.vstack([segments, obstacle_segments])

        rays = self.cast_rays(car.x, car.y, car.heading, segments)
        opp_gap, opp_closing, ttc = self._read_nearest_opponent(car, opponents)

        return SensorReading(
            speed=float(car.velocity),
            steer=float(car.steer_angle),
            headingError=float(heading_error),
            lateralOffset=float(lateral_offset),
            halfWidth=float(track.half_width),
            rays=rays,
            curvatureOfRoad=float(curvature_ahead),
            opponentGapInMeter=opp_gap,
            opponentClosingSpeed=float(opp_closing),
            timeToCollide=float(ttc),
        )
