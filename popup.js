const DEFAULT_SESSION_NAME = "last_session";
const SESSION_INDEX_KEY = "__session_index__"; // internal key to list sessions
const STORAGE = chrome.storage.sync;

const SETTINGS_KEY = "__restore_settings__";
const DEFAULT_SETTINGS = { batchSize: 8, delayMs: 200 };

// ✅ remember the last dropdown selection (fallback if no window match)
const LAST_SELECTED_SESSION_KEY = "__last_selected_session__";

// ✅ fuzzy matching tuning
const FUZZY_MATCH_MIN_SCORE = 0.30; // lowered slightly because score is now recall-heavy
const FUZZY_MATCH_MAX_CANDIDATES = 50; // safety cap if you end up with tons of sessions

let restore_toast_timer = null;

// --- UI helpers ---
function set_status(msg) {
  document.getElementById("status").textContent = msg;
}

function set_session_name_input(value) {
  const el = document.getElementById("session_name");
  el.value = value || "";
}

function get_session_name_input() {
  return document.getElementById("session_name").value.trim();
}

function get_typed_session_name() {
  const v = get_session_name_input();
  return v || DEFAULT_SESSION_NAME;
}

function get_selected_session_name() {
  const sel = document.getElementById("session_select");
  return sel.value || DEFAULT_SESSION_NAME;
}

// Decide what key we save to (rename input wins if non-empty)
function get_effective_save_name() {
  const typed = get_session_name_input();
  return typed || get_selected_session_name() || DEFAULT_SESSION_NAME;
}

