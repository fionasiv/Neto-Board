// neto-board — שרת
// הקהל שולח מילים מהטלפון (/), המסך הגדול מציג אותן מסודרות בזמן אמת (/host)

const express = require("express");
const http = require("http");
const os = require("os");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const QRCode = require("qrcode");

// ---------- הגדרות (משתני סביבה) ----------
const PORT = parseInt(process.env.PORT || "3000", 10);
const HOST_KEY = process.env.HOST_KEY || ""; // סיסמת מנחה. ריק = כל מי שפותח /host יכול לנהל
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/+$/, ""); // כתובת ציבורית קבועה ל-QR (לא חובה)
const MAX_LEN = parseInt(process.env.MAX_LEN || "120", 10); // אורך מקסימלי לתשובה
const MAX_PER_USER = parseInt(process.env.MAX_PER_USER || "0", 10); // 0 = ללא הגבלה
const COOLDOWN_MS = parseInt(process.env.COOLDOWN_MS || "1200", 10); // מרווח מינימלי בין שליחות של אותו משתתף
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data.json");
const DEFAULT_QUESTION = "מה הייתם משפרים במערכת מופת?";

// ---------- מצב ----------
let state = {
  question: DEFAULT_QUESTION,
  open: true,
  round: 1,
  entries: {}, // key -> { text, count, first, last, hidden }
};

try {
  if (fs.existsSync(DATA_FILE)) {
    const saved = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    state = { ...state, ...saved };
    console.log(`נטענו ${Object.keys(state.entries).length} תשובות שמורות`);
  }
} catch (e) {
  console.warn("לא הצלחתי לטעון נתונים שמורים:", e.message);
}

let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFile(DATA_FILE, JSON.stringify(state), (err) => {
      if (err) console.warn("שמירה נכשלה:", err.message);
    });
  }, 500);
}

// מעקב אחרי משתתפים (לפי מזהה דפדפן) — לא נשמר לדיסק
const users = new Map(); // cid -> { keys:Set, count, lastAt }
function userRec(cid) {
  let u = users.get(cid);
  if (!u) {
    u = { keys: new Set(), count: 0, lastAt: 0 };
    users.set(cid, u);
  }
  return u;
}

// ---------- ניקוי טקסט ----------
const STRIP = /[\u0000-\u001F\u007F­​-‏‪-‮⁠-⁯﻿]/g;
const NIQQUD = /[֑-ׇ]/g;

function cleanText(raw) {
  if (typeof raw !== "string") return "";
  let t = raw.normalize("NFC").replace(STRIP, "").replace(/\s+/g, " ").trim();
  if ([...t].length > MAX_LEN) t = [...t].slice(0, MAX_LEN).join("").trim();
  return t;
}

// מפתח לאיחוד תשובות זהות: בלי ניקוד, בלי אותיות גדולות/קטנות, בלי פיסוק בקצוות
function keyOf(text) {
  return text
    .replace(NIQQUD, "")
    .toLocaleLowerCase()
    .replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, "")
    .replace(/\s+/g, " ");
}

// ---------- אפליקציה ----------
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);

function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === "IPv4" && !a.internal) return a.address;
    }
  }
  return null;
}

function joinUrl(req) {
  if (PUBLIC_URL) return PUBLIC_URL + "/";
  const proto = (req.headers["x-forwarded-proto"] || req.protocol || "http").split(",")[0].trim();
  let host = (req.headers["x-forwarded-host"] || req.headers.host || `localhost:${PORT}`).split(",")[0].trim();
  // אם המנחה פתח בכתובת localhost — הטלפונים צריכים את הכתובת ברשת המקומית
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:|$)/i.test(host)) {
    const ip = lanAddress();
    if (ip) host = host.replace(/^(localhost|127\.0\.0\.1|\[::1\])/i, ip);
  }
  return `${proto}://${host}/`;
}

