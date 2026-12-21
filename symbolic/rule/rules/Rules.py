from symbolic.rule.Rule import Rule
from symbolic.rule.rules.AntiSpin import AntiSpin
from symbolic.rule.rules.AntiTimidity import AntiTimidity
from symbolic.rule.rules.CornerEntry import CornerEntry
from symbolic.rule.rules.Misalignment import Misalignment
from symbolic.rule.rules.StallRecovery import StallRecovery
from symbolic.rule.rules.CollionAvoidance import CollionAvoidance
from symbolic.rule.rules.CornerBraking import CornerBraking
from symbolic.rule.rules.EdgeCorrection import EdgeCorrection
from symbolic.rule.rules.EmergencyBrake import EmergencyBrake
from symbolic.rule.rules.ObstacleDetour import ObstacleDetour
from symbolic.rule.rules.OverSpeedGuard import OverSpeedGuard
from symbolic.rule.rules.Overtake import Overtake
from symbolic.rule.rules.Recovery import Recovery

Rules: list[Rule] = [
    Recovery,
    EmergencyBrake,
    CollionAvoidance,
    CornerBraking,
    OverSpeedGuard,
    EdgeCorrection,
    ObstacleDetour,
    Overtake,
    AntiSpin,
    Misalignment,
    CornerEntry,
    AntiTimidity,
    StallRecovery
]