// bg.js
// MV3 service worker. Restores tabs in throttled batches.
// Sends progress to popup via chrome.runtime.connect Port (reliable while popup is open).
// ALSO shows progress via the extension action badge (reliable even when popup closes).

const STORAGE = chrome.storage.sync;

// Track connected popup ports
const popup_ports = new Set();

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "popup") return;

  popup_ports.add(port);

  port.onDisconnect.addListener(() => {
    popup_ports.delete(port);
  });
});

function broadcast_progress(payload) {
  for (const port of popup_ports) {
    try {
      port.postMessage(payload);
    } catch (e) {
      // ignore
    }
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function is_openable_url(u) {
  return (
    typeof u === "string" &&
    u.length > 0 &&
    !u.startsWith("chrome://") &&
    !u.startsWith("chrome-extension://")
  );
}

// ----------------------
// Badge helpers (NEW)
// ----------------------
async function set_badge_text(text) {
  try {
    await chrome.action.setBadgeText({ text: String(text || "") });
  } catch (e) {
    // ignore
  }
}

async function set_badge_color() {
  try {
    // readable green. You can change later.
    await chrome.action.setBadgeBackgroundColor({ color: "#0a7f2e" });
  } catch (e) {
    // ignore
  }
}

async function clear_badge() {
  await set_badge_text("");
}

async function show_done_badge_then_clear() {
  try {
    await set_badge_text("✓");
    await sleep(2000);
  } catch (e) {
    // ignore
  } finally {
    await clear_badge();
  }
}

function pct_text(opened, total) {
  if (!total || total <= 0) return "";
  const pct = Math.max(0, Math.min(100, Math.round((opened / total) * 100)));
  return `${pct}%`;
}

async function restore_tabs_throttled({
  urls,
  windowId = null,
  batchSize = 8,
  delayMs = 200,
  activateFirst = true,
}) {
  batchSize = Math.max(1, Math.min(batchSize, 25));
  delayMs = Math.max(0, Math.min(delayMs, 60000));

  const safe_urls = (urls || []).filter(is_openable_url);
  const total = safe_urls.length;

  console.log(
    `🦈 restore_tabs_throttled: batchSize=${batchSize}, delayMs=${delayMs}, total=${total}`
  );

  let opened = 0;

  // Badge init
  await set_badge_color();
  await set_badge_text(total ? "0%" : ""); // if nothing to open, leave blank

  // initial progress
  broadcast_progress({ type: "restore_progress", opened, total });

  for (let i = 0; i < safe_urls.length; i += batchSize) {
    const batch = safe_urls.slice(i, i + batchSize);

    await Promise.all(
      batch.map((url, idx) =>
        chrome.tabs.create(
          windowId
            ? { windowId, url, active: activateFirst && opened === 0 && idx === 0 }
            : { url, active: activateFirst && opened === 0 && idx === 0 }
        )
      )
    );

    opened += batch.length;

    // progress update (popup + badge)
    broadcast_progress({ type: "restore_progress", opened, total });
    await set_badge_text(pct_text(opened, total));

    if (delayMs > 0 && i + batchSize < safe_urls.length) {
      await sleep(delayMs);
    }
  }

  broadcast_progress({ type: "restore_done", opened, total });

  // Badge done
  if (total > 0) {
    await show_done_badge_then_clear();
  } else {
    await clear_badge();
  }

  return opened;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (!msg || !msg.type) return;

      if (msg.type === "restore_session") {
        const { session_name, new_window, batchSize = 8, delayMs = 200 } = msg;

        const data = await STORAGE.get(session_name);
        const payload = data[session_name];

        if (!payload?.urls?.length) {
          sendResponse({ ok: false, error: `No session found for "${session_name}"` });
          return;
        }

        const urls = payload.urls;

        let opened = 0;

        if (new_window) {
          const safe_urls = (urls || []).filter(is_openable_url);

          if (!safe_urls.length) {
            sendResponse({ ok: false, error: `No openable URLs in "${session_name}"` });
            return;
          }

          // Create the new window with the FIRST url (avoids empty/newtab)
          const win = await chrome.windows.create({ url: safe_urls[0], focused: true });

          // Open the rest throttled
          const rest_opened = await restore_tabs_throttled({
            urls: safe_urls.slice(1),
            windowId: win.id,
            batchSize,
            delayMs,
            activateFirst: false, // first tab already active
          });

          opened = 1 + rest_opened; // ✅ include the first tab
        } else {
          opened = await restore_tabs_throttled({
            urls,
            windowId: null,
            batchSize,
            delayMs,
            activateFirst: true,
          });
        }

        sendResponse({
          ok: true,
          count: opened,
          total: urls.filter(is_openable_url).length,
          batchSize,
          delayMs,
        });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
      // if something explodes mid-restore, clear badge so it doesn't get stuck
      try {
        await clear_badge();
      } catch { }
    }
  })();

  return true;
});
