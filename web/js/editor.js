// Track editor: click to place the corners of a circuit, drag to move them,
// then add tyre stacks. The circuit is a closed Catmull-Rom spline through the points.
import { Track } from "./sim.js";

const SIZE = 320; // metres shown across the editor
const STORE = "neuropilot-custom-tracks";

export function loadCustomTracks() {
  try {
    const list = JSON.parse(localStorage.getItem(STORE) || "[]");
    return Array.isArray(list) ? list.filter((t) => Array.isArray(t.controlPoints) && t.controlPoints.length >= 4) : [];
  } catch {
    return [];
  }
}
function saveCustomTracks(list) {
  try { localStorage.setItem(STORE, JSON.stringify(list)); } catch { /* storage unavailable */ }
}

// A circuit is usable if no two far-apart stretches of road come within a track width of each other
export function checkTrack(points) {
  if (points.length < 5) return { ok: false, why: "Place at least 5 corners." };
  let track;
  try { track = new Track(points); } catch { return { ok: false, why: "That shape could not be turned into a circuit." }; }
  const c = track.centerline;
  const N = c.length;
  const clearance = track.halfWidth * 2 + 3;
  for (let i = 0; i < N; i += 2) {
    for (let j = i + 12; j < N; j += 2) {
      if (N - (j - i) < 12) continue;
      if (Math.hypot(c[i][0] - c[j][0], c[i][1] - c[j][1]) < clearance) {
        return { ok: false, why: "Two parts of the road are too close or cross. Spread the corners out.", at: c[i] };
      }
    }
  }
  if (track.totalLength < 250) return { ok: false, why: "The lap is under 250 m. Make it bigger." };
  return { ok: true, track };
}

