// Node plugin fixture for the C09 work order.
//
// The file is copied into a temporary directory whose path contains a space and a
// Chinese segment before it is launched, so the launch path itself exercises the
// UTF-8 argument handling. The transport module is resolved at run time from
// MAHO_C09_TRANSPORT, which is a file URL computed by the test harness; no machine
// path is written into this source file.
//
// Behaviours are selected with MAHO_C09_MODE:
//
//   produce          read the mounted input, write one artifact, report progress
//   slow             wait briefly, then behave like produce
//   long             never finish on its own (cancellation / termination path)
//   hang             never answer execute
//   suspendable      stop safely and answer Suspended when the host asks
//   garbage          write a non JSON line to stdout, then never answer
//   oversize         write a frame above the negotiated limit, then never answer
//   wrong-protocol   answer hello with a protocol nobody offered
//   wrong-manifest   answer hello with a different manifest digest
//   missing-artifact declares an artifact without writing the file
//   digest-mismatch  writes different bytes than the declared digest
//   crash-after-write writes the artifact, reports progress, then exits silently
//   reconcile-*      answer reconcile with applied / notapplied / unknown

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const transportUrl = process.env.MAHO_C09_TRANSPORT;
if (typeof transportUrl !== 'string' || transportUrl.length === 0) {
  process.stderr.write('MAHO_C09_TRANSPORT is not set\n');
  process.exit(2);
}
const { serveExecutor } = await import(transportUrl);

const mode = process.env.MAHO_C09_MODE ?? 'produce';
const manifest = process.env.MAHO_C09_MANIFEST ?? `sha256:${'0'.repeat(64)}`;
const environment = process.env.MAHO_C09_ENVIRONMENT ?? `sha256:${'1'.repeat(64)}`;
const offeredFrameBytes = Number(process.env.MAHO_C09_MAX_FRAME_BYTES ?? 65536);
const typeDigest = `sha256:${createHash('sha256').update('c09.text', 'utf8').digest('hex')}`;

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const never = () => new Promise(() => {});
const digestOfBytes = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

// A suspend request is an instruction to stop safely, not to abort the process.
// The suspendable mode waits for it and answers Suspended.
let suspendRequest = null;
function waitForSuspend() {
  if (suspendRequest === null) {
    let resolveSuspend;
    const promise = new Promise((resolve) => {
      resolveSuspend = resolve;
    });
    suspendRequest = { promise, resolveSuspend };
  }
  return suspendRequest.promise;
}

function absoluteOf(relativePath) {
  return join(process.cwd(), ...relativePath.split('/'));
}

function firstInput(request) {
  if (!Array.isArray(request.workspace.inputs) || request.workspace.inputs.length === 0) {
    throw new Error('the fixture needs one mounted input');
  }
  const mount = request.workspace.inputs[0];
  return { mount, bytes: readFileSync(absoluteOf(mount.relativePath)) };
}

function stageBytes(staging, bytes) {
  const content = digestOfBytes(bytes);
  const relative = `${staging}/sha256/${content.slice('sha256:'.length)}`;
  const absolute = absoluteOf(relative);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, bytes);
  return { content, relative };
}

function artifactValue(ref) {
  return {
    type: { id: 'c09.text', version: '1.0.0', digest: typeDigest },
    storageType: 'Artifact',
    artifact: ref,
  };
}

function produce(request, helpers, options = {}) {
  const { mount, bytes } = firstInput(request);
  const outputBytes = Buffer.from(`echo ${mount.content} ${bytes.toString('utf8')}`, 'utf8');
  const staged = stageBytes(request.workspace.staging, outputBytes);
  const dependencies = [mount.content];
  let ref;
  if (options.declareUnwritten === true) {
    // The record names bytes that were never written anywhere: the file at
    // staging/sha256/<hex> does not exist.
    ref = { content: digestOfBytes(Buffer.from('never written at all', 'utf8')), bytes: 21, dependencies };
  } else if (options.writeWrongBytes === true) {
    // The file exists at the declared location, but its bytes are not the bytes
    // the declared digest describes.
    const declared = Buffer.from('the bytes the plugin meant to produce', 'utf8');
    const declaredContent = digestOfBytes(declared);
    const relative = `${request.workspace.staging}/sha256/${declaredContent.slice('sha256:'.length)}`;
    const absolute = absoluteOf(relative);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, Buffer.from('a substituted payload of a different length', 'utf8'));
    ref = { content: declaredContent, bytes: declared.length, dependencies };
  } else {
    ref = { content: staged.content, bytes: outputBytes.length, dependencies };
  }
  helpers.progress({ attemptId: request.workspace.attemptId, completed: 2, total: 3, message: '已写入暂存' });
  return {
    statusType: 'Produced',
    outputs: { result: artifactValue(ref) },
    diagnostics: [],
    artifacts: [ref],
  };
}

