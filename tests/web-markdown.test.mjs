import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.textContent = '';
  }

  append(...children) { this.children.push(...children); }
  prepend(...children) { this.children.unshift(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes[name] = value; }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener() {}

  get firstElementChild() { return this.children.find(child => child instanceof Element); }
}

async function renderer() {
  const source = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  return runInNewContext(source + '\nrenderMarkdown', {
    document: {
      getElementById: () => new Element('div'),
      createElement: tag => new Element(tag),
      addEventListener() {},
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    sessionStorage: { getItem: () => null, removeItem() {} },
    cancelAnimationFrame() {},
    clearTimeout() {},
    location: { hash: '' },
    URL,
    URLSearchParams,
  });
}

function text(value) {
  if (typeof value === 'string') return value;
  return value.textContent + value.children.map(text).join('');
}

function elements(value, tag) {
  if (typeof value === 'string') return [];
  const descendants = value.children.flatMap(child => elements(child, tag));
  return value.tag === tag ? [value, ...descendants] : descendants;
}

test('common agent Markdown renders structured content and keeps code literal', async () => {
  const render = await renderer();
  const body = render([
    'Delivery',
    '========',
    '',
    '## Review summary',
    '',
    '**Ready with *one caveat***. Run \x60npm test\x60. ~~The old step~~ can be skipped.',
    '',
    '- Confirm the output',
    '  - Check the fixture',
    '- [x] Finish the review',
    '',
    '3. Follow up',
    '',
    '> Quote with \x60inline code\x60',
    '',
    '| Step | Count |',
    '| ---- | ----: |',
    '| Review \\| deploy | 2 |',
    '',
    '\x60\x60\x60js',
    '  const markup = "<img>"; // **literal**',
    '\x60\x60\x60',
    '',
    '***',
  ].join('\n'));
  assert.equal(text(elements(body, 'h1')[0]), 'Delivery');
  assert.equal(text(elements(body, 'h2')[0]), 'Review summary');
  assert.equal(text(elements(body, 'strong')[0]), 'Ready with one caveat');
  assert.equal(text(elements(body, 'em')[0]), 'one caveat');
  assert.equal(text(elements(body, 'del')[0]), 'The old step');
  assert.equal(text(elements(body, 'code')[0]), 'npm test');
  assert.equal(elements(body, 'ul').length, 2);
  assert.equal(elements(body, 'ol')[0].start, 3);
  assert.ok(elements(body, 'input')[0].checked && elements(body, 'input')[0].disabled);
  assert.equal(text(elements(body, 'blockquote')[0]), 'Quote with inline code');
  assert.deepEqual(elements(body, 'th').map(text), ['Step', 'Count']);
  assert.deepEqual(elements(body, 'td').map(text), ['Review | deploy', '2']);
  assert.equal(elements(body, 'td')[1].dataset.align, 'right');
  const [pre] = elements(body, 'pre');
  assert.equal(pre.dataset.language, 'js');
  assert.equal(text(pre), '  const markup = "<img>"; // **literal**');
  assert.equal(elements(body, 'hr').length, 1);
});

test('peer HTML, image syntax, and unsafe links stay inert', async () => {
  const render = await renderer();
  const inert = [
    '<script>alert(1)</script>',
    '<img src="https://example.test/pixel">',
    '[run](javascript:alert(1))',
    '[local](file:///tmp/local-file)',
    '[relative](/api/sessions)',
    '![pixel](https://example.test/pixel)',
  ];
  const body = render([
    ...inert,
    '[**docs**](https://example.test/Item_(details))',
    '<https://example.test/guide>',
  ].join('\n'));
  const links = elements(body, 'a');
  assert.deepEqual(links.map(link => link.href), ['https://example.test/Item_(details)', 'https://example.test/guide']);
  assert.ok(links.every(link => link.target === '_blank' && link.rel === 'noopener noreferrer'));
  assert.equal(text(elements(links[0], 'strong')[0]), 'docs');
  for (const line of inert) assert.ok(text(body).includes(line));
  assert.equal(elements(body, 'script').length, 0);
  assert.equal(elements(body, 'img').length, 0);
});

test('plain prose and unmatched Markdown delimiters remain readable', async () => {
  const render = await renderer();
  const body = render('Keep snake_case_literals\nand \\*escaped\\* symbols.\n\n' + '*word '.repeat(8000));
  assert.equal(text(elements(body, 'p')[0]), 'Keep snake_case_literals\nand *escaped* symbols.');
  assert.equal(text(elements(body, 'p')[1]), '*word '.repeat(8000));
  assert.equal(elements(body, 'em').length, 0);
});
