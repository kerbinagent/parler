import { closeSync, constants, openSync, writeSync } from 'node:fs';
import { terminalQr } from './qr.mjs';

export function consoleLoginLink(url, token) { return `${url}/#token=${token}`; }

// Sign-in links go to the controlling terminal, never to logs or stdout.
// A tailnet link also gets a QR code so a phone can open it by scanning.
export function showConsoleLogin(url, token, output = process.stdout, { tailnetUrl } = {}) {
  if (!output.isTTY) return false;
  let terminal;
  try {
    terminal = openSync('/dev/tty', constants.O_WRONLY | constants.O_NOCTTY);
    let text = url ? `Open the Parler console\n${consoleLoginLink(url, token)}\n` : '';
    if (tailnetUrl) {
      const link = consoleLoginLink(tailnetUrl, token);
      text += `${text ? '\n' : ''}On your tailnet (scan with your phone)\n${terminalQr(link)}${link}\n`;
    }
    writeSync(terminal, text);
    return true;
  } catch {
    return false;
  } finally {
    if (terminal !== undefined) closeSync(terminal);
  }
}
