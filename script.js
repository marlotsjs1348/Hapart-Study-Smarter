/* =========================================================
   HAPART — APPLICATION SCRIPT
   Organized in labeled sections per project architecture.
========================================================= */

/* =========================================================
   APP INITIALIZATION
========================================================= */
(function () {
  "use strict";

  document.addEventListener("DOMContentLoaded", init);

  async function init() {
    registerServiceWorker();
    await DB.open();
    await Store.hydrate();
    Settings.apply();
    Router.init();
    Events.bindAll();
    Dashboard.render();
    Achievements.checkAll();
    Pomodoro.tick(); // sets initial display
    setInterval(Dashboard.refreshIfActive, 30000);
  }

  function registerServiceWorker() {
    if ("serviceWorker" in navigator) {
      window.addEventListener("load", () => {
        navigator.serviceWorker.register("./service-worker.js").catch((err) => {
          console.warn("Service worker registration failed:", err);
        });
      });
    }
  }

  window.Hapart = window.Hapart || {};
  window.Hapart._boot = init;
})();

/* =========================================================
   GLOBAL STATE
========================================================= */
const State = {
  decks: [],
  cards: [],
  reviews: [],       // { id, cardId, deckId, rating, ts, correct }
  dailyStats: {},    // dateKey -> { studied, timeMs, quizzes, correct, total, xp }
  profile: {
    xp: 0,
    level: 1,
    streak: 0,
    longestStreak: 0,
    lastStudyDate: null,
    totalStudyTimeMs: 0,
    unlockedAchievements: [],
  },
  settings: {
    theme: "dark",
    accent: "blue",
    fontSize: 100,
    reducedMotion: false,
    dailyGoal: 20,
    animSpeed: "normal",
    sound: true,
    reminders: false,
  },

  route: "dashboard",
  currentDeckId: null,

  studySession: null, // { queue, index, ratingsGiven, startedAt, deckId, filter }
  quizSession: null,  // { questions, index, score, mistakes, mode, timerId, startedAt, deckId }
  calendarMonth: new Date().getMonth(),
  calendarYear: new Date().getFullYear(),

  pomodoro: { remaining: 25 * 60, running: false, timerId: null },
};

const ACCENTS = {
  blue: "#2563EB", cyan: "#06B6D4", green: "#22C55E", amber: "#F59E0B", red: "#EF4444",
};

const LEVELS = [
  { level: 1, title: "Beginner", xp: 0 },
  { level: 5, title: "Learner", xp: 500 },
  { level: 10, title: "Scholar", xp: 1500 },
  { level: 20, title: "Expert", xp: 4000 },
  { level: 30, title: "Master", xp: 9000 },
];

function xpForLevel(level) {
  // smooth curve: each level needs progressively more xp
  return Math.round(50 * level * level + 50 * level);
}
function levelForXp(xp) {
  let lvl = 1;
  while (xpForLevel(lvl + 1) <= xp) lvl++;
  return lvl;
}
function levelTitle(level) {
  let title = "Beginner";
  for (const l of LEVELS) if (level >= l.level) title = l.title;
  return title;
}

function todayKey(d = new Date()) {
  return d.toISOString().slice(0, 10);
}
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
}

/* =========================================================
   DATABASE (IndexedDB)
========================================================= */
const DB = {
  name: "HapartDB",
  version: 1,
  conn: null,

  open() {
    return new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) {
        console.warn("IndexedDB unavailable, falling back to LocalStorage only.");
        resolve(null);
        return;
      }
      const req = indexedDB.open(DB.name, DB.version);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains("decks")) db.createObjectStore("decks", { keyPath: "id" });
        if (!db.objectStoreNames.contains("cards")) {
          const store = db.createObjectStore("cards", { keyPath: "id" });
          store.createIndex("deckId", "deckId", { unique: false });
        }
        if (!db.objectStoreNames.contains("reviews")) db.createObjectStore("reviews", { keyPath: "id" });
        if (!db.objectStoreNames.contains("dailyStats")) db.createObjectStore("dailyStats", { keyPath: "date" });
        if (!db.objectStoreNames.contains("profile")) db.createObjectStore("profile", { keyPath: "key" });
        if (!db.objectStoreNames.contains("settings")) db.createObjectStore("settings", { keyPath: "key" });
      };
      req.onsuccess = (e) => { DB.conn = e.target.result; resolve(DB.conn); };
      req.onerror = (e) => { console.error("DB open failed", e); reject(e); };
    });
  },

  tx(storeName, mode = "readonly") {
    return DB.conn.transaction(storeName, mode).objectStore(storeName);
  },

  getAll(storeName) {
    return new Promise((resolve, reject) => {
      if (!DB.conn) return resolve([]);
      const req = DB.tx(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = (e) => reject(e);
    });
  },

  put(storeName, value) {
    return new Promise((resolve, reject) => {
      if (!DB.conn) return resolve();
      const req = DB.tx(storeName, "readwrite").put(value);
      req.onsuccess = () => resolve();
      req.onerror = (e) => reject(e);
    });
  },

  delete(storeName, key) {
    return new Promise((resolve, reject) => {
      if (!DB.conn) return resolve();
      const req = DB.tx(storeName, "readwrite").delete(key);
      req.onsuccess = () => resolve();
      req.onerror = (e) => reject(e);
    });
  },

  clear(storeName) {
    return new Promise((resolve, reject) => {
      if (!DB.conn) return resolve();
      const req = DB.tx(storeName, "readwrite").clear();
      req.onsuccess = () => resolve();
      req.onerror = (e) => reject(e);
    });
  },

  clearAll() {
    const stores = ["decks", "cards", "reviews", "dailyStats", "profile", "settings"];
    return Promise.all(stores.map((s) => DB.clear(s)));
  },
};

/* =========================================================
   LOCAL STORAGE (lightweight preferences, fallback cache)
========================================================= */
const LS = {
  KEY: "hapart_lite_prefs",
  save(obj) {
    try { localStorage.setItem(LS.KEY, JSON.stringify(obj)); } catch (e) { /* ignore quota errors */ }
  },
  load() {
    try {
      const raw = localStorage.getItem(LS.KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) { return {}; }
  },
};

/* =========================================================
   STORE (bridges State <-> DB, autosave)
========================================================= */
const Store = {
  async hydrate() {
    const [decks, cards, reviews, dailyStatsArr, profileArr, settingsArr] = await Promise.all([
      DB.getAll("decks"), DB.getAll("cards"), DB.getAll("reviews"),
      DB.getAll("dailyStats"), DB.getAll("profile"), DB.getAll("settings"),
    ]);
    State.decks = decks;
    State.cards = cards;
    State.reviews = reviews;
    State.dailyStats = {};
    dailyStatsArr.forEach((d) => { State.dailyStats[d.date] = d; });

    profileArr.forEach((p) => { if (p.key === "profile") Object.assign(State.profile, p.value); });
    settingsArr.forEach((s) => { if (s.key === "settings") Object.assign(State.settings, s.value); });

    // fall back to localStorage lite prefs if IDB was empty (first run compatibility)
    const lite = LS.load();
    if (lite.settings) State.settings = Object.assign({}, State.settings, lite.settings);

    Store.recomputeStreak();
  },

  async saveProfile() {
    await DB.put("profile", { key: "profile", value: State.profile });
  },
  async saveSettings() {
    await DB.put("settings", { key: "settings", value: State.settings });
    LS.save({ settings: State.settings });
  },
  async saveDeck(deck) { await DB.put("decks", deck); },
  async deleteDeck(id) {
    await DB.delete("decks", id);
    const toDelete = State.cards.filter((c) => c.deckId === id);
    for (const c of toDelete) await DB.delete("cards", c.id);
    State.cards = State.cards.filter((c) => c.deckId !== id);
    State.decks = State.decks.filter((d) => d.id !== id);
  },
  async saveCard(card) { await DB.put("cards", card); },
  async deleteCard(id) {
    await DB.delete("cards", id);
    State.cards = State.cards.filter((c) => c.id !== id);
  },
  async saveReview(review) {
    State.reviews.push(review);
    await DB.put("reviews", review);
  },
  async saveDailyStat(dateKey) {
    const d = State.dailyStats[dateKey];
    if (d) await DB.put("dailyStats", d);
  },

  ensureDaily(dateKey) {
    if (!State.dailyStats[dateKey]) {
      State.dailyStats[dateKey] = {
        date: dateKey, studied: 0, timeMs: 0, quizzes: 0, correct: 0, total: 0, xp: 0,
      };
    }
    return State.dailyStats[dateKey];
  },

  recomputeStreak() {
    // Determine current streak by walking back from today across dailyStats with studied>0
    let streak = 0;
    let cursor = new Date();
    for (;;) {
      const key = todayKey(cursor);
      const d = State.dailyStats[key];
      if (d && d.studied > 0) {
        streak++;
        cursor.setDate(cursor.getDate() - 1);
      } else if (key === todayKey()) {
        // today might not be studied yet; don't break streak because of today
        cursor.setDate(cursor.getDate() - 1);
      } else {
        break;
      }
    }
    State.profile.streak = streak;
    if (streak > State.profile.longestStreak) State.profile.longestStreak = streak;
  },
};

/* =========================================================
   ROUTER
========================================================= */
const Router = {
  routes: ["dashboard", "decks", "deck-detail", "study", "quiz", "statistics", "achievements", "calendar", "search", "backup", "settings", "about"],

  init() {
    Router.go(location.hash.replace("#", "") || "dashboard", { skipHistory: true });
  },

  go(route, opts = {}) {
    if (!Router.routes.includes(route)) route = "dashboard";
    State.route = route;

    document.querySelectorAll(".view").forEach((v) => (v.hidden = v.dataset.view !== route));
    document.querySelectorAll(".nav-item, .bottom-nav-item").forEach((btn) => {
      if (btn.dataset.route === route) btn.setAttribute("aria-current", "page");
      else btn.removeAttribute("aria-current");
    });

    const titleMap = {
      dashboard: "Dashboard", decks: "Decks", "deck-detail": "Deck", study: "Study", quiz: "Quiz",
      statistics: "Statistics", achievements: "Achievements", calendar: "Calendar", search: "Search",
      backup: "Backup", settings: "Settings", about: "About",
    };
    const topbarTitle = document.getElementById("topbar-title");
    if (topbarTitle) topbarTitle.textContent = titleMap[route] || "Hapart";

    if (!opts.skipHistory) location.hash = route;

    // Render hooks per route
    if (route === "dashboard") Dashboard.render();
    if (route === "decks") Decks.render();
    if (route === "statistics") Statistics.render();
    if (route === "achievements") Achievements.render();
    if (route === "calendar") Calendar.render();
    if (route === "search") Search.reset();
    if (route === "backup") Backup.render();
    if (route === "settings") Settings.renderControls();
    if (route === "study") Study.showSetup();
    if (route === "quiz") Quiz.showSetup();

    window.scrollTo({ top: 0 });
  },
};

/* =========================================================
   UTILITIES
========================================================= */
const Utils = {
  escapeHtml(str) {
    if (str == null) return "";
    return String(str)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  },
  debounce(fn, wait = 250) {
    let t;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), wait); };
  },
  formatMinutes(ms) {
    const m = Math.round(ms / 60000);
    if (m < 1) return "0m";
    if (m < 60) return `${m}m`;
    return `${Math.floor(m / 60)}h ${m % 60}m`;
  },
  formatDate(d) {
    return d.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
  },
  shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  },
  toast(message, type = "info") {
    const region = document.getElementById("toast-region");
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = message;
    region.appendChild(el);
    setTimeout(() => el.remove(), 3200);
  },
  confirm(title, message) {
    return new Promise((resolve) => {
      const dialog = document.getElementById("dialog-confirm");
      document.getElementById("confirm-title").textContent = title;
      document.getElementById("confirm-message").textContent = message;
      const okBtn = document.getElementById("btn-confirm-ok");
      const cancelBtn = document.getElementById("btn-confirm-cancel");
      const cleanup = (result) => {
        okBtn.removeEventListener("click", onOk);
        cancelBtn.removeEventListener("click", onCancel);
        dialog.close();
        resolve(result);
      };
      const onOk = () => cleanup(true);
      const onCancel = () => cleanup(false);
      okBtn.addEventListener("click", onOk);
      cancelBtn.addEventListener("click", onCancel);
      dialog.showModal();
    });
  },
  confetti() {
    if (State.settings.reducedMotion) return;
    const layer = document.getElementById("confetti-layer");
    const colors = [ACCENTS.blue, ACCENTS.cyan, ACCENTS.green, ACCENTS.amber, ACCENTS.red];
    for (let i = 0; i < 60; i++) {
      const piece = document.createElement("div");
      piece.className = "confetti-piece";
      piece.style.left = Math.random() * 100 + "vw";
      piece.style.background = colors[Math.floor(Math.random() * colors.length)];
      piece.style.animationDelay = Math.random() * 0.4 + "s";
      piece.style.transform = `rotate(${Math.random() * 360}deg)`;
      layer.appendChild(piece);
      setTimeout(() => piece.remove(), 3000);
    }
  },
  quotes: [
    "Every card you review is a step closer to mastery.",
    "Small steps daily beat big steps rarely.",
    "Active recall today. Confidence tomorrow.",
    "Consistency compounds. Keep the streak alive.",
    "The expert in anything was once a beginner.",
    "You don't have to be perfect, just consistent.",
    "Review it now so future-you doesn't have to relearn it.",
  ],
  randomQuote() {
    return Utils.quotes[Math.floor(Math.random() * Utils.quotes.length)];
  },
};

