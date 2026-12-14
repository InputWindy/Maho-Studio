// Fixtures for the C15 merged geometry inspection.
//
// Everything here is built from triangles and declared frames, so a scene is a plain value:
// it can be translated, rotated and re-expressed in another length unit, and the inspection
// result must stay the same physical measurement. That property is the point of the positive
// case, so the fixtures never bake a machine path, a scene name or a sample count into the
// expectations.
//
// Conventions used by every fixture:
//   * a corridor is built along a 3D polyline, one oriented box per segment for the deck and
//     one per side for the parapet;
//   * the deck top face lies exactly on the polyline, which is what makes the expected
//     penetration depth of an obstruction exactly readable;
//   * an obstruction is declared by the frame of the segment it belongs to, so its depth is
//     measured against the same frame the walkable volume uses.

import { add, cross, dot, lengthOf, normalize, scale, subtract } from '../../../../plugins/geometry-inspection/spatial_kernel.mjs';

export const UP = Object.freeze([0, 0, 1]);

const UNIT_SYSTEM_OF_LENGTH_UNIT = Object.freeze({
  meter: 'METRIC',
  centimeter: 'METRIC',
  millimeter: 'METRIC',
  foot: 'IMPERIAL',
  inch: 'IMPERIAL',
});

const METERS_PER_LENGTH_UNIT = Object.freeze({
  meter: 1,
  centimeter: 0.01,
  millimeter: 0.001,
  foot: 0.3048,
  inch: 0.0254,
});

export function frameOf(direction, up = UP) {
  const along = normalize(direction);
  const lateral = normalize(cross(up, along));
  const normal = normalize(cross(along, lateral));
  return { along, lateral, normal };
}

/**
 * Twelve triangles of an oriented box: eight corners, six quads, two triangles per quad.
 * Winding is outward, but no predicate in the inspection depends on it.
 */
export function boxFromFrame(center, axes, halfExtents) {
  const [a0, a1, a2] = axes;
  const corner = (signX, signY, signZ) => {
    let value = [...center];
    value = add(value, scale(a0, signX * halfExtents[0]));
    value = add(value, scale(a1, signY * halfExtents[1]));
    value = add(value, scale(a2, signZ * halfExtents[2]));
    return value;
  };
  const v = {
    '000': corner(-1, -1, -1),
    '001': corner(-1, -1, 1),
    '010': corner(-1, 1, -1),
    '011': corner(-1, 1, 1),
    '100': corner(1, -1, -1),
    '101': corner(1, -1, 1),
    '110': corner(1, 1, -1),
    '111': corner(1, 1, 1),
  };
  const faces = [
    ['000', '001', '011', '010'],
    ['100', '110', '111', '101'],
    ['000', '100', '101', '001'],
    ['010', '011', '111', '110'],
    ['000', '010', '110', '100'],
    ['001', '101', '111', '011'],
  ];
  const triangles = [];
  for (const [a, b, c, d] of faces) {
    triangles.push([v[a], v[b], v[c]]);
    triangles.push([v[a], v[c], v[d]]);
  }
  return triangles;
}

export function rotationFromAxisAngle(axis, angle) {
  const [x, y, z] = normalize(axis);
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  const oneMinus = 1 - cosine;
  return [
    [cosine + x * x * oneMinus, x * y * oneMinus - z * sine, x * z * oneMinus + y * sine],
    [y * x * oneMinus + z * sine, cosine + y * y * oneMinus, y * z * oneMinus - x * sine],
    [z * x * oneMinus - y * sine, z * y * oneMinus + x * sine, cosine + z * z * oneMinus],
  ];
}

export function applyRotation(rotation, point) {
  return [
    rotation[0][0] * point[0] + rotation[0][1] * point[1] + rotation[0][2] * point[2],
    rotation[1][0] * point[0] + rotation[1][1] * point[1] + rotation[1][2] * point[2],
    rotation[2][0] * point[0] + rotation[2][1] * point[1] + rotation[2][2] * point[2],
  ];
}

