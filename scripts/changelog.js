#!/usr/bin/env node
'use strict';
/**
 * scripts/changelog.js
 * The changelog is written in fragments, so pull requests never edit the same lines.
 *
 * Each change adds one file in changes/ (for example changes/356-cache-logs.md):
 *
 *   ---
 *   type: added            # added | changed | fixed | removed | security
 *   ---
 *
 *   - **English entry (#356):** what changed for the user.
 *
 *   <!-- es -->
 *
 *   - **Entrada en español (#356):** qué cambió para el usuario.
 *
 * docs/changelog.md and docs/es/changelog.md keep an empty "## Unreleased" with the marker
 * <!-- @unreleased -->. The docs site fills it from changes/ when it renders the page (see
 * docs/.vitepress/config.mjs), and a release moves the fragments into the version:
 *
 *   node scripts/changelog.js check                 validates changes/ and both changelogs
 *   node scripts/changelog.js preview [en|es]       prints the Unreleased section
 *   node scripts/changelog.js release 2.2.0 [date]  writes "## v2.2.0 (date)" and deletes the fragments
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CHANGES_DIR = path.join(ROOT, 'changes');
const MARKER = '<!-- @unreleased -->';
const PAGES = { en: path.join(ROOT, 'docs', 'changelog.md'), es: path.join(ROOT, 'docs', 'es', 'changelog.md') };
const TYPES = ['added', 'changed', 'fixed', 'removed', 'security'];
const HEADINGS = {
  en: { added: 'Added', changed: 'Changed', fixed: 'Fixed', removed: 'Removed', security: 'Security' },
  es: { added: 'Agregado', changed: 'Cambiado', fixed: 'Corregido', removed: 'Eliminado', security: 'Seguridad' },
};

function fragmentError(file, message) {
  return new Error(`changes/${file}: ${message}`);
}

/** { file, type, en, es } of one fragment; throws with the file name when it is not valid. */
function parseFragment(file, text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  if (!match) throw fragmentError(file, 'starts with front matter: ---, type: added|changed|fixed|removed|security, ---');
  const type = /^type:\s*([a-z]+)\s*(?:#.*)?$/m.exec(match[1])?.[1];
  if (!TYPES.includes(type)) throw fragmentError(file, `type must be one of ${TYPES.join(', ')}`);
  const [en, es, ...rest] = match[2].split(/^<!--\s*es\s*-->\s*$/m);
  if (es === undefined || rest.length) throw fragmentError(file, 'has the English entry, then <!-- es --> and the Spanish entry');
  const entry = (value, lang) => {
    const trimmed = value.trim();
    if (!/^- /.test(trimmed)) throw fragmentError(file, `the ${lang === 'en' ? 'English' : 'Spanish'} entry is a list item starting with "- "`);
    return trimmed;
  };
  return { file, type, en: entry(en, 'en'), es: entry(es, 'es') };
}

function readFragments(dir = CHANGES_DIR) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(file => file.endsWith('.md') && file.toLowerCase() !== 'readme.md')
    .sort()
    .map(file => parseFragment(file, fs.readFileSync(path.join(dir, file), 'utf8')));
}

/** The entries of the fragments grouped by type, in one language: "### Added\n\n- ...". */
function renderEntries(fragments, lang) {
  return TYPES
    .map(type => fragments.filter(fragment => fragment.type === type))
    .filter(group => group.length)
    .map(group => `### ${HEADINGS[lang][group[0].type]}\n\n${group.map(fragment => fragment[lang]).join('\n')}`)
    .join('\n\n');
}

/** The changelog page with the Unreleased marker replaced by the fragments (what the docs site shows). */
function withUnreleased(page, fragments, lang) {
  if (!page.includes(MARKER)) return page;
  const entries = renderEntries(fragments, lang);
  return page.replace(MARKER, () => entries || (lang === 'es' ? '_Sin cambios todavía._' : '_No changes yet._'));
}

/** A committed changelog keeps Unreleased empty: only the marker, entries live in changes/. */
function checkPage(page, lang) {
  const start = page.indexOf('## Unreleased');
  if (start < 0) return [`${lang}: "## Unreleased" is missing`];
  const end = page.indexOf('\n## ', start + 1);
  const body = page.slice(start + '## Unreleased'.length, end < 0 ? undefined : end).trim();
  return body === MARKER ? [] : [`${lang}: "## Unreleased" must only hold ${MARKER}; add a file in changes/ instead (see scripts/changelog.js)`];
}

/** The changelog with a new version made of the fragments, right after Unreleased. */
function releasePage(page, fragments, lang, version, date) {
  const entries = renderEntries(fragments, lang);
  if (!entries) throw new Error('No fragments in changes/: nothing to release');
  const heading = `## v${String(version).replace(/^v/, '')} (${date})`;
  if (page.includes(`\n${heading.split(' (')[0]} `)) throw new Error(`${lang}: ${heading.split(' (')[0]} is already in the changelog`);
  // A function, not a string: an entry may hold "$`", which replace() would expand to the text before the marker.
  return page.replace(MARKER, () => `${MARKER}\n\n${heading}\n\n${entries}`);
}

function check({ dir = CHANGES_DIR, pages = PAGES } = {}) {
  const problems = [];
  try { readFragments(dir); } catch (error) { problems.push(error.message); }
  for (const [lang, file] of Object.entries(pages)) problems.push(...checkPage(fs.readFileSync(file, 'utf8'), lang));
  return problems;
}

function release(version, date = new Date().toISOString().slice(0, 10), { dir = CHANGES_DIR, pages = PAGES } = {}) {
  if (!/^v?\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(String(version || ''))) throw new Error('Usage: node scripts/changelog.js release <version> [YYYY-MM-DD]');
  const fragments = readFragments(dir);
  const written = Object.fromEntries(Object.entries(pages).map(([lang, file]) => [lang, releasePage(fs.readFileSync(file, 'utf8'), fragments, lang, version, date)]));
  for (const [lang, file] of Object.entries(pages)) fs.writeFileSync(file, written[lang]);
  for (const fragment of fragments) fs.unlinkSync(path.join(dir, fragment.file));
  return fragments.length;
}

if (require.main === module) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === 'check') {
      const problems = check();
      if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
      console.log(`changelog ok: ${readFragments().length} unreleased change(s) in changes/`);
    } else if (command === 'preview') {
      console.log(renderEntries(readFragments(), args[0] === 'es' ? 'es' : 'en') || '(no unreleased changes)');
    } else if (command === 'release') {
      console.log(`Released ${release(args[0], args[1])} change(s) as v${String(args[0]).replace(/^v/, '')}.`);
    } else {
      console.error('Usage: node scripts/changelog.js check | preview [en|es] | release <version> [YYYY-MM-DD]');
      process.exit(2);
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = { parseFragment, readFragments, renderEntries, withUnreleased, checkPage, releasePage, check, release, MARKER, TYPES };
