'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { parseFragment, renderEntries, withUnreleased, check, release, MARKER } = require('./changelog');

const fragment = (type, en, es) => `---\ntype: ${type}\n---\n\n- ${en}\n\n<!-- es -->\n\n- ${es}\n`;

test('the committed fragments are valid and both changelogs keep Unreleased empty', () => {
  assert.deepEqual(check(), [], 'Run node scripts/changelog.js check');
});

test('a fragment needs a known type and both languages as list items', () => {
  assert.deepEqual(parseFragment('a.md', fragment('fixed', 'Fixed (#1)', 'Corregido (#1)')), { file: 'a.md', type: 'fixed', en: '- Fixed (#1)', es: '- Corregido (#1)' });
  assert.throws(() => parseFragment('b.md', fragment('feature', 'x', 'y')), /changes\/b\.md: type must be one of/);
  assert.throws(() => parseFragment('c.md', '---\ntype: added\n---\n\n- only English\n'), /<!-- es -->/);
  assert.throws(() => parseFragment('d.md', '- no front matter'), /front matter/);
});

test('entries are grouped by type with the headings of each language', () => {
  const fragments = [
    parseFragment('2.md', fragment('fixed', 'Fix', 'Arreglo')),
    parseFragment('1.md', fragment('added', 'New', 'Nuevo')),
  ];
  assert.equal(renderEntries(fragments, 'en'), '### Added\n\n- New\n\n### Fixed\n\n- Fix');
  assert.equal(renderEntries(fragments, 'es'), '### Agregado\n\n- Nuevo\n\n### Corregido\n\n- Arreglo');
  assert.equal(withUnreleased(`## Unreleased\n\n${MARKER}\n`, [], 'en'), '## Unreleased\n\n_No changes yet._\n');
});

test('a changelog with entries under Unreleased is refused, so pull requests use fragments', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-changelog-'));
  const dir = path.join(root, 'changes');
  fs.mkdirSync(dir);
  const page = path.join(root, 'changelog.md');
  fs.writeFileSync(page, `# Changelog\n\n## Unreleased\n\n### Added\n\n- Edited by hand\n\n## v1.0.0 (2026-01-01)\n`);
  assert.match(check({ dir, pages: { en: page } })[0], /must only hold <!-- @unreleased -->/);
});

test('a release writes the version in both languages and deletes the fragments', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-changelog-'));
  const dir = path.join(root, 'changes');
  fs.mkdirSync(dir);
  const pages = { en: path.join(root, 'en.md'), es: path.join(root, 'es.md') };
  for (const file of Object.values(pages)) fs.writeFileSync(file, `# Changelog\n\n## Unreleased\n\n${MARKER}\n\n## v1.0.0 (2026-01-01)\n\n- Old\n`);
  fs.writeFileSync(path.join(dir, '10-new.md'), fragment('added', 'New (#10)', 'Nuevo (#10)'));
  assert.equal(release('1.1.0', '2026-12-11', { dir, pages }), 1);
  assert.equal(fs.readFileSync(pages.es, 'utf8'), `# Changelog\n\n## Unreleased\n\n${MARKER}\n\n## v1.1.0 (2026-12-11)\n\n### Agregado\n\n- Nuevo (#10)\n\n## v1.0.0 (2026-01-01)\n\n- Old\n`);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.deepEqual(check({ dir, pages }), []);
  assert.throws(() => release('1.1.0', '2026-12-12', { dir, pages }), /No fragments/);
});
