import express from "express";
import cors from "cors";
import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { createRequire } from "node:module";
import { createJotifiMcpServer, formatCOP } from "./core.js";
import { registerWhatsAppRoutes } from "./whatsapp-bot.js";
import { fromFirestoreDoc } from "./firestore-client.js";

const require = createRequire(import.meta.url);
const webpush = require("web-push");

const VAPID_PUBLIC_KEY =
  process.env.VAPID_PUBLIC_KEY ||
  "BCjg8jUgGFxA5JU_MXrKHlpMUxaASmOjkn6OgwHWmPIR3nPNJ0Wp1ZK9S9tzMov51topxnIjQJw47Biaq5Rye3c";
const VAPID_PRIVATE_KEY =
  process.env.VAPID_PRIVATE_KEY ||
  "G-Fy-0LZ4AviA8cXe9GJNvBI1jwAxCCZgS4wtn_qEhI";

const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || "jotifi-f1c7f";
const FIRESTORE_BASE_URL = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents`;

webpush.setVapidDetails(
  "mailto:soporte@jotifi.app",
  VAPID_PUBLIC_KEY,
  VAPID_PRIVATE_KEY
);

const app = express();
app.use(cors());
app.use(express.json());

// Cache en memoria de agendas sincronizadas y control de envíos diarios para no duplicar
const cachedSchedules = new Map(); // uid -> scheduleDoc
const sentDailyAlerts = new Set(); // `${uid}_${itemId}_${yyyyMMdd}`

// Registrar Webhook oficial de WhatsApp Cloud API (Meta)
registerWhatsAppRoutes(app);

// 1. Sincronización directa de agenda de vencimientos con nombres exactos
app.post("/push/sync", (req, res) => {
  try {
    const schedule = req.body;
    if (schedule && schedule.uid) {
      cachedSchedules.set(schedule.uid, schedule);
    }
    res.json({ ok: true, cachedUsers: cachedSchedules.size });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Endpoint de envío de Web Push real (Android FCM + iPhone iOS 16.4+ APNs)
app.post("/push/send", async (req, res) => {
  try {
    const { subscription, title, body, screen = "dashboard", delaySeconds = 0 } = req.body || {};
    if (!subscription || !subscription.endpoint) {
      return res.status(400).json({ error: "Suscripción Web Push inválida" });
    }

    const delayMs = Math.min(Math.max(Number(delaySeconds) || 0, 0), 30) * 1000;
    const payloadStr = JSON.stringify({
      title: title || "Alerta JotiFi 🔔",
      body: body || "Tienes un recordatorio pendiente en JotiFi.",
      screen,
      tag: `jotifi-push-${Date.now()}`
    });

    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }

    await webpush.sendNotification(subscription, payloadStr, {
      TTL: 86400,
      urgency: "high"
    });

    res.json({ ok: true });
  } catch (err) {
    console.error("Error enviando Web Push:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Vigilante Automático 24/7: Lee todas las agendas de pushSchedules en Firestore (y memoria)
 * y envía notificaciones Push reales al iPhone/Android con el nombre exacto del gasto o deuda
 * sin necesidad de que el usuario abra la aplicación.
 */
async function runAutomaticDueDatesWatchdog({ forceSend = false } = {}) {
  const schedules = new Map(cachedSchedules);

  try {
    const res = await fetch(`${FIRESTORE_BASE_URL}/pushSchedules?pageSize=200`);
    if (res.ok) {
      const json = await res.json();
      const docs = Array.isArray(json.documents) ? json.documents : [];
      for (const docItem of docs) {
        const parsed = fromFirestoreDoc(docItem);
        if (parsed && parsed.uid) {
          schedules.set(parsed.uid, parsed);
        }
      }
    }
  } catch (err) {
    console.warn("Aviso al leer pushSchedules de Firestore:", err.message);
  }

  // Calcular día actual en hora de Colombia (UTC-5)
  const bogotaNow = new Date(Date.now() - 5 * 3600 * 1000);
  const currentDay = bogotaNow.getUTCDate();
  const dateKey = `${bogotaNow.getUTCFullYear()}-${String(bogotaNow.getUTCMonth() + 1).padStart(2, "0")}-${currentDay}`;

  let sentCount = 0;

  for (const [uid, sched] of schedules.entries()) {
    const subscriptions = Array.isArray(sched.subscriptions) ? sched.subscriptions : [];
    const items = Array.isArray(sched.items) ? sched.items : [];
    const thresholdHours = Number(sched.notifThreshold) || 48;

    if (subscriptions.length === 0 || items.length === 0) continue;

    for (const item of items) {
      const dueDay = Number(item.dueDay);
      if (!dueDay || isNaN(dueDay)) continue;

      const diffDays = dueDay - currentDay;
      const diffHours = diffDays * 24;

      if (diffHours <= thresholdHours && diffHours >= 0) {
        const dedupKey = `${uid}_${item.id}_${dateKey}`;
        if (!forceSend && sentDailyAlerts.has(dedupKey)) continue;

        const whenText =
          diffDays === 0
            ? "vence HOY 🚨"
            : diffDays === 1
            ? "vence MAÑANA ⚠️"
            : `vence en ${diffDays} días (día ${dueDay}) ⏰`;

        const title =
          item.kind === "deuda"
            ? `🏦 Deuda: ${item.name}`
            : `🔔 ${item.name} (${item.pocketTitle || "Bolsillo"})`;

        const body =
          item.kind === "deuda"
            ? `El pago de tu deuda "${item.name}" por ${formatCOP(item.amount)} (saldo: ${formatCOP(item.remaining || item.amount)}) ${whenText}.`
            : `Tu gasto "${item.name}" del bolsillo "${item.pocketTitle || "Bolsillo"}" por ${formatCOP(item.amount)} ${whenText}.`;

        const payloadStr = JSON.stringify({
          title,
          body,
          screen: item.screen || (item.kind === "deuda" ? "deudas" : "dashboard"),
          tag: `due-${item.id}-${dateKey}`
        });

        for (const sub of subscriptions) {
          if (!sub || !sub.endpoint) continue;
          try {
            await webpush.sendNotification(sub, payloadStr, {
              TTL: 86400,
              urgency: "high"
            });
            sentCount++;
            sentDailyAlerts.add(dedupKey);
          } catch (pushErr) {
            console.warn(`Error enviando push a dispositivo de ${uid}:`, pushErr.message);
          }
        }
      }
    }
  }

  return { checkedUsers: schedules.size, sentNotifications: sentCount, dateKey };
}

// 3. Endpoint para Cron Job externo (ej. cron-job.org) o disparo manual
app.all("/cron/check-alerts", async (req, res) => {
  try {
    const forceSend = req.query?.force === "1";
    const result = await runAutomaticDueDatesWatchdog({ forceSend });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Vigilante interno automático cada 4 horas mientras el servidor esté activo
setInterval(() => {
  runAutomaticDueDatesWatchdog().catch((err) =>
    console.error("Error en vigilante automático:", err)
  );
}, 4 * 60 * 60 * 1000);

function extractUserToken(req) {
  if (req.query?.token) return String(req.query.token);
  const authHeader = req.headers["authorization"] || req.headers["x-jotifi-token"];
  if (authHeader) return String(authHeader).replace(/^Bearer\s+/i, "");
  return process.env.JOTIFI_TOKEN || "";
}

const httpTransports = new Map();
const sseTransports = new Map();

app.get("/", (_req, res) => {
  res.json({
    service: "JotiFi MCP & Push Watchdog Server (Multiusuario)",
    status: "online",
    endpoints: {
      streamableHttp: "/mcp?token=TU_TOKEN_JOTIFI",
      sse: "/sse?token=TU_TOKEN_JOTIFI",
      pushSend: "/push/send",
      cronWatchdog: "/cron/check-alerts"
    }
  });
});

app.all("/mcp", async (req, res) => {
  try {
    const userToken = extractUserToken(req);
    const sessionId = req.headers["mcp-session-id"];

    if (sessionId && httpTransports.has(sessionId)) {
      const entry = httpTransports.get(sessionId);
      if (userToken) entry.token = userToken;
      await entry.transport.handleRequest(req, res, req.body);
      return;
    }

    const state = { token: userToken };
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (newSessionId) => {
        httpTransports.set(newSessionId, { transport, state });
      }
    });

    transport.onclose = () => {
      if (transport.sessionId) {
        httpTransports.delete(transport.sessionId);
      }
    };

    const mcpServer = createJotifiMcpServer(() => state.token);
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("Error en /mcp:", err);
    if (!res.headersSent) {
      res.status(500).json({ error: err.message || "Error interno en JotiFi MCP" });
    }
  }
});

app.get("/sse", async (req, res) => {
  try {
    const userToken = extractUserToken(req);
    const state = { token: userToken };
    const transport = new SSEServerTransport("/messages", res);
    sseTransports.set(transport.sessionId, { transport, state });

    res.on("close", () => {
      sseTransports.delete(transport.sessionId);
    });

    const mcpServer = createJotifiMcpServer(() => state.token);
    await mcpServer.connect(transport);
  } catch (err) {
    console.error("Error en /sse:", err);
    if (!res.headersSent) {
      res.status(500).json({ error: err.message });
    }
  }
});

app.post("/messages", async (req, res) => {
  try {
    const sessionId = req.query?.sessionId;
    const entry = sseTransports.get(sessionId);
    if (!entry) {
      res.status(404).json({ error: "Sesión SSE no encontrada" });
      return;
    }
    const tokenFromReq = extractUserToken(req);
    if (tokenFromReq) entry.state.token = tokenFromReq;
    await entry.transport.handlePostMessage(req, res, req.body);
  } catch (err) {
    console.error("Error en /messages:", err);
    if (!res.headersSent) {
      res.status(500).json({ error: err.message });
    }
  }
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`🚀 Servidor MCP + Vigilante Push de JotiFi activo en http://localhost:${PORT}`);
});
