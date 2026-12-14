// Declarative verification of an independent Blender readback.
//
// The build process is not evidence. This module compares what a *second* Blender
// process enumerated from the saved bytes against a declaration that was written
// before the build, and it fails the whole verification if anything declared is
// absent, unreadable, unpacked or bound to an unavailable device.
//
// Two rules shape the implementation:
//
//   * a declaration member that is present must be proved; a member that is absent
//     is reported as unasserted rather than silently passing, so a caller can see
//     the difference between "verified" and "not looked at";
//   * a failure is never a single boolean. Every finding keeps its code, the
//     subject it is about and a human sentence, so a rework ticket can be written
//     from the loss report alone.
//
// A cheap positive signal (the build exited 0) is deliberately not accepted
// anywhere: `MissingDeclaredObject`, `MissingCollection`, `MissingInstance`,
// `MissingTextureDependency`, `UnavailableRenderDevice` and `CorruptBlendFile` all
// produce `statusType: "Failed"`.

import { validateExpectedDeclaration } from './recipe_schema.mjs';

export const VERIFICATION_STATUS_TYPES = Object.freeze(['Verified', 'Failed']);

export const LOSS_CODES = Object.freeze({
  missingDeclaredObject: 'MissingDeclaredObject',
  missingCollection: 'MissingCollection',
  missingInstance: 'MissingInstance',
  missingCamera: 'MissingCamera',
  missingMaterial: 'MissingMaterial',
  missingDeclaredTexture: 'MissingDeclaredTexture',
  missingTextureDependency: 'MissingTextureDependency',
  missingLibraryDependency: 'MissingLibraryDependency',
  unavailableRenderDevice: 'UnavailableRenderDevice',
  unverifiedRenderDevice: 'UnverifiedRenderDevice',
  corruptBlendFile: 'CorruptBlendFile',
  missingReadbackDocument: 'MissingReadbackDocument',
  readbackFailed: 'ReadbackFailed',
  unitMismatch: 'UnitMismatch',
  coordinateConventionMismatch: 'CoordinateConventionMismatch',
  engineMismatch: 'EngineMismatch',
  renderDeviceMismatch: 'RenderDeviceMismatch',
  recipeProvenanceMismatch: 'RecipeProvenanceMismatch',
  missingNativeManifest: 'MissingNativeManifest',
  objectTypeMismatch: 'ObjectTypeMismatch',
  objectCollectionMismatch: 'ObjectCollectionMismatch',
  materialSlotMismatch: 'MaterialSlotMismatch',
  sharedDataMismatch: 'SharedDataMismatch',
  instanceTargetMismatch: 'InstanceTargetMismatch',
  cameraParameterMismatch: 'CameraParameterMismatch',
  textureDigestMismatch: 'TextureDigestMismatch',
  packedTextureMissing: 'PackedTextureMissing',
  collectionHierarchyMismatch: 'CollectionHierarchyMismatch',
  degenerateMesh: 'DegenerateMesh',
  invalidCamera: 'InvalidCamera',
  missingBlendFile: 'MissingBlendFile',
});

const LENS_TOLERANCE = 1e-4;
const SCALE_TOLERANCE = 1e-6;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function approximately(left, right, tolerance = LENS_TOLERANCE) {
  if (typeof left !== 'number' || typeof right !== 'number' || !Number.isFinite(left) || !Number.isFinite(right)) return false;
  const scale = Math.max(1, Math.abs(left), Math.abs(right));
  return Math.abs(left - right) <= tolerance * scale;
}

function directoryOf(path) {
  const index = String(path).lastIndexOf('/');
  return index === -1 ? path : String(path).slice(0, index);
}

/** The declared relative path of a readback collection entry. */
function relativePathOf(entry) {
  return typeof entry.relativePath === 'string' ? entry.relativePath : entry.path;
}

function relativeParentPathOf(entry) {
  if (entry.relativeParentPath !== undefined) return entry.relativeParentPath;
  if (entry.parentPath === null || entry.parentPath === undefined) return null;
  return directoryOf(entry.parentPath);
}

function matchesCollectionPath(actualPath, declaredPath) {
  if (typeof actualPath !== 'string' || typeof declaredPath !== 'string') return false;
  return actualPath === declaredPath || actualPath.endsWith(`/${declaredPath}`);
}

