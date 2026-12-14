// Comparison request normalization.
//
// A request is data, never behaviour: revisions, observation identities, the
// declared experiment conditions and the asset references. This module only
// shapes that data deterministically. Whether a reference is safe, whether its
// bytes match a digest and whether the asset may be shared are packaging
// questions and are answered by `validator.mjs` and `index.mjs`.

import {
  COLOR_CONDITION_KEYS,
  NAMED_CONDITION_KEYS,
  REQUEST_TYPE,
  ROLE_TYPE_AFTER,
  ROLE_TYPE_BEFORE,
  ROLE_TYPE_REVISION,
  UNSPECIFIED_FACT,
} from './constants.mjs';
import { ReviewReportError, isPlainObject, requireToken } from './validator.mjs';

const ROLE_TYPES = new Set([ROLE_TYPE_BEFORE, ROLE_TYPE_AFTER, ROLE_TYPE_REVISION]);
const FACT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DEFAULT_TITLE = 'Before/after comparison';

function readLabel(value, fallback, label = 'label') {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') {
    throw new ReviewReportError('report.label', `${label} must be a string`);
  }
  const text = value.trim();
  if (text.length === 0) return fallback;
  if (text.length > 200) {
    throw new ReviewReportError('report.label', `${label} must be at most 200 characters`);
  }
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    throw new ReviewReportError('report.label', `${label} must not contain a control character`);
  }
  return text;
}

function readScalar(value, label) {
  if (value === null || value === undefined) return UNSPECIFIED_FACT;
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.length === 0) return UNSPECIFIED_FACT;
    if (/[\u0000-\u001f\u007f]/.test(text)) {
      throw new ReviewReportError('report.condition', `${label} must not contain a control character`);
    }
    return text;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new ReviewReportError('report.condition', `${label} must be a finite number`);
    }
    return String(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  throw new ReviewReportError(
    'report.condition',
    `${label} must be a string, a finite number or a boolean; a condition fact is one comparable value`,
  );
}

function readIntegerOrNull(value, label) {
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ReviewReportError('report.condition', `${label} must be a non-negative safe integer`);
  }
  return value;
}

function readNumberOrNull(value, label) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ReviewReportError('report.condition', `${label} must be a finite number`);
  }
  return value;
}

function normalizeResolution(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const match = /^\s*(\d{1,5})\s*[xX\u00d7]\s*(\d{1,5})\s*$/.exec(value);
    if (match === null) {
      throw new ReviewReportError('report.condition', 'resolution must look like "1920x1080"');
    }
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (width <= 0 || height <= 0) {
      throw new ReviewReportError('report.condition', 'resolution sides must be positive');
    }
    return { width, height };
  }
  if (!isPlainObject(value)) {
    throw new ReviewReportError('report.condition', 'resolution must be an object with width and height');
  }
  const width = value.width;
  const height = value.height;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    throw new ReviewReportError('report.condition', 'resolution.width and resolution.height must be positive integers');
  }
  return { width, height };
}

function readConditionName(value, label) {
  if (typeof value !== 'string' || !FACT_NAME.test(value)) {
    throw new ReviewReportError(
      'report.condition-name',
      `${label} must match ${FACT_NAME.source}; a condition name is a portable token`,
    );
  }
  return value;
}

export function normalizeConditions(raw, revisionId, frameLabel) {
  const source = raw === undefined || raw === null ? {} : raw;
  if (!isPlainObject(source)) {
    throw new ReviewReportError('report.condition', `conditions for ${frameLabel} must be a JSON object`);
  }
  if (source.revisionId !== undefined && source.revisionId !== revisionId) {
    throw new ReviewReportError(
      'report.condition-revision',
      `conditions.revisionId ${JSON.stringify(source.revisionId)} disagrees with the frame revision ${revisionId}`,
    );
  }

  const conditions = {};
  const facts = {};

  const resolution = normalizeResolution(source.resolution);
  conditions.resolution = resolution;
  facts.resolution = resolution === null ? UNSPECIFIED_FACT : `${resolution.width}x${resolution.height}`;

  conditions.samples = readIntegerOrNull(source.samples, 'conditions.samples');
  facts.samples = conditions.samples === null ? UNSPECIFIED_FACT : String(conditions.samples);

  for (const key of COLOR_CONDITION_KEYS) {
    const value = source[key] === null || source[key] === undefined ? null : readScalar(source[key], `conditions.${key}`);
    conditions[key] = value;
    facts[key] = value === null ? UNSPECIFIED_FACT : value;
  }

  conditions.exposure = readNumberOrNull(source.exposure, 'conditions.exposure');
  facts.exposure = conditions.exposure === null ? UNSPECIFIED_FACT : String(conditions.exposure);

  const factors = {};
  if (source.factors !== undefined && source.factors !== null) {
    if (!isPlainObject(source.factors)) {
      throw new ReviewReportError('report.condition', 'conditions.factors must be an object of scalar values');
    }
    for (const name of Object.keys(source.factors).sort()) {
      const key = readConditionName(name, 'a factor name');
      factors[key] = readScalar(source.factors[name], `conditions.factors.${key}`);
    }
  }
  conditions.factors = factors;
  for (const [name, value] of Object.entries(factors)) facts[`factor.${name}`] = value;

  const known = new Set([...COLOR_CONDITION_KEYS, ...NAMED_CONDITION_KEYS, 'factors', 'revisionId']);
  const other = {};
  for (const name of Object.keys(source).sort()) {
    if (known.has(name)) continue;
    const key = readConditionName(name, 'a condition name');
    other[key] = readScalar(source[name], `conditions.${key}`);
  }
  conditions.other = other;
  for (const [name, value] of Object.entries(other)) facts[`other.${name}`] = value;

  return { conditions, facts };
}

