/* =============================================================
   AEGIS · DISASTER LOGISTICS COMMAND CENTER  —  core logic
   ============================================================= */

const GRID_SIZE = 10;

/* ---- terrain map for the Changi / Tampines district ----
   The 'E' cells form ONE continuous arterial — an unbroken
   expressway line standing in for the PIE / ECP corridor. It
   runs from Changi Airport (top-left), bends east and south
   through the Supply Depot, and feeds down into Changi General
   Hospital (bottom-right), so the low-friction road is coherent.
   Each character maps to a terrainType:
     A = airport     E = expressway
     H = hospital    R = residential
     D = depot       (mandatory supply waypoint at x=5, y=4)
*/
const TERRAIN_LAYOUT = [
  "AAEEEEEEER",
  "RRRRRRRRER",
  "RRRRRRRRER",
  "RRRRREEEER",
  "RRRRRDERRR",
  "RRRRREERRR",
  "RRRRRRERRR",
  "RRRRRRERRR",
  "RRRRRREEER",
  "RRRRRRRREH",
];

const TERRAIN_BY_CODE = {
  A: "airport",
  E: "expressway",
  H: "hospital",
  R: "residential",
  D: "depot",
};

/* friction (movement cost) per terrain — open roads = 1 */
const FRICTION_BY_TERRAIN = {
  expressway: 1,
  residential: 2,
  airport: 1,
  hospital: 1,
  depot: 1,
};

/* fixed mission coordinates */
const AIRPORT_POS  = { x: 0, y: 0 };
const DEPOT_POS    = { x: 5, y: 4 };
const HOSPITAL_POS = { x: GRID_SIZE - 1, y: GRID_SIZE - 1 };

/* =============================================================
   1. STATE — 2D array of smart cell objects
   ============================================================= */
let gridState = [];

/* holds the most recently calculated BFS path as an array of
   {x, y} objects (airport -> hospital). Empty when no route. */
let currentRoute = [];

/* holds the active monsoon timer so it can be cancelled mid-event.
   null whenever no climate event is running. */
let floodIntervalTracker = null;

function buildGridState() {
  const grid = [];
  for (let y = 0; y < GRID_SIZE; y++) {
    const row = [];
    for (let x = 0; x < GRID_SIZE; x++) {
      const code = TERRAIN_LAYOUT[y][x];
      const terrainType = TERRAIN_BY_CODE[code];

      // base elevation from the standard formula
      let elevation = ((x + y) % 5) + 1;        // integer 1–5

      /* --- TOPOGRAPHICAL PATCH: airport spawn-trap fix ---
         The two immediate exit nodes from Changi Airport,
         (1,0) and (0,1), are forced to elevation 5 so they
         resist the Monsoon flood (which rises to elevation 3).
         This guarantees Dijkstra a valid path off the origin
         into the deeper urban grid. friction and terrainType
         are left untouched — these cells are simply raised. */
      if ((x === 1 && y === 0) || (x === 0 && y === 1)) {
        elevation = 5;
      }

      row.push({
        coordinate: `${x},${y}`,
        terrainType: terrainType,
        elevation: elevation,
        friction: FRICTION_BY_TERRAIN[terrainType],
        isFlooded: false,
        isBlocked: false,
      });
    }
    grid.push(row);
  }
  return grid;
}

/* convenience flags for the three named endpoints */
function isAirportEndpoint(x, y) {
  return x === AIRPORT_POS.x && y === AIRPORT_POS.y;
}
function isDepotEndpoint(x, y) {
  return x === DEPOT_POS.x && y === DEPOT_POS.y;
}
function isHospitalEndpoint(x, y) {
  return x === HOSPITAL_POS.x && y === HOSPITAL_POS.y;
}

/* =============================================================
   2. RENDER — paint the gridState into the DOM
   ============================================================= */
const gridEl = document.getElementById("grid");

