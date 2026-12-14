/**
 * Core types for the eval framework.
 */

import type { TokenUsage } from './o11y/types.js';

/**
 * Supported AI agent types.
 */
export type BuiltInAgentType =
  | 'vercel-ai-gateway/claude-code'
  | 'claude-code'
  | 'vercel-ai-gateway/codex'
  | 'codex'
  | 'vercel-ai-gateway/opencode'
  | 'vercel-ai-gateway/fx'
  | 'gemini'
  | 'cursor'
  | 'vercel-ai-gateway/pi-coding-agent';

/**
 * An agent identifier. Built-in identifiers are suggested by TypeScript, while
 * registered agents may use any non-empty string.
 */
export type AgentType = BuiltInAgentType | (string & {});

/**
 * Model identifier - any string accepted.
 * Each agent validates its own models at runtime.
 */
export type ModelTier = string;

/**
 * How agent-eval chooses the model for a run.
 * - agent-default: an explicit model was provided and is passed to the adapter.
 * - native-default: no model was provided; let the underlying CLI choose.
 */
export type ModelPolicy = 'agent-default' | 'native-default';

/** Stable label used in result paths and fingerprints for native CLI defaults. */
export const NATIVE_DEFAULT_MODEL = 'native-default' as const;

/**
 * Function type for filtering evals.
 */
export type EvalFilter = (name: string) => boolean;

export type ValidationMode = 'vitest' | 'none';

/**
 * Where validation runs after the agent finishes.
 * - shared: in the agent's own sandbox (the historical behavior).
 * - separate: in a fresh sandbox that receives only the agent's file changes.
 */
export type VerifierMode = 'shared' | 'separate';

export interface BrandConfig {
  id?: string;
  name: string;
  displayName?: string;
  domain?: string;
  aliases?: string[];
  isYourBrand?: boolean;
}

/**
 * Sandbox interface for setup functions.
 * Provides methods to interact with the isolated VM.
 */
export interface Sandbox {
  /** Run a command in the sandbox */
  runCommand(
    command: string,
    args?: string[],
    options?: { env?: Record<string, string>; cwd?: string }
  ): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  /** Read a file from the sandbox, decoded as UTF-8 (lossy for binary files) */
  readFile(path: string): Promise<string>;
  /** Read a file from the sandbox as raw bytes. Use this for anything binary. */
  readFileBuffer(path: string): Promise<Buffer>;
  /** Write files to the sandbox */
  writeFiles(files: Record<string, string>): Promise<void>;
  /** Get the sandbox working directory */
  getWorkingDirectory(): string;
  /** Set the sandbox working directory for subsequent commands */
  setWorkingDirectory(path: string): void;
}

export interface SetupResult {
  env?: Record<string, string>;
  validationFiles?: Record<string, string>;
  validationEnv?: Record<string, string>;
}

/**
 * Setup function that runs before the agent starts.
 * Receives a sandbox instance for pre-configuration.
 */
export type SetupFunction = (sandbox: Sandbox) => Promise<SetupResult | void>;

export type SandboxHook = (sandbox: Sandbox) => Promise<void>;

export interface RunCompleteContext {
  fixture: EvalFixture;
  runIndex: number;
  config: RunnableExperimentConfig;
  runData: EvalRunData;
}

export type RunCompleteHook = (
  context: RunCompleteContext
) => Promise<EvalRunData | void> | EvalRunData | void;

/**
 * Sandbox backend type.
 */
export type SandboxBackend = 'vercel' | 'docker';

/**
 * Configures the agentic LLM judge used by `expect(environment|transcript)`
 * matchers in EVAL.ts. By default the judge runs as the SAME agent+model that
 * generated the code (self-grading). Pin it here to grade every model with one
 * fixed judge — the apples-to-apples choice for cross-model dashboards.
 */
export interface JudgeConfig {
  /** Judge harness. Defaults to the codegen agent (same harness, model pinned).
   * Set a Claude variant (e.g. 'vercel-ai-gateway/claude-code') to judge codex,
   * gemini, etc. runs with Claude. */
  agent?: AgentType;
  /** Model the judge grades with (e.g. 'claude-opus-4-8'). Required — pinning the
   * judge model is the whole point. */
  model: ModelTier;
}

/**
 * Experiment configuration.
 * Defines what to test and how.
 */
export interface ExperimentConfig {
  /** Which AI agent to use */
  agent: AgentType;

  /** Which AI model the agent should use. Can be a single model or array of models to test.
   * If omitted, the underlying agent CLI chooses its native default model. */
  model?: ModelTier | ModelTier[];

