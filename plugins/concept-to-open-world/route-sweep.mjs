// The host hands sweepPlan to C25 for geometric preflight before native execution.
// This adapter neither imports a second plugin nor grants write permissions.
import { canonicalDigest, isValidDigest, isValidId } from '../../sdk/index.mjs';
import { planWorld, WorldPlanError } from './planner.mjs';

function check(condition, code, path, detail) {
  if (!condition) throw new WorldPlanError(code, path, detail);
}

function fields(record, names, path) {
  check(record && typeof record === 'object'
    && [null, Object.prototype].includes(Object.getPrototypeOf(record))
    && Reflect.ownKeys(record).length === names.length
    && names.every((name) => {
      const descriptor = Object.getOwnPropertyDescriptor(record, name);
      return descriptor?.enumerable && Object.hasOwn(descriptor, 'value');
    }), 'InvalidSweepInput', path, `需要且仅接受字段 ${names.join('、')}`);
}

function point(value, path) {
  check(Array.isArray(value) && value.length === 2 && Number.isFinite(value[0]) && Number.isFinite(value[1]),
    'InvalidProfilePoint', path, '需要两个有限的米制坐标');
  return [value[0], value[1]];
}

function readProfile(profile) {
  fields(profile, ['points', 'origin', 'closed'], 'profile');
  check(typeof profile.closed === 'boolean', 'InvalidProfile', 'profile.closed', '请明确截面是否闭合');
  check(Array.isArray(profile.points) && profile.points.length >= 3,
    'InvalidProfile', 'profile.points', '截面至少需要三个点');
  const origin = point(profile.origin, 'profile.origin');
  const points = Array.from(profile.points, (p, i) => point(p, `profile.points[${i}]`));
  let min = Infinity;
  let max = -Infinity;
  for (const [x] of points) {
    min = Math.min(min, x);
    max = Math.max(max, x);
  }
  const span = max - min;
  check(Number.isFinite(span) && span > 0, 'InvalidProfileWidth', 'profile.points', '截面横向跨度必须为有限正数');
  return { span, profile: { points, origin, closed: profile.closed } };
}

function worldPoint([x, y, z], axis) {
  // Positive quarter turn around X. Keep a canonical positive zero on the new Y axis.
  return axis === 'Y' ? [x, z === 0 ? 0 : -z, y] : [x, y, z];
}

export function prepareRouteSweep(plan, options) {
  fields(options, ['revisionDigest', 'routeId', 'profile'], 'options');
  const { revisionDigest, routeId } = options;
  check(isValidDigest(revisionDigest) && plan?.revisionDigest === revisionDigest,
    'RevisionMismatch', 'revisionDigest', '所选修订与计划不符');
  check(isValidId(routeId), 'InvalidId', 'routeId', '路线标识无效');
  const verified = planWorld(plan.intent, plan.image);
  check(verified.revisionDigest === revisionDigest, 'RevisionMismatch', 'plan.intent', '意图或图像已改变');
  check(canonicalDigest(verified) === canonicalDigest(plan), 'PlanMismatch', 'plan', '提交的派生数据与重新计算的计划不一致');

  const { intent } = verified;
  const route = verified.routes.find((entry) => entry.id === routeId);
  check(route, 'UnknownRoute', 'routeId', `计划中没有路线 ${routeId}`);
  const { span, profile } = readProfile(options.profile);
  const anchors = new Map(intent.anchors.map((a) => [a.id, a.positionMeters]));
  const links = new Map(intent.links.map((link) => [link.id, link]));
  const { anchorIds } = intent.routes.find((entry) => entry.id === routeId);
  const points = anchorIds.map((id) => {
    const position = anchors.get(id);
    check(position !== null, 'MissingPosition', `anchor[${id}]`, '路线锚点尚无世界坐标');
    return worldPoint(position, intent.upAxis);
  });
  const last = points.at(-1);
  check(!points[0].every((value, i) => value === last[i]),
    'ClosedRoute', 'routeId', '此交接只处理起终点分离的开放路线');

  let width;
  for (const [index, segment] of route.segments.entries()) {
    const path = `route[${routeId}].segments[${index}]`;
    check(segment.linkId !== null, 'MissingLink', path, '两锚点缺少有向连接');
    check(segment.lengthMeters > 0, 'CoincidentEndpoints', path, '退化线段不能放样');
    const { widthMeters } = links.get(segment.linkId);
    check(widthMeters !== null, 'MissingWidth', path, '路线宽度未声明');
    width ??= widthMeters;
    check(widthMeters === width, 'VariableWidth', path, '沿途各段的声明宽度必须相同');
  }
  // Compare the result of one floating-point subtraction to a declared decimal.
  // Only the representation error of the span is tolerated, never a design tolerance.
  check(Math.abs(span - width) <= Number.EPSILON * Math.max(span, width),
    'ProfileWidthMismatch', 'profile.points', `截面跨度 ${span} 米与路线宽度 ${width} 米不一致`);

  return {
    revisionDigest, routeId, imageSha256: intent.imageSha256, usageType: intent.usageType,
    sweepPlan: {
      curveId: routeId,
      unitSystem: 'METRIC',
      scaleLength: 1,
      path: { pathType: 'Polyline', points, closed: false },
      profile,
      frameModeType: 'ZUpConstrained',
    },
  };
}
