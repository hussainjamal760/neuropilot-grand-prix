from math import atan2, cos, hypot, sin
from typing import Any

import numpy as np
from common.domain.constants import HALF_TRACK_WIDTH, OBSTACLE_RADIUS
from planning.AStar import aStar, euclideanDistance, getNextPositionsAndWeight

Point = tuple[int, int]
Obstacles = list[tuple[float, float, float]]

def getSteerBias(
    carXCord: float,
    carYCord: float,
    carDirection: float,
    obstacles: Obstacles,
    obstacleRadius: float = OBSTACLE_RADIUS,
    trackHalfWidth: float = HALF_TRACK_WIDTH,
    lateralOffset: float = 0.0,
    track: Any = None,
) -> float:

    # dividing world into 1m by 1m block
    # Pdf says to look 20 meter ahead so 20 col
    # Track is 12 meter wide from -6 to 6
    cellSize: float = 1.0
    cols: int = int(20 * 1 / cellSize) 
    rows = int(12 * 1 / cellSize)
    midRow = rows // 2

    if track is not None:
        grid = createTrackGridFromTrack(track, carXCord, carYCord, carDirection, cellSize, cols, rows, midRow)
    else:
        grid = createTrackBoundaryGrid(trackHalfWidth, lateralOffset, cellSize, cols, rows, midRow)
    grid = addObstaclesToGrid(carXCord, carYCord, carDirection, obstacles, obstacleRadius, cellSize, cols, rows, midRow, grid)

    start: Point = (0, midRow)
    grid[start[1]][start[0]] = 0
    goal = chooseGoal(grid, cols, rows, midRow)
    if goal is None:
        return 0.0

    path, _ = aStar(
        neighbours = lambda position: getNextPositionsAndWeight(position, grid),
        start = start,
        goal = goal,
        heuristic = lambda position: euclideanDistance(position, goal),
    )

    if len(path) < 2:
        return 0.0

    return calculateSteerBias(cellSize, midRow, path, grid)

