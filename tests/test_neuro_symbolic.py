import math

import numpy as np

from common.domain.domain.PhysicalAction import PhysicalAction
from common.domain.domain.SensorReading import SensorReading
from environment.racing_env import RacingEnv
from fuzzy.FuzzyEngine import FuzzyEngine
from integration.hybrid_agent import Agent
from integration.safety_layer import apply_decision, encode_action
from planning.Planner import getSteerBias, planLateralTarget
from symbolic.Engine import decide
from symbolic.fact.FactPredicateConfig import resolveFacts
from symbolic.rule.Decision import Decision
from symbolic.rule.Strategy import Strategy


def reading(**overrides) -> SensorReading:
    values = dict(
        speed=15.0, steer=0.0, headingError=0.0, lateralOffset=0.0, halfWidth=6.0,
        rays=np.full(7, 50.0), curvatureOfRoad=0.0, opponentGapInMeter=None,
        opponentClosingSpeed=0.0, timeToCollide=0.0,
    )
    values.update(overrides)
    return SensorReading(**values)


def test_clear_road_fires_no_rules():
    decision = decide(reading(), PhysicalAction(0.0, 0.5, 0.0))
    assert decision.activeRules == []
    assert decision.strategy == Strategy.CRUISE


def test_emergency_brake_when_something_is_close():
    rays = np.full(7, 50.0)
    rays[3] = 5.0
    decision = decide(reading(speed=20.0, rays=rays), PhysicalAction(0.0, 1.0, 0.0))
    assert "R2 EmergencyBrake" in decision.activeRules
    assert decision.throttleMax == 0.0
    assert decision.brakeMin >= 0.8


def test_off_track_triggers_recovery_toward_centre():
    decision = decide(reading(lateralOffset=6.5), PhysicalAction(0.0, 1.0, 0.0))
    assert decision.activeRules[0] == "R1 Recovery"
    assert decision.strategy == Strategy.RECOVER
    assert decision.steerBias < 0  # right of centre, so steer left


def test_fuzzy_corner_brake_grows_with_speed_and_curvature():
    gentle = FuzzyEngine.breakEngine(10.0, 0.03)
    harder = FuzzyEngine.breakEngine(25.0, 0.03)
    sharper = FuzzyEngine.breakEngine(25.0, -0.09)  # sign of curvature does not matter
    assert 0.0 <= gentle < harder < sharper <= 1.0


def test_fuzzy_collision_risk_is_higher_when_closing_fast():
    assert FuzzyEngine.fuzzyCollisionRisk(None, 0.0) == 0.0
    assert FuzzyEngine.fuzzyCollisionRisk(5.0, 12.0) > FuzzyEngine.fuzzyCollisionRisk(40.0, -5.0)


def test_safety_layer_clamps_into_the_rule_envelope():
    proposed = PhysicalAction(steer=0.9, throttle=1.0, brake=0.0)
    decision = Decision(throttleMax=0.2, brakeMin=0.5, steerLimit=0.6, steerBias=-0.1)
    result = apply_decision(proposed, decision)
    assert result.intervened
    assert math.isclose(result.action.steer, 0.6)
    assert result.action.throttle <= 0.2
    assert result.action.brake >= 0.5
    np.testing.assert_allclose(encode_action(PhysicalAction(0.0, 1.0, 0.0)), [0.0, 1.0, -1.0])


def test_car_frame_planner_swerves_around_obstacle():
    # Obstacle 10 m ahead, slightly right: steer left. Slightly left: steer right.
    assert getSteerBias(0.0, 0.0, 0.0, [(10.0, 1.0, 1.3)]) < 0.0
    assert getSteerBias(0.0, 0.0, 0.0, [(10.0, -1.0, 1.3)]) > 0.0


def test_track_frame_planner_passes_obstacle_with_clearance():
    env = RacingEnv(track_seed=1, num_obstacles=6)
    env.reset()
    ox, oy, radius = env.obstacles[0]
    s, lateral, _ = env.track.project_point(ox, oy)
    plan = planLateralTarget(env.track, s - 15.0, 0.0, env.obstacles)
    assert plan is not None
    target, path = plan
    assert abs(target - lateral) >= radius + 1.2


def test_obstacles_are_placed_on_track_and_seen_by_rays():
    env = RacingEnv(track_seed=3, num_obstacles=6)
    env.reset()
    assert len(env.obstacles) == 6
    for ox, oy, radius in env.obstacles:
        _, lateral, _ = env.track.project_point(ox, oy)
        assert abs(lateral) + radius < env.track.half_width
    assert env.obstacle_segments.shape == (6 * 8, 4)


def test_obstacle_in_path_fact_needs_context():
    env = RacingEnv(track_seed=1, num_obstacles=6)
    env.reset()
    ox, oy, _ = env.obstacles[0]
    s, lateral, _ = env.track.project_point(ox, oy)
    x, y, heading = *env.track.centerline[0], 0.0
    idx = int(np.searchsorted(env.track.arc_lengths, s - 15.0) % len(env.track.centerline))
    env.car.reset(*(env.track.centerline[idx] + lateral * env.track.right_normals[idx]), float(env.track.headings[idx]))
    sensor = env.sensor_suite.read(env.car, env.track, obstacle_segments=env.obstacle_segments)
    assert resolveFacts(sensor, env).obstacleInPath
    assert not resolveFacts(sensor).obstacleInPath


def test_rules_only_agent_laps_tracks_with_obstacles():
    for seed in (1, 2, 3):
        env = RacingEnv(track_seed=seed, num_obstacles=6)
        obs, _ = env.reset()
        agent = Agent("rules")
        while True:
            obs, _, terminated, truncated, info = env.step(agent.act(env, obs))
            if terminated or truncated:
                break
        assert info["lap_completed"], f"track {seed}: {info}"