function format_dt(iso) {
  if (!iso) return "unknown";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

function show_toast(msg) {
  const el = document.getElementById("toast");
  if (!el) return;

  el.textContent = msg;
  el.style.display = "block";

  // auto-hide after idle
  if (restore_toast_timer) clearTimeout(restore_toast_timer);
  restore_toast_timer = setTimeout(() => {
    el.style.display = "none";
  }, 4000);
}

// --- restore settings ---
function clamp_int(v, min, max) {
  const n = Number.parseInt(String(v), 10);
  if (Number.isNaN(n)) return null;
  return Math.max(min, Math.min(max, n));
}

async function load_restore_settings() {
  const data = await STORAGE.get(SETTINGS_KEY);
  const s = data[SETTINGS_KEY] || {};
  return {
    batchSize: clamp_int(s.batchSize ?? DEFAULT_SETTINGS.batchSize, 1, 25),
    delayMs: clamp_int(s.delayMs ?? DEFAULT_SETTINGS.delayMs, 0, 60000),
  };
}

async function save_restore_settings(settings) {
  await STORAGE.set({ [SETTINGS_KEY]: settings });
}

async function render_restore_settings() {
  const s = await load_restore_settings();
  const bs = document.getElementById("batch_size");
  const dm = document.getElementById("delay_ms");
  if (bs) bs.value = s.batchSize;
  if (dm) dm.value = s.delayMs;
}

async function persist_settings_from_inputs() {
  const batchSize = clamp_int(document.getElementById("batch_size").value, 1, 25);
  const delayMs = clamp_int(document.getElementById("delay_ms").value, 0, 60000);

  const next = {
    batchSize: batchSize ?? DEFAULT_SETTINGS.batchSize,
    delayMs: delayMs ?? DEFAULT_SETTINGS.delayMs,
  };

  await save_restore_settings(next);
  return next;
}

// --- session index helpers ---
async function get_session_index() {
  const data = await STORAGE.get(SESSION_INDEX_KEY);
  const arr = data[SESSION_INDEX_KEY];
  return Array.isArray(arr) ? arr : [];
}

async function set_session_index(names) {
  const seen = new Set();
  const deduped = [];
  for (const n of names) {
    if (!n || seen.has(n)) continue;
    seen.add(n);
    deduped.push(n);
  }
  await STORAGE.set({ [SESSION_INDEX_KEY]: deduped });
  return deduped;
}

async function add_to_session_index(name) {
  const idx = await get_session_index();
  const next = [name, ...idx.filter((n) => n !== name)];
  return await set_session_index(next);
}

// ✅ shared URL filter so matching + saving use the same exclusions
function is_disallowed_url(u) {
  if (typeof u !== "string" || !u.length) return true;

  const s = u.trim();
  if (!s) return true;

  return (
    s.startsWith("chrome://") ||
    s.startsWith("chrome-extension://") ||
    s.startsWith("chrome-error://") ||
    s === "about:blank"
  );
}

function filter_urls_for_matching(urls = []) {
  return (Array.isArray(urls) ? urls : [])
    .filter((u) => typeof u === "string" && u.length > 0)
    .filter((u) => !is_disallowed_url(u));
}

/**
 * ✅ MINIMAL FIX: normalize legacy payload shapes.
 * Accepts:
 *  - { saved_at, urls: [...] }  (current)
 *  - { urls: [...] }           (older)
 *  - { tabs: [...] }           (older)
 *  - [...]                     (very old: array of urls)
 */
function normalize_payload(raw) {
  if (!raw) return null;

  // legacy: raw is an array of urls
  if (Array.isArray(raw)) {
    const urls = filter_urls_for_matching(raw);
    return {
      saved_at: null,
      urls,
      _normalized_from_legacy: true,
    };
  }

  // object shapes
  if (typeof raw === "object") {
    const urls_candidate = Array.isArray(raw.urls)
      ? raw.urls
      : Array.isArray(raw.tabs)
      ? raw.tabs
      : null;

    const urls = filter_urls_for_matching(urls_candidate || []);
    return {
      saved_at: typeof raw.saved_at === "string" ? raw.saved_at : null,
      urls,
      _normalized_from_legacy: !Array.isArray(raw.urls) || typeof raw.saved_at !== "string",
    };
  }

  return null;
}

// ✅ ensure DEFAULT_SESSION_NAME is indexed if it exists in storage (migration)
async function ensure_default_session_indexed_if_exists() {
  try {
    const idx = await get_session_index();
    if (idx.includes(DEFAULT_SESSION_NAME)) return;

    const data = await STORAGE.get(DEFAULT_SESSION_NAME);
    const raw = data[DEFAULT_SESSION_NAME];
    const payload = normalize_payload(raw);

    if (payload?.urls?.length) {
      await add_to_session_index(DEFAULT_SESSION_NAME);

      // optional: heal legacy shape so it matches your newer code expectations
      if (payload._normalized_from_legacy) {
        await STORAGE.set({
          [DEFAULT_SESSION_NAME]: {
            saved_at: payload.saved_at || new Date().toISOString(),
            urls: payload.urls,
          },
        });
      }
    }
  } catch {
    // ignore
  }
}

// ✅ persist/restore last selected session (fallback)
async function get_last_selected_session_name() {
  const data = await STORAGE.get(LAST_SELECTED_SESSION_KEY);
  const v = data[LAST_SELECTED_SESSION_KEY];
  return typeof v === "string" && v.trim().length ? v.trim() : null;
}

async function set_last_selected_session_name(name) {
  if (!name) return;
  await STORAGE.set({ [LAST_SELECTED_SESSION_KEY]: name });
}

async function populate_session_dropdown(select_name = null) {
  const sel = document.getElementById("session_select");
  const idx = await get_session_index();

  sel.innerHTML = "";

  // ✅ always include default session in dropdown options even if it wasn't indexed yet
  const names_base = idx.length ? idx : [];
  const names = [DEFAULT_SESSION_NAME, ...names_base.filter((n) => n !== DEFAULT_SESSION_NAME)];

  for (const name of names) {
    const opt = document.createElement("option");
    opt.value = name;
    opt.textContent = name;
    sel.appendChild(opt);
  }

  // select desired name if present
  if (select_name && names.includes(select_name)) {
    sel.value = select_name;
  } else if (!sel.value) {
    sel.value = names[0];
  }

  // ✅ keep input in sync with dropdown selection
  set_session_name_input(sel.value);
}

async function load_selected_payload() {
  const session_name = get_selected_session_name();
  const data = await STORAGE.get(session_name);
  const raw = data[session_name];
  const payload = normalize_payload(raw);

  // optional: heal legacy shape so delete/render paths always see payload.urls
  if (payload?.urls?.length && payload._normalized_from_legacy) {
    await STORAGE.set({
      [session_name]: {
        saved_at: payload.saved_at || new Date().toISOString(),
        urls: payload.urls,
      },
    });
  }

  return payload;
}

async function save_session_payload(session_name, payload) {
  await STORAGE.set({ [session_name]: payload });
}

async function delete_url_at_index(session_name, index) {
  const data = await STORAGE.get(session_name);
  const raw = data[session_name];
  const payload = normalize_payload(raw);

  if (!payload?.urls?.length) return;
  if (index < 0 || index >= payload.urls.length) return;

  payload.urls.splice(index, 1);
  payload.saved_at = new Date().toISOString();

  await save_session_payload(session_name, { saved_at: payload.saved_at, urls: payload.urls });

  render_urls(payload.urls);
  set_status(`🗑️ Removed 1 URL from "${session_name}" (${payload.urls.length} remaining)`);
}

// --- URL list (clickable + delete) ---
function render_urls(urls = []) {
  const container = document.getElementById("url_list");
  container.innerHTML = "";

  if (!urls.length) {
    container.innerHTML = "<i>No URLs saved</i>";
    return;
  }

  const session_name = get_selected_session_name();

  urls.forEach((url, i) => {
    const row = document.createElement("div");
    row.className = "url_row";

    const a = document.createElement("a");
    a.className = "url_link";
    a.href = "#";
    a.title = url;
    a.textContent = `${i + 1}. ${url}`;
    a.addEventListener("click", async (e) => {
      e.preventDefault();
      await chrome.tabs.create({ url });
    });

    const btn = document.createElement("button");
    btn.className = "url_del_btn";
    btn.textContent = "Delete";
    btn.title = "Remove this URL from the session";
    btn.addEventListener("click", async () => {
      await delete_url_at_index(session_name, i);
    });

    row.appendChild(a);
    row.appendChild(btn);
    container.appendChild(row);
  });
}

async function load_and_render_selected_session() {
  const session_name = get_selected_session_name();
  const payload = await load_selected_payload();

  if (payload?.urls?.length) {
    render_urls(payload.urls);
    set_status(`📌 Loaded "${session_name}" (${payload.urls.length} tabs) — saved: ${format_dt(payload.saved_at)}`);
  } else {
    render_urls([]);
    set_status(`📌 "${session_name}" has no saved tabs yet`);
  }
}

// --- Sync UX (explicit enabled/disabled) ---
const SYNC_QUOTA_BYTES_ESTIMATE = 102400;

async function check_sync_enabled_explicit() {
  return await new Promise((resolve) => {
    chrome.storage.sync.getBytesInUse(null, (bytes) => {
      if (chrome.runtime.lastError) {
        resolve({ enabled: false, bytes_in_use: null, error: chrome.runtime.lastError.message });
      } else {
        resolve({ enabled: true, bytes_in_use: bytes });
      }
    });
  });
}

function set_sync_ui({ enabled, bytes_in_use, error }) {
  const hint = document.getElementById("sync_hint");
  const meta = document.getElementById("sync_meta");
  const checked_at = new Date().toLocaleString();

  if (!enabled) {
    hint.textContent = "🔴 Sync disabled — sessions will NOT sync across devices";
    hint.style.color = "#b00020";
    meta.innerHTML =
      `Last checked: ${checked_at}<br>` +
      `Enable at <b>chrome://settings/syncSetup</b><br>` +
      (error ? `<span style="opacity:0.9">Reason: ${error}</span><br>` : "");
    return;
  }

  hint.textContent = "🟢 Sync enabled — sessions will sync across devices on this Google account";
  hint.style.color = "#0a7f2e";

  const pct =
    typeof bytes_in_use === "number"
      ? Math.min(100, Math.round((bytes_in_use / SYNC_QUOTA_BYTES_ESTIMATE) * 100))
      : null;

  meta.innerHTML =
    `Last checked: ${checked_at}<br>` +
    (typeof bytes_in_use === "number"
      ? `Sync storage used: ${bytes_in_use.toLocaleString()} bytes (~${pct}% of ~100KB)<br>`
      : `Sync storage used: unknown<br>`);
}

async function render_sync_panel() {
  const res = await check_sync_enabled_explicit();
  set_sync_ui(res);

  try {
    const idx = await get_session_index();
    const meta = document.getElementById("sync_meta");
    meta.innerHTML += `Sessions indexed: ${idx.length.toLocaleString()}`;
  } catch {
    // ignore
  }
}

function try_open_sync_settings() {
  const url = "chrome://settings/syncSetup";
  chrome.tabs.create({ url }, () => {
    if (chrome.runtime.lastError) {
      set_status(`⚠️ Chrome blocked opening settings automatically. Paste in a new tab: ${url}`);
    }
  });
}

// ✅ Get current window's URLs using the same filtering rules as save_session()
async function get_current_window_urls() {
  const tabs = await chrome.tabs.query({ currentWindow: true });
  const urls = tabs.map((t) => t.url);
  return filter_urls_for_matching(urls);
}

// ✅ normalize URLs slightly so matching is more forgiving
function normalize_url(u) {
  if (!u || typeof u !== "string") return null;
  const s = u.trim();
  if (!s) return null;

  // strip hash fragment + trailing slash
  let out = s;
  const hash_idx = out.indexOf("#");
  if (hash_idx >= 0) out = out.slice(0, hash_idx);
  if (out.endsWith("/")) out = out.slice(0, -1);

  return out;
}

function to_norm_set(urls = []) {
  const set = new Set();
  for (const u of filter_urls_for_matching(urls)) {
    const nu = normalize_url(u);
    if (nu) set.add(nu);
  }
  return set;
}

function set_intersection_size(a, b) {
  let n = 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const v of small) {
    if (big.has(v)) n++;
  }
  return n;
}

