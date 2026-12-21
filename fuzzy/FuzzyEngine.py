from fuzzy.FuzzyBrakeEngine import fuzzyBreakEngine
from fuzzy.FuzzyCollisionRiskEngine import fuzzyCollisionRisk as _fuzzyCollisionRisk

# Normalisation ranges, matching RacingEnv._normalize_observation
MAX_OPPONENT_GAP = 50.0
MAX_CLOSING_SPEED = 15.0


def _clip(value: float, low: float, high: float) -> float:
    return max(low, min(high, float(value)))


class FuzzyEngine:
    @staticmethod
    def breakEngine(speed: float, curvatureAhead: float) -> float:
        """Corner brake in [0, 1] from speed (m/s) and signed curvature ahead (rad/m)."""
        return float(fuzzyBreakEngine(_clip(speed, 0.0, 30.0), _clip(abs(curvatureAhead), 0.0, 0.1)))

    @staticmethod
    def fuzzyCollisionRisk(opponentGap: float | None, closingSpeed: float) -> float:
        """Collision risk in [0, 1] from opponent gap (m) and closing speed (m/s)."""
        if opponentGap is None:
            return 0.0
        gap = _clip(opponentGap / MAX_OPPONENT_GAP, 0.0, 1.0)
        # The rule table rates negative inputs as dangerous, while the sensor
        # reports closing speed as positive when we are catching the car ahead.
        # Negate so "catching up fast" lands on the table's high-risk terms.
        closing = _clip(-closingSpeed / MAX_CLOSING_SPEED, -1.0, 1.0)
        return float(_fuzzyCollisionRisk(gap, closing))
