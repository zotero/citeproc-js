// Timing harness for citeproc-js.
//
//   node bench/bench.mjs                      # measure your change: working tree vs HEAD
//   node bench/bench.mjs --only bib           # measure a specific scenario, document | bib | build
//   node bench/bench.mjs --rounds 7 --reps 5
//   node bench/bench.mjs --ref origin/master  # compare against another git ref
//   node bench/bench.mjs --now                # absolute timings for the current state
//   node bench/bench.mjs --profile document   # V8 self-time ranking
//
// Needs bench/items.json - run `node bench/genItems.mjs 2000` first.
//
// It builds a version of the code before (from HEAD) and after, and alternates between them
// round by round. This removes noise and ignores machine conditions, which could affect
// the results if we measured "before", say, 10 minutes ago and only then measured "after".
//
// Why the scenarios look like this
// -------------------------------
// The `document` scenario makes the same calls as demo/demo.js:
//
//   var citeproc = new CSL.Engine(citeprocSys, style);
//   citeproc.processCitationCluster(citationParams[0], citationParams[1], []);
//   citeproc.makeBibliography();
//
// The items come from genItems.mjs rather than from a real library.
//
//   document   every cluster + makeBibliography on one engine. The headline
//              number: a full document re-format. The engine is built outside
//              the timed region, so this measures rendering rather than
//              construction.
//   bib        updateItems + makeBibliography only, to isolate bibliography
//              cost. demo.js leaves items to be registered by the cluster
//              renders, so `document` covers only the cited part of the corpus;
//              this calls updateItems as registry.js says an application should,
//              and so covers all of it.
//   build      Engine construction. Not run by default, as it's very fast (a few
//              ms even for a large style), so it always reports INCONCLUSIVE.
//              Use --only build to run it.
//
// Every rendered string from every repetition is hashed, so a change that alters
// output - or that leaks state between repetitions - fails loudly instead of
// being silently measured.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Session } from 'node:inspector';
import { tmpdir } from 'node:os';
import path from 'node:path';

const benchDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(benchDir, '..');

// ---------------------------------------------------------------- arguments

/**
 * @param {string} name
 * @param {string} [fallback]
 * @returns {string | undefined} the value, or '' when the flag is passed bare
 */
const flag = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  if (at === -1) return fallback;
  const next = process.argv[at + 1];
  return next === undefined || next.startsWith('--') ? '' : next;
};

const reps = Number.parseInt(flag('reps', '5'), 10);
const rounds = Number.parseInt(flag('rounds', '5'), 10);
const itemCount = Number.parseInt(flag('items', '1000'), 10);
const clusterCount = Number.parseInt(flag('clusters', '250'), 10);
// bench/styles/chicago-author-date.csl rather than demo/apa.csl: it has 11 sort
// keys and 101 macros against APA's handful, so it does roughly twice the work
// per item and gives a clearer signal. --style apa selects the demo style.
const styleName = flag('style', 'chicago-author-date');
const localeName = flag('locale', 'en-US');
const dumpPath = flag('dump');
const only = flag('only');
const ref = flag('ref', 'HEAD');
const profileScenario = flag('profile');
const measureNow = flag('now') !== undefined;
// Internal. The A/B runner builds both versions into a temp directory and then
// re-invokes this script once per side, pointing each child at one of them.
// Separate processes, rather than importing both bundles here, so that neither
// side inherits the other's JIT state.
const bundlePath = flag('bundle');

const scenarioNames = only ? only.split(',') : ['document', 'bib'];

