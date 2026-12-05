// DON'T TOUCH — global leaderboard server (no dependencies, Node 18+).
// Endpoints:
//   GET  /                     -> status page
//   GET  /health               -> { ok: true }
//   GET  /api/leaderboard?mode=classic|time&limit=50
//   POST /api/score            -> { device_id, name, mode, score, time, distance, sig }
//
// Storage: DATABASE_FILE (JSON). On Render's free plan the disk is temporary, so for
// permanent scores attach a Render Disk and set DATABASE_FILE=/var/data/scores.json.

const http = require("http");
const PRIVACY_HTML = require("fs").readFileSync(require("path").join(__dirname, "privacy.html"), "utf8")
  .split("{{CONTACT}}").join(process.env.CONTACT_EMAIL || "the developer e-mail shown on the game's Google Play page");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const GAME_KEY = process.env.GAME_KEY || "";   // set GAME_KEY in the Render dashboard (Environment)
const DB_FILE = process.env.DATABASE_FILE || path.join(__dirname, "data", "scores.json");
const MODES = ["classic", "time"];
const MAX_ENTRIES = 500;

let db = { classic: {}, time: {} };
try {
  db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, "utf8")) };
} catch (_) { /* first start */ }

let saveTimer = null;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
      fs.writeFileSync(DB_FILE + ".tmp", JSON.stringify(db));
      fs.renameSync(DB_FILE + ".tmp", DB_FILE);
    } catch (e) { console.error("save failed", e.message); }
  }, 500);
}

// --- simple per-IP rate limit
const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 60000);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > 30;
}

function cleanName(n) {
  return String(n || "Player").replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, 16) || "Player";
}

function plausible(b) {
  const score = Number(b.score), time = Number(b.time), dist = Number(b.distance);
  if (!Number.isFinite(score) || !Number.isFinite(time) || !Number.isFinite(dist)) return false;
  if (score <= 0 || score > 1e6 || time <= 0 || time > 36000) return false;
  if (b.mode === "time" && time > 62) return false;
  // max speed 940 px/s -> 18.8 m/s ; score ~ dist(px)/40 + 2*obstacles
  if (dist > time * 20) return false;
  if (score > time * 24 + 20) return false;
  return true;
}

function send(res, code, obj) {
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(JSON.stringify(obj));
}

function top(mode, limit) {
  return Object.values(db[mode] || {})
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .slice(0, limit)
    .map(({ device_id, name, score, time, at }) => ({ device_id, name, score, time, at }));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();

  if (req.method === "OPTIONS") return send(res, 204, {});
  if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true });
  if (req.method === "GET" && url.pathname === "/privacy") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(PRIVACY_HTML);
  }
  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    const rows = top("classic", 20).map((e, i) => `<tr><td>#${i + 1}</td><td>${e.name}</td><td>${e.score}</td></tr>`).join("");
    return res.end(`<!doctype html><meta name=viewport content="width=device-width"><title>DON'T TOUCH</title>
<body style="background:#05060f;color:#fff;font-family:sans-serif;text-align:center">
<h1 style="color:#ff2d6f;text-shadow:0 0 18px #ff2d6f">DON'T TOUCH</h1><p>World Top — Classic</p>
<table style="margin:auto;min-width:280px">${rows || "<tr><td>No scores yet</td></tr>"}</table></body>`);
  }
  if (req.method === "GET" && url.pathname === "/api/leaderboard") {
    const mode = MODES.includes(url.searchParams.get("mode")) ? url.searchParams.get("mode") : "classic";
    const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get("limit") || "50", 10)));
    return send(res, 200, { mode, entries: top(mode, limit) });
  }
  if (req.method === "POST" && url.pathname === "/api/score") {
    if (limited(ip)) return send(res, 429, { error: "too many requests" });
    if (!GAME_KEY) return send(res, 503, { error: "GAME_KEY not configured" });
    let body = "";
    req.on("data", (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on("end", () => {
      let b;
      try { b = JSON.parse(body); } catch (_) { return send(res, 400, { error: "bad json" }); }
      if (!MODES.includes(b.mode)) return send(res, 400, { error: "bad mode" });
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(String(b.device_id))) return send(res, 400, { error: "bad device" });
      const raw = `${b.device_id}|${b.mode}|${Math.trunc(b.score)}|${Math.round(Number(b.time) * 100)}|${GAME_KEY}`;
      const sig = crypto.createHash("sha256").update(raw).digest("hex");
      if (sig !== b.sig) return send(res, 403, { error: "bad signature" });
      if (!plausible(b)) return send(res, 422, { error: "implausible score" });
      const prev = db[b.mode][b.device_id];
      const entry = { device_id: b.device_id, name: cleanName(b.name), score: Math.trunc(b.score), time: Number(b.time), at: Date.now() };
      if (!prev || entry.score > prev.score) db[b.mode][b.device_id] = entry;
      else prev.name = entry.name;
      // trim
      const all = Object.values(db[b.mode]);
      if (all.length > MAX_ENTRIES) {
        all.sort((x, y) => y.score - x.score).slice(MAX_ENTRIES).forEach((e) => delete db[b.mode][e.device_id]);
      }
      persist();
      const rank = top(b.mode, MAX_ENTRIES).findIndex((e) => e.device_id === b.device_id) + 1;
      return send(res, 200, { ok: true, rank, best: db[b.mode][b.device_id].score });
    });
    return;
  }
  send(res, 404, { error: "not found" });
});

server.listen(PORT, () => console.log(`DON'T TOUCH server on :${PORT}`));
