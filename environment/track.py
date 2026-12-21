import numpy as np
from common.domain.constants import HALF_TRACK_WIDTH, TRACK_WIDTH


def wrap_angle(angle: float) -> float:
    """Wrap an angle in radians to [-pi, pi]."""
    return float((angle + np.pi) % (2.0 * np.pi) - np.pi)


def _catmull_rom_point(p0: np.ndarray, p1: np.ndarray, p2: np.ndarray, p3: np.ndarray, t: float) -> np.ndarray:
    """Compute one point on a uniform Catmull-Rom spline between p1 and p2."""
    t2 = t * t
    t3 = t2 * t
    return 0.5 * (
        (2.0 * p1)
        + (-p0 + p2) * t
        + (2.0 * p0 - 5.0 * p1 + 4.0 * p2 - p3) * t2
        + (-p0 + 3.0 * p1 - 3.0 * p2 + p3) * t3
    )


class Track:
    """Closed-loop racing track built from a seeded Catmull-Rom spline."""

    def __init__(
        self,
        control_points: np.ndarray,
        width: float = TRACK_WIDTH,
        checkpoint_spacing: float = 10.0,
        samples_per_segment: int = 20,
        seed: int = 1,
    ):
        self.seed = seed
        self.width = float(width)
        self.half_width = float(width) / 2.0
        self.checkpoint_spacing = float(checkpoint_spacing)
        self.control_points = np.asarray(control_points, dtype=np.float64)

        # 1. Sample a closed Catmull-Rom centerline
        points = []
        n = len(self.control_points)
        for i in range(n):
            p0 = self.control_points[(i - 1) % n]
            p1 = self.control_points[i]
            p2 = self.control_points[(i + 1) % n]
            p3 = self.control_points[(i + 2) % n]
            for step in range(samples_per_segment):
                t = step / samples_per_segment
                points.append(_catmull_rom_point(p0, p1, p2, p3, t))

        self.centerline = np.array(points, dtype=np.float64)  # shape (N, 2)
        num_pts = len(self.centerline)

        # 2. Compute segment vectors, cumulative arc lengths, headings, and right normals
        next_pts = np.roll(self.centerline, -1, axis=0)
        diffs = next_pts - self.centerline
        seg_lengths = np.linalg.norm(diffs, axis=1)

        self.total_length = float(np.sum(seg_lengths))
        self.arc_lengths = np.zeros(num_pts, dtype=np.float64)
        self.arc_lengths[1:] = np.cumsum(seg_lengths[:-1])

        # Tangent unit vector at each point
        safe_lengths = np.maximum(seg_lengths, 1e-8)[:, None]
        self.tangents = diffs / safe_lengths
        self.headings = np.arctan2(self.tangents[:, 1], self.tangents[:, 0])

        # In screen coordinates (x right, y down), increasing angle turns clockwise (right).
        # Right-hand normal to tangent (tx, ty) is (-ty, tx).
        self.right_normals = np.column_stack([-self.tangents[:, 1], self.tangents[:, 0]])

        # 3. Compute left and right track edges and wall segments for ray casting
        self.left_boundary = self.centerline - self.half_width * self.right_normals
        self.right_boundary = self.centerline + self.half_width * self.right_normals

        left_segs = np.hstack([self.left_boundary, np.roll(self.left_boundary, -1, axis=0)])
        right_segs = np.hstack([self.right_boundary, np.roll(self.right_boundary, -1, axis=0)])
        self.boundary_segments = np.vstack([left_segs, right_segs])  # shape (2N, 4)

        # 4. Place checkpoints every `checkpoint_spacing` meters along the centerline
        self.num_checkpoints = max(1, int(self.total_length // self.checkpoint_spacing))
        self.checkpoint_s = np.arange(self.num_checkpoints, dtype=np.float64) * self.checkpoint_spacing
        self.checkpoint_indices = [
            int(np.searchsorted(self.arc_lengths, s, side="right") - 1) % num_pts
            for s in self.checkpoint_s
        ]

    @classmethod
    def from_seed(cls, seed: int = 1) -> "Track":
        """Create a reproducible closed-loop track from an integer seed."""
        rng = np.random.default_rng(seed)

        # Use sorted angles around a circle so control points never self-intersect.
        # Seed 1 uses gentler radii as the Stage A simple baseline track.
        if seed == 1:
            n_points = 12
            min_r, max_r = 72.0, 96.0
        else:
            n_points = int(rng.integers(10, 14))
            min_r, max_r = 55.0, 115.0

        angles = np.linspace(0.0, 2.0 * np.pi, n_points, endpoint=False)
        angles += rng.uniform(-0.08, 0.08, size=n_points)
        radii = rng.uniform(min_r, max_r, size=n_points)

        control_points = np.column_stack([radii * np.cos(angles), radii * np.sin(angles)])
        return cls(control_points=control_points, width=HALF_TRACK_WIDTH * 2.0, seed=seed)

    def get_start_pose(self) -> tuple[float, float, float]:
        """Return (x, y, heading) at the start line (s = 0)."""
        x, y = self.centerline[0]
        heading = float(self.headings[0])
        return float(x), float(y), heading

    def project_point(self, x: float, y: float) -> tuple[float, float, float]:
        """
        Project (x, y) onto the nearest centerline point.

        Returns:
            arc_length (m): position s along the centerline in [0, total_length)
            lateral_offset (m): signed distance from centerline (+ right, - left)
            tangent_heading (rad): track direction at the nearest centerline point
        """
        pos = np.array([x, y], dtype=np.float64)
        deltas = pos - self.centerline
        dists_sq = np.sum(deltas * deltas, axis=1)
        idx = int(np.argmin(dists_sq))

        # Project displacement onto tangent (for smooth arc-length) and right normal (for offset)
        disp = pos - self.centerline[idx]
        along = float(np.dot(disp, self.tangents[idx]))
        lateral_offset = float(np.dot(disp, self.right_normals[idx]))
        arc_length = float((self.arc_lengths[idx] + along) % self.total_length)
        tangent_heading = float(self.headings[idx])

        return arc_length, lateral_offset, tangent_heading

    def signed_progress(self, prev_s: float, curr_s: float) -> float:
        """Compute signed progress along the closed loop, handling lap wrap-around."""
        ds = curr_s - prev_s
        half_lap = 0.5 * self.total_length
        if ds < -half_lap:
            ds += self.total_length
        elif ds > half_lap:
            ds -= self.total_length
        return float(ds)

    def heading_at(self, s: float) -> float:
        """Return the centerline heading (rad) at arc length s."""
        wrapped_s = s % self.total_length
        idx = int(np.searchsorted(self.arc_lengths, wrapped_s, side="right") - 1) % len(self.headings)
        return float(self.headings[idx])

    def get_curvature_ahead(self, s: float, lookahead: float = 20.0) -> float:
        """
        Estimate road curvature (rad/m) `lookahead` meters ahead.
        Positive means turning right; negative means turning left.
        """
        h_now = self.heading_at(s)
        h_ahead = self.heading_at(s + lookahead)
        return wrap_angle(h_ahead - h_now) / lookahead

    def get_checkpoint_index(self, s: float) -> int:
        """Return the checkpoint index corresponding to arc length s."""
        wrapped_s = s % self.total_length
        return min(int(wrapped_s // self.checkpoint_spacing), self.num_checkpoints - 1)