export function polylineLength(points) {
  let total = 0;
  for (let index = 0; index < points.length - 1; index += 1) {
    total += lengthOf(subtract(points[index + 1], points[index]));
  }
  return total;
}

function turnAt(points, index) {
  if (index === 0 || index === points.length - 1) return 0;
  const before = normalize(subtract(points[index], points[index - 1]));
  const after = normalize(subtract(points[index + 1], points[index]));
  return Math.acos(Math.max(-1, Math.min(1, dot(before, after))));
}

/**
 * Build a deck and, optionally, a parapet along a polyline.
 *
 * Each segment's box is extended along its own axis by the tangent of half the sharpest turn
 * at its ends, so the union of straight boxes covers the bend without a wedge shaped hole.
 * The parapet is set back by `wallRecess`. That recess is not cosmetic: two straight parapets
 * meeting at a re-entrant corner overlap in a wedge that reaches `cos(turn)` times their
 * offset into the other segment's width, so a parapet closer than `halfWidth / cos(turn)`
 * really does intrude on the inside of a bend. The fixture recesses the parapet past that
 * limit, and the inspection would report it if the fixture did not.
 */
export function corridorGeometry(points, options = {}) {
  const {
    width,
    up = UP,
    deckThickness = 0.3,
    deckLateralExtra = 0.4,
    wallHeight = 2.6,
    wallThickness = 0.3,
    wallRecess = 0.35,
    deckPrefix = 'Deck',
    wallPrefix = 'Wall',
    wallExtension = 0,
  } = options;
  const objects = [];
  const halfWidth = width / 2;
  for (let index = 0; index < points.length - 1; index += 1) {
    const start = points[index];
    const end = points[index + 1];
    const direction = subtract(end, start);
    const length = lengthOf(direction);
    if (!(length > 0)) continue;
    const { along, lateral, normal } = frameOf(direction, up);
    const sharpest = Math.max(turnAt(points, index), turnAt(points, index + 1));
    const deckExtension = (halfWidth + deckLateralExtra) * Math.tan(sharpest / 2) + 0.12;
    const midpoint = scale(add(start, end), 0.5);
    objects.push({
      objectId: `${deckPrefix}${String(index).padStart(2, '0')}`,
      collisionClassType: 'WalkableSupport',
      triangles: boxFromFrame(
        subtract(midpoint, scale(normal, deckThickness / 2)),
        [along, lateral, normal],
        [length / 2 + deckExtension, halfWidth + deckLateralExtra, deckThickness / 2],
      ),
    });
    if (wallHeight > 0) {
      for (const side of [-1, 1]) {
        const lateralOffset = side * (halfWidth + wallRecess + wallThickness / 2);
        objects.push({
          objectId: `${wallPrefix}${String(index).padStart(2, '0')}${side < 0 ? 'L' : 'R'}`,
          collisionClassType: 'SolidObstacle',
          triangles: boxFromFrame(
            add(add(midpoint, scale(normal, wallHeight / 2)), scale(lateral, lateralOffset)),
            [along, lateral, normal],
            [length / 2 + wallExtension, wallThickness / 2, wallHeight / 2],
          ),
        });
      }
    }
  }
  return objects;
}

export function routeOf(routeId, points, options = {}) {
  const {
    width = 3,
    clearanceHeight = 2.4,
    maxSpacing = 0.5,
    minimumSpacing = 0.1,
    maxLateralSpacing = 0.75,
    maxTurnAngle = Math.PI / 36,
    maxSlopeChange = Math.PI / 36,
    supportSearchDepth = 1.0,
    supportHeightTolerance = 0.02,
  } = options;
  return {
    routeId,
    points,
    width,
    clearanceHeight,
    sampling: { maxSpacing, minimumSpacing, maxLateralSpacing, maxTurnAngle, maxSlopeChange },
    tolerances: { supportSearchDepth, supportHeightTolerance },
  };
}

