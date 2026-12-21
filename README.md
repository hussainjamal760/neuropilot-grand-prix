# NeuroPilot

A neuro-symbolic autonomous racing agent. A PPO neural network drives; a rule
engine with fuzzy logic and an A* planner checks every action before it reaches
the car. The project ships with a 3D browser game, **NeuroPilot Grand Prix** (three.js),
where the three drivers race on circuits none of them trained on and a live panel shows
what each one is thinking.

## Play the game

```bash
cd web
python -m http.server 8000
```

Then open http://localhost:8000. Pick **Watch the AI race** or **Race the AI
yourself** (arrow keys or WASD, touch buttons on phones). Switch between chase,
cockpit, trackside and helicopter cameras with the buttons or **C**. Click a car to
follow it in the glass box: the controls it chose, the network's raw proposal, which of the 13
rules fired and why, the fuzzy corner-brake memberships and the facts the rules
can see. Click the road to drop a tyre stack in front of the cars.

## The three drivers

| Driver | Proposes the action | Shield |
|---|---|---|
| Pure RL | PPO policy | none |
| Rules only | geometric line-follower (`integration/rule_driver.py`) | rule engine |
| NeuroPilot | PPO policy | rule engine |

Every step runs: sensors → facts → rules (fuzzy braking, A* detours) → safety
shield. The shield (`integration/safety_layer.py`) clamps the proposal into the
envelope the active rules allow, so the car only ever drives the shielded action.

## Results

Held-out circuits 51-100 (training used 1-50), six tyre stacks each, one lap per
run, from `python -m rl.evaluate --tracks 51-100`:

| Driver | Laps finished | Crashed | Off track | Mean lap time | Shield changed the action |
|---|---|---|---|---|---|
| Pure RL (PPO, 2M steps) | 18% | 72% | 10% | 24.9 s | n/a |
| Rules only | 94% | 6% | 0% | 33.9 s | 26% of steps |
| **NeuroPilot (hybrid)** | **96%** | **4%** | **0%** | **30.5 s** | 47% of steps |

The network on its own is the fastest when it survives, but it finishes fewer than
one lap in five. The rules on their own are safe but slow. Together they are as
safe as the rules and 3.4 s a lap faster. Lap times count finished laps only.

## Layout

```
environment/   Gymnasium env, car physics, procedural tracks, obstacles, pygame renderer
sensors/       7 ray casts, curvature, opponent gap and time to collision
symbolic/      facts (Config.toml thresholds), 13 prioritised rules, rule engine
fuzzy/         corner-brake and collision-risk fuzzy controllers (scikit-fuzzy)
planning/      A*: car-frame planner and a track-frame (Frenet) detour planner
integration/   safety shield, rule-only driver, hybrid agent
rl/            PPO training, evaluation, export of the policy and tracks for the web
web/           the 3D browser game (plain ES modules and a vendored three.js, no build step)
tests/         pytest suite
```

## Train, evaluate, export

```bash
pip install -r requirements.txt

# Train PPO on circuits 1-50 with 6 tyre stacks each (TensorBoard logs in runs/)
python -m rl.train --timesteps 2000000 --obstacles 6 --name ppo_obstacles

# Compare the three drivers on held-out circuits 51-70
python -m rl.evaluate --model runs/ppo_obstacles/final_model.zip --tracks 51-70

# Refresh the game's policy, circuits and results
python -m rl.export_policy runs/ppo_obstacles/final_model.zip web/data/policy.json
python -m rl.export_web_data web/data
```

## Tests

```bash
python -m pytest           # environment, sensors, rules, fuzzy, planner, shield
node web/test/parity.mjs   # browser port vs a drive recorded in Python
```

The parity test replays a 600-step rules-only drive in JavaScript. Position stays
within a micrometre of the Python run and the active rule set matches on every step.
Regenerate the reference with `python -m rl.export_web_data web/data` (it writes
`web/test/reference.json` too).

The original pygame viewer still works: `python -m environment.play`.
