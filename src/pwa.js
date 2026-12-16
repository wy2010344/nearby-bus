/**
 * PWA：注册 Service Worker（离线外壳 + 瓦片缓存），并接管“安装到桌面”入口。
 * 任何一步失败都静默降级，不影响页面正常使用。
 */
export function initPWA({ installTip } = {}) {
  const btn = document.getElementById('btn-install');
  const standalone = () =>
    !!window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true;
  const ua = navigator.userAgent || '';
  const isIOS = /iphone|ipad|ipod/i.test(ua) || (/macintosh/i.test(ua) && navigator.maxTouchPoints > 1);

  let deferred = null;

  // Android Chrome / 桌面 Chrome / Edge：浏览器认为可安装时触发
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e;
    if (btn && !standalone()) btn.hidden = false;
  });

  // iOS Safari 没有 beforeinstallprompt：显示按钮并给出手动“添加到主屏幕”的说明
  if (btn && isIOS && !standalone()) btn.hidden = false;

  const manualTip = () =>
    installTip?.(
      isIOS
        ? '点 Safari 底部的「分享」按钮，选「添加到主屏幕」，就能像 App 一样全屏打开'
        : '在浏览器菜单里选择「安装应用」或「添加到主屏幕」',
    );

  btn?.addEventListener('click', async () => {
    if (standalone()) {
      btn.hidden = true;
      return;
    }
    if (deferred) {
      const prompt = deferred;
      deferred = null;
      btn.hidden = true;
      try {
        prompt.prompt();
        const choice = await prompt.userChoice;
        if (choice?.outcome === 'accepted') installTip?.('已添加到桌面');
      } catch {
        btn.hidden = false;
        manualTip();
      }
      return;
    }
    manualTip();
  });

  window.addEventListener('appinstalled', () => {
    deferred = null;
    if (btn) btn.hidden = true;
    installTip?.('已添加到桌面');
  });

  if (!('serviceWorker' in navigator)) return;
  if (!/^https?:$/.test(location.protocol)) return; // file:// 不支持 Service Worker

  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {
      /* 被禁用或环境不支持：静默降级 */
    });
  });
}
