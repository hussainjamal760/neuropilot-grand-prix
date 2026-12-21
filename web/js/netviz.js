// Live drawing of the driving network: 14 inputs, two hidden layers of 64 tanh neurons, 3 outputs.
// Nodes glow with their activation; lines show the strongest contributions (weight × input) this frame.

export const INPUT_LABELS = [
  "Speed", "Steering", "Heading error", "Lateral offset",
  "Ray 90° left", "Ray 45° left", "Ray 20° left", "Ray ahead", "Ray 20° right", "Ray 45° right", "Ray 90° right",
  "Road curve", "Car gap", "Closing speed",
];
const OUTPUT_LABELS = ["Steer", "Throttle", "Brake"];
const POS = [180, 140, 255]; // excitatory: lilac
const NEG = [255, 154, 60]; // inhibitory: amber
const EDGES_PER_LAYER = [90, 140, 60];

const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a.toFixed(3)})`;

function fit(canvas) {
  const dpr = Math.min(2, devicePixelRatio || 1);
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return null;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const g = canvas.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  return { g, w, h };
}

/**
 * @param canvas  a sized <canvas>
 * @param net     { acts: [input, h1, h2, out], layers: [{W,b}], proposed, final, changed }
 *                acts null means the focused driver has no network.
 */
export function drawNet(canvas, net, { compact = false } = {}) {
  const f = fit(canvas);
  if (!f) return;
  const { g, w, h } = f;
  if (!net || !net.acts) {
    g.fillStyle = "rgba(255,255,255,.55)";
    g.font = "500 14px Saira, system-ui, sans-serif";
    g.textAlign = "center";
    g.fillText(net?.empty || "This driver has no neural network.", w / 2, h / 2);
    return;
  }
  const { acts, layers } = net;
  const labelW = compact ? 0 : Math.min(84, w * 0.23);
  const outW = Math.min(68, w * 0.2);
  const top = 12;
  const bottom = h - 22;
  const x0 = labelW + 8;
  const x3 = w - outW;
  const xs = [x0, x0 + (x3 - x0) / 3, x0 + (2 * (x3 - x0)) / 3, x3];
  const ys = acts.map((a) => {
    const n = a.length;
    const span = n > 20 ? bottom - top : Math.min(bottom - top, (n - 1) * (n > 4 ? 34 : 64));
    const y0 = (top + bottom) / 2 - span / 2;
    return a.map((_, i) => (n === 1 ? (top + bottom) / 2 : y0 + (span * i) / (n - 1)));
  });
  // Edges: the strongest |weight × activation| into each layer
  g.lineCap = "round";
  for (let L = 0; L < layers.length; L++) {
    const W = layers[L].W;
    const prev = acts[L];
    const cand = [];
    let maxC = 1e-6;
    for (let i = 0; i < W.length; i++) {
      const row = W[i];
      for (let j = 0; j < row.length; j++) {
        const c = row[j] * prev[j];
        const m = Math.abs(c);
        if (m > 0.02) cand.push([m, c, i, j]);
        if (m > maxC) maxC = m;
      }
    }
    cand.sort((a, b) => b[0] - a[0]);
    const k = Math.min(cand.length, EDGES_PER_LAYER[L] ?? 80);
    for (let e = k - 1; e >= 0; e--) {
      const [m, c, i, j] = cand[e];
      const t = m / maxC;
      g.strokeStyle = rgba(c >= 0 ? POS : NEG, 0.08 + 0.62 * t);
      g.lineWidth = 0.4 + 1.8 * t;
      g.beginPath();
      g.moveTo(xs[L], ys[L][j]);
      g.lineTo(xs[L + 1], ys[L + 1][i]);
      g.stroke();
    }
  }

  // Nodes
  for (let L = 0; L < acts.length; L++) {
    const a = acts[L];
    const isIn = L === 0;
    const isOut = L === acts.length - 1;
    const r = isIn ? 4.5 : isOut ? 7 : Math.max(1.8, Math.min(3.2, (bottom - top) / a.length / 2.4));
    for (let i = 0; i < a.length; i++) {
      const v = Math.max(-1, Math.min(1, a[i]));
      g.beginPath();
      g.arc(xs[L], ys[L][i], r, 0, Math.PI * 2);
      g.fillStyle = "rgba(20,22,26,1)";
      g.fill();
      g.fillStyle = rgba(v >= 0 ? POS : NEG, 0.15 + 0.85 * Math.abs(v));
      g.fill();
      if (isIn || isOut) {
        g.strokeStyle = "rgba(255,255,255,.35)";
        g.lineWidth = 1;
        g.stroke();
      }
    }
  }

  // Labels
  g.textBaseline = "middle";
  if (!compact) {
    g.textAlign = "right";
    g.font = "500 10.5px Saira, system-ui, sans-serif";
    INPUT_LABELS.forEach((label, i) => {
      g.fillStyle = "rgba(230,233,237,.85)";
      g.fillText(label, xs[0] - 9, ys[0][i]);
    });
  }
  g.font = "600 12px Saira, system-ui, sans-serif";
  g.textAlign = "left";
  const p = net.proposed;
  const fin = net.final;
  const vals = p ? [p.steer, p.throttle, p.brake] : acts.at(-1);
  const fins = fin ? [fin.steer, fin.throttle, fin.brake] : null;
  OUTPUT_LABELS.forEach((label, i) => {
    const y = ys.at(-1)[i];
    const x = xs.at(-1) + 11;
    g.fillStyle = "rgba(230,233,237,.85)";
    g.font = "500 11px Saira, system-ui, sans-serif";
    g.fillText(label, x, y - 8);
    g.fillStyle = "#fff";
    g.font = "700 14px Saira, system-ui, sans-serif";
    g.fillText((i === 0 && vals[i] > 0 ? "+" : "") + vals[i].toFixed(2), x, y + 7);
    if (fins && Math.abs(fins[i] - vals[i]) > 0.02) {
      g.fillStyle = "#ffd36b";
      g.font = "600 11px Saira, system-ui, sans-serif";
      g.fillText(`rules: ${(i === 0 && fins[i] > 0 ? "+" : "") + fins[i].toFixed(2)}`, x, y + 22);
    }
  });

  // Caption under the hidden layers
  g.fillStyle = "rgba(255,255,255,.5)";
  g.font = "500 11px Saira, system-ui, sans-serif";
  g.textAlign = "center";
  g.textBaseline = "alphabetic";
  g.fillText(`two hidden layers of ${acts[1].length} neurons`, (xs[1] + xs[2]) / 2, h - 4);
}

/** Small line chart of a learning curve, with markers for the training moments. */
export function drawCurve(canvas, curve, marks, focusT) {
  const f = fit(canvas);
  if (!f || !curve?.length) return;
  const { g, w, h } = f;
  const pad = { l: 34, r: 10, t: 10, b: 22 };
  const tMax = curve.at(-1).t;
  const vals = marks.map((m) => m.value);
  const X = (t) => pad.l + (t / tMax) * (w - pad.l - pad.r);
  const Y = (v) => h - pad.b - v * (h - pad.t - pad.b);
  // Axes
  g.strokeStyle = "rgba(255,255,255,.15)";
  g.lineWidth = 1;
  for (const v of [0, 0.5, 1]) {
    g.beginPath();
    g.moveTo(pad.l, Y(v));
    g.lineTo(w - pad.r, Y(v));
    g.stroke();
  }
  g.fillStyle = "rgba(255,255,255,.55)";
  g.font = "500 11px Saira, system-ui, sans-serif";
  g.textAlign = "right";
  g.textBaseline = "middle";
  for (const v of [0, 0.5, 1]) g.fillText(`${v * 100}%`, pad.l - 6, Y(v));
  g.textAlign = "center";
  g.textBaseline = "alphabetic";
  for (const t of [0, 0.5e6, 1e6, 1.5e6, 2e6]) if (t <= tMax) g.fillText(t ? `${t / 1e6}M` : "0", X(t), h - 6);
  // Reward curve, rescaled to the chart, faint
  const rs = curve.map((c) => c.reward);
  const rLo = Math.min(...rs);
  const rHi = Math.max(...rs);
  g.strokeStyle = "rgba(255,255,255,.28)";
  g.lineWidth = 1.2;
  g.beginPath();
  curve.forEach((c, i) => {
    const x = X(c.t);
    const y = Y((c.reward - rLo) / Math.max(1e-6, rHi - rLo));
    i ? g.lineTo(x, y) : g.moveTo(x, y);
  });
  g.stroke();
  // Distance round an unseen lap at each training moment
  g.strokeStyle = "#b48cff";
  g.lineWidth = 2.5;
  g.beginPath();
  marks.forEach((m, i) => (i ? g.lineTo(X(m.t), Y(vals[i])) : g.moveTo(X(m.t), Y(vals[i]))));
  g.stroke();
  for (const m of marks) {
    g.beginPath();
    g.arc(X(m.t), Y(m.value), m.t === focusT ? 6.5 : 4.5, 0, Math.PI * 2);
    g.fillStyle = m.color;
    g.fill();
    g.strokeStyle = m.t === focusT ? "#fff" : "rgba(0,0,0,.5)";
    g.lineWidth = m.t === focusT ? 2 : 1;
    g.stroke();
  }
}