export function sceneDocument(options) {
  const {
    inspectionId,
    lengthUnitType = 'meter',
    scaleLength = 1,
    upAxis = UP,
    objects,
    routes,
    interfaces = [],
    classificationOverrides = {},
    extraObjects = [],
    extraClassifications = [],
  } = options;
  const declarations = [];
  for (const object of objects) {
    const declared = classificationOverrides[object.objectId] ?? object.collisionClassType;
    if (declared === null || declared === undefined) continue;
    declarations.push({ objectId: object.objectId, collisionClassType: declared });
  }
  for (const entry of extraClassifications) declarations.push(entry);
  return {
    inspectionVersion: '1.0.0',
    inspectionId,
    unitSystem: UNIT_SYSTEM_OF_LENGTH_UNIT[lengthUnitType],
    lengthUnitType,
    scaleLength,
    upAxis,
    objects: [
      ...objects.map((object) => ({ objectId: object.objectId, triangles: object.triangles })),
      ...extraObjects.map((object) => ({ objectId: object.objectId, triangles: object.triangles })),
    ],
    objectClassifications: declarations,
    routes,
    interfaces,
  };
}

/** A straight corridor: deck plus two parapets, nothing inside the walkable volume. */
export function straightCorridorScene(options = {}) {
  const length = options.length ?? 12;
  const points = [[0, 0, 0], [length, 0, 0]];
  return sceneDocument({
    inspectionId: options.inspectionId ?? 'straight-corridor',
    objects: corridorGeometry(points, { width: 3, wallHeight: 2.6 }),
    routes: [routeOf('main', points, { ...options.route })],
    interfaces: options.interfaces ?? [],
    extraObjects: options.extraObjects ?? [],
    extraClassifications: options.extraClassifications ?? [],
    lengthUnitType: options.lengthUnitType,
    scaleLength: options.scaleLength,
  });
}

/**
 * A bent platform: three segments with thirty degree turns, a parapet on both sides and one
 * coping stone that overhangs the inside edge of the second segment. Its inner face is
 * 0.45 m inside the walkable width, and nothing of it reaches the centreline.
 */
export function curvedPlatformScene(options = {}) {
  const turn = (options.turnDegrees ?? 30) * (Math.PI / 180);
  const segment = options.segmentLength ?? 6;
  const points = [[0, 0, 0]];
  let heading = 0;
  for (let index = 0; index < 3; index += 1) {
    const previous = points[points.length - 1];
    points.push([
      previous[0] + segment * Math.cos(heading),
      previous[1] + segment * Math.sin(heading),
      0,
    ]);
    heading += turn;
  }
  const objects = corridorGeometry(points, { width: 3, wallHeight: 0.9, wallPrefix: 'Parapet' });
  const objectsWithCoping = [];
  const copingSegment = 1;
  const start = points[copingSegment];
  const end = points[copingSegment + 1];
  const { along, lateral, normal } = frameOf(subtract(end, start));
  const midpoint = scale(add(start, end), 0.5);
  // Lateral extent -1.9 .. -1.05: it rests on the parapet (-1.9 .. -1.6) and reaches
  // 0.45 m inside the walkable width, between 1.4 m and 1.6 m above the deck.
  const copingCenter = add(add(midpoint, scale(lateral, -1.475)), scale(normal, 1.5));
  const coping = {
    objectId: 'CopingInner01',
    collisionClassType: 'SolidObstacle',
    triangles: boxFromFrame(copingCenter, [along, lateral, normal], [1.0, 0.425, 0.1]),
  };
  for (const object of objects) objectsWithCoping.push(object);
  objectsWithCoping.push(coping);
  return sceneDocument({
    inspectionId: options.inspectionId ?? 'curved-platform',
    objects: objectsWithCoping,
    routes: [
      routeOf('bend', points, {
        maxTurnAngle: (options.maxTurnAngleDegrees ?? 10) * (Math.PI / 180),
        maxSlopeChange: (options.maxSlopeChangeDegrees ?? 5) * (Math.PI / 180),
        ...options.route,
      }),
    ],
    lengthUnitType: options.lengthUnitType,
    scaleLength: options.scaleLength,
  });
}

