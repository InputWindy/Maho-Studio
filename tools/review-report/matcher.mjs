// Deterministic before/after alignment.
//
// Frames are grouped by observation identity (viewId + conditionKey) and then
// split into factor cells. Within a cell the frames of the declared revisions
// are compared on the experiment conditions. The result is a closed verdict per
// cell -- Comparable or one of five named disagreements -- and the `reasons`
// list that produced it. Nothing here judges the picture itself.

import {
  ALIGNMENT_TYPE,
  COLOR_CONDITION_KEYS,
  COMPARABILITY_PRECEDENCE,
  COMPARABILITY_TYPE,
  UNSPECIFIED_FACT,
} from './constants.mjs';
import { errorDiagnostic } from './validator.mjs';

const NO_FACTOR_SIGNATURE = '(none)';

function precedenceOf(comparabilityType) {
  const index = COMPARABILITY_PRECEDENCE.indexOf(comparabilityType);
  return index === -1 ? COMPARABILITY_PRECEDENCE.length : index;
}

export function worstComparability(types) {
  let worst = COMPARABILITY_TYPE.comparable;
  for (const type of types) {
    if (precedenceOf(type) < precedenceOf(worst)) worst = type;
  }
  return worst;
}

export function factorSignatureOf(frame) {
  const parts = Object.keys(frame.conditionFacts)
    .filter((key) => key.startsWith('factor.'))
    .sort()
    .map((key) => `${key.slice('factor.'.length)}=${frame.conditionFacts[key]}`);
  return parts.length === 0 ? NO_FACTOR_SIGNATURE : parts.join(';');
}

function sortReason(a, b) {
  if (a.reasonType !== b.reasonType) return precedenceOf(a.reasonType) - precedenceOf(b.reasonType);
  const left = `${a.field ?? ''}|${a.reasonCode}`;
  const right = `${b.field ?? ''}|${b.reasonCode}`;
  return left < right ? -1 : left > right ? 1 : 0;
}