  /** Which evals to run. Can be a string, array, or filter function. @default '*' (all evals) */
  evals?: string | string[] | EvalFilter;

  /** How many times to run each eval. @default 1 */
  runs?: number;

  /** Stop after first successful run? @default true */
  earlyExit?: boolean;

  /** npm scripts that must pass after agent finishes. @default [] */
  scripts?: string[];

  /** Validation mode after the agent finishes. @default 'vitest' */
  validation?: ValidationMode;

  /** Maximum time in seconds for agent to complete. @default 300 (5 minutes) */
  timeout?: number;

  /** Setup function that runs before agent starts. @default undefined */
  setup?: SetupFunction;

  /** Sandbox backend to use. @default 'auto' (Vercel if token present, else Docker) */
  sandbox?: SandboxBackend | 'auto';

  /** Vercel Container Registry image to boot sandboxes from, e.g. `vercel/sandbox/node:24`
   * or a digest-pinned custom image. Vercel backend only. @default undefined (legacy `node24` runtime) */
  sandboxImage?: string;

  /** Linux user to run the agent as inside the sandbox. Created per sandbox; the
   * workspace moves to `/home/<user>/workspace`. Vercel backend only (Docker already
   * runs as `node`). @default undefined (the sandbox's default account) */
  sandboxUser?: string;

  /** Optional function to modify the prompt before running the experiment. @default undefined */
  editPrompt?: (prompt: string) => string;

  /** Whether to copy project files into the result directory.
   * - 'none': No files are copied (default)
   * - 'changed': Only files the agent changed/created
   * - 'all': Original project files + agent changes overlaid on top
   * @default 'none' */
  copyFiles?: 'none' | 'changed' | 'all';

  /** Agent-specific options passed at runtime (e.g., binaryUrl, extraProviders for opencode).
   * These are forwarded to the agent's run() method. @default undefined */
  agentOptions?: Record<string, unknown>;

  /** Enable each agent's web research tools (see `AgentRunOptions.webResearch`
   * for the per-agent mechanics). Forwarded to the agent's run() method.
   * @default false — command construction is unchanged when omitted. */
  webResearch?: boolean;

  /** Disable skills bundled by the underlying agent CLI while preserving
   * project/user skills installed by the caller. Currently supported by Claude
   * Code and Codex; OpenCode does not bundle skills. @default false — the
   * underlying CLI's normal skill behavior is unchanged when omitted. */
  disableBundledSkills?: boolean;

  /** Brands to track or compare in downstream analysis. @default undefined */
  brands?: BrandConfig[];

  /** Optional hook for custom post-run analysis before results are saved. */
  onRunComplete?: RunCompleteHook;

  /** Pin the agentic LLM judge to a fixed agent+model. @default undefined
   * (judge self-grades with the codegen agent+model). */
  judge?: JudgeConfig;

  /** Send run and experiment results somewhere besides the local results/ tree
   * (see {@link Reporter}). Reporters never change eval results and are not part
   * of the result-reuse fingerprint. @default undefined — no reporters run. */
  reporters?: Reporter[];

  /**
   * Environment variables handed to the agent, for tasks that need authenticated
   * tools (deploying, calling an API, installing from a private registry).
   *
   * Values travel only through the agent process's environment, never in
   * command arguments, and are redacted from results, transcripts, outputs, and
   * reporter payloads.
   * Keys may not collide with the agent's authentication variables or the
   * sandbox's workspace variables (`USER`, `LOGNAME`). Validation and judge runs
   * do not receive them. Only the sorted key names are part of the result-reuse
   * fingerprint. The agent can read and misuse anything it is given, so prefer
   * short-lived, narrowly scoped credentials.
   *
   * @default undefined — the agent's environment is unchanged when omitted.
   */
  agentEnv?: Record<string, string>;

  /**
   * Where validation runs. `'separate'` grades in a fresh sandbox (same backend,
   * image, and user) that receives only the agent's file changes, so nothing the
   * agent did to `node_modules`, global binaries, running processes, or protected
   * files can influence the grader. The agent's changes to protected paths are
   * not applied there and are listed in `result.tampering`. Roughly doubles the
   * sandbox boots per run.
   * @default undefined — `'shared'`: validation runs in the agent's sandbox,
   * unchanged when omitted.
   */
  verifier?: VerifierMode;

  /**
   * Globs (relative to the workspace root) the agent must not change. With
   * `verifier: 'separate'` they join the always-protected eval, vitest config,
   * and harness files: changes to them are not applied in the verifier and are
   * listed in `result.tampering`. With the shared verifier, changes are only
   * reported in `result.tampering`; nothing else changes.
   * @default undefined — no tampering report in shared mode.
   */
  protectedPaths?: string[];

