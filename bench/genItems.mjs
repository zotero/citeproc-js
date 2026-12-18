// Generates a deterministic synthetic CSL-JSON corpus for benchmarking.
//
//   node bench/genItems.mjs [count] [--seed N]
//        (default 1000 items, written to bench/items.json)
//
// The corpus is varied on purpose, so that the expensive paths actually run:
// several item types exercise different macros, author lists of 1-12 names
// exercise et-al truncation and name joining, repeated surname+year pairs make
// disambiguation fire, and titles with subtitles hit the title-splitting code.
//
// Every random choice here comes from makeRandom() with a fixed starting value,
// not Math.random(), so the same items come out in the same order on every run
// and on any machine. That is what makes two timings comparable, and it is why
// bench/items.json can be gitignored: regenerating it reproduces the same file.

import { fileURLToPath } from 'node:url';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

/** @typedef {{ family: string, given: string }} Name */
/** @typedef {{ 'date-parts': (string | number)[][] }} CslDate */
/**
 * A CSL-JSON reference. Only the fields every item carries are named; the rest
 * are added per type by addTypeFields.
 * @typedef {{
 *   id: string,
 *   type: string,
 *   title: string,
 *   author: Name[],
 *   issued: CslDate,
 *   language: string,
 *   [field: string]: unknown,
 * }} Item
 */

const count = Number.parseInt(process.argv[2] ?? '1000', 10);

// Arbitrary fixed constant, any integer works; what matters is that the default never changes,
// because a different seed means a different corpus, which invalidates bench/baseline.json
// and every recorded output hash. Pass --seed only to check that a speedup holds on a different
// corpus too, and regenerate with the default afterwards.
const defaultSeed = 20251211;

const seedArg = process.argv.indexOf('--seed');
const seed = seedArg === -1 ? defaultSeed : Number.parseInt(process.argv[seedArg + 1], 10);
if (!Number.isInteger(seed)) throw new Error('--seed needs an integer');

/**
 * A random number generator we control, so results repeat exactly. The same
 * seed always produces the same sequence. Algorithm is mulberry32.
 * @param {number} seed
 * @returns {() => number} values in [0, 1), like Math.random()
 */
const makeRandom = seed => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const random = makeRandom(seed);

const pick = values => values[Math.floor(random() * values.length)];

/** Inclusive on both ends. */
const intBetween = (low, high) => low + Math.floor(random() * (high - low + 1));

/** @param {number} length @returns {number[]} 0..length-1 */
const range = length => Array.from({ length }, (_unused, index) => index);

// 75 surnames for a corpus of hundreds or thousands of items, so they repeat
// heavily and the disambiguation machinery has real work to do.
const families = [
  'Smith', 'Johnson', 'Williams', 'Brown', 'Jones', 'Garcia', 'Miller', 'Davis', 'Rodriguez',
  'Martinez', 'Hernandez', 'Lopez', 'Gonzalez', 'Wilson', 'Anderson', 'Thomas', 'Taylor', 'Moore',
  'Jackson', 'Martin', 'Lee', 'Perez', 'Thompson', 'White', 'Harris', 'Sanchez', 'Clark', 'Ramirez',
  'Lewis', 'Robinson', 'Walker', 'Young', 'Allen', 'King', 'Wright', 'Scott', 'Torres', 'Nguyen',
  'Hill', 'Flores', 'Green', 'Adams', 'Nelson', 'Baker', 'Hall', 'Rivera', 'Campbell', 'Mitchell',
  'Carter', 'Roberts', 'Müller', 'Schmidt', 'Schneider', 'Fischer', 'Weber', 'Meyer', 'Wagner',
  'Becker', 'Hoffmann', 'Schäfer', 'Novák', 'Svoboda', 'Dvořák', 'Černý', 'Procházka', 'Yamamoto',
  'Tanaka', 'Suzuki', 'Watanabe', 'Nakamura', 'van der Berg', 'de Vries', 'van Dijk',
  'MacDonald',
  // Curly apostrophes (U+2019) and a straight one, to exercise the apostrophe-normalising branch in processTags
  'D’Angelo', 'N’Diaye', "O'Brien",
];