// ✅ similarity score (0..1): superset-friendly
function compute_similarity_score(saved_urls = [], current_urls = []) {
  const saved = to_norm_set(saved_urls);
  const current = to_norm_set(current_urls);

  if (!saved.size || !current.size) return 0;

  const inter = set_intersection_size(saved, current);
  if (!inter) return 0;

  const union = saved.size + current.size - inter;
  const jaccard = union ? inter / union : 0;

  // handles both subset directions
  const recall_saved = inter / saved.size;
  const recall_current = inter / current.size;
  const recall = Math.max(recall_saved, recall_current);

  return 0.70 * recall + 0.30 * jaccard;
}

// ✅ find best fuzzy match for current window
async function find_best_matching_session_for_current_window() {
  const current_urls = await get_current_window_urls();
  if (!current_urls.length) return { name: null, score: 0 };

  const idx = await get_session_index();

  // ✅ always include last_session as a candidate even if it isn't indexed yet
  const names_all = [DEFAULT_SESSION_NAME, ...idx.filter((n) => n !== DEFAULT_SESSION_NAME)];
  const names = names_all.slice(0, FUZZY_MATCH_MAX_CANDIDATES);

  let best_name = null;
  let best_score = 0;

  for (const name of names) {
    const data = await STORAGE.get(name);
    const raw = data[name];
    const payload = normalize_payload(raw);

    if (!payload?.urls?.length) continue;

    const score = compute_similarity_score(payload.urls, current_urls);

    if (score > best_score) {
      best_score = score;
      best_name = name;
    }
  }

  if (!best_name || best_score < FUZZY_MATCH_MIN_SCORE) {
    return { name: null, score: best_score };
  }

  return { name: best_name, score: best_score };
}

