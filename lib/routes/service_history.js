const { getDatabase, setCors } = require("../db");
const { requireUser } = require("../userAuth");
const { ownerQueries, displayStatus } = require("../orders");

const SERVICE_IDS = new Set([
  "telegram-server1",
  "telegram-server2",
  "telegram-server3",
  "whatsapp",
  "all-apps-otp",
  "social-media",
]);
const MAX_LIMIT = 100;

function asText(value, fallback = "") {
  if (value === null || value === undefined) return fallback;
  return String(value);
}

function asCredential(value) {
  const text = asText(value).trim();
  return /^(?:none|null|undefined|n\/a)$/i.test(text) ? "" : text;
}

function phoneVariants(value) {
  const raw = asText(value).trim();
  if (!raw) return [];
  const compact = raw.replace(/[^\d+]/g, "");
  const digits = compact.replace(/^\+/, "");
  return [...new Set([raw, compact, digits, digits ? `+${digits}` : ""].filter(Boolean))];
}

function asNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function idString(value) {
  if (value === null || value === undefined) return "";
  if (value && typeof value.toHexString === "function") return value.toHexString();
  return String(value);
}

function toIsoDate(value) {
  if (value === null || value === undefined || value === "") return null;
  let dateValue = value;
  if (typeof dateValue === "number" && dateValue > 0 && dateValue < 1000000000000) {
    dateValue *= 1000;
  }
  if (dateValue && typeof dateValue === "object" && !(dateValue instanceof Date)) {
    if (dateValue.$date !== undefined) dateValue = dateValue.$date;
    else if (dateValue.iso !== undefined) dateValue = dateValue.iso;
  }
  const date = dateValue instanceof Date ? dateValue : new Date(dateValue);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function sortTime(order) {
  const value = order && (order.created_at || order.date || order.timestamp || order.updated_at);
  if (value === null || value === undefined) return 0;
  if (typeof value === "number") return value < 1000000000000 ? value * 1000 : value;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

function safeStatus(order) {
  if (!order) return "unknown";
  if (asCredential(order.otp || order.code || order.otp_text)) return "completed";

  const raw = asText(order.delivery_status || order.status || order.status_norm || displayStatus(order), "unknown");
  const normalized = raw.trim().toLowerCase();
  if (["delivered", "complete", "completed", "success", "successful"].includes(normalized)) return "completed";
  if (normalized === "purchased") return "waiting";
  return raw;
}

function normalizeOrder(order, serviceId, options = {}) {
  const source = order || {};
  const activeTask = Boolean(options.activeTask);
  const id = idString(source._id) || idString(source.order_id) || (activeTask ? "active-session" : "");
  const createdAt = source.created_at || source.date || source.timestamp || source.updated_at;
  const serviceName = source.service || source.application || source.service_name || source.title || "";
  const normalized = {
    id,
    _id: id,
    service: asText(serviceName),
    application: asText(source.application || source.service || source.service_name || source.title || ""),
    service_name: asText(source.service_name || source.service || source.application || source.title || ""),
    country: asText(source.country || source.country_name || ""),
    country_name: asText(source.country_name || source.country || ""),
    country_code: asText(source.country_code || ""),
    number: asText(source.number || source.phone || ""),
    otp: asCredential(source.otp || source.code || source.otp_text),
    pass: asCredential(source.pass || source.password),
    status: activeTask ? "waiting" : safeStatus(source),
    price: asNumber(source.price ?? source.price_inr, 0),
    created_at: toIsoDate(createdAt),
    date: toIsoDate(createdAt),
  };

  if (serviceId === "social-media") {
    normalized.platform_name = asText(source.platform_name || source.platform || "Social Media");
    normalized.platform_emoji = asText(source.platform_emoji || "📱");
    normalized.service_name = asText(source.service_name || source.name || "Service");
    normalized.quantity = source.quantity ?? null;
    normalized.link = asText(source.link || "");
  }

  if (serviceId === "telegram-server3" && source.country_name) {
    normalized.country = asText(source.country_name);
    normalized.country_name = asText(source.country_name);
  }

  if (activeTask) {
    normalized.id = `active:${asText(source.activation_id, "session")}`;
    normalized._id = normalized.id;
    normalized.service = asText(source.service || "OTP session");
    normalized.service_name = normalized.service;
  }

  return normalized;
}

function ownedQuery(user, serviceQuery) {
  const owners = ownerQueries(user);
  if (!owners.length) return null;
  return { $and: [{ $or: owners }, serviceQuery] };
}

async function findOwned(db, collectionName, user, serviceQuery, limit) {
  const query = ownedQuery(user, serviceQuery);
  if (!query) return [];
  return db.collection(collectionName)
    .find(query)
    .sort({ created_at: -1 })
    .limit(limit)
    .toArray();
}

async function enrichServer1Orders(db, orders) {
  const variants = [...new Set(orders.flatMap((order) => phoneVariants(order.number)))];
  if (!variants.length) return orders;

  const numbers = await db.collection("numbers")
    .find({ number: { $in: variants } }, { projection: { number: 1, last_otp: 1, otp: 1, password: 1, pass: 1 } })
    .toArray()
    .catch(() => []);
  const byPhone = new Map();
  numbers.forEach((record) => {
    phoneVariants(record.number).forEach((variant) => byPhone.set(variant, record));
  });

  return orders.map((order) => {
    const numberRecord = phoneVariants(order.number).map((variant) => byPhone.get(variant)).find(Boolean) || {};
    const otp = order.otp || numberRecord.last_otp || numberRecord.otp || "";
    return {
      ...order,
      otp,
      pass: order.pass || order.password || numberRecord.pass || numberRecord.password || "",
    };
  });
}

async function getOrders(db, user, serviceId, limit) {
  let documents = [];
  const results = [];

  if (serviceId === "telegram-server1") {
    // Older Server 1 bot orders have no server tag. Keep that legacy match
    // narrow so website/API, Server 2, Server 3, and Server 4 records stay out.
    const legacyServer1 = {
      server: { $exists: false },
      source: { $nin: ["website", "api"] },
      provider: { $exists: false },
      provider_hash: { $exists: false },
      hash: { $exists: false },
      delivery_status: { $exists: false },
      activation_id: { $exists: false },
      item_id: { $exists: false },
      category: { $exists: false },
    };
    documents = await findOwned(db, "orders", user, {
      $or: [
        { server: { $in: ["s1", "server1", "Server 1", 1, "1"] } },
        legacyServer1,
      ],
    }, limit);
    const enriched = await enrichServer1Orders(db, documents);
    results.push(...enriched.map((order) => normalizeOrder(order, serviceId)));
  } else if (serviceId === "telegram-server2") {
    documents = await findOwned(db, "orders", user, {
      $or: [
        { server: { $in: [2, "2", "s2", "Server 2"] } },
        { source: { $in: ["website", "api"] }, provider: "tglion" },
      ],
    }, limit);
    results.push(...documents.map((order) => ({
      ...normalizeOrder(order, serviceId),
      can_request_otp: String(order.provider || order.api || "").toLowerCase() === "tglion",
    })));
  } else if (serviceId === "telegram-server3") {
    const [marketOrders, numberOrders] = await Promise.all([
      // lzt_orders is exclusively the Server 3 Telegram account marketplace;
      // some older rows predate the explicit server field.
      findOwned(db, "lzt_orders", user, { status: { $in: ["purchased", "completed", "delivered"] } }, limit),
      findOwned(db, "orders", user, {
        server: { $in: [3, "3", "s3", "Server 3"] },
        category: "tg",
      }, limit),
    ]);
    results.push(...marketOrders.map((order) => normalizeOrder(order, serviceId)));
    results.push(...numberOrders.map((order) => normalizeOrder(order, serviceId)));
  } else if (serviceId === "whatsapp") {
    documents = await findOwned(db, "orders", user, {
      server: { $in: [3, "3", "s3", "Server 3"] },
      category: "wa",
    }, limit);
    results.push(...documents.map((order) => normalizeOrder(order, serviceId)));
  } else if (serviceId === "all-apps-otp") {
    const [allAppsOrders, activeTasks] = await Promise.all([
      findOwned(db, "orders", user, {
        server: { $in: ["Server 3", 3, "3"] },
        activation_id: { $exists: true, $ne: null },
        category: { $exists: false },
      }, limit),
      findOwned(db, "server3_tasks", user, { status: "active" }, Math.min(limit, 50)),
    ]);
    results.push(...allAppsOrders.map((order) => normalizeOrder(order, serviceId)));
    results.push(...activeTasks.map((task) => normalizeOrder(task, serviceId, { activeTask: true })));
  } else if (serviceId === "social-media") {
    documents = await findOwned(db, "smm_orders", user, {}, limit);
    results.push(...documents.map((order) => normalizeOrder(order, serviceId)));
  }

  return results
    .sort((left, right) => sortTime(right) - sortTime(left))
    .slice(0, limit);
}

module.exports = async function handler(req, res) {
  setCors(res, "GET, OPTIONS");
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "GET") return res.status(405).json({ success: false, message: "Method not allowed." });

  try {
    const serviceId = String((req.query && req.query.service) || "").trim().toLowerCase();
    if (!SERVICE_IDS.has(serviceId)) {
      return res.status(400).json({ success: false, message: "Choose a valid service." });
    }

    const requestedLimit = Number(req.query && req.query.limit);
    const limit = Number.isInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, MAX_LIMIT)
      : 50;

    const db = await getDatabase();
    const authed = await requireUser(db, req, res);
    if (!authed) return;

    const orders = await getOrders(db, authed.user, serviceId, limit);
    return res.status(200).json({ success: true, service: serviceId, orders });
  } catch (error) {
    console.error("Service history error:", error && error.message ? error.message : error);
    return res.status(500).json({ success: false, message: "Could not load service history." });
  }
};
