// Approval phase: bind one human decision to exactly one sealed plan.
//
// An approval is deliberately small. It carries who approved, when the approval was given, when it
// stops being valid, which licences the approver accepted, and the digest of the plan it belongs
// to. It carries no actions of its own: the plan is the work, the approval is the authorisation to
// perform that exact work, and the apply phase refuses anything else.
//
// Three failures are distinguished on purpose, because they need different fixes:
//   * PlanDigestMismatch          the plan itself was edited after it was sealed -> plan again;
//   * ApprovalPlanDigestMismatch  the approval belongs to a different plan        -> approve again;
//   * LicenseNotApproved          the approver did not accept a required licence  -> decide again.

import {
  APPROVAL_SCHEMA_VERSION,
  SetupValidationError,
  assertDigest,
  assertInteger,
  assertIsoTimestamp,
  assertOptionalString,
  assertPlainObject,
  assertString,
  assertStringArray,
  setupDiagnostic,
  setupDiagnosticCodes,
  setupDigest,
} from "../../environment/setup/schema.mjs";
import { assertPlanIntegrity } from "../../environment/setup/planner.mjs";

export const APPROVAL_CHECK_SCHEMA_VERSION = "studio.setup.approval-check/1.0";

/**
 * How long an approval stays valid by default.
 *
 * A setup approval authorises writes to this machine. It should not be a permanent permission: a
 * plan approved days ago describes an inventory that may no longer exist, so the default window is
 * one working day and the caller can shorten it.
 */
export const DEFAULT_APPROVAL_VALIDITY_MS = 8 * 60 * 60 * 1000;

const MINIMUM_APPROVAL_VALIDITY_MS = 60 * 1000;

/** The part of an approval its digest covers: everything but the digest and its derived id. */
export function approvalDigestPayload(approval) {
  const { approvalDigest, approvalId, ...rest } = approval;
  return rest;
}

export function computeApprovalDigest(approval) {
  return setupDigest(approvalDigestPayload(approval));
}

/**
 * Create the approval record for a plan.
 *
 * The plan is re-sealed first: approving a plan whose content no longer matches its digest would
 * authorise work nobody read.
 */
export function createApprovalRecord(plan, approver, options = {}) {
  const checkedPlan = assertPlanIntegrity(plan);
  const value = assertPlainObject(approver, "approver", "must be the person or process approving the plan");
  const approverId = assertString(value.approverId, "approver.approverId", { maxLength: 120 });
  const approvedAt = assertIsoTimestamp(
    options.now ?? value.approvedAt ?? new Date().toISOString(),
    "approval.approvedAt",
  );
  const validityMs = assertInteger(
    value.validForMs ?? options.validForMs ?? DEFAULT_APPROVAL_VALIDITY_MS,
    "approval.validForMs",
    { minimum: MINIMUM_APPROVAL_VALIDITY_MS },
  );
  const approvedLicenses = [
    ...new Set(assertStringArray(value.approvedLicenses ?? [], "approver.approvedLicenses", { maxLength: 80 })),
  ].sort();

  const approval = {
    schemaVersion: APPROVAL_SCHEMA_VERSION,
    approvalId: null,
    planId: checkedPlan.planId,
    planDigest: checkedPlan.planDigest,
    requestDigest: checkedPlan.requestDigest,
    profileType: checkedPlan.profileType,
    approverId,
    approvedLicenses,
    approvedActionIds: checkedPlan.plannedActions.map((action) => action.actionId).sort(),
    approvedAt,
    expiresAt: new Date(Date.parse(approvedAt) + validityMs).toISOString(),
    note: assertOptionalString(value.note, "approver.note", { maxLength: 400 }),
    approvalDigest: null,
  };
  approval.approvalDigest = computeApprovalDigest(approval);
  approval.approvalId = `setup-approval:${approval.approvalDigest.slice(7, 19)}`;
  return approval;
}

/** Re-validate an approval that came from a file or a request. */
export function validateApprovalRecord(input, pointer = "approval") {
  const value = assertPlainObject(input, pointer, "must be an approval record");
  if (value.schemaVersion !== APPROVAL_SCHEMA_VERSION) {
    throw new SetupValidationError(`${pointer}.schemaVersion`, `must be "${APPROVAL_SCHEMA_VERSION}"`);
  }
  assertString(value.approvalId, `${pointer}.approvalId`, { maxLength: 120 });
  assertString(value.planId, `${pointer}.planId`, { maxLength: 120 });
  assertDigest(value.planDigest, `${pointer}.planDigest`);
  assertDigest(value.requestDigest, `${pointer}.requestDigest`);
  assertString(value.profileType, `${pointer}.profileType`, { maxLength: 64 });
  assertString(value.approverId, `${pointer}.approverId`, { maxLength: 120 });
  assertStringArray(value.approvedLicenses, `${pointer}.approvedLicenses`, { maxLength: 80 });
  assertStringArray(value.approvedActionIds, `${pointer}.approvedActionIds`, { maxLength: 160 });
  assertIsoTimestamp(value.approvedAt, `${pointer}.approvedAt`);
  assertIsoTimestamp(value.expiresAt, `${pointer}.expiresAt`);
  assertOptionalString(value.note, `${pointer}.note`, { maxLength: 400 });
  assertDigest(value.approvalDigest, `${pointer}.approvalDigest`);
  if (value.approvalDigest !== computeApprovalDigest(value)) {
    throw new SetupValidationError(`${pointer}.approvalDigest`, "does not match the approval content");
  }
  return value;
}

