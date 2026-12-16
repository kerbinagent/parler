import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { encodeQr, terminalQr } from '../src/qr.mjs';

const matrixHash = modules => createHash('sha256').update(modules.map(row => row.map(Number).join('')).join('\n')).digest('hex');

// Expected matrices come from the Python `qrcode` reference encoder (byte mode,
// same level and mask); the encoder also decodes with ZXing for every mask.
test('QR matrices match a reference encoder across versions, levels, and masks', () => {
  const cases = [
    ['http://wsl2.example.ts.net:7744/#token=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdE', 'L', 2, 37, '4a5e291ef4505de4a2c9ab416af1180016111c07769b9f169f8743a4cc1dd50a'],
    ['Parler', 'M', 6, 21, '596b33e9f3069ad5aa36a9ca50cb3febd848bc7180272a90bd157e0b198694d9'],
    ['x'.repeat(120) + '/' + 'é'.repeat(40), 'L', 4, 53, '5790488f5a533ca232783012953ab0dded94169fc4d8f7990f10ff81e365db7b'],
  ];
  for (const [text, level, mask, size, hash] of cases) {
    const modules = encodeQr(text, { level, mask });
    assert.equal(modules.length, size);
    assert.equal(matrixHash(modules), hash);
  }
  assert.throws(() => encodeQr('0123456789'.repeat(25), { level: 'M' }), /too long/);
});

test('the terminal QR code draws dark modules black on white with a quiet zone', () => {
  const link = 'http://100.111.4.97:7744/#token=' + 'a'.repeat(43);
  const lines = terminalQr(link).trimEnd().split('\n');
  const size = encodeQr(link).length + 8;
  assert.equal(lines.length, Math.ceil(size / 2));
  for (const line of lines) assert.equal((line.match(/▀/g) ?? []).length, size);
  assert.ok(lines[0].startsWith('\x1b[97;107m▀'), 'The quiet zone is white');
  assert.ok(lines[2].includes('\x1b[30;40m▀'), 'Finder patterns are black');
});
