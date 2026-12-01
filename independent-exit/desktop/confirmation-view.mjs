import { WebContentsView, ipcMain } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const APPROVAL_PAGE = 'https://approve.noid-vault.invalid/';
const here = path.dirname(fileURLToPath(import.meta.url));

// A separate origin and WebContents keep the ordinary wallet renderer outside the
// approval boundary. Only this short-lived surface can answer its own question.
export function createConfirmations(getWindow, test = false) {
  let active;
  const trusted = event => active && event.sender === active.view.webContents &&
    event.senderFrame === active.view.webContents.mainFrame && event.senderFrame.url === APPROVAL_PAGE;
  ipcMain.handle('approval-model', event => {
    if (!trusted(event)) throw Error('Untrusted approval request');
    return active.model;
  });
  ipcMain.on('approval-decision', (event, accepted) => {
    if (trusted(event) && typeof accepted === 'boolean') active.finish(accepted);
  });
  return async model => {
    if (active) throw Error('An approval is already open');
    const owner = getWindow();
    if (!owner || owner.isDestroyed()) return false;
    const view = new WebContentsView({ webPreferences: {
      preload: path.join(here, 'confirmation-preload.cjs'), contextIsolation: true,
      sandbox: true, nodeIntegration: false, webSecurity: true, devTools: test,
    } });
    const web = view.webContents;
    view.setBackgroundColor('#00000000');
    web.setWindowOpenHandler(() => ({ action: 'deny' }));
    web.on('will-attach-webview', event => event.preventDefault());
    return await new Promise(resolve => {
      let finished = false;
      const fit = () => {
        if (!owner.isDestroyed()) {
          const [width, height] = owner.getContentSize();
          view.setBounds({ x: 0, y: 0, width, height });
        }
      };
      const cancel = () => finish(false);
      const finish = accepted => {
        if (finished) return;
        finished = true;
        owner.removeListener('resize', fit);
        owner.removeListener('close', cancel);
        web.removeListener('destroyed', cancel);
        if (!owner.isDestroyed()) owner.contentView.removeChildView(view);
        active = undefined;
        if (!web.isDestroyed()) web.close();
        if (!owner.isDestroyed()) owner.webContents.focus();
        resolve(accepted);
      };
      active = { view, model: structuredClone(model), finish };
      web.on('will-navigate', event => { event.preventDefault(); cancel(); });
      web.once('render-process-gone', cancel);
      web.once('destroyed', cancel);
      web.on('before-input-event', (event, input) => {
        if (input.type === 'keyDown' && input.key === 'Escape') { event.preventDefault(); cancel(); }
      });
      owner.on('resize', fit);
      owner.once('close', cancel);
      owner.contentView.addChildView(view);
      fit();
      web.loadURL(APPROVAL_PAGE).then(() => { if (!finished) web.focus(); }, cancel);
    });
  };
}
