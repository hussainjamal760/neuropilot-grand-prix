# NeuroPilot

A neuro-symbolic autonomous racing agent. A PPO neural network drives; a rule
engine with fuzzy logic and an A* planner checks every action before it reaches
the car. The project ships with a 3D browser game, **NeuroPilot Grand Prix** (three.js),
where the three drivers race on circuits none of them trained on and a live panel shows
what each one is thinking.

![NeuroPilot Grand Prix: three AI cars racing at sunset, with the sensor rays and timing tower](docs/gameplay.gif)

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

More in the game:

- **Time trial against ghosts**: drive alone against NeuroPilot's ghost and your own
  best run, with a leaderboard (shared between viewers on claude.ai, local elsewhere).
- **Settings**: afternoon, sunset or night (floodlights, headlights); rain with less
  grip; wheel-to-wheel contact, where the rules see the other cars; graphics quality.
- **Build a circuit**: draw your own track, add tyre stacks, race on it.
- **AI lab**: tell the rules how to drive in a sentence (Claude turns it into rule
  settings on claude.ai; keywords work elsewhere), and watch a driver learn a circuit
  by evolution in a Web Worker, then race it.
- **Claude commentary**: on claude.ai, Claude can commentate the race from the
  glass-box data, in English or Roman Urdu, and read it aloud.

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
| Pure RL (PPO, 2M steps) | 10% | 84% | 6% | 17.3 s | n/a |
| Rules only | 94% | 6% | 0% | 33.3 s | 26% of steps |
| **NeuroPilot (hybrid)** | **94%** | **6%** | **0%** | **26.8 s** | 53% of steps |

Cars top out at 40 m/s (144 km/h). The network on its own is the fastest when it
survives, but it finishes one lap in ten. The rules on their own are safe but slow.
Together they are as safe as the rules and 6.5 s a lap faster. Lap times count
finished laps only. (At the earlier 30 m/s limit the same comparison gave 18%, 94%
and 96% of laps finished.)

`python -m rl.distill` fits two small decision trees to the network's choices; the
game shows their biggest branches as plain rules, with how often they agree with it.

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
python -m rl.train --timesteps 2000000 --obstacles 6 --name ppo_v40

# Compare the three drivers on held-out circuits 51-70
python -m rl.evaluate --model runs/ppo_v40/final_model.zip --tracks 51-100

# Refresh the game's policy, circuits and results
python -m rl.export_policy runs/ppo_v40/final_model.zip web/data/policy.json
python -m rl.export_web_data web/data
python -m rl.distill --model runs/ppo_v40/final_model.zip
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