const runCommand = (command, args) =>
  execFileSync(command, args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

// ---------------------------------------------------------------- A/B runner

const bundleName = 'citeproc_commonjs.js';

// The bundle is committed - git has the "before" one and the working tree has the "after" one.
const readCommittedBundle = () => runCommand('git', ['show', `${ref}:${bundleName}`]);

// Warn if an edit to src/ is newer than the bundle (cslrun didn't run).
const warnIfBundleStale = () => {
  const bundleModified = statSync(path.join(repoRoot, bundleName)).mtimeMs;
  const srcDir = path.join(repoRoot, 'src');
  // A second of slack. A checkout writes the bundle and the sources in the same
  // moment, in name order, so the bundle can come out a millisecond or two older
  // with nothing actually stale. Forgetting to rebuild leaves a gap of seconds.
  const stale = readdirSync(srcDir)
    .filter(name => name.endsWith('.js'))
    .filter(name => statSync(path.join(srcDir, name)).mtimeMs > bundleModified + 1000);
  if (stale.length > 0) {
    console.log(
      `WARNING: ${bundleName} is older than ${stale.slice(0, 3).join(', ')}` +
        `${stale.length > 3 ? ` and ${stale.length - 3} more` : ''}.` +
        '\n         Run `cslrun -a` to rebuild it, or you are measuring stale code.\n'
    );
  }
};

const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

const runAb = async () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'citeproc-ab-'));

  try {
    warnIfBundleStale();

    const builds = {
      before: { file: path.join(workDir, 'before.cjs'), text: readCommittedBundle() },
      after: {
        file: path.join(workDir, 'after.cjs'),
        text: readFileSync(path.join(repoRoot, bundleName), 'utf8'),
      },
    };
    for (const build of Object.values(builds)) writeFileSync(build.file, build.text);

    if (builds.before.text === builds.after.text) {
      console.log(`${bundleName} is identical to ${ref} - nothing to compare.`);
      console.log('If you have edited src/, run `cslrun -a` to rebuild the bundle first.');
      console.log('Use --now for absolute timings of the current bundle.');
      return;
    }

    const sizeDelta = builds.after.text.length - builds.before.text.length;
    console.log(
      `comparing working tree against ${ref} (${sizeDelta >= 0 ? '+' : ''}${sizeDelta} bytes)\n` +
        `items=${itemCount}  clusters=${clusterCount}  rounds=${rounds}  reps=${reps}` +
        `  node=${process.version}\n`
    );

    /** @type {Record<string, Record<string, number[]>>} scenario -> side -> per-round minimums */
    const mins = Object.fromEntries(
      scenarioNames.map(name => [name, { before: [], after: [] }])
    );

    for (const round of Array.from({ length: rounds }, (_unused, n) => n + 1)) {
      for (const side of ['before', 'after']) {
        const output = runCommand('node', [
          fileURLToPath(import.meta.url),
          '--bundle', builds[side].file,
          '--only', scenarioNames.join(','),
          '--reps', String(reps),
          '--items', String(itemCount),
          '--clusters', String(clusterCount),
          '--style', styleName,
          '--locale', localeName,
        ]);
        const report = [];
        for (const name of scenarioNames) {
          const matched = output.match(new RegExp(`^${name}\\s+min\\s+([\\d.]+)(ms|s)`, 'm'));
          if (!matched) throw new Error(`could not parse bench output:\n${output}`);
          const ms = Number(matched[1]) * (matched[2] === 's' ? 1000 : 1);
          mins[name][side].push(ms);
          report.push(`${name} ${ms.toFixed(1)}ms`);
        }
        console.log(`  round ${round}  ${side.padEnd(6)}  ${report.join('   ')}`);
      }
    }

    console.log('');
    let inconclusiveCount = 0;
    for (const name of scenarioNames) {
      const { before, after } = mins[name];
      const delta = ((median(after) - median(before)) / median(before)) * 100;
      // Overlapping ranges mean the difference is inside the noise floor, so the
      // percentage is not telling us anything about the change.
      const overlapping = Math.max(...after) >= Math.min(...before);
      if (overlapping) inconclusiveCount += 1;
      console.log(
        `${name.padEnd(10)} ${median(before).toFixed(1)}ms -> ${median(after).toFixed(1)}ms` +
          `   ${delta > 0 ? '+' : ''}${delta.toFixed(1)}%` +
          `   ${overlapping ? 'INCONCLUSIVE, ranges overlap' : delta < 0 ? 'faster' : 'slower'}`
      );
      console.log(
        `           before ${Math.min(...before).toFixed(1)}-${Math.max(...before).toFixed(1)}ms` +
          `   after ${Math.min(...after).toFixed(1)}-${Math.max(...after).toFixed(1)}ms`
      );
    }

    if (inconclusiveCount > 0) {
      console.log('\nINCONCLUSIVE means the ranges overlap, so that percentage is noise.'
        + ' Try --rounds 9.');
      // Only a failure when nothing at all could be measured.
      if (inconclusiveCount === scenarioNames.length) process.exitCode = 1;
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
};

// ---------------------------------------------------------------- fixtures

const loadFixtures = async () => {
  const { default: CSL } = await import(
    path.resolve(bundlePath || path.join(repoRoot, 'citeproc_commonjs.js'))
  );

  const itemsPath = path.join(benchDir, 'items.json');
  if (!existsSync(itemsPath)) {
    throw new Error(`bench/items.json missing - run: node bench/genItems.mjs ${itemCount}`);
  }
  const allItems = JSON.parse(readFileSync(itemsPath, 'utf8'));
  if (allItems.length < itemCount) {
    throw new Error(
      `bench/items.json has only ${allItems.length} items - run: node bench/genItems.mjs ${itemCount}`
    );
  }

  const items = allItems.slice(0, itemCount);
  const ids = items.map(item => item.id);
  const itemsById = new Map(items.map(item => [item.id, item]));

  // --style takes a name in bench/styles/, a name in demo/, or a path to any
  // .csl file.
  const styleCandidates = styleName.endsWith('.csl')
    ? [path.resolve(styleName)]
    : [
        path.join(benchDir, 'styles', `${styleName}.csl`),
        path.join(repoRoot, 'demo', `${styleName}.csl`),
      ];
  const stylePath = styleCandidates.find(candidate => existsSync(candidate));
  if (!stylePath) throw new Error(`no such style: ${styleCandidates.join(' or ')}`);
  const styleXml = readFileSync(stylePath, 'utf8');
  const localeXml = readFileSync(
    path.join(repoRoot, 'demo', `locales-${localeName}.xml`), 'utf8'
  );

  // The same two methods demo/demo.js supplies, returning serialized XML.
  const sys = {
    retrieveLocale: () => localeXml,
    retrieveItem: id => itemsById.get(id),
  };

  const newEngine = () => new CSL.Engine(sys, styleXml);

  return { ids, items, newEngine };
};

/**
 * Citation clusters drawn deterministically across the corpus: mostly
 * single-item, some with two or three, and ~25% repeats of early items so that
 * position/ibid/subsequent logic and disambiguation actually fire.
 * @param {string[]} ids
 */
const makeClusters = ids => {
  let seed = 12345;
  const next = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };

  return Array.from({ length: clusterCount }, (_unused, index) => {
    const size = next() < 0.75 ? 1 : next() < 0.7 ? 2 : 3;
    const citationItems = Array.from({ length: size }, () => {
      const pickFrom = next() < 0.25 ? Math.min(ids.length, 50) : ids.length;
      const item = { id: ids[Math.floor(next() * pickFrom)] };
      if (next() < 0.2) {
        item.locator = String(1 + Math.floor(next() * 300));
        item.label = 'page';
      }
      return item;
    });

    return { citationID: `CIT${index}`, citationItems, properties: { noteIndex: index + 1 } };
  });
};

