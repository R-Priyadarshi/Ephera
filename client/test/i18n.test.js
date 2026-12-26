import fs from 'node:fs';
import { LANGUAGES, translate, translator } from '../i18n.js';
import * as hindi from '../lang/hi.js';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function equal(actual, expected, what) {
  assert(actual === expected, `${what}: ${JSON.stringify(actual)}, wanted ${JSON.stringify(expected)}`);
}

function testTranslator() {
  const t = translator(
    {
      Send: 'भेजें',
      'Paused by {0}': '{0} ने रोका',
      '{0} of {1}': '{1} में से {0}',
      '{0} of {1} files': '{1} में से {0} फ़ाइलें',
      'Location will be removed from {0}.': '{0} से जगह की जानकारी हटाई जाएगी।',
      'Careful: {0}.': 'सावधान: {0}।',
      'Accept only if you trust them. Nothing was sent.': 'भरोसा हो तभी स्वीकार करें। कुछ नहीं भेजा गया।',
      'The other device': 'दूसरा डिवाइस',
      '{0} · step {1} of 2': '{0} · चरण 2 में से {1}',
      '{0}: {1}': '{0}: {1}',
      Joining: 'जुड़ना',
    },
    hindi.place,
    {
      '{0} and {1}': '{0} और {1}',
      '{0} photos': '{0} फ़ोटो',
      '1 PDF': '1 PDF',
      'it looks like {0}': 'यह {0} जैसी दिखती है',
      'its name was changed: it is {0}': 'इसका नाम बदला गया: यह {0} है',
    },
  );
  equal(t('Send'), 'भेजें', 'a known text');
  equal(t('  Send\n'), '  भेजें\n', 'the space around a text is kept');
  equal(t('Sent'), 'Sent', 'an unknown text comes back as it is');
  equal(t('2.4 MB'), '2.4 MB', 'a text with no words is left alone');
  equal(t(null), null, 'anything but a string is left alone');
  equal(t('3 of 10'), '10 में से 3', 'places can change order');
  equal(t('3 of 10 files'), '10 में से 3 फ़ाइलें', 'the more particular entry is taken first');
  equal(t('Paused by The other device'), 'दूसरे डिवाइस ने रोका', 'what fills a place is translated, and takes its form before ने');
  equal(t('Paused by Linux PC · Chrome'), 'Linux PC · Chrome ने रोका', 'a name is kept as it is');
  {
    const u = translator({
      '{0} files': '{0} फ़ाइलें',
      '{0}: {1}': '{0}: {1}',
      'The other device': 'दूसरा डिवाइस',
      'Choose what to do with incoming files': 'आने वाली फ़ाइलों का क्या करना है, चुनें',
    }, hindi.place);
    equal(u('The other device: Choose what to do with incoming files'), 'दूसरा डिवाइस: आने वाली फ़ाइलों का क्या करना है, चुनें',
      'an entry that leaves English in a place gives way to one that leaves none');
    equal(u('Holiday files'), 'Holiday फ़ाइलें', 'and stands when no other entry fits');
  }
  equal(t('3 of 4 files · 22%'), '4 में से 3 फ़ाइलें · 22%', 'a status line whose every part is known is taken part by part');
  equal(t('4 of 4 files · 52.1 MB'), '4 में से 4 फ़ाइलें · 52.1 MB', 'and a size is a part with nothing to translate');
  equal(t('Joining · step 1 of 2'), 'जुड़ना · चरण 2 में से 1', 'an entry made for a status line comes before its parts');
  equal(t('Location will be removed from 2 photos and 1 PDF.'), '2 फ़ोटो और 1 PDF से जगह की जानकारी हटाई जाएगी।', 'parts fill places');
  equal(t('2 photos'), '2 photos', 'parts are never a whole text');
  equal(t('Careful: it looks like a PDF.'), 'सावधान: यह a PDF जैसी दिखती है।', 'parts within parts');
  equal(t('Careful: its name was changed: it is x.exe.'), 'सावधान: इसका नाम बदला गया: यह x.exe है।', 'in a place, a part made for it before a general entry');
  equal(
    t('Careful: it looks like a PDF. Accept only if you trust them. Nothing was sent. Unknown here.'),
    'सावधान: यह a PDF जैसी दिखती है। भरोसा हो तभी स्वीकार करें। कुछ नहीं भेजा गया। Unknown here.',
    'sentence by sentence, the longest known run of sentences at a time',
  );
  equal(t('Unknown. Also unknown.'), 'Unknown. Also unknown.', 'no sentence known: as it is');
  equal(t('A row of digits at the top of the page.'), 'A row of digits at the top of the page.', 'a phrase entry is never a whole sentence');
  equal(t('Send · 12% · Unknown'), 'भेजें · 12% · Unknown', 'a status line part by part');
  equal(t('Unknown here. Send · 12%'), 'Unknown here. भेजें · 12%', 'a sentence not known whole, part by part');
}