  afterAgent?: SandboxHook;
  beforeValidation?: SandboxHook;
  afterValidation?: SandboxHook;
  retryFastFailures?: boolean;
  sandboxSnapshot?: string;
  agentPreinstalled?: boolean;
  sharedSetup?: string;
  abortOnSignal?: boolean;
}

/**
 * Receives results as runs and experiments complete, so they can go somewhere
 * other than the local results/ tree: an ingest endpoint, object storage, a
 * JSONL file.
 *
 * Reporters run in array order and each call is awaited. A reporter that
 * throws or rejects is logged and skipped; it never changes eval results.
 * Payloads pass through the same credential redaction as result.json.
 */
export interface Reporter {
  /** Name shown in logs when the reporter fails. */
  name: string;
  /** Called once per finished run, after the experiment's own `onRunComplete`
   * hook. Retried and aborted attempts are not reported. */
  onRunComplete?(event: ReporterRunEvent): void | Promise<void>;
  /** Called once per experiment run, after results are saved to disk and, in
   * the CLI, after failure classification. */
  onExperimentComplete?(event: ReporterExperimentEvent): void | Promise<void>;
}

/** Payload of {@link Reporter.onRunComplete}. */
export interface ReporterRunEvent {
  /** Payload version. Bumped only on a breaking change to this shape. */
  schemaVersion: 1;
  /** Experiment name, as used in the results directory (`<experiment>/<model>` for multi-model configs). */
  experimentName: string;
  /** Eval (fixture) name. */
  evalName: string;
  /** Zero-based attempt index, the same value the `onRunComplete` hook receives. */
  runIndex: number;
  /** Agent id from the experiment config. */
  agent: AgentType;
  /** Model from the experiment config (`native-default` when the CLI chose). */
  model: ModelTier;
  /** The run's result, after the experiment's `onRunComplete` hook. */
  result: EvalRunResult;
  /** Result-reuse fingerprint of the eval, when the caller computed one. */
  fingerprint?: string;
  /** Eval-files-only fingerprint, when the caller computed one. */
  contentFingerprint?: string;
}

/** Payload of {@link Reporter.onExperimentComplete}. */
export interface ReporterExperimentEvent {
  /** Payload version. Bumped only on a breaking change to this shape. */
  schemaVersion: 1;
  /** Experiment name, as used in the results directory. */
  experimentName: string;
  /** Directory the results were saved to (`results/<experiment>/<timestamp>`). */
  outputDir: string;
  /** Results of every eval that ran. */
  results: ExperimentResults;
  /** Evals skipped because a cached result with a matching fingerprint was reused. They have no run events. */
  reused: string[];
  /** Failure classification per failed eval, when a classifier ran (the CLI's
   * run-all flow). Evals classified as non-model failures may have been removed
   * from `outputDir` unless failures were acknowledged. */
  classifications?: Record<string, Classification>;
}

/**
 * Resolved experiment config with all defaults applied.
 */
export interface ResolvedExperimentConfig {
  agent: AgentType;
  model: ModelTier | ModelTier[];
  modelPolicy?: ModelPolicy;
  evals: string | string[] | EvalFilter;
  runs: number;
  earlyExit: boolean;
  scripts: string[];
  validation: ValidationMode;
  timeout: number;
  setup?: SetupFunction;
  sandbox: SandboxBackend | 'auto';
  sandboxImage?: string;
  sandboxUser?: string;
  editPrompt?: (prompt: string) => string;
  copyFiles: 'none' | 'changed' | 'all';
  agentOptions?: Record<string, unknown>;
  webResearch?: boolean;
  disableBundledSkills?: boolean;
  brands?: BrandConfig[];
  onRunComplete?: RunCompleteHook;
  judge?: JudgeConfig;
  reporters?: Reporter[];
  agentEnv?: Record<string, string>;
  verifier?: VerifierMode;
  protectedPaths?: string[];
  afterAgent?: SandboxHook;
  beforeValidation?: SandboxHook;
  afterValidation?: SandboxHook;
  retryFastFailures?: boolean;
  sandboxSnapshot?: string;
  agentPreinstalled?: boolean;
  sharedSetup?: string;
  abortOnSignal?: boolean;
}

/**
 * Resolved experiment config with all defaults applied.
 */
