// Host control plane. These declarations are not exported by the plugin SDK.
import type {
  Attempt, ContractSet, Decision, Diagnostic, Dict, Digest, Grant, Id,
  Intent, Json, Lease, Need, OperatorDef, Outcome, Output, Plan,
  PluginManifest, Proposal, Provider, Reconciliation, Ref, Resolution, Result, ReviewRequest,
  Target, Time, UInt, Value,
} from '../core/protocol-v1.d.ts'

export type TaskState =
  | "Pending" | "Ready" | "Running" | "Stopping" | "Suspended"
  | "Reconciling" | "Succeeded" | "Failed" | "Blocked" | "Cancelled" | "Superseded"
export type RunView = {
  runId: Id, revision: UInt, seq: UInt,
  statusType: "Open" | "Stopping" | "Closed",
  tasks: Dict<TaskState>, remaining: Dict<UInt>
}
export type Command = { commandId: Id, runId: Id, expectedSeq: UInt }
export type Catalog = {
  contracts: ContractSet, manifests: PluginManifest[],
  providers: Provider[]
}
export type Receipt = {
  attempt: Attempt, operator: Ref, provider: Provider, actorId: Id,
  inputs: Dict<Value>, grantId: Id, digest: Digest,
  resolutionType: "Executed" | "Reused" | "Reconciled",
  dispositionType: "Accepted" | "Rejected" | "Interrupted" | "Unconfirmed",
  diagnostics: Diagnostic[], result?: Outcome, reconciliation?: Reconciliation,
  operationId?: Id, reusedFrom?: Attempt
}
export type EventRecord = {
  runId: Id, seq: UInt, eventId: Id, eventType: Id, at: Time,
  actorId: Id, taskId?: Id, attemptId?: Id, commandId?: Id,
  payload: Digest, previous?: Digest
}
export interface Core {
  validate(contracts: ContractSet, value: Value): Result<Value>
  checkGraph(contracts: ContractSet, plan: Plan): Result<Plan>
  checkOutputs(operator: OperatorDef, output: Output, contracts: ContractSet): Result<Output>
}
export interface Registry {
  assemble(catalog: Catalog): Result<Catalog>
  resolve(catalog: Catalog, need: Need, allowed: Provider[]): Resolution
}
export interface Runtime {
  open(commandId: Id, plan: Plan, policy: Digest): Promise<Result<RunView>>
  append(cmd: Command, proposal: Proposal): Promise<Result<RunView>>
  bind(cmd: Command, grant: Grant): Promise<Result<RunView>>
  revoke(cmd: Command, grantId: Id): Promise<Result<RunView>>
  review(runId: Id, taskId: Id, gateId: Id): Promise<Result<ReviewRequest>>
  decide(cmd: Command, decision: Decision): Promise<Result<RunView>>
  suspend(cmd: Command, taskId: Id): Promise<Result<RunView>>
  resume(cmd: Command, taskId: Id): Promise<Result<RunView>>
  cancel(cmd: Command, taskId?: Id): Promise<Result<RunView>>
  close(cmd: Command): Promise<Result<RunView>>
  inspect(runId: Id): Promise<Result<RunView>>
}
export interface Coordination {
  acquire(attempt: Attempt, target: Target, grant: Grant): Promise<Result<Lease>>
  renew(lease: Lease): Promise<Result<Lease>>
  prepare(attempt: Attempt, lease: Lease, intent: Intent): Promise<Result<Intent>>
  resolve(intent: Intent, result: Reconciliation): Promise<Result<Reconciliation>>
  release(lease: Lease): Promise<Result<Lease>>
}
export interface Evidence {
  read(runId: Id, afterSeq: UInt): Promise<Result<EventRecord[]>>
  fetch(payload: Digest): Promise<Result<Json>>
  receipt(attempt: Attempt): Promise<Result<Receipt>>
  origins(content: Digest): Promise<Result<Attempt[]>>
}
