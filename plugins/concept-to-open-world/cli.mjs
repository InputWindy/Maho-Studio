import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspectPng, MAX_IMAGE_BYTES } from './image.mjs';

const usage = `node plugins/concept-to-open-world/cli.mjs inspect --image <reference.png>
node plugins/concept-to-open-world/cli.mjs plan --image <reference.png> --intent <intent.json> --out <new-directory>
node plugins/concept-to-open-world/cli.mjs route --image <reference.png> --plan <plan.json> --revision <digest> --route <id> --profile <profile.json> --out <new-directory>
Use a static PNG and UTF-8 JSON. The parent directory must exist.
Exit 0: inspected, candidate or route handoff. Exit 1: plan needs input. Exit 2: no delivery.
A route handoff writes only route-input.json. It does not execute or authorize production.
The local review contains the original image. Keep it within the permitted scope.`;

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function parseArgs([command, ...args]) {
  const flags = new Set(['--image']);
  if (command === 'plan') {
    flags.add('--intent');
    flags.add('--out');
  } else if (command === 'route') {
    for (const flag of ['--plan', '--revision', '--route', '--profile', '--out']) flags.add(flag);
  } else if (command !== 'inspect') fail('Usage', usage);
  const options = { command };
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i], value = args[i + 1];
    if (!flags.delete(flag) || !value?.trim() || value.startsWith('--')) fail('Usage', usage);
    options[flag.slice(2)] = value;
  }
  if (flags.size) fail('Usage', usage);
  return options;
}

function readInput(path, label, maximumBytes) {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) fail('InputFile', label + ' must name a regular file');
    if (stat.size > maximumBytes) fail('ImageLimit', 'Input image exceeds 128 MiB');
    return readFileSync(path);
  } catch (error) {
    if (error.syscall) fail('InputFile', 'Cannot read ' + label + ' (' + error.code + ')');
    throw error;
  }
}

function readJson(path, label, code) {
  const bytes = readInput(path, label, Infinity);
  let text, document;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    document = JSON.parse(text);
  } catch {
    fail(code, 'Expected valid UTF-8 JSON in ' + label);
  }
  // JSON.parse silently drops earlier members. Scan only already valid JSON,
  // decoding escaped names so duplicate digest or ownership fields cannot hide.
  const objects = [];
  for (const [token, separator] of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}]/gu)) {
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (separator) {
      const key = JSON.parse(token.slice(0, -separator.length));
      if (objects.at(-1).has(key)) fail('DuplicateMember', 'Duplicate JSON field in ' + label);
      objects.at(-1).add(key);
    }
  }
  return document;
}

function jsonText(value) {
  return JSON.stringify(value, null, 2) + '\n';
}

function publish(directory, files) {
  // Reserve the attempt with one exclusive mkdir. A failed attempt cannot
  // replace an existing directory. Write JSON last as the completion record.
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') fail('OutputExists', '--out must be a new directory');
    fail('OutputDirectory', 'Cannot create --out (' + error.code + ')');
  }
  const options = { flag: 'wx', mode: 0o600, encoding: 'utf8' };
  try {
    for (const [name, contents] of Object.entries(files)) writeFileSync(join(directory, name), contents, options);
  } catch (error) {
    fail('OutputIncomplete', 'Incomplete attempt. Inspect the output and retry in a new directory (' + error.code + ')');
  }
}

async function run(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return 0;
  }
  const options = parseArgs(args);
  const bytes = readInput(options.image, '--image', MAX_IMAGE_BYTES);
  if (options.command === 'inspect') {
    console.log(JSON.stringify(inspectPng(bytes)));
    return 0;
  }
  if (options.command === 'route') {
    const { prepareRouteSweep } = await import('./route-sweep.mjs');
    const plan = readJson(options.plan, '--plan', 'InvalidPlan');
    const image = inspectPng(bytes);
    if (plan?.image?.sha256 !== image.sha256 || plan.image.width !== image.width || plan.image.height !== image.height) {
      fail('ImageDigestMismatch', 'The PNG does not match the selected plan image');
    }
    const input = prepareRouteSweep(plan, {
      revisionDigest: options.revision, routeId: options.route,
      profile: readJson(options.profile, '--profile', 'InvalidProfile'),
    });
    publish(options.out, { 'route-input.json': jsonText(input) });
    const { revisionDigest, routeId, imageSha256, usageType } = input;
    console.log(JSON.stringify({ statusType: 'Prepared', revisionDigest, routeId, imageSha256, usageType }));
    return 0;
  }
  const { prepareReview } = await import('./index.mjs');
  const intent = readJson(options.intent, '--intent', 'InvalidIntent');
  const { plan, html } = prepareReview(intent, bytes);
  publish(options.out, { 'review.html': html, 'plan.json': jsonText(plan) });
  const { statusType, revisionDigest, issues } = plan;
  console.log(JSON.stringify({ statusType, revisionDigest, issueCount: issues.length }));
  return statusType === 'Candidate' ? 0 : 1;
}

if (import.meta.main) {
  try {
    process.exitCode = await run(process.argv.slice(2));
  } catch (error) {
    console.error(JSON.stringify({ statusType: 'Failed', code: error.code ?? 'ExecutionFailed', message: error.message }));
    process.exitCode = 2;
  }
}
