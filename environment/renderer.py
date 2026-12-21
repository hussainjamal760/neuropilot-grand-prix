"""High-detail 3D Chase-Cam and 2.5D Top-Down Pygame renderer for NeuroPilot GP."""

import math
import numpy as np
import pygame

from common.domain.constants import MAX_EPISODE_STEPS, MAX_STEER, V_MAX
from common.domain.domain.PhysicalAction import PhysicalAction
from common.domain.domain.SensorReading import SensorReading
from environment.track import Track, wrap_angle
from sensors.sensor_suite import RAY_ANGLES_RAD

WINDOW_WIDTH = 1200
WINDOW_HEIGHT = 720

# Base 3D camera parameters (adjusted slightly with speed for dynamic feel)
CAM_BACK_BASE = 6.5
CAM_HEIGHT_BASE = 3.05
CAM_PITCH = 0.205
FOCAL_BASE = 765.0
NEAR_PLANE = 0.6
MAX_DRAW_DIST = 185.0


class RacingRenderer:
    """Renders 3D chase-cam and 2.5D top-down views with trackside scenery and F1 HUD."""

    def __init__(self, render_mode: str = "human", window_size: tuple[int, int] = (WINDOW_WIDTH, WINDOW_HEIGHT)):
        self.render_mode = render_mode
        self.window_size = window_size
        self.camera_mode = "3d"  # "3d" or "2d"
        self.show_lidar = True

        pygame.init()
        if self.render_mode == "human":
            pygame.display.set_caption("NeuroPilot GP — 3D Autonomous Racing")
            self.surface = pygame.display.set_mode(self.window_size)
        else:
            self.surface = pygame.Surface(self.window_size)

        self.clock = pygame.time.Clock()
        self.font_xs = pygame.font.SysFont("sans", 12, bold=True)
        self.font_sm = pygame.font.SysFont("sans", 14, bold=True)
        self.font_md = pygame.font.SysFont("sans", 18, bold=True)
        self.font_lg = pygame.font.SysFont("sans", 34, bold=True)

        # Prebuilt sky gradient, stars, soft sunset clouds, and reusable alpha overlay
        self._sky_surface = self._build_sky_surface()
        self._stars = self._generate_stars()
        self._clouds = self._generate_clouds()
        self._overlay = pygame.Surface(self.window_size, pygame.SRCALPHA)
        self._cloud_overlay = pygame.Surface((self.window_size[0], self._sky_surface.get_height()), pygame.SRCALPHA)

        # Dynamic camera state
        self._cam_x = 0.0
        self._cam_y = 0.0
        self._cam_heading = 0.0
        self._cam_height = CAM_HEIGHT_BASE
        self._focal = FOCAL_BASE
        self._cam_initialized = False
        self._frame_tick = 0

        # Track-cached scenery & minimap
        self._cached_seed = None
        self._trees: list[tuple[float, float, float, tuple[int, int, int]]] = []
        self._posts: list[tuple[float, float, float, float]] = []
        self._chevrons: list[tuple[float, float, float, float, int]] = []
        self._grandstands: list[tuple[np.ndarray, np.ndarray, np.ndarray]] = []
        self._curb_flags: np.ndarray = np.array([], dtype=bool)
        self._minimap_surface: pygame.Surface | None = None
        self._minimap_offset: tuple[float, float, float, float, float] = (0.0, 0.0, 1.0, 0.0, 0.0)

        # Tire skid mark ring buffer
        self._skid_marks: list[tuple[float, float, float, float]] = []
        self._prev_rear_left: tuple[float, float] | None = None
        self._prev_rear_right: tuple[float, float] | None = None

    def reset_state(self, car) -> None:
        """Snap camera to car pose and clear skid marks on reset."""
        self._cam_x = car.x - CAM_BACK_BASE * math.cos(car.heading)
        self._cam_y = car.y - CAM_BACK_BASE * math.sin(car.heading)
        self._cam_heading = car.heading
        self._cam_height = CAM_HEIGHT_BASE
        self._focal = FOCAL_BASE
        self._cam_initialized = True
        self._skid_marks.clear()
        self._prev_rear_left = None
        self._prev_rear_right = None

    def toggle_camera_mode(self) -> str:
        self.camera_mode = "2d" if self.camera_mode == "3d" else "3d"
        return self.camera_mode

    def toggle_lidar(self) -> bool:
        self.show_lidar = not self.show_lidar
        return self.show_lidar

    def _horizon_y(self) -> int:
        _, h = self.window_size
        return int(h * 0.5 - math.tan(CAM_PITCH) * self._focal)

    def _build_sky_surface(self) -> pygame.Surface:
        """Build a multi-stop twilight-to-golden-hour sky gradient."""
        w, _ = self.window_size
        horizon = max(50, int(self.window_size[1] * 0.5 - math.tan(CAM_PITCH) * FOCAL_BASE) + 25)
        sky = pygame.Surface((w, horizon))
        stops = [
            (0.00, np.array([10, 16, 42], dtype=np.float64)),
            (0.45, np.array([28, 48, 92], dtype=np.float64)),
            (0.78, np.array([92, 86, 128], dtype=np.float64)),
            (1.00, np.array([238, 146, 94], dtype=np.float64)),
        ]
        for y in range(horizon):
            t = y / max(1, horizon - 1)
            for k in range(len(stops) - 1):
                t0, c0 = stops[k]
                t1, c1 = stops[k + 1]
                if t0 <= t <= t1:
                    u = (t - t0) / max(t1 - t0, 1e-6)
                    col = (1.0 - u) * c0 + u * c1
                    pygame.draw.line(sky, col.astype(int).tolist(), (0, y), (w, y))
                    break
        return sky

    def _generate_stars(self) -> list[tuple[float, int, int]]:
        rng = np.random.default_rng(2026)
        stars = []
        for _ in range(55):
            ang = float(rng.uniform(-math.pi, math.pi))
            sy = int(rng.integers(10, 115))
            alpha = int(rng.integers(70, 190))
            stars.append((ang, sy, alpha))
        return stars

    def _generate_clouds(self) -> list[tuple[float, int, int, int]]:
        rng = np.random.default_rng(77)
        clouds = []
        for _ in range(14):
            ang = float(rng.uniform(-math.pi, math.pi))
            sy = int(rng.integers(38, 125))
            cw = int(rng.integers(90, 190))
            ch = int(rng.integers(18, 34))
            clouds.append((ang, sy, cw, ch))
        return clouds

    def _ensure_track_cache(self, track: Track) -> None:
        """Build deterministic curbs, trees, light poles, corner chevrons, grandstands, and minimap."""
        if self._cached_seed == track.seed:
            return
        self._cached_seed = track.seed

        n = len(track.headings)
        curv = np.zeros(n, dtype=np.float64)
        curv_signed = np.zeros(n, dtype=np.float64)
        for i in range(n):
            dh = wrap_angle(float(track.headings[(i + 3) % n] - track.headings[(i - 3) % n]))
            curv[i] = abs(dh)
            curv_signed[i] = dh
        self._curb_flags = curv > 0.13

        rng = np.random.default_rng(track.seed * 997 + 17)
        self._trees = []
        self._posts = []
        self._chevrons = []
        self._grandstands = []
        center = track.centerline

        # Grandstand along the first straight/curve (outside right edge, segments 8..18)
        if n > 20:
            gs_start = track.right_boundary[8] + 9.0 * track.right_normals[8]
            gs_end = track.right_boundary[18] + 9.0 * track.right_normals[18]
            gs_nrm = track.right_normals[13]  # points outward from track
            self._grandstands.append((gs_start, gs_end, gs_nrm))

        for i in range(0, n, 3):
            # Stadium floodlight poles alternating sides
            if i % 12 == 0:
                side = 1.0 if (i // 12) % 2 == 0 else -1.0
                px = float(center[i, 0] + side * (track.half_width + 2.3) * track.right_normals[i, 0])
                py = float(center[i, 1] + side * (track.half_width + 2.3) * track.right_normals[i, 1])
                self._posts.append((px, py, float(track.right_normals[i, 0] * side), float(track.right_normals[i, 1] * side)))

            # Corner warning chevron signs on outside of sharper curves
            if curv[i] > 0.22 and i % 6 == 0:
                outside_side = -1.0 if curv_signed[i] > 0 else 1.0
                cx = float(center[i, 0] + outside_side * (track.half_width + 2.2) * track.right_normals[i, 0])
                cy = float(center[i, 1] + outside_side * (track.half_width + 2.2) * track.right_normals[i, 1])
                # Face the sign slightly toward incoming traffic
                tx, ty = float(track.tangents[i, 0]), float(track.tangents[i, 1])
                turn_dir = 1 if curv_signed[i] > 0 else -1
                self._chevrons.append((cx, cy, -ty * outside_side, tx * outside_side, turn_dir))

            # Layered trees outside track and grandstand area
            for side in (-1.0, 1.0):
                if rng.random() < 0.58:
                    offset = track.half_width + float(rng.uniform(7.5, 32.0))
                    tx = float(center[i, 0] + side * offset * track.right_normals[i, 0])
                    ty = float(center[i, 1] + side * offset * track.right_normals[i, 1])
                    min_dist = float(np.min(np.hypot(center[:, 0] - tx, center[:, 1] - ty)))
                    if min_dist > track.half_width + 6.0:
                        radius = float(rng.uniform(2.0, 3.6))
                        shade = int(rng.integers(-14, 18))
                        color = (
                            int(np.clip(26 + shade, 14, 60)),
                            int(np.clip(94 + shade, 58, 134)),
                            int(np.clip(38 + shade, 18, 66)),
                        )
                        self._trees.append((tx, ty, radius, color))

        self._build_minimap(track)

    def _build_minimap(self, track: Track) -> None:
        """Pre-render crisp full-circuit minimap onto a dark glass card."""
        mw, mh = 186, 186
        pad = 18
        pts = track.centerline
        min_x, min_y = np.min(pts, axis=0) - track.half_width
        max_x, max_y = np.max(pts, axis=0) + track.half_width
        span = max(float(max_x - min_x), float(max_y - min_y), 1.0)

        surf = pygame.Surface((mw, mh), pygame.SRCALPHA)
        pygame.draw.rect(surf, (10, 14, 22, 190), (0, 0, mw, mh), border_radius=14)
        pygame.draw.rect(surf, (80, 105, 140, 165), (0, 0, mw, mh), width=2, border_radius=14)

        scale = (mw - 2 * pad) / span
        cx_off = pad + (mw - 2 * pad - (max_x - min_x) * scale) * 0.5
        cy_off = pad + (mh - 2 * pad - (max_y - min_y) * scale) * 0.5
        self._minimap_offset = (float(cx_off), float(cy_off), float(scale), float(min_x), float(min_y))

        mapped = [
            (int(cx_off + (x - min_x) * scale), int(cy_off + (y - min_y) * scale))
            for x, y in pts[::2]
        ]
        if len(mapped) >= 3:
            for pt in mapped:
                pygame.draw.circle(surf, (82, 95, 114, 225), pt, 3)
            pygame.draw.aalines(surf, (235, 242, 255), True, mapped)

        pygame.draw.circle(surf, (80, 240, 120), mapped[0], 4)
        self._minimap_surface = surf

    def _update_camera_and_skids(self, car) -> None:
        """Smooth chase camera with subtle speed zoom and tire skid buffer."""
        if not self._cam_initialized:
            self.reset_state(car)

        speed_frac = float(np.clip(car.velocity / V_MAX, 0.0, 1.0))
        cam_back = CAM_BACK_BASE + 0.9 * speed_frac
        self._cam_height = CAM_HEIGHT_BASE - 0.18 * speed_frac
        self._focal = FOCAL_BASE - 45.0 * speed_frac

        blend = 0.24 if self.render_mode == "human" else 1.0
        diff = wrap_angle(car.heading - self._cam_heading)
        self._cam_heading = wrap_angle(self._cam_heading + blend * diff)

        target_x = car.x - cam_back * math.cos(self._cam_heading)
        target_y = car.y - cam_back * math.sin(self._cam_heading)
        self._cam_x += blend * (target_x - self._cam_x)
        self._cam_y += blend * (target_y - self._cam_y)

        cos_h = math.cos(car.heading)
        sin_h = math.sin(car.heading)
        rl = (car.x - 1.35 * cos_h + 0.78 * sin_h, car.y - 1.35 * sin_h - 0.78 * cos_h)
        rr = (car.x - 1.35 * cos_h - 0.78 * sin_h, car.y - 1.35 * sin_h + 0.78 * cos_h)

        if abs(car.steer_angle) > 0.19 and car.velocity > 10.0 and self._prev_rear_left is not None:
            self._skid_marks.append((*self._prev_rear_left, *rl))
            self._skid_marks.append((*self._prev_rear_right, *rr))
            if len(self._skid_marks) > 260:
                self._skid_marks = self._skid_marks[-260:]

        self._prev_rear_left = rl
        self._prev_rear_right = rr

    # ------------------------------------------------------------------
    # 3D Projection & Clipping
    # ------------------------------------------------------------------
    def _world_to_cam(self, wx: float, wy: float, wz: float = 0.0) -> tuple[float, float, float]:
        fwd_x = math.cos(self._cam_heading)
        fwd_y = math.sin(self._cam_heading)
        right_x = -fwd_y
        right_y = fwd_x

        dx = wx - self._cam_x
        dy = wy - self._cam_y
        dz = wz - self._cam_height

        x_right = dx * right_x + dy * right_y
        z_fwd = dx * fwd_x + dy * fwd_y

        cos_p = math.cos(CAM_PITCH)
        sin_p = math.sin(CAM_PITCH)
        depth = z_fwd * cos_p - dz * sin_p
        cam_up = z_fwd * sin_p + dz * cos_p
        return x_right, cam_up, depth

    def _project_cam(self, x_right: float, cam_up: float, depth: float) -> tuple[int, int]:
        w, h = self.window_size
        sx = int(max(-30000, min(30000, w * 0.5 + (x_right / depth) * self._focal)))
        sy = int(max(-30000, min(30000, h * 0.5 - (cam_up / depth) * self._focal)))
        return sx, sy

    def _project_world_point(self, wx: float, wy: float, wz: float = 0.0) -> tuple[int, int] | None:
        xr, yu, d = self._world_to_cam(wx, wy, wz)
        if d <= NEAR_PLANE:
            return None
        return self._project_cam(xr, yu, d)

    def _clip_and_project_poly(self, world_pts: list[tuple[float, float, float]]) -> list[tuple[int, int]] | None:
        cam_pts = [self._world_to_cam(x, y, z) for (x, y, z) in world_pts]
        if all(p[2] <= NEAR_PLANE for p in cam_pts):
            return None

        clipped = []
        n = len(cam_pts)
        for i in range(n):
            a = cam_pts[i]
            b = cam_pts[(i + 1) % n]
            a_in = a[2] >= NEAR_PLANE
            b_in = b[2] >= NEAR_PLANE

            if a_in and b_in:
                clipped.append(b)
            elif a_in and not b_in:
                t = (NEAR_PLANE - a[2]) / (b[2] - a[2])
                clipped.append((a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), NEAR_PLANE))
            elif not a_in and b_in:
                t = (NEAR_PLANE - a[2]) / (b[2] - a[2])
                clipped.append((a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), NEAR_PLANE))
                clipped.append(b)

        if len(clipped) < 3:
            return None
        return [self._project_cam(xr, yu, d) for (xr, yu, d) in clipped]

    def _clip_and_project_line(
        self, p1: tuple[float, float, float], p2: tuple[float, float, float]
    ) -> tuple[tuple[int, int], tuple[int, int]] | None:
        a = self._world_to_cam(*p1)
        b = self._world_to_cam(*p2)
        if a[2] < NEAR_PLANE and b[2] < NEAR_PLANE:
            return None
        if a[2] < NEAR_PLANE:
            t = (NEAR_PLANE - a[2]) / (b[2] - a[2])
            a = (a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), NEAR_PLANE)
        elif b[2] < NEAR_PLANE:
            t = (NEAR_PLANE - a[2]) / (b[2] - a[2])
            b = (a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), NEAR_PLANE)
        return self._project_cam(*a), self._project_cam(*b)

    # ------------------------------------------------------------------
    # 3D Sky, Horizon & Ground Turf
    # ------------------------------------------------------------------
    def _draw_3d_backdrop(self) -> None:
        w, h = self.window_size
        horizon = self._horizon_y()

        # Sky gradient
        self.surface.blit(self._sky_surface, (0, 0))

        # Stars in upper twilight sky
        for ang, sy, alpha in self._stars:
            rel = wrap_angle(ang - self._cam_heading * 0.45)
            if abs(rel) < 1.1 and sy < horizon - 45:
                sx = int(w * 0.5 + rel * 580.0)
                if 0 <= sx < w:
                    self.surface.set_at((sx, sy), (210, 222, 255))

        # Warm glowing sun + soft atmospheric bloom
        sun_angle = wrap_angle(0.95 - self._cam_heading)
        if abs(sun_angle) < 1.35:
            sun_x = int(w * 0.5 + sun_angle * 640.0)
            sun_y = max(32, horizon - 62)
            glow = pygame.Surface((220, 220), pygame.SRCALPHA)
            pygame.draw.circle(glow, (255, 155, 95, 28), (110, 110), 105)
            pygame.draw.circle(glow, (255, 195, 125, 58), (110, 110), 64)
            pygame.draw.circle(glow, (255, 230, 175, 130), (110, 110), 34)
            pygame.draw.circle(glow, (255, 250, 225, 245), (110, 110), 17)
            self.surface.blit(glow, (sun_x - 110, sun_y - 110))

        # Soft sunset clouds drifting with camera heading
        self._cloud_overlay.fill((0, 0, 0, 0))
        for ang, sy, cw, ch in self._clouds:
            rel = wrap_angle(ang - self._cam_heading * 0.6)
            if abs(rel) < 1.35:
                cx = int(w * 0.5 + rel * 620.0)
                pygame.draw.ellipse(self._cloud_overlay, (245, 175, 145, 34), (cx - cw // 2, sy, cw, ch))
                pygame.draw.ellipse(self._cloud_overlay, (255, 200, 165, 26), (cx - cw // 3, sy - ch // 3, int(cw * 0.7), ch))
        self.surface.blit(self._cloud_overlay, (0, 0))

        # Far hazy mountain ridge (parallax 0.35x)
        far_pts = [(0, horizon + 2)]
        phase_far = self._cam_heading * 210.0
        for sx in range(0, w + 24, 24):
            ang = (sx + phase_far) * 0.009
            mh = 38 + 20 * math.sin(ang) + 12 * math.cos(ang * 1.9)
            far_pts.append((sx, int(horizon - max(6, mh))))
        far_pts.append((w, horizon + 2))
        pygame.draw.polygon(self.surface, (52, 54, 86), far_pts)

        # Near mountain silhouette (parallax 0.7x)
        near_pts = [(0, horizon + 2)]
        phase_near = self._cam_heading * 460.0
        for sx in range(0, w + 20, 20):
            ang = (sx + phase_near) * 0.013
            mh = 20 + 14 * math.sin(ang + 1.1) + 9 * math.cos(ang * 2.5)
            near_pts.append((sx, int(horizon - max(4, mh))))
        near_pts.append((w, horizon + 2))
        pygame.draw.polygon(self.surface, (30, 37, 58), near_pts)

        # Ground grass with perspective-depth turf stripes
        pygame.draw.rect(self.surface, (26, 82, 36), (0, horizon, w, h - horizon))
        band_depths = [150.0, 102.0, 68.0, 46.0, 31.0, 21.0, 14.0, 9.0, 5.5]
        for idx in range(len(band_depths) - 1):
            d_far = band_depths[idx]
            d_near = band_depths[idx + 1]
            y_top = int(h * 0.5 - ((d_far * math.sin(CAM_PITCH) - self._cam_height * math.cos(CAM_PITCH)) / d_far) * self._focal)
            y_bot = int(h * 0.5 - ((d_near * math.sin(CAM_PITCH) - self._cam_height * math.cos(CAM_PITCH)) / d_near) * self._focal)
            y_top = max(horizon, min(h, y_top))
            y_bot = max(horizon, min(h, y_bot))
            if y_bot > y_top:
                col = (34, 98, 44) if idx % 2 == 0 else (25, 76, 34)
                pygame.draw.rect(self.surface, col, (0, y_top, w, y_bot - y_top))

        # Subtle warm horizon mist
        haze = pygame.Surface((w, 18), pygame.SRCALPHA)
        haze.fill((225, 165, 130, 48))
        self.surface.blit(haze, (0, horizon - 9))

    # ------------------------------------------------------------------
    # 3D Track, Scenery, Barriers & Checkered Gantry
    # ------------------------------------------------------------------
    def _draw_3d_track_and_scenery(self, track: Track, car, next_checkpoint: int) -> None:
        n = len(track.centerline)
        left = track.left_boundary
        right = track.right_boundary
        normals = track.right_normals
        center = track.centerline

        visible_segs = []
        for i in range(n):
            cx, cy = center[i]
            _, _, depth = self._world_to_cam(float(cx), float(cy), 0.0)
            if -12.0 <= depth <= MAX_DRAW_DIST:
                visible_segs.append((depth, i))
        visible_segs.sort(key=lambda item: item[0], reverse=True)

        # Draw gravel runoff shoulders first so they never poke through asphalt curves
        for _, i in visible_segs:
            j = (i + 1) % n
            sl0 = (float(left[i, 0] - 1.15 * normals[i, 0]), float(left[i, 1] - 1.15 * normals[i, 1]), 0.0)
            sl1 = (float(left[j, 0] - 1.15 * normals[j, 0]), float(left[j, 1] - 1.15 * normals[j, 1]), 0.0)
            sr0 = (float(right[i, 0] + 1.15 * normals[i, 0]), float(right[i, 1] + 1.15 * normals[i, 1]), 0.0)
            sr1 = (float(right[j, 0] + 1.15 * normals[j, 0]), float(right[j, 1] + 1.15 * normals[j, 1]), 0.0)
            shoulder_poly = self._clip_and_project_poly([sl0, sl1, sr1, sr0])
            if shoulder_poly:
                shoulder_col = (88, 84, 76) if i % 2 == 0 else (76, 72, 65)
                pygame.draw.polygon(self.surface, shoulder_col, shoulder_poly)

        # Unified depth-sorted draw list for road quads, curbs, markings, skids, barriers, and scenery
        draw_items = []
        for _, i in visible_segs:
            j = (i + 1) % n
            mid_x = 0.5 * float(center[i, 0] + center[j, 0])
            mid_y = 0.5 * float(center[i, 1] + center[j, 1])
            _, _, seg_depth = self._world_to_cam(mid_x, mid_y, 0.0)
            draw_items.append((seg_depth + 0.05, "road", i))

            if i % 2 == 0:
                j2 = (i + 2) % n
                for side_pts, normal_sign in ((left, -1.0), (right, 1.0)):
                    bx0 = float(side_pts[i, 0] + normal_sign * 1.2 * normals[i, 0])
                    by0 = float(side_pts[i, 1] + normal_sign * 1.2 * normals[i, 1])
                    bx1 = float(side_pts[j2, 0] + normal_sign * 1.2 * normals[j2, 0])
                    by1 = float(side_pts[j2, 1] + normal_sign * 1.2 * normals[j2, 1])
                    _, _, d = self._world_to_cam(0.5 * (bx0 + bx1), 0.5 * (by0 + by1), 0.4)
                    if d > NEAR_PLANE:
                        draw_items.append((d, "barrier", (bx0, by0, bx1, by1, bool(self._curb_flags[i]), i)))

        for tx, ty, rad, col in self._trees:
            _, _, d = self._world_to_cam(tx, ty, 1.0)
            if NEAR_PLANE < d <= MAX_DRAW_DIST:
                draw_items.append((d, "tree", (tx, ty, rad, col)))

        for px, py, nx, ny in self._posts:
            _, _, d = self._world_to_cam(px, py, 3.0)
            if NEAR_PLANE < d <= MAX_DRAW_DIST:
                draw_items.append((d, "pole", (px, py, nx, ny)))

        for cx, cy, nx, ny, turn_dir in self._chevrons:
            _, _, d = self._world_to_cam(cx, cy, 1.2)
            if 5.0 < d <= 120.0:
                draw_items.append((d, "chevron", (cx, cy, nx, ny, turn_dir)))

        for gs_start, gs_end, gs_nrm in self._grandstands:
            mid = 0.5 * (gs_start + gs_end)
            _, _, d = self._world_to_cam(float(mid[0]), float(mid[1]), 2.5)
            if NEAR_PLANE < d <= MAX_DRAW_DIST:
                draw_items.append((d, "grandstand", (gs_start, gs_end, gs_nrm)))

        gantry_idx = min(6, n - 1)
        _, _, d_gantry = self._world_to_cam(float(center[gantry_idx, 0]), float(center[gantry_idx, 1]), 3.5)
        if 9.0 <= d_gantry <= MAX_DRAW_DIST:
            draw_items.append((d_gantry, "gantry", (left[gantry_idx], right[gantry_idx], normals[gantry_idx])))

        for x1, y1, x2, y2 in self._skid_marks:
            _, _, d_skid = self._world_to_cam(0.5 * (x1 + x2), 0.5 * (y1 + y2), 0.02)
            if NEAR_PLANE < d_skid <= MAX_DRAW_DIST:
                draw_items.append((d_skid - 0.01, "skid", (x1, y1, x2, y2)))

        cp_idx = track.checkpoint_indices[next_checkpoint]
        cpx, cpy = float(center[cp_idx, 0]), float(center[cp_idx, 1])
        _, _, d_cp = self._world_to_cam(cpx, cpy, 0.20)
        if NEAR_PLANE < d_cp <= MAX_DRAW_DIST:
            draw_items.append((d_cp - 0.02, "checkpoint", (cpx, cpy)))

        draw_items.sort(key=lambda item: item[0], reverse=True)

        for depth, kind, data in draw_items:
            if kind == "road":
                i = data
                j = (i + 1) % n
                l0 = (float(left[i, 0]), float(left[i, 1]), 0.0)
                l1 = (float(left[j, 0]), float(left[j, 1]), 0.0)
                r0 = (float(right[i, 0]), float(right[i, 1]), 0.0)
                r1 = (float(right[j, 0]), float(right[j, 1]), 0.0)

                road_poly = self._clip_and_project_poly([l0, l1, r1, r0])
                if road_poly:
                    asphalt_col = (56, 60, 68) if i % 2 == 0 else (48, 52, 59)
                    pygame.draw.polygon(self.surface, asphalt_col, road_poly)

                # Subtle racing groove rubber wear tracks along both sides of centerline
                for g_off in (-1.6, 1.6):
                    g0 = (float(center[i, 0] + g_off * normals[i, 0]), float(center[i, 1] + g_off * normals[i, 1]), 0.005)
                    g1 = (float(center[j, 0] + g_off * normals[j, 0]), float(center[j, 1] + g_off * normals[j, 1]), 0.005)
                    g_seg = self._clip_and_project_line(g0, g1)
                    if g_seg:
                        w_px = max(2, int(28 / max(depth, 5.0)))
                        pygame.draw.line(self.surface, (40, 43, 50), g_seg[0], g_seg[1], w_px)

                # FIA Red-and-White curbs on turns
                if bool(self._curb_flags[i]):
                    curb_col = (224, 42, 42) if i % 2 == 0 else (244, 244, 246)
                    cl0 = (float(left[i, 0] - 0.58 * normals[i, 0]), float(left[i, 1] - 0.58 * normals[i, 1]), 0.02)
                    cl1 = (float(left[j, 0] - 0.58 * normals[j, 0]), float(left[j, 1] - 0.58 * normals[j, 1]), 0.02)
                    curb_l = self._clip_and_project_poly([cl0, cl1, l1, l0])
                    if curb_l:
                        pygame.draw.polygon(self.surface, curb_col, curb_l)

                    cr0 = (float(right[i, 0] + 0.58 * normals[i, 0]), float(right[i, 1] + 0.58 * normals[i, 1]), 0.02)
                    cr1 = (float(right[j, 0] + 0.58 * normals[j, 0]), float(right[j, 1] + 0.58 * normals[j, 1]), 0.02)
                    curb_r = self._clip_and_project_poly([r0, r1, cr1, cr0])
                    if curb_r:
                        pygame.draw.polygon(self.surface, curb_col, curb_r)

                # Crisp white borders & dashed centerline
                for edge_a, edge_b in ((l0, l1), (r0, r1)):
                    seg = self._clip_and_project_line(edge_a, edge_b)
                    if seg:
                        pygame.draw.line(self.surface, (238, 242, 246), seg[0], seg[1], 2)

                if i % 2 == 0:
                    c0 = (float(center[i, 0]), float(center[i, 1]), 0.01)
                    c1 = (float(center[j, 0]), float(center[j, 1]), 0.01)
                    c_seg = self._clip_and_project_line(c0, c1)
                    if c_seg:
                        pygame.draw.line(self.surface, (220, 198, 112), c_seg[0], c_seg[1], 2)

                # Checkered start/finish line
                if i == 0:
                    num_checks = 10
                    for k in range(num_checks):
                        u0 = k / num_checks
                        u1 = (k + 1) / num_checks
                        p00 = (float(left[0, 0] + u0 * (right[0, 0] - left[0, 0])), float(left[0, 1] + u0 * (right[0, 1] - left[0, 1])), 0.02)
                        p01 = (float(left[0, 0] + u1 * (right[0, 0] - left[0, 0])), float(left[0, 1] + u1 * (right[0, 1] - left[0, 1])), 0.02)
                        p10 = (float(left[1, 0] + u0 * (right[1, 0] - left[1, 0])), float(left[1, 1] + u0 * (right[1, 1] - left[1, 1])), 0.02)
                        p11 = (float(left[1, 0] + u1 * (right[1, 0] - left[1, 0])), float(left[1, 1] + u1 * (right[1, 1] - left[1, 1])), 0.02)
                        chk = self._clip_and_project_poly([p00, p10, p11, p01])
                        if chk:
                            col = (245, 245, 248) if k % 2 == 0 else (24, 24, 30)
                            pygame.draw.polygon(self.surface, col, chk)

            elif kind == "barrier":
                bx0, by0, bx1, by1, is_curb, seg_idx = data
                wall = self._clip_and_project_poly([
                    (bx0, by0, 0.0), (bx1, by1, 0.0), (bx1, by1, 0.78), (bx0, by0, 0.78)
                ])
                if wall:
                    if is_curb:
                        col = (205, 44, 44) if (seg_idx // 2) % 2 == 0 else (238, 238, 242)
                    else:
                        col = (146, 154, 168) if (seg_idx // 2) % 2 == 0 else (122, 130, 144)
                    pygame.draw.polygon(self.surface, col, wall)
                    pygame.draw.polygon(self.surface, (58, 64, 74), wall, 1)

            elif kind == "chevron":
                cx, cy, nx, ny, turn_dir = data
                b_pt = self._project_world_point(cx, cy, 0.0)
                t_pt = self._project_world_point(cx, cy, 1.65)
                if b_pt and t_pt:
                    pygame.draw.line(self.surface, (90, 96, 108), b_pt, t_pt, 2)
                    board = self._clip_and_project_poly([
                        (cx - ny * 0.75, cy + nx * 0.75, 0.9),
                        (cx + ny * 0.75, cy - nx * 0.75, 0.9),
                        (cx + ny * 0.75, cy - nx * 0.75, 1.7),
                        (cx - ny * 0.75, cy + nx * 0.75, 1.7),
                    ])
                    if board:
                        pygame.draw.polygon(self.surface, (28, 30, 36), board)
                        pygame.draw.polygon(self.surface, (250, 200, 35), board, 2)
                        # Draw bright directional chevron mark inside the sign
                        xs = [p[0] for p in board]
                        ys = [p[1] for p in board]
                        mx = int(sum(xs) / 4)
                        my = int(sum(ys) / 4)
                        hw = max(2, int((max(xs) - min(xs)) * 0.25))
                        hh = max(2, int((max(ys) - min(ys)) * 0.28))
                        if hw >= 3:
                            tip_x = mx + hw * turn_dir
                            base_x = mx - hw * turn_dir
                            pygame.draw.lines(self.surface, (255, 210, 40), False, [(base_x, my - hh), (tip_x, my), (base_x, my + hh)], 2)

            elif kind == "grandstand":
                gs_start, gs_end, gs_nrm = data
                s0 = (float(gs_start[0]), float(gs_start[1]))
                s1 = (float(gs_end[0]), float(gs_end[1]))
                b0 = (s0[0] + 7.5 * float(gs_nrm[0]), s0[1] + 7.5 * float(gs_nrm[1]))
                b1 = (s1[0] + 7.5 * float(gs_nrm[0]), s1[1] + 7.5 * float(gs_nrm[1]))
                # Front concrete wall + side walls + tiered bleachers + canopy roof
                front = self._clip_and_project_poly([(*s0, 0.0), (*s1, 0.0), (*s1, 1.2), (*s0, 1.2)])
                side_near = self._clip_and_project_poly([(*s0, 0.0), (*b0, 0.0), (*b0, 3.8), (*s0, 1.2)])
                side_far = self._clip_and_project_poly([(*s1, 0.0), (*b1, 0.0), (*b1, 3.8), (*s1, 1.2)])
                stands = self._clip_and_project_poly([(*s0, 1.2), (*s1, 1.2), (*b1, 3.8), (*b0, 3.8)])
                roof_front = self._clip_and_project_poly([(*s0, 4.2), (*s1, 4.2), (*s1, 4.8), (*s0, 4.8)])
                for poly, fill, edge in (
                    (side_far, (48, 54, 68), (85, 95, 115)),
                    (side_near, (56, 62, 78), (95, 105, 125)),
                    (front, (145, 152, 165), (90, 96, 108)),
                    (stands, (66, 74, 92), (115, 125, 145)),
                    (roof_front, (215, 50, 50), (242, 242, 248)),
                ):
                    if poly:
                        pygame.draw.polygon(self.surface, fill, poly)
                        pygame.draw.polygon(self.surface, edge, poly, 1)
                for px, py, z_bot in ((s0[0], s0[1], 1.2), (s1[0], s1[1], 1.2), (b0[0], b0[1], 3.8), (b1[0], b1[1], 3.8)):
                    p_b = self._project_world_point(px, py, z_bot)
                    p_t = self._project_world_point(px, py, 4.5)
                    if p_b and p_t:
                        pygame.draw.line(self.surface, (195, 205, 220), p_b, p_t, 3)

            elif kind == "tree":
                tx, ty, rad, col = data
                base = self._project_world_point(tx, ty, 0.0)
                if base:
                    scale_px = max(3, int((rad / max(depth, 1.0)) * self._focal))
                    # Ground shadow
                    pygame.draw.ellipse(self.surface, (18, 54, 24), (base[0] - scale_px, base[1] - scale_px // 4, scale_px * 2, max(2, scale_px // 2)))
                    trunk_top = self._project_world_point(tx, ty, rad * 1.1)
                    top = self._project_world_point(tx, ty, rad * 2.5)
                    if trunk_top and top:
                        pygame.draw.line(self.surface, (78, 52, 34), base, trunk_top, max(2, scale_px // 3))
                        cy = int(0.62 * top[1] + 0.38 * base[1])
                        dark = (max(0, col[0] - 10), max(0, col[1] - 18), max(0, col[2] - 8))
                        bright = (min(255, col[0] + 28), min(255, col[1] + 32), min(255, col[2] + 18))
                        pygame.draw.circle(self.surface, dark, (top[0] + scale_px // 5, cy + scale_px // 6), int(scale_px * 0.92))
                        pygame.draw.circle(self.surface, col, (top[0], cy), scale_px)
                        pygame.draw.circle(self.surface, bright, (top[0] - scale_px // 4, cy - scale_px // 4), max(1, int(scale_px * 0.56)))

            elif kind == "pole":
                px, py, nx, ny = data
                base = self._project_world_point(px, py, 0.0)
                top = self._project_world_point(px, py, 7.6)
                arm = self._project_world_point(px - nx * 2.3, py - ny * 2.3, 7.3)
                if base and top:
                    pygame.draw.line(self.surface, (165, 175, 190), base, top, 2)
                    if arm:
                        pygame.draw.line(self.surface, (185, 195, 210), top, arm, 2)
                        lamp_r = max(2, int(24 / max(depth, 4.0)))
                        pygame.draw.circle(self.surface, (255, 245, 200), arm, lamp_r)
                        # Soft warm floodlight halo
                        if depth < 90.0:
                            halo = pygame.Surface((lamp_r * 6, lamp_r * 6), pygame.SRCALPHA)
                            pygame.draw.circle(halo, (255, 235, 170, 55), (lamp_r * 3, lamp_r * 3), lamp_r * 3)
                            self.surface.blit(halo, (arm[0] - lamp_r * 3, arm[1] - lamp_r * 3))

            elif kind == "gantry":
                l_pt, r_pt, nrm = data
                lx, ly = float(l_pt[0] - 0.8 * nrm[0]), float(l_pt[1] - 0.8 * nrm[1])
                rx, ry = float(r_pt[0] + 0.8 * nrm[0]), float(r_pt[1] + 0.8 * nrm[1])
                for px, py in ((lx, ly), (rx, ry)):
                    b = self._project_world_point(px, py, 0.0)
                    t = self._project_world_point(px, py, 6.0)
                    if b and t:
                        pygame.draw.line(self.surface, (215, 220, 230), b, t, 5)
                banner = self._clip_and_project_poly([
                    (lx, ly, 4.4), (rx, ry, 4.4), (rx, ry, 6.0), (lx, ly, 6.0)
                ])
                if banner:
                    pygame.draw.polygon(self.surface, (20, 26, 40), banner)
                    pygame.draw.polygon(self.surface, (238, 65, 55), banner, 2)
                    mid_x = int(sum(p[0] for p in banner) / len(banner))
                    mid_y = int(sum(p[1] for p in banner) / len(banner))
                    span_px = max(p[0] for p in banner) - min(p[0] for p in banner)
                    if span_px > 180:
                        lbl = self.font_md.render("NEUROPILOT GP", True, (245, 248, 255))
                        self.surface.blit(lbl, (mid_x - lbl.get_width() // 2, mid_y - 16))
                    for k in range(-2, 3):
                        pygame.draw.circle(self.surface, (70, 248, 115), (mid_x + k * 12, mid_y + 10), 3)

            elif kind == "skid":
                x1, y1, x2, y2 = data
                seg = self._clip_and_project_line((x1, y1, 0.02), (x2, y2, 0.02))
                if seg:
                    pygame.draw.line(self.surface, (20, 20, 24), seg[0], seg[1], 3)

            elif kind == "checkpoint":
                cpx, cpy = data
                cp_pt = self._project_world_point(cpx, cpy, 0.22)
                if cp_pt:
                    pygame.draw.circle(self.surface, (255, 210, 45), cp_pt, 6)
                    pygame.draw.circle(self.surface, (255, 255, 195), cp_pt, 3)

        # Draw headlights + LiDAR + car shadow in one shared overlay blit for high FPS
        self._overlay.fill((0, 0, 0, 0))
        for lamp_r in (-0.52, 0.52):
            hl_poly = self._clip_and_project_poly([
                self._car_local_to_world(car, 2.05, lamp_r - 0.16, 0.03),
                self._car_local_to_world(car, 17.0, lamp_r - 2.3, 0.03),
                self._car_local_to_world(car, 17.0, lamp_r + 2.3, 0.03),
                self._car_local_to_world(car, 2.05, lamp_r + 0.16, 0.03),
            ])
            if hl_poly:
                pygame.draw.polygon(self._overlay, (255, 244, 200, 18), hl_poly)

    # ------------------------------------------------------------------
    # LiDAR Overlay & High-Detail 3D Race Car
    # ------------------------------------------------------------------
    def _draw_3d_lidar(self, car, sensors: SensorReading | None) -> None:
        if self.show_lidar and sensors is not None:
            overlay = self._overlay
            origin_world = self._car_local_to_world(car, 1.85, 0.0, 0.25)
            origin_px = self._project_world_point(*origin_world)
            hit_screen_pts = []

            for dist, angle_offset in zip(sensors.rays, RAY_ANGLES_RAD):
                ray_angle = car.heading + angle_offset
                vis_dist = min(float(dist), 45.0)
                hx = car.x + vis_dist * math.cos(ray_angle)
                hy = car.y + vis_dist * math.sin(ray_angle)
                hit_px = self._project_world_point(hx, hy, 0.20)
                if hit_px:
                    hit_screen_pts.append((hit_px, float(dist)))

                if origin_px and hit_px:
                    line_seg = self._clip_and_project_line(origin_world, (hx, hy, 0.20))
                    if line_seg:
                        pygame.draw.line(overlay, (80, 225, 255, 130), line_seg[0], line_seg[1], 2)

            if origin_px and len(hit_screen_pts) >= 2:
                fan = [origin_px] + [p for (p, _) in hit_screen_pts]
                pygame.draw.polygon(overlay, (70, 210, 255, 30), fan)

            for hit_px, dist in hit_screen_pts:
                if dist < 10.0:
                    col = (255, 70, 70, 235)
                elif dist < 20.0:
                    col = (255, 195, 55, 235)
                else:
                    col = (90, 245, 160, 215)
                pygame.draw.circle(overlay, col, hit_px, 4)

        # Draw car ground shadow into the same overlay before blitting once
        for pad_f, pad_r, alpha in ((2.35, 1.08, 65), (2.15, 0.92, 95)):
            sh_poly = self._clip_and_project_poly([
                self._car_local_to_world(car, -pad_f, -pad_r, 0.02),
                self._car_local_to_world(car, pad_f, -pad_r, 0.02),
                self._car_local_to_world(car, pad_f, pad_r, 0.02),
                self._car_local_to_world(car, -pad_f, pad_r, 0.02),
            ])
            if sh_poly:
                pygame.draw.polygon(self._overlay, (0, 0, 0, alpha), sh_poly)

        self.surface.blit(self._overlay, (0, 0))

    def _car_local_to_world(self, car, local_fwd: float, local_right: float, z: float) -> tuple[float, float, float]:
        cos_h = math.cos(car.heading)
        sin_h = math.sin(car.heading)
        wx = car.x + local_fwd * cos_h - local_right * sin_h
        wy = car.y + local_fwd * sin_h + local_right * cos_h
        return wx, wy, z

    def _draw_3d_box(
        self,
        car,
        f_min: float,
        f_max: float,
        r_min: float,
        r_max: float,
        z_min: float,
        z_max: float,
        top_col: tuple[int, int, int],
        side_col: tuple[int, int, int],
        rear_col: tuple[int, int, int],
        yaw_offset: float = 0.0,
        pivot: tuple[float, float] = (0.0, 0.0),
    ) -> None:
        c_y = math.cos(yaw_offset)
        s_y = math.sin(yaw_offset)
        pf, pr = pivot

        def corner(lf: float, lr: float, lz: float) -> tuple[float, float, float]:
            if yaw_offset != 0.0:
                df, dr = lf - pf, lr - pr
                lf = pf + df * c_y - dr * s_y
                lr = pr + df * s_y + dr * c_y
            return self._car_local_to_world(car, lf, lr, lz)

        faces = [
            ([corner(f_min, r_min, z_min), corner(f_max, r_min, z_min), corner(f_max, r_min, z_max), corner(f_min, r_min, z_max)], side_col),
            ([corner(f_min, r_max, z_min), corner(f_max, r_max, z_min), corner(f_max, r_max, z_max), corner(f_min, r_max, z_max)], side_col),
            ([corner(f_min, r_min, z_max), corner(f_max, r_min, z_max), corner(f_max, r_max, z_max), corner(f_min, r_max, z_max)], top_col),
            ([corner(f_min, r_min, z_min), corner(f_min, r_max, z_min), corner(f_min, r_max, z_max), corner(f_min, r_min, z_max)], rear_col),
        ]

        ordered = sorted(
            ((sum(self._world_to_cam(*p)[2] for p in pts) / 4.0, pts, col) for pts, col in faces),
            key=lambda item: item[0],
            reverse=True,
        )
        for _, pts, col in ordered:
            poly = self._clip_and_project_poly(pts)
            if poly:
                pygame.draw.polygon(self.surface, col, poly)
                pygame.draw.polygon(self.surface, (18, 22, 32), poly, 1)

    def _draw_3d_car(self, car, action: PhysicalAction) -> None:
        """Render a sculpted GT/F1 car with metallic alloy hubs, sidepods, cockpit, spoiler, and lights."""
        # 1. Four wheels with steering front axle + bright alloy rim center
        for wf, wr, is_front in ((1.36, -0.90, True), (1.36, 0.90, True), (-1.36, -0.92, False), (-1.36, 0.92, False)):
            yaw = car.steer_angle if is_front else 0.0
            self._draw_3d_box(
                car, wf - 0.35, wf + 0.35, wr - 0.17, wr + 0.17, 0.02, 0.56,
                top_col=(36, 38, 44), side_col=(24, 26, 32), rear_col=(20, 22, 26),
                yaw_offset=yaw, pivot=(wf, wr),
            )
            # Alloy hubcap dot on outer side when visible
            hub_r = wr - 0.18 if wr < 0 else wr + 0.18
            hub = self._project_world_point(*self._car_local_to_world(car, wf, hub_r, 0.29))
            if hub:
                pygame.draw.circle(self.surface, (175, 185, 200), hub, 4)

        # 3. Carbon front splitter + rear diffuser skirt
        self._draw_3d_box(
            car, -2.14, 2.22, -0.84, 0.84, 0.08, 0.18,
            top_col=(28, 32, 40), side_col=(20, 24, 30), rear_col=(18, 20, 26),
        )

        # 4. Sculpted lower sidepods + main racing fuselage
        for sr_min, sr_max in ((-0.82, -0.58), (0.58, 0.82)):
            self._draw_3d_box(
                car, -1.65, 1.05, sr_min, sr_max, 0.18, 0.54,
                top_col=(30, 108, 215), side_col=(22, 82, 175), rear_col=(20, 24, 34),
            )
        self._draw_3d_box(
            car, -2.05, 1.98, -0.62, 0.62, 0.18, 0.66,
            top_col=(42, 138, 250), side_col=(26, 98, 205), rear_col=(24, 28, 38),
        )

        # Twin racing stripe + cyan pinstripe
        for r_w, col in ((0.18, (240, 246, 255)), (0.06, (85, 215, 255))):
            stripe = self._clip_and_project_poly([
                self._car_local_to_world(car, -1.96, -r_w, 0.67),
                self._car_local_to_world(car, 1.92, -r_w * 0.7, 0.67),
                self._car_local_to_world(car, 1.92, r_w * 0.7, 0.67),
                self._car_local_to_world(car, -1.96, r_w, 0.67),
            ])
            if stripe:
                pygame.draw.polygon(self.surface, col, stripe)

        # 5. Sloped cockpit canopy + rear glass highlight
        self._draw_3d_box(
            car, -0.82, 0.55, -0.44, 0.44, 0.66, 1.04,
            top_col=(34, 44, 64), side_col=(20, 28, 42), rear_col=(26, 34, 50),
        )
        glass = self._clip_and_project_poly([
            self._car_local_to_world(car, -0.83, -0.34, 0.72),
            self._car_local_to_world(car, -0.83, 0.34, 0.72),
            self._car_local_to_world(car, -0.83, 0.28, 0.96),
            self._car_local_to_world(car, -0.83, -0.28, 0.96),
        ])
        if glass:
            pygame.draw.polygon(self.surface, (55, 80, 118), glass)

        # 6. Rear wing pillars + wide GT carbon spoiler with red endplates
        for sr in (-0.50, 0.50):
            self._draw_3d_box(
                car, -1.92, -1.72, sr - 0.04, sr + 0.04, 0.66, 1.08,
                top_col=(40, 44, 52), side_col=(30, 34, 42), rear_col=(25, 28, 35),
            )
        self._draw_3d_box(
            car, -2.10, -1.62, -0.96, 0.96, 1.05, 1.15,
            top_col=(24, 28, 36), side_col=(238, 52, 52), rear_col=(28, 32, 42),
        )

        # 7. Tail lamps, blinking center F1 ERS rain light, and dynamic brake glow
        braking = action.brake > 0.05
        light_col = (255, 50, 50) if braking else (175, 28, 28)
        for lr_min, lr_max in ((-0.58, -0.32), (0.32, 0.58)):
            lamp = self._clip_and_project_poly([
                self._car_local_to_world(car, -2.07, lr_min, 0.38),
                self._car_local_to_world(car, -2.07, lr_max, 0.38),
                self._car_local_to_world(car, -2.07, lr_max, 0.49),
                self._car_local_to_world(car, -2.07, lr_min, 0.49),
            ])
            if lamp:
                pygame.draw.polygon(self.surface, light_col, lamp)
                if braking:
                    cx = int(sum(p[0] for p in lamp) / len(lamp))
                    cy = int(sum(p[1] for p in lamp) / len(lamp))
                    glow = pygame.Surface((48, 48), pygame.SRCALPHA)
                    pygame.draw.circle(glow, (255, 45, 45, 135), (24, 24), 22)
                    self.surface.blit(glow, (cx - 24, cy - 24))

        # Center F1 rain / ERS strobe LED
        rain_pt = self._project_world_point(*self._car_local_to_world(car, -2.14, 0.0, 0.24))
        if rain_pt:
            if braking or (self._frame_tick // 8) % 2 == 0:
                pygame.draw.circle(self.surface, (255, 65, 55), rain_pt, 4)
            else:
                pygame.draw.circle(self.surface, (110, 25, 25), rain_pt, 3)

        # Twin exhaust flames when accelerating hard
        if action.throttle > 0.72 and car.velocity > 6.0:
            flicker = 4 + (self._frame_tick % 3)
            for er in (-0.20, 0.20):
                ex = self._project_world_point(*self._car_local_to_world(car, -2.16, er, 0.16))
                if ex:
                    pygame.draw.circle(self.surface, (255, 155, 45), ex, flicker)
                    pygame.draw.circle(self.surface, (170, 230, 255), ex, max(2, flicker - 2))

        # Peripheral speed-lines when moving > 20 m/s
        if car.velocity > 20.0:
            w, h = self.window_size
            for k in range(10):
                ang = (k * 0.63 + self._frame_tick * 0.08) % (2 * math.pi)
                r0 = 430 + (k * 23) % 90
                r1 = r0 + 75
                x0, y0 = int(w * 0.5 + r0 * math.cos(ang)), int(h * 0.5 + r0 * math.sin(ang) * 0.65)
                x1, y1 = int(w * 0.5 + r1 * math.cos(ang)), int(h * 0.5 + r1 * math.sin(ang) * 0.65)
                pygame.draw.line(self.surface, (180, 200, 225), (x0, y0), (x1, y1), 1)

    # ------------------------------------------------------------------
    # 2.5D Top-Down View (Optional Toggle via [V])
    # ------------------------------------------------------------------
    def _world_to_topdown(self, wx: float, wy: float, car) -> tuple[int, int]:
        w, h = self.window_size
        scale = 11.0
        return int(w * 0.5 + (wx - car.x) * scale), int(h * 0.5 + (wy - car.y) * scale)

    def _draw_2d_topdown(self, car, track: Track, sensors: SensorReading | None, action: PhysicalAction, next_checkpoint: int) -> None:
        w, h = self.window_size
        self.surface.fill((28, 86, 38))

        left_pts = [self._world_to_topdown(float(x), float(y), car) for x, y in track.left_boundary]
        right_pts = [self._world_to_topdown(float(x), float(y), car) for x, y in track.right_boundary]
        n_pts = len(left_pts)
        for i in range(n_pts):
            j = (i + 1) % n_pts
            col = (54, 57, 64) if i % 2 == 0 else (49, 52, 59)
            pygame.draw.polygon(self.surface, col, [left_pts[i], left_pts[j], right_pts[j], right_pts[i]])
            if self._curb_flags[i]:
                curb_col = (224, 42, 42) if i % 2 == 0 else (244, 244, 246)
                pygame.draw.line(self.surface, curb_col, left_pts[i], left_pts[j], 5)
                pygame.draw.line(self.surface, curb_col, right_pts[i], right_pts[j], 5)

        pygame.draw.lines(self.surface, (235, 238, 242), True, left_pts, 2)
        pygame.draw.lines(self.surface, (235, 238, 242), True, right_pts, 2)
        center_pts = [self._world_to_topdown(float(x), float(y), car) for x, y in track.centerline]
        for i in range(0, n_pts, 2):
            pygame.draw.line(self.surface, (215, 195, 110), center_pts[i], center_pts[(i + 1) % n_pts], 2)

        # Trees around circuit in top-down mode
        for tx, ty, rad, col in self._trees:
            tp = self._world_to_topdown(tx, ty, car)
            if -50 <= tp[0] <= w + 50 and -50 <= tp[1] <= h + 50:
                r_px = max(8, int(rad * 8.0))
                pygame.draw.circle(self.surface, (18, 56, 24), (tp[0] + 4, tp[1] + 5), r_px)
                pygame.draw.circle(self.surface, col, tp, r_px)
                pygame.draw.circle(self.surface, (min(255, col[0] + 24), min(255, col[1] + 28), min(255, col[2] + 18)), (tp[0] - r_px // 4, tp[1] - r_px // 4), r_px // 2)

        pygame.draw.line(self.surface, (80, 235, 115), left_pts[0], right_pts[0], 5)
        cp_idx = track.checkpoint_indices[next_checkpoint]
        pygame.draw.circle(self.surface, (255, 210, 45), center_pts[cp_idx], 6)

        for x1, y1, x2, y2 in self._skid_marks:
            pygame.draw.line(self.surface, (22, 22, 26), self._world_to_topdown(x1, y1, car), self._world_to_topdown(x2, y2, car), 2)

        if self.show_lidar and sensors is not None:
            overlay = self._overlay
            overlay.fill((0, 0, 0, 0))
            c_px = self._world_to_topdown(car.x, car.y, car)
            hit_pts = []
            for dist, angle_offset in zip(sensors.rays, RAY_ANGLES_RAD):
                ra = car.heading + angle_offset
                hx = car.x + float(dist) * math.cos(ra)
                hy = car.y + float(dist) * math.sin(ra)
                hp = self._world_to_topdown(hx, hy, car)
                hit_pts.append(hp)
                pygame.draw.line(overlay, (80, 225, 255, 140), c_px, hp, 2)
            pygame.draw.polygon(overlay, (70, 210, 255, 36), [c_px] + hit_pts)
            for hp in hit_pts:
                pygame.draw.circle(overlay, (255, 90, 90, 230), hp, 4)
            self.surface.blit(overlay, (0, 0))

        shadow = [self._world_to_topdown(*self._car_local_to_world(car, lf, lr, 0.0)[:2], car) for lf, lr in ((-2.1, -0.95), (2.1, -0.95), (2.1, 0.95), (-2.1, 0.95))]
        pygame.draw.polygon(self.surface, (24, 28, 34), [(p[0] + 4, p[1] + 5) for p in shadow])

        body = [self._world_to_topdown(cx, cy, car) for cx, cy in car.get_corners()]
        pygame.draw.polygon(self.surface, (38, 128, 245), body)
        pygame.draw.polygon(self.surface, (240, 245, 255), body, 2)
        nose = self._world_to_topdown(*self._car_local_to_world(car, 1.6, 0.0, 0.0)[:2], car)
        pygame.draw.circle(self.surface, (255, 230, 80), nose, 4)
        if action.brake > 0.05:
            tail_l = self._world_to_topdown(*self._car_local_to_world(car, -2.0, -0.55, 0.0)[:2], car)
            tail_r = self._world_to_topdown(*self._car_local_to_world(car, -2.0, 0.55, 0.0)[:2], car)
            pygame.draw.circle(self.surface, (255, 50, 50), tail_l, 4)
            pygame.draw.circle(self.surface, (255, 50, 50), tail_r, 4)

    # ------------------------------------------------------------------
    # Broadcast Telemetry HUD & Minimap
    # ------------------------------------------------------------------
    def _draw_hud(
        self,
        car,
        track: Track,
        sensors: SensorReading | None,
        action: PhysicalAction,
        checkpoints_passed: int,
        step_count: int,
        lap_distance: float,
    ) -> None:
        w, h = self.window_size

        # 1. Top-Left Telemetry Card
        card = pygame.Surface((285, 138), pygame.SRCALPHA)
        pygame.draw.rect(card, (10, 14, 22, 190), (0, 0, 285, 138), border_radius=14)
        pygame.draw.rect(card, (75, 100, 135, 155), (0, 0, 285, 138), width=2, border_radius=14)
        self.surface.blit(card, (16, 16))

        progress = float(np.clip(lap_distance / max(track.total_length, 1.0), 0.0, 1.0))
        self.surface.blit(self.font_md.render(f"TRACK #{track.seed}   LAP {progress * 100:4.0f}%", True, (242, 247, 255)), (30, 26))
        pygame.draw.rect(self.surface, (42, 52, 70), (30, 52, 255, 8), border_radius=4)
        pygame.draw.rect(self.surface, (55, 220, 135), (30, 52, int(255 * progress), 8), border_radius=4)

        cp_txt = f"Checkpoints: {checkpoints_passed}/{track.num_checkpoints}   Step: {step_count}/{MAX_EPISODE_STEPS}"
        self.surface.blit(self.font_sm.render(cp_txt, True, (195, 212, 232)), (30, 68))

        if sensors is not None:
            fwd_min_ray = float(np.min(sensors.rays[2:5]))
            min_ray = float(np.min(sensors.rays))
            ray_col = (255, 90, 90) if (fwd_min_ray < 12.0 or min_ray < 2.5) else (175, 225, 255)
            s_txt = f"Offset: {sensors.lateralOffset:+4.2f}m   FwdRay: {sensors.rays[3]:4.1f}m"
            self.surface.blit(self.font_sm.render(s_txt, True, ray_col), (30, 90))

        hint = f"[V] View: {self.camera_mode.upper()}   [L] LiDAR: {'ON' if self.show_lidar else 'OFF'}"
        self.surface.blit(self.font_sm.render(hint, True, (145, 178, 220)), (30, 114))

        # 2. Top-Right Full-Circuit Minimap
        if self._minimap_surface is not None:
            mx, my = w - 202, 16
            self.surface.blit(self._minimap_surface, (mx, my))
            cx_off, cy_off, scale, min_x, min_y = self._minimap_offset
            car_mx = int(mx + cx_off + (car.x - min_x) * scale)
            car_my = int(my + cy_off + (car.y - min_y) * scale)
            dir_mx = int(car_mx + 9 * math.cos(car.heading))
            dir_my = int(car_my + 9 * math.sin(car.heading))
            pygame.draw.line(self.surface, (255, 230, 90), (car_mx, car_my), (dir_mx, dir_my), 2)
            pygame.draw.circle(self.surface, (45, 165, 255), (car_mx, car_my), 5)
            pygame.draw.circle(self.surface, (255, 255, 255), (car_mx, car_my), 5, 1)

        # 3. Bottom-Right Digital F1 Dash (Speed, Gear, RPM Shift LEDs, THR/BRK Bars)
        dw, dh = 274, 142
        dx, dy = w - dw - 16, h - dh - 16
        dash = pygame.Surface((dw, dh), pygame.SRCALPHA)
        pygame.draw.rect(dash, (10, 14, 22, 195), (0, 0, dw, dh), border_radius=14)
        pygame.draw.rect(dash, (75, 100, 135, 165), (0, 0, dw, dh), width=2, border_radius=14)
        self.surface.blit(dash, (dx, dy))

        kmh = car.velocity * 3.6
        speed_frac = float(np.clip(car.velocity / V_MAX, 0.0, 1.0))
        gear = "N" if car.velocity < 0.3 else str(min(6, 1 + int(speed_frac * 5.6)))
        rpm_frac = (speed_frac * 5.6) % 1.0 if car.velocity >= 0.3 else 0.0
        if gear == "6":
            rpm_frac = min(1.0, max(0.3, (speed_frac - 0.85) / 0.15))

        # Top F1 Shift LED bar (10 LEDs)
        for led_i in range(10):
            lx = dx + 22 + led_i * 23
            ly = dy + 12
            lit = rpm_frac >= (led_i + 0.5) / 10.0
            if not lit:
                l_col = (38, 44, 58)
            elif led_i < 4:
                l_col = (55, 225, 125)
            elif led_i < 7:
                l_col = (255, 190, 45)
            else:
                l_col = (255, 55, 55)
            pygame.draw.circle(self.surface, l_col, (lx, ly), 4)

        arc_rect = pygame.Rect(dx + 18, dy + 28, 98, 98)
        pygame.draw.arc(self.surface, (48, 58, 78), arc_rect, -0.45, math.pi + 0.45, 8)
        if speed_frac > 0.01:
            end_ang = math.pi + 0.45
            start_ang = end_ang - speed_frac * (math.pi + 0.90)
            arc_col = (55, 220, 140) if speed_frac < 0.72 else (255, 175, 45)
            pygame.draw.arc(self.surface, arc_col, arc_rect, start_ang, end_ang, 8)

        spd_lbl = self.font_lg.render(f"{int(round(kmh)):3d}", True, (245, 250, 255))
        self.surface.blit(spd_lbl, (dx + 37, dy + 52))
        self.surface.blit(self.font_xs.render(f"KM/H  G{gear}", True, (155, 180, 210)), (dx + 38, dy + 90))

        bar_h = 74
        for offset_x, val, col, label in (
            (152, action.throttle, (65, 225, 115), "THR"),
            (204, action.brake, (245, 65, 65), "BRK"),
        ):
            bx = dx + offset_x
            by = dy + 32
            pygame.draw.rect(self.surface, (34, 42, 56), (bx, by, 24, bar_h), border_radius=5)
            fill_h = int(bar_h * np.clip(val, 0.0, 1.0))
            if fill_h > 0:
                pygame.draw.rect(self.surface, col, (bx, by + bar_h - fill_h, 24, fill_h), border_radius=5)
            self.surface.blit(self.font_xs.render(label, True, (195, 210, 230)), (bx - 1, by + bar_h + 6))

        # 4. Bottom-Left Steering Wheel Indicator
        steer_norm = float(np.clip(car.steer_angle / MAX_STEER, -1.0, 1.0))
        sw_x, sw_y, sw_w = 16, h - 42, 190
        sw_card = pygame.Surface((sw_w, 26), pygame.SRCALPHA)
        pygame.draw.rect(sw_card, (10, 14, 22, 185), (0, 0, sw_w, 26), border_radius=8)
        pygame.draw.rect(sw_card, (75, 100, 135, 130), (0, 0, sw_w, 26), width=1, border_radius=8)
        self.surface.blit(sw_card, (sw_x, sw_y))
        mid_x = sw_x + sw_w // 2
        pygame.draw.line(self.surface, (110, 125, 150), (mid_x, sw_y + 4), (mid_x, sw_y + 22), 2)
        knob_x = int(mid_x + steer_norm * (sw_w // 2 - 14))
        pygame.draw.circle(self.surface, (65, 195, 255), (knob_x, sw_y + 13), 7)

    # ------------------------------------------------------------------
    # Public Render Entry Point
    # ------------------------------------------------------------------
    def render(
        self,
        car,
        track: Track,
        sensors: SensorReading | None,
        action: PhysicalAction,
        checkpoints_passed: int,
        next_checkpoint: int,
        step_count: int,
        lap_distance: float,
        fps: int = 30,
    ) -> np.ndarray | None:
        self._frame_tick += 1
        if self.render_mode == "human":
            pygame.event.pump()

        self._ensure_track_cache(track)
        self._update_camera_and_skids(car)

        if self.camera_mode == "3d":
            self._draw_3d_backdrop()
            self._draw_3d_track_and_scenery(track, car, next_checkpoint)
            self._draw_3d_lidar(car, sensors)
            self._draw_3d_car(car, action)
        else:
            self._draw_2d_topdown(car, track, sensors, action, next_checkpoint)

        self._draw_hud(car, track, sensors, action, checkpoints_passed, step_count, lap_distance)

        if self.render_mode == "human":
            pygame.display.flip()
            self.clock.tick(fps)
            return None

        arr = pygame.surfarray.array3d(self.surface)
        return np.transpose(arr, (1, 0, 2))

    def close(self) -> None:
        pygame.quit()
