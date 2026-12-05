const { getDatabase, setCors } = require("../db");
const { requireUser } = require("../userAuth");

const SERVICE_IDS = new Set([
  "telegram-server1",
  "telegram-server2",
  "telegram-server3",
  "whatsapp",
  "all-apps-otp",
  "social-media",
]);

const MAX_CATALOG_ITEMS = 200;
const TELEGRAM_BOT_USERNAME = String(
  process.env.BOT_USERNAME || process.env.BOTUSER || "TGAStore1Bot"
).replace(/^@/, "");

function asNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function isOn(value, fallback = true) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  const normalized = String(value).trim().toLowerCase();
  return !["off", "disabled", "maintenance", "false", "0", "no"].includes(normalized);
}

function serviceState(enabled, configured) {
  if (!enabled) return "maintenance";
  if (!configured) return "setup";
  return "online";
}

function countryStock(country) {
  const raw = country && (country.stock ?? country.qty ?? country.quantity ?? country.available);
  if (raw === undefined || raw === null || raw === "") return null;
  const number = Number(raw);
  return Number.isFinite(number) ? Math.max(0, number) : null;
}

function serviceBotUrl(payload) {
  const base = `https://t.me/${TELEGRAM_BOT_USERNAME}`;
  return payload ? `${base}?start=${encodeURIComponent(payload)}` : base;
}

function inrRetailPrice(cost, cfg, serviceId) {
  const source = cfg || {};
  const unitRate = Math.max(0.0001, asNumber(source.unit_to_inr, 100) || 100);
  const alias = serviceId === "tg" || serviceId === "telegram" ? "tg"
    : serviceId === "wa" || serviceId === "whatsapp" ? "wa"
      : "other";
  const markup = Math.max(0, asNumber(
    alias === "tg" ? source.tg_markup_pct
      : alias === "wa" ? source.wa_markup_pct
        : source.other_markup_pct,
    asNumber(source.markup_pct, 100)
  ));
  const minProfit = Math.max(0, asNumber(source.min_profit, 0));
  const base = Math.max(0, asNumber(cost, 0)) * unitRate;
  const value = Math.max(base * (1 + markup / 100), base + minProfit);
  return Math.ceil(value * 100) / 100;
}

function applyDiscount(price, user) {
  const value = Math.max(0, asNumber(price, 0));
  const discount = Math.max(0, Math.min(100, asNumber(user && user.discount_percent, 0)));
  return Math.round(value * (1 - discount / 100) * 100) / 100;
}

async function readSettings(db) {
  const [serverConfig, botFeatures, otpSettings, s3Config, s3Maintenance, smmSettings] = await Promise.all([
    db.collection("settings").findOne({ _id: "server_config" }).catch(() => null),
    db.collection("settings").findOne({ _id: "bot_features" }).catch(() => null),
    db.collection("settings").findOne({ _id: "otp_services" }).catch(() => null),
    db.collection("server3_settings").findOne({ _id: "config" }).catch(() => null),
    db.collection("server3_settings").findOne({ _id: "maintenance_config" }).catch(() => null),
    db.collection("smm_settings").findOne({ _id: "config" }).catch(() => null),
  ]);

  return {
    serverConfig: serverConfig || {},
    botFeatures: botFeatures || {},
    otpSettings: otpSettings || {},
    s3Config: s3Config || {},
    s3Maintenance: s3Maintenance || {},
    smmSettings: smmSettings || {},
  };
}