/**
 * Check an approval against a plan.
 *
 * Returns a report instead of throwing, so a caller can print every reason at once. The apply phase
 * converts a `Rejected` report into a refusal.
 */
export function verifyApproval(plan, approval, options = {}) {
  const verifiedAt = options.now ?? new Date().toISOString();
  const diagnostics = [];
  const reject = (code, message) => diagnostics.push(setupDiagnostic(code, "Error", message));

  let missingLicenses = [];
  let planDigest = null;
  let checkedPlan = null;

  try {
    checkedPlan = assertPlanIntegrity(plan);
    planDigest = checkedPlan.planDigest;
  } catch (error) {
    reject(
      setupDiagnosticCodes.planDigestMismatch,
      error.code === setupDiagnosticCodes.planDigestMismatch
        ? error.message
        : "the plan is not a well formed setup plan, so no approval can be checked against it",
    );
    return {
      schemaVersion: APPROVAL_CHECK_SCHEMA_VERSION,
      statusType: "Rejected",
      verifiedAt,
      planDigest,
      approvalId: approval?.approvalId ?? null,
      approverId: approval?.approverId ?? null,
      missingLicenses,
      diagnostics,
    };
  }

  if (approval === null || approval === undefined) {
    reject(
      setupDiagnosticCodes.approvalMissing,
      "no approval record was supplied; applying a setup plan requires an explicit approval bound to its plan digest",
    );
  } else if (typeof approval !== "object" || Array.isArray(approval)) {
    reject(setupDiagnosticCodes.approvalMissing, "the approval is not an approval record");
  } else {
    if (approval.schemaVersion !== APPROVAL_SCHEMA_VERSION) {
      reject(
        setupDiagnosticCodes.approvalMissing,
        `the approval does not use schema ${APPROVAL_SCHEMA_VERSION}, so it cannot be verified`,
      );
    } else {
      if (approval.approvalDigest !== computeApprovalDigest(approval)) {
        reject(
          setupDiagnosticCodes.approvalDigestMismatch,
          "the approval content does not match its approval digest, so the approved scope is unknown",
        );
      }
      if (typeof approval.approverId !== "string" || approval.approverId === "") {
        reject(setupDiagnosticCodes.approvalMissing, "the approval names no approver");
      }
      if (approval.planDigest !== checkedPlan.planDigest) {
        reject(
          setupDiagnosticCodes.approvalPlanDigestMismatch,
          "the approval was issued for a different plan digest than the plan supplied, so it does not authorise this work",
        );
      }
      const approvedAt = Date.parse(approval.approvedAt);
      const expiresAt = Date.parse(approval.expiresAt);
      const at = Date.parse(verifiedAt);
      if (Number.isNaN(approvedAt) || Number.isNaN(expiresAt)) {
        reject(setupDiagnosticCodes.approvalMissing, "the approval carries no usable validity window");
      } else if (!Number.isNaN(at) && at < approvedAt) {
        reject(
          setupDiagnosticCodes.approvalNotYetValid,
          "the approval is dated in the future relative to this run, so it cannot authorise anything yet",
        );
      } else if (!Number.isNaN(at) && at > expiresAt) {
        reject(
          setupDiagnosticCodes.approvalExpired,
          "the approval has expired; re-run discovery, plan again and obtain a fresh approval",
        );
      }
    }
  }

  const requiredLicenses = Array.isArray(checkedPlan.requiredLicenses) ? checkedPlan.requiredLicenses : [];
  const approvedLicenses = approval !== null && approval !== undefined && Array.isArray(approval.approvedLicenses)
    ? approval.approvedLicenses
    : [];
  missingLicenses = requiredLicenses.filter((license) => !approvedLicenses.includes(license)).sort();
  if (missingLicenses.length > 0) {
    reject(
      setupDiagnosticCodes.licenseNotApproved,
      `the approval does not cover the licence(s) ${missingLicenses.join(", ")} required by the packages in this plan`,
    );
  }

  if (checkedPlan.statusType === "Blocked") {
    reject(
      setupDiagnosticCodes.planBlocked,
      "the plan itself is blocked, so no approval can make it applicable; resolve the blocked items and plan again",
    );
  }

  return {
    schemaVersion: APPROVAL_CHECK_SCHEMA_VERSION,
    statusType: diagnostics.length === 0 ? "Verified" : "Rejected",
    verifiedAt,
    planDigest,
    approvalId: typeof approval?.approvalId === "string" ? approval.approvalId : null,
    approverId: typeof approval?.approverId === "string" ? approval.approverId : null,
    missingLicenses,
    diagnostics,
  };
}