function normalizeRevisions(rawRevisions, rawFrames) {
  let entries;
  if (rawRevisions === undefined || rawRevisions === null) {
    const order = [];
    for (const frame of rawFrames) {
      const revisionId = frame === null || typeof frame !== 'object' ? null : frame.revisionId;
      if (typeof revisionId === 'string' && !order.includes(revisionId)) order.push(revisionId);
    }
    entries = order.map((revisionId) => ({ revisionId }));
  } else {
    if (!Array.isArray(rawRevisions) || rawRevisions.length === 0) {
      throw new ReviewReportError('report.request-revisions', 'revisions must be a non-empty array when provided');
    }
    entries = rawRevisions;
  }

  const revisions = [];
  const seen = new Set();
  for (const [index, entry] of entries.entries()) {
    if (!isPlainObject(entry)) {
      throw new ReviewReportError('report.request-revisions', `revisions[${index}] must be an object`);
    }
    const revisionId = requireToken(entry.revisionId, `revisions[${index}].revisionId`);
    if (seen.has(revisionId)) {
      throw new ReviewReportError('report.request-revisions', `revisions[${index}] repeats ${revisionId}`);
    }
    seen.add(revisionId);
    const roleType = entry.roleType === undefined ? null : entry.roleType;
    if (roleType !== null && !ROLE_TYPES.has(roleType)) {
      throw new ReviewReportError(
        'report.request-revisions',
        `revisions[${index}].roleType must be one of ${[...ROLE_TYPES].join(', ')}`,
      );
    }
    revisions.push({
      revisionId,
      label: readLabel(entry.label, revisionId, `revisions[${index}].label`),
      roleType,
      order: index,
    });
  }

  const last = revisions.length - 1;
  for (const [index, revision] of revisions.entries()) {
    if (revision.roleType !== null) continue;
    if (index === 0) revision.roleType = ROLE_TYPE_BEFORE;
    else if (index === last && last > 0) revision.roleType = ROLE_TYPE_AFTER;
    else revision.roleType = ROLE_TYPE_REVISION;
  }
  if (revisions.length === 1) revisions[0].roleType = ROLE_TYPE_BEFORE;

  return { revisions, revisionIds: seen };
}

function normalizeViews(rawViews, rawFrames) {
  if (rawViews === undefined || rawViews === null) {
    const order = [];
    const byId = new Map();
    for (const frame of rawFrames) {
      if (frame === null || typeof frame !== 'object') continue;
      const viewId = frame.viewId;
      if (typeof viewId !== 'string') continue;
      if (!byId.has(viewId)) {
        byId.set(viewId, { viewId, cameraId: null, label: viewId, order: order.length });
        order.push(viewId);
      }
      const record = byId.get(viewId);
      if (record.cameraId === null && typeof frame.cameraId === 'string') record.cameraId = frame.cameraId;
    }
    return { views: order.map((viewId) => ({ ...byId.get(viewId), declared: false })), declared: false };
  }

  if (!Array.isArray(rawViews) || rawViews.length === 0) {
    throw new ReviewReportError('report.request-views', 'views must be a non-empty array when provided');
  }
  const views = [];
  const seen = new Set();
  for (const [index, entry] of rawViews.entries()) {
    if (!isPlainObject(entry)) {
      throw new ReviewReportError('report.request-views', `views[${index}] must be an object`);
    }
    const viewId = requireToken(entry.viewId, `views[${index}].viewId`);
    if (seen.has(viewId)) {
      throw new ReviewReportError('report.request-views', `views[${index}] repeats ${viewId}`);
    }
    seen.add(viewId);
    const cameraId =
      entry.cameraId === undefined || entry.cameraId === null
        ? null
        : requireToken(entry.cameraId, `views[${index}].cameraId`);
    views.push({
      viewId,
      cameraId,
      label: readLabel(entry.label, viewId, `views[${index}].label`),
      order: index,
      declared: true,
    });
  }
  return { views, declared: true };
}