function renderGrid() {
  gridEl.innerHTML = "";
  for (let y = 0; y < GRID_SIZE; y++) {
    for (let x = 0; x < GRID_SIZE; x++) {
      const cell = gridState[y][x];
      const div = document.createElement("div");
      div.className = "cell t-" + cell.terrainType;
      div.dataset.x = x;
      div.dataset.y = y;

      if (isAirportEndpoint(x, y)) {
        div.classList.add("endpoint-airport");
        div.title = "Changi Airport — Supply Origin";
      } else if (isDepotEndpoint(x, y)) {
        div.classList.add("endpointDepot");
        div.title = "Supply Depot — Mandatory Waypoint";
      } else if (isHospitalEndpoint(x, y)) {
        div.classList.add("endpoint-hospital");
        div.title = "Changi General Hospital — Destination";
      } else {
        div.title =
          `(${cell.coordinate}) ${cell.terrainType} · ` +
          `elev ${cell.elevation} · friction ${cell.friction}`;
      }

      if (cell.isFlooded) div.classList.add("flooded");
      if (cell.isBlocked) div.classList.add("blocked");

      div.addEventListener("click", () => handleCellClick(x, y));
      gridEl.appendChild(div);
    }
  }

  // overlay the active BFS route on top of everything else
  for (const step of currentRoute) {
    const routeCell = gridEl.querySelector(
      `.cell[data-x="${step.x}"][data-y="${step.y}"]`
    );
    if (routeCell) routeCell.classList.add("activeRoute");
  }

  updateHUD();
}

/* =============================================================
   3. INTERACTION — click a cell to toggle isBlocked
   ============================================================= */
function handleCellClick(x, y) {
  // the three mission endpoints cannot be blocked
  if (isAirportEndpoint(x, y) || isDepotEndpoint(x, y) ||
      isHospitalEndpoint(x, y)) return;

  const cell = gridState[y][x];
  cell.isBlocked = !cell.isBlocked;
  calculateRoute();   // re-plan the route after the obstacle changes
  renderGrid();
}

/* =============================================================
   3b. THE BRAIN — reusable Dijkstra pathfinder
   ----------------------------------------------------------------
   runDijkstra(start, goal) finds the LEAST-COST route between any
   two coordinates. Rather than counting cells, it sums each cell's
   `friction` integer, so the route returned is the cheapest to
   traverse. Cells where isBlocked or isFlooded is true are ignored.
   Movement is restricted to 4 directions — no diagonals.

   Returns: { found: bool, path: [{x,y}...], cost: number }
            path is start -> goal; cost is total cumulative friction.
   ============================================================= */
function runDijkstra(start, goal) {
  // a cell is traversable if it is on-grid and free of hazards
  const isPassable = (x, y) => {
    if (x < 0 || y < 0 || x >= GRID_SIZE || y >= GRID_SIZE) return false;
    const cell = gridState[y][x];
    return !cell.isBlocked && !cell.isFlooded;
  };

  // 4-directional neighbours: up, down, left, right (no diagonals)
  const MOVES = [
    { dx: 0, dy: -1 },  // up
    { dx: 0, dy: 1 },   // down
    { dx: -1, dy: 0 },  // left
    { dx: 1, dy: 0 },   // right
  ];

  /* --- cost tracking -------------------------------------------------
     distCost[key]  = cheapest known cumulative cost to reach that cell
     cameFrom[key]  = breadcrumb to the previous cell on the best route
     A cell is "settled" once popped from the priority queue. */
  const distCost = {};
  const cameFrom = {};
  const settled  = new Set();

  for (let y = 0; y < GRID_SIZE; y++) {
    for (let x = 0; x < GRID_SIZE; x++) {
      distCost[`${x},${y}`] = Infinity;
    }
  }
  // entering the start cell costs nothing — it is this leg's origin
  distCost[`${start.x},${start.y}`] = 0;

  /* --- priority queue ------------------------------------------------
     A simple array of {x, y, cost} entries. We always extract the
     entry with the lowest cumulative cost — the heart of Dijkstra. */
  const pq = [{ x: start.x, y: start.y, cost: 0 }];

  const extractCheapest = () => {
    let bestIdx = 0;
    for (let i = 1; i < pq.length; i++) {
      if (pq[i].cost < pq[bestIdx].cost) bestIdx = i;
    }
    return pq.splice(bestIdx, 1)[0];
  };

  let found = false;

  while (pq.length > 0) {
    const node = extractCheapest();
    const nodeKey = `${node.x},${node.y}`;

    // a stale queue entry (already settled at a lower cost) — skip it
    if (settled.has(nodeKey)) continue;
    settled.add(nodeKey);

    // destination locked — its cumulative cost is now final
    if (node.x === goal.x && node.y === goal.y) {
      found = true;
      break;
    }

    for (const move of MOVES) {
      const nx = move.dx + node.x;
      const ny = move.dy + node.y;
      const key = `${nx},${ny}`;

      if (!isPassable(nx, ny)) continue;
      if (settled.has(key)) continue;

      // cost to ENTER the neighbour = that cell's friction integer
      const enterCost = gridState[ny][nx].friction;
      const newCost = node.cost + enterCost;

      // found a cheaper way into this neighbour — relax the edge
      if (newCost < distCost[key]) {
        distCost[key] = newCost;
        cameFrom[key] = { x: node.x, y: node.y };
        pq.push({ x: nx, y: ny, cost: newCost });
      }
    }
  }

  if (!found) {
    return { found: false, path: [], cost: Infinity };
  }

  // walk the breadcrumb trail backwards: goal -> start
  const path = [];
  let step = goal;
  while (step) {
    path.push(step);
    step = cameFrom[`${step.x},${step.y}`];
  }
  path.reverse();   // flip to start -> goal

  return {
    found: true,
    path: path,
    cost: distCost[`${goal.x},${goal.y}`],
  };
}