def chooseGoal(grid: list, cols: int, rows: int, midRow: int) -> Point | None:
    """Farthest column with free road; aim at the middle of its widest free run."""
    for col in range(cols - 1, 0, -1):
        runs: list[list[int]] = []
        for row in range(rows):
            if grid[row][col] == 0:
                if runs and runs[-1][-1] == row - 1:
                    runs[-1].append(row)
                else:
                    runs.append([row])
        if runs:
            widest = max(runs, key=len)
            return (col, widest[len(widest) // 2])
    return None


def hasLineOfSight(grid: list, start: Point, end: Point, samplesPerCell: int = 4) -> bool:
    """True when the straight segment between two cells crosses no blocked cell."""
    (x0, y0), (x1, y1) = start, end
    steps = max(1, int(max(abs(x1 - x0), abs(y1 - y0)) * samplesPerCell))
    for i in range(steps + 1):
        t = i / steps
        col = int(round(x0 + (x1 - x0) * t))
        row = int(round(y0 + (y1 - y0) * t))
        if grid[row][col] == 1:
            return False
    return True


def calculateSteerBias(cellSize: float, midRow: int, path: list[tuple[Point, float]], grid: list | None = None):
    """
    Pure pursuit on the A* path. A grid path hugs obstacles and turns at the
    last moment, so aim at the farthest path point still in straight line of
    sight (string pulling); that starts the swerve early and smoothly.
    """
    targetPos = path[min(3, len(path) - 1)][0]
    if grid is not None:
        start = path[0][0]
        for point, _ in path[1:]:
            if not hasLineOfSight(grid, start, point):
                break
            targetPos = point

    targetXPos = targetPos[0] * cellSize
    targetyPos = (targetPos[1] - midRow) * cellSize

    angle = atan2(targetyPos, max(targetXPos, 0.1))

    return max(-1.0, min(1.0, angle / 0.5))

def addObstaclesToGrid(
    carXPos: float, 
    carYPos: float, 
    carDirection: float, 
    obstacles: Obstacles, 
    obstacleRadius: float,
    cellSize: float, 
    cols: int, 
    rows: int, 
    midRow: int, 
    grid: list
):
    for obstacleCol, obstacleRow, obstacleSize in obstacles:
        xDifference = obstacleCol - carXPos
        yDifference = obstacleRow - carYPos
        
        xPos = xDifference * cos(-carDirection) - yDifference * sin(-carDirection)
        yPos = xDifference * sin(-carDirection) + yDifference * cos(-carDirection)

        safeRadius = obstacleSize + obstacleRadius

        for row in range(rows):
            for col in range(cols):

                columnXPos = col * cellSize
                columnYPos = (row - midRow) * cellSize

                if hypot(columnXPos - xPos, columnYPos - yPos) <= safeRadius:
                    grid[row][col] = 1

    return grid

def createTrackGridFromTrack(track, carXPos, carYPos, carDirection, cellSize, cols, rows, midRow, margin: float = 1.2):
    """Block every cell whose world position lies outside the real (curved) track, minus a margin."""
    colIdx, rowIdx = np.meshgrid(np.arange(cols), np.arange(rows))
    localX = colIdx * cellSize
    localY = (rowIdx - midRow) * cellSize
    cosH, sinH = cos(carDirection), sin(carDirection)
    worldX = carXPos + localX * cosH - localY * sinH
    worldY = carYPos + localX * sinH + localY * cosH
    points = np.stack([worldX.ravel(), worldY.ravel()], axis=1)

    deltas = points[:, None, :] - track.centerline[None, :, :]
    nearest = np.argmin(np.einsum("pnk,pnk->pn", deltas, deltas), axis=1)
    disp = points - track.centerline[nearest]
    lateral = np.einsum("pk,pk->p", disp, track.right_normals[nearest])
    blocked = (np.abs(lateral) > track.half_width - margin).reshape(rows, cols)
    return blocked.astype(int).tolist()


def createTrackBoundaryGrid(trackHalfWidth, lateralOffset, cellSize, cols, rows, midRow):
    grid = [[0 for _ in range(cols)] for _ in range(rows)]

    for row in range(rows):
        yPos = (row - midRow) * cellSize

        if abs(yPos + lateralOffset) > (trackHalfWidth - 0.8):
            for col in range(cols):
                grid[row][col] = 1

    return grid


# --- Track-frame (Frenet) planner -------------------------------------------
# Columns are metres ahead along the centerline, rows are lateral offset. In
# this frame a curved road is a straight corridor, so the A* path stays valid
# through corners where the car-frame grid above breaks down.

FRENET_LOOKAHEAD = 24  # metres of road planned
FRENET_ROW_STEP = 0.5  # metres per lateral row
CAR_HALF_WIDTH_MARGIN = 2.0  # car half width plus clearance, metres


def planLateralTarget(
    track: Any,
    carS: float,
    carLateral: float,
    obstacles: Obstacles,
    wallMargin: float = 1.2,
    pursuitDistance: float = 9.0,
) -> tuple[float, list[tuple[float, float]]] | None:
    """
    Plan around obstacles in the track frame.

    Returns (target lateral offset at `pursuitDistance`, path as [(ds, lateral)])
    or None when no obstacle is on the planned stretch or no path exists.
    """
    cols = FRENET_LOOKAHEAD
    halfWidth = track.half_width
    rows = int(round(2 * halfWidth / FRENET_ROW_STEP)) + 1

    def rowOf(lateral: float) -> int:
        return int(round((lateral + halfWidth) / FRENET_ROW_STEP))

    def lateralOf(row: int) -> float:
        return row * FRENET_ROW_STEP - halfWidth

    grid = [[1 if abs(lateralOf(r)) > halfWidth - wallMargin else 0 for _ in range(cols)] for r in range(rows)]

    anyObstacle = False
    nearestObstacleDs = float("inf")
    for ox, oy, radius in obstacles:
        obstacleS, obstacleLateral, _ = track.project_point(ox, oy)
        ds = track.signed_progress(carS, obstacleS)
        if ds < -radius - 2.0 or ds > cols + radius:
            continue
        anyObstacle = True
        if ds >= 0.0:
            nearestObstacleDs = min(nearestObstacleDs, ds)
        reach = radius + CAR_HALF_WIDTH_MARGIN
        for r in range(rows):
            for c in range(cols):
                if hypot(c - ds, lateralOf(r) - obstacleLateral) <= reach:
                    grid[r][c] = 1
    if not anyObstacle:
        return None

    startRow = max(0, min(rows - 1, rowOf(carLateral)))
    start: Point = (0, startRow)
    grid[startRow][0] = 0
    goal = chooseGoal(grid, cols, rows, rows // 2)
    if goal is None:
        return None

    # Lateral moves cost a little extra so the path prefers smooth lines
    def neighbours(position: Point) -> list[tuple[Point, float]]:
        result = []
        for (nx, ny), weight in getNextPositionsAndWeight(position, grid):
            if nx < position[0]:
                continue  # never plan backwards along the road
            result.append(((nx, ny), weight * (1.0 if ny == position[1] else 1.2)))
        return result

    path, _ = aStar(
        neighbours=neighbours,
        start=start,
        goal=goal,
        heuristic=lambda position: euclideanDistance(position, goal) * 0.5,
    )
    if len(path) < 2:
        return None

    # Grid A* is indifferent to *where* it swerves and usually swerves late.
    # Aim at the lateral the path holds while passing the nearest obstacle
    # ahead, so the car lines up early; otherwise do pure pursuit.
    pathMetres = [(float(c), lateralOf(r)) for (c, r), _ in path]
    if nearestObstacleDs < float("inf"):
        passing = [lat for ds, lat in pathMetres if abs(ds - nearestObstacleDs) <= 1.0]
        if passing:
            return max(passing, key=lambda lat: abs(lat - carLateral)), pathMetres

    target = path[1][0]
    for point, _ in path[1:]:
        if point[0] > pursuitDistance or not hasLineOfSight(grid, start, point):
            break
        target = point
    return lateralOf(target[1]), pathMetres