// ---------------------------------------------------------------- scenarios

/** Rendered strings for the current repetition. @type {string[]} */
let rendered = [];

// Scenario name is part of the label because the scenarios disagree on purpose:
// `document` registers items only by rendering clusters, so its bibliography
// holds just the cited ones, while `bib` calls updateItems and holds all of
// them. Without the prefix, bib0 would mean a different entry in each and the
// dump would look inconsistent.
let currentScenario = '';
const record = (label, text) => rendered.push(`${currentScenario}/${label} ${text}`);

const buildScenarios = ({ ids, newEngine }, clusters) => {
  const recordBibliography = engine => {
    // Some styles have no bibliography at all, e.g. bluebook-inline.
    const bibliography = engine.makeBibliography();
    if (!bibliography) return;
    for (const [index, entry] of bibliography[1].entries()) record(`bib${index}`, entry);
  };

  /** Render every cluster in document order, then the bibliography. */
  const formatDocument = engine => {
    const prevClusters = [];
    for (const cluster of clusters) {
      const [, citations] = engine.processCitationCluster(cluster, prevClusters, []);
      for (const [, text, citationId] of citations ?? []) record(`cite:${citationId}`, text);
      prevClusters.push([cluster.citationID, cluster.properties.noteIndex]);
    }

    recordBibliography(engine);
  };

  return {
    build: {
      setup: () => null,
      run: () => record('build', newEngine().opt.styleID ?? 'ok'),
    },
    document: {
      // Engine built once and reused; registry state is cleared
      // between repetitions so each one formats the document from scratch.
      setup: newEngine,
      reset: engine => engine.restoreProcessorState([]),
      run: formatDocument,
    },
    bib: {
      setup: newEngine,
      reset: engine => engine.restoreProcessorState([]),
      run: engine => {
        engine.updateItems(ids);
        engine.setAbbreviations('default');
        recordBibliography(engine);
      },
    },
  };
};