/* =============================================================
   3c. MISSION PLANNER — mandatory Supply Depot waypoint
   ----------------------------------------------------------------
   Routes in two sequential legs:
     Leg 1: Airport -> Supply Depot
     Leg 2: Supply Depot -> Hospital
   The legs are concatenated into one master route (the depot cell
   is shared, so it is not duplicated), and the two friction costs
   are summed. Either leg failing aborts the whole calculation.
   ============================================================= */
function calculateRoute() {
  const startTime = performance.now();

  // --- Leg One: Airport -> Depot ---
  const legOne = runDijkstra(AIRPORT_POS, DEPOT_POS);
  if (!legOne.found) {
    // the depot itself cannot be reached
    currentRoute = [];
    const elapsed = performance.now() - startTime;
    updateRouteHUD(null, elapsed, "DEPOT ISOLATED");
    return;
  }

  // --- Leg Two: Depot -> Hospital ---
  const legTwo = runDijkstra(DEPOT_POS, HOSPITAL_POS);
  if (!legTwo.found) {
    // depot is fine, but the hospital is cut off beyond it
    currentRoute = [];
    const elapsed = performance.now() - startTime;
    updateRouteHUD(null, elapsed, "DESTINATION UNREACHABLE");
    return;
  }

  // --- both legs succeeded: stitch into one master route ---
  // legTwo starts AT the depot, which is also the last cell of
  // legOne — slice(1) drops that duplicate so the depot appears once.
  const masterRoute = legOne.path.concat(legTwo.path.slice(1));
  const totalCost = legOne.cost + legTwo.cost;

  currentRoute = masterRoute;

  const elapsedMs = performance.now() - startTime;
  updateRouteHUD(totalCost, elapsedMs, "MULTI STAGE SUPPLY ROUTE SECURED");
}

/* =============================================================
   4. CRISIS CONSOLE behaviours
   ============================================================= */

// MONSOON FLOOD — a dynamic, time-based climate event.
// Water rises in three phases; Dijkstra re-plans the corridor
// in real time as each new band of low ground floods over.
function triggerMonsoonFlood() {
  // cancel any monsoon already in progress before starting a new one
  if (floodIntervalTracker !== null) {
    clearTimeout(floodIntervalTracker);
    floodIntervalTracker = null;
  }

  // flood every cell at exactly the given elevation (endpoints immune)
  const floodElevation = (targetElevation) => {
    for (let y = 0; y < GRID_SIZE; y++) {
      for (let x = 0; x < GRID_SIZE; x++) {
        if (isAirportEndpoint(x, y) ||
            isDepotEndpoint(x, y) ||
            isHospitalEndpoint(x, y)) continue;
        const cell = gridState[y][x];
        if (cell.elevation === targetElevation) {
          cell.isFlooded = true;
        }
      }
    }
    calculateRoute();
    renderGrid();
  };

  // operator feedback — flashing red warning while water is rising
  const footerEl = document.querySelector(".hud-footer p");
  footerEl.textContent = "CLIMATE EVENT IN PROGRESS — RECALCULATING ROUTES";
  footerEl.classList.add("climate-warning");

  /* --- progressive timeline (chained setTimeout) ---
     Each phase stores its handle in floodIntervalTracker so the
     whole sequence can be aborted by Clear All at any moment. */

  // Phase 1 — t = 1s : elevation exactly 1 floods
  floodIntervalTracker = setTimeout(() => {
    floodElevation(1);

    // Phase 2 — t = 3s : elevation exactly 2 floods
    floodIntervalTracker = setTimeout(() => {
      floodElevation(2);

      // Phase 3 — t = 5s : elevation exactly 3 floods
      floodIntervalTracker = setTimeout(() => {
        // climate event over — clear the timer + flashing warning
        // BEFORE the final recalculation, so updateRouteHUD is free
        // to write the standard status message back to the footer.
        floodIntervalTracker = null;
        footerEl.classList.remove("climate-warning");

        floodElevation(3);   // also re-runs calculateRoute -> footer reset
      }, 2000);   // 3s after Phase 2 -> 5s total

    }, 2000);     // 2s after Phase 1 -> 3s total

  }, 1000);       // 1s after trigger -> Phase 1
}

