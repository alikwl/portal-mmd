(function () {
  "use strict";

  const registry = window.AUCTION_REGISTRY;
  if (!registry || !Array.isArray(registry.auctions)) {
    const root = document.getElementById("contentArea");
    if (root) {
      root.textContent = "Data file data/registered_data.js could not be loaded. Run scripts/build_data.py first.";
    }
    return;
  }

  const state = {
    view: "blocks", // "blocks" | "categories" | "users_summary" | "users" | "live_feed" | "closed_bids"
    search: "",
    category: "ALL",
    district: "ALL",
    date: "ALL",
    status: "active_upcoming",
    sort: "checked_desc",
    multiBlockOnly: false,
    biddersOnly: false,
    includeEmptyClosed: false,
    liveFeedLimit: 200,
    categoriesOpen: false,
    collapsedCategories: new Set(),
    activeModalAuction: null,
    activeUserSummary: null,
    lastFocusedElement: null,
    liveLastUpdated: null,
    flashedIds: new Set(),
  };

  // Live Realtime state keyed by auction_item_id
  const liveBidsMap = new Map();
  let supabaseClient = null;
  let realtimeChannel = null;
  let closedRefreshTimer = null;
  let lastSnapshotSyncAt = 0;
  let needsResyncOnSubscribe = false;
  let resyncListenersBound = false;
  let dashboardInitialized = false;
  const SESSION_KEY = "mmdDashboardSessionToken";
  const FAVORITES_KEY = "mmdFavoriteBlocks";

  function loadFavorites() {
    try {
      const raw = localStorage.getItem(FAVORITES_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) {
        return new Set(parsed.map((x) => Number(x)).filter((n) => !Number.isNaN(n) && n > 0));
      }
    } catch (_err) {
      // ignore storage errors
    }
    return new Set();
  }

  const favoriteIds = loadFavorites();

  function saveFavorites() {
    try {
      localStorage.setItem(FAVORITES_KEY, JSON.stringify(Array.from(favoriteIds)));
    } catch (_err) {
      // ignore storage errors
    }
  }

  function isFavorite(auction) {
    return Boolean(auction && favoriteIds.has(Number(auction.auction_item_id)));
  }

  function toggleFavorite(auction) {
    if (!auction) return false;
    const id = Number(auction.auction_item_id);
    if (favoriteIds.has(id)) {
      favoriteIds.delete(id);
    } else {
      favoriteIds.add(id);
    }
    saveFavorites();
    syncFavoritesButton();
    syncModalFavButton();
    render();
    return favoriteIds.has(id);
  }

  function createFavStarBtn(auction, inline) {
    const active = isFavorite(auction);
    const btn = makeEl(
      "button",
      `fav-star-btn${inline ? " fav-star-inline" : ""}${active ? " is-fav" : ""}`,
      active ? "★" : "☆"
    );
    btn.type = "button";
    btn.title = active ? "Remove from Favorites" : "Add to Favorites";
    btn.setAttribute("aria-label", active ? "Remove block from favorites" : "Add block to favorites");
    btn.setAttribute("aria-pressed", active ? "true" : "false");
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleFavorite(auction);
    });
    return btn;
  }

  // Compute unique user directory with exact list of blocks registered in (rebuilt on live reg sync)
  const userDirectoryMap = new Map();
  let userDirectory = [];
  const userBlockCounts = new Map();

  function rebuildUserDirectory() {
    userDirectoryMap.clear();
    userBlockCounts.clear();
    registry.auctions.forEach((auction) => {
      (auction.users || []).forEach((user) => {
        const uid = user.user_id || user.registered_user;
        if (!uid) return;
        if (!userDirectoryMap.has(uid)) {
          userDirectoryMap.set(uid, {
            user_id: user.user_id || "",
            registered_user: user.registered_user || "",
            firm_name: user.firm_name || "",
            phone: user.phone || "",
            cnic: user.cnic || "",
            user_address: user.user_address || "",
            blocks: [],
            categoriesSet: new Set(),
            total_reserved_price: 0,
          });
        }
        const entry = userDirectoryMap.get(uid);
        if (!entry.firm_name && user.firm_name) entry.firm_name = user.firm_name;
        if (!entry.phone && user.phone) entry.phone = user.phone;
        if (!entry.cnic && user.cnic) entry.cnic = user.cnic;
        if (!entry.user_address && user.user_address) entry.user_address = user.user_address;
        entry.blocks.push({
          auction,
          bid_status: user.bid_status || "No Bid Yet",
          is_new: Boolean(user.is_new),
          added_at: user.added_at || null,
        });
        if (auction.category) entry.categoriesSet.add(auction.category);
        entry.total_reserved_price += Number(auction.reserved_price || 0);
      });
    });

    userDirectory = Array.from(userDirectoryMap.values())
      .map((u) => ({
        ...u,
        block_count: u.blocks.length,
        new_block_count: u.blocks.filter((b) => b.is_new).length,
        has_new: u.blocks.some((b) => b.is_new),
        categories: Array.from(u.categoriesSet).sort(),
      }))
      .sort((a, b) => b.block_count - a.block_count || a.registered_user.localeCompare(b.registered_user));

    userDirectory.forEach((u) => {
      if (u.user_id) userBlockCounts.set(u.user_id, u.block_count);
    });

    registry.summary.total_auctions = registry.auctions.length;
    registry.summary.checked_auctions = registry.auctions.length;
    registry.summary.with_users = registry.auctions.filter((a) => (a.users || []).length > 0).length;
    registry.summary.empty_auctions = registry.auctions.length - registry.summary.with_users;
    registry.summary.total_registrations = registry.auctions.reduce((s, a) => s + (a.users || []).length, 0);
    registry.summary.total_new_users = registry.auctions.reduce((s, a) => s + (a.users || []).filter((u) => u.is_new).length, 0);
    registry.summary.updated_blocks = registry.auctions.filter((a) => (a.users || []).some((u) => u.is_new)).length;
    registry.summary.unique_users = userDirectory.length;

    // Keep category counts in sync when live-discovered blocks are merged
    const catMap = new Map();
    registry.auctions.forEach((a) => {
      const cat = a.category || "Uncategorized";
      if (!catMap.has(cat)) {
        catMap.set(cat, { name: cat, total_blocks: 0, checked_blocks: 0, with_users: 0, empty_blocks: 0, pending_blocks: 0, total_registrations: 0 });
      }
      const c = catMap.get(cat);
      c.total_blocks += 1;
      c.checked_blocks += 1;
      const uLen = (a.users || []).length;
      if (uLen > 0) c.with_users += 1;
      else c.empty_blocks += 1;
      c.total_registrations += uLen;
    });
    const prevOrder = new Map((registry.categories || []).map((c, idx) => [c.name, idx]));
    registry.categories = Array.from(catMap.values()).sort((a, b) => {
      const ia = prevOrder.has(a.name) ? prevOrder.get(a.name) : 9999;
      const ib = prevOrder.has(b.name) ? prevOrder.get(b.name) : 9999;
      return ia - ib || b.total_blocks - a.total_blocks || a.name.localeCompare(b.name);
    });
  }

  rebuildUserDirectory();

  const el = {
    progressBanner: document.getElementById("progressBanner"),
    progressText: document.getElementById("progressText"),
    progressActions: document.getElementById("progressActions"),
    kpiGrid: document.getElementById("kpiGrid"),
    searchInput: document.getElementById("searchInput"),
    clearSearchBtn: document.getElementById("clearSearchBtn"),
    districtSelect: document.getElementById("districtSelect"),
    todayOnlyBtn: document.getElementById("todayOnlyBtn"),
    runningNowBtn: document.getElementById("runningNowBtn"),
    runningNowBtnText: document.getElementById("runningNowBtnText"),
    liveFeedBtn: document.getElementById("liveFeedBtn"),
    liveFeedBtnText: document.getElementById("liveFeedBtnText"),
    closedBidsBtn: document.getElementById("closedBidsBtn"),
    closedBidsBtnText: document.getElementById("closedBidsBtnText"),
    favoritesBtn: document.getElementById("favoritesBtn"),
    favoritesBtnText: document.getElementById("favoritesBtnText"),
    dateSelect: document.getElementById("dateSelect"),
    statusSelect: document.getElementById("statusSelect"),
    sortSelect: document.getElementById("sortSelect"),
    toggleCategoriesBtn: document.getElementById("toggleCategoriesBtn"),
    toggleCategoriesText: document.getElementById("toggleCategoriesText"),
    categoryChips: document.getElementById("categoryChips"),
    resultsSummary: document.getElementById("resultsSummary"),
    contentArea: document.getElementById("contentArea"),
    exportCsvBtn: document.getElementById("exportCsvBtn"),
    exportJsonBtn: document.getElementById("exportJsonBtn"),
    footerMeta: document.getElementById("footerMeta"),
    viewButtons: Array.from(document.querySelectorAll("[data-view]")),
    blockModal: document.getElementById("blockModal"),
    modalEyebrow: document.getElementById("modalEyebrow"),
    modalTitle: document.getElementById("modalTitle"),
    modalSubtitle: document.getElementById("modalSubtitle"),
    modalCloseBtn: document.getElementById("modalCloseBtn"),
    modalStatBoxes: document.getElementById("modalStatBoxes"),
    modalLiveBidsArea: document.getElementById("modalLiveBidsArea"),
    modalSearchInput: document.getElementById("modalSearchInput"),
    liveStatusPill: document.getElementById("liveStatusPill"),
    liveStatusText: document.getElementById("liveStatusText"),
    loginGate: document.getElementById("loginGate"),
    loginForm: document.getElementById("loginForm"),
    loginUsername: document.getElementById("loginUsername"),
    loginPassword: document.getElementById("loginPassword"),
    togglePwBtn: document.getElementById("togglePwBtn"),
    loginError: document.getElementById("loginError"),
    loginSubmitBtn: document.getElementById("loginSubmitBtn"),
    loginChecking: document.getElementById("loginChecking"),
    appShell: document.getElementById("appShell"),
    authUserPill: document.getElementById("authUserPill"),
    logoutBtn: document.getElementById("logoutBtn"),
    modalFavBtn: document.getElementById("modalFavBtn"),
    modalPageLink: document.getElementById("modalPageLink"),
    modalLiveLink: document.getElementById("modalLiveLink"),
    modalUsersArea: document.getElementById("modalUsersArea"),
    userModal: document.getElementById("userModal"),
    userModalEyebrow: document.getElementById("userModalEyebrow"),
    userModalTitle: document.getElementById("userModalTitle"),
    userModalSubtitle: document.getElementById("userModalSubtitle"),
    userModalCloseBtn: document.getElementById("userModalCloseBtn"),
    userModalStats: document.getElementById("userModalStats"),
    userModalBidsArea: document.getElementById("userModalBidsArea"),
    userModalSearchInput: document.getElementById("userModalSearchInput"),
    userModalCopyPhoneBtn: document.getElementById("userModalCopyPhoneBtn"),
    userModalBlocksArea: document.getElementById("userModalBlocksArea"),
  };

  function makeEl(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function safeHttpsUrl(url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "https:") return parsed.toString();
    } catch (_err) {
      return null;
    }
    return null;
  }

  function formatPhoneHref(phone) {
    const digits = String(phone || "").replace(/[^0-9+]/g, "");
    if (!digits) return null;
    if (digits.length === 10 && digits.startsWith("3")) {
      return `tel:0${digits}`;
    }
    return `tel:${digits}`;
  }

  function getTodayKeyPKT() {
    try {
      return new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Karachi",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date());
    } catch (_err) {
      const d = new Date();
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    }
  }

  function syncTodayButton() {
    if (!el.todayOnlyBtn) return;
    const todayKey = getTodayKeyPKT();
    const active = state.date === todayKey;
    el.todayOnlyBtn.classList.toggle("active", active);
    el.todayOnlyBtn.setAttribute("aria-pressed", active ? "true" : "false");
  }

  function auctionDateKey(auction) {
    const dt = String(auction.start_date_time || "");
    return dt ? dt.slice(0, 10) : "";
  }

  function formatDateLabel(dateKey) {
    if (!dateKey) return "No Date";
    const parts = dateKey.split("-");
    if (parts.length !== 3) return dateKey;
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const m = parseInt(parts[1], 10) - 1;
    const d = parseInt(parts[2], 10);
    return `${d} ${months[m] || parts[1]} ${parts[0]}`;
  }

  function formatDateTimeShort(dtStr) {
    if (!dtStr) return "—";
    const [datePart, timePart] = String(dtStr).split(" ");
    const dateLabel = formatDateLabel(datePart);
    if (!timePart) return dateLabel;
    const [hhRaw, mm = "00"] = timePart.split(":");
    const hh = parseInt(hhRaw, 10);
    if (Number.isNaN(hh)) return dateLabel;
    const ampm = hh >= 12 ? "PM" : "AM";
    const h12 = hh % 12 || 12;
    return `${dateLabel}, ${h12}:${mm} ${ampm}`;
  }

  function getLive(auction) {
    return liveBidsMap.get(Number(auction.auction_item_id)) || null;
  }

  function getMaxBid(auction) {
    const live = getLive(auction);
    return live ? Number(live.max_bid || 0) : Number(auction.max_bid || 0);
  }

  function getBidCount(auction) {
    const live = getLive(auction);
    return live ? Number(live.no_of_bids || 0) : Number(auction.no_of_bids || 0);
  }

  function updateLivePill(mode, detail) {
    if (!el.liveStatusPill || !el.liveStatusText) return;
    el.liveStatusPill.classList.remove("live-online", "live-connecting", "live-offline");
    if (mode === "online") {
      el.liveStatusPill.classList.add("live-online");
      const running = countRunningAuctions();
      const timeStr = state.liveLastUpdated
        ? ` • ${new Date(state.liveLastUpdated).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`
        : "";
      el.liveStatusText.textContent = running > 0 ? `LIVE • ${running} Running${timeStr}` : `LIVE • All Closed${timeStr}`;
    } else if (mode === "offline") {
      el.liveStatusPill.classList.add("live-offline");
      el.liveStatusText.textContent = detail || "Offline";
    } else {
      el.liveStatusPill.classList.add("live-connecting");
      el.liveStatusText.textContent = detail || "Connecting…";
    }
  }

  function buildLiveBidBar(auction) {
    const live = getLive(auction);
    const maxBid = getMaxBid(auction);
    const count = getBidCount(auction);
    if (!live && maxBid === 0 && count === 0) return null;

    const hasBids = maxBid > 0 || count > 0;
    const isFlashing = state.flashedIds.has(Number(auction.auction_item_id));
    const bar = makeEl("div", `live-bid-bar${hasBids ? "" : " live-empty"}${isFlashing ? " live-flash" : ""}`);

    if (hasBids) {
      const left = makeEl("div", "live-bid-left");
      left.appendChild(makeEl("span", "live-bid-kicker", isAuctionClosed(auction) ? "CLOSED" : "LIVE MAX"));
      left.appendChild(makeEl("span", "live-bid-amount tabular", `Rs. ${formatNumber(maxBid)}`));
      bar.appendChild(left);
      bar.appendChild(makeEl("span", "live-bid-meta tabular", `${count} ${count === 1 ? "Bid" : "Bids"}`));
    } else {
      const statusTxt = isAuctionClosed(auction) ? "Auction Ended — No Bids" : "Synced Live — No Bids Yet";
      bar.appendChild(makeEl("span", "", statusTxt));
      if (live && live.updated_at) {
        bar.appendChild(
          makeEl("span", "live-bid-meta tabular", new Date(live.updated_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }))
        );
      }
    }
    return bar;
  }

  function isExciseAuction(auction) {
    return Boolean(auction && String(auction.source || "").toLowerCase() === "excise");
  }

  function resolveUserIdKey(rawUid, auction) {
    const s = String(rawUid || "").trim();
    if (!s) return "";
    if (s.startsWith("EX-")) return s;
    return isExciseAuction(auction) ? `EX-${s}` : s;
  }

  function resolveBidderName(bid, auction) {
    if (bid && bid.user_id) {
      const key = resolveUserIdKey(bid.user_id, auction);
      const cached = userDirectoryMap.get(key);
      if (cached && cached.registered_user) return cached.registered_user;
    }
    return (bid && bid.bidder) || "Unknown Bidder";
  }

  function formatBidTimeShort(timeStr) {
    if (!timeStr) return "—";
    const s = String(timeStr).trim();
    const parts = s.split(" ");
    const datePart = parts[0] || "";
    const timePart = parts[1] || "";
    if (!timePart) return formatDateLabel(datePart);
    const [hhRaw, mm = "00", ss = "00"] = timePart.split(":");
    const hh = parseInt(hhRaw, 10);
    if (Number.isNaN(hh)) return s;
    const ampm = hh >= 12 ? "PM" : "AM";
    const h12 = hh % 12 || 12;
    const todayKey = getTodayKeyPKT();
    const timeNice = `${h12}:${mm}:${ss} ${ampm}`;
    return datePart === todayKey ? timeNice : `${formatDateLabel(datePart)}, ${timeNice}`;
  }

  function getAllLiveBidsFlattened() {
    const auctionById = new Map();
    registry.auctions.forEach((a) => auctionById.set(Number(a.auction_item_id), a));

    const events = [];
    liveBidsMap.forEach((live, id) => {
      const auction = auctionById.get(Number(id));
      if (!auction) return;
      const bids = Array.isArray(live.bids_json) ? live.bids_json : [];
      const topAmount = Math.max(Number(live.max_bid || 0), bids.reduce((m, b) => Math.max(m, Number(b.amount || 0)), 0));
      bids.forEach((b, idx) => {
        const amt = Number(b.amount || 0);
        const isLeading = idx === 0 || (topAmount > 0 && amt === topAmount && (b.rank === 1 || idx === 0));
        const bidUidKey = resolveUserIdKey(b.user_id, auction);
        events.push({
          auction,
          user_id: bidUidKey,
          bidder_name: resolveBidderName(b, auction),
          amount: amt,
          time: String(b.time || ""),
          rank: Number(b.rank || idx + 1),
          is_leading: isLeading,
          is_new_flash: state.flashedIds.has(Number(id)),
        });
      });
    });

    events.sort((a, b) => (b.time || "").localeCompare(a.time || "") || b.amount - a.amount);
    return events;
  }

  function getBidsByUser(userId) {
    const uid = String(userId || "");
    if (!uid) return [];
    return getAllLiveBidsFlattened().filter((ev) => ev.user_id === uid);
  }

  function parsePKTDateTime(dtStr) {
    if (!dtStr) return null;
    const s = String(dtStr).trim().replace(" ", "T");
    const iso = /[Z+-]\d{2}:?\d{2}$/.test(s) ? s : `${s}+05:00`;
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? null : ms;
  }

  function getEffectiveEndTimeStr(auction) {
    const live = getLive(auction);
    if (live && live.end_date_time) return String(live.end_date_time);
    return String(auction.end_date_time || "");
  }

  function isAuctionClosed(auction, nowMs) {
    const live = getLive(auction);
    if (live && live.auction_status === "ended") return true;
    const endMs = parsePKTDateTime(getEffectiveEndTimeStr(auction));
    if (endMs === null) return false;
    return (nowMs || Date.now()) > endMs;
  }

  function getTopBid(auction) {
    const live = getLive(auction);
    const bids = live && Array.isArray(live.bids_json) ? live.bids_json : [];
    if (!bids.length) return null;
    return bids.reduce((best, b) => {
      if (!best) return b;
      return Number(b.amount || 0) > Number(best.amount || 0) ? b : best;
    }, null);
  }

  function getClosedBidsEntries(options) {
    const includeEmpty = options && options.includeEmpty;
    const nowMs = Date.now();
    const list = [];
    registry.auctions.forEach((auction) => {
      if (!isAuctionClosed(auction, nowMs)) return;
      const maxBid = getMaxBid(auction);
      const bidCount = getBidCount(auction);
      if (!includeEmpty && maxBid <= 0 && bidCount <= 0) return;
      const topBid = getTopBid(auction);
      const winnerName = maxBid > 0 || bidCount > 0 ? resolveBidderName(topBid, auction) : "No Bids";
      const winnerUserId = topBid && topBid.user_id ? resolveUserIdKey(topBid.user_id, auction) : "";
      const reserve = Number(auction.reserved_price || 0);
      const diff = maxBid > 0 && reserve > 0 ? maxBid - reserve : 0;
      const pct = maxBid > 0 && reserve > 0 ? (diff / reserve) * 100 : 0;
      const closedAtStr = (topBid && topBid.time) || getEffectiveEndTimeStr(auction);
      list.push({
        auction,
        max_bid: maxBid,
        reserved_price: reserve,
        diff,
        pct,
        bid_count: bidCount,
        winner_name: winnerName,
        winner_user_id: winnerUserId,
        closed_at: closedAtStr,
        end_date_time: getEffectiveEndTimeStr(auction),
      });
    });
    return list;
  }

  function countExtendedActiveAuctions() {
    const nowMs = Date.now();
    let count = 0;
    registry.auctions.forEach((auction) => {
      if (!isAuctionClosed(auction, nowMs) && (getMaxBid(auction) > 0 || getBidCount(auction) > 0)) {
        count += 1;
      }
    });
    return count;
  }

  function isAuctionRunning(auction, nowMs) {
    const now = nowMs || Date.now();
    if (isAuctionClosed(auction, now)) return false;
    const live = getLive(auction);
    if (live && live.auction_status === "live") return true;
    if (getMaxBid(auction) > 0 || getBidCount(auction) > 0) return true;
    const startMs = parsePKTDateTime(auction.start_date_time);
    const endMs = parsePKTDateTime(getEffectiveEndTimeStr(auction));
    if (startMs !== null && endMs !== null) {
      return now >= startMs && now <= endMs;
    }
    return false;
  }

  function isAuctionUpcoming(auction, nowMs) {
    const now = nowMs || Date.now();
    return !isAuctionClosed(auction, now) && !isAuctionRunning(auction, now);
  }

  function getLifecycleCounts(nowMs) {
    const now = nowMs || Date.now();
    let running = 0;
    let upcoming = 0;
    let closed = 0;
    let closedWithBids = 0;
    let activeWithUsers = 0;
    registry.auctions.forEach((auction) => {
      if (isAuctionClosed(auction, now)) {
        closed += 1;
        if (getMaxBid(auction) > 0 || getBidCount(auction) > 0) closedWithBids += 1;
      } else if (isAuctionRunning(auction, now)) {
        running += 1;
        if ((auction.users || []).length > 0) activeWithUsers += 1;
      } else {
        upcoming += 1;
        if ((auction.users || []).length > 0) activeWithUsers += 1;
      }
    });
    return {
      total: registry.auctions.length,
      running,
      upcoming,
      closed,
      closedWithBids,
      activeWithUsers,
    };
  }

  function countRunningAuctions() {
    const nowMs = Date.now();
    let count = 0;
    registry.auctions.forEach((auction) => {
      if (isAuctionRunning(auction, nowMs)) count += 1;
    });
    return count;
  }

  function syncFavoritesButton() {
    if (!el.favoritesBtn) return;
    const count = favoriteIds.size;
    const active = state.status === "favorites" && state.view === "blocks";
    el.favoritesBtn.classList.toggle("active", active);
    el.favoritesBtn.setAttribute("aria-pressed", active ? "true" : "false");
    if (el.favoritesBtnText) {
      el.favoritesBtnText.textContent = count > 0 ? `Favorites (${count})` : "Favorites";
    }
  }

  function syncModalFavButton() {
    if (!el.modalFavBtn || !state.activeModalAuction) return;
    const active = isFavorite(state.activeModalAuction);
    el.modalFavBtn.classList.toggle("is-fav", active);
    el.modalFavBtn.setAttribute("aria-pressed", active ? "true" : "false");
    el.modalFavBtn.textContent = active ? "★ Favorited" : "☆ Favorite";
  }

  function syncRunningButton() {
    if (!el.runningNowBtn) return;
    const runningCount = countRunningAuctions();
    const active = state.status === "running" && state.view === "blocks";
    el.runningNowBtn.classList.toggle("active", active);
    el.runningNowBtn.setAttribute("aria-pressed", active ? "true" : "false");
    if (el.runningNowBtnText) {
      el.runningNowBtnText.textContent = runningCount > 0 ? `Running Now (${runningCount})` : "Running Now";
    }
  }

  function updateLiveFeedTabLabel() {
    const total = getAllLiveBidsFlattened().length;
    if (el.liveFeedBtnText) {
      el.liveFeedBtnText.textContent = total > 0 ? `Live Feed (${total})` : "Live Feed";
    }
    if (el.closedBidsBtnText) {
      const closedCount = getClosedBidsEntries({ includeEmpty: false }).length;
      el.closedBidsBtnText.textContent = closedCount > 0 ? `Closed Bids (${closedCount})` : "Closed Bids";
    }
    syncRunningButton();
  }

  function startClosedCountdownWatcher() {
    if (closedRefreshTimer) clearInterval(closedRefreshTimer);
    let lastClosedCount = getClosedBidsEntries({ includeEmpty: false }).length;
    let lastRunningCount = countRunningAuctions();
    closedRefreshTimer = setInterval(() => {
      const nowClosedCount = getClosedBidsEntries({ includeEmpty: false }).length;
      const nowRunningCount = countRunningAuctions();
      if (nowClosedCount !== lastClosedCount || nowRunningCount !== lastRunningCount) {
        lastClosedCount = nowClosedCount;
        lastRunningCount = nowRunningCount;
        updateLivePill("online");
        updateLiveFeedTabLabel();
        renderHeaderStats();
        if (state.view === "closed_bids" || state.status === "running" || state.status === "active_upcoming" || state.status === "closed") {
          render();
        }
      }
    }, 15000);
  }

  function renderModalLiveBids(auction) {
    if (!el.modalLiveBidsArea) return;
    el.modalLiveBidsArea.textContent = "";
    const live = getLive(auction);
    const maxBid = getMaxBid(auction);
    const count = getBidCount(auction);
    const bids = live && Array.isArray(live.bids_json) ? live.bids_json : [];

    if (!live && maxBid === 0 && count === 0) return;

    const box = makeEl("div", "live-section-box");
    const bar = buildLiveBidBar(auction);
    if (bar) box.appendChild(bar);

    if (bids.length > 0) {
      box.appendChild(makeEl("div", "live-section-title", `Live Bidding List (${bids.length})`));
      const wrap = makeEl("div", "compact-table-wrap");
      const table = makeEl("table");
      const thead = makeEl("thead");
      const hr = makeEl("tr");
      ["#", "Bidder", "Bid Amount (Rs.)", "Time"].forEach((c) => hr.appendChild(makeEl("th", "", c)));
      thead.appendChild(hr);
      table.appendChild(thead);

      const tbody = makeEl("tbody");
      bids.forEach((b, i) => {
        const tr = makeEl("tr", i === 0 ? "row-updated" : "");
        tr.appendChild(makeEl("td", "tabular muted-cell", b.rank || i + 1));

        const bidderTd = makeEl("td", i === 0 ? "strong-cell name-updated" : "strong-cell");
        const resolved = resolveBidderName(b, auction);
        const bidUidKey = resolveUserIdKey(b.user_id, auction);
        if (bidUidKey && userDirectoryMap.has(bidUidKey)) {
          const btn = makeEl("button", i === 0 ? "user-link-btn name-updated" : "user-link-btn", resolved);
          btn.type = "button";
          btn.addEventListener("click", () => {
            closeBlockModal();
            openUserModal(bidUidKey, btn);
          });
          bidderTd.appendChild(btn);
        } else {
          bidderTd.textContent = resolved;
        }
        tr.appendChild(bidderTd);

        tr.appendChild(makeEl("td", "mono tabular strong-cell", `Rs. ${formatNumber(b.amount)}`));
        tr.appendChild(makeEl("td", "mono tabular muted-cell", formatBidTimeShort(b.time)));
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      wrap.appendChild(table);
      box.appendChild(wrap);
    }

    el.modalLiveBidsArea.appendChild(box);
  }

  function isPlaceholderName(name) {
    const s = String(name || "").trim().toLowerCase();
    return !s || s.startsWith("user #") || s.startsWith("new user") || s.startsWith("excise user #") || /^\d+$/.test(s);
  }

  function mergeLiveMetaAndRegistrations(row) {
    if (!row || row.auction_item_id === undefined) return false;
    const id = Number(row.auction_item_id);
    let dirty = false;
    let auction = registry.auctions.find((a) => Number(a.auction_item_id) === id);

    // 1. Auto-add brand-new discovered auction block from live Supabase metadata
    if (!auction && row.auction_meta_json && typeof row.auction_meta_json === "object") {
      const m = row.auction_meta_json;
      auction = {
        auction_item_id: id,
        source: m.source || (id >= 900000 ? "excise" : "mmd"),
        source_id: m.source_id || id,
        uidd: m.uidd || "",
        block_name: m.block_name || `Block #${id}`,
        address: m.address || "",
        district: m.district || "",
        category: m.category || "Uncategorized",
        raw_mineral: m.category || "",
        reserved_price: m.reserved_price ? Number(m.reserved_price) : null,
        start_date_time: m.start_date_time || "",
        end_date_time: m.end_date_time || row.end_date_time || "",
        url: m.url || "",
        scrape_status: "empty",
        registered_count: 0,
        new_users_count: 0,
        max_bid: Number(row.max_bid || 0),
        no_of_bids: Number(row.no_of_bids || 0),
        bidding_list: [],
        users: [],
        is_live_only: true,
      };
      registry.auctions.push(auction);
      registry.summary.total_auctions = registry.auctions.length;
      if (auction.district && !registry.districts.includes(auction.district)) {
        registry.districts.push(auction.district);
        registry.districts.sort();
      }
      dirty = true;
    }

    if (!auction) return dirty;

    // 2. Merge live registered users (never overwrite existing real CNICs or non-placeholder names)
    if (Array.isArray(row.registered_users_json) && row.registered_users_json.length > 0) {
      if (!Array.isArray(auction.users)) auction.users = [];
      const existingByUid = new Map();
      auction.users.forEach((u) => {
        if (u && u.user_id) existingByUid.set(String(u.user_id), u);
      });

      row.registered_users_json.forEach((lu, idx) => {
        if (!lu || !lu.user_id) return;
        const uid = resolveUserIdKey(lu.user_id, auction);
        const liveName = String(lu.registered_user || "").trim();
        const prev = existingByUid.get(uid);
        if (prev) {
          if (isPlaceholderName(prev.registered_user) && liveName && !isPlaceholderName(liveName)) {
            prev.registered_user = liveName;
            dirty = true;
          }
          if (!prev.firm_name && lu.firm_name) { prev.firm_name = String(lu.firm_name).trim(); dirty = true; }
          if (!prev.phone && lu.phone) { prev.phone = String(lu.phone).trim(); dirty = true; }
          if (!prev.user_address && lu.user_address) { prev.user_address = String(lu.user_address).trim(); dirty = true; }
        } else {
          const newEntry = {
            index: auction.users.length + 1,
            user_id: uid,
            registered_user: liveName || `User #${uid}`,
            firm_details: [lu.firm_name, lu.phone, lu.user_address].filter(Boolean).join(" | "),
            firm_name: String(lu.firm_name || "").trim(),
            phone: String(lu.phone || "").trim(),
            cnic: "",
            user_address: String(lu.user_address || "").trim(),
            bid_status: "No Bid Yet",
            is_new: true,
            added_at: row.reg_synced_at || row.updated_at || new Date().toISOString(),
          };
          auction.users.push(newEntry);
          existingByUid.set(uid, newEntry);
          dirty = true;
        }
      });

      if (dirty) {
        auction.registered_count = auction.users.length;
        auction.new_users_count = auction.users.filter((u) => u.is_new).length;
        auction.scrape_status = auction.users.length > 0 ? "has_users" : "empty";
      }
    }

    return dirty;
  }

  function applyLiveRow(row, isRealtimeEvent) {
    if (!row || row.auction_item_id === undefined) return false;
    const id = Number(row.auction_item_id);
    const prev = liveBidsMap.get(id);
    const changedBid =
      isRealtimeEvent &&
      (!prev || Number(prev.max_bid || 0) !== Number(row.max_bid || 0) || Number(prev.no_of_bids || 0) !== Number(row.no_of_bids || 0));

    liveBidsMap.set(id, row);
    if (row.updated_at) state.liveLastUpdated = row.updated_at;

    const regChanged = mergeLiveMetaAndRegistrations(row);
    if (regChanged && isRealtimeEvent) {
      rebuildUserDirectory();
      renderHeaderStats();
      renderFilterOptions();
    }

    if (changedBid) {
      state.flashedIds.add(id);
      setTimeout(() => {
        state.flashedIds.delete(id);
      }, 1600);
    }
    return regChanged;
  }

  function getSupabaseClient() {
    if (supabaseClient) return supabaseClient;
    const cfg = window.LIVE_BIDS_CONFIG;
    if (!cfg || !cfg.supabaseUrl || !cfg.publishableKey || !window.supabase) return null;
    supabaseClient = window.supabase.createClient(cfg.supabaseUrl, cfg.publishableKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    return supabaseClient;
  }

  async function syncLiveSnapshot(force) {
    if (el.appShell && el.appShell.hidden) return false;
    const now = Date.now();
    if (!force && now - lastSnapshotSyncAt < 5000) return false;
    const client = getSupabaseClient();
    if (!client) return false;
    lastSnapshotSyncAt = now;
    try {
      const { data, error } = await client.from("live_bids").select("*");
      if (error) {
        updateLivePill("offline", "Live Unavailable");
        return false;
      }
      let anyRegChanged = false;
      (data || []).forEach((row) => {
        if (applyLiveRow(row, false)) anyRegChanged = true;
      });
      if (anyRegChanged) {
        rebuildUserDirectory();
        renderFilterOptions();
      }
      updateLivePill("online");
      updateLiveFeedTabLabel();
      renderHeaderStats();
      render();
      if (state.activeModalAuction) renderModalLiveBids(state.activeModalAuction);
      if (state.activeUserSummary) renderUserModalBids(state.activeUserSummary);
      return true;
    } catch (_err) {
      updateLivePill("offline", "Reconnecting…");
      return false;
    }
  }

  function bindResyncListeners() {
    if (resyncListenersBound) return;
    resyncListenersBound = true;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && el.appShell && !el.appShell.hidden) {
        syncLiveSnapshot(false);
      }
    });
    window.addEventListener("online", () => {
      if (el.appShell && !el.appShell.hidden) {
        syncLiveSnapshot(true);
      }
    });
  }

  async function initSupabaseRealtime() {
    const client = getSupabaseClient();
    if (!client) {
      updateLivePill("offline", "Static Mode");
      return;
    }

    bindResyncListeners();
    try {
      const ok = await syncLiveSnapshot(true);
      if (!ok) {
        updateLivePill("offline", "Live Unavailable");
      }

      if (realtimeChannel) {
        client.removeChannel(realtimeChannel);
      }
      needsResyncOnSubscribe = false;
      realtimeChannel = client
        .channel("public:live_bids")
        .on("postgres_changes", { event: "*", schema: "public", table: "live_bids" }, (payload) => {
          if (payload.eventType === "DELETE" && payload.old) {
            liveBidsMap.delete(Number(payload.old.auction_item_id));
          } else if (payload.new) {
            applyLiveRow(payload.new, true);
          }
          updateLivePill("online");
          updateLiveFeedTabLabel();
          renderHeaderStats();
          render();
          if (state.activeModalAuction && payload.new && Number(payload.new.auction_item_id) === Number(state.activeModalAuction.auction_item_id)) {
            renderModalLiveBids(state.activeModalAuction);
          }
          if (state.activeUserSummary) {
            renderUserModalBids(state.activeUserSummary);
          }
        })
        .subscribe((status) => {
          if (status === "SUBSCRIBED") {
            updateLivePill("online");
            if (needsResyncOnSubscribe) {
              needsResyncOnSubscribe = false;
              syncLiveSnapshot(false);
            }
          } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
            needsResyncOnSubscribe = true;
            updateLivePill("offline", "Reconnecting…");
          }
        });
    } catch (_err) {
      updateLivePill("offline", "Static Mode");
    }
  }

  function formatNumber(num) {
    if (num === null || num === undefined || num === "") return "—";
    const n = Number(num);
    if (Number.isNaN(n)) return "—";
    const neg = n < 0;
    const parts = String(Math.abs(n)).split(".");
    let intPart = parts[0];
    if (intPart.length > 3) {
      const last3 = intPart.slice(-3);
      const rest = intPart.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",");
      intPart = `${rest},${last3}`;
    }
    const decPart = parts.length > 1 ? `.${parts[1]}` : "";
    return `${neg ? "-" : ""}${intPart}${decPart}`;
  }

  function csvCell(value) {
    let text = value === null || value === undefined ? "" : String(value);
    if (/^[=+\-@\t\r]/.test(text)) {
      text = "'" + text;
    }
    return `"${text.replace(/"/g, '""')}"`;
  }

  function blockPageHref(auction) {
    return `blocks/${encodeURIComponent(String(auction.auction_item_id))}.html`;
  }

  function copyText(text, btn) {
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => flashCopied(btn)).catch(() => {});
    }
  }

  function flashCopied(btn) {
    if (!btn) return;
    const orig = btn.textContent;
    btn.textContent = "Copied";
    setTimeout(() => {
      btn.textContent = orig;
    }, 1200);
  }

  function renderHeaderStats() {
    const s = registry.summary;
    const counts = getLifecycleCounts();

    el.progressText.textContent = "";
    const pillsWrap = makeEl("div", "status-pills-wrap");
    pillsWrap.appendChild(
      makeEl(
        "span",
        `status-chip tabular${counts.running > 0 ? " is-running" : ""}`,
        `${counts.running} Running`
      )
    );
    pillsWrap.appendChild(
      makeEl("span", "status-chip is-upcoming tabular", `${counts.upcoming} Upcoming`)
    );
    pillsWrap.appendChild(
      makeEl("span", "status-chip is-closed tabular", `${counts.closed} Closed`)
    );
    if (s.total_new_users > 0) {
      pillsWrap.appendChild(
        makeEl("span", "badge badge-updated tabular", `+${s.total_new_users} (NEW)`)
      );
    }
    el.progressText.appendChild(pillsWrap);

    if (el.progressActions) {
      el.progressActions.textContent = "";
      if (state.status === "active_upcoming" && state.view === "blocks" && state.date === "ALL") {
        if (counts.closed > 0) {
          const viewClosedBtn = makeEl("button", "btn btn-primary-soft btn-sm", `View Closed (${counts.closed})`);
          viewClosedBtn.type = "button";
          viewClosedBtn.addEventListener("click", () => {
            state.view = "closed_bids";
            syncViewButtons();
            render();
          });
          el.progressActions.appendChild(viewClosedBtn);
        }
        const showAllBtn = makeEl("button", "btn btn-outline btn-sm", `Show All (${counts.total})`);
        showAllBtn.type = "button";
        showAllBtn.addEventListener("click", () => {
          state.status = "ALL";
          el.statusSelect.value = "ALL";
          render();
        });
        el.progressActions.appendChild(showAllBtn);
      } else {
        const backBtn = makeEl("button", "btn btn-outline btn-sm", `Active & Upcoming (${counts.running + counts.upcoming})`);
        backBtn.type = "button";
        backBtn.addEventListener("click", () => {
          state.status = "active_upcoming";
          state.date = "ALL";
          state.view = "blocks";
          el.statusSelect.value = "active_upcoming";
          el.dateSelect.value = "ALL";
          syncViewButtons();
          syncTodayButton();
          syncRunningButton();
          syncFavoritesButton();
          render();
        });
        el.progressActions.appendChild(backBtn);
      }
    }
    el.progressBanner.classList.add("complete");

    const cards = [
      {
        label: "Running Now",
        value: counts.running,
        sub: counts.running > 0 ? "Click for live top 3" : "No live block right now",
        cls: counts.running > 0 ? "running-kpi" : "",
        onClick: () => {
          state.status = "running";
          state.date = "ALL";
          state.sort = "live_bid_desc";
          state.view = "blocks";
          el.statusSelect.value = "running";
          el.dateSelect.value = "ALL";
          el.sortSelect.value = "live_bid_desc";
          syncViewButtons();
          syncTodayButton();
          syncRunningButton();
          syncFavoritesButton();
          render();
        },
      },
      {
        label: "Upcoming",
        value: counts.upcoming,
        sub: "Active & upcoming view",
        cls: "primary",
        onClick: () => {
          state.status = "active_upcoming";
          state.date = "ALL";
          state.sort = "checked_desc";
          state.view = "blocks";
          el.statusSelect.value = "active_upcoming";
          el.dateSelect.value = "ALL";
          el.sortSelect.value = "checked_desc";
          syncViewButtons();
          syncTodayButton();
          syncRunningButton();
          syncFavoritesButton();
          render();
        },
      },
      {
        label: "Closed Bids",
        value: counts.closed,
        sub: `${counts.closedWithBids} with bids • View table`,
        cls: "sky",
        onClick: () => {
          state.view = "closed_bids";
          syncViewButtons();
          render();
        },
      },
      {
        label: "With Users",
        value: s.with_users,
        sub: `${counts.activeWithUsers} active/upcoming • ${s.empty_auctions} empty`,
        cls: "accent",
        onClick: () => {
          state.status = "has_users";
          state.date = "ALL";
          state.view = "blocks";
          el.statusSelect.value = "has_users";
          el.dateSelect.value = "ALL";
          syncViewButtons();
          syncTodayButton();
          syncRunningButton();
          syncFavoritesButton();
          render();
        },
      },
      {
        label: "Registrations",
        value: s.total_registrations,
        sub: `${s.unique_users} unique • ${registry.districts.length} districts`,
        cls: "amber",
        onClick: () => {
          state.view = "users_summary";
          syncViewButtons();
          render();
        },
      },
    ];

    el.kpiGrid.textContent = "";
    cards.forEach((c) => {
      const card = makeEl("button", `kpi-card is-clickable ${c.cls}`);
      card.type = "button";
      card.appendChild(makeEl("div", "kpi-label", c.label));
      card.appendChild(makeEl("div", "kpi-value tabular", formatNumber(c.value)));
      card.appendChild(makeEl("div", "kpi-sub", c.sub));
      card.addEventListener("click", c.onClick);
      el.kpiGrid.appendChild(card);
    });

    el.footerMeta.textContent = `Updated: ${s.generated_at} • ${counts.running} running, ${counts.upcoming} upcoming, ${counts.closed} closed • ${s.total_auctions} separate pages in blocks/`;
  }

  function renderFilterOptions() {
    const prevDistrict = state.district || "ALL";
    el.districtSelect.textContent = "";
    const allOpt = makeEl("option", "", "All Districts");
    allOpt.value = "ALL";
    el.districtSelect.appendChild(allOpt);
    registry.districts.forEach((d) => {
      const opt = makeEl("option", "", d);
      opt.value = d;
      el.districtSelect.appendChild(opt);
    });
    el.districtSelect.value = prevDistrict === "ALL" || registry.districts.includes(prevDistrict) ? prevDistrict : "ALL";

    const prevDate = state.date || "ALL";
    const dateCounts = new Map();
    registry.auctions.forEach((a) => {
      const dk = auctionDateKey(a);
      if (dk) dateCounts.set(dk, (dateCounts.get(dk) || 0) + 1);
    });
    el.dateSelect.textContent = "";
    const allDatesOpt = makeEl("option", "", "All Dates");
    allDatesOpt.value = "ALL";
    el.dateSelect.appendChild(allDatesOpt);
    Array.from(dateCounts.keys())
      .sort()
      .forEach((dk) => {
        const opt = makeEl("option", "", `${formatDateLabel(dk)} (${dateCounts.get(dk)})`);
        opt.value = dk;
        el.dateSelect.appendChild(opt);
      });
    el.dateSelect.value = prevDate === "ALL" || dateCounts.has(prevDate) ? prevDate : "ALL";

    if (el.todayOnlyBtn) {
      const todayKey = getTodayKeyPKT();
      const todayCount = dateCounts.get(todayKey) || 0;
      el.todayOnlyBtn.textContent = todayCount > 0 ? `Today Only (${todayCount})` : "Today Only";
      syncTodayButton();
    }

    el.categoryChips.textContent = "";
    el.categoryChips.appendChild(buildChip("ALL", "All Categories", registry.summary.total_auctions));
    registry.categories.forEach((cat) => {
      el.categoryChips.appendChild(buildChip(cat.name, cat.name, cat.total_blocks));
    });
  }

  function syncCategoriesToggle() {
    if (!el.toggleCategoriesBtn || !el.toggleCategoriesText || !el.categoryChips) return;
    const hideCats = state.view === "live_feed";
    el.categoryChips.hidden = hideCats || !state.categoriesOpen;
    el.toggleCategoriesBtn.hidden = hideCats;
    el.toggleCategoriesBtn.setAttribute("aria-expanded", state.categoriesOpen ? "true" : "false");
    const hasFilter = state.category !== "ALL";
    el.toggleCategoriesBtn.classList.toggle("has-filter", hasFilter);
    const arrow = state.categoriesOpen ? "▴" : "▾";
    el.toggleCategoriesText.textContent = hasFilter
      ? `Category: ${state.category} ${arrow}`
      : `Categories ${arrow}`;
  }

  function buildChip(value, label, count) {
    const btn = makeEl("button", state.category === value ? "chip active" : "chip");
    btn.type = "button";
    btn.dataset.category = value;
    btn.appendChild(document.createTextNode(label));
    btn.appendChild(makeEl("span", "chip-count tabular", count));
    btn.addEventListener("click", () => {
      state.category = value;
      el.categoryChips.querySelectorAll(".chip").forEach((c) => {
        c.classList.toggle("active", c.dataset.category === state.category);
      });
      syncCategoriesToggle();
      render();
    });
    return btn;
  }

  function auctionMatchesQuery(auction, q) {
    if (!q) return true;
    const fields = [
      auction.block_name,
      auction.address,
      auction.district,
      auction.category,
      auction.raw_mineral,
      auction.uidd,
      String(auction.auction_item_id),
    ];
    if (fields.some((f) => f && f.toLowerCase().includes(q))) return true;
    return (auction.users || []).some((u) =>
      [u.user_id, u.registered_user, u.firm_name, u.firm_details, u.phone, u.cnic, u.user_address, u.bid_status].some(
        (f) => f && f.toLowerCase().includes(q)
      )
    );
  }

  function userMatchesQuery(user, auction, q) {
    if (!q) return true;
    const hay = [
      user.user_id,
      user.registered_user,
      user.firm_name,
      user.firm_details,
      user.phone,
      user.cnic,
      user.user_address,
      user.bid_status,
      auction.block_name,
      auction.address,
      auction.district,
      auction.category,
      auction.uidd,
    ];
    return hay.some((f) => f && f.toLowerCase().includes(q));
  }

  function sortAuctions(list) {
    const copy = list.slice();
    const nowMs = Date.now();
    copy.sort((a, b) => {
      const favDiff = (isFavorite(b) ? 1 : 0) - (isFavorite(a) ? 1 : 0);
      if (favDiff !== 0) return favDiff;
      switch (state.sort) {
        case "live_bid_desc":
          return getMaxBid(b) - getMaxBid(a) || getBidCount(b) - getBidCount(a) || (b.registered_count || 0) - (a.registered_count || 0);
        case "bids_desc":
          return getBidCount(b) - getBidCount(a) || getMaxBid(b) - getMaxBid(a) || (b.registered_count || 0) - (a.registered_count || 0);
        case "date_asc":
          return (a.start_date_time || "9999").localeCompare(b.start_date_time || "9999") || (b.registered_count || 0) - (a.registered_count || 0);
        case "date_desc":
          return (b.start_date_time || "").localeCompare(a.start_date_time || "") || (b.registered_count || 0) - (a.registered_count || 0);
        case "price_desc":
          return (b.reserved_price || 0) - (a.reserved_price || 0);
        case "price_asc":
          return (a.reserved_price || 0) - (b.reserved_price || 0);
        case "name_asc":
          return (a.block_name || "").localeCompare(b.block_name || "");
        case "checked_desc":
        default: {
          if (state.status === "active_upcoming" && state.date === "ALL") {
            const runDiff = (isAuctionRunning(b, nowMs) ? 1 : 0) - (isAuctionRunning(a, nowMs) ? 1 : 0);
            if (runDiff !== 0) return runDiff;
            const dateDiff = (a.start_date_time || "9999").localeCompare(b.start_date_time || "9999");
            if (dateDiff !== 0) return dateDiff;
          }
          const uDiff = (b.registered_count || 0) - (a.registered_count || 0);
          if (uDiff !== 0) return uDiff;
          return (a.block_name || "").localeCompare(b.block_name || "");
        }
      }
    });
    return copy;
  }

  function getFilteredAuctions() {
    const q = state.search.trim().toLowerCase();
    const nowMs = Date.now();
    const filtered = registry.auctions.filter((auction) => {
      if (state.category !== "ALL" && auction.category !== state.category) return false;
      if (state.district !== "ALL" && auction.district !== state.district) return false;
      if (state.date !== "ALL" && auctionDateKey(auction) !== state.date) return false;
      if (state.status === "active_upcoming" && state.date === "ALL" && isAuctionClosed(auction, nowMs)) return false;
      if (state.status === "closed" && !isAuctionClosed(auction, nowMs)) return false;
      if (state.status === "running" && !isAuctionRunning(auction, nowMs)) return false;
      if (state.status === "favorites" && !isFavorite(auction)) return false;
      if (state.status === "live_bids" && !(getMaxBid(auction) > 0 || getBidCount(auction) > 0)) return false;
      if (state.status === "updated" && !(auction.new_users_count > 0)) return false;
      if (
        state.status !== "ALL" &&
        state.status !== "active_upcoming" &&
        state.status !== "closed" &&
        state.status !== "updated" &&
        state.status !== "running" &&
        state.status !== "favorites" &&
        state.status !== "live_bids" &&
        auction.scrape_status !== state.status
      ) {
        return false;
      }
      return auctionMatchesQuery(auction, q);
    });
    return sortAuctions(filtered);
  }

  function getFilteredUserRows(auctions) {
    const q = state.search.trim().toLowerCase();
    const rows = [];
    auctions.forEach((auction) => {
      (auction.users || []).forEach((user) => {
        if (userMatchesQuery(user, auction, q)) {
          rows.push({ auction, user });
        }
      });
    });
    return rows;
  }

  function buildStatusBadge(auction) {
    if (auction.scrape_status === "has_users") {
      return makeEl("span", "badge badge-users tabular", `${auction.registered_count} ${auction.registered_count === 1 ? "User" : "Users"}`);
    }
    return makeEl("span", "badge badge-empty", "Empty (0)");
  }

  function buildBidStatusBadge(statusText) {
    const text = statusText || "No Bid Yet";
    const isNoBid = text.toLowerCase().includes("no bid");
    return makeEl("span", isNoBid ? "badge badge-bid-none" : "badge badge-bid-active", text);
  }

  function buildStatBoxes(auction) {
    const boxes = makeEl("div", "stat-boxes");
    const box = makeEl("div", "stat-box stat-box-reserve");
    box.appendChild(makeEl("div", "stat-box-label", "Reserved Price (Rs.)"));
    box.appendChild(makeEl("div", "stat-box-value tabular", auction.reserved_price ? `Rs. ${formatNumber(auction.reserved_price)}` : "—"));
    boxes.appendChild(box);
    return boxes;
  }

  function buildTop3BidsStrip(auction) {
    const live = getLive(auction);
    const rawBids = live && Array.isArray(live.bids_json) ? live.bids_json.slice() : [];
    rawBids.sort((a, b) => Number(b.amount || 0) - Number(a.amount || 0) || String(b.time || "").localeCompare(String(a.time || "")));
    const top3 = rawBids.slice(0, 3);

    const box = makeEl("div", "fav-top3-box");
    const hdr = makeEl("div", "fav-top3-header");
    hdr.appendChild(makeEl("span", "", "Top 3 Live Bids"));
    if (top3.length > 0) {
      hdr.appendChild(makeEl("span", "fav-top3-live-tag", isAuctionClosed(auction) ? "FINAL" : "LIVE"));
    }
    box.appendChild(hdr);

    if (!top3.length) {
      box.appendChild(makeEl("div", "fav-top3-empty", "No live bids yet — updates automatically"));
      return box;
    }

    const list = makeEl("div", "fav-top3-list");
    top3.forEach((b, i) => {
      const row = makeEl("div", `fav-top3-row${i === 0 ? " is-first" : ""}`);
      row.appendChild(makeEl("span", `fav-top3-rank tabular${i === 0 ? " is-first" : ""}`, `#${i + 1}`));

      const nameWrap = makeEl("span", "fav-top3-name");
      const bidderName = resolveBidderName(b, auction);
      const bidUidKey = resolveUserIdKey(b.user_id, auction);
      if (bidUidKey && userDirectoryMap.has(bidUidKey)) {
        const uBtn = makeEl("button", `fav-top3-user-btn${i === 0 ? " is-first" : ""}`, bidderName);
        uBtn.type = "button";
        uBtn.title = bidderName;
        uBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          openUserModal(bidUidKey, uBtn);
        });
        nameWrap.appendChild(uBtn);
      } else {
        nameWrap.textContent = bidderName;
        nameWrap.title = bidderName;
      }
      row.appendChild(nameWrap);

      row.appendChild(makeEl("span", "fav-top3-amt tabular", formatNumber(b.amount)));
      const timeRaw = String(b.time || "").split(" ")[1] || "";
      let timeCompact = "—";
      if (timeRaw) {
        const [hhRaw, mm = "00", ss = "00"] = timeRaw.split(":");
        const hh = parseInt(hhRaw, 10);
        if (!Number.isNaN(hh)) timeCompact = `${hh % 12 || 12}:${mm}:${ss}`;
      }
      row.appendChild(makeEl("span", "fav-top3-time tabular", timeCompact));
      list.appendChild(row);
    });
    box.appendChild(list);
    return box;
  }

  function buildBlockCard(auction) {
    const hasLiveBids = getMaxBid(auction) > 0 || getBidCount(auction) > 0;
    const hasUpdated = (auction.new_users_count || 0) > 0;
    const statusClass = hasLiveBids
      ? "has-live-bids"
      : hasUpdated
      ? "has-updated"
      : auction.scrape_status === "has_users"
      ? "has-users"
      : "is-empty";
    const isFav = isFavorite(auction);
    const isExcise = isExciseAuction(auction);
    const card = makeEl("article", `block-card ${statusClass}${isExcise ? " is-excise" : ""}${isFav ? " is-favorite" : ""}`);
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    card.setAttribute("aria-label", `View registered users for ${auction.block_name || auction.auction_item_id}`);

    const top = makeEl("div", "block-card-top");
    const leftBadges = makeEl("div", "card-footer-actions");
    if (isExcise) {
      leftBadges.appendChild(makeEl("span", "badge badge-excise", "EXCISE AUCTION"));
    }
    leftBadges.appendChild(makeEl("span", "badge badge-category", auction.category));
    top.appendChild(leftBadges);
    const rightBadges = makeEl("div", "card-footer-actions");
    const liveRow = getLive(auction);
    if (liveRow && liveRow.registered_count !== null && liveRow.registered_count !== undefined && liveRow.registered_count > (auction.users || []).length) {
      rightBadges.appendChild(makeEl("span", "badge live-reg-diff tabular", `Live: ${liveRow.registered_count}`));
    }
    if (hasUpdated) {
      rightBadges.appendChild(makeEl("span", "badge badge-updated tabular", `+${auction.new_users_count} (NEW)`));
    }
    rightBadges.appendChild(buildStatusBadge(auction));
    top.appendChild(rightBadges);
    card.appendChild(top);

    const hero = makeEl("div", "block-card-hero");
    const heroLeft = makeEl("div", "block-card-hero-left");
    heroLeft.appendChild(makeEl("h3", "block-title block-title-pill", auction.block_name || auction.auction_name || `Block #${auction.auction_item_id}`));
    heroLeft.appendChild(
      makeEl(
        "p",
        "block-address",
        [auction.address || "No address listed", auction.district ? `(${auction.district})` : ""].filter(Boolean).join(" ")
      )
    );
    heroLeft.appendChild(
      makeEl(
        "div",
        "block-submeta tabular",
        `Auction ID: ${auction.uidd || "—"} • Bid Date: ${formatDateLabel(auctionDateKey(auction))}`
      )
    );
    hero.appendChild(heroLeft);

    const resCompact = makeEl("div", "reserve-compact");
    resCompact.appendChild(makeEl("span", "reserve-compact-label", "Reserve Price"));
    resCompact.appendChild(
      makeEl("span", "reserve-compact-value tabular", auction.reserved_price ? `Rs. ${formatNumber(auction.reserved_price)}` : "—")
    );
    hero.appendChild(resCompact);
    card.appendChild(hero);

    const liveBar = buildLiveBidBar(auction);
    if (liveBar) card.appendChild(liveBar);
    if (state.status === "favorites" || state.status === "running") {
      card.appendChild(buildTop3BidsStrip(auction));
    }

    const footer = makeEl("div", "block-card-footer");
    footer.appendChild(
      makeEl("span", "card-cta-hint", auction.users.length ? "View users →" : "View details →")
    );

    const actions = makeEl("div", "card-footer-actions");
    actions.appendChild(createFavStarBtn(auction, false));
    if (auction.is_live_only) {
      const liveUrl = safeHttpsUrl(auction.url);
      if (liveUrl) {
        const portalLink = makeEl("a", "btn btn-outline btn-sm", "Portal ↗");
        portalLink.href = liveUrl;
        portalLink.target = "_blank";
        portalLink.rel = "noopener noreferrer";
        portalLink.title = "Open live auction portal";
        portalLink.addEventListener("click", (e) => e.stopPropagation());
        actions.appendChild(portalLink);
      }
    } else {
      const pageLink = makeEl("a", "btn btn-outline btn-sm", "Page ↗");
      pageLink.href = blockPageHref(auction);
      pageLink.title = "Open separate mobile-responsive page";
      pageLink.addEventListener("click", (e) => e.stopPropagation());
      actions.appendChild(pageLink);
    }
    footer.appendChild(actions);

    card.appendChild(footer);

    card.addEventListener("click", () => openBlockModal(auction, card));
    card.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openBlockModal(auction, card);
      }
    });

    return card;
  }

  function renderModalUsers(auction, queryText) {
    const q = (queryText || "").trim().toLowerCase();
    const users = (auction.users || []).filter((u) => {
      if (!q) return true;
      return [u.registered_user, u.firm_name, u.phone, u.user_address, u.user_id, u.cnic, u.bid_status].some(
        (f) => f && f.toLowerCase().includes(q)
      );
    });

    el.modalUsersArea.textContent = "";
    if (!(auction.users || []).length) {
      const empty = makeEl("div", "empty-state-card");
      empty.appendChild(makeEl("div", "empty-state-title", "No Registered / Receipt Upload Users (0)"));
      empty.appendChild(makeEl("div", "empty-state-sub", "This block was checked on the portal and has no registered users yet."));
      el.modalUsersArea.appendChild(empty);
      return;
    }

    if (!users.length) {
      el.modalUsersArea.appendChild(makeEl("div", "no-results", "No users in this block match your search."));
      return;
    }

    const wrap = makeEl("div", "compact-table-wrap");
    const table = makeEl("table");
    const thead = makeEl("thead");
    const headRow = makeEl("tr");
    ["#", "User ID", "Registered User", "Phone", "Address", "Firm Name", "CNIC", "Status"].forEach((col) => {
      headRow.appendChild(makeEl("th", "", col));
    });
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = makeEl("tbody");
    users.forEach((user, idx) => {
      const tr = makeEl("tr", user.is_new ? "row-updated" : "");
      tr.appendChild(makeEl("td", "tabular muted-cell", user.index || idx + 1));

      const idTd = makeEl("td", "mono tabular");
      const idBtn = makeEl("button", "user-link-btn mono", user.user_id || "—");
      idBtn.type = "button";
      idBtn.title = "Show every block this user registered for";
      idBtn.addEventListener("click", () => {
        closeBlockModal();
        openUserModal(user.user_id, idBtn);
      });
      idTd.appendChild(idBtn);
      tr.appendChild(idTd);

      const nameTd = makeEl("td", "strong-cell");
      const displayName = user.is_new ? `${user.registered_user || "—"} (NEW)` : user.registered_user || "—";
      nameTd.appendChild(makeEl("span", user.is_new ? "name-updated" : "", displayName));
      const count = userBlockCounts.get(user.user_id) || 0;
      if (count >= 2) {
        nameTd.appendChild(document.createTextNode(" "));
        nameTd.appendChild(makeEl("span", "badge badge-repeat tabular", `${count}b`));
      }
      tr.appendChild(nameTd);

      const phoneTd = makeEl("td", "mono tabular");
      const telHref = formatPhoneHref(user.phone);
      if (telHref) {
        const telLink = makeEl("a", "phone-link mono tabular", user.phone);
        telLink.href = telHref;
        phoneTd.appendChild(telLink);
        const copyBtn = makeEl("button", "copy-mini-btn", "Copy");
        copyBtn.type = "button";
        copyBtn.addEventListener("click", () => copyText(user.phone, copyBtn));
        phoneTd.appendChild(copyBtn);
      } else {
        phoneTd.textContent = "—";
      }
      tr.appendChild(phoneTd);

      tr.appendChild(makeEl("td", "", user.user_address || "—"));
      tr.appendChild(makeEl("td", user.firm_name ? "" : "muted-cell", user.firm_name || "—"));
      tr.appendChild(makeEl("td", "mono tabular muted-cell", user.cnic || "—"));

      const statusTd = makeEl("td");
      statusTd.appendChild(buildBidStatusBadge(user.bid_status));
      tr.appendChild(statusTd);

      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    el.modalUsersArea.appendChild(wrap);
  }

  function openBlockModal(auction, triggerEl) {
    state.activeModalAuction = auction;
    state.lastFocusedElement = triggerEl || document.activeElement;

    el.modalEyebrow.textContent = `${isExciseAuction(auction) ? "EXCISE AUCTION • " : ""}${auction.category} • ${auction.district || ""} • ${auction.uidd || ""}`;
    el.modalTitle.textContent = `${auction.block_name || auction.auction_name || "Block"} (${auction.users.length} ${auction.users.length === 1 ? "User" : "Users"})`;
    el.modalSubtitle.textContent = `${auction.address || "No address listed"} • Bidding: ${formatDateTimeShort(auction.start_date_time)}`;

    el.modalStatBoxes.textContent = "";
    el.modalStatBoxes.appendChild(buildStatBoxes(auction));
    renderModalLiveBids(auction);

    if (auction.is_live_only) {
      el.modalPageLink.hidden = true;
    } else {
      el.modalPageLink.hidden = false;
      el.modalPageLink.href = blockPageHref(auction);
    }
    syncModalFavButton();
    const liveUrl = safeHttpsUrl(auction.url);
    if (liveUrl) {
      el.modalLiveLink.href = liveUrl;
      el.modalLiveLink.hidden = false;
    } else {
      el.modalLiveLink.hidden = true;
    }

    el.modalSearchInput.value = "";
    el.modalSearchInput.hidden = (auction.users || []).length <= 1;
    renderModalUsers(auction, "");

    el.blockModal.hidden = false;
    document.body.classList.add("modal-open");
    el.modalCloseBtn.focus();
  }

  function closeBlockModal() {
    el.blockModal.hidden = true;
    document.body.classList.remove("modal-open");
    state.activeModalAuction = null;
    if (state.lastFocusedElement && typeof state.lastFocusedElement.focus === "function") {
      state.lastFocusedElement.focus();
    }
  }

  function filterByUserId(userId) {
    if (!userId) return;
    state.search = userId;
    el.searchInput.value = userId;
    el.clearSearchBtn.hidden = false;
    state.view = "users";
    syncViewButtons();
    render();
  }

  function renderBlocksView(auctions) {
    if (state.status === "running") {
      const totalRunning = countRunningAuctions();
      const banner = makeEl("div", "feed-banner running-banner");
      banner.appendChild(
        makeEl(
          "span",
          "tabular",
          `${totalRunning} currently running ${totalRunning === 1 ? "block" : "blocks"} — live bids update automatically (blocks move to Closed Bids when ended)`
        )
      );
      el.contentArea.appendChild(banner);
    } else if (state.status === "favorites") {
      const banner = makeEl("div", "feed-banner favorites-banner");
      banner.appendChild(
        makeEl(
          "span",
          "tabular",
          `★ ${favoriteIds.size} favorited ${favoriteIds.size === 1 ? "block" : "blocks"} — tap ☆ on any card, Live Feed row, or Closed Bid to add/remove (saved on this device)`
        )
      );
      if (favoriteIds.size > 0) {
        const clearBtn = makeEl("button", "btn btn-outline btn-sm", "Clear All");
        clearBtn.type = "button";
        clearBtn.addEventListener("click", () => {
          favoriteIds.clear();
          saveFavorites();
          syncFavoritesButton();
          syncModalFavButton();
          render();
        });
        banner.appendChild(clearBtn);
      }
      el.contentArea.appendChild(banner);
    }
    const grid = makeEl("div", "blocks-list");
    auctions.forEach((auction) => grid.appendChild(buildBlockCard(auction)));
    el.contentArea.appendChild(grid);
  }

  function renderCategoriesView(auctions) {
    const groups = new Map();
    auctions.forEach((a) => {
      if (!groups.has(a.category)) groups.set(a.category, []);
      groups.get(a.category).push(a);
    });

    Array.from(groups.entries()).forEach(([catName, items]) => {
      const groupEl = makeEl("section", "category-group");
      const withUsers = items.filter((a) => a.scrape_status === "has_users").length;
      const totalUsers = items.reduce((sum, a) => sum + (a.users ? a.users.length : 0), 0);
      const isCollapsed = state.collapsedCategories.has(catName);

      const header = makeEl("div", "category-group-header");
      const title = makeEl("div", "category-group-title");
      title.appendChild(makeEl("span", "", isCollapsed ? "▸" : "▾"));
      title.appendChild(makeEl("span", "", catName));
      header.appendChild(title);

      const stats = makeEl("div", "category-group-stats tabular");
      stats.appendChild(makeEl("span", "badge badge-category", `${items.length} ${items.length === 1 ? "block" : "blocks"}`));
      if (withUsers > 0) {
        stats.appendChild(makeEl("span", "badge badge-users", `${totalUsers} total users`));
      }
      header.appendChild(stats);

      const body = makeEl("div", "blocks-list");
      if (isCollapsed) body.style.display = "none";
      items.forEach((auction) => body.appendChild(buildBlockCard(auction)));

      header.addEventListener("click", () => {
        if (state.collapsedCategories.has(catName)) {
          state.collapsedCategories.delete(catName);
        } else {
          state.collapsedCategories.add(catName);
        }
        render();
      });

      groupEl.appendChild(header);
      groupEl.appendChild(body);
      el.contentArea.appendChild(groupEl);
    });
  }

  function renderUsersView(auctions) {
    const rows = getFilteredUserRows(auctions);
    if (!rows.length) {
      el.contentArea.appendChild(makeEl("div", "no-results", "No registered user records match the current filters."));
      return;
    }

    const wrap = makeEl("div", "compact-table-wrap");
    const table = makeEl("table");
    const thead = makeEl("thead");
    const headRow = makeEl("tr");
    ["User ID", "Registered User", "Phone Number", "User Address", "Firm Name", "Block Name", "Address", "Category", "Actions"].forEach(
      (col) => headRow.appendChild(makeEl("th", "", col))
    );
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = makeEl("tbody");
    rows.forEach(({ auction, user }) => {
      const tr = makeEl("tr", user.is_new ? "row-updated" : "");

      const idTd = makeEl("td", "mono tabular");
      const idBtn = makeEl("button", "user-link-btn mono", user.user_id || "—");
      idBtn.type = "button";
      idBtn.addEventListener("click", () => openUserModal(user.user_id, idBtn));
      idTd.appendChild(idBtn);
      tr.appendChild(idTd);

      const nameTd = makeEl("td");
      const nameWrap = makeEl("div", "user-name-cell");
      nameWrap.appendChild(
        makeEl(
          "span",
          user.is_new ? "name-updated" : "",
          user.is_new ? `${user.registered_user || "—"} (NEW)` : user.registered_user || "—"
        )
      );
      const count = userBlockCounts.get(user.user_id) || 0;
      if (count >= 2) {
        nameWrap.appendChild(makeEl("span", "badge badge-repeat tabular", `${count} blocks`));
      }
      nameTd.appendChild(nameWrap);
      tr.appendChild(nameTd);

      const phoneTd = makeEl("td", "mono tabular");
      const telHref = formatPhoneHref(user.phone);
      if (telHref) {
        const a = makeEl("a", "phone-link", user.phone);
        a.href = telHref;
        phoneTd.appendChild(a);
      } else {
        phoneTd.textContent = "—";
      }
      tr.appendChild(phoneTd);

      tr.appendChild(makeEl("td", "muted-cell", user.user_address || "—"));
      tr.appendChild(makeEl("td", user.firm_name ? "" : "muted-cell", user.firm_name || "—"));

      const blockTd = makeEl("td");
      const blockBtn = makeEl("button", "block-name-pill", auction.block_name || "—");
      blockBtn.type = "button";
      blockBtn.addEventListener("click", () => openBlockModal(auction, blockBtn));
      blockTd.appendChild(blockBtn);
      tr.appendChild(blockTd);

      tr.appendChild(makeEl("td", "muted-cell", auction.address || "—"));

      const catTd = makeEl("td");
      catTd.appendChild(makeEl("span", "badge badge-category", auction.category));
      tr.appendChild(catTd);

      const actTd = makeEl("td");
      const link = makeEl("a", "btn btn-outline btn-sm", "Page ↗");
      link.href = blockPageHref(auction);
      actTd.appendChild(link);
      tr.appendChild(actTd);

      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    el.contentArea.appendChild(wrap);
  }

  function renderUserModalBids(summaryObj) {
    if (!el.userModalBidsArea) return;
    el.userModalBidsArea.textContent = "";
    const userBids = getBidsByUser(summaryObj.user_id);

    const heading = makeEl("h3", "user-bids-heading", `All Live Bids Placed by ${summaryObj.registered_user || "User"} (${userBids.length})`);
    el.userModalBidsArea.appendChild(heading);

    if (!userBids.length) {
      el.userModalBidsArea.appendChild(makeEl("div", "empty-note", "No live bids placed by this user yet."));
      return;
    }

    const wrap = makeEl("div", "compact-table-wrap");
    const table = makeEl("table");
    const thead = makeEl("thead");
    const hr = makeEl("tr");
    ["#", "Block Name", "Bid Amount (Rs.)", "Time", "Status", "Address"].forEach((c) => hr.appendChild(makeEl("th", "", c)));
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = makeEl("tbody");
    userBids.forEach((ev, idx) => {
      const tr = makeEl("tr", ev.is_leading ? "row-updated" : "");
      tr.appendChild(makeEl("td", "tabular muted-cell", idx + 1));

      const blockTd = makeEl("td", "strong-cell");
      const blockBtn = makeEl("button", ev.is_leading ? "block-name-pill is-new" : "block-name-pill", ev.auction.block_name || "—");
      blockBtn.type = "button";
      blockBtn.addEventListener("click", () => {
        closeUserModal();
        openBlockModal(ev.auction, blockBtn);
      });
      blockTd.appendChild(blockBtn);
      tr.appendChild(blockTd);

      tr.appendChild(makeEl("td", "mono tabular strong-cell", `Rs. ${formatNumber(ev.amount)}`));
      tr.appendChild(makeEl("td", "mono tabular muted-cell", formatBidTimeShort(ev.time)));

      const statusTd = makeEl("td");
      statusTd.appendChild(makeEl("span", ev.is_leading ? "badge badge-leading" : "badge badge-outbid", ev.is_leading ? "LEADING" : `Outbid (#${ev.rank})`));
      tr.appendChild(statusTd);

      tr.appendChild(makeEl("td", "muted-cell", ev.auction.address || "—"));
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    el.userModalBidsArea.appendChild(wrap);
  }

  function openUserModal(userId, triggerEl) {
    const userSummary = userDirectoryMap.get(userId);
    if (!userSummary) return;
    const summaryObj = userDirectory.find((u) => u.user_id === userId);
    if (!summaryObj) return;

    state.activeUserSummary = summaryObj;
    state.lastFocusedElement = triggerEl || document.activeElement;

    el.userModalEyebrow.textContent = `User ID: ${summaryObj.user_id || "—"} • ${summaryObj.user_address || "No Address"}`;
    el.userModalTitle.textContent = summaryObj.registered_user || "User";
    el.userModalSubtitle.textContent = [
      summaryObj.firm_name || "",
      summaryObj.phone ? `Phone: ${summaryObj.phone}` : "",
      summaryObj.cnic ? `CNIC: ${summaryObj.cnic}` : "",
    ]
      .filter(Boolean)
      .join(" • ");

    const userBids = getBidsByUser(summaryObj.user_id);
    const leadingCount = userBids.filter((b) => b.is_leading).length;

    el.userModalStats.textContent = "";
    const b1 = makeEl("div", "user-stat-box");
    b1.appendChild(makeEl("div", "user-stat-label", "Registered Blocks"));
    b1.appendChild(makeEl("div", "user-stat-value tabular", `${summaryObj.block_count}`));
    el.userModalStats.appendChild(b1);

    const bBids = makeEl("div", "user-stat-box accent");
    bBids.appendChild(makeEl("div", "user-stat-label", "Live Bids Placed"));
    bBids.appendChild(makeEl("div", "user-stat-value tabular", leadingCount > 0 ? `${userBids.length} (${leadingCount} Lead)` : `${userBids.length}`));
    el.userModalStats.appendChild(bBids);

    const b2 = makeEl("div", "user-stat-box");
    b2.appendChild(makeEl("div", "user-stat-label", "Total Reserve"));
    b2.appendChild(makeEl("div", "user-stat-value tabular", `Rs. ${formatNumber(summaryObj.total_reserved_price)}`));
    el.userModalStats.appendChild(b2);

    renderUserModalBids(summaryObj);

    el.userModalCopyPhoneBtn.hidden = !summaryObj.phone;
    el.userModalSearchInput.value = "";
    el.userModalSearchInput.hidden = summaryObj.block_count <= 1;
    renderUserModalBlocks(summaryObj, "");

    el.userModal.hidden = false;
    document.body.classList.add("modal-open");
    el.userModalCloseBtn.focus();
  }

  function renderUserModalBlocks(summaryObj, queryText) {
    const q = (queryText || "").trim().toLowerCase();
    const list = summaryObj.blocks.filter(({ auction }) => {
      if (!q) return true;
      return [auction.block_name, auction.address, auction.district, auction.category, auction.uidd].some(
        (f) => f && f.toLowerCase().includes(q)
      );
    });

    el.userModalBlocksArea.textContent = "";
    if (!list.length) {
      el.userModalBlocksArea.appendChild(makeEl("div", "no-results", "No blocks match your search."));
      return;
    }

    const wrap = makeEl("div", "compact-table-wrap");
    const table = makeEl("table");
    const thead = makeEl("thead");
    const headRow = makeEl("tr");
    ["#", "Block Name", "Bid Date", "Address", "District", "Category", "Reserved Price", "Page"].forEach((col) => {
      headRow.appendChild(makeEl("th", "", col));
    });
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = makeEl("tbody");
    list.forEach(({ auction, is_new }, idx) => {
      const tr = makeEl("tr", is_new ? "row-updated" : "");
      tr.appendChild(makeEl("td", "tabular muted-cell", idx + 1));

      const blockTd = makeEl("td", "strong-cell");
      const blockBtn = makeEl("button", is_new ? "block-name-pill is-new" : "block-name-pill", is_new ? `${auction.block_name || "—"} (NEW)` : auction.block_name || "—");
      blockBtn.type = "button";
      blockBtn.addEventListener("click", () => {
        closeUserModal();
        openBlockModal(auction, blockBtn);
      });
      blockTd.appendChild(blockBtn);
      tr.appendChild(blockTd);

      tr.appendChild(makeEl("td", "mono tabular", formatDateLabel(auctionDateKey(auction))));
      tr.appendChild(makeEl("td", "", auction.address || "—"));
      tr.appendChild(makeEl("td", "muted-cell", auction.district || "—"));

      const catTd = makeEl("td");
      catTd.appendChild(makeEl("span", "badge badge-category", auction.category));
      tr.appendChild(catTd);

      tr.appendChild(makeEl("td", "mono tabular", auction.reserved_price ? `Rs. ${formatNumber(auction.reserved_price)}` : "—"));

      const pageTd = makeEl("td");
      const link = makeEl("a", "btn btn-outline btn-sm", "Page ↗");
      link.href = blockPageHref(auction);
      pageTd.appendChild(link);
      tr.appendChild(pageTd);

      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    el.userModalBlocksArea.appendChild(wrap);
  }

  function closeUserModal() {
    el.userModal.hidden = true;
    document.body.classList.remove("modal-open");
    state.activeUserSummary = null;
    if (state.lastFocusedElement && typeof state.lastFocusedElement.focus === "function") {
      state.lastFocusedElement.focus();
    }
  }

  function getFilteredLiveBids() {
    const q = state.search.trim().toLowerCase();
    return getAllLiveBidsFlattened()
      .filter((ev) => {
        if (state.category !== "ALL" && ev.auction.category !== state.category) return false;
        if (state.district !== "ALL" && ev.auction.district !== state.district) return false;
        if (state.date !== "ALL" && auctionDateKey(ev.auction) !== state.date) return false;
        if (!q) return true;
        return [
          ev.bidder_name,
          ev.user_id,
          ev.auction.block_name,
          ev.auction.address,
          ev.auction.district,
          ev.auction.category,
          ev.time,
        ].some((f) => f && f.toLowerCase().includes(q));
      })
      .sort((a, b) => (b.time || "").localeCompare(a.time || "") || b.amount - a.amount);
  }

  const LIVE_FEED_STEP = 200;

  function renderLiveFeedView() {
    const bids = getFilteredLiveBids();
    const activeBlocks = new Set(bids.map((b) => b.auction.auction_item_id)).size;
    const limit = Math.max(LIVE_FEED_STEP, Number(state.liveFeedLimit || LIVE_FEED_STEP));
    const visibleBids = bids.slice(0, limit);
    const hiddenCount = Math.max(0, bids.length - visibleBids.length);

    const banner = makeEl("div", "feed-banner");
    const bannerMsg = bids.length
      ? hiddenCount > 0
        ? `Showing latest ${formatNumber(visibleBids.length)} of ${formatNumber(bids.length)} live bids across ${activeBlocks} active ${activeBlocks === 1 ? "block" : "blocks"} (${formatNumber(hiddenCount)} older wrapped)`
        : `${formatNumber(bids.length)} live ${bids.length === 1 ? "bid" : "bids"} across ${activeBlocks} active ${activeBlocks === 1 ? "block" : "blocks"} (newest first)`
      : "Waiting for live bids — new bids will appear here automatically in real time.";
    banner.appendChild(makeEl("span", "tabular", bannerMsg));

    if (bids.length > LIVE_FEED_STEP && limit > LIVE_FEED_STEP) {
      const collapseTopBtn = makeEl("button", "btn btn-outline btn-sm", `Collapse to Latest ${LIVE_FEED_STEP}`);
      collapseTopBtn.type = "button";
      collapseTopBtn.addEventListener("click", () => {
        state.liveFeedLimit = LIVE_FEED_STEP;
        render();
      });
      banner.appendChild(collapseTopBtn);
    }
    el.contentArea.appendChild(banner);

    if (!bids.length) {
      el.contentArea.appendChild(makeEl("div", "no-results", "No live bids match your current filters yet."));
      return;
    }

    const wrap = makeEl("div", "compact-table-wrap live-feed-table");
    const table = makeEl("table");
    const thead = makeEl("thead");
    const hr = makeEl("tr");
    ["#", "Time", "Block Name", "Bidder", "Bid Amount (Rs.)", "Status", "Location", "Category"].forEach((col, ci) => {
      const th = makeEl("th", ci === 4 ? "num-col" : "", col);
      hr.appendChild(th);
    });
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = makeEl("tbody");
    visibleBids.forEach((ev, idx) => {
      const tr = makeEl("tr", ev.is_leading ? "feed-row-leading" : "");
      tr.appendChild(makeEl("td", "tabular feed-idx", idx + 1));
      tr.appendChild(makeEl("td", "tabular feed-time", formatBidTimeShort(ev.time)));

      const blockTd = makeEl("td");
      const bBtn = makeEl("button", "feed-block-link", ev.auction.block_name || "—");
      bBtn.type = "button";
      bBtn.addEventListener("click", () => openBlockModal(ev.auction, bBtn));
      blockTd.appendChild(bBtn);
      if (isExciseAuction(ev.auction)) {
        blockTd.appendChild(document.createTextNode(" "));
        blockTd.appendChild(makeEl("span", "badge badge-excise badge-excise-xs", "EXCISE"));
      }
      tr.appendChild(blockTd);

      const userTd = makeEl("td");
      if (ev.user_id && userDirectoryMap.has(ev.user_id)) {
        const uBtn = makeEl("button", ev.is_leading ? "feed-user-link is-leading" : "feed-user-link", ev.bidder_name);
        uBtn.type = "button";
        uBtn.addEventListener("click", () => openUserModal(ev.user_id, uBtn));
        userTd.appendChild(uBtn);
      } else {
        userTd.textContent = ev.bidder_name;
      }
      tr.appendChild(userTd);

      tr.appendChild(
        makeEl("td", ev.is_leading ? "tabular num-col feed-amt is-leading" : "tabular num-col feed-amt", `Rs. ${formatNumber(ev.amount)}`)
      );

      const stTd = makeEl("td");
      stTd.appendChild(
        makeEl("span", ev.is_leading ? "feed-status-leading" : "feed-status-outbid", ev.is_leading ? "LEADING" : `Outbid #${ev.rank}`)
      );
      tr.appendChild(stTd);

      tr.appendChild(
        makeEl("td", "feed-loc", [ev.auction.address, ev.auction.district].filter(Boolean).join(" • ") || "—")
      );

      tr.appendChild(makeEl("td", "feed-cat", ev.auction.category || "—"));

      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    el.contentArea.appendChild(wrap);

    if (bids.length > LIVE_FEED_STEP) {
      const wrapBar = makeEl("div", "feed-wrap-bar");
      if (hiddenCount > 0) {
        wrapBar.appendChild(
          makeEl("span", "feed-wrap-text tabular", `${formatNumber(hiddenCount)} older bids wrapped (showing latest ${formatNumber(visibleBids.length)} of ${formatNumber(bids.length)})`)
        );
        const btns = makeEl("div", "feed-wrap-actions");
        if (hiddenCount > LIVE_FEED_STEP) {
          const moreBtn = makeEl("button", "btn btn-primary-soft btn-sm", `Show Next ${LIVE_FEED_STEP}`);
          moreBtn.type = "button";
          moreBtn.addEventListener("click", () => {
            state.liveFeedLimit = limit + LIVE_FEED_STEP;
            render();
          });
          btns.appendChild(moreBtn);
        }
        const allBtn = makeEl("button", "btn btn-outline btn-sm", `Show All (${formatNumber(bids.length)})`);
        allBtn.type = "button";
        allBtn.addEventListener("click", () => {
          state.liveFeedLimit = bids.length;
          render();
        });
        btns.appendChild(allBtn);
        wrapBar.appendChild(btns);
      } else {
        wrapBar.appendChild(
          makeEl("span", "feed-wrap-text tabular", `Showing all ${formatNumber(bids.length)} live bids`)
        );
        const btns = makeEl("div", "feed-wrap-actions");
        const collapseBtn = makeEl("button", "btn btn-outline btn-sm", `Collapse to Latest ${LIVE_FEED_STEP}`);
        collapseBtn.type = "button";
        collapseBtn.addEventListener("click", () => {
          state.liveFeedLimit = LIVE_FEED_STEP;
          render();
          if (el.contentArea && typeof el.contentArea.scrollIntoView === "function") {
            el.contentArea.scrollIntoView({ behavior: "smooth", block: "start" });
          }
        });
        btns.appendChild(collapseBtn);
        wrapBar.appendChild(btns);
      }
      el.contentArea.appendChild(wrapBar);
    }
  }

  function getFilteredUserDirectory() {
    const q = state.search.trim().toLowerCase();
    return userDirectory.filter((u) => {
      if (state.multiBlockOnly && u.block_count < 2) return false;
      if (state.biddersOnly && getBidsByUser(u.user_id).length === 0) return false;
      if (state.category !== "ALL" && !u.categories.includes(state.category)) return false;
      if (state.district !== "ALL" && !u.blocks.some((b) => b.auction.district === state.district)) return false;
      if (state.date !== "ALL" && !u.blocks.some((b) => auctionDateKey(b.auction) === state.date)) return false;
      if (!q) return true;
      if ([u.user_id, u.registered_user, u.firm_name, u.phone, u.cnic, u.user_address].some((f) => f && f.toLowerCase().includes(q))) {
        return true;
      }
      return u.blocks.some(({ auction }) =>
        [auction.block_name, auction.address, auction.district, auction.category].some((f) => f && f.toLowerCase().includes(q))
      );
    });
  }

  function renderUsersSummaryView() {
    const list = getFilteredUserDirectory().slice().sort((a, b) => {
      const bA = getBidsByUser(a.user_id).length;
      const bB = getBidsByUser(b.user_id).length;
      if (state.biddersOnly && bB !== bA) return bB - bA;
      return b.block_count - a.block_count || a.registered_user.localeCompare(b.registered_user);
    });
    const multiCount = userDirectory.filter((u) => u.block_count >= 2).length;
    const activeBidders = userDirectory.filter((u) => getBidsByUser(u.user_id).length > 0).length;

    const toolbar = makeEl("div", "user-summary-toolbar");
    toolbar.appendChild(
      makeEl(
        "div",
        "user-summary-stats tabular",
        `${userDirectory.length} unique users • ${activeBidders} actively bidding • ${multiCount} in 2+ blocks • Click any user to see their bids & blocks`
      )
    );
    const filters = makeEl("div", "user-summary-filters");
    const bidToggle = makeEl(
      "button",
      state.biddersOnly ? "btn btn-today btn-sm active" : "btn btn-outline btn-sm",
      state.biddersOnly ? `Live Bidders (${activeBidders}) ✓` : `Filter: Live Bidders (${activeBidders})`
    );
    bidToggle.type = "button";
    bidToggle.addEventListener("click", () => {
      state.biddersOnly = !state.biddersOnly;
      render();
    });
    filters.appendChild(bidToggle);

    const toggleBtn = makeEl(
      "button",
      state.multiBlockOnly ? "btn btn-primary-soft btn-sm" : "btn btn-outline btn-sm",
      state.multiBlockOnly ? "Multi-Block Only (2+) ✓" : "Filter: Multi-Block (2+)"
    );
    toggleBtn.type = "button";
    toggleBtn.addEventListener("click", () => {
      state.multiBlockOnly = !state.multiBlockOnly;
      render();
    });
    filters.appendChild(toggleBtn);
    toolbar.appendChild(filters);
    el.contentArea.appendChild(toolbar);

    if (!list.length) {
      el.contentArea.appendChild(makeEl("div", "no-results", "No users match the current filters."));
      return;
    }

    const wrap = makeEl("div", "compact-table-wrap");
    const table = makeEl("table");
    const thead = makeEl("thead");
    const headRow = makeEl("tr");
    ["#", "User ID", "Registered User", "Live Bids", "Blocks", "Phone", "Address", "Firm Name", "Bid / Block Names", "Detail"].forEach((col) => {
      headRow.appendChild(makeEl("th", "", col));
    });
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = makeEl("tbody");
    list.forEach((u, idx) => {
      const uBids = getBidsByUser(u.user_id);
      const uLeading = uBids.filter((b) => b.is_leading).length;
      const tr = makeEl("tr", u.has_new || uLeading > 0 ? "user-summary-row row-updated" : "user-summary-row");
      tr.appendChild(makeEl("td", "tabular muted-cell", idx + 1));

      const idTd = makeEl("td", "mono tabular");
      const idBtn = makeEl("button", "user-link-btn mono", u.user_id || "—");
      idBtn.type = "button";
      idBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        openUserModal(u.user_id, idBtn);
      });
      idTd.appendChild(idBtn);
      tr.appendChild(idTd);

      const uNameTd = makeEl("td", "strong-cell");
      uNameTd.appendChild(
        makeEl(
          "span",
          u.has_new ? "name-updated" : "",
          u.has_new ? `${u.registered_user || "—"} (NEW)` : u.registered_user || "—"
        )
      );
      tr.appendChild(uNameTd);

      const bidsTd = makeEl("td", "tabular");
      if (uBids.length > 0) {
        bidsTd.appendChild(
          makeEl(
            "span",
            uLeading > 0 ? "badge badge-leading tabular" : "badge badge-outbid tabular",
            uLeading > 0 ? `${uBids.length} (${uLeading} Lead)` : `${uBids.length} Bids`
          )
        );
      } else {
        bidsTd.appendChild(makeEl("span", "muted-cell", "—"));
      }
      tr.appendChild(bidsTd);

      const countTd = makeEl("td", "tabular");
      countTd.appendChild(
        makeEl("span", u.block_count >= 2 ? "badge badge-repeat tabular" : "badge badge-pending tabular", `${u.block_count} ${u.block_count === 1 ? "Block" : "Blocks"}`)
      );
      tr.appendChild(countTd);

      const phoneTd = makeEl("td", "mono tabular");
      const telHref = formatPhoneHref(u.phone);
      if (telHref) {
        const a = makeEl("a", "phone-link", u.phone);
        a.href = telHref;
        a.addEventListener("click", (e) => e.stopPropagation());
        phoneTd.appendChild(a);
        const copyBtn = makeEl("button", "copy-mini-btn", "Copy");
        copyBtn.type = "button";
        copyBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          copyText(u.phone, copyBtn);
        });
        phoneTd.appendChild(copyBtn);
      } else {
        phoneTd.textContent = "—";
      }
      tr.appendChild(phoneTd);

      tr.appendChild(makeEl("td", "", u.user_address || "—"));
      tr.appendChild(makeEl("td", u.firm_name ? "" : "muted-cell", u.firm_name || "—"));

      const namesPreview = uBids.length > 0
        ? Array.from(new Set(uBids.map((b) => b.auction.block_name))).join(", ")
        : u.blocks.map((b) => b.auction.block_name).join(", ");
      tr.appendChild(makeEl("td", uBids.length > 0 ? "strong-cell" : "muted-cell", namesPreview));

      const actTd = makeEl("td");
      const viewBtn = makeEl("button", "btn btn-primary-soft btn-sm", "View Details");
      viewBtn.type = "button";
      viewBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        openUserModal(u.user_id, viewBtn);
      });
      actTd.appendChild(viewBtn);
      tr.appendChild(actTd);

      tr.addEventListener("click", () => openUserModal(u.user_id, tr));
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    el.contentArea.appendChild(wrap);
  }

  function getFilteredClosedBids() {
    const q = state.search.trim().toLowerCase();
    const filtered = getClosedBidsEntries({ includeEmpty: state.includeEmptyClosed }).filter((entry) => {
      const a = entry.auction;
      if (state.category !== "ALL" && a.category !== state.category) return false;
      if (state.district !== "ALL" && a.district !== state.district) return false;
      if (state.date !== "ALL" && auctionDateKey(a) !== state.date) return false;
      if (!q) return true;
      return [
        a.block_name,
        a.address,
        a.district,
        a.category,
        a.uidd,
        entry.winner_name,
        entry.winner_user_id,
      ].some((f) => f && String(f).toLowerCase().includes(q));
    });

    filtered.sort((a, b) => {
      const favDiff = (isFavorite(b.auction) ? 1 : 0) - (isFavorite(a.auction) ? 1 : 0);
      if (favDiff !== 0) return favDiff;
      switch (state.sort) {
        case "bids_desc":
          return b.bid_count - a.bid_count || b.max_bid - a.max_bid;
        case "price_desc":
          return b.reserved_price - a.reserved_price || b.max_bid - a.max_bid;
        case "price_asc":
          return a.reserved_price - b.reserved_price || b.max_bid - a.max_bid;
        case "name_asc":
          return (a.auction.block_name || "").localeCompare(b.auction.block_name || "");
        case "date_asc":
          return (a.end_date_time || "").localeCompare(b.end_date_time || "") || b.max_bid - a.max_bid;
        case "date_desc":
          return (b.end_date_time || "").localeCompare(a.end_date_time || "") || b.max_bid - a.max_bid;
        case "live_bid_desc":
        case "checked_desc":
        default:
          return b.max_bid - a.max_bid || b.bid_count - a.bid_count || (a.auction.block_name || "").localeCompare(b.auction.block_name || "");
      }
    });
    return filtered;
  }

  function exportClosedCsv() {
    const rows = getFilteredClosedBids();
    const headers = [
      "Block Name",
      "Closed Bid (Rs.)",
      "Reserve Price (Rs.)",
      "Difference (Rs.)",
      "Increase (%)",
      "Winner Name",
      "Winner User ID",
      "Total Bids",
      "Closed / Last Bid Time",
      "District",
      "Category",
    ];
    const lines = [headers.map(csvCell).join(",")];
    rows.forEach((e) => {
      lines.push(
        [
          e.auction.block_name,
          e.max_bid,
          e.reserved_price,
          e.diff,
          e.max_bid > 0 && e.reserved_price > 0 ? e.pct.toFixed(1) : "0.0",
          e.winner_name,
          e.winner_user_id,
          e.bid_count,
          e.closed_at,
          e.auction.district,
          e.auction.category,
        ]
          .map(csvCell)
          .join(",")
      );
    });
    downloadFile("punjab-eauction-closed-bids.csv", "\uFEFF" + lines.join("\r\n"), "text/csv;charset=utf-8");
  }

  function renderClosedBidsView() {
    const entries = getFilteredClosedBids();
    const withBids = entries.filter((e) => e.max_bid > 0);
    const totalClosedValue = withBids.reduce((sum, e) => sum + e.max_bid, 0);
    const totalReserveValue = withBids.reduce((sum, e) => sum + e.reserved_price, 0);
    const extendedCount = countExtendedActiveAuctions();
    const emptyClosedCount = getClosedBidsEntries({ includeEmpty: true }).length - getClosedBidsEntries({ includeEmpty: false }).length;

    const banner = makeEl("div", "feed-banner closed-banner");
    const summaryText = withBids.length
      ? `${withBids.length} closed ${withBids.length === 1 ? "block" : "blocks"} • Total Closed: Rs. ${formatNumber(totalClosedValue)} • Reserve: Rs. ${formatNumber(totalReserveValue)}${extendedCount > 0 ? ` • ${extendedCount} still active (extended)` : ""}`
      : `No closed bids yet${extendedCount > 0 ? ` • ${extendedCount} blocks still live / extended` : ""}.`;
    banner.appendChild(makeEl("span", "tabular", summaryText));

    const actions = makeEl("div", "closed-banner-actions");
    if (emptyClosedCount > 0) {
      const toggleEmptyBtn = makeEl(
        "button",
        state.includeEmptyClosed ? "btn btn-primary-soft btn-sm" : "btn btn-outline btn-sm",
        state.includeEmptyClosed ? `Hide No-Bid (${emptyClosedCount})` : `Include No-Bid (${emptyClosedCount})`
      );
      toggleEmptyBtn.type = "button";
      toggleEmptyBtn.addEventListener("click", () => {
        state.includeEmptyClosed = !state.includeEmptyClosed;
        render();
      });
      actions.appendChild(toggleEmptyBtn);
    }
    if (entries.length > 0) {
      const expBtn = makeEl("button", "btn btn-outline btn-sm", "Export Closed CSV");
      expBtn.type = "button";
      expBtn.addEventListener("click", exportClosedCsv);
      actions.appendChild(expBtn);
    }
    banner.appendChild(actions);
    el.contentArea.appendChild(banner);

    if (!entries.length) {
      el.contentArea.appendChild(makeEl("div", "no-results", "No closed blocks match your current filters yet."));
      return;
    }

    const wrap = makeEl("div", "compact-table-wrap");
    const table = makeEl("table");
    const thead = makeEl("thead");
    const hr = makeEl("tr");
    ["#", "Block Name", "Closed Bid (Rs.)", "Reserve Price (Rs.)", "Diff / +%", "User Name (Winner)", "Bids", "Last Bid / Closed", "District", "Category"].forEach((col) => {
      hr.appendChild(makeEl("th", "", col));
    });
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = makeEl("tbody");
    entries.forEach((entry, idx) => {
      const trClasses = [entry.max_bid > 0 ? "" : "muted-row", isFavorite(entry.auction) ? "row-favorite" : ""].filter(Boolean).join(" ");
      const tr = makeEl("tr", trClasses);
      tr.appendChild(makeEl("td", "tabular muted-cell", idx + 1));

      const blockTd = makeEl("td", "strong-cell");
      blockTd.appendChild(createFavStarBtn(entry.auction, true));
      const bBtn = makeEl("button", "block-name-pill", entry.auction.block_name || "—");
      bBtn.type = "button";
      bBtn.addEventListener("click", () => openBlockModal(entry.auction, bBtn));
      blockTd.appendChild(bBtn);
      if (isExciseAuction(entry.auction)) {
        blockTd.appendChild(document.createTextNode(" "));
        blockTd.appendChild(makeEl("span", "badge badge-excise badge-excise-xs", "EXCISE"));
      }
      tr.appendChild(blockTd);

      // Green button: Closing Bid amount
      const closedTd = makeEl("td", "tabular");
      if (entry.max_bid > 0) {
        const gBtn = makeEl("button", "closed-pill-btn closed-pill-green tabular", `Rs. ${formatNumber(entry.max_bid)}`);
        gBtn.type = "button";
        gBtn.title = "View full bid history for this block";
        gBtn.addEventListener("click", () => openBlockModal(entry.auction, gBtn));
        closedTd.appendChild(gBtn);
      } else {
        closedTd.appendChild(makeEl("span", "closed-pill-btn closed-pill-muted", "No Bids"));
      }
      tr.appendChild(closedTd);

      // Orange button: Reserve Price
      const resTd = makeEl("td", "tabular");
      if (entry.reserved_price > 0) {
        resTd.appendChild(makeEl("span", "closed-pill-btn closed-pill-orange tabular", `Rs. ${formatNumber(entry.reserved_price)}`));
      } else {
        resTd.textContent = "—";
      }
      tr.appendChild(resTd);

      // Diff / +% above reserve
      const diffTd = makeEl("td", "mono tabular");
      if (entry.max_bid > 0 && entry.reserved_price > 0) {
        const sign = entry.diff >= 0 ? "+" : "";
        diffTd.className = entry.diff > 0 ? "mono tabular closed-diff-pos" : "mono tabular closed-diff-zero";
        diffTd.textContent = `${sign}${formatNumber(entry.diff)} (${sign}${entry.pct.toFixed(1)}%)`;
      } else {
        diffTd.textContent = "—";
      }
      tr.appendChild(diffTd);

      // Winner User Name
      const userTd = makeEl("td", "strong-cell");
      if (entry.winner_user_id && userDirectoryMap.has(entry.winner_user_id)) {
        const uBtn = makeEl("button", "user-link-btn", entry.winner_name);
        uBtn.type = "button";
        uBtn.addEventListener("click", () => openUserModal(entry.winner_user_id, uBtn));
        userTd.appendChild(uBtn);
      } else {
        userTd.textContent = entry.winner_name;
      }
      tr.appendChild(userTd);

      tr.appendChild(makeEl("td", "mono tabular", entry.bid_count || 0));
      tr.appendChild(makeEl("td", "mono tabular muted-cell", formatBidTimeShort(entry.closed_at)));
      tr.appendChild(makeEl("td", "muted-cell", entry.auction.district || "—"));

      const catTd = makeEl("td");
      catTd.appendChild(makeEl("span", "badge badge-category", entry.auction.category));
      tr.appendChild(catTd);

      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    el.contentArea.appendChild(wrap);
  }

  function render() {
    const auctions = getFilteredAuctions();
    const userRows = getFilteredUserRows(auctions);

    if (state.view === "closed_bids") {
      const closedList = getFilteredClosedBids();
      el.resultsSummary.textContent = `Showing ${closedList.length} closed ${closedList.length === 1 ? "block" : "blocks"}`;
    } else if (state.view === "live_feed") {
      const feedBids = getFilteredLiveBids();
      const shownCount = Math.min(feedBids.length, Math.max(LIVE_FEED_STEP, Number(state.liveFeedLimit || LIVE_FEED_STEP)));
      el.resultsSummary.textContent = feedBids.length > shownCount
        ? `Showing latest ${formatNumber(shownCount)} of ${formatNumber(feedBids.length)} live bids`
        : `Showing ${formatNumber(feedBids.length)} live bids`;
    } else if (state.view === "users_summary") {
      const filteredUsers = getFilteredUserDirectory();
      el.resultsSummary.textContent = `Showing ${filteredUsers.length} of ${userDirectory.length} unique users`;
    } else if (state.view === "users") {
      el.resultsSummary.textContent = `Showing ${userRows.length} registered entries across ${new Set(userRows.map((r) => r.auction.auction_item_id)).size} blocks`;
    } else if (state.status === "active_upcoming" && state.date === "ALL") {
      const counts = getLifecycleCounts();
      el.resultsSummary.textContent = `Showing ${auctions.length} active & upcoming ${auctions.length === 1 ? "block" : "blocks"} (${userRows.length} registered users) • ${counts.closed} closed hidden`;
    } else {
      el.resultsSummary.textContent = `Showing ${auctions.length} of ${registry.summary.total_auctions} blocks (${userRows.length} registered users)`;
    }

    syncCategoriesToggle();
    syncRunningButton();
    syncFavoritesButton();
    if (dashboardInitialized) renderHeaderStats();
    el.contentArea.textContent = "";
    if (state.view === "closed_bids") {
      renderClosedBidsView();
      return;
    }
    if (state.view === "live_feed") {
      renderLiveFeedView();
      return;
    }
    if (state.view === "users_summary") {
      renderUsersSummaryView();
      return;
    }

    if (!auctions.length) {
      el.contentArea.appendChild(
        makeEl(
          "div",
          "no-results",
          state.status === "running"
            ? "Abhi koi block running nahi hai — saari active blocks close ho chuki hain ya abhi start nahi hui."
            : state.status === "favorites"
            ? "Abhi koi block favorite nahi hai — kisi bhi block card, Live Feed, ya Closed Bids ke ☆ star button par click karke yahan save karein."
            : state.status === "active_upcoming" && state.date === "ALL"
            ? "Abhi koi active ya upcoming block match nahi hua — guzri hui blocks dekhne ke liye 'Closed Bids' ya 'All Blocks (Incl. Closed)' select karein."
            : "No blocks match your current filters."
        )
      );
      return;
    }

    if (state.view === "blocks") {
      renderBlocksView(auctions);
    } else if (state.view === "categories") {
      renderCategoriesView(auctions);
    } else {
      renderUsersView(auctions);
    }
  }

  function syncViewButtons() {
    el.viewButtons.forEach((btn) => {
      const isActive = btn.dataset.view === state.view;
      btn.classList.toggle("active", isActive);
      if (btn.id === "liveFeedBtn" || btn.id === "closedBidsBtn") {
        btn.setAttribute("aria-pressed", isActive ? "true" : "false");
      }
    });
  }

  function downloadFile(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  function exportCsv() {
    const auctions = getFilteredAuctions();
    const headers = [
      "Category",
      "Block Name",
      "Address",
      "District",
      "Auction ID",
      "Reserved Price (Rs.)",
      "Maximum Bid (Rs.)",
      "No. of Bids",
      "Status",
      "User ID",
      "Registered User",
      "Phone Number",
      "User Address",
      "Firm Name",
      "CNIC",
      "Bid Status",
      "Separate Page",
    ];
    const lines = [headers.map(csvCell).join(",")];
    auctions.forEach((a) => {
      const pagePath = blockPageHref(a);
      if (a.users && a.users.length) {
        a.users.forEach((u) => {
          lines.push(
            [
              a.category,
              a.block_name,
              a.address,
              a.district,
              a.uidd,
              a.reserved_price ?? "",
              a.max_bid ?? 0,
              a.no_of_bids ?? 0,
              a.scrape_status,
              u.user_id,
              u.registered_user,
              u.phone,
              u.user_address,
              u.firm_name,
              u.cnic,
              u.bid_status,
              pagePath,
            ]
              .map(csvCell)
              .join(",")
          );
        });
      } else {
        lines.push(
          [
            a.category,
            a.block_name,
            a.address,
            a.district,
            a.uidd,
            a.reserved_price ?? "",
            a.max_bid ?? 0,
            a.no_of_bids ?? 0,
            a.scrape_status,
            "",
            "",
            "",
            "",
            "",
            "",
            "",
            pagePath,
          ]
            .map(csvCell)
            .join(",")
        );
      }
    });
    downloadFile("punjab-eauction-registered-users.csv", "\uFEFF" + lines.join("\r\n"), "text/csv;charset=utf-8");
  }

  function exportJson() {
    const auctions = getFilteredAuctions();
    downloadFile(
      "punjab-eauction-registered-users.json",
      JSON.stringify({ exported_at: new Date().toISOString(), total_blocks: auctions.length, auctions }, null, 2),
      "application/json;charset=utf-8"
    );
  }

  // Events
  el.searchInput.addEventListener("input", () => {
    state.search = el.searchInput.value;
    el.clearSearchBtn.hidden = !state.search;
    render();
  });

  el.clearSearchBtn.addEventListener("click", () => {
    state.search = "";
    el.searchInput.value = "";
    el.clearSearchBtn.hidden = true;
    render();
  });

  el.districtSelect.addEventListener("change", () => {
    state.district = el.districtSelect.value;
    render();
  });

  if (el.todayOnlyBtn) {
    el.todayOnlyBtn.addEventListener("click", () => {
      const todayKey = getTodayKeyPKT();
      const alreadyTodayBlocks = state.date === todayKey && state.view === "blocks" && state.status !== "running" && state.status !== "favorites";
      state.date = alreadyTodayBlocks ? "ALL" : todayKey;
      if (state.status === "running" || state.status === "favorites" || state.status === "closed") {
        state.status = "active_upcoming";
        el.statusSelect.value = "active_upcoming";
      }
      state.view = "blocks";
      el.dateSelect.value = state.date === "ALL" || Array.from(el.dateSelect.options).some((o) => o.value === state.date)
        ? state.date
        : "ALL";
      syncViewButtons();
      syncTodayButton();
      syncRunningButton();
      syncFavoritesButton();
      render();
    });
  }

  if (el.favoritesBtn) {
    el.favoritesBtn.addEventListener("click", () => {
      const alreadyFav = state.status === "favorites" && state.view === "blocks";
      state.status = alreadyFav ? "active_upcoming" : "favorites";
      if (!alreadyFav) {
        state.date = "ALL";
        el.dateSelect.value = "ALL";
      }
      el.statusSelect.value = state.status;
      state.view = "blocks";
      syncViewButtons();
      syncTodayButton();
      syncRunningButton();
      syncFavoritesButton();
      render();
    });
  }

  if (el.modalFavBtn) {
    el.modalFavBtn.addEventListener("click", () => {
      if (state.activeModalAuction) {
        toggleFavorite(state.activeModalAuction);
      }
    });
  }

  if (el.runningNowBtn) {
    el.runningNowBtn.addEventListener("click", () => {
      const alreadyRunning = state.status === "running" && state.view === "blocks";
      state.status = alreadyRunning ? "active_upcoming" : "running";
      if (!alreadyRunning) {
        state.date = "ALL";
        el.dateSelect.value = "ALL";
        state.sort = "live_bid_desc";
        el.sortSelect.value = "live_bid_desc";
      } else {
        state.sort = "checked_desc";
        el.sortSelect.value = "checked_desc";
      }
      el.statusSelect.value = state.status;
      state.view = "blocks";
      syncViewButtons();
      syncTodayButton();
      syncRunningButton();
      render();
    });
  }

  el.dateSelect.addEventListener("change", () => {
    state.date = el.dateSelect.value;
    syncTodayButton();
    render();
  });

  el.statusSelect.addEventListener("change", () => {
    state.status = el.statusSelect.value;
    syncRunningButton();
    syncFavoritesButton();
    render();
  });

  if (el.toggleCategoriesBtn) {
    el.toggleCategoriesBtn.addEventListener("click", () => {
      state.categoriesOpen = !state.categoriesOpen;
      syncCategoriesToggle();
    });
  }

  el.sortSelect.addEventListener("change", () => {
    state.sort = el.sortSelect.value;
    render();
  });

  el.viewButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      state.view = btn.dataset.view;
      syncViewButtons();
      render();
    });
  });

  el.exportCsvBtn.addEventListener("click", exportCsv);
  el.exportJsonBtn.addEventListener("click", exportJson);

  // Modal events
  el.modalCloseBtn.addEventListener("click", closeBlockModal);
  el.blockModal.addEventListener("click", (e) => {
    if (e.target === el.blockModal) closeBlockModal();
  });
  el.modalSearchInput.addEventListener("input", () => {
    if (state.activeModalAuction) {
      renderModalUsers(state.activeModalAuction, el.modalSearchInput.value);
    }
  });

  // User modal events
  el.userModalCloseBtn.addEventListener("click", closeUserModal);
  el.userModal.addEventListener("click", (e) => {
    if (e.target === el.userModal) closeUserModal();
  });
  el.userModalSearchInput.addEventListener("input", () => {
    if (state.activeUserSummary) {
      renderUserModalBlocks(state.activeUserSummary, el.userModalSearchInput.value);
    }
  });
  el.userModalCopyPhoneBtn.addEventListener("click", () => {
    if (state.activeUserSummary && state.activeUserSummary.phone) {
      copyText(state.activeUserSummary.phone, el.userModalCopyPhoneBtn);
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!el.userModal.hidden) closeUserModal();
      else if (!el.blockModal.hidden) closeBlockModal();
    }
  });

  function showLoginGate(message) {
    el.appShell.hidden = true;
    el.loginGate.hidden = false;
    el.loginChecking.hidden = true;
    if (message) {
      el.loginError.textContent = message;
      el.loginError.hidden = false;
    } else {
      el.loginError.hidden = true;
    }
    el.loginSubmitBtn.disabled = false;
    el.loginSubmitBtn.textContent = "Sign In";
    const client = getSupabaseClient();
    if (client && realtimeChannel) {
      client.removeChannel(realtimeChannel);
      realtimeChannel = null;
    }
    if (closedRefreshTimer) {
      clearInterval(closedRefreshTimer);
      closedRefreshTimer = null;
    }
  }

  function unlockDashboard(username) {
    el.loginGate.hidden = true;
    el.appShell.hidden = false;
    if (el.authUserPill) {
      el.authUserPill.textContent = username || "User";
      el.authUserPill.hidden = false;
    }
    if (!dashboardInitialized) {
      dashboardInitialized = true;
      renderHeaderStats();
      renderFilterOptions();
      syncViewButtons();
    }
    render();
    initSupabaseRealtime();
    startClosedCountdownWatcher();
  }

  async function initAuthGate() {
    el.togglePwBtn.addEventListener("click", () => {
      const showing = el.loginPassword.type === "text";
      el.loginPassword.type = showing ? "password" : "text";
      el.togglePwBtn.textContent = showing ? "Show" : "Hide";
    });

    el.loginForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const username = el.loginUsername.value.trim();
      const password = el.loginPassword.value;
      if (!username || !password) {
        showLoginGate("Please enter both username and password.");
        return;
      }

      const client = getSupabaseClient();
      if (!client) {
        showLoginGate("Authentication service unavailable. Please check your internet connection.");
        return;
      }

      el.loginError.hidden = true;
      el.loginSubmitBtn.disabled = true;
      el.loginSubmitBtn.textContent = "Signing in…";

      try {
        const { data, error } = await client.rpc("dashboard_login", {
          p_username: username,
          p_password: password,
        });
        if (error || !data || !data.ok) {
          showLoginGate((data && data.error) || "Invalid username or password.");
          el.loginPassword.value = "";
          el.loginPassword.focus();
          return;
        }
        try {
          localStorage.setItem(SESSION_KEY, data.token);
        } catch (_err) {
          // ignore storage errors
        }
        el.loginPassword.value = "";
        unlockDashboard(data.username);
      } catch (_err) {
        showLoginGate("Unable to connect to authentication server.");
      }
    });

    el.logoutBtn.addEventListener("click", async () => {
      let token = "";
      try {
        token = localStorage.getItem(SESSION_KEY) || "";
        localStorage.removeItem(SESSION_KEY);
      } catch (_err) {
        // ignore storage errors
      }
      const client = getSupabaseClient();
      if (client && token) {
        try {
          await client.rpc("dashboard_logout", { p_token: token });
        } catch (_err) {
          // ignore network errors during logout
        }
      }
      liveBidsMap.clear();
      updateLiveFeedTabLabel();
      el.loginUsername.value = "";
      el.loginPassword.value = "";
      showLoginGate("");
    });

    // Check saved session token on load
    let savedToken = "";
    try {
      savedToken = localStorage.getItem(SESSION_KEY) || "";
    } catch (_err) {
      savedToken = "";
    }
    if (!savedToken) {
      showLoginGate("");
      return;
    }

    const client = getSupabaseClient();
    if (!client) {
      showLoginGate("Authentication service unavailable.");
      return;
    }

    el.loginChecking.hidden = false;
    try {
      const { data, error } = await client.rpc("dashboard_verify_session", { p_token: savedToken });
      el.loginChecking.hidden = true;
      if (!error && data && data.valid) {
        unlockDashboard(data.username);
        return;
      }
      try {
        localStorage.removeItem(SESSION_KEY);
      } catch (_err) {
        // ignore
      }
      showLoginGate("");
    } catch (_err) {
      showLoginGate("Unable to verify session. Please sign in.");
    }
  }

  // Init (locked behind server-verified login)
  initAuthGate();
})();
