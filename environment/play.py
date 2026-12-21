"""Keyboard-driven manual tester for Track, Car, SensorSuite, and RacingEnv."""

import numpy as np
import pygame
from environment.racing_env import RacingEnv


def main():
    track_seed = 1
    env = RacingEnv(render_mode="human", track_seed=track_seed, enable_stall_truncation=False)
    obs, info = env.reset()
    env.render()  # initialize Pygame window before reading events

    print("Controls: Arrow/WASD drive | V: 3D/2D view | L: LiDAR | R: reset | N: next track | ESC: quit")
    running = True
    while running:
        for event in pygame.event.get():
            if event.type == pygame.QUIT:
                running = False
            elif event.type == pygame.KEYDOWN:
                if event.key == pygame.K_ESCAPE:
                    running = False
                elif event.key == pygame.K_v:
                    env.toggle_camera_mode()
                elif event.key == pygame.K_l:
                    env.toggle_lidar()
                elif event.key == pygame.K_r:
                    obs, info = env.reset(options={"track_seed": track_seed})
                elif event.key == pygame.K_n:
                    track_seed += 1
                    print(f"Switched to track_seed={track_seed}")
                    obs, info = env.reset(options={"track_seed": track_seed})

        keys = pygame.key.get_pressed()
        steer = 0.0
        if keys[pygame.K_LEFT] or keys[pygame.K_a]:
            steer -= 1.0
        if keys[pygame.K_RIGHT] or keys[pygame.K_d]:
            steer += 1.0

        # Action space expects [-1, 1] for throttle & brake (mapped to [0, 1] in decode_action)
        throttle = 1.0 if (keys[pygame.K_UP] or keys[pygame.K_w]) else -1.0
        brake = 1.0 if (keys[pygame.K_DOWN] or keys[pygame.K_s]) else -1.0

        action = np.array([steer, throttle, brake], dtype=np.float32)
        obs, reward, terminated, truncated, info = env.step(action)

        if terminated or truncated:
            print(
                f"Episode ended | lap={info['lap_completed']} "
                f"off_track={info['off_track']} stalled={info['stalled']} "
                f"steps={info['step']}"
            )
            obs, info = env.reset(options={"track_seed": track_seed})

    env.close()


if __name__ == "__main__":
    main()
