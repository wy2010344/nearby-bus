/**
 * PWA：注册由 vite-plugin-pwa / Workbox 生成的 Service Worker（离线外壳 + 瓦片缓存），
 * 并接管“安装到桌面”入口。任何一步失败都静默降级，不影响页面正常使用。
 */
import { registerSW } from 'virtual:pwa-register';

interface InstallPromptEvent extends Event {
  prompt(): void;
  userChoice: Promise<{ outcome?: string }>;
}

export function initPWA({ installTip }: { installTip?: (msg: string) => void } = {}): void {
  const btn = document.getElementById('btn-install') as HTMLElement | null;
  const standalone = () =>
    !!window.matchMedia?.('(display-mode: standalone)').matches ||
    (window.navigator as Navigator & { standalone?: boolean }).standalone === true;
  const ua = navigator.userAgent || '';
  const isIOS = /iphone|ipad|ipod/i.test(ua) || (/macintosh/i.test(ua) && navigator.maxTouchPoints > 1);

  let deferred: InstallPromptEvent | null = null;

  // Android Chrome / 桌面 Chrome / Edge：浏览器认为可安装时触发
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e as InstallPromptEvent;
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

  // 本地开发（localhost / 127.0.0.1）不注册 Service Worker：
  // 顺便把之前装上的旧 SW 与缓存（含手写的 v17 版本）清掉，避免开发时读到旧文件。
  if (isLocalDevHost()) {
    navigator.serviceWorker
      ?.getRegistrations?.()
      .then((regs) => Promise.all(regs.map((r) => r.unregister().catch(() => false))))
      .catch(() => {});
    if (typeof caches !== 'undefined') {
      caches
        .keys()
        .then((keys) =>
          Promise.all(
            keys.filter((k) => k.startsWith('nearby-bus-') || k.startsWith('workbox-')).map((k) => caches.delete(k).catch(() => false)),
          ),
        )
        .catch(() => {});
    }
    return;
  }

  if (!('serviceWorker' in navigator)) return;
  if (!/^https?:$/.test(location.protocol)) return; // file:// 不支持 Service Worker

  // Workbox 生成的 SW 由插件提供注册模块；autoUpdate 会在新版本激活后自动清理旧缓存。
  // 本地开发已在上面 return，不会注册，也不会因缺少 sw.js 报错。
  registerSW({ immediate: true });
}

/** 本地开发主机：不启用 PWA 缓存 */
function isLocalDevHost(): boolean {
  const host = location.hostname;
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1' || host.endsWith('.localhost');
}
