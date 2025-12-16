// Service worker handles restore so the popup can close without killing the loop.
const STORAGE = chrome.storage.sync;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (!msg || !msg.type) return;

      if (msg.type === "restore_session") {
        const { session_name, new_window } = msg;

        const data = await STORAGE.get(session_name);
        const payload = data[session_name];

        if (!payload?.urls?.length) {
          sendResponse({ ok: false, error: `No session found for "${session_name}"` });
          return;
        }

        if (new_window) {
          const win = await chrome.windows.create({ url: payload.urls[0] });
          for (let i = 1; i < payload.urls.length; i++) {
            await chrome.tabs.create({ windowId: win.id, url: payload.urls[i] });
          }
        } else {
          // Restore into current window
          for (const url of payload.urls) {
            await chrome.tabs.create({ url });
          }
        }

        sendResponse({ ok: true, count: payload.urls.length });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();

  // Keep channel open for async
  return true;
});
