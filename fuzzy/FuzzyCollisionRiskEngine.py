from skfuzzy.control import Antecedent as InputVariable
from skfuzzy.control import Consequent as OutputVariable
from skfuzzy import trapmf as TrapezoidalMemberFunction
from skfuzzy import trimf as TriangularMemberFunction
from skfuzzy.control import Rule
from skfuzzy.control import ControlSystem
from skfuzzy.control import ControlSystemSimulation
import numpy as np

opponentGap = InputVariable(np.arange(0, 1.001, 0.001), "opponentGap")
opponentGap["veryClose"] = TrapezoidalMemberFunction(opponentGap.universe, [0, 0, 0.1, 0.25])
opponentGap["close"] = TriangularMemberFunction(opponentGap.universe, [0.15, 0.3 , 0.45])
opponentGap["moderate"] = TriangularMemberFunction(opponentGap.universe, [0.35, 0.5, 0.65])
opponentGap["far"] = TriangularMemberFunction(opponentGap.universe, [0.55, 0.7, 0.85])
opponentGap["veryFar"] = TrapezoidalMemberFunction(opponentGap.universe, [0.75, 0.9, 1.0, 1.0])

closingSpeed = InputVariable(np.arange(-1.0, 1.001, 0.005), "closingSpeed")
closingSpeed["increasingFast"] = TrapezoidalMemberFunction(closingSpeed.universe, [-1.0, -1.0, -0.55, -0.45])
closingSpeed["increasingSlow"] = TriangularMemberFunction(closingSpeed.universe, [-0.55, -0.25 , 0.05])
closingSpeed["noChange"] = TriangularMemberFunction(closingSpeed.universe, [-0.015, 0, +0.015])
closingSpeed["decreasingSlow"] = TriangularMemberFunction(closingSpeed.universe, [-0.05, 0.125, 0.3])
closingSpeed["decreasingMedium"] = TriangularMemberFunction(closingSpeed.universe, [0.2, 0.375, 0.6])
closingSpeed["decreasingFast"] = TriangularMemberFunction(closingSpeed.universe, [0.45, 0.625, 0.8])
closingSpeed["decreasingVeryFast"] = TrapezoidalMemberFunction(closingSpeed.universe, [0.7, 0.875, 1.0, 1.0])

collisionRisk = OutputVariable(np.arange(0, 1.001, 0.001), "collisionRisk")
collisionRisk["veryLow"] = TrapezoidalMemberFunction(collisionRisk.universe, [0, 0, 0.01, 0.072])
collisionRisk["low"] = TriangularMemberFunction(collisionRisk.universe, [0.052, 0.124, 0.197])
collisionRisk["slightlylow"] = TriangularMemberFunction(collisionRisk.universe, [0.177, 0.28, 0.384])
collisionRisk["medium"] = TriangularMemberFunction(collisionRisk.universe, [0.364, 0.5, 0.636])
collisionRisk["slighltyHigh"] = TriangularMemberFunction(collisionRisk.universe, [0.616, 0.72, 0.823])
collisionRisk["high"] = TriangularMemberFunction(collisionRisk.universe, [0.803, 0.876, 0.948])
collisionRisk["veryHigh"] = TrapezoidalMemberFunction(collisionRisk.universe, [0.928, 0.99, 1.0, 1.0])

