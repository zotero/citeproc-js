# Benchmarking

Two scripts: `genItems.mjs` makes the test data, `bench.mjs` measures.

## Building

`citeproc.js` and `citeproc_commonjs.js` are concatenations of `src/*.js`, so they have to be regenerated after editing `src/`. `cslrun` does that itself on every run — it rebundles from `src/`, then tests the result — so the loop is:

    cslrun -a                # rebundle + run test fixtures
    node bench/bench.mjs     # measure

## Test data

    node bench/genItems.mjs 2000      # writes bench/items.json

Generated and gitignored. The generator is seeded, so re-running reproduces the corpus byte-for-byte. `--seed N` gives a different corpus, for checking that a win isn't an artifact of this one.

## The style

`bench/styles/chicago-author-date.csl` is an unmodified copy of [the CSL style](https://github.com/citation-style-language/styles/blob/master/chicago-author-date.csl) (CC BY-SA 3.0; the licence travels in the file's `<rights>` element), taken at styles commit `1aaf551f86`. It is pinned on purpose: a fixture that tracked upstream would make numbers from different dates incomparable.

It is the default because it has 11 sort keys and 101 macros, against a handful in APA, and so does roughly twice the work per item:

| style | document | bib |
| --- | --- | --- |
| `bench/styles/chicago-author-date.csl` | 383ms | 1.03s |
| `demo/apa.csl` | 266ms | 554ms |

Figures measured with one style do not transfer to another, so quote the style alongside any number.

`--style` takes a name in `bench/styles/`, a name in `demo/`, or a path to any `.csl` file:

    node bench/bench.mjs --style apa
    node bench/bench.mjs --style /path/to/some-other.csl

## Measuring a change

    node bench/bench.mjs                      # working tree vs HEAD
    node bench/bench.mjs --only document
    node bench/bench.mjs --rounds 7
    node bench/bench.mjs --ref origin/master
    node bench/bench.mjs --now                # absolute timings, current bundle only
    node bench/bench.mjs --profile document   # V8 self-time ranking
    node bench/bench.mjs --now --dump out.txt # rendered output, for diffing

Run-to-run spread on a development machine is around 10%, which is the same size as many of the changes worth making. `bench.mjs` therefore takes the committed bundle as "before" and the working tree's as "after" and alternates between them round by round, rather than comparing against a figure recorded earlier.

A scenario is marked `INCONCLUSIVE` when the before and after ranges overlap — it measured nothing, whatever percentage is printed next to it. The converse does not hold: a non-overlapping result means the direction is probably right, not that the magnitude is accurate.

## What the scenarios do

- **`document`** — the same calls as `demo/demo.js`: build an engine, render every citation cluster, then the bibliography. The headline number.
- **`bib`** — `updateItems` + `makeBibliography` only, isolating bibliography cost. `demo.js` leaves items to be registered by the cluster renders, so `document` covers only the cited part of the corpus; this calls `updateItems` as `registry.js` says an application should, and so covers all of it.
- **`build`** — engine construction. Not run by default: it is a few milliseconds even for a large style, so it always reports `INCONCLUSIVE`.

Every rendered string from every repetition is hashed, so a change that alters output — or that leaks state between repetitions — fails loudly instead of being silently measured.
