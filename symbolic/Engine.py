from typing import Any

from common.domain.domain.PhysicalAction import PhysicalAction
from common.domain.domain.SensorReading import SensorReading
from symbolic.fact.Fact import Fact
from symbolic.fact.FactPredicateConfig import resolveFacts
from symbolic.rule.Decision import Decision
from symbolic.rule.Rule import Rule
from symbolic.rule.Strategy import Strategy
from symbolic.rule.rules.Rules import Rules


def decide(
    sensor: SensorReading,
    propsedAction: PhysicalAction,
    rules: list[Rule] = Rules,
    context: Any = None,
) -> Decision:
    """
    Fire every rule whose condition holds and merge their decisions.

    Hard limits are intersected (tightest wins), steering bias is a
    priority-weighted average, and the strategy comes from the highest
    priority rule that sets one. `context` is passed to rule actions that
    need world state (the A* obstacle planner reads `context.obstacles`).
    """
    facts: Fact = resolveFacts(sensor, context)

    rulesActivated: list[Rule] = sorted(
        [rule for rule in rules if rule.condition(facts, sensor, propsedAction)],
        key=lambda rule: rule.priority,
        reverse=True,
    )

    decision: Decision = Decision()

    if len(rulesActivated) == 0:
        return decision

    ruleDecisions: list[tuple[Rule, Decision]] = [
        (rule, rule.action(facts, sensor, context)) for rule in rulesActivated
    ]
    priorityTotal: int = sum(rule.priority for rule in rulesActivated)
    highestPriorityStrategyFound = Strategy.CRUISE
    weightedSteerBiasSum = 0.0
    throttleMin = 0.0

    for rule, ruleDecision in ruleDecisions:
        decision.brakeMax = min(decision.brakeMax, ruleDecision.brakeMax)
        decision.brakeMin = max(decision.brakeMin, ruleDecision.brakeMin)

        decision.steerLimit = min(decision.steerLimit, ruleDecision.steerLimit)

        decision.throttleMax = min(decision.throttleMax, ruleDecision.throttleMax)
        throttleMin = max(throttleMin, ruleDecision.throttleMin)

        weightedSteerBiasSum += ruleDecision.steerBias * (rule.priority / priorityTotal)

        if decision.steerOverride is None and ruleDecision.steerOverride is not None:
            decision.steerOverride = ruleDecision.steerOverride

        if highestPriorityStrategyFound == Strategy.CRUISE:
            highestPriorityStrategyFound = ruleDecision.strategy

    decision.steerBias = max(-1.0, min(1.0, weightedSteerBiasSum))
    decision.strategy = highestPriorityStrategyFound

    if throttleMin <= decision.throttleMax:
        decision.throttleMin = throttleMin

    if decision.throttleMin > decision.throttleMax or decision.brakeMin > decision.brakeMax:
        # Constraints conflict: the highest priority rule decides alone
        decision = ruleDecisions[0][1]
        rulesActivated = rulesActivated[:1]

    decision.activeRules = [rule.id for rule in rulesActivated]
    decision.explanation = [f"{rule.id} (priority {rule.priority})" for rule in rulesActivated]
    return decision
