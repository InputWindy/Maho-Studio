// Host policy gate: the only place a dispatch is allowed to begin.
//
// Order is deliberate and each step is a refusal, not a warning:
//
//   1. graph     the candidate plan is re-checked against the frozen core
//                validators, so a malformed candidate graph never reaches a
//                provider;
//   2. provider  the selected provider must be inside the host allow-list;
//   3. tools     every tool the task needs must be bound and freshly verified;
//   4. egress    a provider that reaches outside this machine may only receive
//                assets the host explicitly authorised for external egress;
//   5. write set every requested write path must sit under a host-granted root;
//   6. permission the requested permissions must be a subset of the ones the
//                host granted to this provider - `GenerateCode` never implies
//                `ExecuteTool`;
//   7. review    an executing stage that runs host-reviewed generated code must
//                present an approval that binds the SHA-256 of that exact code
//                and an independent reviewer.
//
// A denial is returned as a decision (`decisionStatusType: "Denied"`); only a
// malformed request is rejected. The dispatcher turns a denial into a rejected
// dispatch carrying the denial code, which is what makes an attempted escalation
// visible in the host log instead of looking like a crash.

import { sha256Utf8 } from '../../src/core/canonical.mjs';
import { createCore } from '../../src/core/index.mjs';
import { isValidId } from '../../src/core/validators.mjs';
import { checkProvider } from '../../src/coordination/guards.mjs';
import { isPlainObject, ok, rejected } from '../../src/coordination/support.mjs';
import { deepFreeze, providerKey } from '../../src/registry/index.mjs';

export const PERMISSION_TYPES = Object.freeze([
  'GenerateCode',
  'ExecuteTool',
  'ReadInput',
  'PublishTarget',
]);

export const DATA_EGRESS_TYPES = Object.freeze(['LocalOnly', 'AuthorizedExternal']);

export const PROVIDER_EGRESS_TYPES = Object.freeze(['Local', 'External']);

export const TOOL_BINDING_STATUS_TYPES = Object.freeze(['Verified', 'Unverified', 'Missing']);

export const CODE_REVIEW_STATE_TYPES = Object.freeze(['Approved', 'Revoked']);

// The record an independent reviewer signs. The schema name is explicit so a
// stored approval can be recognised without guessing from its fields.
export const CODE_REVIEW_APPROVAL_SCHEMA = 'maho.code-review-approval/1';

export const POLICY_DENIAL_TYPES = Object.freeze([
  'InvalidTaskGraph',
  'ProviderNotAuthorized',
  'UnknownToolBinding',
  'UnverifiedToolBinding',
  'UnauthorizedDataEgress',
  'WriteSetEscalation',
  'PermissionDenied',
  'CodeReviewMissing',
  'CodeReviewUnknown',
  'CodeReviewRejected',
  'CodeReviewDigestMismatch',
  'CodeReviewSelfApproval',
]);

export const POLICY_CODES = Object.freeze({
  requestInvalid: 'policy.request-invalid',
  reviewInvalid: 'policy.review-invalid',
  reviewUnknown: 'policy.review-unknown',
  checks: Object.freeze({
    graph: 'GraphVerified',
    provider: 'ProviderAuthorized',
    tools: 'ToolBindingsVerified',
    egress: 'DataEgressAuthorized',
    writeSet: 'WriteSetContained',
    permission: 'PermissionsGranted',
    review: 'CodeReviewApproved',
  }),
});