// EXPRESSWAY COLLISION — block a random run of expressway cells
function triggerExpresswayCollision() {
  const expressways = [];
  for (let y = 0; y < GRID_SIZE; y++) {
    for (let x = 0; x < GRID_SIZE; x++) {
      if (isAirportEndpoint(x, y) || isHospitalEndpoint(x, y)) continue;
      if (gridState[y][x].terrainType === "expressway") {
        expressways.push(gridState[y][x]);
      }
    }
  }
  if (expressways.length === 0) return;
  // pick a small cluster (3 cells) to mark as collision blockages
  for (let i = 0; i < 3 && expressways.length > 0; i++) {
    const idx = Math.floor(Math.random() * expressways.length);
    expressways[idx].isBlocked = true;
    expressways.splice(idx, 1);
  }
  calculateRoute();
  renderGrid();
}

// CLEAR ALL — reset every hazard flag and abort any climate event
function clearAll() {
  // halt a monsoon in progress so rising water stops immediately
  if (floodIntervalTracker !== null) {
    clearTimeout(floodIntervalTracker);
    floodIntervalTracker = null;
  }
  // drop the flashing climate warning if it is showing
  document.querySelector(".hud-footer p")
    .classList.remove("climate-warning");

  for (let y = 0; y < GRID_SIZE; y++) {
    for (let x = 0; x < GRID_SIZE; x++) {
      gridState[y][x].isFlooded = false;
      gridState[y][x].isBlocked = false;
    }
  }
  calculateRoute();
  renderGrid();
}

/* =============================================================
   5. HUD — live hazard counts + route readouts
   ============================================================= */

// hazard counters only — does NOT touch the route readouts
function updateHUD() {
  let blocked = 0, flooded = 0;
  for (let y = 0; y < GRID_SIZE; y++) {
    for (let x = 0; x < GRID_SIZE; x++) {
      if (gridState[y][x].isBlocked) blocked++;
      if (gridState[y][x].isFlooded) flooded++;
    }
  }
  document.getElementById("blocked-count").textContent = blocked;
  document.getElementById("flooded-count").textContent = flooded;
}

/* updates the three primary HUD readouts after a Dijkstra run.
   cost:        total cumulative friction cost, or null when aborted.
   elapsedMs:   time for the full two-leg priority-queue computation.
   statusMsg:   footer text — on failure it doubles as the error label. */
function updateRouteHUD(cost, elapsedMs, statusMsg) {
  const speedEl   = document.getElementById("calc-speed");
  const distEl    = document.getElementById("route-distance");
  const supplyEl  = document.getElementById("supply-level");
  const footerEl  = document.querySelector(".hud-footer p");

  // calculation speed — always reported (priority-queue loop timing)
  speedEl.textContent = elapsedMs.toFixed(3) + " ms";

  /* while a monsoon is rising, the footer is owned by the flashing
     climate warning — don't let route updates overwrite that text. */
  const floodActive = floodIntervalTracker !== null;

  if (cost === null) {
    // a leg failed — show the specific abort reason
    distEl.textContent = "⚠ " + statusMsg;
    distEl.classList.add("hud-error");
    supplyEl.textContent = "0 %";
    if (!floodActive) footerEl.textContent = statusMsg;
  } else {
    // cumulative friction cost of the cheapest two-leg route
    distEl.textContent = cost + " cost";
    distEl.classList.remove("hud-error");
    // supply level falls as the route gets more expensive (cosmetic)
    const supply = Math.max(0, 100 - (cost - 24) * 3);
    supplyEl.textContent = Math.min(100, supply) + " %";
    if (!floodActive) footerEl.textContent = statusMsg;
  }
}

/* =============================================================
   6. CLOCK — small ambient detail in the top bar
   ============================================================= */
function tickClock() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  document.getElementById("clock").textContent =
    `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

/* =============================================================
   7. INIT
   ============================================================= */
function init() {
  gridState = buildGridState();
  calculateRoute();   // plot the initial supply corridor
  renderGrid();

  document.getElementById("btn-flood")
    .addEventListener("click", triggerMonsoonFlood);
  document.getElementById("btn-collision")
    .addEventListener("click", triggerExpresswayCollision);
  document.getElementById("btn-clear")
    .addEventListener("click", clearAll);

  tickClock();
  setInterval(tickClock, 1000);
}

document.addEventListener("DOMContentLoaded", init);
