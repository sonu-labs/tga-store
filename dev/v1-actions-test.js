/*
  Regression test for the public API action dispatcher (development only).

    node dev/v1-actions-test.js

  Boots lib/routes/v1.js with fake modules (no MongoDB, no provider calls) and
  checks that every documented action resolves regardless of case/separators.
  Guards the bug where `action` was lowercased before being compared to the
  camelCase literals `getNumber` / `getCode`, which made both actions answer
  "Unknown action".
*/

const path = require("path");

const ROOT = path.join(__dirname, "..");

/* ---------------------------------------------------------------- fakes */

const state = { orders: [], inserted: [] };

function cursor(result) {
  return { catch: () => cursor(result), then: (fn) => Promise.resolve(result).then(fn) };
}

const db = {
  collection(name) {
    if (name === "api_keys") {
      return {
        findOne: async () => ({ _id: "TESTKEY", user_id: 1 }),
        updateOne: () => cursor(null),
      };
    }
    if (name === "users") {
      return {
        findOne: async () => ({ _id: 1, balance: 5000, username: "tester" }),
        findOneAndUpdate: async () => ({ value: { _id: 1, balance: 4900, username: "tester" } }),
        updateOne: async () => ({ modifiedCount: 1 }),
      };
    }
    if (name === "orders") {
      return {
        findOne: async (q) => state.orders.find((o) => (q.number ? q.number.$in.includes(o.number) : true)) || null,
        insertOne: async (doc) => {
          state.inserted.push(doc);
          return { insertedId: "order-1" };
        },
        updateOne: async () => ({ modifiedCount: 1 }),
      };
    }
    return { insertOne: async () => ({ insertedId: "log" }), updateOne: async () => ({}) };
  },
};

const fakes = {
  "../lib/db": {
    getDatabase: async () => db,
    readJsonBody: () => ({}),
    setCors: () => {},
    findUserById: async () => ({ _id: 1, balance: 5000, username: "tester" }),
  },
  "../lib/site": {
    getMaintenance: async () => ({ enabled: false }),
    logEvent: async () => {},
  },
  "../lib/tglion": {
    getCountryInfo: async (code) => ({ code, name: "Indonesia", qty: 5, price: "0.30" }),
    getNumber: async () => ({ Number: "+6281234567890", name: "Indonesia" }),
    getCode: async () => ({ Number: "+6281234567890", code: "48213", pass: "Pw123" }),
  },
  "../lib/server2": {
    fetchServer2Countries: async () => ({
      countries: [{ code: "ID", name: "Indonesia", code_Num: "360", qty: 12, price: "0.30" }],
    }),
  },
  "../lib/money": { sellingPriceInr: () => 100, sellingPriceUsd: () => 1.2 },
  "../lib/orders": {
    BOT_VISIBLE_STATUS: "completed",
    telegramIdOf: () => 7888066934,
    accountIdOf: () => "acc-1",
    ownerQueries: () => [{ user_id: 7888066934 }],
  },
  "../lib/notify": { notifyWebsitePurchase: async () => {}, notifyOtpDelivered: async () => {} },
};

for (const [rel, fake] of Object.entries(fakes)) {
  const file = require.resolve(rel); // resolves relative to this file
  require.cache[file] = {
    id: file,
    filename: file,
    loaded: true,
    exports: fake,
    children: [],
    paths: [],
  };
}

const handler = require(path.join(ROOT, "lib", "routes", "v1.js"));

/* --------------------------------------------------------------- runner */

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    setHeader(k, v) {
      this.headers[k] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    },
    end() {
      this.ended = true;
      return this;
    },
  };
}

async function call(query) {
  const req = { method: "GET", query: { ...query, apiKey: "TESTKEY" } };
  const res = makeRes();
  await handler(req, res);
  return { status: res.statusCode, body: res.payload };
}

const cases = [];
function check(name, fn) {
  cases.push({ name, fn });
}

const okAction = (action) =>
  check(`action=${action}`, async () => {
    const { status, body } = await call({ action, country_code: "id", number: "+6281234567890" });
    if (status !== 200 || body.status !== "ok") {
      throw new Error(`expected 200/ok, got ${status} ${JSON.stringify(body)}`);
    }
    return body;
  });

["getNumber", "getnumber", "GETNUMBER", "get_number", "Get-Number"].forEach(okAction);
["get_balance", "GET_BALANCE", "getBalance", "Get-Balance"].forEach(okAction);
["available_countries", "AVAILABLE_COUNTRIES", "availableCountries", "Available-Countries"].forEach(okAction);
["country_info", "COUNTRY_INFO", "countryInfo", "Country-Info"].forEach(okAction);

// getNumber must actually hit the buy path, not the dispatcher fallback.
check("getNumber buys a number", async () => {
  const before = state.inserted.length;
  const { body } = await call({ action: "getNumber", country_code: "id" });
  if (!body.Number) throw new Error("missing Number in response");
  if (state.inserted.length !== before + 1) throw new Error("order was not recorded");
  return body;
});

// getCode must look up the order and return the OTP.
check("getCode returns the OTP", async () => {
  state.orders.push({
    _id: "order-existing",
    user_id: 7888066934,
    number: "+6281234567890",
    country: "Indonesia",
    country_code: "ID",
    price: 100,
    delivery_status: "waiting",
  });
  const { status, body } = await call({ action: "getCode", number: "+6281234567890" });
  if (status !== 200 || body.code !== "48213") {
    throw new Error(`expected the OTP, got ${status} ${JSON.stringify(body)}`);
  }
  return body;
});

check("unknown action still reports clearly", async () => {
  const { status, body } = await call({ action: "get_number_otp" });
  if (status !== 400 || !/Unknown action/.test(body.message)) {
    throw new Error(`expected 400 Unknown action, got ${status} ${JSON.stringify(body)}`);
  }
  if (!/getNumber \| getCode/.test(body.message)) throw new Error("hint list missing");
  return body;
});

check("missing action still reports clearly", async () => {
  const { status, body } = await call({ action: "" });
  if (status !== 400 || body.message !== "Missing action parameter.") {
    throw new Error(`expected missing-action error, got ${status} ${JSON.stringify(body)}`);
  }
  return body;
});

(async () => {
  let failed = 0;
  for (const c of cases) {
    try {
      const body = await c.fn();
      console.log(`ok   ${c.name}${body && body.balance ? ` → ${body.balance}` : ""}`);
    } catch (e) {
      failed += 1;
      console.error(`FAIL ${c.name}: ${e.message}`);
    }
  }
  console.log(`\n${cases.length - failed}/${cases.length} passed`);
  process.exit(failed ? 1 : 0);
})();