rules = [
    Rule( closingSpeed["increasingFast"] & opponentGap["veryClose"], collisionRisk["veryHigh"] ),
    Rule( closingSpeed["increasingSlow"] & opponentGap["veryClose"], collisionRisk["veryHigh"] ),
    Rule( closingSpeed["noChange"] & opponentGap["veryClose"], collisionRisk["high"] ),
    Rule( closingSpeed["decreasingSlow"] & opponentGap["veryClose"], collisionRisk["medium"] ),
    Rule( closingSpeed["decreasingMedium"] & opponentGap["veryClose"], collisionRisk["slightlylow"] ),
    Rule( closingSpeed["decreasingFast"] & opponentGap["veryClose"], collisionRisk["low"] ),
    Rule( closingSpeed["decreasingVeryFast"] & opponentGap["veryClose"], collisionRisk["veryLow"] ),

    Rule( closingSpeed["increasingFast"] & opponentGap["close"], collisionRisk["veryHigh"] ),
    Rule( closingSpeed["increasingSlow"] & opponentGap["close"], collisionRisk["high"] ),
    Rule( closingSpeed["noChange"] & opponentGap["close"], collisionRisk["slighltyHigh"] ),
    Rule( closingSpeed["decreasingSlow"] & opponentGap["close"], collisionRisk["medium"] ),
    Rule( closingSpeed["decreasingMedium"] & opponentGap["close"], collisionRisk["low"] ),
    Rule( closingSpeed["decreasingFast"] & opponentGap["close"], collisionRisk["low"] ),
    Rule( closingSpeed["decreasingVeryFast"] & opponentGap["close"], collisionRisk["veryLow"] ),

    Rule( closingSpeed["increasingFast"] & opponentGap["moderate"], collisionRisk["high"] ),
    Rule( closingSpeed["increasingSlow"] & opponentGap["moderate"], collisionRisk["slighltyHigh"] ),
    Rule( closingSpeed["noChange"] & opponentGap["moderate"], collisionRisk["medium"] ),
    Rule( closingSpeed["decreasingSlow"] & opponentGap["moderate"], collisionRisk["slightlylow"] ),
    Rule( closingSpeed["decreasingMedium"] & opponentGap["moderate"], collisionRisk["low"] ),
    Rule( closingSpeed["decreasingFast"] & opponentGap["moderate"], collisionRisk["veryLow"] ),
    Rule( closingSpeed["decreasingVeryFast"] & opponentGap["moderate"], collisionRisk["veryLow"] ),

    Rule( closingSpeed["increasingFast"] & opponentGap["far"], collisionRisk["slighltyHigh"] ),
    Rule( closingSpeed["increasingSlow"] & opponentGap["far"], collisionRisk["slighltyHigh"] ),
    Rule( closingSpeed["noChange"] & opponentGap["far"], collisionRisk["slightlylow"] ),
    Rule( closingSpeed["decreasingSlow"] & opponentGap["far"], collisionRisk["low"] ),
    Rule( closingSpeed["decreasingMedium"] & opponentGap["far"], collisionRisk["low"] ),
    Rule( closingSpeed["decreasingFast"] & opponentGap["far"], collisionRisk["veryLow"] ),
    Rule( closingSpeed["decreasingVeryFast"] & opponentGap["far"], collisionRisk["veryLow"] ),

    Rule( closingSpeed["increasingFast"] & opponentGap["veryFar"], collisionRisk["medium"] ),
    Rule( closingSpeed["increasingSlow"] & opponentGap["veryFar"], collisionRisk["medium"] ),
    Rule( closingSpeed["noChange"] & opponentGap["veryFar"], collisionRisk["slightlylow"] ),
    Rule( closingSpeed["decreasingSlow"] & opponentGap["veryFar"], collisionRisk["low"] ),
    Rule( closingSpeed["decreasingMedium"] & opponentGap["veryFar"], collisionRisk["low"] ),
    Rule( closingSpeed["decreasingFast"] & opponentGap["veryFar"], collisionRisk["veryLow"] ),
    Rule( closingSpeed["decreasingVeryFast"] & opponentGap["veryFar"], collisionRisk["veryLow"] )
]

collisionRiskSystem = ControlSystem(rules)
collisionRiskSimulation = ControlSystemSimulation(collisionRiskSystem)

def fuzzyCollisionRisk(opponentGap: float, closingSpeed: float) -> float : 
    collisionRiskSimulation.input["opponentGap"] = opponentGap
    collisionRiskSimulation.input["closingSpeed"] = closingSpeed

    collisionRiskSimulation.compute()

    return collisionRiskSimulation.output["collisionRisk"]