export function openEditor({ dialog, onUse }) {
  const canvas = dialog.querySelector("canvas");
  const status = dialog.querySelector("[data-status]");
  const tool = () => dialog.querySelector("input[name=edtool]:checked").value;
  const nameInput = dialog.querySelector("#edName");
  let points = [];
  let stacks = [];
  let drag = -1;
  let problem = null;

  const toWorld = (px, py) => {
    const r = canvas.getBoundingClientRect();
    return [((px - r.left) / r.width - 0.5) * SIZE, ((py - r.top) / r.height - 0.5) * SIZE];
  };
  const toPx = (x, y, w) => [(x / SIZE + 0.5) * w, (y / SIZE + 0.5) * w];

  function draw() {
    const dpr = Math.min(2, devicePixelRatio || 1);
    const w = canvas.clientWidth;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(w * dpr);
    const g = canvas.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = "#4a8a3a";
    g.fillRect(0, 0, w, w);
    g.strokeStyle = "rgba(255,255,255,.08)";
    for (let m = -SIZE / 2; m <= SIZE / 2; m += 20) {
      const [a] = toPx(m, 0, w);
      g.beginPath(); g.moveTo(a, 0); g.lineTo(a, w); g.stroke();
      g.beginPath(); g.moveTo(0, a); g.lineTo(w, a); g.stroke();
    }
    const check = points.length >= 5 ? checkTrack(points) : null;
    problem = check && !check.ok ? check : null;
    if (check?.track) {
      const t = check.track;
      const k = w / SIZE;
      g.lineJoin = "round";
      g.beginPath();
      t.centerline.forEach(([x, y], i) => { const [a, b] = toPx(x, y, w); i ? g.lineTo(a, b) : g.moveTo(a, b); });
      g.closePath();
      g.strokeStyle = "#e9ecef";
      g.lineWidth = (t.halfWidth * 2 + 1.6) * k;
      g.stroke();
      g.strokeStyle = "#3b3e43";
      g.lineWidth = t.halfWidth * 2 * k;
      g.stroke();
      const [sx, sy] = toPx(...t.centerline[0], w);
      g.fillStyle = "#fff";
      g.fillRect(sx - 3, sy - 3, 6, 6);
    } else if (points.length > 1) {
      g.strokeStyle = "rgba(255,255,255,.6)";
      g.setLineDash([6, 6]);
      g.beginPath();
      points.forEach(([x, y], i) => { const [a, b] = toPx(x, y, w); i ? g.lineTo(a, b) : g.moveTo(a, b); });
      g.stroke();
      g.setLineDash([]);
    }
    if (problem?.at) {
      const [a, b] = toPx(...problem.at, w);
      g.strokeStyle = "#ff4a4a";
      g.lineWidth = 3;
      g.beginPath(); g.arc(a, b, 16, 0, Math.PI * 2); g.stroke();
    }
    for (const [x, y, r] of stacks) {
      const [a, b] = toPx(x, y, w);
      g.fillStyle = "#d7262b";
      g.beginPath(); g.arc(a, b, Math.max(3, (r * w) / SIZE), 0, Math.PI * 2); g.fill();
    }
    points.forEach(([x, y], i) => {
      const [a, b] = toPx(x, y, w);
      g.fillStyle = i === 0 ? "#f2c230" : "#fff";
      g.beginPath(); g.arc(a, b, 7, 0, Math.PI * 2); g.fill();
      g.fillStyle = "#16181b";
      g.font = "600 10px Saira, sans-serif";
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText(String(i + 1), a, b);
    });
    const len = check?.track ? ` Lap length ${Math.round(check.track.totalLength)} m.` : "";
    status.textContent = points.length < 5
      ? `Click to place corners in driving order (${points.length} of at least 5).`
      : problem ? problem.why : `Ready.${len} ${stacks.length} tyre stack${stacks.length === 1 ? "" : "s"}.`;
    dialog.querySelector("#edUse").disabled = !!problem || points.length < 5;
  }

  const near = (x, y) => points.findIndex(([px, py]) => Math.hypot(px - x, py - y) < 8);
  canvas.onpointerdown = (e) => {
    const [x, y] = toWorld(e.clientX, e.clientY);
    if (tool() === "stack") {
      const check = checkTrack(points);
      if (!check.ok) return;
      const [, lat] = check.track.project(x, y);
      if (Math.abs(lat) > check.track.halfWidth - 1.2) { status.textContent = "Put tyre stacks on the road."; return; }
      const hit = stacks.findIndex(([sx, sy]) => Math.hypot(sx - x, sy - y) < 3);
      if (hit >= 0) stacks.splice(hit, 1); else if (stacks.length < 16) stacks.push([x, y, 1.3]);
      draw();
      return;
    }
    const i = near(x, y);
    if (i >= 0) { drag = i; canvas.setPointerCapture(e.pointerId); return; }
    points.push([x, y]);
    stacks = [];
    draw();
  };
  canvas.onpointermove = (e) => {
    if (drag < 0) return;
    points[drag] = toWorld(e.clientX, e.clientY);
    stacks = [];
    draw();
  };
  canvas.onpointerup = () => { drag = -1; };
  dialog.querySelector("#edUndo").onclick = () => { if (stacks.length) stacks.pop(); else points.pop(); draw(); };
  dialog.querySelector("#edClear").onclick = () => { points = []; stacks = []; draw(); };
  dialog.querySelector("#edSample").onclick = () => {
    points = [[-110, -60], [-20, -95], [90, -85], [120, -10], [60, 40], [100, 100], [10, 110], [-60, 50], [-120, 40]];
    stacks = [];
    draw();
  };
  dialog.querySelector("#edUse").onclick = () => {
    const check = checkTrack(points);
    if (!check.ok) return;
    const list = loadCustomTracks();
    const spec = {
      id: `u${Date.now().toString(36)}`,
      name: (nameInput.value || "").trim().slice(0, 40) || `Your circuit ${list.length + 1}`,
      controlPoints: points.map(([x, y]) => [Math.round(x * 100) / 100, Math.round(y * 100) / 100]),
      obstacles: stacks.map(([x, y, r]) => [Math.round(x * 100) / 100, Math.round(y * 100) / 100, r]),
      length: check.track.totalLength,
    };
    list.push(spec);
    saveCustomTracks(list.slice(-12));
    dialog.close();
    onUse(spec);
  };
  dialog.querySelectorAll("input[name=edtool]").forEach((r) => { r.onchange = draw; });
  dialog.showModal();
  requestAnimationFrame(draw);
}

export function deleteCustomTrack(id) {
  saveCustomTracks(loadCustomTracks().filter((t) => t.id !== id));
}