/* =========================================================
   DASHBOARD
========================================================= */
const Dashboard = {
  render() {
    const nameGreetEl = document.getElementById("dashboard-greeting");
    const hour = new Date().getHours();
    const greeting = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
    nameGreetEl.textContent = `${greeting}!`;
    document.getElementById("dashboard-date").textContent = Utils.formatDate(new Date());
    document.getElementById("quote-banner").textContent = Utils.randomQuote();

    document.getElementById("streak-count").textContent = State.profile.streak;

    const today = Store.ensureDaily(todayKey());
    const dueCards = SpacedRepetition.dueCards().length;
    document.getElementById("stat-due").textContent = dueCards;
    document.getElementById("stat-studied").textContent = today.studied;
    document.getElementById("stat-time").textContent = Utils.formatMinutes(today.timeMs);
    document.getElementById("stat-total-cards").textContent = State.cards.length;

    const goal = State.settings.dailyGoal || 20;
    const pct = Math.min(100, Math.round((today.studied / goal) * 100));
    document.getElementById("goal-fraction").textContent = `${today.studied} / ${goal}`;
    document.getElementById("goal-percent").textContent = `${pct}%`;
    Dashboard.drawRing(pct);

    const level = levelForXp(State.profile.xp);
    State.profile.level = level;
    document.getElementById("level-number").textContent = level;
    document.getElementById("level-title").textContent = levelTitle(level);
    const currentFloor = xpForLevel(level);
    const nextCeiling = xpForLevel(level + 1);
    const span = nextCeiling - currentFloor;
    const progressed = State.profile.xp - currentFloor;
    const xpPct = span > 0 ? Math.min(100, Math.round((progressed / span) * 100)) : 100;
    document.getElementById("xp-bar-fill").style.width = xpPct + "%";
    document.getElementById("xp-fraction").textContent = `${progressed} / ${span} XP`;

    Dashboard.renderHeatmap(document.getElementById("heatmap-mini"), 12);
    Dashboard.renderRecentDecks();
  },

  refreshIfActive() {
    if (State.route === "dashboard") Dashboard.render();
  },

  drawRing(pct) {
    const canvas = document.getElementById("goal-ring");
    const ctx = canvas.getContext("2d");
    const w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    const cx = w / 2, cy = h / 2, r = w / 2 - 10;

    ctx.lineWidth = 12;
    ctx.strokeStyle = getComputedStyle(document.body).getPropertyValue("--surface-2") || "#1e2a44";
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();

    const grad = ctx.createLinearGradient(0, 0, w, h);
    grad.addColorStop(0, ACCENTS[State.settings.accent] || ACCENTS.blue);
    grad.addColorStop(1, ACCENTS.cyan);
    ctx.strokeStyle = grad;
    ctx.lineCap = "round";
    ctx.beginPath();
    const start = -Math.PI / 2;
    const end = start + (Math.PI * 2 * pct) / 100;
    ctx.arc(cx, cy, r, start, end);
    ctx.stroke();
  },

  renderHeatmap(container, weeks) {
    container.innerHTML = "";
    const days = weeks * 7;
    const today = new Date();
    const cells = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date();
      d.setDate(today.getDate() - i);
      const key = todayKey(d);
      const stat = State.dailyStats[key];
      const count = stat ? stat.studied : 0;
      let level = 0;
      if (count > 0) level = 1;
      if (count >= 10) level = 2;
      if (count >= 25) level = 3;
      if (count >= 50) level = 4;
      cells.push({ key, level, count });
    }
    cells.forEach((c) => {
      const div = document.createElement("div");
      div.className = "heat-cell";
      div.dataset.level = c.level;
      div.title = `${c.key}: ${c.count} cards studied`;
      container.appendChild(div);
    });
  },

  renderRecentDecks() {
    const list = document.getElementById("recent-decks-list");
    list.innerHTML = "";
    const sorted = State.decks
      .filter((d) => !d.archived)
      .sort((a, b) => (b.lastStudied || 0) - (a.lastStudied || 0))
      .slice(0, 5);
    if (sorted.length === 0) {
      list.innerHTML = `<p class="muted small">No decks yet. Create your first deck to get started.</p>`;
      return;
    }
    sorted.forEach((deck) => {
      const cardCount = State.cards.filter((c) => c.deckId === deck.id).length;
      const row = document.createElement("div");
      row.className = "deck-list-row";
      row.innerHTML = `
        <span class="deck-dot" style="background:${deck.color}"></span>
        <span class="deck-row-name">${Utils.escapeHtml(deck.name)}</span>
        <span class="deck-row-meta">${cardCount} cards</span>
      `;
      row.addEventListener("click", () => Decks.openDetail(deck.id));
      list.appendChild(row);
    });
  },
};