const givens = [
  'James', 'Mary', 'Robert', 'Patricia', 'John', 'Jennifer', 'Michael', 'Linda', 'David',
  'Elizabeth', 'William', 'Barbara', 'Richard', 'Susan', 'Joseph', 'Jessica', 'Thomas', 'Sarah',
  'Charles', 'Karen', 'Christopher', 'Nancy', 'Daniel', 'Lisa', 'Matthew', 'Margaret', 'Anthony',
  'Betty', 'Mark', 'Sandra', 'Donald', 'Ashley', 'Steven', 'Dorothy', 'Paul', 'Kimberly', 'Andrew',
  'Emily', 'Joshua', 'Donna', 'Hans', 'Greta', 'Jürgen', 'Annika', 'Petr', 'Jana', 'Tomáš', 'Eva',
  'Hiroshi', 'Yuki', 'Kenji', 'Aiko',
];

const titleHeads = [
  'A new look at old problems', 'Dynamics of institutional change', 'Rethinking the commons',
  'On the origins of cooperation', 'Measuring what matters', 'The limits of growth',
  'Beyond the standard model', 'Patterns of urban migration',
  'Towards a general theory of networks', 'The cost of complexity',
  'Evidence from a natural experiment', 'Reassessing the evidence',
  'Structural breaks in time series', 'An empirical investigation',
  'Comparative perspectives on reform', 'The political economy of trade',
  'Learning from failure', 'Scaling laws in biological systems', 'A critical review',
  'Mechanisms of adaptation',
  // Curly apostrophes (U+2019) and a straight one, to exercise the apostrophe-normalising branch in processTags
  'The firm’s boundaries revisited', 'What’s wrong with the median voter',
  "Labor's share of national income",
];

// A null gives a title with no subtitle. The ratio of pubs with and without subtitles
// decide how many times the title-splitting code (CSL.TITLE_SPLIT) is called.
const titleSubs = [
  null, null, null, 'evidence from three countries', 'a longitudinal study',
  'theory and applications', 'a systematic review and meta-analysis', 'lessons from the field',
  'an agent-based approach', 'new data, new conclusions', 'the practitioner’s view',
];

const journals = [
  'Journal of Political Economy', 'American Economic Review',
  'Willamette Journal of International Law and Dispute Resolution', 'Nature', 'Science',
  'Proceedings of the National Academy of Sciences',
  'Journal of Public Administration Research and Theory', 'Annual Review of Sociology',
  'The Lancet', 'Journal of Experimental Psychology: General',
  'IEEE Transactions on Pattern Analysis and Machine Intelligence',
  'ACM Transactions on Computer Systems',
];

const publishers = [
  'Cambridge University Press', 'Oxford University Press', 'Princeton University Press',
  'Routledge', 'Springer', 'The MIT Press', 'University of Chicago Press',
  'Harvard University Press',
];

const places = [
  'Cambridge', 'Oxford', 'Princeton, NJ', 'London', 'Berlin', 'New York', 'Chicago',
  'Cambridge, MA', 'Tokyo', 'Prague',
];

const bookTitles = [
  'The Rise of the Network Society', 'Governing the Commons', 'Seeing Like a State',
  'The Structure of Scientific Revolutions', 'Why Nations Fail', 'The Nature of the Firm',
  'Institutions, Institutional Change and Economic Performance', 'Thinking, Fast and Slow',
];

const conferences = [
  'Proceedings of the 30th International Conference on Machine Learning',
  'Proceedings of the ACM Symposium on Operating Systems Principles',
  'Proceedings of the Annual Meeting of the Association for Computational Linguistics',
  'Proceedings of the IEEE Conference on Computer Vision and Pattern Recognition',
];

const universities = [
  'Harvard University', 'Stanford University', 'University of Tokyo', 'Charles University',
  'Humboldt University of Berlin',
];

// Weighted by repeating entries. Journal articles get 6 of 14 slots because they
// are the commonest type in a real library.
const types = [
  'article-journal', 'article-journal', 'article-journal', 'article-journal', 'article-journal',
  'article-journal', 'book', 'book', 'chapter', 'chapter', 'paper-conference', 'thesis', 'report',
  'webpage',
];

