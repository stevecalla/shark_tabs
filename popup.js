const DEFAULT_SESSION_NAME = "last_session";
const SESSION_INDEX_KEY = "__session_index__"; // internal key to list sessions
const STORAGE = chrome.storage.sync; // change to .local if you want local-only

// Chrome storage.sync quota is ~100KB total for many builds.
// (Exact limits can vary, but 102,400 bytes is the common baseline.)
const SYNC_QUOTA_BYTES_ESTIMATE = 102400;

// --- UI helpers ---
function set_status(msg) {
  document.getElementById("status").textContent = msg;
}

function render_urls(urls = []) {
  const container = document.getElementById("url_list");
  container.innerHTML = "";

  if (!urls.length) {
    container.innerHTML = "<i>No URLs saved</i>";
    return;
  }

  urls.forEach((url, i) => {
    const div = document.createElement("div");
    div.className = "url_item";
    div.title = url;
    div.textContent = `${i + 1}. ${url}`;
    container.appendChild(div);
  });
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

// --- session index helpers ---
async function get_session_index() {
  const data = await STORAGE.get(SESSION_INDEX_KEY);
  const arr = data[SESSION_INDEX_KEY];
  return Array.isArray(arr) ? arr : [];
}

async function set_session_index(names) {
  // de-dupe while preserving order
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
  // Put newest first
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

// --- Sync UX (explicit) ---
async function check_sync_enabled_explicit() {
  // Explicitly determine if sync is enabled by probing getBytesInUse.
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
      `How to enable: Chrome profile → Settings → Sync → turn on Sync (and/or “Extensions”)<br>` +
      `Tip: open <b>chrome://settings/syncSetup</b> manually.<br>` +
      (error ? `<span style="opacity:0.9">Reason: ${error}</span>` : "");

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

  // Also show count of sessions (nice UX)
  try {
    const idx = await get_session_index();
    const meta = document.getElementById("sync_meta");
    meta.innerHTML += `Sessions indexed: ${idx.length.toLocaleString()}`;
  } catch {
    // ignore
  }
}

async function try_open_sync_settings() {
  // Extensions often cannot directly open chrome://settings URLs.
  // We'll try, and if blocked, we show explicit instructions.
  const url = "chrome://settings/syncSetup";

  chrome.tabs.create({ url }, () => {
    if (chrome.runtime.lastError) {
      set_status(
        `⚠️ Chrome blocked opening settings automatically. Please open a new tab and paste: ${url}`
      );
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

  // Refresh sync panel (storage used may change)
  await render_sync_panel();
}

async function restore_session({ new_window = false } = {}) {
  const session_name = get_selected_session_name();

  const resp = await chrome.runtime.sendMessage({
    type: "restore_session",
    session_name,
    new_window,
  });

  if (!resp?.ok) {
    set_status(`⚠️ ${resp?.error || "Restore failed"}`);
    return;
  }

  set_status(`✅ Restored ${resp.count} tabs from "${session_name}"`);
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

  // Refresh sync panel (storage used may change)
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

document.getElementById("fix_sync").addEventListener("click", () =>
  try_open_sync_settings()
);

document.getElementById("refresh_sync").addEventListener("click", () =>
  render_sync_panel().catch((err) => set_status(`❌ Sync refresh failed: ${err.message}`))
);

document.getElementById("bmc_link").addEventListener("click", async (e) => {
  e.preventDefault();
  await chrome.tabs.create({ url: "https://buymeacoffee.com/stevecalla" });
});

// Init
document.getElementById("session_name").value = "";
(async () => {
  await render_sync_panel();
  await populate_session_dropdown();
  await load_and_render_selected_session();
})();