async function getServiceOverview(db) {
  const settings = await readSettings(db);
  const server = settings.serverConfig;
  const features = settings.botFeatures;
  const otpKey = Boolean(
    String(process.env.TEMPORASMS_API_KEY || "").trim() ||
    String(settings.otpSettings.tempora_api_key || "").trim()
  );

  const [countries, whatsappCount, snapshotCount, platformRows] = await Promise.all([
    db.collection("countries").find({}, { projection: { name: 1, stock: 1, qty: 1, quantity: 1 } }).limit(MAX_CATALOG_ITEMS).toArray().catch(() => []),
    db.collection("s3_catalog").countDocuments({ category: "wa" }).catch(() => 0),
    db.collection("s3_snapshots").countDocuments({ _id: /^s3:/, rows: { $exists: true, $ne: [] } }).catch(() => 0),
    db.collection("smm_platforms").find({ slug: { $in: ["telegram", "instagram"] } }, { projection: { slug: 1 } }).limit(10).toArray().catch(() => []),
  ]);
  const serviceCount = platformRows.length
    ? await db.collection("smm_services").countDocuments({
      platform_id: { $in: platformRows.map((platform) => platform._id) },
      active: { $ne: false },
    }).catch(() => 0)
    : 0;

  const s1Count = countries.filter((country) => {
    const stock = countryStock(country);
    return stock === null || stock > 0;
  }).length;
  const lztEnabled = isOn(server.s3, false) && isOn(server.lzt_enabled, false);
  const lztConfigured = Boolean(String(server.lzt_token || "").trim());
  const whatsappEnabled = isOn(features.whatsapp_enabled, true) && isOn(server.s3_wa_status, true);
  const allAppsEnabled = !Boolean(settings.s3Maintenance.enabled) && !Boolean(features.maintenance_enabled);
  const smmEnabled = isOn(features.smm_enabled, isOn(settings.smmSettings.smm_enabled, true));
  const smmConfigured = platformRows.length > 0 && serviceCount > 0;
  const s2Enabled = isOn(server.s2, true);
  const s2Configured = Boolean(String(process.env.TG_LION_API_KEY || "").trim() && String(process.env.TG_LION_YOUR_ID || "").trim());

  return {
    success: true,
    services: [
      {
        id: "telegram-server1",
        status: serviceState(isOn(server.s1, true), true),
        enabled: isOn(server.s1, true),
        configured: true,
        catalogCount: s1Count,
      },
      {
        id: "telegram-server2",
        status: serviceState(s2Enabled, s2Configured),
        enabled: s2Enabled,
        configured: s2Configured,
        catalogCount: 0,
      },
      {
        id: "telegram-server3",
        status: serviceState(lztEnabled, lztConfigured),
        enabled: lztEnabled,
        configured: lztConfigured,
        catalogCount: 0,
      },
      {
        id: "whatsapp",
        status: serviceState(whatsappEnabled, otpKey),
        enabled: whatsappEnabled,
        configured: otpKey,
        catalogCount: whatsappCount,
      },
      {
        id: "all-apps-otp",
        status: serviceState(allAppsEnabled, otpKey),
        enabled: allAppsEnabled,
        configured: otpKey,
        catalogCount: snapshotCount,
      },
      {
        id: "social-media",
        status: serviceState(smmEnabled, smmConfigured),
        enabled: smmEnabled,
        configured: smmConfigured,
        catalogCount: serviceCount,
      },
    ],
  };
}

async function getTelegramServer1Catalog(db, user) {
  const settings = await readSettings(db);
  if (!isOn(settings.serverConfig.s1, true)) {
    return { items: [], message: "Telegram Server 1 is currently paused. Please check back later or open the bot for its latest status." };
  }

  const countries = await db.collection("countries")
    .find({}, { projection: { name: 1, code: 1, country_code: 1, iso_code: 1, price: 1, stock: 1, qty: 1, quantity: 1, emoji: 1, flag: 1 } })
    .sort({ name: 1 })
    .limit(MAX_CATALOG_ITEMS)
    .toArray();

  const items = countries.map((country) => {
    const stock = countryStock(country);
    const rawPrice = Number(country.price);
    return {
      name: String(country.name || "Country"),
      country_name: String(country.name || "Country"),
      country_code: String(country.country_code || country.iso_code || country.code || ""),
      price: Number.isFinite(rawPrice) ? applyDiscount(rawPrice, user) : null,
      stock,
      icon: String(country.emoji || country.flag || ""),
    };
  });

  return {
    items,
    message: items.length ? "Catalog and stock are read from the shared Server 1 inventory. To purchase, continue in Telegram with /s1." : "No Server 1 countries are configured yet. Open the Telegram bot with /s1 to check its current menu.",
  };
}