class Findings {
  constructor() {
    this.checks = [];
    this.losses = [];
    this.lossKeys = new Set();
    this.missingDeclaredObjects = [];
    this.missingCollections = [];
    this.missingInstances = [];
    this.missingTextures = [];
    this.unavailableDevices = [];
    this.corruptBlendFiles = [];
    this.unasserted = [];
  }

  pass(code, subject, message) {
    this.checks.push({ code, statusType: 'Passed', subject, message: message ?? null });
  }

  warn(code, subject, message) {
    this.checks.push({ code, statusType: 'Warning', subject, message });
  }

  lose(code, subjectType, subject, message, severityType = 'Error') {
    this.checks.push({ code, statusType: severityType === 'Error' ? 'Failed' : 'Warning', subject, message });
    const key = `${code}|${subject}`;
    if (this.lossKeys.has(key)) return;
    this.lossKeys.add(key);
    this.losses.push({ code, severityType, subjectType, subject, message });
  }

  fail(code, subjectType, subject, message) {
    this.lose(code, subjectType, subject, message, 'Error');
  }

  unassertedMember(name) {
    this.unasserted.push(name);
  }

  get failed() {
    return this.losses.some((entry) => entry.severityType === 'Error');
  }

  get counts() {
    const passed = this.checks.filter((entry) => entry.statusType === 'Passed').length;
    const failed = this.checks.filter((entry) => entry.statusType === 'Failed').length;
    const warnings = this.checks.filter((entry) => entry.statusType === 'Warning').length;
    return { checks: this.checks.length, passed, failed, warnings };
  }

  report() {
    return {
      entries: this.losses,
      missingDeclaredObjects: [...new Set(this.missingDeclaredObjects)],
      missingCollections: [...new Set(this.missingCollections)],
      missingInstances: [...new Set(this.missingInstances)],
      missingTextures: [...new Set(this.missingTextures)],
      unavailableDevices: [...new Set(this.unavailableDevices)],
      corruptBlendFiles: [...new Set(this.corruptBlendFiles)],
      unassertedDeclarationMembers: [...new Set(this.unasserted)],
    };
  }
}

function indexReadback(readback) {
  const collections = new Map();
  for (const entry of Array.isArray(readback.collections) ? readback.collections : []) {
    const path = relativePathOf(entry);
    if (path !== '' && !collections.has(path)) collections.set(path, entry);
  }
  const objects = new Map();
  for (const entry of Array.isArray(readback.objects) ? readback.objects : []) objects.set(entry.name, entry);
  const cameras = new Map();
  for (const entry of Array.isArray(readback.cameras) ? readback.cameras : []) cameras.set(entry.name, entry);
  const materials = new Map();
  for (const entry of Array.isArray(readback.materials) ? readback.materials : []) materials.set(entry.name, entry);
  const images = new Map();
  for (const entry of Array.isArray(readback.images) ? readback.images : []) images.set(entry.name, entry);
  return { collections, objects, cameras, materials, images };
}

function compareUnit(findings, readback, expected) {
  if (expected.unit === null) {
    findings.unassertedMember('unit');
    return;
  }
  const declared = expected.unit;
  const actual = isPlainObject(readback.unit) ? readback.unit : {};
  const convention = isPlainObject(readback.coordinateConvention) ? readback.coordinateConvention : {};
  if (declared.unitSystem !== null) {
    if (actual.unitSystem === declared.unitSystem) findings.pass(LOSS_CODES.unitMismatch, 'unit.unitSystem', `${declared.unitSystem} as declared`);
    else findings.fail(LOSS_CODES.unitMismatch, 'UnitSettings', 'unit.unitSystem', `declared ${declared.unitSystem} but the project reports ${String(actual.unitSystem)}`);
  }
  if (declared.scaleLength !== null) {
    if (approximately(actual.scaleLength, declared.scaleLength, SCALE_TOLERANCE)) {
      findings.pass(LOSS_CODES.unitMismatch, 'unit.scaleLength', `${declared.scaleLength} as declared`);
    } else {
      findings.fail(
        LOSS_CODES.unitMismatch,
        'UnitSettings',
        'unit.scaleLength',
        `declared ${declared.scaleLength} but the project reports ${String(actual.scaleLength)}`,
      );
    }
  }
  for (const axisName of ['upAxis', 'forwardAxis']) {
    if (declared[axisName] === null) continue;
    const actualAxis = axisName === 'upAxis' ? convention.upAxis : convention.forwardAxis;
    if (actualAxis === declared[axisName]) {
      findings.pass(LOSS_CODES.coordinateConventionMismatch, `coordinateConvention.${axisName}`, `${declared[axisName]} as declared`);
    } else {
      findings.fail(
        LOSS_CODES.coordinateConventionMismatch,
        'CoordinateConvention',
        `coordinateConvention.${axisName}`,
        `declared ${declared[axisName]} but the readback reports ${String(actualAxis)}`,
      );
    }
  }
}

