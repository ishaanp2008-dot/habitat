import { measureFootprint, measureLatency } from '../bench/measure/commands.ts';
import { measureIndex, measureRetrieval } from '../bench/measure/commands-local.ts';
import { systemMonotonic } from './bench.ts';
import { EXIT_OK, reportUsage, type Command } from './command.ts';

const usage = `Usage: habitat measure <latency|footprint|index|retrieval> [options]

Free measurements on this machine; no model is called. Each prints a Markdown table and
writes a JSON record (--out, default bench/results/<name>.json) holding the machine (CPU
model, logical cores, Node version, platform), the snapshot id, the settings and the results.

  latency    --snapshot <file> [--per-kind <n>] [--warm-passes <n>] [--seed <text>]
             Starts habitat serve on loopback and times a seeded mix of facts, search,
             passage and history requests (n of each, default 50), one at a time: the first
             pass (cold) and the passes after it (warm, default 5). p50, p95, p99 and warm
             requests per second. Seed default latency-1.
  footprint  --snapshot <file> (--blobs <dir> | --data <dir>) [--questions <n>] [--seed <text>]
             Estimated tokens of Habitat's compact answer, its JSON envelope and its tool
             definitions, against the company's companyfacts JSON, for sampled fact questions
             (default 20). Estimates from the pinned estimator, not model token counts.
             Seed default footprint-1. --data defaults to HABITAT_DATA_DIR, else .data.
  index      [--data <dir>]
             Records by kind, slots, period groups, value changes by class, and the size,
             build time and verify time of a fresh snapshot of the latest commit, built in
             a scratch folder. --data defaults to HABITAT_DATA_DIR, else .data.
  retrieval  --snapshot <file> [--sentences <n>] [--seed <text>]
             recall@1, recall@5 and MRR of passage search on queries built from section
             headings and sampled sentences (default 3 per section): lexical, and dense and
             fused when the snapshot holds vectors and HABITAT_MODEL_DIR has the model.
             Seed default retrieval-1.

The count flags make a quick run: --per-kind 2 --warm-passes 1, --questions 2, --sentences 1.

  --out <file>   Where to write the JSON record.
  -h, --help     Show this message.
`;

/** `habitat measure`: the free measurements, each a table on stdout and a JSON record. */
export const measureCommand: Command = {
  name: 'measure',
  summary: 'Measure latency, token footprint, the index and retrieval on this machine.',
  usage,
  run(argv, io) {
    const [sub, ...rest] = argv;
    if (sub === '--help' || sub === '-h' || rest.includes('--help') || rest.includes('-h')) {
      io.stdout(usage);
      return Promise.resolve(EXIT_OK);
    }
    switch (sub) {
      case 'latency':
        return measureLatency(rest, io, systemMonotonic);
      case 'footprint':
        return measureFootprint(rest, io, systemMonotonic);
      case 'index':
        return Promise.resolve(measureIndex(rest, io, systemMonotonic));
      case 'retrieval':
        return measureRetrieval(rest, io);
      case undefined:
        return Promise.resolve(reportUsage(io, 'measure', 'no measurement named'));
      default:
        return Promise.resolve(reportUsage(io, 'measure', `unknown measurement: ${sub}`));
    }
  },
};