async function getWhatsAppCatalog(db, user) {
  const settings = await readSettings(db);
  if (!isOn(settings.botFeatures.whatsapp_enabled, true) || !isOn(settings.serverConfig.s3_wa_status, true)) {
    return { items: [], message: "WhatsApp service is currently paused. Please check back later." };
  }

  const rows = await db.collection("s3_catalog")
    .find({ category: "wa" }, { projection: { country_name: 1, country_code: 1, operator: 1, sell_price_inr: 1, service_code: 1 } })
    .sort({ country_name: 1, operator: 1 })
    .limit(MAX_CATALOG_ITEMS)
    .toArray();

  const items = rows.map((row) => ({
    name: String(row.country_name || "WhatsApp route"),
    country_name: String(row.country_name || ""),
    country_code: String(row.country_code || ""),
    operator: String(row.operator || ""),
    price: applyDiscount(row.sell_price_inr, user),
    service: "WhatsApp",
  }));
  return {
    items,
    message: items.length ? "Configured WhatsApp routes are shown below. Live number availability is confirmed in Telegram before an order." : "No WhatsApp routes are configured yet. Open the Telegram bot to see the current WhatsApp menu.",
  };
}

async function getAllAppsCatalog(db, user) {
  const settings = await readSettings(db);
  if (Boolean(settings.s3Maintenance.enabled) || Boolean(settings.botFeatures.maintenance_enabled)) {
    return { items: [], message: "All Apps OTP is temporarily paused. Existing orders remain in your history." };
  }

  const cfg = settings.s3Config;
  const displayNames = {
    tg: "Telegram",
    wa: "WhatsApp",
    ig: "Instagram",
    fb: "Facebook",
    go: "Google",
    tt: "TikTok",
  };
  const snapshots = await db.collection("s3_snapshots")
    .find({ _id: /^s3:/, rows: { $exists: true, $ne: [] } })
    .limit(MAX_CATALOG_ITEMS)
    .toArray();

  const items = snapshots.map((snapshot) => {
    const sid = String(snapshot._id || "").replace(/^s3:/, "");
    const rows = Array.isArray(snapshot.rows) ? snapshot.rows : [];
    const prices = rows.map((row) => inrRetailPrice(row && row.cost, cfg, sid)).filter((price) => price > 0);
    const routeCount = rows.reduce((count, row) => count + (row && row.count > 0 ? 1 : 0), 0);
    return {
      name: displayNames[sid] || sid.replace(/[-_]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase()) || "OTP app",
      service: displayNames[sid] || sid,
      routes: routeCount,
      price: prices.length ? applyDiscount(Math.min(...prices), user) : null,
      updated_at: snapshot.t ? new Date(Number(snapshot.t) * 1000).toISOString() : null,
    };
  }).filter((item) => item.name);

  return {
    items,
    message: items.length ? "Cached All Apps routes are shown as a guide. The Telegram bot checks live routes and final prices before purchase." : "The live All Apps OTP catalogue is opened in Telegram, where the provider's complete app and country list is loaded.",
  };
}