// --- main actions ---
async function save_session() {
  const session_name = get_effective_save_name();

  const tabs = await chrome.tabs.query({ currentWindow: true });

  const urls = tabs
    .map((t) => t.url)
    .filter((u) => typeof u === "string" && u.length > 0)
    .filter((u) => !is_disallowed_url(u));

  const payload = {
    saved_at: new Date().toISOString(),
    urls,
  };

  await STORAGE.set({ [session_name]: payload });
  await add_to_session_index(session_name);

  await populate_session_dropdown(session_name);
  document.getElementById("session_select").value = session_name;
  set_session_name_input(session_name);

  await set_last_selected_session_name(session_name);

  render_urls(urls);
  set_status(`✅ Saved ${urls.length} tabs to "${session_name}" — ${format_dt(payload.saved_at)}`);

  await render_sync_panel();
}

async function restore_session({ new_window = false } = {}) {
  const session_name = get_selected_session_name();

  const settings = await persist_settings_from_inputs();

  const resp = await chrome.runtime.sendMessage({
    type: "restore_session",
    session_name,
    new_window,
    batchSize: settings.batchSize,
    delayMs: settings.delayMs,
  });

  if (!resp?.ok) {
    set_status(`⚠️ ${resp?.error || "Restore failed"}`);
    return;
  }

  set_status(
    `✅ Restored ${resp.count}/${resp.total} tabs from "${session_name}" (batch=${resp.batchSize}, delay=${resp.delayMs}ms)`
  );
}