function compareRender(findings, readback, expected) {
  if (expected.render === null) {
    findings.unassertedMember('render');
    return;
  }
  const render = isPlainObject(readback.render) ? readback.render : {};
  if (expected.render.engineType !== null) {
    if (render.engineType === expected.render.engineType) {
      findings.pass(LOSS_CODES.engineMismatch, 'render.engineType', `${expected.render.engineType} as declared`);
    } else {
      findings.fail(
        LOSS_CODES.engineMismatch,
        'RenderEngine',
        'render.engineType',
        `declared ${expected.render.engineType} but the project reports ${String(render.engineType)}`,
      );
    }
  }
  if (expected.render.deviceType === null) return;
  const declaredDevice = expected.render.deviceType;
  const availableTypes = Array.isArray(render.availableDeviceTypes) ? render.availableDeviceTypes : [];
  if (availableTypes.length > 0 && !availableTypes.includes(declaredDevice)) {
    findings.unavailableDevices.push(declaredDevice);
    findings.fail(
      LOSS_CODES.unavailableRenderDevice,
      'RenderDevice',
      declaredDevice,
      `the declaration requires the ${declaredDevice} device, which this Blender process does not enumerate (${availableTypes.join(', ')})`,
    );
  }
  const recordedDevice = render.requiredDeviceType;
  if (recordedDevice === undefined || recordedDevice === null) {
    findings.fail(
      LOSS_CODES.unverifiedRenderDevice,
      'RenderDevice',
      declaredDevice,
      'the project carries no build manifest, so the device it was built with cannot be verified',
    );
    return;
  }
  if (recordedDevice !== declaredDevice) {
    findings.unavailableDevices.push(recordedDevice);
    findings.fail(
      LOSS_CODES.renderDeviceMismatch,
      'RenderDevice',
      declaredDevice,
      `declared ${declaredDevice} but the project records ${String(recordedDevice)}`,
    );
    return;
  }
  if (render.requiredDeviceVerified === false) {
    findings.unavailableDevices.push(declaredDevice);
    findings.fail(LOSS_CODES.unavailableRenderDevice, 'RenderDevice', declaredDevice, `the project records that ${declaredDevice} was not available when it was built`);
    return;
  }
  findings.pass(LOSS_CODES.unavailableRenderDevice, 'render.deviceType', `${declaredDevice} verified`);
}

function compareCollections(findings, readbackIndex, expected) {
  if (expected.collections.length === 0) {
    findings.unassertedMember('collections');
    return;
  }
  for (const declared of expected.collections) {
    const actual = readbackIndex.collections.get(declared.path);
    if (actual === undefined) {
      findings.missingCollections.push(declared.path);
      findings.fail(LOSS_CODES.missingCollection, 'Collection', declared.path, `the declared collection ${declared.path} is not in the project`);
      continue;
    }
    const actualParent = relativeParentPathOf(actual);
    if (declared.parentPath !== actualParent) {
      findings.fail(
        LOSS_CODES.collectionHierarchyMismatch,
        'Collection',
        declared.path,
        `the collection ${declared.path} is declared below ${declared.parentPath === null ? 'the scene root' : declared.parentPath} but the project links it below ${actualParent === null ? 'the scene root' : actualParent}`,
      );
    } else {
      findings.pass(LOSS_CODES.missingCollection, `collections.${declared.path}`, 'present below its declared parent');
    }
    for (const objectName of declared.objectNames) {
      const members = Array.isArray(actual.objectNames) ? actual.objectNames : [];
      if (!members.includes(objectName)) {
        findings.fail(
          LOSS_CODES.objectCollectionMismatch,
          'Collection',
          `${declared.path}/${objectName}`,
          `the object ${objectName} is declared as a direct member of ${declared.path} but the project does not link it there`,
        );
      }
    }
  }
}

