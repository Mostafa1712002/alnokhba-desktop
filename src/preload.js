// Runs in every frame (main page, child windows, iframes). Sandboxed: only
// contextBridge / ipcRenderer / webFrame are available here.
const { contextBridge, ipcRenderer } = require('electron');

if (location.protocol === 'file:') {
  // Settings screen only.
  contextBridge.exposeInMainWorld('settingsApi', {
    load: () => ipcRenderer.invoke('settings:get'),
    save: (data) => ipcRenderer.invoke('settings:save', data),
  });
} else {
  const send = () => {
    const meta = document.querySelector('meta[name="print-type"]');
    const type = meta ? meta.content.trim().toLowerCase() : 'a4';
    // Iframes can't be printed by frame from the main process, so they ship a
    // DOM snapshot; <base> keeps relative images/CSS resolving.
    const isTop = window === window.top;
    const html = isTop ? null
      : document.documentElement.outerHTML.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<head([^>]*)>/i, `<head$1><base href="${location.href}">`);
    ipcRenderer.send('erp:print', { type, html });
  };
  contextBridge.exposeInMainWorld('erpDesktop', { print: send, isDesktop: true });
  // Replace window.print in the page's own world before its scripts run.
  contextBridge.executeInMainWorld({ func: () => { window.print = () => window.erpDesktop.print(); } });
}
