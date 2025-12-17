const DEFAULT_SESSION_NAME = "last_session";
const SESSION_INDEX_KEY = "__session_index__"; // internal key to list sessions
const STORAGE = chrome.storage.sync;

const SETTINGS_KEY = "__restore_settings__";
const DEFAULT_SETTINGS = { batchSize: 8, delayMs: 200 };

let restore_toast_timer = null;

// --- UI helpers ---
function set_status(msg) {
  document.getElementById("status").textContent = msg;
}

function get_typed_session_name() {
  const v = document.getElementById("session_name").value.trim();
  return v || DEFAULT_SESSION_NAME;
}

function get_selected_session_name() {
  const sel = document.getElementById("session_select");
  return sel.value || DEFAULT_SESSION_NAME;
}

function format_dt(iso) {
  if (!iso) return "unknown";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

function show_toast(msg) {
  const el = document.getElementById("toast");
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
    // delayMs: clamp_int(s.delayMs ?? DEFAULT_SETTINGS.delayMs, 0, 2000),
    delayMs: clamp_int(s.delayMs ?? DEFAULT_SETTINGS.delayMs, 0, 60000),
  };
}

async function save_restore_settings(settings) {
  await STORAGE.set({ [SETTINGS_KEY]: settings });
}

async function render_restore_settings() {
  const s = await load_restore_settings();
  document.getElementById("batch_size").value = s.batchSize;
  document.getElementById("delay_ms").value = s.delayMs;
}

async function persist_settings_from_inputs() {
  const batchSize = clamp_int(document.getElementById("batch_size").value, 1, 25);
  // const delayMs = clamp_int(document.getElementById("delay_ms").value, 0, 2000);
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

async function populate_session_dropdown(select_name = null) {
  const sel = document.getElementById("session_select");
  const idx = await get_session_index();

  sel.innerHTML = "";

  const names = idx.length ? idx : [DEFAULT_SESSION_NAME];

  for (const name of names) {
    const opt = document.createElement("option");
    opt.value = name;
    opt.textContent = name;
    sel.appendChild(opt);
  }

  if (select_name && names.includes(select_name)) {
    sel.value = select_name;
  } else if (!sel.value) {
    sel.value = names[0];
  }
}

async function load_selected_payload() {
  const session_name = get_selected_session_name();
  const data = await STORAGE.get(session_name);
  return data[session_name];
}

async function save_session_payload(session_name, payload) {
  await STORAGE.set({ [session_name]: payload });
}

async function delete_url_at_index(session_name, index) {
  const data = await STORAGE.get(session_name);
  const payload = data[session_name];

  if (!payload?.urls?.length) return;
  if (index < 0 || index >= payload.urls.length) return;

  payload.urls.splice(index, 1);
  payload.saved_at = new Date().toISOString();

  await save_session_payload(session_name, payload);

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

  const pct = (typeof bytes_in_use === "number")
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

// --- main actions ---
async function save_session() {
  const session_name = get_typed_session_name();
  const tabs = await chrome.tabs.query({ currentWindow: true });

  const urls = tabs
    .map((t) => t.url)
    .filter((u) => typeof u === "string" && u.length > 0)
    .filter((u) => !u.startsWith("chrome://") && !u.startsWith("chrome-extension://"));

  const payload = {
    saved_at: new Date().toISOString(),
    urls,
  };

  await STORAGE.set({ [session_name]: payload });
  await add_to_session_index(session_name);
  await populate_session_dropdown(session_name);

  document.getElementById("session_select").value = session_name;
  render_urls(urls);
  set_status(`✅ Saved ${urls.length} tabs to "${session_name}" — ${format_dt(payload.saved_at)}`);

  await render_sync_panel();
}

async function restore_session({ new_window = false } = {}) {
  const session_name = get_selected_session_name();

  // ensure latest settings are persisted before restore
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

document.getElementById("session_select").addEventListener("change", () => {
  load_and_render_selected_session().catch((err) => set_status(`❌ Load failed: ${err.message}`));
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
document.getElementById("session_name").value = "";
(async () => {
  init_progress_port();
  await render_restore_settings();
  await render_sync_panel();
  await populate_session_dropdown();
  await load_and_render_selected_session();
})();
