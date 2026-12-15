/**
 * Experiment runner - orchestrates running evals against agent.
 * Concurrency is controlled via an optional ConcurrencyLimiter shared across experiments.
 * 429 rate-limit errors are retried with exponential backoff.
 * With earlyExit, in-flight attempts are aborted when one passes.
 */

import type {
  ResolvedExperimentConfig,
  Classification,
  EvalFixture,
  EvalRunData,
  EvalSummary,
  ExperimentResults,
  RunnableExperimentConfig,
  ProgressEvent,
  Reporter,
} from './types.js';
import type { AgentRunOptions } from './agents/types.js';
import { assertRunRuntimeControls, getAgent, runCredentials } from './agents/index.js';
import { AFTER_AGENT_GRACE_MS } from './agents/shared.js';
import {
  formatReporterError,
  notifyExperimentComplete,
  notifyRunComplete,
  type ReporterFailure,
} from './reporters.js';
import {
  agentResultToEvalRunData,
  createEvalSummary,
  createExperimentResults,
  saveResults,
} from './results.js';

/**
 * Rate-limits how many operations can START within a time window.
 * Once started, operations run freely with no concurrency limit.
 * Create one instance and share it across experiments to control global start rate.
 */
export class StartRateLimiter {
  private queue: (() => void)[] = [];
  private started = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly startsPerWindow: number,
    private readonly windowMs: number,
  ) {}

  /**
   * Wait for permission to start, then return immediately.
   * The operation runs freely after this resolves.
   */
  async waitToStart(): Promise<void> {
    if (this.started < this.startsPerWindow) {
      this.started++;
      this.ensureTimer();
      return;
    }
    return new Promise<void>((resolve) => {
      this.queue.push(resolve);
      this.ensureTimer();
    });
  }

  private ensureTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.started = 0;
      // Drain as many queued starters as the window allows
      while (this.queue.length > 0 && this.started < this.startsPerWindow) {
        this.started++;
        this.queue.shift()!();
      }
      // Stop the timer if nothing is waiting
      if (this.queue.length === 0) {
        clearInterval(this.timer!);
        this.timer = null;
      }
    }, this.windowMs);
  }
}

/**
 * Options for running an experiment.
 */
export interface RunExperimentOptions {
  /** Resolved experiment configuration */
  config: RunnableExperimentConfig;
  /** Fixtures to run */
  fixtures: EvalFixture[];
  /** API key for the agent */
  apiKey: string;
  /** Directory to save results */
  resultsDir: string;
  /** Experiment name */
  experimentName: string;
  /** Per-eval fingerprints (eval name -> hash) for result reuse */
  fingerprints?: Record<string, string>;
  /** Per-eval content fingerprints (eval name -> eval-files-only hash) */
  contentFingerprints?: Record<string, string>;
  /** Callback for progress updates */
  onProgress?: (event: ProgressEvent) => void;
  /** Whether to run in verbose mode */
  verbose?: boolean;
  /** Whether this is a smoke test run */
  smoke?: boolean;
  /** Shared rate limiter to control how many sandbox runs start per time window */
  rateLimiter?: StartRateLimiter;
  /** Reporters to call in addition to `config.reporters`. @default undefined */
  reporters?: Reporter[];
  /** Evals the caller skipped because a cached result was reused. Listed in the
   * reporters' experiment event; they get no run events. @default undefined */
  reusedEvals?: string[];
  /**
   * Optional step that runs after results are saved and before reporters'
   * `onExperimentComplete`. Classifications it returns are included in the
   * reporter event. The CLI uses this for failure classification, which can
   * remove non-model failures from the results directory. @default undefined
   */
  classify?: (
    results: ExperimentResults,
    outputDir: string,
  ) => Promise<Map<string, Classification> | void>;
}

/**
 * Represents a single eval attempt (fixture + run index).
 */
interface EvalAttempt {
  fixture: EvalFixture;
  runIndex: number;
}

/**
 * Result of a single eval attempt.
 */
interface AttemptResult {
  fixtureName: string;
  runIndex: number;
  runData: EvalRunData;
  aborted?: boolean;
}

