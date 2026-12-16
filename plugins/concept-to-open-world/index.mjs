// The planning API has no filesystem authority. The project host owns persistence.
import { inspectPng } from './image.mjs';
import { planWorld } from './planner.mjs';
import { renderReview } from './review.mjs';

export { inspectPng, planWorld, renderReview };
export { WorldPlanError } from './planner.mjs';

/** Bind the evidence and planning inputs to the bytes embedded in the review. */
export function prepareReview(intent, pngBytes) {
  const plan = planWorld(intent, inspectPng(pngBytes));
  return { plan, html: renderReview(plan, pngBytes) };
}