/* =========================================================
   DECK MANAGEMENT
========================================================= */
const Decks = {
  currentFilter: "all",
  currentSort: "recent",
  searchTerm: "",
  editingId: null,
  selectedColor: "#2563EB",

  render() {
    const grid = document.getElementById("decks-grid");
    const empty = document.getElementById("decks-empty");
    let list = State.decks.slice();

    if (Decks.currentFilter === "favorites") list = list.filter((d) => d.favorite);
    else if (Decks.currentFilter === "archived") list = list.filter((d) => d.archived);
    else list = list.filter((d) => !d.archived);

    if (Decks.searchTerm) {
      const t = Decks.searchTerm.toLowerCase();
      list = list.filter((d) => d.name.toLowerCase().includes(t) || (d.description || "").toLowerCase().includes(t));
    }

    list.sort((a, b) => {
      if (Decks.currentSort === "name") return a.name.localeCompare(b.name);
      if (Decks.currentSort === "created") return (b.createdAt || 0) - (a.createdAt || 0);
      if (Decks.currentSort === "count") return Decks.cardCount(b.id) - Decks.cardCount(a.id);
      return (b.lastStudied || 0) - (a.lastStudied || 0);
    });

    grid.innerHTML = "";
    empty.hidden = list.length !== 0;

    list.forEach((deck) => grid.appendChild(Decks.buildCard(deck)));
  },

  cardCount(deckId) {
    return State.cards.filter((c) => c.deckId === deckId).length;
  },

  buildCard(deck) {
    const cards = State.cards.filter((c) => c.deckId === deck.id);
    const due = SpacedRepetition.dueCards(deck.id).length;
    const correct = cards.reduce((s, c) => s + (c.correctCount || 0), 0);
    const attempts = cards.reduce((s, c) => s + (c.correctCount || 0) + (c.incorrectCount || 0), 0);
    const accuracy = attempts > 0 ? Math.round((correct / attempts) * 100) : 0;

    const el = document.createElement("div");
    el.className = "deck-card";
    el.style.setProperty("--deck-color", deck.color || ACCENTS.blue);
    el.innerHTML = `
      <div class="deck-card-menu">
        <button class="fav-btn ${deck.favorite ? "active" : ""}" aria-label="Toggle favorite" data-fav="${deck.id}">
          <svg viewBox="0 0 24 24"><path d="M12 17.3l-6.2 3.6 1.6-6.9L2 9.2l7-.6L12 2l3 6.6 7 .6-5.4 4.8 1.6 6.9z"/></svg>
        </button>
      </div>
      <div class="deck-card-top">
        <div>
          <div class="deck-card-name">${Utils.escapeHtml(deck.name)}</div>
          <div class="deck-card-desc">${Utils.escapeHtml(deck.description || "")}</div>
        </div>
      </div>
      <div class="deck-card-stats">
        <span><strong>${cards.length}</strong> cards</span>
        <span><strong>${due}</strong> due</span>
        <span><strong>${accuracy}%</strong> accuracy</span>
      </div>
    `;
    el.addEventListener("click", (e) => {
      if (e.target.closest(".fav-btn")) return;
      Decks.openDetail(deck.id);
    });
    el.querySelector(".fav-btn").addEventListener("click", (e) => {
      e.stopPropagation();
      deck.favorite = !deck.favorite;
      Store.saveDeck(deck);
      Decks.render();
    });
    return el;
  },

  openNewDialog() {
    Decks.editingId = null;
    Decks.selectedColor = "#2563EB";
    document.getElementById("deck-dialog-title").textContent = "New Deck";
    document.getElementById("deck-name-input").value = "";
    document.getElementById("deck-desc-input").value = "";
    Decks.markColorSwatch();
    document.getElementById("dialog-deck").showModal();
    setTimeout(() => document.getElementById("deck-name-input").focus(), 50);
  },

  openEditDialog(deck) {
    Decks.editingId = deck.id;
    Decks.selectedColor = deck.color;
    document.getElementById("deck-dialog-title").textContent = "Edit Deck";
    document.getElementById("deck-name-input").value = deck.name;
    document.getElementById("deck-desc-input").value = deck.description || "";
    Decks.markColorSwatch();
    document.getElementById("dialog-deck").showModal();
  },

  markColorSwatch() {
    document.querySelectorAll("#deck-color-swatches .swatch").forEach((sw) => {
      sw.classList.toggle("selected", sw.dataset.color === Decks.selectedColor);
    });
  },

  async saveFromDialog() {
    const name = document.getElementById("deck-name-input").value.trim();
    if (!name) return;
    const description = document.getElementById("deck-desc-input").value.trim();

    if (Decks.editingId) {
      const deck = State.decks.find((d) => d.id === Decks.editingId);
      deck.name = name;
      deck.description = description;
      deck.color = Decks.selectedColor;
      await Store.saveDeck(deck);
      Utils.toast("Deck updated", "success");
    } else {
      const deck = {
        id: uid(), name, description, color: Decks.selectedColor,
        favorite: false, archived: false, pinned: false,
        createdAt: Date.now(), lastStudied: null,
      };
      State.decks.push(deck);
      await Store.saveDeck(deck);
      Utils.toast("Deck created", "success");
      Achievements.unlock("first_deck");
    }
    document.getElementById("dialog-deck").close();
    Decks.render();
    Dashboard.render();
  },

  openDetail(deckId) {
    State.currentDeckId = deckId;
    const deck = State.decks.find((d) => d.id === deckId);
    if (!deck) return;
    document.getElementById("deck-detail-name").textContent = deck.name;
    Decks.renderDetail();
    Router.go("deck-detail");
  },

  renderDetail() {
    const deck = State.decks.find((d) => d.id === State.currentDeckId);
    if (!deck) return;
    const cards = State.cards.filter((c) => c.deckId === deck.id);
    const due = SpacedRepetition.dueCards(deck.id).length;

    document.getElementById("deck-meta-row").innerHTML = `
      <span><strong>${cards.length}</strong> cards</span>
      <span><strong>${due}</strong> due today</span>
      <span>Last studied: ${deck.lastStudied ? new Date(deck.lastStudied).toLocaleDateString() : "Never"}</span>
    `;

    const list = document.getElementById("cards-list");
    const empty = document.getElementById("cards-empty");
    list.innerHTML = "";
    empty.hidden = cards.length !== 0;

    cards.forEach((card) => {
      const row = document.createElement("div");
      row.className = "card-row";
      const tags = (card.tags || []).map((t) => `<span class="tag-pill">${Utils.escapeHtml(t)}</span>`).join("");
      row.innerHTML = `
        <div class="card-row-content">
          <div class="card-row-front">${Utils.escapeHtml(card.front)}</div>
          <div class="card-row-back">${Utils.escapeHtml(card.back)}</div>
          <div class="card-row-tags">${tags}</div>
        </div>
        <div class="card-row-actions">
          <button class="icon-btn" data-edit-card="${card.id}" aria-label="Edit card">
            <svg viewBox="0 0 24 24" style="fill:currentColor;stroke:none;"><path d="M3 17.25V21h3.75L17.8 9.94l-3.75-3.75zm17.7-10.2a1 1 0 000-1.42l-2.34-2.34a1 1 0 00-1.42 0l-1.83 1.83 3.75 3.75z"/></svg>
          </button>
          <button class="icon-btn" data-del-card="${card.id}" aria-label="Delete card">
            <svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>
          </button>
        </div>
      `;
      list.appendChild(row);
    });

    list.querySelectorAll("[data-edit-card]").forEach((btn) =>
      btn.addEventListener("click", () => Flashcards.openEditDialog(btn.dataset.editCard))
    );
    list.querySelectorAll("[data-del-card]").forEach((btn) =>
      btn.addEventListener("click", async () => {
        const ok = await Utils.confirm("Delete flashcard?", "This flashcard will be permanently removed.");
        if (ok) {
          await Store.deleteCard(btn.dataset.delCard);
          Decks.renderDetail();
          Dashboard.render();
        }
      })
    );
  },

  async archiveToggle(deckId) {
    const deck = State.decks.find((d) => d.id === deckId);
    if (!deck) return;
    deck.archived = !deck.archived;
    await Store.saveDeck(deck);
    Utils.toast(deck.archived ? "Deck archived" : "Deck restored", "success");
    Decks.render();
  },

  async remove(deckId) {
    const deck = State.decks.find((d) => d.id === deckId);
    if (!deck) return;
    const ok = await Utils.confirm("Delete deck?", `"${deck.name}" and all its flashcards will be permanently deleted.`);
    if (!ok) return;
    await Store.deleteDeck(deckId);
    Utils.toast("Deck deleted", "success");
    Router.go("decks");
    Dashboard.render();
  },

  async duplicate(deckId) {
    const deck = State.decks.find((d) => d.id === deckId);
    const copy = { ...deck, id: uid(), name: deck.name + " (Copy)", createdAt: Date.now(), lastStudied: null };
    State.decks.push(copy);
    await Store.saveDeck(copy);
    const cards = State.cards.filter((c) => c.deckId === deckId);
    for (const c of cards) {
      const cCopy = { ...c, id: uid(), deckId: copy.id };
      State.cards.push(cCopy);
      await Store.saveCard(cCopy);
    }
    Decks.render();
  },
};

/* =========================================================
   FLASHCARDS
========================================================= */
const Flashcards = {
  editingId: null,
  pendingImage: null,

  openNewDialog() {
    Flashcards.editingId = null;
    Flashcards.pendingImage = null;
    document.getElementById("card-dialog-title").textContent = "New Flashcard";
    document.getElementById("card-front-input").value = "";
    document.getElementById("card-back-input").value = "";
    document.getElementById("card-hint-input").value = "";
    document.getElementById("card-tags-input").value = "";
    document.getElementById("card-image-preview").hidden = true;
    document.getElementById("card-image-preview").innerHTML = "";
    document.getElementById("dialog-card").showModal();
    setTimeout(() => document.getElementById("card-front-input").focus(), 50);
  },

  openEditDialog(cardId) {
    const card = State.cards.find((c) => c.id === cardId);
    if (!card) return;
    Flashcards.editingId = cardId;
    Flashcards.pendingImage = card.image || null;
    document.getElementById("card-dialog-title").textContent = "Edit Flashcard";
    document.getElementById("card-front-input").value = card.front;
    document.getElementById("card-back-input").value = card.back;
    document.getElementById("card-hint-input").value = card.hint || "";
    document.getElementById("card-tags-input").value = (card.tags || []).join(", ");
    const preview = document.getElementById("card-image-preview");
    if (card.image) {
      preview.hidden = false;
      preview.innerHTML = `<img src="${card.image}" alt="" />`;
    } else {
      preview.hidden = true;
      preview.innerHTML = "";
    }
    document.getElementById("dialog-card").showModal();
  },

  handleImageFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      Flashcards.pendingImage = reader.result;
      const preview = document.getElementById("card-image-preview");
      preview.hidden = false;
      preview.innerHTML = `<img src="${reader.result}" alt="" />`;
    };
    reader.readAsDataURL(file);
  },

  async saveFromDialog() {
    const front = document.getElementById("card-front-input").value.trim();
    const back = document.getElementById("card-back-input").value.trim();
    if (!front || !back || !State.currentDeckId) return;
    const hint = document.getElementById("card-hint-input").value.trim();
    const tags = document.getElementById("card-tags-input").value
      .split(",").map((t) => t.trim()).filter(Boolean);

    if (Flashcards.editingId) {
      const card = State.cards.find((c) => c.id === Flashcards.editingId);
      Object.assign(card, { front, back, hint, tags, image: Flashcards.pendingImage });
      await Store.saveCard(card);
      Utils.toast("Flashcard updated", "success");
    } else {
      const card = {
        id: uid(), deckId: State.currentDeckId, front, back, hint, tags,
        image: Flashcards.pendingImage, notes: "", difficulty: "new",
        favorite: false, bookmark: false,
        createdAt: Date.now(), lastReviewed: null, nextReview: Date.now(),
        reviewCount: 0, correctCount: 0, incorrectCount: 0,
        easeFactor: 2.5, intervalDays: 0,
      };
      State.cards.push(card);
      await Store.saveCard(card);
      Utils.toast("Flashcard added", "success");
      Achievements.unlock("first_card");
    }
    document.getElementById("dialog-card").close();
    Decks.renderDetail();
    Dashboard.render();
  },

  async addCardsToCurrentDeck(rawCards) {
    if (!State.currentDeckId) { Utils.toast("Open a deck first.", "error"); return 0; }
    let count = 0;
    for (const c of rawCards) {
      const front = String(c.front || "").trim();
      const back = String(c.back || "").trim();
      if (!front || !back) continue;
      const tags = Array.isArray(c.tags) ? c.tags : (c.tags ? String(c.tags).split("|").map((t) => t.trim()).filter(Boolean) : []);
      const card = {
        id: uid(), deckId: State.currentDeckId, front, back,
        hint: c.hint || "", tags, image: null, notes: "", difficulty: "new",
        favorite: false, bookmark: false, createdAt: Date.now(), lastReviewed: null,
        nextReview: Date.now(), reviewCount: 0, correctCount: 0, incorrectCount: 0,
        easeFactor: 2.5, intervalDays: 0,
      };
      State.cards.push(card);
      await Store.saveCard(card);
      count++;
    }
    if (count > 0) Achievements.unlock("first_card");
    Decks.renderDetail();
    Dashboard.render();
    return count;
  },

  parseJsonFile(text) {
    const data = JSON.parse(text);
    return data.cards || (Array.isArray(data) ? data : []);
  },

  parseCsvFile(text) {
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length === 0) return [];
    const parseCsvLine = (line) => {
      const result = [];
      let cur = "", inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') { inQuotes = !inQuotes; }
        else if (ch === "," && !inQuotes) { result.push(cur); cur = ""; }
        else cur += ch;
      }
      result.push(cur);
      return result;
    };
    const header = parseCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
    const looksLikeHeader = header.includes("front") && header.includes("back");
    const out = [];
    const startIdx = looksLikeHeader ? 1 : 0;
    for (let i = startIdx; i < lines.length; i++) {
      const cols = parseCsvLine(lines[i]);
      if (looksLikeHeader) {
        const obj = {};
        header.forEach((h, idx) => (obj[h] = (cols[idx] || "").trim()));
        out.push(obj);
      } else {
        out.push({ front: (cols[0] || "").trim(), back: (cols[1] || "").trim(), hint: (cols[2] || "").trim(), tags: cols[3] || "" });
      }
    }
    return out;
  },

  async importJsonIntoCurrentDeck(file) {
    try {
      const text = await file.text();
      const rawCards = Flashcards.parseJsonFile(text);
      const count = await Flashcards.addCardsToCurrentDeck(rawCards);
      if (count > 0) Utils.toast(`Imported ${count} flashcard${count === 1 ? "" : "s"} from JSON`, "success");
      else Utils.toast("No valid flashcards found in file.", "error");
    } catch (err) {
      console.error(err);
      Utils.toast("Import failed: could not parse JSON file.", "error");
    }
  },

  async importCsvIntoCurrentDeck(file) {
    try {
      const text = await file.text();
      const rawCards = Flashcards.parseCsvFile(text);
      const count = await Flashcards.addCardsToCurrentDeck(rawCards);
      if (count > 0) Utils.toast(`Imported ${count} flashcard${count === 1 ? "" : "s"} from CSV`, "success");
      else Utils.toast("No valid flashcards found in file.", "error");
    } catch (err) {
      console.error(err);
      Utils.toast("Import failed: could not parse CSV file.", "error");
    }
  },
};

