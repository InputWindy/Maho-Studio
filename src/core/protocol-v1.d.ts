// Studio operator protocol 1.0. See sdk/PROTOCOL.md for invariants.
export type Id = string
export type Digest = string
export type UInt = number
export type Time = string
export type Dict<T> = Record<string, T>
export type Scalar = string | number | boolean
export type Json = Scalar | null | Json[] | { [key: string]: Json }

export type Ref = { id: Id, version: string, digest: Digest }
export type Shape =
  | { shapeType: "Text" | "Boolean" | "Integer" | "Number" }
  | { shapeType: "Enum", values: string[] }
  | { shapeType: "List", item: Shape }
  | { shapeType: "Record", fields: Dict<Shape>, optional: Id[] }
export type TypeDef = { id: Id, version: string, semantics: Digest } & (
  | { storageType: "Inline", shape: Shape }
  | { storageType: "Artifact" }
)
export type ArtifactRef = { content: Digest, bytes: UInt, dependencies: Digest[] }
export type Value = { type: Ref } & (
  | { storageType: "Inline", value: Json }
  | { storageType: "Artifact", artifact: ArtifactRef }
)
export type Port = { type: Ref, optional: boolean }
export type Diagnostic = {
  code: Id, severityType: "Info" | "Warning" | "Error",
  message: string, port?: Id, resourceId?: Id, evidence?: ArtifactRef[]
}
export type Result<T> =
  | { statusType: "Ok", value: T }
  | { statusType: "Rejected", diagnostics: Diagnostic[] }

export type EffectType = "Compute" | "Observe" | "Publish"
export type OperatorDef = {
  id: Id, version: string, semantics: Digest,
  inputs: Dict<Port>, outputs: Dict<Port>, effectType: EffectType
}
export type ContractSet = { types: TypeDef[], operators: OperatorDef[] }
export type Offer = {
  offerId: Id, operator: Ref, features: Id[],
  repeatabilityType: "Deterministic" | "Variable",
  checkpoint?: Ref, commitType: "None" | "Conditional"
}
export type PluginManifest = {
  pluginId: Id, version: string, protocols: string[], offers: Offer[]
}
export type Provider = {
  manifest: Digest, packageDigest: Digest, offerId: Id, environment: Digest
}
export type Probe = {
  offerId: Id, availabilityType: "Ready" | "Unavailable" | "Unknown",
  environment: Digest, diagnostics: Diagnostic[]
}
export type Need = { operator: Ref, features: Id[], pin?: Provider }
export type Resolution =
  | { statusType: "Bound", provider: Provider }
  | { statusType: "Choice", candidates: Provider[] }
  | { statusType: "Missing", need: Need, diagnostics: Diagnostic[] }

export type Binding =
  | { sourceType: "Value", value: Value }
  | { sourceType: "Output", taskId: Id, port: Id }
export type Target = { resourceId: Id, expectedRevision: Id | null }
export type Task = {
  taskId: Id, need: Need, inputs: Dict<Binding>, after: Id[],
  reads: Id[], target?: Target, requires: Id[],
  maxAttempts: UInt, timeoutMs: UInt
}
export type Plan = { tasks: Task[], budget: Dict<UInt> }
export type Proposal = {
  runId: Id, baseRevision: UInt, add: Task[],
  supersede: Id[], rationale: string, evidence: ArtifactRef[]
}
export type Gap = {
  runId: Id, taskId: Id, need: Need, inputs: Digest,
  diagnostics: Diagnostic[], acceptance: ArtifactRef
}
export type Grant = {
  grantId: Id, runId: Id, taskId: Id, provider: Provider, subject: Digest,
  permissions: Id[], expiresAt: Time, issuerId: Id
}
export type ReviewRequest = {
  runId: Id, taskId: Id, gateId: Id, policy: Digest,
  subjects: Value[], subject: Digest, evidence: ArtifactRef[]
}
export type Decision = {
  runId: Id, taskId: Id, decisionId: Id, gateId: Id, subject: Digest, policy: Digest,
  verdictType: "Approve" | "Reject" | "MoreEvidence",
  reviewerId: Id, evidence: ArtifactRef[], replaces?: Id
}

export type Attempt = { runId: Id, taskId: Id, attemptId: Id, planRevision: UInt }
export type Lease = {
  resourceId: Id, attemptId: Id, fence: UInt, expiresAt: Time
}
export type Intent = {
  operationId: Id, attemptId: Id, target: Target, request: Digest, provider: Provider
}
export type CommitProof = {
  operationId: Id, request: Digest, revision: Id, evidence: ArtifactRef
}
export type Context = {
  attempt: Attempt, provider: Provider, operator: Ref, inputs: Dict<Value>,
  grantId: Id, deadline: Time, checkpoint?: Value,
  limits: Dict<UInt>
}
export type Invocation = Context & (
  | { effectType: "Compute" }
  | { effectType: "Observe", reads: Id[] }
  | { effectType: "Publish", reads: Id[], intent: Intent, lease: Lease }
)
export type Output = { outputs: Dict<Value>, diagnostics: Diagnostic[], proposal?: Proposal }
export type Published = { statusType: "Applied", proof: CommitProof, output?: Output }
export type Outcome = { artifacts?: ArtifactRef[] } & (
  | ({ statusType: "Produced" } & Output)
  | Published
  | { statusType: "Suspended", checkpoint?: Value, diagnostics: Diagnostic[],
      gap?: { need: Need, acceptance: ArtifactRef } }
  | { statusType: "Failed" | "Cancelled", diagnostics: Diagnostic[] }
)
export type Reconciliation = { artifacts?: ArtifactRef[] } & (
  | Published
  | { statusType: "NotApplied", operationId: Id, request: Digest, evidence: ArtifactRef }
  | { statusType: "Unknown", diagnostics: Diagnostic[] }
)
export type Hello = { protocols: string[], features: Id[], maxFrameBytes: UInt }
export type Session = { protocol: "studio.operator/1.0", features: Id[], maxFrameBytes: UInt, manifest: Digest }
export interface Executor {
  hello(request: Hello): Promise<Session>
  probe(offerId: Id): Promise<Probe>
  execute(request: ExecuteRequest): Promise<Outcome>
  suspend(request: ControlRequest): Promise<ControlAck>
  cancel(request: ControlRequest): Promise<ControlAck>
  reconcile?(request: ReconcileRequest): Promise<Reconciliation>
}

export type Mount = { content: Digest, relativePath: string }
export type Workspace = {
  attemptId: Id, inputs: Mount[], staging: string
}
export type ExecuteRequest = { invocation: Invocation, workspace: Workspace }
export type ControlRequest = { attemptId: Id }
export type ControlAck = { received: boolean }
export type ReconcileRequest = { intent: Intent, workspace: Workspace }
export type Progress = { attemptId: Id, completed: UInt, total?: UInt, message?: string }