const executor = {
  async hello(request) {
    if (mode === 'wrong-protocol') {
      return { protocol: 'studio.operator/9.9', features: [], maxFrameBytes: offeredFrameBytes, manifest };
    }
    return {
      protocol: 'studio.operator/1.0',
      features: [],
      maxFrameBytes: Math.min(request.maxFrameBytes, offeredFrameBytes),
      manifest: mode === 'wrong-manifest' ? `sha256:${'f'.repeat(64)}` : manifest,
    };
  },

  async probe(offerId) {
    if (mode === 'unavailable') {
      return { offerId, availabilityType: 'Unavailable', environment, diagnostics: [] };
    }
    return { offerId, availabilityType: 'Ready', environment, diagnostics: [] };
  },

  async execute(request, helpers) {
    helpers.progress({ attemptId: request.workspace.attemptId, completed: 1, total: 3, message: '读取输入' });
    switch (mode) {
      case 'garbage':
        process.stdout.write('this line is not a JSON-RPC frame\n');
        return never();
      case 'oversize': {
        const payload = 'x'.repeat(Number(process.env.MAHO_C09_OVERSIZE_BYTES ?? 200000));
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'oversize-1', result: payload })}\n`);
        return never();
      }
      case 'hang':
        return never();
      case 'long':
        await sleep(30000);
        return produce(request, helpers);
      case 'slow':
        await sleep(Number(process.env.MAHO_C09_DELAY_MS ?? 300));
        return produce(request, helpers);
      case 'missing-artifact':
        return produce(request, helpers, { declareUnwritten: true });
      case 'digest-mismatch':
        return produce(request, helpers, { writeWrongBytes: true });
      case 'crash-after-write': {
        const { mount, bytes } = firstInput(request);
        stageBytes(request.workspace.staging, Buffer.from(`partial ${bytes.toString('utf8')}`, 'utf8'));
        helpers.progress({ attemptId: request.workspace.attemptId, completed: 2, total: 3, message: '写入后断线' });
        process.exit(0);
        return never();
      }
      case 'suspendable':
        // Wait only for the suspend instruction: no leftover timer, so the
        // process can exit by itself once the host closes the connection.
        await waitForSuspend();
        return { statusType: 'Suspended', diagnostics: [] };
      case 'suspend':
        return { statusType: 'Suspended', diagnostics: [] };
      default:
        await sleep(Number(process.env.MAHO_C09_DELAY_MS ?? 0));
        return produce(request, helpers);
    }
  },

  async suspend() {
    if (suspendRequest !== null) suspendRequest.resolveSuspend();
    return { received: true };
  },

  async cancel() {
    return { received: true };
  },

  async reconcile(request) {
    const operationId = request.intent.operationId;
    if (mode === 'reconcile-notapplied') {
      const evidenceBytes = Buffer.from(`not applied ${operationId}`, 'utf8');
      const staged = stageBytes(request.workspace.staging, evidenceBytes);
      const evidence = { content: staged.content, bytes: evidenceBytes.length, dependencies: [] };
      return {
        statusType: 'NotApplied',
        operationId,
        request: request.intent.request,
        evidence,
        artifacts: [evidence],
      };
    }
    if (mode === 'reconcile-applied') {
      const evidenceBytes = Buffer.from(`applied ${operationId}`, 'utf8');
      const staged = stageBytes(request.workspace.staging, evidenceBytes);
      const evidence = { content: staged.content, bytes: evidenceBytes.length, dependencies: [] };
      return {
        statusType: 'Applied',
        proof: {
          operationId,
          request: request.intent.request,
          revision: 'rev-2',
          evidence,
        },
        artifacts: [evidence],
      };
    }
    return { statusType: 'Unknown', diagnostics: [] };
  },
};

await serveExecutor(
  executor,
  { readable: process.stdin, writable: process.stdout },
  { manifest, maxFrameBytes: offeredFrameBytes },
).completion;
