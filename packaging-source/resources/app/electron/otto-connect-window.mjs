import { BrowserWindow, shell } from "electron";

let connectWindow = null;
let connectPort = 0;
let connectPage = '';
let currentMain = () => null;
let openMain = () => {};

export function setOttoConnectPort(port, getMain, ensureMain) {
  if (Number.isInteger(port) && port > 0) connectPort = port;
  if (typeof getMain === 'function') currentMain = getMain;
  if (typeof ensureMain === 'function') openMain = ensureMain;
}

function returnToMain(panel) {
  let main = currentMain();
  if (!main || main.isDestroyed()) { openMain(); main = currentMain(); }
  if (!main || main === panel || main.isDestroyed()) return;
  if (main.isMinimized()) main.restore();
  main.show();
  main.focus();
  panel.close();
}

export function openOttoConnectWindow({ port, icon } = {}) {
  const target = Number.isInteger(port) && port > 0 ? port : connectPort;
  if (!target) return null;
  const url = `http://127.0.0.1:${target}/otto-connect.html`;
  const samePage = connectPage === url;
  connectPage = url;
  if (connectWindow && !connectWindow.isDestroyed()) {
    if (connectWindow.isMinimized()) connectWindow.restore();
    connectWindow.show();
    connectWindow.focus();
    if (!samePage || connectWindow.webContents.getURL() !== url) void connectWindow.loadURL(url).catch(() => {});
    return connectWindow;
  }
  const win = new BrowserWindow({
    width: 1020,
    height: 780,
    minWidth: 780,
    minHeight: 600,
    show: true,
    title: "OTTO · 连接成员",
    icon,
    autoHideMenuBar: true,
    backgroundColor: "#121212",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  connectWindow = win;
  win.once("closed", () => {
    if (connectWindow === win) connectWindow = null;
  });
  win.webContents.setWindowOpenHandler(({ url: opened }) => {
    if (/^https?:\/\//i.test(opened) && !opened.startsWith(`http://127.0.0.1:${target}`)) {
      void shell.openExternal(opened).catch(() => {});
    }
    return { action: "deny" };
  });
  win.webContents.on('will-navigate', (event, legacyUrl) => {
    const destination = event.url ?? legacyUrl;
    if (connectWindow !== win || win.webContents.getURL() !== connectPage || destination !== new URL('/', connectPage).href) return;
    event.preventDefault();
    returnToMain(win);
  });
  let tries = 0;
  const load = () => {
    if (win.isDestroyed() || connectWindow !== win || connectPage !== url) return;
    tries += 1;
    win.loadURL(url).catch(() => {
      if (tries < 15 && !win.isDestroyed()) setTimeout(load, 800);
    });
  };
  load();
  return win;
}
