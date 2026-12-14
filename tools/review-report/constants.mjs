// Shared vocabulary for the C14 before/after comparison report.
//
// Every classification field ends in `Type`. The comparability vocabulary is
// closed: a group or cell is exactly one of these values, and the precedence
// below decides which one wins when several facts disagree at once. Nothing in
// this module scores the pictures; it only names objective disagreement.

export const REPORT_VERSION = '1.0.0';

export const REQUEST_TYPE = 'FrameComparisonRequest';
export const MANIFEST_TYPE = 'ComparisonManifest';
export const ALIGNMENT_TYPE = 'FrameAlignment';
export const PAGE_TYPE = 'ComparisonReportPage';
export const VERIFICATION_TYPE = 'ComparisonReportVerification';
export const REPORT_TYPE = 'ComparisonReport';

export const MODE_TYPE_LOCAL = 'Local';
export const MODE_TYPE_PORTABLE = 'PortableSingleFile';

export const ROLE_TYPE_BEFORE = 'Before';
export const ROLE_TYPE_AFTER = 'After';
export const ROLE_TYPE_REVISION = 'Revision';

export const COMPARABILITY_TYPE = Object.freeze({
  comparable: 'Comparable',
  missingFrame: 'MissingFrame',
  viewMismatch: 'ViewMismatch',
  colorTransformMismatch: 'ColorTransformMismatch',
  conditionMismatch: 'ConditionMismatch',
  unapprovedAsset: 'UnapprovedAsset',
});

// Worst first. `UnapprovedAsset` dominates because an asset that may not leave
// the machine is a packaging fact, not just an alignment fact.
export const COMPARABILITY_PRECEDENCE = Object.freeze([
  COMPARABILITY_TYPE.unapprovedAsset,
  COMPARABILITY_TYPE.viewMismatch,
  COMPARABILITY_TYPE.colorTransformMismatch,
  COMPARABILITY_TYPE.conditionMismatch,
  COMPARABILITY_TYPE.missingFrame,
  COMPARABILITY_TYPE.comparable,
]);

// Observation transforms that decide whether two frames may be compared at all.
export const COLOR_CONDITION_KEYS = Object.freeze(['colorTransform', 'viewTransform', 'displayDevice']);

// Remaining named condition fields. Anything else in a frame's `conditions`
// object lands under `other.<name>` and is compared the same way.
export const NAMED_CONDITION_KEYS = Object.freeze(['resolution', 'samples', 'exposure']);

export const DISPOSITION_TYPE = Object.freeze({
  packaged: 'Packaged',
  excludedUnapproved: 'ExcludedUnapproved',
  rejected: 'Rejected',
});

export const SEVERITY_TYPE = Object.freeze({
  error: 'Error',
  warning: 'Warning',
  info: 'Info',
});

// The only image formats that may be packed. A project file, a private log or a
// renamed archive is refused by extension and again by magic bytes.
export const ALLOWED_IMAGE_TYPES = Object.freeze([
  Object.freeze({ extension: '.png', mimeType: 'image/png' }),
  Object.freeze({ extension: '.jpg', mimeType: 'image/jpeg' }),
  Object.freeze({ extension: '.jpeg', mimeType: 'image/jpeg' }),
  Object.freeze({ extension: '.webp', mimeType: 'image/webp' }),
]);

export const UNSPECIFIED_FACT = 'unspecified';