const SOURCE_TYPES = new Set(['Directory', 'ContentStore']);

function normalizeFrame(raw, index, revisionIds) {
  if (!isPlainObject(raw)) {
    throw new ReviewReportError('report.request-frames', `frames[${index}] must be an object`);
  }
  const revisionId = requireToken(raw.revisionId, `frames[${index}].revisionId`);
  if (!revisionIds.has(revisionId)) {
    throw new ReviewReportError(
      'report.request-revision',
      `frames[${index}].revisionId ${revisionId} is not one of the declared revisions`,
    );
  }
  const viewId = requireToken(raw.viewId, `frames[${index}].viewId`);
  const cameraId =
    raw.cameraId === undefined || raw.cameraId === null ? null : requireToken(raw.cameraId, `frames[${index}].cameraId`);
  const conditionKey =
    raw.conditionKey === undefined || raw.conditionKey === null
      ? 'default'
      : requireToken(raw.conditionKey, `frames[${index}].conditionKey`);
  const frameId =
    raw.frameId === undefined || raw.frameId === null
      ? `f${String(index + 1).padStart(3, '0')}`
      : requireToken(raw.frameId, `frames[${index}].frameId`);

  let sourceType = raw.sourceType;
  if (sourceType === undefined || sourceType === null) {
    if (raw.assetPath !== undefined) sourceType = 'Directory';
    else if (raw.content !== undefined) sourceType = 'ContentStore';
  }
  if (!SOURCE_TYPES.has(sourceType)) {
    throw new ReviewReportError(
      'report.request-source',
      `frames[${index}] needs sourceType "Directory" with assetPath, or "ContentStore" with content`,
    );
  }
  if (sourceType === 'Directory' && typeof raw.assetPath !== 'string') {
    throw new ReviewReportError('report.request-source', `frames[${index}] is a Directory frame and needs assetPath`);
  }
  if (sourceType === 'ContentStore' && typeof raw.content !== 'string') {
    throw new ReviewReportError('report.request-source', `frames[${index}] is a ContentStore frame and needs content`);
  }

  const label = readLabel(raw.label, `${viewId} / ${revisionId}`, `frames[${index}].label`);
  const { conditions, facts } = normalizeConditions(raw.conditions, revisionId, `frames[${index}]`);

  return {
    frameId,
    revisionId,
    viewId,
    cameraId,
    conditionKey,
    label,
    sourceType,
    assetPath: sourceType === 'Directory' ? raw.assetPath : null,
    content: sourceType === 'ContentStore' ? raw.content : null,
    dependencies: Array.isArray(raw.dependencies) ? raw.dependencies : [],
    declaredBytes: raw.bytes,
    declaredSha256: raw.sha256,
    declaredMimeType: raw.mimeType,
    approvedForShare: raw.approvedForShare === true,
    conditions,
    conditionFacts: facts,
  };
}

export function normalizeRequest(input) {
  if (!isPlainObject(input)) {
    throw new ReviewReportError('report.request', 'The comparison request must be a JSON object');
  }
  if (input.requestType !== undefined && input.requestType !== REQUEST_TYPE) {
    throw new ReviewReportError('report.request', `requestType must be ${REQUEST_TYPE}`);
  }
  if (!Array.isArray(input.frames) || input.frames.length === 0) {
    throw new ReviewReportError('report.request-frames', 'frames must be a non-empty array');
  }

  const { revisions, revisionIds } = normalizeRevisions(input.revisions, input.frames);
  const { views, declared } = normalizeViews(input.views, input.frames);
  const frames = input.frames.map((raw, index) => normalizeFrame(raw, index, revisionIds));

  const frameIds = new Set();
  for (const frame of frames) {
    if (frameIds.has(frame.frameId)) {
      throw new ReviewReportError('report.request-frames', `frameId ${frame.frameId} is declared more than once`);
    }
    frameIds.add(frame.frameId);
  }

  return {
    requestType: REQUEST_TYPE,
    title: readLabel(input.title, DEFAULT_TITLE, 'title'),
    requestedAt: input.requestedAt === undefined ? null : readLabel(input.requestedAt, null, 'requestedAt'),
    revisions,
    views,
    viewsDeclared: declared,
    frames,
  };
}
