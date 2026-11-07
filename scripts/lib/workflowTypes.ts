export type ProfileId = 'feature' | 'bugfix' | 'refactor' | 'express';
export type WorkflowPhase = 'intake' | 'design' | 'planning' | 'implementation' | 'review' | 'delivery' | 'close-out';
export type ArtifactType = 'request' | 'scope' | 'analysis' | 'requirements' | 'design' | 'approval' | 'plan' | 'checkout' | 'implementation' | 'verification' | 'review' | 'delivery' | 'breakdown' | 'close-out' | 'evidence' | 'knowledge' | 'rule';
export type FactName = 'breakdownRequired' | 'contractAffected' | 'nfrAffected' | 'outcomeClear' | 'acceptanceClear' | 'smallIndependent' | 'crossRepository' | 'contractDesignRequired' | 'migrationRequired' | 'newDependency' | 'nfrDecisionRequired' | 'securityDesignRequired' | 'repositoryUnderstood' | 'verificationUnderstood' | 'sourceOfTruthUnderstood' | 'governingDesignRequired' | 'implementationRequested' | 'standaloneTaskOrBug' | 'fewLines' | 'managedChild';
export type PredicateFact = FactName | 'fullDesign' | 'prDelivery';
export type Predicate =
  | { op: 'always' | 'never' }
  | { op: 'fact'; fact: PredicateFact; equals: boolean }
  | { op: 'all' | 'any'; predicates: Predicate[] }
  | { op: 'not'; predicate: Predicate };

export interface FactEvidence {
  value: boolean;
  evidence: string[];
}

export interface ArtifactInput {
  id: string;
  type: ArtifactType;
  requirement: 'required' | 'optional' | 'conditional';
  when?: Predicate;
}

export interface ArtifactOutput {
  id: string;
  type: ArtifactType;
  path: string;
}

export interface WorkerDefinition {
  agent: string;
  skills: string[];
  instructionsFiles: string[];
  behavior: ProfileId | 'custom';
  boundaries: string[];
}

export interface SensorBinding {
  id: string;
  mode: 'blocking' | 'advisory';
}

export interface StageDefinition {
  schemaVersion: 2;
  id: string;
  phase: WorkflowPhase;
  dependsOn: string[];
  consumes: ArtifactInput[];
  produces: ArtifactOutput[];
  worker: WorkerDefinition;
  sensors: SensorBinding[];
  applicability: Predicate;
  approval: 'none' | 'breakdown' | 'design' | 'pr';
}

export interface DefinitionProvenance {
  kind: 'builtin' | 'harness' | 'work' | 'external' | 'capability';
  source: string;
  path?: string;
  hash: string;
}

export interface ApplicabilityDecision {
  value: 'true' | 'false' | 'unknown';
  missingFacts: PredicateFact[];
  evidence: string[];
  reason: string;
}

export interface ResolvedBinding {
  name: string;
  kind: 'agent' | 'skill' | 'instruction' | 'sensor';
  resolution: 'instruction-file' | 'host-capability' | 'declared-check';
  execution: 'not-executed';
  provenance: DefinitionProvenance;
  path?: string;
  authorizedRoot?: string;
}

export interface CompiledStage extends StageDefinition {
  selection: 'selected' | 'conditional';
  decision: ApplicabilityDecision;
  provenance: DefinitionProvenance;
  bindings: {
    agent: ResolvedBinding;
    skills: ResolvedBinding[];
    instructions: ResolvedBinding[];
    sensors: ResolvedBinding[];
  };
}

export interface SkippedStage {
  id: string;
  applicability: Predicate;
  decision: ApplicabilityDecision;
  provenance: DefinitionProvenance;
}

export interface EligibilityCheck {
  fact: FactName;
  equals: boolean;
}

export type ApprovalRequirement = 'required' | 'conditional' | 'not-required';
export type RuntimeCheckId = 'identity' | 'ownership' | 'branch' | 'checkout' | 'path' | 'baseline' | 'governing-approval' | 'artifact-fingerprints' | 'required-verification' | 'task-review' | 'self-review' | 'independent-design-review' | 'design-approval' | 'pr-policies';
export interface ApprovalPolicy {
  designApproval: ApprovalRequirement;
  breakdownApproval: ApprovalRequirement;
  prApproval: ApprovalRequirement;
  eligibility: {
    route: 'full' | 'small' | 'express';
    status: 'requires-runtime-evidence';
    checks: EligibilityCheck[];
    missingFacts: FactName[];
    requiredBefore: 'product-edits';
    onViolation: 'reclassify' | 'full-design';
  };
  requiredRuntimeChecks: RuntimeCheckId[];
  verification: { finalSuite: true; taskReview: true; selfReview: true; knownFailures: 'preserve' };
}

export interface ExternalInput {
  id: string;
  type: ArtifactType;
  path: string;
  root: string;
  evidence: string[];
}

export interface CompiledExternalInput extends ExternalInput {
  provenance: DefinitionProvenance;
}

export type Capability =
  | { available: true; path?: string; root?: string }
  | { available: false; reason: string };

export interface CapabilityRegistry {
  agents?: Record<string, Capability>;
  skills?: Record<string, Capability>;
  sensors?: Record<string, Capability>;
}

export interface HarnessSelection {
  selection: unknown;
  root: string;
}

export interface CompileOptions {
  delivery: 'local' | 'pr';
  variant?: 'full' | 'small';
  facts?: Partial<Record<FactName, FactEvidence>>;
  externalInputs?: ExternalInput[];
  harness?: HarnessSelection;
  workSelection?: HarnessSelection;
  capabilities?: CapabilityRegistry;
  definitionRoot?: string;
}

export interface CompiledPlan {
  schemaVersion: 2;
  profile: ProfileId;
  variant: 'full' | 'small' | 'express';
  detail: 'comprehensive' | 'focused' | 'concise';
  delivery: 'local' | 'pr';
  stages: CompiledStage[];
  skippedStages: SkippedStage[];
  graphHash: string;
  provenance: DefinitionProvenance[];
  facts: Partial<Record<FactName, FactEvidence>>;
  externalInputs: CompiledExternalInput[];
  policy: ApprovalPolicy;
}

export interface StageOverride {
  mode: 'replace';
  agent?: string;
  skills?: string[];
  instructionsFile?: string;
  sensors?: SensorBinding[];
  dependsOn?: string[];
  consumes?: ArtifactInput[];
  produces?: ArtifactOutput[];
}

export interface ResolvedStageOverride {
  stageId: string;
  override: StageOverride;
  root: string;
  provenance: DefinitionProvenance;
}

export interface ResolvedAddedStage {
  stage: StageDefinition;
  root: string;
  provenance: DefinitionProvenance;
}

export interface ResolvedProfileOverride {
  detail?: CompiledPlan['detail'];
  stageOverrides: ResolvedStageOverride[];
  addedStages: ResolvedAddedStage[];
}

export interface HarnessResolution {
  schemaVersion: 2;
  id: string;
  root: string;
  stageOverrides: ResolvedStageOverride[];
  profileOverrides: Partial<Record<ProfileId, ResolvedProfileOverride>>;
  provenance: DefinitionProvenance[];
}