/**
 * Run an experiment - execute all evals with configured runs concurrently.
 * With earlyExit enabled, remaining attempts for a fixture are aborted once one passes.
 */
export async function runExperiment(
  options: RunExperimentOptions
): Promise<ExperimentResults> {
  const { config, fixtures, apiKey, resultsDir, experimentName, fingerprints, contentFingerprints, onProgress, smoke, rateLimiter } = options;
  const startedAt = new Date();
  const reporters = [...(config.reporters ?? []), ...(options.reporters ?? [])];

  assertRunRuntimeControls(
    config.agent,
    {
      disableBundledSkills: config.disableBundledSkills,
      webResearch: config.webResearch,
    },
    config.judge?.agent,
  );

  // Get the agent from registry
  const agent = getAgent(config.agent);
  // Transcript parser for reading token usage (falls back to the agent id, which
  // is what saveResults parses transcripts with).
  const o11yAgentName = agent.definition?.o11yAgentName ?? config.agent;

  const emit = (event: ProgressEvent) => {
    if (onProgress) {
      onProgress(event);
    }
  };

  // Reporter payloads are redacted with the same credentials the agent's own
  // result is (the codegen key and a pinned judge's key).
  const reporterSecrets = reporters.length > 0 ? reporterCredentials(agent, config, apiKey) : [];
  const onReporterFailure = (failure: ReporterFailure) => {
    const event: Extract<ProgressEvent, { type: 'reporter:error' }> = {
      type: 'reporter:error',
      reporter: failure.reporter,
      hook: failure.hook,
      error: failure.error,
      ...(failure.evalName !== undefined ? { evalName: failure.evalName } : {}),
      ...(failure.runIndex !== undefined ? { runNumber: failure.runIndex + 1 } : {}),
    };
    // Never swallow a reporter failure silently: without a progress handler,
    // log it directly.
    if (onProgress) emit(event);
    else console.warn(formatReporterError(event));
  };

  // Create AbortController per fixture for earlyExit
  const abortControllers = new Map<string, AbortController>();
  for (const fixture of fixtures) {
    abortControllers.set(fixture.name, new AbortController());
  }
  const abortAll = () => {
    for (const controller of abortControllers.values()) controller.abort();
  };

  // Build list of all attempts to run
  const attempts: EvalAttempt[] = [];
  for (const fixture of fixtures) {
    for (let i = 0; i < config.runs; i++) {
      attempts.push({ fixture, runIndex: i });
    }
  }

  emit({ type: 'experiment:start', totalAttempts: attempts.length, totalEvals: fixtures.length, totalRuns: config.runs });

  // Run a single attempt
  const runAttempt = async (attempt: EvalAttempt): Promise<AttemptResult> => {
    const { fixture, runIndex } = attempt;
    const controller = abortControllers.get(fixture.name)!;

    // Check if already aborted before starting
    if (controller.signal.aborted) {
      return {
        fixtureName: fixture.name,
        runIndex,
        runData: {
          result: { status: 'failed', error: 'Aborted', duration: 0 },
        },
        aborted: true,
      };
    }

    const timeoutMs = config.timeout * 1000;
    const startTime = Date.now();

    // Create per-attempt controller for timeout cleanup
    const attemptController = new AbortController();

    // Propagate earlyExit abort to this attempt's controller
    if (config.earlyExit || config.abortOnSignal) {
      controller.signal.addEventListener('abort', () => attemptController.abort(), { once: true });
    }

    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const modelPolicy = config.modelPolicy ?? 'agent-default';
    const requestedModel = modelPolicy === 'native-default' ? undefined : config.model;
    const pendingAgent = agent.run(fixture.path, {
        prompt: config.editPrompt ? config.editPrompt(fixture.prompt) : fixture.prompt,
        model: requestedModel,
        modelPolicy,
        timeout: timeoutMs,
        apiKey,
        setup: config.setup,
        scripts: config.scripts,
        validation: config.validation,
        signal: attemptController.signal,
        sandbox: config.sandbox,
        sandboxImage: config.sandboxImage,
        sandboxUser: config.sandboxUser,
        agentOptions: config.agentOptions,
        webResearch: config.webResearch,
        disableBundledSkills: config.disableBundledSkills,
        judge: config.judge,
        agentEnv: config.agentEnv,
        verifier: config.verifier,
        protectedPaths: config.protectedPaths,
        afterAgent: config.afterAgent,
        beforeValidation: config.beforeValidation,
        afterValidation: config.afterValidation,
        sandboxSnapshot: config.sandboxSnapshot,
        agentPreinstalled: config.agentPreinstalled,
        sharedSetup: config.sharedSetup,
      });
    const agentResult = await Promise.race([
      pendingAgent,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          attemptController.abort(); // Signal agent to clean up sandbox
          reject(new Error(`Eval timed out after ${config.timeout}s`));
        }, timeoutMs);
      }),
    ]).catch(async (error) => {
      // Convert timeout error to AgentResult format
      if (error instanceof Error && error.message.includes('timed out')) {
        if (config.afterAgent) await settleWithin(pendingAgent, AFTER_AGENT_GRACE_MS);
        return {
          success: false,
          output: '',
          error: error.message,
          duration: Date.now() - startTime,
        };
      }
      throw error;
    });

    // Clear timeout if agent completed before timeout
    if (timeoutId) clearTimeout(timeoutId);

    // Check if this was aborted
    if (agentResult.error === 'Aborted' || agentResult.error === 'Aborted before start') {
      return {
        fixtureName: fixture.name,
        runIndex,
        runData: {
          result: { status: 'failed', error: 'Aborted', duration: agentResult.duration / 1000 },
        },
        aborted: true,
      };
    }

    let runData = agentResultToEvalRunData(agentResult, { o11yAgentName });

    if (config.onRunComplete) {
      try {
        const updatedRunData = await config.onRunComplete({
          fixture,
          runIndex,
          config,
          runData,
        });
        if (updatedRunData) {
          runData = updatedRunData;
        }
      } catch (error) {
        runData = {
          ...runData,
          result: {
            ...runData.result,
            status: 'failed',
            error: `onRunComplete failed: ${error instanceof Error ? error.message : String(error)}`,
          },
        };
      }
    }

    return {
      fixtureName: fixture.name,
      runIndex,
      runData,
    };
  };

  // Retry wrapper: if an attempt fails suspiciously fast (< 5s), it's likely an infra issue (429, etc.)
  // Real evals take minutes, so a sub-5s failure is always anomalous.
  const MAX_RETRIES = 5;
  const INITIAL_BACKOFF_MS = 5_000;
  const ANOMALY_THRESHOLD_S = 5;

  const runAttemptWithRetry = async (attempt: EvalAttempt): Promise<AttemptResult> => {
    for (let retry = 0; ; retry++) {
      const result = await runAttempt(attempt);

      const isSuspiciouslyFast =
        config.retryFastFailures !== false &&
        !result.aborted &&
        result.runData.result.status === 'failed' &&
        result.runData.result.duration < ANOMALY_THRESHOLD_S &&
        !result.runData.result.error?.includes('timed out');

      if (!isSuspiciouslyFast || retry >= MAX_RETRIES) {
        return result;
      }

      const backoff = INITIAL_BACKOFF_MS * Math.pow(2, retry);
      const jitter = Math.random() * backoff * 0.5;
      await new Promise((resolve) => setTimeout(resolve, backoff + jitter));
    }
  };

  // Run all attempts with rate-limited starts, 429 retry, and progress events
  const runOne = async (attempt: EvalAttempt): Promise<AttemptResult> => {
    // Wait for rate limiter before starting (if provided)
    if (rateLimiter) {
      await rateLimiter.waitToStart();
    }

    emit({ type: 'eval:start', evalName: attempt.fixture.name, runNumber: attempt.runIndex + 1, totalRuns: config.runs });

    const result = await runAttemptWithRetry(attempt);

    if (!result.aborted) {
      emit({ type: 'eval:complete', evalName: attempt.fixture.name, runNumber: attempt.runIndex + 1, totalRuns: config.runs, result: result.runData.result });

      // If this attempt passed and earlyExit is enabled, abort remaining attempts
      if (config.earlyExit && result.runData.result.status === 'passed') {
        emit({ type: 'experiment:earlyExit', evalName: attempt.fixture.name, runNumber: attempt.runIndex + 1 });
        abortControllers.get(attempt.fixture.name)!.abort();
      }

      // Reporters see the final attempt only (after any retry) and the result
      // after the user's onRunComplete hook, which ran inside runAttempt.
      if (reporters.length > 0) {
        const fingerprint = fingerprints?.[attempt.fixture.name];
        const contentFingerprint = contentFingerprints?.[attempt.fixture.name];
        await notifyRunComplete(
          reporters,
          {
            schemaVersion: 1,
            experimentName,
            evalName: attempt.fixture.name,
            runIndex: attempt.runIndex,
            agent: config.agent,
            model: config.model,
            result: result.runData.result,
            ...(fingerprint ? { fingerprint } : {}),
            ...(contentFingerprint ? { contentFingerprint } : {}),
          },
          { secrets: reporterSecrets, onFailure: onReporterFailure },
        );
      }
    }

    return result;
  };

  if (config.abortOnSignal) {
    process.on('SIGINT', abortAll);
    process.on('SIGTERM', abortAll);
  }
  let results: AttemptResult[];
  try {
    results = await Promise.all(attempts.map(runOne));
  } finally {
    process.off('SIGINT', abortAll);
    process.off('SIGTERM', abortAll);
  }

  // Group results by fixture, excluding aborted results
  const resultsByFixture = new Map<string, AttemptResult[]>();
  for (const fixture of fixtures) {
    resultsByFixture.set(fixture.name, []);
  }

  for (const result of results) {
    if (!result.aborted) {
      resultsByFixture.get(result.fixtureName)!.push(result);
    }
  }

  // Build eval summaries, respecting earlyExit
  const evalSummaries: EvalSummary[] = [];
  for (const fixture of fixtures) {
    const fixtureResults = resultsByFixture.get(fixture.name)!;

    // Sort by run index to process in order
    fixtureResults.sort((a, b) => a.runIndex - b.runIndex);

    const runDataList: EvalRunData[] = [];
    for (const result of fixtureResults) {
      runDataList.push(result.runData);

      // With earlyExit, stop counting after first pass
      if (config.earlyExit && result.runData.result.status === 'passed') {
        break;
      }
    }

    const summary = createEvalSummary(fixture.name, runDataList);
    evalSummaries.push(summary);
  }

  const completedAt = new Date();
  const experimentResults = createExperimentResults(config, evalSummaries, startedAt, completedAt);

  // Save results to disk
  const fixturePaths: Record<string, string> = {};
  for (const fixture of fixtures) {
    fixturePaths[fixture.name] = fixture.path;
  }
  const outputDir = saveResults(experimentResults, {
    resultsDir,
    experimentName,
    fingerprints,
    contentFingerprints,
    smoke,
    fixturePaths,
  });

  emit({ type: 'experiment:saved', outputDir });
  emit({ type: 'experiment:summary', results: experimentResults });

  const classifications = options.classify
    ? await options.classify(experimentResults, outputDir)
    : undefined;

  if (reporters.length > 0) {
    await notifyExperimentComplete(
      reporters,
      {
        schemaVersion: 1,
        experimentName,
        outputDir,
        results: experimentResults,
        reused: [...(options.reusedEvals ?? [])],
        ...(classifications ? { classifications: Object.fromEntries(classifications) } : {}),
      },
      { secrets: reporterSecrets, onFailure: onReporterFailure },
    );
  }

  return experimentResults;
}

