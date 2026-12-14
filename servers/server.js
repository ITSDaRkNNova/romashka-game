
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");

// ===== Оплата Telegram Stars =====
// BOT_TOKEN — токен платіжного бота (з @BotFather), WEBHOOK_SECRET — довільний секретний рядок
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || "";
// PROMO_CODES — промокоди через кому, наприклад: TEST2026,FRIEND1 (безкоштовна видача бластера)
const PROMO = (process.env.PROMO_CODES || "").split(",").map(x => x.trim()).filter(Boolean);
const ITEMS = {
  blaster: {
    title: "Електро-бластер",
    description: "Один постріл перемагає пса. Куля — ромашка з електричними ефектами.",
    // ціну можна тимчасово змінити для тесту змінною BLASTER_STARS=1
    stars: parseInt(process.env.BLASTER_STARS) || 150
  }
};
const tgApi = (method, body) =>
  fetch("https://api.telegram.org/bot" + BOT_TOKEN + (process.env.TG_TEST === "1" ? "/test" : "") + "/" + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  }).then(r => r.json());
const readJson = req => new Promise(resolve => {
  let d = "";
  req.on("data", c => { d += c; if (d.length > 20000) req.destroy(); });
  req.on("end", () => { try { resolve(JSON.parse(d || "{}")); } catch { resolve({}); } });
  req.on("error", () => resolve({}));
});
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;
const rooms = new Map();


// ===== Облік покупок і адмін =====
// ADMIN_TOKEN — довгий секретний рядок (тільки на Render, не в коді гри)
// DATA_FILE — куди писати покупки (на Render краще змонтувати диск або використати БД)
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "";
const DATA_FILE = process.env.DATA_FILE || "purchases.json";
let db = { records: [], owned: {} }; // owned: { "<tgId>": { blaster: true } }
try { db = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); } catch { /* перший запуск */ }
db.records = Array.isArray(db.records) ? db.records : [];
db.owned = db.owned && typeof db.owned === "object" ? db.owned : {};
const saveDb = () => {
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(db)); } catch (e) { console.log("saveDb error", e.message); }
};
const setOwned = (tg, item, on) => {
  const k = String(tg);
  db.owned[k] = db.owned[k] || {};
  if (on) db.owned[k][item] = true; else delete db.owned[k][item];
  saveDb();
};

// перевірка підпису Telegram WebApp initData (HMAC за токеном бота)
function verifyInitData(initData) {
  if (!BOT_TOKEN || !initData) return null;
  try {
    const params = new URLSearchParams(String(initData));
    const hash = params.get("hash");
    if (!hash) return null;
    params.delete("hash");
    const check = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => k + "=" + v).join("\n");
    const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
    const calc = crypto.createHmac("sha256", secret).update(check).digest("hex");
    const a = Buffer.from(calc), b = Buffer.from(hash);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const authDate = parseInt(params.get("auth_date") || "0");
    if (Date.now() / 1000 - authDate > 86400) return null;
    const user = JSON.parse(params.get("user") || "{}");
    return user.id ? String(user.id) : null;
  } catch { return null; }
}

