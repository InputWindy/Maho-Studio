// Resource surface of the host dispatch layer.
//
// The quota pool answers "may this attempt start on this device now, and if not,
// why and in which order will it be woken". The cost ledger answers "what did the
// host think it would cost, what did it measure, and why was this provider
// chosen". Neither module talks to a network, a model or a tool: they are policy
// and bookkeeping only.

export {
  LEASE_STATE_TYPES,
  PENDING_REASON_TYPES,
  QUOTA_CODES,
  RESOURCE_DIMENSIONS,
  createQuotaPool,
  devicesFromProbe,
} from './quota_pool.mjs';

export {
  COST_CODES,
  COST_DIMENSION_TYPES,
  COST_RECORD_STATE_TYPES,
  COST_STATUS_TYPES,
  createCostLedger,
} from './cost_ledger.mjs';