/** The same bent platform with the coping classified as a fog volume instead of a solid. */
export function curvedPlatformFogScene(options = {}) {
  const scene = curvedPlatformScene(options);
  scene.objectClassifications = scene.objectClassifications.map((entry) =>
    entry.objectId === 'CopingInner01' ? { objectId: entry.objectId, collisionClassType: 'VisualOnlyVolume' } : entry,
  );
  return scene;
}

/**
 * A sloped doorway: a flat approach then a twenty degree climb, a lintel whose underside is
 * 0.35 m below the declared clearance and a knee high jamb that reaches 0.6 m in from the
 * right hand wall.
 */
export function slopedDoorwayScene(options = {}) {
  const slope = 20 * (Math.PI / 180);
  const points = [
    [0, 0, 0],
    [3, 0, 0],
    [3 + 6.5 * Math.cos(slope), 0, 6.5 * Math.sin(slope)],
  ];
  const objects = corridorGeometry(points, { width: 3, wallHeight: 2.6 });
  const climbStart = points[1];
  const climbDirection = normalize(subtract(points[2], points[1]));
  const climb = frameOf(climbDirection);
  const surfaceAt = (distance) => add(climbStart, scale(climb.along, distance));
  const lintel = {
    objectId: 'Lintel',
    collisionClassType: 'SolidObstacle',
    triangles: boxFromFrame(
      add(add(surfaceAt(2.0), scale(climb.normal, 2.1)), scale(climb.lateral, 0.0)),
      [climb.along, climb.lateral, climb.normal],
      [0.2, 1.9, 0.25],
    ),
  };
  const jamb = {
    objectId: 'JambRight',
    collisionClassType: 'SolidObstacle',
    triangles: boxFromFrame(
      add(add(surfaceAt(4.0), scale(climb.normal, 0.5)), scale(climb.lateral, 1.4)),
      [climb.along, climb.lateral, climb.normal],
      [0.6, 0.5, 0.5],
    ),
  };
  objects.push(lintel, jamb);
  return sceneDocument({
    inspectionId: options.inspectionId ?? 'sloped-doorway',
    objects,
    routes: [
      routeOf('climb', points, {
        clearanceHeight: 2.2,
        maxSlopeChange: (options.maxSlopeChangeDegrees ?? 5) * (Math.PI / 180),
        maxTurnAngle: (options.maxTurnAngleDegrees ?? 5) * (Math.PI / 180),
        ...options.route,
      }),
    ],
    lengthUnitType: options.lengthUnitType,
    scaleLength: options.scaleLength,
  });
}

/** A deck with a hole and a raised slab: both support failures are deliberate. */
export function supportGapScene(options = {}) {
  const points = [[0, 0, 0], [9, 0, 0]];
  const frame = frameOf([1, 0, 0]);
  const objects = [];
  objects.push({
    objectId: 'DeckA',
    collisionClassType: 'WalkableSupport',
    triangles: boxFromFrame(
      add([2.425, 0, 0], scale(frame.normal, -0.15)),
      [frame.along, frame.lateral, frame.normal],
      [2.625, 1.9, 0.15],
    ),
  });
  // A hole from x = 5.05 to x = 5.85, then the deck resumes. The edges are offset from the
  // half metre sample grid on purpose: a probe that lands exactly on a deck edge is a
  // measure zero case, and a fixture must not make its verdict depend on one.
  objects.push({
    objectId: 'DeckB',
    collisionClassType: 'WalkableSupport',
    triangles: boxFromFrame(
      add([6.925, 0, 0], scale(frame.normal, -0.15)),
      [frame.along, frame.lateral, frame.normal],
      [1.075, 1.9, 0.15],
    ),
  });
  objects.push({
    objectId: 'DeckC',
    collisionClassType: 'WalkableSupport',
    triangles: boxFromFrame(
      add([8.6, 0, 0], scale(frame.normal, 0.0)),
      [frame.along, frame.lateral, frame.normal],
      [0.9, 1.9, 0.15],
    ),
  });
  return sceneDocument({
    inspectionId: options.inspectionId ?? 'support-gap',
    objects,
    routes: [routeOf('main', points, { ...options.route })],
    lengthUnitType: options.lengthUnitType,
    scaleLength: options.scaleLength,
  });
}