/** The credentials a run of this experiment injects, for redacting reporter payloads. */
function reporterCredentials(
  agent: ReturnType<typeof getAgent>,
  config: RunnableExperimentConfig,
  apiKey: string,
): string[] {
  // Without a definition there is no judge to resolve; the codegen key and the
  // agentEnv values are still known.
  if (!agent.definition) return [apiKey, ...Object.values(config.agentEnv ?? {})];
  const modelPolicy = config.modelPolicy ?? 'agent-default';
  const options: AgentRunOptions = {
    prompt: '',
    model: modelPolicy === 'native-default' ? undefined : config.model,
    modelPolicy,
    timeout: config.timeout * 1000,
    apiKey,
    agentOptions: config.agentOptions,
    webResearch: config.webResearch,
    disableBundledSkills: config.disableBundledSkills,
    judge: config.judge,
    agentEnv: config.agentEnv,
  };
  return runCredentials(agent.definition, options);
}

/**
 * Run a single eval (for testing/debugging).
 */
export async function runSingleEval<T extends ResolvedExperimentConfig['model']>(
  fixture: EvalFixture,
  options: {
    agent?: ResolvedExperimentConfig['agent'];
    model: T;
    timeout: number;
    apiKey: string;
    setup?: ResolvedExperimentConfig['setup'];
    scripts?: string[];
    validation?: ResolvedExperimentConfig['validation'];
    sandbox?: ResolvedExperimentConfig['sandbox'];
    sandboxImage?: ResolvedExperimentConfig['sandboxImage'];
    sandboxUser?: ResolvedExperimentConfig['sandboxUser'];
    editPrompt?: (prompt: string) => string;
    verbose?: boolean;
    agentOptions?: ResolvedExperimentConfig['agentOptions'];
    webResearch?: ResolvedExperimentConfig['webResearch'];
    disableBundledSkills?: ResolvedExperimentConfig['disableBundledSkills'];
    judge?: ResolvedExperimentConfig['judge'];
    agentEnv?: ResolvedExperimentConfig['agentEnv'];
    verifier?: ResolvedExperimentConfig['verifier'];
    protectedPaths?: ResolvedExperimentConfig['protectedPaths'];
    afterAgent?: ResolvedExperimentConfig['afterAgent'];
    beforeValidation?: ResolvedExperimentConfig['beforeValidation'];
    afterValidation?: ResolvedExperimentConfig['afterValidation'];
    sandboxSnapshot?: ResolvedExperimentConfig['sandboxSnapshot'];
    agentPreinstalled?: ResolvedExperimentConfig['agentPreinstalled'];
    sharedSetup?: ResolvedExperimentConfig['sharedSetup'];
  }
): Promise<T extends Array<unknown> ? EvalRunData[] : EvalRunData> {
  const agentName = options.agent ?? 'vercel-ai-gateway/claude-code';
  assertRunRuntimeControls(
    agentName,
    {
      disableBundledSkills: options.disableBundledSkills,
      webResearch: options.webResearch,
    },
    options.judge?.agent,
  );
  const agent = getAgent(agentName);
  const o11yAgentName = agent.definition?.o11yAgentName ?? agentName;

  const models: string[] = Array.isArray(options.model) ? options.model : [options.model];
  const prompt = options.editPrompt ? options.editPrompt(fixture.prompt) : fixture.prompt;

  const results: EvalRunData[] = [];

  for (const model of models) {

	const agentResult = await agent.run(fixture.path, {
		prompt,
		model,
		modelPolicy: 'agent-default',
		timeout: options.timeout * 1000,
		apiKey: options.apiKey,
		setup: options.setup,
		scripts: options.scripts,
		validation: options.validation,
		sandbox: options.sandbox,
		sandboxImage: options.sandboxImage,
		sandboxUser: options.sandboxUser,
		agentOptions: options.agentOptions,
		webResearch: options.webResearch,
		disableBundledSkills: options.disableBundledSkills,
		judge: options.judge,
		agentEnv: options.agentEnv,
		verifier: options.verifier,
		protectedPaths: options.protectedPaths,
		afterAgent: options.afterAgent,
		beforeValidation: options.beforeValidation,
		afterValidation: options.afterValidation,
		sandboxSnapshot: options.sandboxSnapshot,
		agentPreinstalled: options.agentPreinstalled,
		sharedSetup: options.sharedSetup,
	});

    results.push(agentResultToEvalRunData(agentResult, { o11yAgentName }));
  }

  // TODO: remove this on the next major and return an array directly...it's just here to prevent breaking changes
  if(!Array.isArray(options.model)) {
	return results[0] as T extends Array<unknown> ? EvalRunData[] : EvalRunData;
  }

  return results as T extends Array<unknown> ? EvalRunData[] : EvalRunData;
}

async function settleWithin(work: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    work.catch(() => {}),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  clearTimeout(timer);
}
