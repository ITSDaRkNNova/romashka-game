
const http = require("http");
const crypto = require("crypto");
const path = require("path");

// ===== Оплата Telegram Stars =====
// BOT_TOKEN — токен платіжного бота (з @BotFather), WEBHOOK_SECRET — довільний секретний рядок
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || "";
// ADMIN_KEY — твій секретний ключ для повернення зірок (довгий випадковий рядок)
const ADMIN_KEY = process.env.ADMIN_KEY || "";

// Список «відкликаних» товарів (після повернення зірок). Зберігається в Upstash Redis,
// якщо задано UPSTASH_URL та UPSTASH_TOKEN; інакше лише в пам'яті (зникне при перезапуску).
const UP_URL = (process.env.UPSTASH_URL || "").replace(/\/$/, "");
const UP_TOKEN = process.env.UPSTASH_TOKEN || "";
const memStore = new Map();
// картинка для великої картки inline-режиму (лежить поруч із server_1.js як cover.jpg)
const COVER = (() => { try { return require("fs").readFileSync(path.join(__dirname, "cover.jpg")); } catch { return null; } })();
const COVER_URL = (process.env.PUBLIC_URL || "https://romashka-game.onrender.com").replace(/\/$/, "") + "/cover.jpg";
// перевірка підпису Telegram initData (HMAC за BOT_TOKEN). Повертає id користувача або null.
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
    if (Date.now() / 1000 - parseInt(params.get("auth_date") || "0") > 86400) return null;
    const user = JSON.parse(params.get("user") || "{}");
    return user.id ? String(user.id) : null;
  } catch { return null; }
}
const upCall = path => fetch(UP_URL + path, { headers: { Authorization: "Bearer " + UP_TOKEN } }).then(r => r.json());
async function getRev(uid) {
  const k = "rv:" + uid;
  let v = null;
  try { v = UP_URL ? (await upCall("/get/" + encodeURIComponent(k))).result : memStore.get(k); } catch { v = memStore.get(k); }
  return v && v !== "-" ? String(v).split(",").filter(Boolean) : [];
}
async function setRev(uid, arr) {
  const k = "rv:" + uid, v = arr.length ? arr.join(",") : "-";
  memStore.set(k, v);
  if (UP_URL) await upCall("/set/" + encodeURIComponent(k) + "/" + encodeURIComponent(v));
}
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

  // повернення зірок: /refund?key=ADMIN_KEY&user=ID&charge=ID_ПЛАТЕЖУ
  if (req.method === "GET" && req.url.startsWith("/refund")) {
    const q = new URL(req.url, "http://x").searchParams;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    if (!ADMIN_KEY || q.get("key") !== ADMIN_KEY) {
      res.writeHead(403);
      return res.end(JSON.stringify({ error: "forbidden" }));
    }
    return tgApi("refundStarPayment", {
      user_id: Number(q.get("user")),
      telegram_payment_charge_id: String(q.get("charge") || "")
    }).then(async r => {
      // після успішного повернення зірок товар відкликається автоматично
      if (r && r.ok) await setRev(Number(q.get("user")), ["blaster"]);
      res.writeHead(200);
      res.end(JSON.stringify(r));
    }).catch(() => {
      res.writeHead(500);
      res.end(JSON.stringify({ error: "server_error" }));
    });
  }

  // відкликати/повернути товар без повернення зірок: /revoke?key=...&user=ID  або  /unrevoke?...
  if (req.method === "GET" && (req.url.startsWith("/revoke") || req.url.startsWith("/unrevoke"))) {
    const q = new URL(req.url, "http://x").searchParams;
    const un = req.url.startsWith("/unrevoke");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    if (!ADMIN_KEY || q.get("key") !== ADMIN_KEY) { res.writeHead(403); return res.end(JSON.stringify({ error: "forbidden" })); }
    const uid = Number(q.get("user"));
    return setRev(uid, un ? [] : ["blaster"]).then(() => {
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true, user: uid, revoked: !un }));
    }).catch(() => { res.writeHead(500); res.end(JSON.stringify({ error: "server_error" })); });
  }

  // гра питає, чи не відкликано товар у цього гравця
  if (req.method === "POST" && req.url === "/check") {
    return readJson(req).then(async b => {
      const uid = Number(verifyInitData(b.initData) || 0);
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.writeHead(200);
      res.end(JSON.stringify({ revoked: uid ? await getRev(uid) : [] }));
    });
  }

  // картинка для inline-картки
  if (req.method === "GET" && req.url === "/cover.jpg") {
    if (!COVER) { res.writeHead(404); return res.end("no cover"); }
    res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=3600" });
    return res.end(COVER);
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
      storage: UP_URL ? "upstash" : "memory",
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
      if (!verifyInitData(body.initData)) { res.writeHead(403); return res.end(JSON.stringify({ error: "bad_init_data" })); }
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
        // inline-режим: @PesRomashkyBot у будь-якому чаті показує картку «Запустити»
        if (u.inline_query) {
          await tgApi("answerInlineQuery", {
            inline_query_id: u.inline_query.id,
            cache_time: 30,
            is_personal: false,
            results: [{
              type: "article",
              id: "play-1",
              title: "Пес Ромашка: Вкради ромашки",
              description: "Збирай ромашки та стріляй у пса",
              thumbnail_url: COVER_URL,
              thumbnail_width: 512,
              thumbnail_height: 512,
              input_message_content: { message_text: "🌼 Пес Ромашка: Вкради ромашки\n\nЗбирай ромашки, втікай від пса і стріляй ромашками у боса. Грай, веселись!" },
              reply_markup: { inline_keyboard: [[{ text: "Запустити", url: "https://t.me/PesRomashkyBot/pesromashka" }]] }
            }]
          });
        }
        if (u.message && u.message.successful_payment) {
          const pay = u.message.successful_payment;
          await setRev(u.message.from.id, []); // нова покупка скасовує відкликання
          console.log("PAID user=" + (u.message.from && u.message.from.id), "stars=" + pay.total_amount, "charge=" + pay.telegram_payment_charge_id, pay.invoice_payload);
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