// адмін-доступ: заголовок X-Admin-Token має збігатися з ADMIN_TOKEN
function isAdmin(req) {
  if (!ADMIN_TOKEN) return false;
  const h = String(req.headers["x-admin-token"] || "");
  const a = Buffer.from(h), b = Buffer.from(ADMIN_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const json = (res, code, obj) => {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
};

const server = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  // швидка діагностика: відкрий /status у браузері
  if (req.method === "GET" && req.url === "/status") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({
      server: "ok",
      payments_route: true,
      bot_token_set: Boolean(BOT_TOKEN),
      webhook_secret_set: Boolean(WEBHOOK_SECRET),
      test_environment: process.env.TG_TEST === "1",
      price_stars: ITEMS.blaster.stars
    }));
  }

  // перевірка промокоду
  if (req.method === "POST" && req.url === "/promo") {
    return readJson(req).then(body => {
      const ok = PROMO.length > 0 && PROMO.includes(String(body.code || "").trim());
      const tg = ok ? verifyInitData(body.initData) : null;
      if (ok && tg) {
        setOwned(tg, "blaster", true);
        db.records.push({ tg, item: "blaster", source: "promo", at: Date.now(), status: "granted" });
        saveDb();
      }
      json(res, ok ? 200 : 403, { ok: ok && (!!tg || !body.initData) });
    });
  }

  // створення рахунку в зірках
  if (req.method === "POST" && req.url === "/invoice") {
    return readJson(req).then(async body => {
      const item = ITEMS[body.item];
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      if (!item || !BOT_TOKEN) { res.writeHead(400); return res.end(JSON.stringify({ error: "not_configured" })); }
      const tg = verifyInitData(body.initData);
      if (!tg) { res.writeHead(403); return res.end(JSON.stringify({ error: "bad_init_data" })); }
      if (db.owned[tg] && db.owned[tg][body.item]) { res.writeHead(409); return res.end(JSON.stringify({ error: "already_owned" })); }
      try {
        const r = await tgApi("createInvoiceLink", {
          title: item.title,
          description: item.description,
          payload: JSON.stringify({ item: body.item, tg }),
          provider_token: "",
          currency: "XTR",
          prices: [{ label: item.title, amount: item.stars }]
        });
        if (!r.ok) { res.writeHead(502); return res.end(JSON.stringify({ error: r.description || "tg_error" })); }
        res.writeHead(200);
        res.end(JSON.stringify({ link: r.result }));
      } catch (e) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: "server_error" }));
      }
    });
  }

  // вебхук платіжного бота: підтвердження оплати
  if (req.method === "POST" && WEBHOOK_SECRET && req.url === "/tg/" + WEBHOOK_SECRET) {
    return readJson(req).then(async u => {
      try {
        if (u.pre_checkout_query) {
          await tgApi("answerPreCheckoutQuery", { pre_checkout_query_id: u.pre_checkout_query.id, ok: true });
        }
        if (u.message && u.message.successful_payment) {
          const pay = u.message.successful_payment;
          const tg = String(u.message.from && u.message.from.id);
          let item = "blaster";
          try { item = JSON.parse(pay.invoice_payload).item || item; } catch {}
          console.log("PAID", tg, item, pay.total_amount, pay.telegram_payment_charge_id);
          db.records.push({ tg, item, charge: pay.telegram_payment_charge_id, stars: pay.total_amount, at: Date.now(), status: "paid" });
          setOwned(tg, item, true);
          // тестовий автоповорот лише коли і REFUND_TEST=1, і TG_TEST=1 (ніколи в продакшені)
          if (process.env.REFUND_TEST === "1" && process.env.TG_TEST === "1") {
            tgApi("refundStarPayment", {
              user_id: u.message.from.id,
              telegram_payment_charge_id: pay.telegram_payment_charge_id
            }).then(r => console.log("REFUND", r.ok, r.description || "")).catch(() => {});
          }
        }
      } catch (e) { console.log("webhook error", e.message); }
      res.writeHead(200);
      res.end("ok");
    });
  }

  // ===== адмін і облік (потребують ADMIN_TOKEN, крім /owned) =====
  if (req.method === "GET" && req.url === "/online") {
    if (!isAdmin(req)) return json(res, 403, { error: "forbidden" });
    const players = [];
    for (const ws of wss.clients) {
      players.push({ id: ws.id, name: ws.name || "", room: ws.room || null, role: ws.role || null });
    }
    return json(res, 200, { connected: players.length, players });
  }

  if (req.method === "POST" && req.url === "/owned") {
    return readJson(req).then(body => {
      const tg = verifyInitData(body.initData);
      if (!tg) return json(res, 403, { error: "bad_init_data" });
      return json(res, 200, { blaster: !!(db.owned[tg] && db.owned[tg].blaster) });
    });
  }

  if (req.method === "POST" && req.url === "/admin/refund") {
    if (!isAdmin(req)) return json(res, 403, { error: "forbidden" });
    return readJson(req).then(async body => {
      const rec = db.records.find(r => r.status === "paid" && r.charge === body.charge && String(r.tg) === String(body.tg));
      if (!rec) return json(res, 404, { error: "no_such_payment" });
      try {
        const r = await tgApi("refundStarPayment", { user_id: Number(rec.tg), telegram_payment_charge_id: rec.charge });
        if (!r.ok) return json(res, 502, { error: r.description || "tg_error" });
        rec.status = "refunded";
        setOwned(rec.tg, rec.item, false);
        return json(res, 200, { ok: true, refunded: rec.stars, tg: rec.tg, item: rec.item });
      } catch (e) {
        return json(res, 500, { error: "server_error" });
      }
    });
  }

  if (req.method === "POST" && req.url === "/admin/revoke") {
    if (!isAdmin(req)) return json(res, 403, { error: "forbidden" });
    return readJson(req).then(body => {
      if (!body.tg || !body.item) return json(res, 400, { error: "need_tg_and_item" });
      setOwned(body.tg, body.item, false);
      db.records.push({ tg: String(body.tg), item: body.item, source: "admin_revoke", at: Date.now(), status: "revoked" });
      saveDb();
      return json(res, 200, { ok: true });
    });
  }

  cleanupRooms();

  if (req.method === "GET" && req.url === "/rooms") {
    const list = getRooms();

    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8"
    });

    return res.end(JSON.stringify(list));
  }

  res.writeHead(200, {
    "Content-Type": "text/plain; charset=utf-8"
  });

  res.end("Pes Romashka server OK. Кімнат: " + rooms.size);
});

const wss = new WebSocketServer({
  server,
  maxPayload: 8 * 1024
});