export interface RunnableExperimentConfig {
  agent: AgentType;
  model: ModelTier;
  modelPolicy?: ModelPolicy;
  evals: string | string[] | EvalFilter;
  runs: number;
  earlyExit: boolean;
  scripts: string[];
  validation: ValidationMode;
  timeout: number;
  setup?: SetupFunction;
  sandbox: SandboxBackend | 'auto';
  sandboxImage?: string;
  sandboxUser?: string;
  editPrompt?: (prompt: string) => string;
  copyFiles: 'none' | 'changed' | 'all';
  agentOptions?: Record<string, unknown>;
  webResearch?: boolean;
  disableBundledSkills?: boolean;
  brands?: BrandConfig[];
  onRunComplete?: RunCompleteHook;
  judge?: JudgeConfig;
  reporters?: Reporter[];
  agentEnv?: Record<string, string>;
  verifier?: VerifierMode;
  protectedPaths?: string[];
  afterAgent?: SandboxHook;
  beforeValidation?: SandboxHook;
  afterValidation?: SandboxHook;
  retryFastFailures?: boolean;
  sandboxSnapshot?: string;
  agentPreinstalled?: boolean;
  sharedSetup?: string;
  abortOnSignal?: boolean;
}

/**
 * Required files for a valid eval fixture.
 * Note: Either EVAL.ts or EVAL.tsx is required (not both).
 */
export const REQUIRED_EVAL_FILES = ['PROMPT.md', 'EVAL.ts', 'package.json'] as const;

/**
 * Files excluded when listing fixture files (used by getFixtureFiles in fixture.ts).
 * This is for local fixture introspection, NOT for sandbox uploads.
 * For sandbox file filtering, see TEST_FILE_PATTERNS in sandbox.ts.
 */
export const EXCLUDED_FILES = ['PROMPT.md', 'EVAL.ts', 'EVAL.tsx', 'node_modules', '.git'] as const;

/**
 * Represents a discovered eval fixture.
 */
export interface EvalFixture {
  /** Name of the eval (folder name) */
  name: string;
  /** Absolute path to the eval folder */
  path: string;
  /** Contents of PROMPT.md */
  prompt: string;
  /** Whether package.json has "type": "module" */
  isModule: boolean;
}

/**
 * Result of a single eval run.
 */
export interface EvalRunResult {
  /** Pass or fail status */
  status: 'passed' | 'failed';
  /** Error message if failed */
  error?: string;
  /** Duration in seconds */
  duration: number;
  /** Model used for this run */
  model?: string;
  /** Model selection policy used for this run */
  modelPolicy?: ModelPolicy;
  /** Explicit model requested by the caller, if any */
  requestedModel?: string;
  /** Model reported by the underlying agent CLI, when observable */
  observedModel?: string;
  /** Codex only: model re-stated explicitly by the shell-tool repair (evidence the run needed it) */
  modelRepair?: string;
  /** Token usage of the code-generation run, when the agent reports it. Judge
   * assertions re-invoke the agent separately and are not included. */
  usage?: TokenUsage;
  /** What ran: harness version, agent CLI version, and sandbox environment. */
  provenance?: RunProvenance;
  /** `'separate'` when validation ran in a separate verifier sandbox. Unset for the shared verifier. */
  verifier?: VerifierMode;
  /** Id of the separate verifier sandbox, for debugging. */
  verifierSandboxId?: string;
  /** Protected paths the agent changed, sorted. Set when `verifier: 'separate'`
   * or `protectedPaths` is configured; empty when nothing was touched. */
  tampering?: string[];
  /** Path to parsed transcript file (relative to run directory) */
  transcriptPath?: string;
  /** Path to raw transcript file (relative to run directory) */
  transcriptRawPath?: string;
  /** Paths to output files (relative to run directory) */
  outputPaths?: {
    /** Path to EVAL.ts test output */
    eval?: string;
    /** Paths to npm script outputs (nested to avoid collision) */
    scripts?: Record<string, string>;
  };
  /** Optional user-defined analysis data attached by post-run hooks */
  analysis?: Record<string, unknown>;
  /** Optional user-defined metadata attached by post-run hooks */
  metadata?: Record<string, unknown>;
}

/**
 * What ran, recorded on every run so results can be reproduced or compared
 * later. Fields that weren't observable are left unset. Provenance is not part
 * of the result-reuse fingerprint.
 */
