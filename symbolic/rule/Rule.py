from dataclasses import dataclass
from typing import Any, Callable

from common.domain.domain.PhysicalAction import PhysicalAction
from common.domain.domain.SensorReading import SensorReading
from symbolic.fact.Fact import Fact
from symbolic.rule.Decision import Decision


@dataclass(frozen=True)
class Rule:
    """
    id: unique rule name, e.g. "R1 Recovery"
    priority: a higher value means the rule wins conflicts
    condition(fact, sensor, proposedAction) -> bool
        True when the rule should fire.
    action(fact, sensor, context) -> Decision
        The constraints the rule puts on the final action. `context` is any
        object with `car` and `obstacles` attributes (for example RacingEnv);
        it may be None when no planner input is available.
    """

    id: str
    priority: int
    condition: Callable[[Fact, SensorReading, PhysicalAction], bool]
    action: Callable[[Fact, SensorReading, Any], Decision]