/**
 * Two deck slabs butted together at x = 1. A joint may be clean, open by a gap, offset by a
 * step or closed with the two parts interpenetrating.
 */
export function seamScene(jointType = 'clean', options = {}) {
  const gap = options.gap ?? 0.05;
  const step = options.step ?? 0.05;
  const overlap = options.overlap ?? 0.04;
  const frame = frameOf([1, 0, 0]);
  const halfThickness = 0.15;
  const leftTop = 0;
  const rightTop = jointType === 'step' ? leftTop - step : leftTop;
  const rightStart = 1 + (jointType === 'gap' ? gap : 0) - (jointType === 'interpenetration' ? overlap : 0);
  const left = {
    objectId: 'SlabLeft',
    collisionClassType: 'WalkableSupport',
    triangles: boxFromFrame(
      add([-1.2, 0, leftTop - halfThickness], [0, 0, 0]),
      [frame.along, frame.lateral, frame.normal],
      [2.2, 1.9, halfThickness],
    ),
  };
  const rightCenterX = (rightStart + 4.4) / 2;
  const right = {
    objectId: 'SlabRight',
    collisionClassType: 'WalkableSupport',
    triangles: boxFromFrame(
      [rightCenterX, 0, rightTop - halfThickness],
      [frame.along, frame.lateral, frame.normal],
      [(4.4 - rightStart) / 2, 1.9, halfThickness],
    ),
  };
  const interfaceEntry = {
    interfaceId: 'joint',
    position: [1, 0, 0],
    normal: [1, 0, 0],
    spanDirection: [0, 1, 0],
    span: 2.0,
    probeDepth: 0.25,
    sideObjectIds: { a: ['SlabLeft'], b: ['SlabRight'] },
    sampling: { maxSpacing: 0.5, minimumSpacing: 0.1 },
    tolerances: { gap: 0.02, step: 0.02, interpenetration: 0.02 },
  };
  return sceneDocument({
    inspectionId: `seam-${jointType}`,
    objects: [left, right],
    routes: [routeOf('main', [[-3, 0, 0], [4, 0, 0]], { width: 3, clearanceHeight: 2.2, ...options.route })],
    interfaces: [interfaceEntry],
    lengthUnitType: options.lengthUnitType,
    scaleLength: options.scaleLength,
  });
}

// ---------------------------------------------------------------------------------------------
// Rigid transforms and unit changes, used to prove the answer is a physical measurement
// ---------------------------------------------------------------------------------------------

function transformPoint(rotation, translation, point) {
  const rotated = applyRotation(rotation, point);
  return [rotated[0] + translation[0], rotated[1] + translation[1], rotated[2] + translation[2]];
}

/**
 * Move, rotate and optionally rescale a scene.
 *
 * The up axis is rotated with everything else, so a scene that is tipped over is inspected in
 * its own frame. Length values divided by `rescale` keep the same physical meaning; the
 * document's `scaleLength` is adjusted by the caller through `lengthUnitType`.
 */