async function delete_selected_session() {
  const session_name = get_selected_session_name();

  if (session_name === DEFAULT_SESSION_NAME) {
    const ok = confirm(`Delete "${DEFAULT_SESSION_NAME}"? This is the default session.`);
    if (!ok) return;
  }

  await STORAGE.remove(session_name);

  const idx = await get_session_index();
  const next = idx.filter((n) => n !== session_name);
  await set_session_index(next);

  await populate_session_dropdown();
  await load_and_render_selected_session();

  const last = await get_last_selected_session_name();
  if (last === session_name) {
    await STORAGE.remove(LAST_SELECTED_SESSION_KEY);
  }

  set_status(`🗑️ Deleted session "${session_name}"`);
  await render_sync_panel();
}

// --- wire up UI ---
document.getElementById("save").addEventListener("click", () =>
  save_session().catch((err) => set_status(`❌ Save failed: ${err.message}`))
);

document.getElementById("restore").addEventListener("click", () =>
  restore_session({ new_window: false }).catch((err) => set_status(`❌ Restore failed: ${err.message}`))
);

document.getElementById("restore_new_window").addEventListener("click", () =>
  restore_session({ new_window: true }).catch((err) => set_status(`❌ Restore failed: ${err.message}`))
);

document.getElementById("session_select").addEventListener("change", async () => {
  set_session_name_input(get_selected_session_name());
  await set_last_selected_session_name(get_selected_session_name());
  await load_and_render_selected_session();
});

document.getElementById("delete_session").addEventListener("click", () =>
  delete_selected_session().catch((err) => set_status(`❌ Delete failed: ${err.message}`))
);

// Settings inputs: save as user changes them
document.getElementById("batch_size").addEventListener("change", () =>
  persist_settings_from_inputs().catch(() => {})
);
document.getElementById("delay_ms").addEventListener("change", () =>
  persist_settings_from_inputs().catch(() => {})
);

document.getElementById("fix_sync").addEventListener("click", () => try_open_sync_settings());

document.getElementById("refresh_sync").addEventListener("click", () =>
  render_sync_panel().catch((err) => set_status(`❌ Sync refresh failed: ${err.message}`))
);

document.getElementById("bmc_link").addEventListener("click", async (e) => {
  e.preventDefault();
  await chrome.tabs.create({ url: "https://buymeacoffee.com/stevecalla" });
});

// If the typed name matches an existing session, auto-select it in dropdown
document.getElementById("session_name").addEventListener("input", async () => {
  const typed = get_session_name_input();
  if (!typed) return;

  const idx = await get_session_index();
  if (idx.includes(typed) || typed === DEFAULT_SESSION_NAME) {
    document.getElementById("session_select").value = typed;
  }
});

// ---- Progress toast via Port (reliable while popup is open) ----
let progress_port = null;

function init_progress_port() {
  try {
    progress_port = chrome.runtime.connect({ name: "popup" });

    progress_port.onMessage.addListener((msg) => {
      if (!msg) return;

      if (msg.type === "restore_progress") {
        show_toast(`🦈 Restoring tabs: ${msg.opened} / ${msg.total}`);
      }

      if (msg.type === "restore_done") {
        show_toast(`✅ Restore complete: ${msg.opened} / ${msg.total}`);
      }
    });

    progress_port.onDisconnect.addListener(() => {
      progress_port = null;
    });
  } catch (e) {
    // ignore
  }
}

// Init
(async () => {
  init_progress_port();
  await render_restore_settings();
  await render_sync_panel();

  await ensure_default_session_indexed_if_exists();

  const best = await find_best_matching_session_for_current_window();
  const last_selected = await get_last_selected_session_name();

  const initial_select = best?.name || (last_selected ? last_selected : null) || DEFAULT_SESSION_NAME;

  await populate_session_dropdown(initial_select);

  // keep input explicit/reliable (even though populate already sets it)
  set_session_name_input(get_selected_session_name());

  await set_last_selected_session_name(get_selected_session_name());
  await load_and_render_selected_session();

  if (best?.name) {
    set_status(`🦈 Auto-selected "${best.name}" (closest match: ${Math.round(best.score * 100)}%)`);
  }
})();
