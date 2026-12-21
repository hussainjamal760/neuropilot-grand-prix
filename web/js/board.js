// Time-trial leaderboard. Shared between viewers when the page has its database
// (each person writes only their own row); otherwise it keeps your own times only.
const LOCAL = "neuropilot-times";
let db = null;
let me = null;
let shared = false;
let rows = new Map(); // personId -> { name, times: { key: seconds } }
let listeners = [];

function localTimes() {
  try { return JSON.parse(localStorage.getItem(LOCAL) || "{}"); } catch { return {}; }
}

export async function initBoard(onChange) {
  listeners.push(onChange);
  rows.set("local", { name: "You", times: localTimes(), local: true });
  onChange();
  const use = window.claude?.use;
  if (!use) return;
  try {
    const [d, u] = await Promise.all([use("db"), use("user")]);
    if (!d || !u) return;
    db = d;
    me = await u.id();
    if (!me) return;
    shared = true;
    db.collection("laps").onSnapshot((snap) => {
      rows = new Map();
      for (const doc of snap.docs) {
        const v = doc.data() || {};
        if (typeof v.name !== "string" || typeof v.times !== "object" || !v.times) continue;
        rows.set(doc.id, { name: v.name.slice(0, 24), times: v.times });
      }
      if (!rows.has(me)) rows.set(me, { name: myName(), times: localTimes(), pending: true });
      listeners.forEach((f) => f());
    }, () => { shared = false; listeners.forEach((f) => f()); });
  } catch {
    shared = false;
  }
}

export function myName() {
  try { return localStorage.getItem("neuropilot-name") || ""; } catch { return ""; }
}
export function setMyName(n) {
  try { localStorage.setItem("neuropilot-name", n.slice(0, 24)); } catch { /* storage unavailable */ }
}

export function isShared() { return shared; }

// Record a finished time trial; returns the previous best (or null)
export async function recordTime(key, seconds) {
  const t = localTimes();
  const prev = t[key] ?? null;
  if (prev === null || seconds < prev) {
    t[key] = Math.round(seconds * 1000) / 1000;
    try { localStorage.setItem(LOCAL, JSON.stringify(t)); } catch { /* storage unavailable */ }
  }
  if (!shared || !me) {
    rows.set("local", { name: "You", times: t, local: true });
    listeners.forEach((f) => f());
    return prev;
  }
  const mine = rows.get(me)?.times || {};
  if (mine[key] === undefined || seconds < mine[key]) {
    const times = { ...mine, [key]: Math.round(seconds * 1000) / 1000 };
    try {
      await db.doc(`laps/${me}`).set({ name: myName() || "Anonymous driver", times, updated: Date.now() });
    } catch { /* outside viewers cannot write; the local best still counts */ }
  }
  return prev;
}

export function standings(key) {
  const list = [];
  for (const [id, r] of rows) {
    const t = r.times?.[key];
    if (typeof t === "number" && isFinite(t)) list.push({ name: id === me || r.local ? `${myName() || "You"} (you)` : r.name, time: t, you: id === me || r.local });
  }
  return list.sort((a, b) => a.time - b.time).slice(0, 10);
}
