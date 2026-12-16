import { readFileSync, statSync } from 'node:fs';
import { failure, runMaterialRevision } from './index.mjs';

const help = 'node plugins/blender/revision/cli.mjs --project source.blend (--material name | --plan plan.json) --out new-directory';

function parse(args) {
  const flags = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (!['--project', '--material', '--plan', '--out'].includes(flag) || flags.has(flag) || !value) {
      throw Object.assign(new Error(help), { code: 'Usage' });
    }
    flags.set(flag, value);
  }
  if (flags.size !== 3 || !flags.has('--project') || !flags.has('--out')) {
    throw Object.assign(new Error(help), { code: 'Usage' });
  }
  const options = { projectPath: flags.get('--project'), outputDirectory: flags.get('--out') };
  if (flags.has('--material')) return { ...options, material: flags.get('--material') };
  const path = flags.get('--plan');
  if (!statSync(path).isFile()) throw Object.assign(new Error('Expected a plan file'), { code: 'InvalidPlan' });
  try {
    const json = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
    return { ...options, plan: JSON.parse(json) };
  } catch (error) {
    throw Object.assign(error, { code: 'InvalidPlan' });
  }
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(help);
    return 0;
  }
  let report;
  try {
    report = await runMaterialRevision(parse(args));
  } catch (error) {
    report = failure(error);
  }
  console.log(JSON.stringify(report));
  return report.statusType === 'Failed' ? (report.code === 'Usage' ? 2 : 1) : 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