export function transformScene(scene, options = {}) {
  const { rotation = [[1, 0, 0], [0, 1, 0], [0, 0, 1]], translation = [0, 0, 0] } = options;
  const transform = (point) => transformPoint(rotation, translation, point);
  return {
    ...scene,
    upAxis: applyRotation(rotation, scene.upAxis),
    objects: scene.objects.map((object) => ({
      ...object,
      triangles: object.triangles.map((triangle) => triangle.map(transform)),
    })),
    routes: scene.routes.map((route) => ({ ...route, points: route.points.map(transform) })),
    interfaces: (scene.interfaces ?? []).map((entry) => ({
      ...entry,
      position: transform(entry.position),
      normal: applyRotation(rotation, entry.normal),
      spanDirection: applyRotation(rotation, entry.spanDirection),
    })),
  };
}

/**
 * Re-express a scene in another length unit.
 *
 * Every length is multiplied by `factor` and `scaleLength` is set to the metres per unit of
 * the new unit, so `coordinate * scaleLength` (the physical metres) is unchanged.
 */
export function convertSceneUnit(scene, lengthUnitType) {
  const metersPerUnit = METERS_PER_LENGTH_UNIT[lengthUnitType];
  // Keep the physical size: a coordinate is multiplied by the ratio of the old and new
  // metres-per-unit, so `coordinate * scaleLength` is unchanged.
  const factor = scene.scaleLength / metersPerUnit;
  const convert = (value) => value * factor;
  const convertPoint = (point) => point.map(convert);
  return {
    ...scene,
    unitSystem: UNIT_SYSTEM_OF_LENGTH_UNIT[lengthUnitType],
    lengthUnitType,
    scaleLength: metersPerUnit,
    objects: scene.objects.map((object) => ({
      ...object,
      triangles: object.triangles.map((triangle) => triangle.map(convertPoint)),
    })),
    routes: scene.routes.map((route) => ({
      ...route,
      points: route.points.map(convertPoint),
      width: convert(route.width),
      clearanceHeight: convert(route.clearanceHeight),
      sampling: {
        maxSpacing: convert(route.sampling.maxSpacing),
        minimumSpacing: convert(route.sampling.minimumSpacing),
        maxLateralSpacing: convert(route.sampling.maxLateralSpacing),
        maxTurnAngle: route.sampling.maxTurnAngle,
        maxSlopeChange: route.sampling.maxSlopeChange,
      },
      tolerances: {
        supportSearchDepth: convert(route.tolerances.supportSearchDepth),
        supportHeightTolerance: convert(route.tolerances.supportHeightTolerance),
      },
    })),
    interfaces: (scene.interfaces ?? []).map((entry) => ({
      ...entry,
      position: convertPoint(entry.position),
      span: convert(entry.span),
      probeDepth: convert(entry.probeDepth),
      sideObjectIds: { ...entry.sideObjectIds },
      sampling: {
        maxSpacing: convert(entry.sampling.maxSpacing),
        minimumSpacing: convert(entry.sampling.minimumSpacing),
      },
      tolerances: {
        gap: convert(entry.tolerances.gap),
        step: convert(entry.tolerances.step),
        interpenetration: convert(entry.tolerances.interpenetration),
      },
    })),
  };
}

/** A compact, unit free description of what an inspection found, for cross variant equality. */
export function findingSignatures(result) {
  return result.findings.map((finding) =>
    [
      finding.codeType,
      finding.detailType,
      finding.routeId ?? '',
      finding.interfaceId ?? '',
      finding.objectId ?? '',
      String(finding.hitCount),
    ].join('|'),
  );
}

export function volumeHitSignatures(result) {
  return result.fullVolumeIntersection.hits.map((hit) =>
    [
      hit.objectId,
      hit.arcLength.meters.toFixed(9),
      hit.penetrationDepth.meters.toFixed(9),
      hit.lateralOffset.meters.toFixed(9),
    ].join('|'),
  );
}