function isAdminKey(k) {
  if (!HOST_KEY) return true;
  if (typeof k !== "string") return false;
  const a = Buffer.from(k);
  const b = Buffer.from(HOST_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.get("/api/info", (req, res) => {
  res.json({ joinUrl: joinUrl(req), maxLen: MAX_LEN, protected: !!HOST_KEY });
});

app.get("/qr.svg", async (req, res) => {
  try {
    const svg = await QRCode.toString(joinUrl(req), {
      type: "svg",
      margin: 1,
      errorCorrectionLevel: "M",
      color: { dark: "#0b0d1a", light: "#ffffff" },
    });
    res.type("image/svg+xml").set("Cache-Control", "no-store").send(svg);
  } catch (e) {
    res.status(500).send("QR error");
  }
});

app.get("/export.csv", (req, res) => {
  if (!isAdminKey(req.query.key)) return res.status(403).send("נדרשת סיסמת מנחה");
  const esc = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const rows = Object.values(state.entries)
    .sort((a, b) => b.count - a.count || a.first - b.first)
    .map((e) => [esc(e.text), e.count, e.hidden ? "מוסתר" : "", new Date(e.first).toISOString()].join(","));
  const csv = "﻿" + [["תשובה", "כמות", "סטטוס", "נשלח לראשונה"].map(esc).join(","), ...rows].join("\r\n");
  res
    .type("text/csv; charset=utf-8")
    .set("Content-Disposition", `attachment; filename="answers-${Date.now()}.csv"`)
    .send(csv);
});

app.get("/host", (req, res) => res.sendFile(path.join(__dirname, "public", "host.html")));
app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"] }));

// ---------- WebSocket ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 4096 });

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function participantCount() {
  let n = 0;
  wss.clients.forEach((c) => {
    if (c.role === "participant") n++;
  });
  return n;
}

function metaMsg() {
  return { t: "meta", question: state.question, open: state.open, round: state.round, maxLen: MAX_LEN, maxPerUser: MAX_PER_USER };
}

function boardMsg() {
  return {
    t: "board",
    question: state.question,
    open: state.open,
    round: state.round,
    participants: participantCount(),
    entries: Object.entries(state.entries).map(([key, e]) => ({ key, ...e })),
  };
}

let boardTimer = null;
function broadcastBoard() {
  if (boardTimer) return;
  boardTimer = setTimeout(() => {
    boardTimer = null;
    const msg = JSON.stringify(boardMsg());
    wss.clients.forEach((c) => {
      if (c.role === "host" && c.readyState === 1) c.send(msg);
    });
  }, 80);
}

function broadcastMeta() {
  const msg = JSON.stringify(metaMsg());
  wss.clients.forEach((c) => {
    if (c.role === "participant" && c.readyState === 1) c.send(msg);
  });
  broadcastBoard();
}

function resetAnswers() {
  state.entries = {};
  state.round = (state.round || 1) + 1;
  users.clear();
}

wss.on("connection", (ws) => {
  ws.role = null;
  ws.isAlive = true;
  ws.on("pong", () => (ws.isAlive = true));

  ws.on("message", (raw) => {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (!m || typeof m.t !== "string") return;

    // הצטרפות
    if (m.t === "hello") {
      if (m.role === "host") {
        ws.role = "host";
        ws.admin = isAdminKey(m.key);
        send(ws, { t: "role", admin: ws.admin, protected: !!HOST_KEY });
        send(ws, boardMsg());
      } else {
        ws.role = "participant";
        ws.cid = typeof m.cid === "string" && /^[a-z0-9]{8,40}$/i.test(m.cid) ? m.cid : crypto.randomUUID().replace(/-/g, "");
        send(ws, metaMsg());
        broadcastBoard();
      }
      return;
    }

    // שליחת תשובה
    if (m.t === "submit" && ws.role === "participant") {
      const reply = (ok, reason, text) => send(ws, { t: "ack", ok, reason, text, nonce: m.nonce });
      if (!state.open) return reply(false, "closed");
      const text = cleanText(m.text);
      const key = keyOf(text);
      if (!key) return reply(false, "empty");
      const u = userRec(ws.cid);
      const now = Date.now();
      if (now - u.lastAt < COOLDOWN_MS) return reply(false, "slow");
      if (u.keys.has(key)) return reply(false, "dup");
      if (MAX_PER_USER > 0 && u.count >= MAX_PER_USER) return reply(false, "limit");
      u.lastAt = now;
      u.keys.add(key);
      u.count++;
      const e = state.entries[key];
      if (e) {
        e.count++;
        e.last = now;
      } else {
        state.entries[key] = { text, count: 1, first: now, last: now, hidden: false };
      }
      reply(true, null, text);
      scheduleSave();
      broadcastBoard();
      return;
    }

    // פקודות מנחה
    if (ws.role === "host") {
      if (!ws.admin) return send(ws, { t: "denied" });
      switch (m.t) {
        case "setQuestion": {
          const q = cleanText(String(m.question || "")).slice(0, 200) || DEFAULT_QUESTION;
          state.question = q;
          if (m.reset) resetAnswers();
          break;
        }
        case "setOpen":
          state.open = !!m.open;
          break;
        case "hide":
        case "unhide": {
          const e = state.entries[m.key];
          if (e) e.hidden = m.t === "hide";
          break;
        }
        case "unhideAll":
          Object.values(state.entries).forEach((e) => (e.hidden = false));
          break;
        case "clear":
          resetAnswers();
          break;
        default:
          return;
      }
      scheduleSave();
      broadcastMeta();
    }
  });

  ws.on("close", () => {
    if (ws.role === "participant") broadcastBoard();
  });
});

// ניתוק חיבורים מתים
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {}
  });
}, 25000);

server.listen(PORT, () => {
  const ip = lanAddress();
  console.log("\n  neto-board פועל ✓");
  console.log(`  מסך המנחה:   http://localhost:${PORT}/host`);
  console.log(`  כתובת לקהל:  ${PUBLIC_URL || (ip ? `http://${ip}:${PORT}` : `http://localhost:${PORT}`)}/`);
  console.log(HOST_KEY ? "  ניהול מוגן בסיסמה (HOST_KEY)\n" : "  שימו לב: לא הוגדרה HOST_KEY — כל מי שפותח /host יכול לנהל\n");
});
