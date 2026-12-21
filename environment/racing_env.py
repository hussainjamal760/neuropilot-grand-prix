import math
import gymnasium as gym
from gymnasium import spaces
import numpy as np

from common.domain.constants import (
    DT,
    HALF_TRACK_WIDTH,
    MAX_EPISODE_STEPS,
    MAX_STEER,
    STALL_STEP,
    V_MAX,
)
from common.domain.domain.PhysicalAction import PhysicalAction
from common.domain.domain.SensorReading import SensorReading
from environment.car import Car
from environment.track import Track
from sensors.sensor_suite import SensorSuite

# Reward weights from the implementation blueprint (Section 5)
W_PROGRESS = 1.0
W_CHECKPOINT = 1.0
W_LAP = 50.0
W_CRASH = 30.0
W_TIME = 0.01
W_CENTERLINE = 0.02
W_SMOOTHNESS = 0.05
W_OVERSPEED = 0.5
W_OPPONENT = 0.3
W_OVERLAP = 0.02
A_LAT_MAX = 6.0
G_SAFE = 8.0
OBSTACLE_MIN_RADIUS = 1.0
OBSTACLE_MAX_RADIUS = 1.6
CAR_COLLISION_RADIUS = 1.2


class RacingEnv(gym.Env):
    """Gymnasium environment for the 2D top-down autonomous racing simulator."""

    metadata = {
        "render_modes": ["human", "rgb_array"],
        "render_fps": 30,
    }

    def __init__(
        self,
        render_mode: str | None = None,
        track_seed: int = 1,
        track_seeds: list[int] | None = None,
        enable_stall_truncation: bool = True,
        num_obstacles: int = 0,
    ):
        super().__init__()
        if render_mode is not None and render_mode not in self.metadata["render_modes"]:
            raise ValueError(f"Unsupported render_mode: {render_mode}")

        self.render_mode = render_mode
        self.track_seed = track_seed
        self.track_seeds = track_seeds
        self.enable_stall_truncation = enable_stall_truncation
        self.num_obstacles = int(num_obstacles)

        self.action_space = spaces.Box(low=-1.0, high=1.0, shape=(3,), dtype=np.float32)
        self.observation_space = spaces.Box(low=-1.0, high=1.0, shape=(14,), dtype=np.float32)

        self.car = Car()
        self.sensor_suite = SensorSuite()
        self.track = Track.from_seed(self.track_seed)

        # Episode tracking variables
        self.step_count = 0
        self.stall_steps = 0
        self.prev_steer_cmd = 0.0
        self.prev_s = 0.0
        self.lap_distance = 0.0
        self.next_checkpoint = 1
        self.checkpoints_passed = 0
        self.last_sensors: SensorReading | None = None
        self.last_action = PhysicalAction(0.0, 0.0, 0.0)

        # Renderer (created lazily only if render() is called)
        self._renderer = None
        # Static obstacles as (x, y, radius) in meters, plus their ray-cast wall segments
        self.obstacles: list[tuple[float, float, float]] = []
        self.obstacle_segments = np.zeros((0, 4), dtype=np.float64)

    def _place_obstacles(self, track_seed: int) -> None:
        """Place `num_obstacles` round obstacles on the track, reproducible per track seed."""
        self.obstacles = []
        self.obstacle_segments = np.zeros((0, 4), dtype=np.float64)
        if self.num_obstacles <= 0:
            return

        rng = np.random.default_rng(10_000 + track_seed)
        usable = self.track.total_length - 80.0  # keep the start straight clear
        spacing = usable / self.num_obstacles
        segments = []
        for i in range(self.num_obstacles):
            s = 60.0 + spacing * (i + float(rng.uniform(0.2, 0.8)))
            idx = int(np.searchsorted(self.track.arc_lengths, s % self.track.total_length, side="right") - 1)
            idx %= len(self.track.centerline)
            radius = float(rng.uniform(OBSTACLE_MIN_RADIUS, OBSTACLE_MAX_RADIUS))
            side = 1.0 if rng.random() < 0.5 else -1.0
            offset = side * float(rng.uniform(0.5, HALF_TRACK_WIDTH - radius - 1.5))
            cx, cy = self.track.centerline[idx] + offset * self.track.right_normals[idx]
            self.obstacles.append((float(cx), float(cy), radius))

            # Octagon outline so the existing ray caster sees the obstacle
            angles = np.linspace(0.0, 2.0 * np.pi, 9)
            ring = np.column_stack([cx + radius * np.cos(angles), cy + radius * np.sin(angles)])
            segments.append(np.hstack([ring[:-1], ring[1:]]))
        self.obstacle_segments = np.vstack(segments)

    def _hit_obstacle(self) -> bool:
        for ox, oy, radius in self.obstacles:
            if math.hypot(self.car.x - ox, self.car.y - oy) < radius + CAR_COLLISION_RADIUS:
                return True
        return False

    def decode_action(self, action: np.ndarray) -> PhysicalAction:
        """Convert normalized [-1, 1] policy action into physical [steer, throttle, brake]."""
        steer = float(np.clip(action[0], -1.0, 1.0))
        throttle = float(np.clip((action[1] + 1.0) / 2.0, 0.0, 1.0))
        brake = float(np.clip((action[2] + 1.0) / 2.0, 0.0, 1.0))
        return PhysicalAction(steer=steer, throttle=throttle, brake=brake)

    def _normalize_observation(self, s: SensorReading) -> np.ndarray:
        """Convert a raw SensorReading into the 14-D float32 vector in [-1, 1]."""
        obs = np.zeros(14, dtype=np.float32)
        obs[0] = np.clip(s.speed / V_MAX, 0.0, 1.0)
        obs[1] = np.clip(s.steer / MAX_STEER, -1.0, 1.0)
        obs[2] = np.clip(s.headingError / np.pi, -1.0, 1.0)
        obs[3] = np.clip(s.lateralOffset / HALF_TRACK_WIDTH, -1.0, 1.0)
        obs[4:11] = np.clip(s.rays / 50.0, 0.0, 1.0)
        obs[11] = np.clip(s.curvatureOfRoad / 0.1, -1.0, 1.0)
        opp_gap = s.opponentGapInMeter if s.opponentGapInMeter is not None else 50.0
        obs[12] = np.clip(opp_gap / 50.0, 0.0, 1.0)
        obs[13] = np.clip(s.opponentClosingSpeed / 15.0, -1.0, 1.0)
        return obs

    def _compute_reward(
        self,
        ds: float,
        sensors: SensorReading,
        action: PhysicalAction,
        checkpoint_hit: bool,
        lap_done: bool,
        off_track: bool,
        crashed: bool,
    ) -> float:
        """Compute the shaped step reward plus terminal bonuses/penalties."""
        reward = W_PROGRESS * ds
        if checkpoint_hit:
            reward += W_CHECKPOINT
        if lap_done:
            reward += W_LAP
        if off_track or crashed:
            reward -= W_CRASH

        # Per-step penalties
        reward -= W_TIME
        norm_offset = abs(sensors.lateralOffset) / max(sensors.halfWidth, 1e-6)
        reward -= W_CENTERLINE * norm_offset
        reward -= W_SMOOTHNESS * abs(action.steer - self.prev_steer_cmd)

        # Curvature speed limit: v_safe = sqrt(a_lat_max / |kappa|)
        abs_kappa = abs(sensors.curvatureOfRoad)
        if abs_kappa > 1e-4:
            v_safe = math.sqrt(A_LAT_MAX / abs_kappa)
            overspeed = max(0.0, sensors.speed - v_safe)
            reward -= W_OVERSPEED * (overspeed / V_MAX)

        if sensors.opponentGapInMeter is not None:
            proximity = max(0.0, 1.0 - sensors.opponentGapInMeter / G_SAFE)
            reward -= W_OPPONENT * proximity

        reward -= W_OVERLAP * min(action.throttle, action.brake)
        return float(reward)

    def reset(self, seed: int | None = None, options: dict | None = None):
        super().reset(seed=seed)

        if options and "track_seed" in options:
            chosen_seed = int(options["track_seed"])
        elif self.track_seeds:
            idx = int(self.np_random.integers(0, len(self.track_seeds)))
            chosen_seed = int(self.track_seeds[idx])
        else:
            chosen_seed = int(self.track_seed)

        self.track = Track.from_seed(chosen_seed)
        self._place_obstacles(chosen_seed)
        start_x, start_y, start_heading = self.track.get_start_pose()
        self.car.reset(start_x, start_y, start_heading)

        self.step_count = 0
        self.stall_steps = 0
        self.prev_steer_cmd = 0.0
        self.prev_s = 0.0
        self.lap_distance = 0.0
        self.next_checkpoint = 1 if self.track.num_checkpoints > 1 else 0
        self.checkpoints_passed = 0
        self.last_action = PhysicalAction(0.0, 0.0, 0.0)
        if self._renderer is not None:
            self._renderer.reset_state(self.car)

        sensor_reading = self.sensor_suite.read(
            self.car, self.track, obstacle_segments=self.obstacle_segments
        )
        self.last_sensors = sensor_reading
        observation = self._normalize_observation(sensor_reading)

        info = {
            "sensors": sensor_reading,
            "track_seed": chosen_seed,
            "lap_completed": False,
            "off_track": False,
            "crashed": False,
            "stalled": False,
        }
        return observation, info

    def step(self, action: np.ndarray):
        self.step_count += 1
        physical_action = self.decode_action(action)

        # 1. Advance car physics
        self.car.update(
            physical_action.steer,
            physical_action.throttle,
            physical_action.brake,
            DT,
        )

        # 2. Measure progress and ordered checkpoints
        curr_s, lateral_offset, _ = self.track.project_point(self.car.x, self.car.y)
        ds = self.track.signed_progress(self.prev_s, curr_s)
        self.prev_s = curr_s
        self.lap_distance += ds

        checkpoint_hit = False
        curr_cp = self.track.get_checkpoint_index(curr_s)
        if curr_cp == self.next_checkpoint:
            checkpoint_hit = True
            self.checkpoints_passed += 1
            self.next_checkpoint = (self.next_checkpoint + 1) % self.track.num_checkpoints

        lap_done = (
            self.checkpoints_passed >= self.track.num_checkpoints
            and self.lap_distance >= 0.9 * self.track.total_length
        )

        # 3. Read sensors
        sensor_reading = self.sensor_suite.read(
            self.car, self.track, obstacle_segments=self.obstacle_segments
        )
        self.last_sensors = sensor_reading
        observation = self._normalize_observation(sensor_reading)

        # 4. Termination and truncation flags
        off_track = abs(lateral_offset) > (self.track.half_width + 0.5)
        crashed = self._hit_obstacle()

        if self.car.velocity < 0.5:
            self.stall_steps += 1
        else:
            self.stall_steps = 0
        stalled = self.enable_stall_truncation and (self.stall_steps >= STALL_STEP)

        terminated = bool(off_track or crashed or lap_done)
        truncated = bool((self.step_count >= MAX_EPISODE_STEPS) or stalled)

        # 5. Reward
        reward = self._compute_reward(
            ds=ds,
            sensors=sensor_reading,
            action=physical_action,
            checkpoint_hit=checkpoint_hit,
            lap_done=lap_done,
            off_track=off_track,
            crashed=crashed,
        )
        self.prev_steer_cmd = physical_action.steer
        self.last_action = physical_action

        info = {
            "sensors": sensor_reading,
            "step": self.step_count,
            "action": physical_action,
            "speed": float(self.car.velocity),
            "lap_progress": float(np.clip(self.lap_distance / self.track.total_length, 0.0, 1.0)),
            "checkpoints_passed": self.checkpoints_passed,
            "lap_completed": lap_done,
            "off_track": off_track,
            "crashed": crashed,
            "stalled": stalled,
        }

        if self.render_mode == "human":
            self.render()

        return observation, reward, terminated, truncated, info

    def _get_renderer(self):
        if self._renderer is None:
            from environment.renderer import RacingRenderer

            mode = self.render_mode or "rgb_array"
            self._renderer = RacingRenderer(render_mode=mode)
            self._renderer.reset_state(self.car)
        return self._renderer

    def toggle_camera_mode(self) -> str:
        """Toggle between 3D chase cam and 2.5D top-down view."""
        return self._get_renderer().toggle_camera_mode()

    def toggle_lidar(self) -> bool:
        """Toggle LiDAR sensor fan overlay."""
        return self._get_renderer().toggle_lidar()

    def render(self):
        if self.render_mode is None:
            return None

        renderer = self._get_renderer()
        return renderer.render(
            car=self.car,
            track=self.track,
            sensors=self.last_sensors,
            action=self.last_action,
            checkpoints_passed=self.checkpoints_passed,
            next_checkpoint=self.next_checkpoint,
            step_count=self.step_count,
            lap_distance=self.lap_distance,
            fps=self.metadata["render_fps"],
        )

    def close(self):
        if self._renderer is not None:
            self._renderer.close()
            self._renderer = None
