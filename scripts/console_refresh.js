// Fast 5-Second Refresh Snippet for Punjab Mines E-Auction (70 Blocks)
// HOW TO USE:
// 1. Open any logged-in tab on https://mmdeauction.punjab.gov.pk
// 2. Press F12 -> Console tab -> paste this entire script -> press Enter
// 3. In ~4-5 seconds, `fresh_70_scan.json` downloads automatically!
// 4. Double-click `update.bat` in your saved_bids folder to update the website & all 70 pages.
// (Strictly READ-ONLY. Never prints, saves, or uploads your authToken or cookies.)

(async () => {
  const IDS = [4279,4280,4281,4282,4283,4284,4285,4286,4287,4288,4289,4290,4291,4292,4293,4294,4295,4296,4297,4300,4301,4307,4308,4309,4310,4311,4312,4313,4314,4315,4316,4317,4318,4319,4320,4321,4322,4323,4324,4325,4326,4327,4328,4329,4330,4331,4332,4333,4334,4335,4336,4337,4338,4339,4340,4341,4342,4343,4344,4345,4346,4347,4348,4349,4350,4351,4352,4353,4354,4355];
  const ENDPOINT = "/eauction-web/backend/public/api/eauction/auction-new-item-detail";
  const CONCURRENCY = 6;
  const token = localStorage.getItem("authToken") || "";
  if (!token) {
    console.error("Not logged in (authToken missing). Please log in to mmdeauction.punjab.gov.pk first.");
    return;
  }

  const t0 = performance.now();
  const headers = { "Content-Type": "application/json", "Authorization": "Bearer " + token };
  const results = [];
  const failed = [];

  async function fetchOne(id) {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: String(id), user_type: "bidder" }),
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const json = await res.json();
    const item = (json && json.data && json.data.item) || {};
    const rawList = Array.isArray(item.receipt_upload) ? item.receipt_upload : [];
    const uids = rawList.map((v) => Number(v && typeof v === "object" ? v.user_id || v.id : v)).filter((n) => Number.isFinite(n) && n > 0);
    return {
      id,
      u: uids,
      m: Number(item.max_bid || item.highest_bid || 0),
      b: Number(item.total_bids ?? item.bids_count ?? (Array.isArray(item.bids) ? item.bids.length : 0)),
      s: res.status,
    };
  }

  console.log(`Scanning ${IDS.length} blocks (concurrency=${CONCURRENCY})...`);
  for (let i = 0; i < IDS.length; i += CONCURRENCY) {
    const chunk = IDS.slice(i, i + CONCURRENCY);
    const settled = await Promise.allSettled(chunk.map(fetchOne));
    settled.forEach((out, idx) => {
      if (out.status === "fulfilled") results.push(out.value);
      else failed.push(chunk[idx]);
    });
  }
  for (const id of failed) {
    try { results.push(await fetchOne(id)); } catch (e) { console.error("Failed ID", id, e.message); }
  }

  results.sort((a, b) => a.id - b.id);
  const elapsed = Math.round(performance.now() - t0);
  const payload = { scanned_at: new Date().toISOString(), count: results.length, elapsed_ms: elapsed, items: results };
  const blob = new Blob([JSON.stringify(payload)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "fresh_70_scan.json";
  document.body.appendChild(a);
  a.click();
  a.remove();
  console.log(`Done! ${results.length}/${IDS.length} blocks scanned in ${(elapsed / 1000).toFixed(1)}s. Downloaded fresh_70_scan.json.`);
})();