async function getSocialMediaCatalog(db, user) {
  const settings = await readSettings(db);
  const enabled = isOn(settings.botFeatures.smm_enabled, isOn(settings.smmSettings.smm_enabled, true));
  if (!enabled) return { items: [], message: "Social Media ordering is currently paused. Existing orders remain available in your history." };

  const platforms = await db.collection("smm_platforms")
    .find({ slug: { $in: ["telegram", "instagram"] } }, { projection: { slug: 1, name: 1, emoji: 1 } })
    .limit(10)
    .toArray();
  const platformById = new Map(platforms.map((platform) => [String(platform._id), platform]));
  if (!platformById.size) return { items: [], message: "Social Media platforms are not configured yet. Open the bot to check service availability." };

  const docs = await db.collection("smm_services")
    .find({ platform_id: { $in: platforms.map((platform) => platform._id) }, active: { $ne: false } }, { projection: { platform_id: 1, name: 1, description: 1, price_per_1000: 1, min: 1, max: 1 } })
    .sort({ name: 1 })
    .limit(MAX_CATALOG_ITEMS)
    .toArray();

  const items = docs.map((service) => {
    const platform = platformById.get(String(service.platform_id)) || {};
    const rate = applyDiscount(service.price_per_1000, user);
    return {
      name: String(service.name || "Social service"),
      service_name: String(service.name || "Social service"),
      platform_name: String(platform.name || "Social Media"),
      icon: String(platform.emoji || ""),
      description: String(service.description || ""),
      price_per_1000: rate,
      min: Number.isFinite(Number(service.min)) ? Number(service.min) : null,
      max: Number.isFinite(Number(service.max)) ? Number(service.max) : null,
    };
  });
  return {
    items,
    message: items.length ? "Active Telegram and Instagram service rates are shown per 1,000. Orders are placed in Telegram." : "No active social-media services are configured yet.",
  };
}

async function getCatalog(db, user, serviceId) {
  switch (serviceId) {
    case "telegram-server1":
      return getTelegramServer1Catalog(db, user);
    case "telegram-server2":
      return { items: [], message: "Server 2 stock loads from the live country provider." };
    case "telegram-server3": {
      const settings = await readSettings(db);
      const config = settings.serverConfig;
      const enabled = isOn(config.s3, false) && isOn(config.lzt_enabled, false);
      const configured = Boolean(String(config.lzt_token || "").trim());
      return {
        items: [],
        message: !enabled
          ? "Telegram Server 3 is currently unavailable in the bot. Please check its status later."
          : !configured
            ? "Telegram Server 3 needs provider setup before listings can load."
            : "Server 3 listings and account filters are loaded live in Telegram. Open the bot and send /s3 to browse the current market.",
      };
    }
    case "whatsapp":
      return getWhatsAppCatalog(db, user);
    case "all-apps-otp":
      return getAllAppsCatalog(db, user);
    case "social-media":
      return getSocialMediaCatalog(db, user);
    default:
      return null;
  }
}

module.exports = async function handler(req, res) {
  setCors(res, "GET, OPTIONS");
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "GET") return res.status(405).json({ success: false, message: "Method not allowed." });

  try {
    const db = await getDatabase();
    const authed = await requireUser(db, req, res);
    if (!authed) return;

    const query = req.query || {};
    const action = String(query.action || "").trim().toLowerCase();
    if (action === "overview") {
      return res.status(200).json(await getServiceOverview(db));
    }

    const serviceId = String(query.service || "").trim().toLowerCase();
    if (!SERVICE_IDS.has(serviceId)) {
      return res.status(400).json({ success: false, message: "Choose a valid service." });
    }

    const catalog = await getCatalog(db, authed.user, serviceId);
    if (!catalog) return res.status(404).json({ success: false, message: "Service catalogue not found." });

    const overview = await getServiceOverview(db);
    const serviceOverview = overview.services.find((service) => service.id === serviceId) || null;
    return res.status(200).json({
      success: true,
      service: serviceId,
      items: catalog.items || [],
      message: catalog.message || "",
      overview: serviceOverview,
      bot_url: serviceBotUrl(serviceId === "whatsapp" ? "s3wa"
        : serviceId === "social-media" ? "smm"
          : ""),
    });
  } catch (error) {
    console.error("Service catalogue error:", error && error.message ? error.message : error);
    return res.status(500).json({ success: false, message: "Could not load the service catalogue." });
  }
};
