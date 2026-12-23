// LIVE BID FEEDER — Punjab Mines E-Auction -> Supabase Realtime
// HOW TO USE (takes 5 seconds):
// 1. Open any logged-in tab on https://mmdeauction.punjab.gov.pk
// 2. Press F12 -> Console -> paste this entire script -> press Enter
// 3. Keep this tab open (it checks all 27 auctions for 2026-12-23 every 6s and pushes ONLY changes!)
//    (Your mmdeauction authToken NEVER leaves your browser tab.)
//    Helpers:  liveFeederStatus()   |   stopLiveFeeder()
//
// NOTE: Replace YOUR_FEEDER_KEY below with your private feeder key (or use scripts/live_feeder.local.js).

(async () => {
  const SUPABASE_URL = "https://zkzjxijfuvdrzsilwdbs.supabase.co";
  const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_jo5jAMqOHRpnJqNTV0fnPQ_eqqtrGU4";
  const FEEDER_KEY = "YOUR_FEEDER_KEY"; // Replace with private feeder key
  const TARGET_DATE = "2026-12-23"; // Options: "2026-12-21" | "2026-12-22" | "2026-12-23" | "2026-12-24" | "all"
  const POLL_MS = 6000;
  const CONCURRENCY = 8;
  const FETCH_TIMEOUT_MS = 12000;
  const PUSH_BATCH_SIZE = 25;
  // Change-only mode: NEVER spam Supabase when nothing changed (0 writes on idle cycles!)

  const IDS_BY_DATE = {
    "2026-12-21": [4320,4321,4323,4324,4325,4326,4327,4328,4329,4330,4331,4332,4333,4334,4335,4336,4337,4338,4339,4340,4341,4342,4343,4344,4345,4346,4347,4348,4349,4350,4351,4352,4353,4354,4355],
    "2026-12-22": [4199,4200,4201,4202,4203,4204,4205,4206,4207,4208,4209,4210,4211,4212,4213,4214,4215,4216,4217,4228,4229,4230,4231,4232,4233,4234,4235,4239,4240,4241,4244,4256,4257,4279,4280,4281,4282,4283,4284,4285,4286,4287,4288,4289,4290,4291,4292,4293,4294,4295,4296,4297,4300,4301,4307,4308,4309,4310,4311,4312,4313,4314,4315,4316,4317,4318,4319,4322,4356],
    "2026-12-23": [4184,4185,4186,4187,4188,4189,4190,4191,4192,4193,4194,4195,4196,4197,4198,4218,4219,4220,4221,4222,4223,4224,4225,4226,4236,4237,4238],
    "2026-12-24": [4242,4243,4245,4246,4247,4248,4249,4250,4251,4252,4253,4254,4255,4265,4266,4267,4268,4269,4270,4271,4272,4273,4274,4275,4276,4277,4278,4302,4303,4304,4305,4306,4357,4358,4359,4360,4361,4362,4363,4364,4365,4366,4367,4368,4369],
  };
  const TARGET_IDS = TARGET_DATE === "all"
    ? Object.values(IDS_BY_DATE).flat()
    : (IDS_BY_DATE[TARGET_DATE] || []);

  if (!TARGET_IDS.length) {
    console.error("[LiveFeeder] Invalid TARGET_DATE:", TARGET_DATE);
    return;
  }
  if (!FEEDER_KEY || FEEDER_KEY === "YOUR_FEEDER_KEY") {
    console.error("[LiveFeeder] Set FEEDER_KEY before running.");
    return;
  }

  if (typeof window.stopLiveFeeder === "function") {
    window.stopLiveFeeder();
  }

  let running = true;
  let timerId = null;
  let totalCycles = 0;
  let totalPushed = 0;
  let lastOkCount = 0;
  let lastErrCount = 0;
  let lastActiveBlocks = 0;
  let lastCycleAt = null;
  const lastHashById = new Map();

  window.stopLiveFeeder = () => {
    running = false;
    if (timerId) clearTimeout(timerId);
    console.log("[LiveFeeder] Stopped.");
  };

  window.liveFeederStatus = () => ({
    running,
    targetDate: TARGET_DATE,
    totalTargets: TARGET_IDS.length,
    totalCycles,
    totalPushed,
    lastOkCount,
    lastErrCount,
    lastActiveBlocks,
    lastCycleAt,
  });

  function getAuthHeader() {
    const raw = localStorage.getItem("authToken") || "";
    if (!raw) return "";
    return raw.startsWith("Bearer ") ? raw : "Bearer " + raw;
  }

  function sanitizeBids(rawBids) {
    if (!Array.isArray(rawBids)) return [];
    return rawBids.slice(0, 50).map((b, i) => ({
      rank: i + 1,
      bidder: String(b.bidder_name || b.user_name || b.bidder || b.name || (b.user_id ? `User #${b.user_id}` : `Bidder ${i + 1}`)),
      user_id: b.user_id ? String(b.user_id) : "",
      amount: Number(b.bid_amount ?? b.amount ?? b.bid ?? 0) || 0,
      time: String(b.created_at || b.bid_date_time || b.bid_time || b.time || ""),
    }));
  }

  async function fetchWithTimeout(url, options, timeoutMs) {
    if (typeof AbortController !== "function") {
      return fetch(url, options);
    }
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetch(url, Object.assign({}, options, { signal: ctrl.signal }));
    } finally {
      clearTimeout(tid);
    }
  }

  async function fetchOne(id, authHeader) {
    const res = await fetchWithTimeout(
      "/eauction-web/backend/public/api/eauction/auction-new-item-detail",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: authHeader },
        body: JSON.stringify({ id: String(id), user_type: "bidder" }),
      },
      FETCH_TIMEOUT_MS
    );
    if (res.status === 401) {
      const err = new Error("UNAUTHORIZED");
      err.code = 401;
      throw err;
    }
    if (!res.ok) {
      const err = new Error("HTTP " + res.status);
      err.code = res.status;
      throw err;
    }
    const json = await res.json();
    const item = (json && json.data && json.data.item) || {};
    const auction = (json && json.data && json.data.auction) || {};
    const bids = sanitizeBids(item.bids);
    const maxFromBids = bids.reduce((mx, b) => Math.max(mx, b.amount), 0);
    const maxBid = Math.max(Number(item.max_bid || item.highest_bid || 0) || 0, maxFromBids);
    const bidCount = Number(item.total_bids ?? item.bids_count ?? bids.length) || bids.length;
    const isEnded = Boolean(auction.status && String(auction.status).toLowerCase().includes("end"));
    const status = isEnded ? "ended" : item.is_open ? "live" : maxBid > 0 || bidCount > 0 ? "live" : "scheduled";

    return {
      auction_item_id: id,
      max_bid: maxBid,
      no_of_bids: bidCount,
      bids_json: bids,
      registered_count: Number(item.submitted_cdrs_count ?? (Array.isArray(item.receipt_upload) ? item.receipt_upload.length : 0)) || 0,
      approved_count: Number(item.approved_cdrs_count ?? 0) || 0,
      auction_status: status,
      end_date_time: String(auction.end_date_time || ""),
    };
  }

  async function pushRows(rows) {
    let written = 0;
    for (let i = 0; i < rows.length; i += PUSH_BATCH_SIZE) {
      const batch = rows.slice(i, i + PUSH_BATCH_SIZE);
      const res = await fetchWithTimeout(
        `${SUPABASE_URL}/rest/v1/rpc/upsert_live_bids`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            apikey: SUPABASE_PUBLISHABLE_KEY,
            Authorization: `Bearer ${SUPABASE_PUBLISHABLE_KEY}`,
          },
          body: JSON.stringify({ p_key: FEEDER_KEY, p_rows: batch }),
        },
        FETCH_TIMEOUT_MS
      );
      if (!res.ok) {
        const txt = await res.text();
        throw new Error(`Supabase RPC failed (${res.status}): ${txt}`);
      }
      const n = await res.json();
      written += Number(n || 0);
    }
    return written;
  }

  async function cycle() {
    if (!running) return;
    const authHeader = getAuthHeader();
    if (!authHeader) {
      console.warn("[LiveFeeder] Logged out on this tab! Please log in on mmdeauction.punjab.gov.pk — retrying in 10s...");
      timerId = setTimeout(cycle, 10000);
      return;
    }

    const t0 = performance.now();
    const fetched = [];
    let unauth = false;
    let errCount = 0;
    let sampleErr = "";

    for (let i = 0; i < TARGET_IDS.length; i += CONCURRENCY) {
      if (!running) return;
      const chunk = TARGET_IDS.slice(i, i + CONCURRENCY);
      const settled = await Promise.all(
        chunk.map((id) =>
          fetchOne(id, authHeader)
            .then((value) => ({ ok: true, value }))
            .catch((reason) => ({ ok: false, id, reason }))
        )
      );
      for (const s of settled) {
        if (s.ok) {
          fetched.push(s.value);
        } else if (s.reason && s.reason.code === 401) {
          unauth = true;
        } else {
          errCount += 1;
          if (!sampleErr) sampleErr = `ID ${s.id}: ${(s.reason && s.reason.message) || s.reason}`;
        }
      }
      if (unauth) break;
    }

    if (unauth) {
      console.warn("[LiveFeeder] Session expired (401). Please log back in to resume live sync!");
      timerId = setTimeout(cycle, 10000);
      return;
    }

    const changed = fetched.filter((row) => {
      const topBid = row.bids_json && row.bids_json[0] ? row.bids_json[0] : null;
      const sig = JSON.stringify([
        row.max_bid,
        row.no_of_bids,
        row.registered_count,
        row.approved_count,
        row.auction_status,
        row.end_date_time,
        row.bids_json.length,
        topBid ? `${topBid.user_id}:${topBid.amount}:${topBid.time}` : "",
      ]);
      if (lastHashById.get(row.auction_item_id) !== sig) {
        lastHashById.set(row.auction_item_id, sig);
        return true;
      }
      return false;
    });

    const activeBids = fetched.filter((r) => r.no_of_bids > 0 || r.max_bid > 0).length;
    const ms = Math.round(performance.now() - t0);
    totalCycles += 1;
    lastOkCount = fetched.length;
    lastErrCount = errCount;
    lastActiveBlocks = activeBids;
    lastCycleAt = new Date().toLocaleTimeString();

    if (errCount > 0) {
      console.warn(`[${lastCycleAt}] ${errCount} fetch error(s) — e.g. ${sampleErr}`);
    }

    try {
      if (changed.length > 0) {
        const written = await pushRows(changed);
        totalPushed += written;
        console.log(
          `[${lastCycleAt}] LIVE UPDATE! Checked ${fetched.length}/${TARGET_IDS.length} (${ms}ms) | pushed ${written}/${changed.length} changed | ${activeBids} active blocks | total writes: ${totalPushed}`
        );
      } else {
        console.log(
          `[${lastCycleAt}] Checked ${fetched.length}/${TARGET_IDS.length} (${ms}ms) | ${activeBids} active blocks — no new bids (0 Supabase writes)`
        );
      }
    } catch (e) {
      changed.forEach((r) => lastHashById.delete(r.auction_item_id));
      console.error("[LiveFeeder] Push error:", e.message);
    }

    if (running) timerId = setTimeout(cycle, POLL_MS);
  }

  console.log(
    `%c[LiveFeeder] Started for ${TARGET_DATE} (${TARGET_IDS.length} auctions, every ${POLL_MS / 1000}s). Commands: liveFeederStatus() | stopLiveFeeder()`,
    "color:#059669;font-weight:bold"
  );
  cycle();
})();
