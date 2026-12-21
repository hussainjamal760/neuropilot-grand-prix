from gymnasium.envs.registration import register
from common.domain.constants import MAX_EPISODE_STEPS

register(
    id="Racing-v0",
    entry_point="environment.racing_env:RacingEnv",
    max_episode_steps=MAX_EPISODE_STEPS,
)
