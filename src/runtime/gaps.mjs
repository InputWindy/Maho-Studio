// Structured capability and admission gaps.
//
// A gap is not a failure and not an attempt. It is the durable record that a
// node stopped before dispatch (or handed back a checkpoint without a result)
// and why. RUN_SEMANTICS.md section 2 requires more than a message: the original
// need, the resolved input digest, diagnostics, reproduction material, the
// expected semantics, an acceptance artifact and the condition under which the
// host may resume. `Gap` in the frozen protocol carries only need, inputs,
// diagnostics and acceptance, so the record below is its superset; the protocol
// fields keep their declared meaning and `acceptance` addresses the canonical
// material of this record, which the journal stores as the event payload.

import { canonicalDigest, canonicalize } from '../core/canonical.mjs';
import { GAP_TYPE_TYPES, RESUME_CONDITION_TYPES } from './codes.mjs';

export { GAP_TYPE_TYPES, RESUME_CONDITION_TYPES };

function utf8Length(text) {
  return new TextEncoder().encode(text).length;
}

export function gapMaterial(gap) {
  return {
    gapType: gap.gapType,
    runId: gap.runId,
    taskId: gap.taskId,
    need: gap.need,
    inputs: gap.inputs,
    diagnostics: gap.diagnostics,
    reproduction: gap.reproduction,
    expectedSemantics: gap.expectedSemantics,
    resumeCondition: gap.resumeCondition,
  };
}

// buildGap returns a record whose `acceptance` artifact addresses exactly the
// material above. Nothing is invented: the digest is recomputable from the
// journal payload, and the byte count is the canonical UTF-8 length.
export function buildGap(input) {
  const material = gapMaterial({
    ...input,
    diagnostics: gapDiagnosticsOf(input.gapType, input.diagnostics),
  });
  const text = canonicalize(material);
  const acceptance = {
    content: canonicalDigest(material),
    bytes: utf8Length(text),
    dependencies: [],
  };
  return { ...material, acceptance };
}

export function gapDiagnosticsOf(gapType, diagnostics) {
  if (Array.isArray(diagnostics) && diagnostics.length > 0) return diagnostics;
  return [{ code: gapType, severityType: 'Error', message: `the task stopped on a ${gapType} gap` }];
}
