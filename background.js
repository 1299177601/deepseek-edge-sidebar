// 点击工具栏图标时打开侧边栏。
const enablePanelOnActionClick = () => {
  try {
    const result = chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch (_) {
    // 旧版 Chromium 不支持该行为设置时忽略
  }
};

chrome.runtime.onInstalled.addListener(enablePanelOnActionClick);
enablePanelOnActionClick();
