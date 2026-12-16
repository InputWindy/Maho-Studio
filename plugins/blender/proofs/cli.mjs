import { parseArgs } from 'node:util';
import { failure, runBatch } from './index.mjs';

const usage = 'node plugins/blender/proofs/cli.mjs --plan plan.json --out proofs';

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return 0;
  }
  let values;
  try {
    const option = { type: 'string', multiple: true };
    ({ values } = parseArgs({ args, options: { plan: option, out: option } }));
    if (![values.plan, values.out].every(v => v?.length === 1 && v[0])) throw new Error(usage);
  } catch {
    console.log(JSON.stringify({ code: 'Usage', message: usage }));
    return 2;
  }
  try {
    const report = await runBatch(values.plan[0], values.out[0]);
    console.log(JSON.stringify(report));
    return report.failed ? 1 : 0;
  } catch (error) {
    console.log(JSON.stringify(failure(error)));
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