/** @returns {Name} */
const makeName = () => ({
  family: pick(families),
  given: pick(givens) + (random() < 0.35 ? ` ${pick(givens).slice(0, 1)}.` : ''),
});

const authorCount = () => {
  const roll = random();
  if (roll < 0.25) return 1;
  if (roll < 0.55) return 2;
  if (roll < 0.8) return intBetween(3, 5);
  if (roll < 0.95) return intBetween(6, 9);
  return intBetween(10, 12);
};

const makeAuthors = () => Array.from({ length: authorCount() }, makeName);

const makeTitle = () => {
  const head = pick(titleHeads);
  const sub = pick(titleSubs);
  return sub ? `${head}: ${sub}` : head;
};

const makePages = () => {
  const start = intBetween(1, 900);
  return `${start}-${start + intBetween(3, 40)}`;
};

/**
 * Fills in the fields that only make sense for the item's type.
 * @param {Item} item
 * @param {number} index
 */
const addTypeFields = (item, index) => {
  switch (item.type) {
    case 'article-journal':
      item['container-title'] = pick(journals);
      item.volume = String(intBetween(1, 120));
      item.issue = String(intBetween(1, 12));
      item.page = makePages();
      if (random() < 0.6) item.DOI = `10.${intBetween(1000, 9999)}/bench.${index}`;
      if (random() < 0.3) item.ISSN = `0022-${intBetween(1000, 9999)}`;
      return;
    case 'book':
      item.title = pick(bookTitles);
      item.publisher = pick(publishers);
      item['publisher-place'] = pick(places);
      if (random() < 0.3) item.edition = String(intBetween(2, 5));
      if (random() < 0.3) item['number-of-pages'] = String(intBetween(120, 600));
      return;
    case 'chapter':
      item['container-title'] = pick(bookTitles);
      item.publisher = pick(publishers);
      item['publisher-place'] = pick(places);
      item.page = makePages();
      item.editor = [makeName(), makeName()];
      return;
    case 'paper-conference':
      item['container-title'] = pick(conferences);
      item['event-place'] = pick(places);
      item.page = makePages();
      return;
    case 'thesis':
      item.publisher = pick(universities);
      item.genre = random() < 0.5 ? 'PhD thesis' : "Master's thesis";
      return;
    case 'report':
      item.publisher = pick(universities);
      item.number = String(intBetween(1, 500));
      item.genre = 'Working Paper';
      return;
    case 'webpage':
      item['container-title'] = 'Example Institute Blog';
      item.URL = `https://example.org/posts/${index}`;
      item.accessed = {
        'date-parts': [[String(intBetween(2015, 2025)), intBetween(1, 12), intBetween(1, 28)]],
      };
      return;
    default:
      return;
  }
};

/**
 * @param {number} index
 * @returns {Item}
 */
const makeItem = index => {
  // Years cluster in a narrow range so author+year collisions are common.
  const year = intBetween(1998, 2024);
  const item = {
    id: `bench${String(index).padStart(5, '0')}`,
    type: pick(types),
    title: makeTitle(),
    author: makeAuthors(),
    issued: { 'date-parts': [[String(year)]] },
    language: 'en',
  };

  if (random() < 0.3) {
    item.issued['date-parts'][0].push(intBetween(1, 12));
    if (random() < 0.5) item.issued['date-parts'][0].push(intBetween(1, 28));
  }

  addTypeFields(item, index);

  if (random() < 0.15) item['title-short'] = item.title.split(/[:.]/)[0];

  return item;
};

const items = range(count).map(makeItem);

// Force a batch of hard disambiguation cases: groups of three items sharing a
// first-author surname and year. Real libraries have these, and they are what
// makes disambiguation expensive.
const groupCount = 40;
const groupSize = 3;
for (const group of range(groupCount)) {
  const base = (group * 7) % Math.max(1, count - groupSize);
  const family = families[group % families.length];
  const year = String(2000 + (group % 20));
  for (const offset of range(groupSize)) {
    const item = items[base + offset];
    if (!item) continue;
    item.author[0] = { family, given: givens[(group + offset) % givens.length] };
    item.issued = { 'date-parts': [[year]] };
  }
}

const outPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'items.json');
writeFileSync(outPath, JSON.stringify(items));
console.log(`wrote ${items.length} items to ${outPath}`);
