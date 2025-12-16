// Runs when you click the extension icon in the toolbar
chrome.action.onClicked.addListener(async () => {
  const tabs = await chrome.tabs.query({ currentWindow: true });

  console.table(
    tabs.map(t => ({
      id: t.id,
      title: t.title,
      url: t.url
    }))
  );
});