/* =========================================================
   ADD-CARD CHOICE (Single / Bulk / JSON / CSV)
========================================================= */
const AddCardChoice = {
  open() {
    if (!State.currentDeckId) { Utils.toast("Open a deck first.", "error"); return; }
    document.getElementById("dialog-add-choice").showModal();
  },
  close() {
    document.getElementById("dialog-add-choice").close();
  },
};

/* =========================================================
   BULK IMPORT
========================================================= */
const BulkImport = {
  DELIM: "||",
  lastValid: [],

  open() {
    document.getElementById("bulk-import-textarea").value = "";
    BulkImport.lastValid = [];
    BulkImport.updatePreview();
    document.getElementById("dialog-bulk-import").showModal();
    setTimeout(() => document.getElementById("bulk-import-textarea").focus(), 50);
  },

  // Parses raw textarea content into { valid: [{front, back}], errors: [rawLine] }
  parse(text) {
    const lines = text.split(/\r?\n/);
    const valid = [];
    const errors = [];

    lines.forEach((rawLine) => {
      const line = rawLine.trim();
      if (line.length === 0) return; // skip empty lines automatically

      const idx = line.indexOf(BulkImport.DELIM);
      if (idx === -1) {
        errors.push(rawLine.trim());
        return;
      }

      let front = line.slice(0, idx).trim();
      let back = line.slice(idx + BulkImport.DELIM.length).trim();

      // Never allow the delimiter to leak into the saved text
      front = front.split(BulkImport.DELIM).join("").trim();
      back = back.split(BulkImport.DELIM).join("").trim();

      if (!front || !back) {
        errors.push(rawLine.trim());
        return;
      }

      valid.push({ front, back });
    });

    return { valid, errors };
  },

  updatePreview() {
    const text = document.getElementById("bulk-import-textarea").value;
    const hasContent = text.trim().length > 0;
    const { valid, errors } = BulkImport.parse(text);
    BulkImport.lastValid = valid;

    document.getElementById("bulk-import-summary").hidden = !hasContent;
    document.getElementById("bulk-valid-count").textContent = valid.length;
    document.getElementById("bulk-invalid-count").textContent = errors.length;

    const previewSection = document.getElementById("bulk-preview-section");
    const previewList = document.getElementById("bulk-preview-list");
    previewSection.hidden = valid.length === 0;
    previewList.innerHTML = valid.map((c) => `
      <div class="bulk-preview-row">
        <span class="bulk-front">${Utils.escapeHtml(c.front)}</span>
        <span class="bulk-arrow">&rarr;</span>
        <span class="bulk-back">${Utils.escapeHtml(c.back)}</span>
      </div>
    `).join("");

    const errorsSection = document.getElementById("bulk-errors-section");
    const errorsList = document.getElementById("bulk-errors-list");
    errorsSection.hidden = errors.length === 0;
    errorsList.innerHTML = errors.map((line) => `
      <div class="bulk-error-row">${Utils.escapeHtml(line || "(blank)")}</div>
    `).join("");
  },

  async save() {
    const valid = BulkImport.lastValid;
    if (valid.length === 0) {
      Utils.toast('No valid cards to import. Use the format Front || Back.', "error");
      return;
    }
    const count = await Flashcards.addCardsToCurrentDeck(valid);
    Utils.toast(`Added ${count} flashcard${count === 1 ? "" : "s"}`, "success");
    document.getElementById("dialog-bulk-import").close();
  },
};

/* =========================================================
   SPACED REPETITION
========================================================= */
const SpacedRepetition = {
  RATING_DAYS: { again: 1, hard: 3, good: 7, easy: 15 },

  dueCards(deckId = null) {
    const now = Date.now();
    return State.cards.filter((c) => (!deckId || c.deckId === deckId) && (c.nextReview || 0) <= now);
  },

  weakCards(deckId = null) {
    return State.cards.filter((c) => {
      if (deckId && c.deckId !== deckId) return false;
      const attempts = (c.correctCount || 0) + (c.incorrectCount || 0);
      if (attempts === 0) return false;
      return c.correctCount / attempts < 0.6;
    });
  },

  schedule(card, rating) {
    const days = SpacedRepetition.RATING_DAYS[rating];
    let ease = card.easeFactor || 2.5;

    if (rating === "again") {
      ease = Math.max(1.3, ease - 0.2);
      card.intervalDays = 1;
      card.incorrectCount = (card.incorrectCount || 0) + 1;
    } else {
      if (rating === "hard") ease = Math.max(1.3, ease - 0.15);
      if (rating === "easy") ease += 0.15;
      const prevInterval = card.intervalDays || 0;
      card.intervalDays = Math.max(days, Math.round(prevInterval * ease) || days);
      card.correctCount = (card.correctCount || 0) + 1;
    }

    card.easeFactor = ease;
    card.reviewCount = (card.reviewCount || 0) + 1;
    card.lastReviewed = Date.now();
    card.nextReview = Date.now() + card.intervalDays * 24 * 60 * 60 * 1000;

    const attempts = card.correctCount + card.incorrectCount;
    const accuracy = attempts > 0 ? card.correctCount / attempts : 1;
    card.difficulty = accuracy < 0.6 ? "hard" : accuracy < 0.85 ? "medium" : "easy";

    return card;
  },
};

/* =========================================================
   STUDY ENGINE
========================================================= */
const Study = {
  showSetup() {
    document.getElementById("study-setup").hidden = false;
    document.getElementById("study-session").hidden = true;
    document.getElementById("study-complete").hidden = true;
    Study.populateDeckSelect();
  },

  populateDeckSelect() {
    const select = document.getElementById("study-deck-select");
    select.innerHTML = `<option value="">All Decks</option>` +
      State.decks.filter((d) => !d.archived).map((d) => `<option value="${d.id}">${Utils.escapeHtml(d.name)}</option>`).join("");
    if (State.currentDeckId) select.value = State.currentDeckId;
  },

  activeFilter: "due",

  setFilter(filter) {
    Study.activeFilter = filter;
    document.querySelectorAll("#study-filter-grid .filter-tile").forEach((t) =>
      t.classList.toggle("active", t.dataset.studyFilter === filter)
    );
  },

  buildQueue() {
    const deckId = document.getElementById("study-deck-select").value || null;
    let pool;
    if (Study.activeFilter === "due") pool = SpacedRepetition.dueCards(deckId);
    else if (Study.activeFilter === "weak") pool = SpacedRepetition.weakCards(deckId);
    else if (Study.activeFilter === "favorites") pool = State.cards.filter((c) => (!deckId || c.deckId === deckId) && c.favorite);
    else pool = State.cards.filter((c) => !deckId || c.deckId === deckId);
    return Utils.shuffle(pool);
  },

  start() {
    const queue = Study.buildQueue();
    if (queue.length === 0) {
      Utils.toast("No cards available for this filter.", "error");
      return;
    }
    State.studySession = {
      queue, index: 0, startedAt: Date.now(),
      deckId: document.getElementById("study-deck-select").value || null,
      reviewed: 0,
    };
    document.getElementById("study-setup").hidden = true;
    document.getElementById("study-complete").hidden = true;
    document.getElementById("study-session").hidden = false;
    Study.renderCard();
  },

  renderCard() {
    const s = State.studySession;
    const card = s.queue[s.index];
    const flashcard = document.getElementById("flashcard");
    flashcard.classList.remove("flipped");
    document.getElementById("rating-row").hidden = true;
    document.getElementById("tap-to-reveal").hidden = false;

    document.getElementById("card-front-text").textContent = card.front;
    document.getElementById("card-back-text").textContent = card.back;

    const hintBtn = document.getElementById("btn-show-hint");
    const hintText = document.getElementById("card-hint-text");
    hintText.hidden = true;
    hintText.textContent = card.hint || "";
    hintBtn.hidden = !card.hint;

    document.getElementById("study-counter").textContent = `${s.index + 1} / ${s.queue.length}`;
    document.getElementById("study-progress-fill").style.width = `${Math.round((s.index / s.queue.length) * 100)}%`;
  },

  reveal() {
    document.getElementById("flashcard").classList.add("flipped");
    document.getElementById("rating-row").hidden = false;
    document.getElementById("tap-to-reveal").hidden = true;
  },

  async rate(rating) {
    const s = State.studySession;
    const card = s.queue[s.index];
    SpacedRepetition.schedule(card, rating);
    await Store.saveCard(card);

    const correct = rating !== "again";
    await Study.logReview(card, rating, correct);

    s.reviewed++;
    s.index++;

    if (s.index >= s.queue.length) {
      Study.finish();
    } else {
      Study.renderCard();
    }
  },

  async logReview(card, rating, correct) {
    const review = { id: uid(), cardId: card.id, deckId: card.deckId, rating, ts: Date.now(), correct };
    await Store.saveReview(review);

    const key = todayKey();
    const daily = Store.ensureDaily(key);
    daily.studied++;
    daily.total++;
    if (correct) daily.correct++;

    const xpGain = correct ? 10 : 3;
    daily.xp += xpGain;
    State.profile.xp += xpGain;

    const deck = State.decks.find((d) => d.id === card.deckId);
    if (deck) deck.lastStudied = Date.now();

    await Store.saveDailyStat(key);
    await Store.saveProfile();
    if (deck) await Store.saveDeck(deck);

    Store.recomputeStreak();
    Achievements.checkAll();
  },

  finish() {
    const s = State.studySession;
    const timeMs = Date.now() - s.startedAt;
    State.profile.totalStudyTimeMs += timeMs;
    const key = todayKey();
    const daily = Store.ensureDaily(key);
    daily.timeMs += timeMs;
    Store.saveDailyStat(key);
    Store.saveProfile();

    const goalMet = daily.studied >= (State.settings.dailyGoal || 20);
    if (goalMet && !daily.goalBonusGiven) {
      daily.goalBonusGiven = true;
      State.profile.xp += 100;
      Store.saveDailyStat(key);
      Store.saveProfile();
      Utils.toast("Daily goal reached! +100 XP", "success");
      Utils.confetti();
    }

    document.getElementById("study-session").hidden = true;
    document.getElementById("study-complete").hidden = false;
    document.getElementById("study-complete-summary").textContent =
      `You reviewed ${s.reviewed} card${s.reviewed === 1 ? "" : "s"} in ${Utils.formatMinutes(timeMs)}.`;

    Dashboard.render();
  },

  exit() {
    Router.go("dashboard");
  },
};

