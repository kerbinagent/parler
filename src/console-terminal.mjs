import { closeSync, constants, openSync, writeSync } from 'node:fs';

export function showConsoleLogin(url, token, output = process.stdout) {
  if (!output.isTTY) return false;
  let terminal;
  try {
    terminal = openSync('/dev/tty', constants.O_WRONLY | constants.O_NOCTTY);
    writeSync(terminal, 'Open the Parler console\n' + url + '/#token=' + token + '\n');
    return true;
  } catch {
    return false;
  } finally {
    if (terminal !== undefined) closeSync(terminal);
  }
}