export interface RunProvenance {
  /** Version of `@vercel/agent-eval` that ran the eval. */
  agentEvalVersion: string;
  /** Trimmed output of the agent's version command, run after install. Unset
   * when the agent has no version command or the command failed. */
  agentCliVersion?: string;
  /** Sandbox backend the run used. */
  sandboxBackend: SandboxBackend;
  /** Image the sandbox booted from, digest-pinned by the Vercel Sandbox SDK.
   * Unset for runtime-based Vercel sandboxes and for Docker. */
  sandboxImage?: string;
  /** Linux user the agent ran as: the created `sandboxUser` on Vercel, `node` on
   * Docker. Unset for the Vercel sandbox's default account. */
  sandboxUser?: string;
}

/**
 * Internal run data including transcript and outputs (content, not paths).
 */
export interface EvalRunData {
  /** The eval result (will have paths added when saving) */
  result: EvalRunResult;
  /** Structured transcript from Claude Code (saved to transcript.jsonl) */
  transcript?: string;
  /** Script/test output content (saved to outputs/) */
  outputContent?: {
    /** EVAL.ts test output */
    eval?: string;
    /** npm script outputs (nested to avoid collision) */
    scripts?: Record<string, string>;
  };
  /** Files generated/modified by the agent (path -> raw content). Used for copyFiles option. */
  generatedFiles?: Record<string, Buffer>;
  /** Files deleted by the agent. Used for copyFiles option. */
  deletedFiles?: string[];
}

/**
 * Summary of multiple runs for a single eval.
 */
export interface EvalSummary {
  /** Name of the eval */
  name: string;
  /** Total number of runs */
  totalRuns: number;
  /** Number of passed runs */
  passedRuns: number;
  /** Pass rate as a percentage */
  passRate: number;
  /** Mean duration across all runs */
  meanDuration: number;
  /** Token usage across runs. Present only when at least one run reported usage. */
  usage?: UsageSummary;
  /** Individual run data (internal, not all fields saved to summary.json) */
  runs: EvalRunData[];
}

/**
 * Token usage aggregated over the runs of one eval, as written to summary.json.
 *
 * Token figures cover the runs that reported usage (`runsWithUsage`). A token
 * field appears only when every one of those runs reported it, so a total never
 * silently mixes reported and missing values.
 */
export interface UsageSummary {
  /** Number of runs that reported token usage. */
  runsWithUsage: number;
  /** Sum of `totalTokens` over the runs that reported usage. */
  totalTokens?: number;
  /** `totalTokens` divided by `runsWithUsage`. */
  meanTotalTokens?: number;
  /** Sum of `inputTokens`. */
  inputTokens?: number;
  /** Sum of `outputTokens`. */
  outputTokens?: number;
  /** Sum of `cacheReadTokens`. */
  cacheReadTokens?: number;
  /** Sum of `cacheWriteTokens`. */
  cacheWriteTokens?: number;
  /** Sum of `reasoningTokens`. */
  reasoningTokens?: number;
  /** Sum of `costUsd`, only when every run in the eval reported a cost. */
  costUsd?: number;
}

/**
 * Failure classification for a failed eval run.
 */
export type FailureType = 'model' | 'infra' | 'timeout';

/**
 * Classification result for a failed eval.
 */
export interface Classification {
  failureType: FailureType;
  failureReason: string;
  /** When true, the user has acknowledged this non-model failure as a final result via --ack-failures. */
  acknowledged?: boolean;
}

/**
 * Structured progress events emitted by the runner.
 * The CLI decides how to render these (dashboard, console.log, etc.).
 */
export type ProgressEvent =
  | { type: 'experiment:start'; totalAttempts: number; totalEvals: number; totalRuns: number }
  | { type: 'eval:start'; evalName: string; runNumber: number; totalRuns: number }
  | { type: 'eval:complete'; evalName: string; runNumber: number; totalRuns: number; result: EvalRunResult }
  | { type: 'eval:abort'; evalName: string; runNumber: number }
  | { type: 'experiment:earlyExit'; evalName: string; runNumber: number }
  | { type: 'experiment:saved'; outputDir: string }
  | { type: 'experiment:summary'; results: ExperimentResults }
  | {
      type: 'reporter:error';
      /** Name of the reporter that failed. */
      reporter: string;
      hook: 'onRunComplete' | 'onExperimentComplete';
      /** Set for run events. */
      evalName?: string;
      /** One-based run number, set for run events. */
      runNumber?: number;
      /** The error message, redacted. */
      error: string;
    };

/**
 * Complete experiment results.
 */
export interface ExperimentResults {
  /** Timestamp when experiment started */
  startedAt: string;
  /** Timestamp when experiment completed */
  completedAt: string;
  /** Experiment configuration used */
  config: RunnableExperimentConfig;
  /** Results for each eval */
  evals: EvalSummary[];
}