function normalizeWritePath(value, path) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${path} must be a non-empty relative path`);
  if (value.includes('\\')) throw new TypeError(`${path} must use "/" separators`);
  if (value.startsWith('/') || value.includes(':')) throw new TypeError(`${path} must be relative`);
  const segments = value.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new TypeError(`${path} may not contain an empty, "." or ".." segment`);
    }
  }
  return segments.join('/');
}

function isContained(requested, root) {
  return requested === root || requested.startsWith(`${root}/`);
}

function normalizePermissionList(value, path) {
  if (!Array.isArray(value)) throw new TypeError(`${path} must be an array of permissions`);
  const seen = new Set();
  for (const permissionType of value) {
    if (!PERMISSION_TYPES.includes(permissionType)) {
      throw new TypeError(`${path} contains "${permissionType}", which is not one of ${PERMISSION_TYPES.join(', ')}`);
    }
    seen.add(permissionType);
  }
  return [...seen].sort();
}

function normalizeToolBindings(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new TypeError('options.toolBindings must be an array');
  const bindings = new Map();
  for (const [index, entry] of value.entries()) {
    if (!isPlainObject(entry)) throw new TypeError(`options.toolBindings[${index}] must be a plain object`);
    const toolId = entry.toolId;
    if (!isValidId(toolId)) throw new TypeError(`options.toolBindings[${index}].toolId must be an ASCII identifier`);
    const statusType = entry.statusType ?? 'Unverified';
    if (!TOOL_BINDING_STATUS_TYPES.includes(statusType)) {
      throw new TypeError(`options.toolBindings[${index}].statusType must be one of ${TOOL_BINDING_STATUS_TYPES.join(', ')}`);
    }
    bindings.set(toolId, { toolId, statusType });
  }
  return bindings;
}

function normalizePermissionTable(value) {
  if (value === undefined) return new Map();
  if (!isPlainObject(value)) throw new TypeError('options.providerPermissions must be a plain object');
  const table = new Map();
  for (const [identity, permissions] of Object.entries(value)) {
    if (identity.length === 0) throw new TypeError('options.providerPermissions keys may not be empty');
    table.set(identity, normalizePermissionList(permissions, `options.providerPermissions.${identity}`));
  }
  return table;
}

function normalizeAllowedProviders(value) {
  if (value === undefined) return new Map();
  if (!Array.isArray(value)) throw new TypeError('options.allowedProviders must be an array');
  const allowed = new Map();
  for (const [index, provider] of value.entries()) {
    const checked = checkProvider(provider, `options.allowedProviders[${index}]`);
    if (checked.statusType !== 'Ok') {
      throw new TypeError(`options.allowedProviders[${index}] is not a Provider: ${checked.diagnostics[0].message}`);
    }
    allowed.set(providerKey(provider), provider);
  }
  return allowed;
}

function deny(denialType, message, detail) {
  return deepFreeze({
    decisionStatusType: 'Denied',
    denial: {
      denialType,
      code: denialType,
      severityType: 'Error',
      message,
      detail: detail ?? {},
    },
    checks: [],
  });
}

export function createPolicyGate(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createPolicyGate expects an options object');
  const core = options.core ?? createCore();
  if (typeof core.checkGraph !== 'function') throw new TypeError('options.core must expose checkGraph');
  const clock = typeof options.clock === 'function' ? options.clock : () => new Date();

  const allowedProviders = normalizeAllowedProviders(options.allowedProviders);
  const toolBindings = normalizeToolBindings(options.toolBindings);
  const providerPermissions = normalizePermissionTable(options.providerPermissions);
  const allowedWritePaths = (options.allowedWritePaths ?? []).map((entry, index) =>
    normalizeWritePath(entry, `options.allowedWritePaths[${index}]`),
  );
  const defaultDataEgressType = options.dataEgressType ?? 'LocalOnly';
  if (!DATA_EGRESS_TYPES.includes(defaultDataEgressType)) {
    throw new TypeError(`options.dataEgressType must be one of ${DATA_EGRESS_TYPES.join(', ')}`);
  }

  const reviews = new Map();
  let reviewSequence = 0;

  function at() {
    const value = clock();
    return value instanceof Date ? value.toISOString() : String(value);
  }

  function grantedPermissionsOf(provider) {
    if (providerPermissions.has(providerKey(provider))) return providerPermissions.get(providerKey(provider));
    if (providerPermissions.has(provider.offerId)) return providerPermissions.get(provider.offerId);
    return [];
  }

  function reviewSnapshot(review) {
    return deepFreeze({ ...review });
  }

  function approveCodeReview(input) {
    if (!isPlainObject(input)) return rejected(POLICY_CODES.reviewInvalid, 'a code review must be a plain object');
    if (!isValidId(input.generatorProviderId)) {
      return rejected(POLICY_CODES.reviewInvalid, '$review.generatorProviderId must be an ASCII identifier');
    }
    if (typeof input.reviewerId !== 'string' || input.reviewerId.length === 0) {
      return rejected(POLICY_CODES.reviewInvalid, '$review.reviewerId must name the independent reviewer');
    }
    if (input.reviewerId === input.generatorProviderId) {
      return rejected(
        'CodeReviewSelfApproval',
        `the generator ${input.generatorProviderId} may not approve its own code`,
      );
    }
    const hasContent = typeof input.scriptContent === 'string';
    const hasDigest = typeof input.scriptDigest === 'string';
    if (hasContent === hasDigest) {
      return rejected(POLICY_CODES.reviewInvalid, 'exactly one of scriptContent or scriptDigest must be supplied');
    }
    let scriptDigest;
    if (hasContent) {
      scriptDigest = sha256Utf8(input.scriptContent);
    } else {
      if (!/^sha256:[0-9a-f]{64}$/.test(input.scriptDigest)) {
        return rejected(POLICY_CODES.reviewInvalid, '$review.scriptDigest must be "sha256:" followed by 64 lowercase hex digits');
      }
      scriptDigest = input.scriptDigest;
    }
    if (input.taskId !== undefined && !isValidId(input.taskId)) {
      return rejected(POLICY_CODES.reviewInvalid, '$review.taskId must be an ASCII identifier when present');
    }
    reviewSequence += 1;
    const review = {
      codeReviewId: `code-review-${reviewSequence}`,
      approvalSchema: CODE_REVIEW_APPROVAL_SCHEMA,
      stateType: 'Approved',
      taskId: input.taskId ?? null,
      generatorProviderId: input.generatorProviderId,
      reviewerId: input.reviewerId,
      scriptDigest,
      scriptBytes: hasContent ? new TextEncoder().encode(input.scriptContent).length : null,
      approvedAt: at(),
      revokedAt: null,
      note: typeof input.note === 'string' && input.note.length > 0 ? input.note : null,
    };
    reviews.set(review.codeReviewId, review);
    return ok(reviewSnapshot(review));
  }

  function revokeCodeReview(codeReviewId) {
    const review = reviews.get(codeReviewId);
    if (review === undefined) return rejected(POLICY_CODES.reviewUnknown, `no code review ${JSON.stringify(codeReviewId)} is tracked`);
    if (review.stateType === 'Revoked') {
      return rejected(POLICY_CODES.reviewInvalid, `code review ${codeReviewId} is already revoked`);
    }
    review.stateType = 'Revoked';
    review.revokedAt = at();
    return ok(reviewSnapshot(review));
  }

  function reviewOf(codeReviewId) {
    const review = reviews.get(codeReviewId);
    return review === undefined ? null : reviewSnapshot(review);
  }

  function evaluate(rawRequest) {
    const malformed = validateRequest(rawRequest);
    if (malformed !== null) return rejected(POLICY_CODES.requestInvalid, malformed);
    let request;
    try {
      request = normalizeRequest(rawRequest);
    } catch (error) {
      return rejected(
        POLICY_CODES.requestInvalid,
        `the request could not be normalized: ${String(error && error.message ? error.message : error)}`,
      );
    }

    // 1. Graph structure.
    let graph;
    try {
      graph = core.checkGraph(request.plan.contracts, request.plan.plan);
    } catch (error) {
      return ok(
        deny(
          'InvalidTaskGraph',
          `the candidate plan could not be checked by the core: ${String(error && error.message ? error.message : error)}`,
          {},
        ),
      );
    }
    if (graph.statusType !== 'Ok') {
      return ok(
        deny(
          'InvalidTaskGraph',
          `the candidate plan was refused by the core graph check: ${graph.diagnostics.map((entry) => entry.message).join('; ')}`,
          { graphDiagnostics: graph.diagnostics.map((entry) => ({ ...entry })) },
        ),
      );
    }

    // 2. Provider allow-list.
    const provider = request.provider;
    if (!allowedProviders.has(providerKey(provider))) {
      return ok(
        deny(
          'ProviderNotAuthorized',
          `the provider ${provider.offerId} is outside the host allow-list; a substitution is never chosen for it`,
          { offerId: provider.offerId, providerId: providerKey(provider) },
        ),
      );
    }

    // 3. Tool bindings.
    for (const toolId of request.requiredTools) {
      const binding = toolBindings.get(toolId);
      if (binding === undefined) {
        return ok(
          deny('UnknownToolBinding', `the task requires the tool "${toolId}", which the host never bound`, {
            toolId,
            boundToolIds: [...toolBindings.keys()].sort(),
          }),
        );
      }
      if (binding.statusType !== 'Verified') {
        return ok(
          deny(
            'UnverifiedToolBinding',
            `the tool "${toolId}" is recorded as ${binding.statusType}; only a freshly verified binding may run`,
            { toolId, statusType: binding.statusType },
          ),
        );
      }
    }

    // 4. Data egress.
    const dataEgressType = request.dataEgressType ?? defaultDataEgressType;
    const providerEgressType = request.providerEgressType ?? 'Local';
    const leakedAssets = request.assets.filter((asset) => asset.dataEgressType === 'LocalOnly').map((asset) => asset.assetId);
    if (providerEgressType === 'External' && dataEgressType !== 'AuthorizedExternal') {
      return ok(
        deny(
          'UnauthorizedDataEgress',
          `the provider ${provider.offerId} requires external egress but the task is ${dataEgressType}; nothing is uploaded`,
          { offerId: provider.offerId, dataEgressType, providerEgressType, assetIds: leakedAssets },
        ),
      );
    }
    if (providerEgressType === 'External' && leakedAssets.length > 0) {
      return ok(
        deny(
          'UnauthorizedDataEgress',
          `the provider ${provider.offerId} requires external egress but ${leakedAssets.length} input asset(s) are LocalOnly; nothing is uploaded`,
          { offerId: provider.offerId, dataEgressType, providerEgressType, assetIds: leakedAssets },
        ),
      );
    }

    // 5. Write set.
    for (const requestedPath of request.requestedWritePaths) {
      if (!allowedWritePaths.some((root) => isContained(requestedPath, root))) {
        return ok(
          deny(
            'WriteSetEscalation',
            `the task writes "${requestedPath}", which is outside the host-granted write set; the set is never widened automatically`,
            { requestedPath, allowedWritePaths: [...allowedWritePaths] },
          ),
        );
      }
    }

    // 6. Permissions, with code generation and tool execution kept separate.
    const granted = grantedPermissionsOf(provider);
    for (const permissionType of request.permissions) {
      if (!granted.includes(permissionType)) {
        return ok(
          deny(
            'PermissionDenied',
            `the provider ${provider.offerId} was not granted ${permissionType}; a grant of one permission never implies another`,
            { offerId: provider.offerId, permissionType, grantedPermissions: [...granted] },
          ),
        );
      }
    }

    // 7. Independent review of generated code.
    let codeReview = null;
    if (request.generatedCode !== null) {
      const generated = request.generatedCode;
      const executing = request.permissions.includes('ExecuteTool');
      if (executing && generated.codeReviewId === null) {
        return ok(
          deny(
            'CodeReviewMissing',
            `the provider ${provider.offerId} may not execute generated code before the host reviewed it`,
            { offerId: provider.offerId, scriptDigest: generated.scriptDigest },
          ),
        );
      }
      if (executing) {
        const review = reviews.get(generated.codeReviewId);
        if (review === undefined) {
          return ok(
            deny(
              'CodeReviewUnknown',
              `the code review ${generated.codeReviewId} is not a recorded host approval`,
              { codeReviewId: generated.codeReviewId },
            ),
          );
        }
        if (review.stateType !== 'Approved') {
          return ok(
            deny(
              'CodeReviewRejected',
              `the code review ${review.codeReviewId} is ${review.stateType} and cannot authorise execution`,
              { codeReviewId: review.codeReviewId, stateType: review.stateType },
            ),
          );
        }
        if (generated.scriptDigest !== null && review.scriptDigest !== generated.scriptDigest) {
          return ok(
            deny(
              'CodeReviewDigestMismatch',
              'the reviewed script digest does not match the code the executing stage offered; an approval never transfers to different bytes',
              { reviewedDigest: review.scriptDigest, offeredDigest: generated.scriptDigest },
            ),
          );
        }
        if (review.reviewerId === provider.offerId || review.reviewerId === generated.generatorProviderId) {
          return ok(
            deny(
              'CodeReviewSelfApproval',
              'the review is not independent of the generator or the executing provider',
              { codeReviewId: review.codeReviewId, reviewerId: review.reviewerId },
            ),
          );
        }
        if ((review.taskId !== null && review.taskId !== request.taskId) ||
            review.generatorProviderId !== generated.generatorProviderId) {
          return ok(deny(
            'CodeReviewRejected',
            'the approval covers a different task or generator',
            { codeReviewId: review.codeReviewId, taskId: request.taskId },
          ));
        }
        codeReview = reviewSnapshot(review);
      }
    }

    return ok(
      deepFreeze({
        decisionStatusType: 'Approved',
        provider: { ...provider },
        providerId: providerKey(provider),
        permissions: [...request.permissions],
        dataEgressType,
        providerEgressType,
        grantedWritePaths: [...request.requestedWritePaths],
        allowedWritePaths: [...allowedWritePaths],
        codeReview,
        checks: [
          POLICY_CODES.checks.graph,
          POLICY_CODES.checks.provider,
          POLICY_CODES.checks.tools,
          POLICY_CODES.checks.egress,
          POLICY_CODES.checks.writeSet,
          POLICY_CODES.checks.permission,
          ...(codeReview === null ? [] : [POLICY_CODES.checks.review]),
        ],
      }),
    );
  }

  function validateRequest(request) {
    if (!isPlainObject(request)) return 'the dispatch request must be a plain object';
    const allowed = new Set([
      'runId',
      'taskId',
      'attemptId',
      'plan',
      'provider',
      'requiredTools',
      'permissions',
      'dataEgressType',
      'providerEgressType',
      'requestedWritePaths',
      'assets',
      'generatedCode',
    ]);
    for (const key of Object.getOwnPropertyNames(request)) {
      if (!allowed.has(key)) return `$request has unknown field "${key}"`;
    }
    for (const field of ['runId', 'taskId', 'attemptId']) {
      if (!isValidId(request[field])) return `$request.${field} must be an ASCII identifier`;
    }
    if (!isPlainObject(request.plan)) return '$request.plan must be an object carrying contracts and plan';
    if (request.plan.contracts === undefined || request.plan.plan === undefined) {
      return '$request.plan must carry both contracts and plan';
    }
    const providerCheck = checkProvider(request.provider, '$request.provider');
    if (providerCheck.statusType !== 'Ok') return `$request.provider is not a Provider: ${providerCheck.diagnostics[0].message}`;

    if (request.requiredTools !== undefined && !Array.isArray(request.requiredTools)) {
      return '$request.requiredTools must be an array';
    }
    for (const [index, toolId] of (request.requiredTools ?? []).entries()) {
      if (!isValidId(toolId)) return `$request.requiredTools[${index}] must be an ASCII identifier`;
    }
    if (request.dataEgressType !== undefined && !DATA_EGRESS_TYPES.includes(request.dataEgressType)) {
      return `$request.dataEgressType must be one of ${DATA_EGRESS_TYPES.join(', ')}`;
    }
    if (request.providerEgressType !== undefined && !PROVIDER_EGRESS_TYPES.includes(request.providerEgressType)) {
      return `$request.providerEgressType must be one of ${PROVIDER_EGRESS_TYPES.join(', ')}`;
    }
    if (request.requestedWritePaths !== undefined) {
      if (!Array.isArray(request.requestedWritePaths)) return '$request.requestedWritePaths must be an array';
      for (const [index, entry] of request.requestedWritePaths.entries()) {
        try {
          normalizeWritePath(entry, `$request.requestedWritePaths[${index}]`);
        } catch (error) {
          return error.message;
        }
      }
    }
    if (request.assets !== undefined) {
      if (!Array.isArray(request.assets)) return '$request.assets must be an array';
      for (const [index, asset] of request.assets.entries()) {
        if (!isPlainObject(asset)) return `$request.assets[${index}] must be an object`;
        if (typeof asset.assetId !== 'string' || asset.assetId.length === 0) {
          return `$request.assets[${index}].assetId must be a non-empty string`;
        }
        if (!DATA_EGRESS_TYPES.includes(asset.dataEgressType)) {
          return `$request.assets[${index}].dataEgressType must be one of ${DATA_EGRESS_TYPES.join(', ')}`;
        }
        for (const key of Object.getOwnPropertyNames(asset)) {
          if (!['assetId', 'dataEgressType'].includes(key)) return `$request.assets[${index}] has unknown field "${key}"`;
        }
      }
    }
    if (request.generatedCode !== undefined && request.generatedCode !== null) {
      const generated = request.generatedCode;
      if (!isPlainObject(generated)) return '$request.generatedCode must be an object';
      for (const key of Object.getOwnPropertyNames(generated)) {
        if (!['scriptContent', 'scriptDigest', 'codeReviewId', 'generatorProviderId'].includes(key)) {
          return `$request.generatedCode has unknown field "${key}"`;
        }
      }
      const hasContent = generated.scriptContent !== undefined;
      const hasDigest = generated.scriptDigest !== undefined;
      if (hasContent === hasDigest) return '$request.generatedCode must carry exactly one of scriptContent or scriptDigest';
      if (hasContent && typeof generated.scriptContent !== 'string') return '$request.generatedCode.scriptContent must be a string';
      if (hasDigest && !/^sha256:[0-9a-f]{64}$/.test(generated.scriptDigest)) {
        return '$request.generatedCode.scriptDigest must be "sha256:" followed by 64 lowercase hex digits';
      }
      if (generated.codeReviewId !== undefined && generated.codeReviewId !== null && !isValidId(generated.codeReviewId)) {
        return '$request.generatedCode.codeReviewId must be an ASCII identifier when present';
      }
      if (generated.generatorProviderId !== undefined && !isValidId(generated.generatorProviderId)) {
        return '$request.generatedCode.generatorProviderId must be an ASCII identifier when present';
      }
    }
    if (request.permissions !== undefined) {
      if (!Array.isArray(request.permissions)) return '$request.permissions must be an array';
      for (const [index, permissionType] of request.permissions.entries()) {
        if (!PERMISSION_TYPES.includes(permissionType)) {
          return `$request.permissions[${index}] must be one of ${PERMISSION_TYPES.join(', ')}`;
        }
      }
    }
    return null;
  }

  // Normalize the request into the shape `evaluate` reads. Malformed input is a
  // rejection; the normalized form is what every later stage sees.
  function normalizeRequest(request) {
    const generated = request.generatedCode;
    let generatedCode = null;
    if (isPlainObject(generated)) {
      const scriptDigest =
        generated.scriptDigest !== undefined ? generated.scriptDigest : sha256Utf8(generated.scriptContent);
      generatedCode = {
        scriptDigest,
        codeReviewId: generated.codeReviewId ?? null,
        generatorProviderId: generated.generatorProviderId ?? (request.provider === undefined ? null : request.provider.offerId),
      };
    }
    return {
      ...request,
      requiredTools: [...(request.requiredTools ?? [])].sort(),
      permissions: normalizePermissionList(request.permissions ?? [], '$request.permissions'),
      requestedWritePaths: (request.requestedWritePaths ?? []).map((entry, index) =>
        normalizeWritePath(entry, `$request.requestedWritePaths[${index}]`),
      ),
      assets: (request.assets ?? []).map((asset) => ({ assetId: asset.assetId, dataEgressType: asset.dataEgressType })),
      generatedCode,
    };
  }

  function describe() {
    return deepFreeze({
      allowedProviderIds: [...allowedProviders.keys()].sort(),
      toolBindings: [...toolBindings.values()].map((entry) => ({ ...entry })).sort((left, right) => left.toolId.localeCompare(right.toolId, 'en')),
      dataEgressType: defaultDataEgressType,
      allowedWritePaths: [...allowedWritePaths],
      providerPermissionCount: providerPermissions.size,
      effectivePermissions: [...allowedProviders.values()]
        .map((provider) => ({ providerId: providerKey(provider), permissions: [...grantedPermissionsOf(provider)] }))
        .sort((left, right) => left.providerId.localeCompare(right.providerId, 'en')),
      codeReviewCount: reviews.size,
    });
  }

  return Object.freeze({
    evaluate,
    approveCodeReview,
    revokeCodeReview,
    reviewOf,
    describe,
  });
}