/* =========================================================
   QUIZ ENGINE
========================================================= */
const Quiz = {
  showSetup() {
    document.getElementById("quiz-setup").hidden = false;
    document.getElementById("quiz-session").hidden = true;
    document.getElementById("quiz-complete").hidden = true;
    Quiz.populateDeckSelect();
  },

  populateDeckSelect() {
    const select = document.getElementById("quiz-deck-select");
    select.innerHTML = `<option value="">All Decks</option>` +
      State.decks.filter((d) => !d.archived).map((d) => `<option value="${d.id}">${Utils.escapeHtml(d.name)}</option>`).join("");
  },

  mode: "quiz",

  setMode(mode) {
    Quiz.mode = mode;
    document.querySelectorAll("#quiz-mode-select .segmented-btn").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
  },

  buildQuestions(deckId, count) {
    let pool = State.cards.filter((c) => !deckId || c.deckId === deckId);
    pool = Utils.shuffle(pool).slice(0, count);
    const allCards = State.cards.filter((c) => !deckId || c.deckId === deckId);

    return pool.map((card) => {
      const types = ["mcq", "truefalse", "typing"];
      const type = types[Math.floor(Math.random() * types.length)];

      if (type === "mcq" && allCards.length >= 4) {
        const distractors = Utils.shuffle(allCards.filter((c) => c.id !== card.id)).slice(0, 3).map((c) => c.back);
        const options = Utils.shuffle([card.back, ...distractors]);
        return { type: "mcq", card, question: card.front, options, answer: card.back };
      }
      if (type === "truefalse") {
        const isTrue = Math.random() > 0.5;
        const shown = isTrue ? card.back : Utils.shuffle(allCards.filter((c) => c.id !== card.id))[0]?.back || card.back;
        return { type: "truefalse", card, question: `${card.front} — Answer: "${shown}"`, answer: isTrue ? "True" : "False", options: ["True", "False"] };
      }
      return { type: "typing", card, question: card.front, answer: card.back };
    });
  },

  start() {
    const deckId = document.getElementById("quiz-deck-select").value || null;
    const count = parseInt(document.getElementById("quiz-length-select").value, 10);
    const questions = Quiz.buildQuestions(deckId, count);
    if (questions.length === 0) {
      Utils.toast("No cards available to build a quiz.", "error");
      return;
    }
    State.quizSession = {
      questions, index: 0, score: 0, mistakes: [], mode: Quiz.mode,
      startedAt: Date.now(), deckId, seconds: 0,
    };
    document.getElementById("quiz-setup").hidden = true;
    document.getElementById("quiz-complete").hidden = true;
    document.getElementById("quiz-session").hidden = false;

    if (Quiz.mode === "exam") {
      State.quizSession.timerId = setInterval(Quiz.tickTimer, 1000);
    }
    Quiz.renderQuestion();
  },

  tickTimer() {
    const s = State.quizSession;
    if (!s) return;
    s.seconds++;
    const remaining = Math.max(0, s.questions.length * 30 - s.seconds);
    const m = Math.floor(remaining / 60), sec = remaining % 60;
    document.getElementById("quiz-timer").textContent = `${m}:${sec.toString().padStart(2, "0")}`;
    if (remaining <= 0) Quiz.finish();
  },

  renderQuestion() {
    const s = State.quizSession;
    const q = s.questions[s.index];
    document.getElementById("quiz-progress-fill").style.width = `${Math.round((s.index / s.questions.length) * 100)}%`;
    if (Quiz.mode !== "exam") document.getElementById("quiz-timer").textContent = "";

    const typeLabels = { mcq: "Multiple Choice", truefalse: "True or False", typing: "Typing Answer" };
    document.getElementById("quiz-type-label").textContent = typeLabels[q.type];
    document.getElementById("quiz-question-text").textContent = q.question;

    const answersEl = document.getElementById("quiz-answers");
    const textInput = document.getElementById("quiz-text-input");
    document.getElementById("btn-quiz-next").hidden = true;

    if (q.type === "typing") {
      answersEl.innerHTML = "";
      textInput.hidden = false;
      textInput.value = "";
      textInput.disabled = false;
      setTimeout(() => textInput.focus(), 30);
    } else {
      textInput.hidden = true;
      answersEl.innerHTML = "";
      q.options.forEach((opt) => {
        const btn = document.createElement("button");
        btn.className = "quiz-answer-btn";
        btn.textContent = opt;
        btn.addEventListener("click", () => Quiz.answer(opt, btn));
        answersEl.appendChild(btn);
      });
    }
  },

  answer(given, btnEl) {
    const s = State.quizSession;
    const q = s.questions[s.index];
    const correct = given.trim().toLowerCase() === q.answer.trim().toLowerCase();

    if (Quiz.mode !== "exam") {
      document.querySelectorAll(".quiz-answer-btn").forEach((b) => {
        b.disabled = true;
        if (b.textContent === q.answer) b.classList.add("correct");
        else if (b === btnEl) b.classList.add("incorrect");
      });
    }

    if (correct) s.score++;
    else s.mistakes.push(q);

    Study.logReview ? null : null; // no-op guard
    Quiz.recordAnswerStats(correct);

    if (Quiz.mode === "exam") {
      s.index++;
      if (s.index >= s.questions.length) Quiz.finish();
      else Quiz.renderQuestion();
    } else {
      document.getElementById("btn-quiz-next").hidden = false;
    }
  },

  submitTyping() {
    const s = State.quizSession;
    const q = s.questions[s.index];
    const val = document.getElementById("quiz-text-input").value;
    const correct = val.trim().toLowerCase() === q.answer.trim().toLowerCase();
    document.getElementById("quiz-text-input").disabled = true;
    if (correct) s.score++;
    else s.mistakes.push(q);
    Quiz.recordAnswerStats(correct);

    if (Quiz.mode === "exam") {
      s.index++;
      if (s.index >= s.questions.length) Quiz.finish();
      else Quiz.renderQuestion();
    } else {
      document.getElementById("btn-quiz-next").hidden = false;
    }
  },

  recordAnswerStats(correct) {
    const key = todayKey();
    const daily = Store.ensureDaily(key);
    daily.total++;
    if (correct) { daily.correct++; State.profile.xp += 10; daily.xp += 10; }
    Store.saveDailyStat(key);
    Store.saveProfile();
  },

  next() {
    const s = State.quizSession;
    s.index++;
    if (s.index >= s.questions.length) Quiz.finish();
    else Quiz.renderQuestion();
  },

  finish() {
    const s = State.quizSession;
    if (s.timerId) clearInterval(s.timerId);
    document.getElementById("quiz-session").hidden = true;
    document.getElementById("quiz-complete").hidden = false;

    const pct = Math.round((s.score / s.questions.length) * 100);
    document.getElementById("quiz-result-title").textContent = Quiz.mode === "exam" ? "Exam Complete" : "Quiz Complete";
    document.getElementById("quiz-result-summary").textContent =
      `Score: ${pct}% (${s.score}/${s.questions.length})` + (Quiz.mode === "exam" ? ` — ${pct >= 70 ? "Pass" : "Fail"}` : "");

    document.getElementById("quiz-result-stats").innerHTML = `
      <div class="stat-card"><span class="stat-label">Correct</span><span class="stat-value">${s.score}</span></div>
      <div class="stat-card"><span class="stat-label">Incorrect</span><span class="stat-value">${s.mistakes.length}</span></div>
      <div class="stat-card"><span class="stat-label">Time Taken</span><span class="stat-value">${Utils.formatMinutes(Date.now() - s.startedAt)}</span></div>
      <div class="stat-card"><span class="stat-label">Accuracy</span><span class="stat-value">${pct}%</span></div>
    `;

    const mistakesEl = document.getElementById("quiz-mistakes-review");
    mistakesEl.innerHTML = s.mistakes.length
      ? `<h3 class="small muted" style="margin: 14px 0 8px;">Review Mistakes</h3>` + s.mistakes.map((m) => `
        <div class="card-row">
          <div class="card-row-content">
            <div class="card-row-front">${Utils.escapeHtml(m.question)}</div>
            <div class="card-row-back">Correct answer: ${Utils.escapeHtml(m.answer)}</div>
          </div>
        </div>`).join("")
      : "";

    const daily = Store.ensureDaily(todayKey());
    daily.quizzes = (daily.quizzes || 0) + 1;
    if (pct === 100) { State.profile.xp += 50; Utils.confetti(); Achievements.unlock("perfect_quiz"); }
    Store.saveDailyStat(todayKey());
    Store.saveProfile();

    Achievements.checkAll();
    Dashboard.render();
  },

  exit() {
    if (State.quizSession && State.quizSession.timerId) clearInterval(State.quizSession.timerId);
    Router.go("dashboard");
  },
};