const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ";

function newCode() {
  for (let k = 0; k < 50; k++) {
    let code = "";

    for (let i = 0; i < 4; i++) {
      code += ALPHA[Math.floor(Math.random() * ALPHA.length)];
    }

    if (!rooms.has(code)) return code;
  }

  return null;
}

const cleanName = n =>
  String(n || "")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, 16) || "Гравець";

const clampInt = (v, a, b, d) => {
  v = parseInt(v);
  return Number.isFinite(v) ? Math.max(a, Math.min(b, v)) : d;
};

// налаштування кімнати від господаря (перевіряємо, щоб не прислали сміття)
const cleanSettings = st => {
  st = st && typeof st === "object" ? st : {};
  return {
    maxPlayers: 2,
    flowers: clampInt(st.flowers, 5, 30, 10),
    damage: clampInt(st.damage, 10, 100, 10)
  };
};

const send = (ws, data) => {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(data));
  }
};

function removePlayer(ws) {
  const code = ws.room;
  if (!code) return;

  const room = rooms.get(code);

  ws.room = null;
  ws.role = null;

  if (!room) return;

  if (room.host === ws) {
    send(room.guest, { t: "left" });

    if (room.guest) {
      room.guest.room = null;
      room.guest.role = null;
    }

    rooms.delete(code);
    return;
  }

  if (room.guest === ws) {
    room.guest = null;
    send(room.host, { t: "left" });
  }

  if (!room.host && !room.guest) {
    rooms.delete(code);
  }
}

function cleanupRooms() {
  for (const [code, room] of rooms) {
    const hostAlive =
      room.host && room.host.readyState === 1;

    const guestAlive =
      room.guest && room.guest.readyState === 1;

    if (!hostAlive) {
      if (room.guest) {
        send(room.guest, { t: "left" });
        room.guest.room = null;
        room.guest.role = null;
      }

      rooms.delete(code);
      continue;
    }

    if (room.guest && !guestAlive) {
      room.guest.room = null;
      room.guest.role = null;
      room.guest = null;

      send(room.host, { t: "left" });
    }
  }
}

function getRooms() {
  cleanupRooms();

  const list = [];

  for (const [code, room] of rooms) {
    if (
      room.host?.readyState === 1 &&
      !room.guest
    ) {
      list.push({
        code,
        name: room.host.name || "Гравець",
        host: room.host.name || "Гравець",
        settings: room.settings,
        players: 1,
        maxPlayers: 2
      });
    }
  }

  return list;
}

let wsSeq = 0;
wss.on("connection", ws => {
  ws.id = ++wsSeq;
  ws.isAlive = true;
  ws.room = null;
  ws.role = null;

  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("message", raw => {
    let m;

    try {
      m = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (!m || typeof m.t !== "string") return;

    if (m.t === "create" && !ws.room) {
      const code = newCode();

      if (!code) {
        return send(ws, { t: "error", e: "busy" });
      }

      ws.room = code;
      ws.role = "host";
      ws.name = cleanName(m.name);

      const settings = cleanSettings(m.settings);

      rooms.set(code, {
        host: ws,
        guest: null,
        settings
      });

      return send(ws, {
        t: "created",
        code,
        settings
      });
    }

    if (m.t === "join" && !ws.room) {
      const code = String(m.code || "")
        .toUpperCase()
        .trim();

      const room = rooms.get(code);

      if (!room) {
        return send(ws, { t: "error", e: "no_room" });
      }

      if (
        room.guest ||
        !room.host ||
        room.host.readyState !== 1
      ) {
        return send(ws, { t: "error", e: "full" });
      }

      room.guest = ws;
      ws.room = code;
      ws.role = "guest";
      ws.name = cleanName(m.name);

      send(ws, {
        t: "joined",
        code,
        settings: room.settings,
        peer: room.host.name
      });

      send(room.host, {
        t: "peer",
        name: ws.name
      });

      return;
    }

    // список відкритих кімнат (гра надсилає "list")
    if (m.t === "list" || m.t === "list_rooms") {
      const list = getRooms();
      send(ws, { t: "rooms", rooms: list });
      return;
    }

    if (m.t === "leave") {
      removePlayer(ws);
      return send(ws, { t: "left" });
    }

    const room = rooms.get(ws.room);
    if (!room) return;

    const other =
      ws.role === "host" ? room.guest : room.host;

    send(other, m);
  });

  ws.on("close", () => removePlayer(ws));
  ws.on("error", () => removePlayer(ws));
});

const heartbeat = setInterval(() => {
  wss.clients.forEach(ws => {
    if (!ws.isAlive) {
      return ws.terminate();
    }

    ws.isAlive = false;
    ws.ping();
  });

  cleanupRooms();
}, 15000);

server.listen(PORT, () => {
  console.log("Server on port " + PORT);
});