function compareObjects(findings, readbackIndex, expected) {
  if (expected.objects.length === 0) {
    findings.unassertedMember('objects');
    return;
  }
  for (const declared of expected.objects) {
    const actual = readbackIndex.objects.get(declared.name);
    if (actual === undefined) {
      findings.missingDeclaredObjects.push(declared.name);
      findings.fail(LOSS_CODES.missingDeclaredObject, 'Object', declared.name, `the declared object ${declared.name} is not in the project`);
      continue;
    }
    if (declared.objectType !== null && actual.objectType !== declared.objectType) {
      findings.fail(
        LOSS_CODES.objectTypeMismatch,
        'Object',
        declared.name,
        `the object ${declared.name} is declared as ${declared.objectType} but the project reports ${String(actual.objectType)}`,
      );
      continue;
    }
    findings.pass(LOSS_CODES.missingDeclaredObject, `objects.${declared.name}`, `present as ${String(actual.objectType)}`);
    const slotNames = Array.isArray(actual.mesh?.materialNames) ? actual.mesh.materialNames : [];
    for (const materialName of declared.materialNames) {
      if (!slotNames.includes(materialName)) {
        findings.fail(
          LOSS_CODES.materialSlotMismatch,
          'Object',
          `${declared.name}:${materialName}`,
          `the object ${declared.name} is declared to carry the material ${materialName} but the project has no such slot`,
        );
      }
    }
    const sharedWith = Array.isArray(actual.mesh?.sharedWithObjectNames) ? actual.mesh.sharedWithObjectNames : [];
    for (const peer of declared.sharedDataWith) {
      if (!sharedWith.includes(peer)) {
        findings.fail(
          LOSS_CODES.sharedDataMismatch,
          'Object',
          `${declared.name}:${peer}`,
          `the object ${declared.name} is declared to share its data block with ${peer} but the project links separate data`,
        );
      }
    }
    if (declared.sharedDataWith.length > 0) {
      findings.pass(LOSS_CODES.sharedDataMismatch, `objects.${declared.name}.sharedDataWith`, sharedWith.join(', '));
    }
  }
}

function compareInstances(findings, readbackIndex, expected) {
  if (expected.instances.length === 0) {
    findings.unassertedMember('instances');
    return;
  }
  for (const declared of expected.instances) {
    const actual = readbackIndex.objects.get(declared.name);
    if (actual === undefined) {
      findings.missingInstances.push(declared.name);
      findings.fail(LOSS_CODES.missingInstance, 'Instance', declared.name, `the declared collection instance ${declared.name} is not in the project`);
      continue;
    }
    if (actual.instanceType !== declared.instanceType) {
      findings.missingInstances.push(declared.name);
      findings.fail(
        LOSS_CODES.missingInstance,
        'Instance',
        declared.name,
        `the object ${declared.name} is declared as a ${declared.instanceType} instance but the project reports ${String(actual.instanceType)}`,
      );
      continue;
    }
    if (!matchesCollectionPath(actual.instanceCollectionPath, declared.sourceCollection)) {
      findings.fail(
        LOSS_CODES.instanceTargetMismatch,
        'Instance',
        declared.name,
        `the instance ${declared.name} is declared to instance ${declared.sourceCollection} but the project points at ${String(actual.instanceCollectionPath)}`,
      );
      continue;
    }
    findings.pass(LOSS_CODES.missingInstance, `instances.${declared.name}`, `instances ${declared.sourceCollection}`);
  }
}

