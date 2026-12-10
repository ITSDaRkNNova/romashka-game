
const http = require("http");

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
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.writeHead(ok ? 200 : 403);
      res.end(JSON.stringify({ ok }));
    });
  }

  // створення рахунку в зірках
  if (req.method === "POST" && req.url === "/invoice") {
    return readJson(req).then(async body => {
      const item = ITEMS[body.item];
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      if (!item || !BOT_TOKEN) { res.writeHead(400); return res.end(JSON.stringify({ error: "not_configured" })); }
      try {
        const r = await tgApi("createInvoiceLink", {
          title: item.title,
          description: item.description,
          payload: JSON.stringify({ item: body.item }),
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
          console.log("PAID", u.message.from && u.message.from.id, pay.invoice_payload, pay.total_amount);
          // тестовий режим: REFUND_TEST=1 одразу повертає зірки покупцеві
          if (process.env.REFUND_TEST === "1") {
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

wss.on("connection", ws => {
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
