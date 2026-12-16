// Project-local data only. Build a detached snapshot so later caller edits cannot
// change the meaning of already computed revision digests.
import { isValidDigest, isValidId } from '../../sdk/index.mjs';

export class WorldPlanError extends TypeError {
  constructor(code, path, detail) {
    super(`${path}: ${detail}`);
    this.name = 'WorldPlanError';
    this.code = code;
    this.path = path;
  }
}

function requireValue(ok, code, path, detail) {
  if (!ok) throw new WorldPlanError(code, path, detail);
}

function text(value, path) {
  requireValue(typeof value === 'string' && value.isWellFormed(), 'InvalidText', path, '需要有效的文本');
  return value;
}

function label(value, path) {
  requireValue(text(value, path).trim() !== '', 'EmptyText', path, '请填写内容');
  return value;
}

function id(value, path) {
  requireValue(isValidId(value), 'InvalidId', path, '标识应以字母或数字开头，仅含字母、数字、短横线、点和下划线');
  return value;
}

function digest(value, path) {
  requireValue(isValidDigest(value), 'InvalidDigest', path, '需要 sha256 前缀与 64 位小写十六进制摘要');
  return value;
}

function bool(value, path) {
  requireValue(typeof value === 'boolean', 'InvalidBoolean', path, '需要布尔值');
  return value;
}

function choice(...values) {
  return (value, path) => {
    requireValue(values.includes(value), 'InvalidOption', path, `允许值为 ${values.join('、')}`);
    return value;
  };
}

function positive(value, path) {
  requireValue(Number.isFinite(value) && value > 0, 'InvalidLength', path, '需要正的有限米数');
  return value;
}

function dimension(value, path) {
  requireValue(Number.isSafeInteger(value) && value > 0, 'InvalidDimension', path, '图像宽高须为正整数');
  return value;
}

const nullable = (read) => (value, path) => value === null ? null : read(value, path);

function member(value, key, path) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  requireValue(descriptor?.enumerable && Object.hasOwn(descriptor, 'value'), 'MissingField', path, '需要显式 JSON 字段');
  return descriptor.value;
}

function record(fields) {
  const keys = Object.keys(fields);
  return (value, path) => {
    requireValue(value !== null && typeof value === 'object'
      && [Object.prototype, null].includes(Object.getPrototypeOf(value)), 'InvalidRecord', path, '需要 JSON 对象');
    for (const key of Reflect.ownKeys(value)) {
      requireValue(Object.hasOwn(fields, key), 'UnknownField', `${path}.${String(key)}`, '未定义的字段');
    }
    const result = {};
    for (const key of keys) {
      const location = `${path}.${key}`;
      result[key] = fields[key](member(value, key, location), location);
    }
    return result;
  };
}

function list(read, minimum = 0) {
  return (value, path) => {
    requireValue(Array.isArray(value) && value.length >= minimum
      && Reflect.ownKeys(value).length === value.length + 1, 'InvalidList', path, `需要至少 ${minimum} 项的 JSON 数组`);
    return Array.from({ length: value.length }, (_, index) => {
      const location = `${path}[${index}]`;
      return read(member(value, index, location), location);
    });
  };
}

function vector(dimensionCount) {
  return (value, path) => {
    requireValue(Array.isArray(value) && value.length === dimensionCount, 'InvalidDimension', path, `需要 ${dimensionCount} 个坐标`);
    return list((n, location) => {
      requireValue(Number.isFinite(n), 'InvalidCoordinate', location, '坐标必须是有限数字');
      if (dimensionCount === 2) requireValue(n >= 0 && n <= 1, 'InvalidUV', location, '归一化坐标必须在 0 到 1 之间');
      return n === 0 ? 0 : n;
    })(value, path);
  };
}

// Map keys use the same ASCII order on hosts with different locales.
function unique(read, keyOf = (entry) => entry.id, minimum = 0) {
  const readList = list(read, minimum);
  return (value, path) => {
    const entries = new Map();
    for (const [index, entry] of readList(value, path).entries()) {
      const key = keyOf(entry);
      requireValue(!entries.has(key), 'DuplicateId', `${path}[${index}]`, `重复标识 ${key}`);
      entries.set(key, entry);
    }
    return [...entries.keys()].sort().map((key) => entries.get(key));
  };
}

const readImage = record({ sha256: digest, width: dimension, height: dimension });
const readIntent = record({
  version: choice(1),
  title: label,
  imageSha256: digest,
  usageType: choice('LocalReview', 'ProductionPlanning'),
  basis: label,
  upAxis: choice('Y', 'Z'),
  regions: unique(record({ id, label, protected: bool, requiredAssetIds: unique(id, (key) => key) }), undefined, 1),
  anchors: unique(record({
    id, label, regionId: id, uv: nullable(vector(2)), positionMeters: nullable(vector(3)),
    evidenceType: choice('Visible', 'Inferred', 'Unknown'), note: text,
  })),
  sightlines: unique(record({ regionId: id, anchorId: id }), (s) => `${s.regionId}:${s.anchorId}`),
  links: unique(record({ id, from: id, to: id, bidirectional: bool, widthMeters: nullable(positive) })),
  routes: unique(record({ id, label, anchorIds: list(id, 2) })),
  assets: unique(record({ id, digest })),
});

export function readSnapshot(rawIntent, rawImage) {
  const image = readImage(rawImage, 'image');
  const intent = readIntent(rawIntent, 'intent');
  requireValue(intent.imageSha256 === image.sha256, 'ImageDigestMismatch', 'intent.imageSha256', '标注使用的原画与当前原画不一致');
  for (const anchor of intent.anchors) {
    const path = `anchor[${anchor.id}]`;
    requireValue(anchor.evidenceType !== 'Visible' || anchor.uv !== null, 'VisiblePointMissing', path, '可见标注必须给出画面坐标');
    requireValue(anchor.evidenceType !== 'Unknown' || anchor.positionMeters === null, 'UnknownPositionConflict', path, '未知标注不能提供世界点');
  }
  return { intent, image };
}
