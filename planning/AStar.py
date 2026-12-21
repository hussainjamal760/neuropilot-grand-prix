from heapq import heappop, heappush
from math import sqrt
from typing import Callable

Point = tuple[int, int]

def aStar[T](
    neighbours: Callable[[T], list[tuple[T, float]]],
    start: T,
    goal: T,
    heuristic: Callable[[T], float],
) -> tuple[list[tuple[T, float]], int]:
    queue: list[tuple[float, float, T]] = [(heuristic(start), 0.0, start)]
    path: list[tuple[T, T, float]] = []
    visited: set[T] = set()
    best_cost: dict[T, float] = {start: 0.0}

    while len(queue) != 0:
        _, cost, node = heappop(queue)

        if node in visited:
            continue
        visited.add(node)

        if node == goal:
            return reconstructPath(path, (goal, cost)), len(visited)

        for neighbour, weight in neighbours(node):
            if neighbour in visited:
                continue

            gOfN: float = cost + weight
            if gOfN < best_cost.get(neighbour, float("inf")):
                best_cost[neighbour] = gOfN
                fOfN: float = gOfN + heuristic(neighbour)
                path.append((node, neighbour, cost))
                heappush(queue, (fOfN, gOfN, neighbour))

    return [], len(visited)


def reconstructPath[T](
    path: list[tuple[T, T, float]],
    start: tuple[T, float],
) -> list[tuple[T, float]]:
    constructedPath: list[tuple[T, float]] = [start]
    currentNode: T = start[0]

    for segment in reversed(path):
        if segment[1] == currentNode:
            currentNode = segment[0]
            constructedPath.insert(0, (currentNode, segment[2]))

    return constructedPath


operations: list[tuple[int, int, float]] = [
    (-1, 0, 1.0),
    (+1, 0, 1.0),
    (0, -1, 1.0),
    (0, +1, 1.0),
    (-1, -1, 1.414),
    (-1, +1, 1.414),
    (+1, -1, 1.414),
    (+1, +1, 1.414),
]


def getNextPositionsAndWeight(
    currentPosition: Point,
    grid: list[list[int]],
) -> list[tuple[Point, float]]:
    nextPositionAndWeights: list[tuple[Point, float]] = []
    yRange = range(len(grid))

    for operation in operations:
        newPosition = (currentPosition[0] + operation[0], currentPosition[1] + operation[1])

        if newPosition[1] in yRange and newPosition[0] in range(len(grid[newPosition[1]])):
            isWall: bool = grid[newPosition[1]][newPosition[0]] == 1

            if not isWall:
                nextPositionAndWeights.append((newPosition, operation[2]))

    return nextPositionAndWeights


def euclideanDistance(current: Point, goal: Point) -> float:
    return sqrt((current[0] - goal[0]) ** 2 + (current[1] - goal[1]) ** 2)