function compareCameras(findings, readbackIndex, expected) {
  if (expected.cameras.length === 0) {
    findings.unassertedMember('cameras');
    return;
  }
  for (const declared of expected.cameras) {
    const actual = readbackIndex.cameras.get(declared.name);
    if (actual === undefined) {
      findings.fail(LOSS_CODES.missingCamera, 'Camera', declared.name, `the declared camera ${declared.name} is not in the project`);
      continue;
    }
    let consistent = true;
    if (declared.lensMm !== null && !approximately(actual.lensMm, declared.lensMm)) {
      consistent = false;
      findings.fail(
        LOSS_CODES.cameraParameterMismatch,
        'Camera',
        `${declared.name}:lensMm`,
        `the camera ${declared.name} is declared with ${declared.lensMm} mm but the project reports ${String(actual.lensMm)} mm`,
      );
    }
    if (declared.clipStart !== null && !approximately(actual.clipStart, declared.clipStart)) {
      consistent = false;
      findings.fail(
        LOSS_CODES.cameraParameterMismatch,
        'Camera',
        `${declared.name}:clipStart`,
        `the camera ${declared.name} is declared with a clip start of ${declared.clipStart} but the project reports ${String(actual.clipStart)}`,
      );
    }
    if (declared.clipEnd !== null && !approximately(actual.clipEnd, declared.clipEnd)) {
      consistent = false;
      findings.fail(
        LOSS_CODES.cameraParameterMismatch,
        'Camera',
        `${declared.name}:clipEnd`,
        `the camera ${declared.name} is declared with a clip end of ${declared.clipEnd} but the project reports ${String(actual.clipEnd)}`,
      );
    }
    if (consistent) findings.pass(LOSS_CODES.missingCamera, `cameras.${declared.name}`, 'present with the declared optics');
  }
}

function imagesByName(readbackIndex, material) {
  const byName = new Map();
  for (const texture of Array.isArray(material.textures) ? material.textures : []) {
    if (typeof texture.imageName === 'string') byName.set(texture.imageName, texture);
  }
  return byName;
}

function compareMaterials(findings, readbackIndex, expected) {
  if (expected.materials.length === 0) {
    findings.unassertedMember('materials');
    return;
  }
  for (const declared of expected.materials) {
    const actual = readbackIndex.materials.get(declared.name);
    if (actual === undefined) {
      findings.fail(LOSS_CODES.missingMaterial, 'Material', declared.name, `the declared material ${declared.name} is not in the project`);
      continue;
    }
    findings.pass(LOSS_CODES.missingMaterial, `materials.${declared.name}`, 'present');
    const bound = imagesByName(readbackIndex, actual);
    for (const texture of declared.textures) {
      const instance = bound.get(texture.imageName);
      if (instance === undefined) {
        findings.missingTextures.push(texture.imageName);
        findings.fail(
          LOSS_CODES.missingDeclaredTexture,
          'Material',
          `${declared.name}:${texture.imageName}`,
          `the material ${declared.name} is declared to use the image ${texture.imageName} but the project binds no such node`,
        );
        continue;
      }
      if (texture.packImages === true && instance.packed !== true) {
        findings.missingTextures.push(texture.imageName);
        findings.fail(
          LOSS_CODES.packedTextureMissing,
          'Image',
          texture.imageName,
          `the image ${texture.imageName} is declared as packed into the project but the readback finds an external reference`,
        );
        continue;
      }
      const image = readbackIndex.images.get(texture.imageName);
      const digest = instance.packedSha256 ?? image?.packedSha256 ?? null;
      if (texture.sha256 !== null) {
        if (digest !== texture.sha256) {
          findings.fail(
            LOSS_CODES.textureDigestMismatch,
            'Image',
            texture.imageName,
            `the declared packed bytes of ${texture.imageName} are ${texture.sha256} but the project carries ${String(digest)}`,
          );
          continue;
        }
        findings.pass(LOSS_CODES.textureDigestMismatch, `materials.${declared.name}.${texture.imageName}`, 'packed bytes match the declaration');
        continue;
      }
      findings.pass(LOSS_CODES.missingDeclaredTexture, `materials.${declared.name}.${texture.imageName}`, 'bound as declared');
    }
  }
}

