import os
import gymnasium as gym
from gymnasium.utils.env_checker import check_env
import numpy as np

import environment  # noqa: F401 - registers Racing-v0
from environment.car import Car
from environment.racing_env import RacingEnv
from environment.track import Track
from sensors.sensor_suite import SensorSuite, cast_single_ray


def test_gym_check_env_passes():
    env = RacingEnv()
    check_env(env, skip_render_check=True)
    env.close()


def test_registered_racing_v0_and_random_steps():
    env = gym.make("Racing-v0")
    obs, info = env.reset(seed=42)
    assert obs.shape == (14,)
    assert np.all(np.isfinite(obs))
    assert np.all(obs >= -1.0) and np.all(obs <= 1.0)

    for _ in range(1000):
        action = env.action_space.sample()
        obs, reward, terminated, truncated, info = env.step(action)
        assert obs.shape == (14,)
        assert np.all(np.isfinite(obs))
        assert np.all(obs >= -1.0) and np.all(obs <= 1.0)
        if terminated or truncated:
            obs, info = env.reset(seed=42)

    env.close()


def test_same_seed_gives_identical_rollout():
    env1 = RacingEnv(track_seed=1)
    env2 = RacingEnv(track_seed=1)

    obs1, _ = env1.reset(seed=7)
    obs2, _ = env2.reset(seed=7)
    assert np.allclose(obs1, obs2)

    action = np.array([0.1, 0.8, -1.0], dtype=np.float32)
    for _ in range(25):
        o1, r1, t1, tr1, _ = env1.step(action)
        o2, r2, t2, tr2, _ = env2.step(action)
        assert np.allclose(o1, o2)
        assert r1 == r2
        assert t1 == t2 and tr1 == tr2

    env1.close()
    env2.close()


def test_ray_cast_wall_and_straight_curvature():
    # Wall 10 m ahead perpendicular to x-axis
    wall = np.array([[10.0, -20.0, 10.0, 20.0]], dtype=np.float64)
    dist = cast_single_ray(0.0, 0.0, 0.0, wall)
    assert abs(dist - 10.0) < 0.05

    # Straight section of a closed stadium loop gives zero curvature
    pts = np.array([
        [0.0, 0.0],
        [50.0, 0.0],
        [100.0, 0.0],
        [150.0, 0.0],
        [180.0, 40.0],
        [150.0, 80.0],
        [100.0, 80.0],
        [50.0, 80.0],
        [0.0, 80.0],
        [-30.0, 40.0],
    ])
    track = Track(pts, samples_per_segment=10)
    assert abs(track.get_curvature_ahead(55.0, lookahead=20.0)) < 1e-4


def test_opponent_ttc():
    car = Car(x=0.0, y=0.0, heading=0.0)
    car.velocity = 20.0
    opp = Car(x=20.0, y=0.0, heading=0.0)
    opp.velocity = 10.0

    suite = SensorSuite()
    gap, closing, ttc = suite._read_nearest_opponent(car, [opp])
    assert abs(gap - 20.0) < 1e-5
    assert abs(closing - 10.0) < 1e-5
    assert abs(ttc - 2.0) < 1e-5


def test_forward_reward_and_off_track_crash():
    env = RacingEnv(track_seed=1)
    env.reset(seed=1)

    # Accelerate straight ahead for a few steps: should gain positive reward
    go_straight = np.array([0.0, 1.0, -1.0], dtype=np.float32)
    total_reward = 0.0
    for _ in range(15):
        _, reward, terminated, truncated, _ = env.step(go_straight)
        total_reward += reward
        assert not terminated
        assert not truncated
    assert total_reward > 0.0

    # Steer hard right off the track: should terminate with off_track=True and negative terminal penalty
    env.reset(seed=1)
    hard_right = np.array([1.0, 1.0, -1.0], dtype=np.float32)
    last_reward = 0.0
    terminated = False
    for _ in range(300):
        _, last_reward, terminated, _, info = env.step(hard_right)
        if terminated:
            assert info["off_track"] is True
            assert last_reward < -20.0
            break
    assert terminated, "Car steering hard right should leave the track"
    env.close()


def test_headless_rgb_array_render():
    os.environ.setdefault("SDL_VIDEODRIVER", "dummy")
    env = RacingEnv(render_mode="rgb_array", track_seed=1)
    env.reset(seed=1)
    frame_3d = env.render()
    assert frame_3d.shape == (720, 1200, 3)
    assert frame_3d.dtype == np.uint8

    assert env.toggle_camera_mode() == "2d"
    frame_2d = env.render()
    assert frame_2d.shape == (720, 1200, 3)
    assert frame_2d.dtype == np.uint8
    env.close()
