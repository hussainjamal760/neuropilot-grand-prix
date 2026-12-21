from skfuzzy.control import Antecedent as InputVariable
from skfuzzy.control import Consequent as OutputVariable
from skfuzzy import trapmf as TrapezoidalMemberFunction
from skfuzzy import trimf as TriangularMemberFunction
from skfuzzy.control import Rule
from skfuzzy.control import ControlSystem
from skfuzzy.control import ControlSystemSimulation
import numpy as np

speed = InputVariable(np.arange(0, 31, 1), "speed")
speed["low"] = TrapezoidalMemberFunction(speed.universe, [0, 0, 6, 7.5])
speed["medium"] = TriangularMemberFunction(speed.universe, [7, 12, 17])
speed["high"] = TriangularMemberFunction(speed.universe, [13, 17, 23])
speed["extreme"] = TrapezoidalMemberFunction(speed.universe, [22.5, 24, 30, 30])

curvatureAhead = InputVariable(np.arange(0, 0.101, 0.001), "curvatureAhead")
curvatureAhead["straight"] = TriangularMemberFunction(curvatureAhead.universe, [0.0, 0.0, 0.015])
curvatureAhead["nearlyStraight"] = TriangularMemberFunction(curvatureAhead.universe, [0.013, 0.018, 0.028])
curvatureAhead["moderate"] = TriangularMemberFunction(curvatureAhead.universe,  [0.02, 0.035, 0.05])
curvatureAhead["sharp"] = TriangularMemberFunction(curvatureAhead.universe,  [0.042, 0.06, 0.078])
curvatureAhead["verySharp"] = TrapezoidalMemberFunction(curvatureAhead.universe, [0.07, 0.085, 0.1, 0.1])

cornerBrake = OutputVariable(np.arange(0, 1.001, 0.001), "cornerBrake")
cornerBrake["none"] = TriangularMemberFunction(cornerBrake.universe, [0.0, 0.0, 0.005])
cornerBrake["slight"] = TriangularMemberFunction(cornerBrake.universe, [0.005, 0.15, 0.30])
cornerBrake["light"] = TriangularMemberFunction(cornerBrake.universe,  [0.20, 0.375, 0.55])
cornerBrake["medium"] = TriangularMemberFunction(cornerBrake.universe,  [0.45, 0.625, 0.80])
cornerBrake["hard"] = TrapezoidalMemberFunction(cornerBrake.universe, [0.70, 0.85, 1.0, 1.0])

rules = [
    Rule(curvatureAhead["straight"], cornerBrake["none"]),

    Rule(curvatureAhead["nearlyStraight"] & speed["low"], cornerBrake["none"]),
    Rule(curvatureAhead["nearlyStraight"] & speed["medium"], cornerBrake["none"]),
    Rule(curvatureAhead["nearlyStraight"] & speed["high"], cornerBrake["slight"]),
    Rule(curvatureAhead["nearlyStraight"] & speed["extreme"], cornerBrake["light"]),

    Rule(curvatureAhead["moderate"] & speed["low"], cornerBrake["slight"]),
    Rule(curvatureAhead["moderate"] & speed["medium"], cornerBrake["slight"]),
    Rule(curvatureAhead["moderate"] & speed["high"], cornerBrake["light"]),
    Rule(curvatureAhead["moderate"] & speed["extreme"], cornerBrake["medium"]),

    Rule(curvatureAhead["sharp"] & speed["low"], cornerBrake["slight"]),
    Rule(curvatureAhead["sharp"] & speed["medium"], cornerBrake["light"]),
    Rule(curvatureAhead["sharp"] & speed["high"], cornerBrake["medium"]),
    Rule(curvatureAhead["sharp"] & speed["extreme"], cornerBrake["hard"]),

    Rule(curvatureAhead["verySharp"] & speed["low"], cornerBrake["light"]),
    Rule(curvatureAhead["verySharp"] & speed["medium"], cornerBrake["medium"]),
    Rule(curvatureAhead["verySharp"] & speed["high"], cornerBrake["hard"]),
    Rule(curvatureAhead["verySharp"] & speed["extreme"], cornerBrake["hard"]),
]

cornerBrakeSystem = ControlSystem(rules)
cornerBrakeSystemSimulation = ControlSystemSimulation(cornerBrakeSystem)

def fuzzyBreakEngine(speed: float, curvatureAhead: float) -> float : 
    cornerBrakeSystemSimulation.input["speed"] = speed
    cornerBrakeSystemSimulation.input["curvatureAhead"] = curvatureAhead

    cornerBrakeSystemSimulation.compute()

    return cornerBrakeSystemSimulation.output["cornerBrake"]