function dedupeReasons(reasons) {
  const seen = new Set();
  const unique = [];
  for (const reason of reasons) {
    const key = `${reason.reasonType}|${reason.reasonCode}|${reason.field ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(reason);
  }
  unique.sort(sortReason);
  return unique;
}

function describeRevisionValues(values) {
  return values.map((entry) => `${entry.revisionId}=${entry.value}`).join(', ');
}

function compareFacts(presentFrames) {
  const reasons = [];
  for (const field of COLOR_CONDITION_KEYS) {
    const values = presentFrames.map((frame) => ({
      revisionId: frame.revisionId,
      value: frame.conditionFacts[field] ?? UNSPECIFIED_FACT,
    }));
    if (new Set(values.map((entry) => entry.value)).size < 2) continue;
    reasons.push({
      reasonType: COMPARABILITY_TYPE.colorTransformMismatch,
      reasonCode: `color.${field}`,
      field,
      message: `${field} differs across revisions (${describeRevisionValues(values)}); these frames do not share an observation transform`,
      revisions: values,
    });
  }

  const conditionFields = new Set();
  for (const frame of presentFrames) {
    for (const key of Object.keys(frame.conditionFacts)) {
      if (COLOR_CONDITION_KEYS.includes(key)) continue;
      conditionFields.add(key);
    }
  }
  for (const field of [...conditionFields].sort()) {
    const values = presentFrames.map((frame) => ({
      revisionId: frame.revisionId,
      value: frame.conditionFacts[field] ?? UNSPECIFIED_FACT,
    }));
    if (new Set(values.map((entry) => entry.value)).size < 2) continue;
    reasons.push({
      reasonType: COMPARABILITY_TYPE.conditionMismatch,
      reasonCode: 'condition.fact',
      field,
      message: `${field} differs across revisions (${describeRevisionValues(values)}); this is not the same experiment condition`,
      revisions: values,
    });
  }
  return reasons;
}

function frameRecord(frame) {
  const asset = frame.asset ?? null;
  return {
    frameId: frame.frameId,
    revisionId: frame.revisionId,
    revisionLabel: frame.revisionLabel ?? frame.revisionId,
    roleType: frame.roleType ?? null,
    label: frame.label,
    viewId: frame.viewId,
    cameraId: frame.cameraId,
    conditionKey: frame.conditionKey,
    approvedForShare: frame.approvedForShare === true,
    dispositionType: asset === null ? null : asset.dispositionType,
    sha256: asset !== null && asset.sha256 !== undefined ? asset.sha256 : frame.declaredSha256 ?? null,
    bytes: asset !== null && asset.bytes !== undefined ? asset.bytes : frame.declaredBytes ?? null,
    mimeType: asset !== null && asset.mimeType !== undefined ? asset.mimeType : frame.declaredMimeType ?? null,
    width: asset === null ? null : asset.width ?? null,
    height: asset === null ? null : asset.height ?? null,
    packagingPath: asset === null ? null : asset.packagingPath ?? null,
    conditions: frame.conditions,
    conditionFacts: frame.conditionFacts,
  };
}

function buildViewReasons({ view, isDeclaredView, framesInGroup }) {
  const reasons = [];
  if (!isDeclaredView) {
    reasons.push({
      reasonType: COMPARABILITY_TYPE.viewMismatch,
      reasonCode: 'view.undeclared',
      field: 'viewId',
      message: `view ${view.viewId} is not one of the declared views; it is reported instead of being paired with another view`,
    });
  }

  const cameraIds = [...new Set(framesInGroup.map((frame) => frame.cameraId).filter((value) => value !== null))].sort();
  if (cameraIds.length > 1) {
    reasons.push({
      reasonType: COMPARABILITY_TYPE.viewMismatch,
      reasonCode: 'view.camera-mismatch',
      field: 'cameraId',
      message: `view ${view.viewId} was rendered by more than one camera (${cameraIds.join(', ')}); frames are not paired across cameras`,
      cameraIds,
      revisions: framesInGroup.map((frame) => ({ revisionId: frame.revisionId, value: frame.cameraId ?? UNSPECIFIED_FACT })),
    });
  } else if (view.cameraId !== null && cameraIds.length === 1 && cameraIds[0] !== view.cameraId) {
    reasons.push({
      reasonType: COMPARABILITY_TYPE.viewMismatch,
      reasonCode: 'view.camera-mismatch',
      field: 'cameraId',
      message: `view ${view.viewId} is declared with camera ${view.cameraId} but the frames use ${cameraIds[0]}`,
      cameraIds,
      revisions: framesInGroup.map((frame) => ({
        revisionId: frame.revisionId,
        value: frame.cameraId ?? UNSPECIFIED_FACT,
      })),
    });
  }
  return reasons;
}

function buildCell({ factorSignature, cellFrames, context }) {
  const { revisions, revisionIndex, groupRevisionIds, groupMissingRevisionIds, viewReasons } = context;
  const present = [...cellFrames].sort(
    (left, right) => (revisionIndex.get(left.revisionId) ?? 0) - (revisionIndex.get(right.revisionId) ?? 0),
  );
  // A view-level disagreement applies to every cell of that view: a cell may
  // never read Comparable while its camera identity differs.
  const reasons = [...viewReasons, ...compareFacts(present)];

  for (const frame of present) {
    if (frame.approvedForShare === true) continue;
    reasons.push({
      reasonType: COMPARABILITY_TYPE.unapprovedAsset,
      reasonCode: 'asset.unapproved',
      field: 'approvedForShare',
      message: `frame ${frame.frameId} is not approved for sharing and can never be packed into a shareable bundle`,
      frameId: frame.frameId,
      revisionId: frame.revisionId,
    });
  }

  if (present.length > 0) {
    if (groupMissingRevisionIds.length > 0) {
      reasons.push({
        reasonType: COMPARABILITY_TYPE.missingFrame,
        reasonCode: 'frame.missing-revision',
        field: 'revisionId',
        message: `revision ${groupMissingRevisionIds.join(', ')} has no frame for this view, so the pair cannot be compared`,
        revisionIds: groupMissingRevisionIds,
      });
    }
    const cellRevisionIds = new Set(present.map((frame) => frame.revisionId));
    const absentFactor = revisions
      .filter((revision) => groupRevisionIds.has(revision.revisionId) && !cellRevisionIds.has(revision.revisionId))
      .map((revision) => revision.revisionId);
    if (absentFactor.length > 0) {
      reasons.push({
        reasonType: COMPARABILITY_TYPE.conditionMismatch,
        reasonCode: 'condition.factor-set',
        field: 'factors',
        message: `factor combination ${factorSignature} exists only for ${present
          .map((frame) => frame.revisionId)
          .join(', ')}; ${absentFactor.join(', ')} rendered a different factor set`,
        revisionIds: absentFactor,
        factorSignature,
      });
    }
  }

  const deduped = dedupeReasons(reasons);
  return {
    cellId: `${context.groupId}|${factorSignature}`,
    groupId: context.groupId,
    factorSignature,
    factorLabel: factorSignature === NO_FACTOR_SIGNATURE ? 'no factor' : factorSignature,
    comparabilityType: worstComparability(deduped.map((reason) => reason.reasonType)),
    reasons: deduped,
    frames: present.map(frameRecord),
  };
}

function buildGroup(bucket, context) {
  const { revisions, viewById, viewsDeclared, revisionIndex } = context;
  const declaredView = viewById.get(bucket.viewId) ?? null;
  const view =
    declaredView === null
      ? { viewId: bucket.viewId, cameraId: null, label: bucket.viewId, order: Number.MAX_SAFE_INTEGER, declared: false }
      : declaredView;
  const groupId = `${bucket.viewId}|${bucket.conditionKey}`;

  const groupRevisionIds = new Set(bucket.frames.map((frame) => frame.revisionId));
  const groupMissingRevisionIds = revisions
    .filter((revision) => !groupRevisionIds.has(revision.revisionId))
    .map((revision) => revision.revisionId);

  const groupReasons = buildViewReasons({
    view,
    isDeclaredView: viewsDeclared ? declaredView !== null : true,
    framesInGroup: bucket.frames,
  });

  if (bucket.frames.length === 0) {
    const revisionIds = revisions.map((revision) => revision.revisionId);
    groupReasons.push({
      reasonType: COMPARABILITY_TYPE.missingFrame,
      reasonCode: 'frame.missing-revision',
      field: 'revisionId',
      message: `no frame exists for the declared view ${bucket.viewId}; expected revisions ${revisionIds.join(', ')}`,
      revisionIds,
    });
  }

  const cellsBySignature = new Map();
  for (const frame of bucket.frames) {
    const signature = factorSignatureOf(frame);
    if (!cellsBySignature.has(signature)) cellsBySignature.set(signature, []);
    cellsBySignature.get(signature).push(frame);
  }

  const diagnostics = [];
  for (const [signature, cellFrames] of cellsBySignature) {
    const seen = new Map();
    for (const frame of cellFrames) {
      if (!seen.has(frame.revisionId)) seen.set(frame.revisionId, []);
      seen.get(frame.revisionId).push(frame.frameId);
    }
    for (const [revisionId, frameIds] of seen) {
      if (frameIds.length <= 1) continue;
      diagnostics.push(
        errorDiagnostic(
          'report.duplicate-frame-slot',
          `view ${bucket.viewId} / condition ${bucket.conditionKey} / factor ${signature} has ${frameIds.length} frames for revision ${revisionId} (${frameIds.join(', ')}); ` +
            'give each frame its own conditionKey or factor set instead of leaving the pairing ambiguous',
          { viewId: bucket.viewId, conditionKey: bucket.conditionKey, revisionId, frameIds },
        ),
      );
    }
  }

  const cells = [...cellsBySignature.entries()]
    .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
    .map(([signature, cellFrames]) =>
      buildCell({
        factorSignature: signature,
        cellFrames,
        context: {
          groupId,
          revisions,
          revisionIndex,
          groupRevisionIds,
          groupMissingRevisionIds,
          viewReasons: groupReasons,
        },
      }),
    );

  const allReasons = dedupeReasons([...groupReasons, ...cells.flatMap((cell) => cell.reasons)]);
  const comparabilityType = worstComparability([
    ...groupReasons.map((reason) => reason.reasonType),
    ...cells.map((cell) => cell.comparabilityType),
  ]);

  return {
    diagnostics,
    record: {
      groupId,
      viewId: bucket.viewId,
      viewLabel: view.label,
      conditionKey: bucket.conditionKey,
      conditionLabel: bucket.conditionKey,
      comparabilityType,
      reasons: allReasons,
      missingRevisionIds: groupMissingRevisionIds,
      cells,
    },
  };
}

export function alignFrames({ frames, revisions, views, viewsDeclared }) {
  const viewById = new Map(views.map((view) => [view.viewId, view]));
  const revisionIndex = new Map(revisions.map((revision, index) => [revision.revisionId, index]));
  const revisionById = new Map(revisions.map((revision) => [revision.revisionId, revision]));

  const enriched = frames.map((frame) => {
    const revision = revisionById.get(frame.revisionId);
    return {
      ...frame,
      revisionLabel: revision === undefined ? frame.revisionId : revision.label,
      roleType: revision === undefined ? null : revision.roleType,
    };
  });

  const buckets = new Map();
  for (const frame of enriched) {
    const key = `${frame.viewId}\u0000${frame.conditionKey}`;
    if (!buckets.has(key)) {
      buckets.set(key, { viewId: frame.viewId, conditionKey: frame.conditionKey, frames: [] });
    }
    buckets.get(key).frames.push(frame);
  }
  if (viewsDeclared === true) {
    for (const view of views) {
      if (view.declared !== true) continue;
      const hasAnyFrame = enriched.some((frame) => frame.viewId === view.viewId);
      if (hasAnyFrame) continue;
      buckets.set(`${view.viewId}\u0000default`, { viewId: view.viewId, conditionKey: 'default', frames: [] });
    }
  }

  const orderOfView = (viewId) => {
    const view = viewById.get(viewId);
    return view === undefined ? Number.MAX_SAFE_INTEGER : view.order;
  };

  const built = [...buckets.values()].map((bucket) =>
    buildGroup(bucket, { revisions, viewById, viewsDeclared, revisionIndex }),
  );
  built.sort((left, right) => {
    const leftView = orderOfView(left.record.viewId);
    const rightView = orderOfView(right.record.viewId);
    if (leftView !== rightView) return leftView - rightView;
    if (left.record.viewId !== right.record.viewId) {
      return left.record.viewId < right.record.viewId ? -1 : 1;
    }
    return left.record.conditionKey < right.record.conditionKey ? -1 : left.record.conditionKey > right.record.conditionKey ? 1 : 0;
  });

  const groups = built.map((entry) => entry.record);
  const diagnostics = built.flatMap((entry) => entry.diagnostics);

  const comparabilityCounts = {};
  for (const type of COMPARABILITY_PRECEDENCE) comparabilityCounts[type] = 0;
  let cellCount = 0;
  const missing = new Set();
  for (const group of groups) {
    comparabilityCounts[group.comparabilityType] += 1;
    for (const revisionId of group.missingRevisionIds) missing.add(revisionId);
    for (const cell of group.cells) {
      cellCount += 1;
      for (const reason of cell.reasons) {
        if (reason.reasonType !== COMPARABILITY_TYPE.missingFrame) continue;
        for (const revisionId of reason.revisionIds ?? []) missing.add(revisionId);
      }
    }
  }

  const cellTypes = groups.flatMap((group) => group.cells.map((cell) => cell.comparabilityType));
  const comparableCellCount = cellTypes.filter((type) => type === COMPARABILITY_TYPE.comparable).length;

  return {
    alignmentType: ALIGNMENT_TYPE,
    version: '1.0.0',
    groups,
    diagnostics,
    summary: {
      groupCount: groups.length,
      cellCount,
      comparableCellCount,
      incomparableCellCount: cellCount - comparableCellCount,
      comparabilityCounts,
      missingRevisionIds: revisions
        .filter((revision) => missing.has(revision.revisionId))
        .map((revision) => revision.revisionId),
    },
  };
}