function testCatalogue() {
  const entries = Object.entries(hindi.default);
  assert(entries.length > 1500, `only ${entries.length} entries`);
  const placesOf = (text) => (text.match(/\{\d\}/g) || []).sort().join('');
  for (const [en, hi] of [...entries, ...Object.entries(hindi.parts || {})]) {
    equal(placesOf(hi), placesOf(en), `the places of "${en}"`);
    // Only names, as "{0} PDF", are the same in Hindi.
    assert(/[\u0900-\u097F]/.test(hi) || !/[a-z]{2,}/.test(hi), `"${en}" has no Hindi`);
    assert(hi.normalize('NFC') === hi, `"${en}" is not in NFC`);
  }
  equal(hindi.place('दूसरा डिवाइस', ' ने रोका'), 'दूसरे डिवाइस', 'oblique before ने');
  equal(hindi.place('उनका फ़ोन', ' को भेजें'), 'उनके फ़ोन', 'oblique before को');
  equal(hindi.place('उनका फ़ोन', ' हटाएँ'), 'उनका फ़ोन', 'as it is before a verb');
  equal(hindi.place('उनका फ़ोन', ' केवल'), 'उनका फ़ोन', 'के that begins a word is not a postposition');
  equal(translate('Send'), 'Send', 'with no document, the page stays in English');
}

// The suites see only what happens in them, and a line for something rare has to read in Hindi too:
// every whole text app.js writes as a line of activity, a state, an outcome or a step.
function testRareLines() {
  const app = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const t = translator(hindi.default, hindi.place, hindi.parts);
  const lines = new Set();
  for (const [written] of app.matchAll(/\b(?:addActivity\(|setStatus\(|setOutcome\(|title: |detail: ).*/g)) {
    // Not the pieces of a text put together from several: those are looked up whole.
    const whole = written.replace(/`(?:[^`\\]|\\.)*`/g, '');
    for (const [, text] of whole.matchAll(/'((?:[^'\\]|\\.)+)'/g)) {
      if (!/[a-z]{2,} [a-z]/i.test(text)) continue;
      lines.add(text.replace(/\\'/g, "'").replace(/\\u([0-9a-f]{4})/gi, (_, code) => String.fromCharCode(parseInt(code, 16))));
    }
  }
  assert(lines.size > 250, `only ${lines.size} lines found in app.js`);
  equal([...lines].filter((line) => t(line) === line).join('\n'), '', 'lines with no Hindi');
}

// preloader-boot.js picks the language before i18n.js has loaded: both must know the same ones.
function testBootKnowsTheLanguages() {
  const boot = fs.readFileSync(new URL('../preloader-boot.js', import.meta.url), 'utf8');
  const list = /const LANGUAGES = \[([^\]]*)\]/.exec(boot);
  assert(list, 'preloader-boot.js lists its languages');
  const codes = list[1].split(',').map((code) => code.trim().replace(/'/g, ''));
  equal(codes.join(), Object.keys(LANGUAGES).join(), 'the languages preloader-boot.js picks from');
  for (const code of codes) {
    if (code !== 'en') assert(fs.existsSync(new URL(`../lang/${code}.js`, import.meta.url)), `lang/${code}.js exists`);
  }
}

export async function runI18nTest() {
  console.log('--- STARTING LANGUAGES TEST (STAGE 42) ---');
  testTranslator();
  testCatalogue();
  testRareLines();
  testBootKnowsTheLanguages();
  console.log('--- LANGUAGES TEST (STAGE 42) PASSED ---');
}