function mergeReadbackLoss(findings, readback) {
  const report = isPlainObject(readback.lossReport) ? readback.lossReport : null;
  if (report === null) {
    findings.warn('ReadbackWithoutLossReport', 'readback', 'the readback document carries no loss report');
    return;
  }
  for (const entry of Array.isArray(report.entries) ? report.entries : []) {
    if (!isPlainObject(entry) || typeof entry.code !== 'string') continue;
    const severityType = entry.severityType === 'Warning' ? 'Warning' : 'Error';
    const subject = typeof entry.subject === 'string' ? entry.subject : 'project';
    findings.lose(entry.code, typeof entry.subjectType === 'string' ? entry.subjectType : 'Project', subject, String(entry.message ?? ''), severityType);
  }
  for (const name of Array.isArray(report.missingTextureNames) ? report.missingTextureNames : []) findings.missingTextures.push(name);
}

/**
 * Compare one independent readback against one declaration.
 *
 * `options.recipeDigest` lets the session bind the readback to the exact recipe
 * document it was verified against; when the declaration already carries a digest
 * the two must agree, because a declaration that describes a different recipe is
 * not evidence about this build.
 */
export function verifyReadbackAgainstDeclaration(readback, expected, options = {}) {
  const findings = new Findings();
  const declaredDigest =
    expected !== null && typeof expected === 'object' && expected.recipeDigest !== undefined ? expected.recipeDigest : null;
  const boundDigest = options.recipeDigest ?? declaredDigest ?? null;

  if (!isPlainObject(readback)) {
    findings.fail(LOSS_CODES.missingReadbackDocument, 'Project', 'readback', 'no readback document was supplied, so nothing was verified');
    return result(findings);
  }
  if (readback.statusType !== 'Read') {
    findings.fail(
      LOSS_CODES.readbackFailed,
      'Project',
      'readback',
      `the independent readback did not read a project (status ${String(readback.statusType)}, error ${String(readback.errorType)})`,
    );
    if (readback.errorType === 'CorruptBlendFile') findings.corruptBlendFiles.push(String(readback.filePath ?? 'project'));
  }
  let declaration;
  try {
    declaration = expected === null || expected === undefined ? null : validateExpectedDeclaration(expected);
  } catch (error) {
    findings.fail('DeclarationInvalid', 'Declaration', 'expected', error instanceof Error ? error.message : String(error));
    return result(findings);
  }
  if (declaration === null) {
    findings.fail('DeclarationInvalid', 'Declaration', 'expected', 'no expected declaration was supplied, so completeness cannot be asserted');
    return result(findings);
  }

  mergeReadbackLoss(findings, readback);

  if (boundDigest !== null) {
    const manifest = readback.nativeManifestStatusType === 'Present' && isPlainObject(readback.nativeManifest) ? readback.nativeManifest : null;
    if (manifest === null) {
      findings.fail(
        LOSS_CODES.missingNativeManifest,
        'Project',
        'nativeManifest',
        `the project carries no readable native manifest (${String(readback.nativeManifestStatusType)}), so the recipe it was built from cannot be proved`,
      );
    } else if (manifest.recipeDigest !== boundDigest) {
      findings.fail(
        LOSS_CODES.recipeProvenanceMismatch,
        'Project',
        'nativeManifest.recipeDigest',
        `the verified recipe is ${boundDigest} but the project records ${String(manifest.recipeDigest)}`,
      );
    } else {
      findings.pass(LOSS_CODES.recipeProvenanceMismatch, 'nativeManifest.recipeDigest', 'the project records the verified recipe');
    }
  }

  compareUnit(findings, readback, declaration);
  compareRender(findings, readback, declaration);
  const index = indexReadback(readback);
  compareCollections(findings, index, declaration);
  compareObjects(findings, index, declaration);
  compareInstances(findings, index, declaration);
  compareCameras(findings, index, declaration);
  compareMaterials(findings, index, declaration);

  return result(findings);
}

function result(findings) {
  const counts = findings.counts;
  return {
    statusType: findings.failed ? 'Failed' : 'Verified',
    checkCount: counts.checks,
    passedCount: counts.passed,
    failedCount: counts.failed,
    warningCount: counts.warnings,
    checks: findings.checks,
    lossReport: findings.report(),
    verifiedAtUtc: new Date().toISOString(),
  };
}