/* =========================================================
   STATISTICS
========================================================= */
const Statistics = {
  render() {
    Statistics.renderSummary();
    Statistics.drawReviewsChart();
    Statistics.drawRatingsChart();
    Statistics.drawAccuracyChart();
    Dashboard.renderHeatmap(document.getElementById("heatmap-full"), 24);
  },

  last14Days() {
    const days = [];
    for (let i = 13; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      days.push(todayKey(d));
    }
    return days;
  },

  renderSummary() {
    const totalReviews = State.reviews.length;
    const correct = State.reviews.filter((r) => r.correct).length;
    const avgAccuracy = totalReviews ? Math.round((correct / totalReviews) * 100) : 0;
    const totalTime = Object.values(State.dailyStats).reduce((s, d) => s + (d.timeMs || 0), 0);
    const mastered = State.cards.filter((c) => c.difficulty === "easy" && c.reviewCount > 2).length;

    let bestDay = null, bestCount = 0;
    Object.values(State.dailyStats).forEach((d) => {
      if (d.studied > bestCount) { bestCount = d.studied; bestDay = d.date; }
    });

    const deckReviewCounts = {};
    State.reviews.forEach((r) => { deckReviewCounts[r.deckId] = (deckReviewCounts[r.deckId] || 0) + 1; });
    let mostReviewedDeck = "—";
    let max = 0;
    Object.entries(deckReviewCounts).forEach(([deckId, count]) => {
      if (count > max) { max = count; const d = State.decks.find((x) => x.id === deckId); mostReviewedDeck = d ? d.name : "—"; }
    });

    document.getElementById("stats-summary-grid").innerHTML = `
      <div class="stat-card"><span class="stat-label">Total Reviews</span><span class="stat-value">${totalReviews}</span></div>
      <div class="stat-card"><span class="stat-label">Avg Accuracy</span><span class="stat-value">${avgAccuracy}%</span></div>
      <div class="stat-card"><span class="stat-label">Total Study Time</span><span class="stat-value">${Utils.formatMinutes(totalTime)}</span></div>
      <div class="stat-card"><span class="stat-label">Cards Mastered</span><span class="stat-value">${mastered}</span></div>
      <div class="stat-card"><span class="stat-label">Current Streak</span><span class="stat-value">${State.profile.streak}</span></div>
      <div class="stat-card"><span class="stat-label">Longest Streak</span><span class="stat-value">${State.profile.longestStreak}</span></div>
      <div class="stat-card"><span class="stat-label">Best Day</span><span class="stat-value" style="font-size:1rem;">${bestDay || "—"}</span></div>
      <div class="stat-card"><span class="stat-label">Most Reviewed Deck</span><span class="stat-value" style="font-size:1rem;">${Utils.escapeHtml(mostReviewedDeck)}</span></div>
    `;
  },

  drawReviewsChart() {
    const canvas = document.getElementById("chart-reviews");
    const ctx = canvas.getContext("2d");
    const cssWidth = canvas.clientWidth || 500;
    canvas.width = cssWidth; canvas.height = 220;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const days = Statistics.last14Days();
    const values = days.map((k) => (State.dailyStats[k] ? State.dailyStats[k].studied : 0));
    const max = Math.max(...values, 5);

    const padding = 30;
    const w = canvas.width - padding * 2;
    const h = canvas.height - padding * 2;
    const stepX = w / (values.length - 1 || 1);

    const textColor = getComputedStyle(document.body).getPropertyValue("--text-muted") || "#94A3B8";
    ctx.strokeStyle = textColor;
    ctx.globalAlpha = 0.2;
    ctx.beginPath();
    ctx.moveTo(padding, canvas.height - padding);
    ctx.lineTo(canvas.width - padding, canvas.height - padding);
    ctx.stroke();
    ctx.globalAlpha = 1;

    const grad = ctx.createLinearGradient(0, 0, 0, canvas.height);
    grad.addColorStop(0, "rgba(37,99,235,0.35)");
    grad.addColorStop(1, "rgba(37,99,235,0)");

    ctx.beginPath();
    values.forEach((v, i) => {
      const x = padding + i * stepX;
      const y = canvas.height - padding - (v / max) * h;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.lineTo(padding + (values.length - 1) * stepX, canvas.height - padding);
    ctx.lineTo(padding, canvas.height - padding);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.beginPath();
    ctx.strokeStyle = ACCENTS.blue;
    ctx.lineWidth = 2.5;
    values.forEach((v, i) => {
      const x = padding + i * stepX;
      const y = canvas.height - padding - (v / max) * h;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();

    values.forEach((v, i) => {
      const x = padding + i * stepX;
      const y = canvas.height - padding - (v / max) * h;
      ctx.beginPath();
      ctx.fillStyle = ACCENTS.cyan;
      ctx.arc(x, y, 3, 0, Math.PI * 2);
      ctx.fill();
    });
  },

  drawRatingsChart() {
    const canvas = document.getElementById("chart-ratings");
    const ctx = canvas.getContext("2d");
    const cssWidth = canvas.clientWidth || 300;
    canvas.width = cssWidth; canvas.height = 220;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const counts = { again: 0, hard: 0, good: 0, easy: 0 };
    State.reviews.forEach((r) => { if (counts[r.rating] !== undefined) counts[r.rating]++; });
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const colors = { again: ACCENTS.red, hard: ACCENTS.amber, good: ACCENTS.blue, easy: ACCENTS.green };

    const cx = canvas.width / 2, cy = canvas.height / 2 - 10, r = Math.min(cx, cy) - 20;
    if (total === 0) {
      ctx.fillStyle = getComputedStyle(document.body).getPropertyValue("--text-muted");
      ctx.textAlign = "center";
      ctx.fillText("No review data yet", cx, cy);
      return;
    }
    let start = -Math.PI / 2;
    Object.entries(counts).forEach(([key, val]) => {
      const angle = (val / total) * Math.PI * 2;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, r, start, start + angle);
      ctx.closePath();
      ctx.fillStyle = colors[key];
      ctx.fill();
      start += angle;
    });

    let legendY = canvas.height - 18;
    let legendX = 14;
    ctx.font = "11px sans-serif";
    Object.entries(counts).forEach(([key, val]) => {
      ctx.fillStyle = colors[key];
      ctx.fillRect(legendX, legendY - 8, 8, 8);
      ctx.fillStyle = getComputedStyle(document.body).getPropertyValue("--text");
      ctx.textAlign = "left";
      ctx.fillText(`${key} (${val})`, legendX + 12, legendY);
      legendX += ctx.measureText(`${key} (${val})`).width + 30;
    });
  },

  drawAccuracyChart() {
    const canvas = document.getElementById("chart-accuracy");
    const ctx = canvas.getContext("2d");
    const cssWidth = canvas.clientWidth || 300;
    canvas.width = cssWidth; canvas.height = 220;
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const decks = State.decks.slice(0, 6);
    if (decks.length === 0) return;

    const padding = 30;
    const w = canvas.width - padding * 2;
    const h = canvas.height - padding * 2;
    const barWidth = w / decks.length / 1.6;
    const gap = (w / decks.length) - barWidth;

    decks.forEach((deck, i) => {
      const cards = State.cards.filter((c) => c.deckId === deck.id);
      const correct = cards.reduce((s, c) => s + (c.correctCount || 0), 0);
      const attempts = cards.reduce((s, c) => s + (c.correctCount || 0) + (c.incorrectCount || 0), 0);
      const acc = attempts > 0 ? correct / attempts : 0;
      const barH = acc * h;
      const x = padding + i * (barWidth + gap) + gap / 2;
      const y = canvas.height - padding - barH;

      ctx.fillStyle = deck.color || ACCENTS.blue;
      ctx.beginPath();
      ctx.roundRect(x, y, barWidth, barH, 4);
      ctx.fill();

      ctx.fillStyle = getComputedStyle(document.body).getPropertyValue("--text-muted");
      ctx.font = "10px sans-serif";
      ctx.textAlign = "center";
      const label = deck.name.length > 8 ? deck.name.slice(0, 7) + "…" : deck.name;
      ctx.fillText(label, x + barWidth / 2, canvas.height - padding + 14);
    });
  },
};

/* =========================================================
   ACHIEVEMENTS
========================================================= */
const Achievements = {
  definitions: [
    { id: "first_card", name: "First Card Created", desc: "Create your first flashcard.", check: () => State.cards.length >= 1 },
    { id: "first_deck", name: "First Deck", desc: "Create your first deck.", check: () => State.decks.length >= 1 },
    { id: "first_session", name: "First Study Session", desc: "Complete your first study session.", check: () => State.reviews.length >= 1 },
    { id: "streak_7", name: "7-Day Streak", desc: "Study 7 days in a row.", check: () => State.profile.longestStreak >= 7 },
    { id: "streak_30", name: "30-Day Streak", desc: "Study 30 days in a row.", check: () => State.profile.longestStreak >= 30 },
    { id: "reviews_100", name: "100 Reviews", desc: "Complete 100 flashcard reviews.", check: () => State.reviews.length >= 100 },
    { id: "reviews_500", name: "500 Reviews", desc: "Complete 500 flashcard reviews.", check: () => State.reviews.length >= 500 },
    { id: "reviews_1000", name: "1000 Reviews", desc: "Complete 1000 flashcard reviews.", check: () => State.reviews.length >= 1000 },
    { id: "perfect_quiz", name: "Perfect Quiz", desc: "Score 100% on a quiz.", check: () => State.profile.unlockedAchievements.includes("perfect_quiz") },
    { id: "night_owl", name: "Night Owl", desc: "Study after 11 PM.", check: () => new Date().getHours() >= 23 && State.reviews.length > 0 },
    { id: "early_bird", name: "Early Bird", desc: "Study before 7 AM.", check: () => new Date().getHours() < 7 && State.reviews.length > 0 },
    { id: "flashcard_master", name: "Flashcard Master", desc: "Create 100 flashcards.", check: () => State.cards.length >= 100 },
  ],

  checkAll() {
    let anyNew = false;
    Achievements.definitions.forEach((def) => {
      if (!State.profile.unlockedAchievements.includes(def.id) && def.check()) {
        Achievements.unlock(def.id, false);
        anyNew = true;
      }
    });
    if (anyNew) Store.saveProfile();
    if (State.route === "achievements") Achievements.render();
  },

  unlock(id, save = true) {
    if (State.profile.unlockedAchievements.includes(id)) return;
    State.profile.unlockedAchievements.push(id);
    const def = Achievements.definitions.find((d) => d.id === id);
    if (def) {
      Utils.toast(`Achievement unlocked: ${def.name}`, "success");
      Utils.confetti();
    }
    if (save) Store.saveProfile();
  },

  render() {
    const grid = document.getElementById("achievements-grid");
    grid.innerHTML = "";
    Achievements.definitions.forEach((def) => {
      const unlocked = State.profile.unlockedAchievements.includes(def.id);
      const el = document.createElement("div");
      el.className = `achievement-card ${unlocked ? "unlocked" : ""}`;
      el.innerHTML = `
        <div class="achievement-badge">
          <svg viewBox="0 0 24 24"><path d="M12 2l2.4 5.5L20 8l-4.4 3.9L17 18l-5-3.2L7 18l1.4-6.1L4 8l5.6-.5z"/></svg>
        </div>
        <div class="achievement-name">${Utils.escapeHtml(def.name)}</div>
        <div class="achievement-desc">${Utils.escapeHtml(def.desc)}</div>
      `;
      grid.appendChild(el);
    });
  },
};

/* =========================================================
   CALENDAR
========================================================= */
const Calendar = {
  render() {
    const year = State.calendarYear, month = State.calendarMonth;
    const monthNames = ["January","February","March","April","May","June","July","August","September","October","November","December"];
    document.getElementById("cal-month-label").textContent = `${monthNames[month]} ${year}`;

    const grid = document.getElementById("calendar-grid");
    grid.innerHTML = "";
    ["S","M","T","W","T","F","S"].forEach((d) => {
      const el = document.createElement("div");
      el.className = "cal-dow";
      el.textContent = d;
      grid.appendChild(el);
    });

    const firstDay = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const todayStr = todayKey();

    for (let i = 0; i < firstDay; i++) {
      const el = document.createElement("div");
      el.className = "cal-cell empty";
      grid.appendChild(el);
    }
    for (let day = 1; day <= daysInMonth; day++) {
      const d = new Date(year, month, day);
      const key = todayKey(d);
      const stat = State.dailyStats[key];
      const el = document.createElement("div");
      el.className = "cal-cell" + (stat && stat.studied > 0 ? " has-activity" : "") + (key === todayStr ? " today" : "");
      el.textContent = day;
      el.addEventListener("click", () => Calendar.showDay(key, stat));
      grid.appendChild(el);
    }
  },

  showDay(key, stat) {
    const el = document.getElementById("calendar-day-detail");
    if (!stat || stat.studied === 0) {
      el.textContent = `No study activity on ${key}.`;
      return;
    }
    el.innerHTML = `On <strong>${key}</strong>: ${stat.studied} cards studied, ${Utils.formatMinutes(stat.timeMs)} study time, ${stat.quizzes || 0} quiz(zes) taken, +${stat.xp || 0} XP earned.`;
  },

  prevMonth() {
    State.calendarMonth--;
    if (State.calendarMonth < 0) { State.calendarMonth = 11; State.calendarYear--; }
    Calendar.render();
  },
  nextMonth() {
    State.calendarMonth++;
    if (State.calendarMonth > 11) { State.calendarMonth = 0; State.calendarYear++; }
    Calendar.render();
  },
};

/* =========================================================
   SEARCH
========================================================= */
const Search = {
  filter: "all",

  reset() {
    document.getElementById("global-search-input").value = "";
    document.getElementById("search-results").innerHTML = "";
    document.getElementById("search-empty").hidden = false;
  },

  run(term) {
    const resultsEl = document.getElementById("search-results");
    const emptyEl = document.getElementById("search-empty");
    if (!term) {
      resultsEl.innerHTML = "";
      emptyEl.hidden = false;
      return;
    }
    emptyEl.hidden = true;
    const t = term.toLowerCase();
    let results = State.cards.filter((c) =>
      c.front.toLowerCase().includes(t) ||
      c.back.toLowerCase().includes(t) ||
      (c.tags || []).some((tag) => tag.toLowerCase().includes(t)) ||
      (c.notes || "").toLowerCase().includes(t)
    );

    if (Search.filter === "favorite") results = results.filter((c) => c.favorite);
    else if (Search.filter === "due") results = results.filter((c) => (c.nextReview || 0) <= Date.now());
    else if (Search.filter === "weak") results = results.filter((c) => c.difficulty === "hard");
    else if (Search.filter === "mastered") results = results.filter((c) => c.difficulty === "easy" && c.reviewCount > 2);

    resultsEl.innerHTML = "";
    if (results.length === 0) {
      resultsEl.innerHTML = `<p class="muted">No results found.</p>`;
      return;
    }
    results.forEach((card) => {
      const deck = State.decks.find((d) => d.id === card.deckId);
      const row = document.createElement("div");
      row.className = "card-row";
      row.innerHTML = `
        <div class="card-row-content">
          <div class="card-row-front">${Utils.escapeHtml(card.front)}</div>
          <div class="card-row-back">${Utils.escapeHtml(card.back)} &middot; ${deck ? Utils.escapeHtml(deck.name) : ""}</div>
        </div>
      `;
      row.addEventListener("click", () => { if (deck) Decks.openDetail(deck.id); });
      resultsEl.appendChild(row);
    });
  },
};

/* =========================================================
   SETTINGS
========================================================= */
const Settings = {
  apply() {
    document.documentElement.setAttribute("data-theme", Settings.resolveTheme());
    document.documentElement.style.setProperty("--font-scale", (State.settings.fontSize || 100) / 100);
    document.body.dataset.reducedMotion = String(!!State.settings.reducedMotion);

    const accentHex = ACCENTS[State.settings.accent] || ACCENTS.blue;
    document.documentElement.style.setProperty("--accent", accentHex);
  },

  resolveTheme() {
    if (State.settings.theme === "system") {
      return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    }
    return State.settings.theme;
  },

  setTheme(theme) {
    State.settings.theme = theme;
    Settings.apply();
    Store.saveSettings();
    Settings.renderControls();
  },

  toggleQuick() {
    const current = Settings.resolveTheme();
    Settings.setTheme(current === "dark" ? "light" : "dark");
  },

  setAccent(accent) {
    State.settings.accent = accent;
    Settings.apply();
    Store.saveSettings();
    Settings.renderControls();
    Dashboard.render();
  },

  renderControls() {
    document.querySelectorAll("#settings-theme .segmented-btn").forEach((b) =>
      b.classList.toggle("active", b.dataset.theme === State.settings.theme)
    );
    document.querySelectorAll("#accent-swatches .swatch").forEach((b) =>
      b.classList.toggle("selected", b.dataset.accent === State.settings.accent)
    );
    document.getElementById("settings-font-size").value = State.settings.fontSize;
    document.getElementById("settings-reduced-motion").checked = !!State.settings.reducedMotion;
    document.getElementById("settings-daily-goal").value = State.settings.dailyGoal;
    document.getElementById("settings-anim-speed").value = State.settings.animSpeed;
    document.getElementById("settings-sound").checked = !!State.settings.sound;
    document.getElementById("settings-reminders").checked = !!State.settings.reminders;
  },
};

/* =========================================================
   BACKUP / IMPORT / EXPORT
========================================================= */
const Backup = {
  render() {
    const select = document.getElementById("export-deck-select");
    select.innerHTML = `<option value="">All Decks</option>` +
      State.decks.map((d) => `<option value="${d.id}">${Utils.escapeHtml(d.name)}</option>`).join("");
  },

  downloadFile(filename, content, mime = "application/json") {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
  },

  backupNow() {
    const payload = {
      version: 1, exportedAt: Date.now(),
      decks: State.decks, cards: State.cards, reviews: State.reviews,
      dailyStats: State.dailyStats, profile: State.profile, settings: State.settings,
    };
    Backup.downloadFile(`hapart-backup-${todayKey()}.json`, JSON.stringify(payload, null, 2));
    Utils.toast("Backup downloaded", "success");
  },

  async restoreFromFile(file) {
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      if (!data.decks || !data.cards) throw new Error("Invalid backup file structure.");

      const ok = await Utils.confirm("Restore backup?", "This will replace all current data with the backup contents.");
      if (!ok) return;

      await DB.clearAll();
      State.decks = data.decks || [];
      State.cards = data.cards || [];
      State.reviews = data.reviews || [];
      State.dailyStats = data.dailyStats || {};
      Object.assign(State.profile, data.profile || {});
      Object.assign(State.settings, data.settings || {});

      for (const d of State.decks) await DB.put("decks", d);
      for (const c of State.cards) await DB.put("cards", c);
      for (const r of State.reviews) await DB.put("reviews", r);
      for (const key of Object.keys(State.dailyStats)) await DB.put("dailyStats", State.dailyStats[key]);
      await Store.saveProfile();
      await Store.saveSettings();

      Store.recomputeStreak();
      Settings.apply();
      Utils.toast("Backup restored successfully", "success");
      Router.go("dashboard");
    } catch (err) {
      console.error(err);
      Utils.toast("Failed to restore backup: invalid file.", "error");
    }
  },

  exportJson() {
    const deckId = document.getElementById("export-deck-select").value;
    const decks = deckId ? State.decks.filter((d) => d.id === deckId) : State.decks;
    const deckIds = new Set(decks.map((d) => d.id));
    const cards = State.cards.filter((c) => deckIds.has(c.deckId));
    Backup.downloadFile(`hapart-export-${todayKey()}.json`, JSON.stringify({ decks, cards }, null, 2));
    Utils.toast("Exported as JSON", "success");
  },

  exportCsv() {
    const deckId = document.getElementById("export-deck-select").value;
    const cards = deckId ? State.cards.filter((c) => c.deckId === deckId) : State.cards;
    const rows = [["front", "back", "hint", "tags", "deck"]];
    cards.forEach((c) => {
      const deck = State.decks.find((d) => d.id === c.deckId);
      rows.push([c.front, c.back, c.hint || "", (c.tags || []).join("|"), deck ? deck.name : ""]);
    });
    const csv = rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n");
    Backup.downloadFile(`hapart-export-${todayKey()}.csv`, csv, "text/csv");
    Utils.toast("Exported as CSV", "success");
  },

  async importFile(file) {
    try {
      const text = await file.text();
      let importedCards = [];
      let deckName = file.name.replace(/\.(json|csv)$/i, "");

      if (file.name.endsWith(".json")) {
        const data = JSON.parse(text);
        importedCards = data.cards || (Array.isArray(data) ? data : []);
      } else {
        const lines = text.split(/\r?\n/).filter(Boolean);
        const parseCsvLine = (line) => {
          const result = [];
          let cur = "", inQuotes = false;
          for (let i = 0; i < line.length; i++) {
            const ch = line[i];
            if (ch === '"') { inQuotes = !inQuotes; }
            else if (ch === "," && !inQuotes) { result.push(cur); cur = ""; }
            else cur += ch;
          }
          result.push(cur);
          return result;
        };
        const header = parseCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
        for (let i = 1; i < lines.length; i++) {
          const cols = parseCsvLine(lines[i]);
          const obj = {};
          header.forEach((h, idx) => (obj[h] = cols[idx]));
          if (obj.front && obj.back) importedCards.push(obj);
        }
      }

      const validCards = importedCards.filter((c) => c && c.front && c.back);
      if (validCards.length === 0) {
        Utils.toast("No valid flashcards found in file.", "error");
        return;
      }

      const deck = {
        id: uid(), name: `Imported: ${deckName}`, description: "Imported deck",
        color: ACCENTS.blue, favorite: false, archived: false, pinned: false,
        createdAt: Date.now(), lastStudied: null,
      };
      State.decks.push(deck);
      await Store.saveDeck(deck);

      for (const c of validCards) {
        const tags = Array.isArray(c.tags) ? c.tags : (c.tags ? String(c.tags).split("|").filter(Boolean) : []);
        const card = {
          id: uid(), deckId: deck.id, front: String(c.front), back: String(c.back),
          hint: c.hint || "", tags, image: null, notes: "", difficulty: "new",
          favorite: false, bookmark: false, createdAt: Date.now(), lastReviewed: null,
          nextReview: Date.now(), reviewCount: 0, correctCount: 0, incorrectCount: 0,
          easeFactor: 2.5, intervalDays: 0,
        };
        State.cards.push(card);
        await Store.saveCard(card);
      }

      Utils.toast(`Imported ${validCards.length} flashcards into "${deck.name}"`, "success");
      Backup.render();
      Dashboard.render();
    } catch (err) {
      console.error(err);
      Utils.toast("Import failed: could not parse file.", "error");
    }
  },

  async resetStats() {
    const ok = await Utils.confirm("Reset statistics?", "All review history, XP, streaks, and achievements will be cleared. Decks and cards stay intact.");
    if (!ok) return;
    State.reviews = [];
    State.dailyStats = {};
    State.profile = { xp: 0, level: 1, streak: 0, longestStreak: 0, lastStudyDate: null, totalStudyTimeMs: 0, unlockedAchievements: [] };
    State.cards.forEach((c) => {
      c.reviewCount = 0; c.correctCount = 0; c.incorrectCount = 0;
      c.nextReview = Date.now(); c.easeFactor = 2.5; c.intervalDays = 0; c.difficulty = "new";
    });
    await DB.clear("reviews");
    await DB.clear("dailyStats");
    await Store.saveProfile();
    for (const c of State.cards) await Store.saveCard(c);
    Utils.toast("Statistics have been reset.", "success");
    Dashboard.render();
  },

  async resetApp() {
    const ok = await Utils.confirm("Reset entire application?", "This will permanently delete all decks, cards, statistics, and settings. This cannot be undone.");
    if (!ok) return;
    await DB.clearAll();
    try { localStorage.removeItem(LS.KEY); } catch (e) {}
    location.reload();
  },
};

/* =========================================================
   PRODUCTIVITY: POMODORO
========================================================= */
const Pomodoro = {
  start() {
    if (State.pomodoro.running) return;
    State.pomodoro.running = true;
    State.pomodoro.timerId = setInterval(() => {
      State.pomodoro.remaining--;
      if (State.pomodoro.remaining <= 0) {
        Pomodoro.stop();
        Utils.toast("Pomodoro session complete! Take a break.", "success");
        State.pomodoro.remaining = 25 * 60;
      }
      Pomodoro.tick();
    }, 1000);
  },
  stop() {
    clearInterval(State.pomodoro.timerId);
    State.pomodoro.running = false;
  },
  reset() {
    Pomodoro.stop();
    State.pomodoro.remaining = 25 * 60;
    Pomodoro.tick();
  },
  tick() {
    const m = Math.floor(State.pomodoro.remaining / 60);
    const s = State.pomodoro.remaining % 60;
    const el = document.getElementById("pomodoro-display");
    if (el) el.textContent = `${m}:${s.toString().padStart(2, "0")}`;
  },
};

/* =========================================================
   EVENT LISTENERS
========================================================= */
const Events = {
  bindAll() {
    // Navigation
    document.querySelectorAll(".nav-item, .bottom-nav-item").forEach((btn) => {
      btn.addEventListener("click", () => Router.go(btn.dataset.route));
    });
    document.querySelectorAll("[data-route-action]").forEach((btn) => {
      btn.addEventListener("click", () => Router.go(btn.dataset.routeAction));
    });
    document.getElementById("bottom-nav-fab").addEventListener("click", () => Router.go("study"));

    // Theme toggles
    document.getElementById("theme-toggle").addEventListener("click", Settings.toggleQuick);
    document.getElementById("theme-toggle-mobile").addEventListener("click", Settings.toggleQuick);

    // Dashboard quick actions
    document.getElementById("btn-continue-studying").addEventListener("click", () => Router.go("study"));
    document.querySelectorAll('[data-action="new-deck"]').forEach((b) => b.addEventListener("click", () => Decks.openNewDialog()));
    document.querySelectorAll('[data-action="new-card"]').forEach((b) =>
      b.addEventListener("click", () => {
        if (State.decks.length === 0) { Utils.toast("Create a deck first.", "error"); return; }
        if (!State.currentDeckId) State.currentDeckId = State.decks[0].id;
        AddCardChoice.open();
      })
    );

    // Decks view
    document.getElementById("btn-new-deck").addEventListener("click", () => Decks.openNewDialog());
    document.getElementById("deck-search-input").addEventListener("input", Utils.debounce((e) => {
      Decks.searchTerm = e.target.value; Decks.render();
    }, 200));
    document.getElementById("deck-sort").addEventListener("change", (e) => { Decks.currentSort = e.target.value; Decks.render(); });
    document.querySelectorAll("#deck-filter .segmented-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("#deck-filter .segmented-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        Decks.currentFilter = btn.dataset.filter;
        Decks.render();
      });
    });

    // Deck dialog
    document.getElementById("form-deck").addEventListener("submit", (e) => { e.preventDefault(); Decks.saveFromDialog(); });
    document.getElementById("btn-cancel-deck").addEventListener("click", () => document.getElementById("dialog-deck").close());
    document.querySelectorAll("#deck-color-swatches .swatch").forEach((sw) => {
      sw.addEventListener("click", () => { Decks.selectedColor = sw.dataset.color; Decks.markColorSwatch(); });
    });

    // Deck detail
    document.getElementById("btn-new-card").addEventListener("click", () => AddCardChoice.open());
    document.getElementById("btn-new-card-empty").addEventListener("click", () => AddCardChoice.open());
    document.getElementById("btn-study-this-deck").addEventListener("click", () => {
      Router.go("study");
      setTimeout(() => { document.getElementById("study-deck-select").value = State.currentDeckId; }, 30);
    });
    document.getElementById("btn-edit-deck").addEventListener("click", () => {
      const deck = State.decks.find((d) => d.id === State.currentDeckId);
      if (deck) Decks.openEditDialog(deck);
    });
    document.getElementById("btn-duplicate-deck").addEventListener("click", async () => {
      await Decks.duplicate(State.currentDeckId);
      Utils.toast("Deck duplicated", "success");
      Router.go("decks");
    });
    document.getElementById("btn-archive-deck").addEventListener("click", () => Decks.archiveToggle(State.currentDeckId));
    document.getElementById("btn-delete-deck").addEventListener("click", () => Decks.remove(State.currentDeckId));

    // Card dialog
    document.getElementById("form-card").addEventListener("submit", (e) => { e.preventDefault(); Flashcards.saveFromDialog(); });
    document.getElementById("btn-cancel-card").addEventListener("click", () => document.getElementById("dialog-card").close());
    document.getElementById("btn-pick-image").addEventListener("click", () => document.getElementById("card-image-input").click());
    document.getElementById("card-image-input").addEventListener("change", (e) => Flashcards.handleImageFile(e.target.files[0]));

    // Add-card choice sheet
    document.getElementById("choice-single-card").addEventListener("click", () => {
      AddCardChoice.close();
      Flashcards.openNewDialog();
    });
    document.getElementById("choice-bulk-import").addEventListener("click", () => {
      AddCardChoice.close();
      BulkImport.open();
    });
    document.getElementById("choice-import-json").addEventListener("click", () => {
      AddCardChoice.close();
      document.getElementById("card-import-json-input").click();
    });
    document.getElementById("choice-import-csv").addEventListener("click", () => {
      AddCardChoice.close();
      document.getElementById("card-import-csv-input").click();
    });
    document.getElementById("btn-cancel-add-choice").addEventListener("click", () => AddCardChoice.close());
    document.getElementById("card-import-json-input").addEventListener("change", (e) => {
      if (e.target.files[0]) Flashcards.importJsonIntoCurrentDeck(e.target.files[0]);
      e.target.value = "";
    });
    document.getElementById("card-import-csv-input").addEventListener("change", (e) => {
      if (e.target.files[0]) Flashcards.importCsvIntoCurrentDeck(e.target.files[0]);
      e.target.value = "";
    });

    // Bulk import dialog
    document.getElementById("bulk-import-textarea").addEventListener("input", () => BulkImport.updatePreview());
    document.getElementById("btn-save-bulk-import").addEventListener("click", () => BulkImport.save());
    document.getElementById("btn-cancel-bulk-import").addEventListener("click", () => document.getElementById("dialog-bulk-import").close());

    // Study
    document.querySelectorAll("#study-filter-grid .filter-tile").forEach((btn) =>
      btn.addEventListener("click", () => Study.setFilter(btn.dataset.studyFilter))
    );
    document.getElementById("btn-start-study").addEventListener("click", () => Study.start());
    document.getElementById("btn-exit-study").addEventListener("click", () => Study.exit());
    const flashcard = document.getElementById("flashcard");
    flashcard.addEventListener("click", () => {
      if (!flashcard.classList.contains("flipped")) Study.reveal();
    });
    flashcard.addEventListener("keydown", (e) => {
      if (e.code === "Space" || e.code === "Enter") { e.preventDefault(); if (!flashcard.classList.contains("flipped")) Study.reveal(); }
    });
    document.getElementById("btn-show-hint").addEventListener("click", (e) => {
      e.stopPropagation();
      document.getElementById("card-hint-text").hidden = false;
    });
    document.querySelectorAll(".rating-btn").forEach((btn) =>
      btn.addEventListener("click", () => Study.rate(btn.dataset.rating))
    );
    document.addEventListener("keydown", (e) => {
      if (State.route !== "study" || !State.studySession) return;
      if (document.getElementById("study-session").hidden) return;
      if (e.code === "Space") { e.preventDefault(); if (!document.getElementById("flashcard").classList.contains("flipped")) Study.reveal(); }
      if (e.key === "1") Study.rate("again");
      if (e.key === "2") Study.rate("hard");
      if (e.key === "3") Study.rate("good");
      if (e.key === "4") Study.rate("easy");
    });

    // Quiz
    document.querySelectorAll("#quiz-mode-select .segmented-btn").forEach((btn) =>
      btn.addEventListener("click", () => Quiz.setMode(btn.dataset.mode))
    );
    document.getElementById("btn-start-quiz").addEventListener("click", () => Quiz.start());
    document.getElementById("btn-exit-quiz").addEventListener("click", () => Quiz.exit());
    document.getElementById("btn-quiz-next").addEventListener("click", () => Quiz.next());
    document.getElementById("quiz-text-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") Quiz.submitTyping();
    });

    // Search
    document.getElementById("global-search-input").addEventListener("input", Utils.debounce((e) => Search.run(e.target.value.trim()), 200));
    document.querySelectorAll("#search-filters .segmented-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("#search-filters .segmented-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        Search.filter = btn.dataset.searchFilter;
        Search.run(document.getElementById("global-search-input").value.trim());
      });
    });

    // Calendar
    document.getElementById("cal-prev-month").addEventListener("click", () => Calendar.prevMonth());
    document.getElementById("cal-next-month").addEventListener("click", () => Calendar.nextMonth());

    // Backup / Import / Export
    document.getElementById("btn-backup-now").addEventListener("click", () => Backup.backupNow());
    document.getElementById("btn-restore-now").addEventListener("click", () => document.getElementById("restore-file-input").click());
    document.getElementById("restore-file-input").addEventListener("change", (e) => {
      if (e.target.files[0]) Backup.restoreFromFile(e.target.files[0]);
      e.target.value = "";
    });
    document.getElementById("btn-export-json").addEventListener("click", () => Backup.exportJson());
    document.getElementById("btn-export-csv").addEventListener("click", () => Backup.exportCsv());
    document.getElementById("btn-import-now").addEventListener("click", () => document.getElementById("import-file-input").click());
    document.getElementById("import-file-input").addEventListener("change", (e) => {
      if (e.target.files[0]) Backup.importFile(e.target.files[0]);
      e.target.value = "";
    });
    document.getElementById("btn-reset-stats").addEventListener("click", () => Backup.resetStats());
    document.getElementById("btn-reset-app").addEventListener("click", () => Backup.resetApp());

    // Settings
    document.querySelectorAll("#settings-theme .segmented-btn").forEach((btn) =>
      btn.addEventListener("click", () => Settings.setTheme(btn.dataset.theme))
    );
    document.querySelectorAll("#accent-swatches .swatch").forEach((btn) =>
      btn.addEventListener("click", () => Settings.setAccent(btn.dataset.accent))
    );
    document.getElementById("settings-font-size").addEventListener("input", (e) => {
      State.settings.fontSize = parseInt(e.target.value, 10);
      Settings.apply(); Store.saveSettings();
    });
    document.getElementById("settings-reduced-motion").addEventListener("change", (e) => {
      State.settings.reducedMotion = e.target.checked;
      Settings.apply(); Store.saveSettings();
    });
    document.getElementById("settings-daily-goal").addEventListener("change", (e) => {
      State.settings.dailyGoal = Math.max(1, parseInt(e.target.value, 10) || 20);
      Store.saveSettings(); Dashboard.render();
    });
    document.getElementById("settings-anim-speed").addEventListener("change", (e) => {
      State.settings.animSpeed = e.target.value; Store.saveSettings();
    });
    document.getElementById("settings-sound").addEventListener("change", (e) => {
      State.settings.sound = e.target.checked; Store.saveSettings();
    });
    document.getElementById("settings-reminders").addEventListener("change", (e) => {
      State.settings.reminders = e.target.checked; Store.saveSettings();
    });

    // Pomodoro / Focus
    document.getElementById("btn-pomodoro-start").addEventListener("click", () => Pomodoro.start());
    document.getElementById("btn-pomodoro-reset").addEventListener("click", () => Pomodoro.reset());
    document.getElementById("btn-focus-mode").addEventListener("click", () => {
      document.documentElement.requestFullscreen?.().catch(() => {});
      Router.go("study");
    });

    // Redraw canvas-based charts responsively on viewport/orientation changes
    window.addEventListener("resize", Utils.debounce(() => {
      if (State.route === "statistics") Statistics.render();
      if (State.route === "dashboard") Dashboard.drawRing(
        Math.min(100, Math.round(((State.dailyStats[todayKey()]?.studied || 0) / (State.settings.dailyGoal || 20)) * 100))
      );
    }, 200));

    // Global keyboard: quick nav via number keys ignored to avoid conflicts; Escape closes dialogs handled natively by <dialog>
  },
};
