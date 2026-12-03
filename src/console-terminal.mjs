import { closeSync, constants, openSync, writeSync } from 'node:fs';

export function consoleLoginLink(url, token) { return `${url}/#token=${token}`; }

export function showConsoleLogin(url, token, output = process.stdout) {
  if (!output.isTTY) return false;
  let terminal;
  try {
    terminal = openSync('/dev/tty', constants.O_WRONLY | constants.O_NOCTTY);
    writeSync(terminal, `Open the Parler console\n${consoleLoginLink(url, token)}\n`);
    return true;
  } catch {
    return false;
  } finally {
    if (terminal !== undefined) closeSync(terminal);
  }
}