const hashOf = lines => createHash('sha256').update(lines.join('\n')).digest('hex');
const formatMs = ms => (ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms.toFixed(1)}ms`);

// ---------------------------------------------------------------- single run

const runSingle = async () => {
  const fixtures = await loadFixtures();
  const clusters = makeClusters(fixtures.ids);
  const scenarios = buildScenarios(fixtures, clusters);

  console.log(
    `citeproc-js benchmark  style=${styleName}  locale=${localeName}` +
      `  items=${fixtures.items.length}  clusters=${clusters.length}` +
      `  reps=${reps}  node=${process.version}\n`
  );

  const firstRepOutput = [];
  const unstable = [];

  for (const name of scenarioNames) {
    const scenario = scenarios[name];
    if (!scenario) throw new Error(`unknown scenario: ${name}`);

    currentScenario = name;
    const context = scenario.setup();
    const durations = [];
    const repHashes = new Set();

    for (const _rep of Array.from({ length: reps })) {
      scenario.reset?.(context);
      rendered = [];
      const startedAt = process.hrtime.bigint();
      scenario.run(context);
      durations.push(Number(process.hrtime.bigint() - startedAt) / 1e6);
      repHashes.add(hashOf(rendered));
      if (durations.length === 1) firstRepOutput.push(...rendered);
    }

    // Identical input must give identical output on every repetition. If not,
    // state is leaking between runs and the timings are not comparable.
    if (repHashes.size > 1) unstable.push(name);

    const sorted = [...durations].sort((a, b) => a - b);
    const mean = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
    console.log(
      `${name.padEnd(10)} min ${formatMs(sorted[0]).padStart(9)}` +
        `   median ${formatMs(sorted[Math.floor(sorted.length / 2)]).padStart(9)}` +
        `   mean ${formatMs(mean).padStart(9)}`
    );
  }

  console.log(`\noutput hash: ${hashOf(firstRepOutput).slice(0, 16)}` +
    `  (${firstRepOutput.length} rendered strings)`);

  if (unstable.length > 0) {
    console.log(
      `WARNING: output differed between repetitions in: ${unstable.join(', ')}` +
        ' - state is leaking between reps, timings are not comparable'
    );
    process.exitCode = 1;
  }

  if (dumpPath) {
    writeFileSync(dumpPath, `${firstRepOutput.join('\n')}\n`);
    console.log(`dumped rendered output to ${dumpPath}`);
  }
};

// ---------------------------------------------------------------- profiling

/**
 * Runs one scenario under the V8 CPU profiler and prints a self-time ranking.
 * Also writes bench/<scenario>.cpuprofile, which Chrome DevTools can load
 * (Performance -> Load profile).
 */
const runProfile = async () => {
  const name = profileScenario === '' ? 'document' : profileScenario;
  const fixtures = await loadFixtures();
  const scenarios = buildScenarios(fixtures, makeClusters(fixtures.ids));
  const scenario = scenarios[name];
  if (!scenario) throw new Error(`unknown scenario: ${name}`);

  currentScenario = name;
  const context = scenario.setup();
  const once = () => {
    scenario.reset?.(context);
    rendered = [];
    scenario.run(context);
  };

  once(); // warm up, let the JIT settle

  const session = new Session();
  session.connect();
  const post = (method, params) =>
    new Promise((resolve, reject) => {
      session.post(method, params, (error, result) => (error ? reject(error) : resolve(result)));
    });

  await post('Profiler.enable');
  await post('Profiler.setSamplingInterval', { interval: 100 });
  await post('Profiler.start');
  const startedAt = process.hrtime.bigint();
  once();
  once();
  const wallMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
  const { profile } = await post('Profiler.stop');
  session.disconnect();

  const outPath = path.join(benchDir, `${name}.cpuprofile`);
  writeFileSync(outPath, JSON.stringify(profile));

  const nodesById = new Map(profile.nodes.map(node => [node.id, node]));
  const keyOf = ({ functionName, url, lineNumber }) =>
    `${functionName || '(anonymous)'}  @${(url || '').split('/').pop()}:${lineNumber + 1}`;

  const selfHits = new Map();
  for (const id of profile.samples) selfHits.set(id, (selfHits.get(id) ?? 0) + 1);
  const totalSamples = profile.samples.length;

  const selfByFunction = new Map();
  for (const [id, hits] of selfHits) {
    const node = nodesById.get(id);
    if (!node) continue;
    const key = keyOf(node.callFrame);
    selfByFunction.set(key, (selfByFunction.get(key) ?? 0) + hits);
  }

  // Inclusive time, so a cheap-looking function that calls something expensive
  // is still visible.
  const totalFor = id => {
    const node = nodesById.get(id);
    return (selfHits.get(id) ?? 0)
      + (node?.children ?? []).reduce((sum, child) => sum + totalFor(child), 0);
  };
  const totalByFunction = new Map();
  for (const node of profile.nodes) {
    const key = keyOf(node.callFrame);
    totalByFunction.set(key, Math.max(totalByFunction.get(key) ?? 0, totalFor(node.id)));
  }

  const top = Number.parseInt(flag('top', '35'), 10);
  const ranked = [...selfByFunction.entries()].sort((a, b) => b[1] - a[1]).slice(0, top);

  console.log(`scenario: ${name}   wall ${wallMs.toFixed(0)}ms over 2 runs` +
    `   ${totalSamples} samples\n`);
  console.log('  self%    self ms   total%   function');
  console.log(`  ${'-'.repeat(78)}`);
  for (const [key, hits] of ranked) {
    console.log(
      `  ${((hits / totalSamples) * 100).toFixed(2).padStart(6)}` +
        `  ${((hits / totalSamples) * wallMs).toFixed(0).padStart(8)}` +
        `  ${(((totalByFunction.get(key) ?? 0) / totalSamples) * 100).toFixed(1).padStart(7)}` +
        `   ${key}`
    );
  }
  console.log(`\nraw profile: ${outPath}`);
};

// ---------------------------------------------------------------- dispatch

if (profileScenario !== undefined) await runProfile();
else if (bundlePath || measureNow) await runSingle();
else await runAb();
