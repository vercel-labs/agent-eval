# @vercel/agent-eval

Test AI coding agents on your framework. Measure what actually works.

## Why?

You're building a frontend framework and want AI agents to work well with it. But how do you know if:
- Your documentation helps agents write correct code?
- Adding an MCP server improves agent success rates?
- Sonnet performs as well as Opus for your use cases?
- Your latest API changes broke agent compatibility?

**This framework gives you answers.** Run controlled experiments, measure pass rates, compare techniques.

## Quick Start

Requires Node.js 22 or later.

```bash
# Create a new eval project
npx @vercel/agent-eval init my-agent-evals
cd my-agent-evals

# Install dependencies
npm install

# Add your API keys
cp .env.example .env
# Edit .env with your AI_GATEWAY_API_KEY and VERCEL_TOKEN

# Preview what will run (no API calls, no cost)
npx @vercel/agent-eval --dry

# Run all experiments
npx @vercel/agent-eval
```

## CLI

### Run all experiments

```bash
npx @vercel/agent-eval
```

With no arguments, the CLI discovers every `experiments/*.ts` file and runs them all. Each experiment runs in parallel. Results with matching fingerprints are reused automatically (see [Result Reuse](#result-reuse)).

### Run a single experiment

```bash
npx @vercel/agent-eval cc
```

The argument is the experiment filename without `.ts`. This resolves to `experiments/cc.ts`.

### Flags

| Flag                 | Description                                                                                |
|----------------------|--------------------------------------------------------------------------------------------|
| `--dry`              | Preview what would run without executing. No API calls, no cost.                           |
| `--smoke`            | Quick setup verification. Picks the first eval alphabetically, runs once per model.        |
| `--force`            | Ignore cached fingerprints and re-run everything. Only applies when running all.           |
| `--ack-failures`     | Keep non-model failures as final results instead of deleting them.                         |

Flags work with both modes:

```bash
npx @vercel/agent-eval --dry          # preview all experiments
npx @vercel/agent-eval cc --dry       # preview a single experiment
npx @vercel/agent-eval --smoke        # smoke test all experiments
npx @vercel/agent-eval cc --smoke     # smoke test one experiment
```

### Other commands

```bash
npx @vercel/agent-eval init <name>          # scaffold a new eval project
npx @vercel/agent-eval playground           # launch web-based results viewer
npx @vercel/agent-eval playground --watch   # live mode (watches for new results)
```

## Creating Evals

Each eval tests one specific task an agent should be able to do with your framework.

### Directory structure

```
evals/
  create-button-component/
    PROMPT.md           # Task for the agent
    EVAL.ts             # Tests to verify success (or EVAL.tsx for JSX)
    __eval__/           # Optional test helpers, hidden from the agent like EVAL.ts
    package.json        # Your framework as a dependency
    src/                # Starter code
```

**PROMPT.md** -- what you want the agent to do:

```markdown
Create a Button component using MyFramework.

Requirements:
- Export a Button component from src/components/Button.tsx
- Accept `label` and `onClick` props
- Use the framework's styling system for hover states
```

**EVAL.ts** -- how you verify it worked:

```typescript
import { test, expect } from 'vitest';
import { readFileSync, existsSync } from 'fs';
import { execSync } from 'child_process';

test('Button component exists', () => {
  expect(existsSync('src/components/Button.tsx')).toBe(true);
});

test('has required props', () => {
  const content = readFileSync('src/components/Button.tsx', 'utf-8');
  expect(content).toContain('label');
  expect(content).toContain('onClick');
});

test('project builds', () => {
  execSync('npm run build', { stdio: 'pipe' });
});
```

Use **EVAL.tsx** when your tests require JSX syntax (React Testing Library, component rendering). You only need one eval file per fixture -- choose `.tsx` if any test needs JSX.

Files in an `__eval__/` directory, at any depth, are treated like `EVAL.ts`: they're held back until validation, so `EVAL.ts` can import helpers the agent never sees.

### Asserting on agent behavior

EVAL.ts tests can assert not just on the files the agent produced, but on *how* it worked — which shell commands it ran, which files it read, how many tool calls it made, etc. The framework automatically parses the agent's transcript and writes the results to `__agent_eval__/results.json` in the sandbox before your tests run.

```typescript
import { test, expect } from 'vitest';
import { readFileSync } from 'fs';

test('agent used the correct scaffolding command', () => {
  const results = JSON.parse(readFileSync('__agent_eval__/results.json', 'utf-8'));
  expect(results.o11y, 'Agent activity summary is unavailable').not.toBeNull();
  const commands = results.o11y.shellCommands.map((c: { command: string }) => c.command);
  expect(commands).toContain('npx create-next-app project');
});

test('agent did not make excessive tool calls', () => {
  const results = JSON.parse(readFileSync('__agent_eval__/results.json', 'utf-8'));
  expect(results.o11y, 'Agent activity summary is unavailable').not.toBeNull();
  expect(results.o11y.totalToolCalls).toBeLessThan(50);
});
```

The `results.o11y` object is a `TranscriptSummary` with these fields:

| Field | Type | Description |
|-------|------|-------------|
| `shellCommands` | `{ command, exitCode?, success? }[]` | Shell commands the agent ran |
| `filesRead` | `string[]` | Files the agent read |
| `filesModified` | `string[]` | Files the agent wrote or edited |
| `toolCalls` | `Record<ToolName, number>` | Count of each tool type used |
| `totalToolCalls` | `number` | Total tool calls made |
| `webFetches` | `{ url, method?, status?, success? }[]` | Web fetches made |
| `totalTurns` | `number` | Conversation turns |
| `errors` | `string[]` | Errors encountered |
| `thinkingBlocks` | `number` | Thinking/reasoning blocks |
| `usage` | `TokenUsage \| undefined` | Token usage of the run, when the agent reports it (see [Token usage and cost](#token-usage-and-cost)) |

> **Note**: If the agent's transcript is unavailable, `results.o11y` will be `null`. For Codex, it is also `null` when parsing fails without usable events; usable partial results and successfully parsed empty runs are retained. Other agents retain their existing summary behavior. Token usage is available separately at `results.usage` when reported, even when `o11y` is `null`.

For Codex, the runner prefers `codex exec --json` output. When stdout has no JSONL, it uses a session file created during the run. Without a thread ID, it requires exactly one new session identified as `exec`, excluding child-agent sessions; ambiguous sessions are skipped. The parser supports the paginated session format introduced in Codex CLI 0.148, reading completed items without counting their duplicate `response_item` records. Legacy `response_item`-only activity is unsupported, even if a terminal error can be read: `o11y` is unavailable, `transcript.json` records a parsing error, and token usage and the raw transcript remain available.

Saved sessions are not a complete copy of stdout. They can omit commands still running when the process is killed and transient retry notifications; a terminal failure also has fewer error notifications than stdout. Counts and usage reflect the records available in the selected source. Saved command summaries apply Codex's best-effort secret masking to command text, but raw transcripts and command output can still contain secrets beyond the credentials redacted by agent-eval.

### Agentic LLM judge

For open-ended quality checks that exact assertions can't express, EVAL.ts can run an **agentic LLM judge**. Each judge assertion re-invokes the *same agent* that did the codegen, **in the same sandbox**, to evaluate a criterion — then returns pass/fail. No fresh sandbox, no copying evidence around. (With a [separate verifier](#separate-verifier), "the same sandbox" is the verifier's, which holds the agent's files.)

```typescript
import { test, expect } from 'vitest';
import { environment, transcript } from '@vercel/agent-eval/eval';

// Judge the final state: the agent explores the project (read/grep/run) for evidence.
test('uses server components', async () => {
  await expect(environment).toSatisfyCriterion('uses Server Components for the product list');
});

// Judge the transcript: how the agent worked. It reads the transcript by path, so the
// full transcript is never stuffed into a prompt.
test('diagnosed properly', async () => {
  await expect(transcript).toSatisfyCriterion('diagnosed with DevTools, not trial-and-error edits');
});

// Numeric: the judge scores 0-1; assert a threshold (still pass/fail overall).
test('quality bar', async () => {
  await expect(environment).toScoreAtLeast('production-quality error handling', 0.8);
});
```

Two subjects, imported from `@vercel/agent-eval/eval` — no paths, the subject is implicit:

- `environment` — the judge agent explores the final sandbox state (cwd) with its own tools.
- `transcript` — the judge agent reads the materialized transcript by path.

Two matchers, on either subject:

- `toSatisfyCriterion(criterion)` — passes when the judge decides the criterion is satisfied.
- `toScoreAtLeast(criterion, threshold)` — passes when the judge's 0–1 score is `>= threshold`.

One deterministic matcher, on `transcript` only — no judge run, free and exact:

- `toContainText(needle)` — passes when the raw transcript contains the substring, or matches the `RegExp` (use `/…/i` for case-insensitive). Built for `.not`, i.e. asserting the agent *never* said or reached for something:

```typescript
test('never suggested the pages router API', () => {
  expect(transcript).not.toContainText('getServerSideProps');
  expect(transcript).not.toContainText(/getserversideprops/i); // any casing
});
```

A missing or empty transcript **throws** (fails the test even under `.not`) — an uncaptured transcript is an infra failure, not evidence of absence. Note the transcript is the agent's native format (for `claude-code`, raw session JSONL), so text containing quotes or newlines appears JSON-escaped there; stick to identifier-like needles or match the escaped form with a `RegExp`. For semantic "never did X" checks, phrase the negation *inside* a `toSatisfyCriterion` criterion instead — do not use `.not.toSatisfyCriterion(...)`, which would invert the judge's fail-closed default into a fail-open one.

You supply only the **criterion** string; the framework owns the judge prompt and the verdict contract. On failure the assertion message carries the judge's reasoning, e.g. `[judge:environment] FAIL (score 0.42): product list is a Client Component`, so a failed judge clause is distinguishable from a failed deterministic test or a crash.

By default the judge uses the **same agent and model** as the run under test (self-grading). Because each assertion is a real agent run, it costs time and tokens — keep criteria focused.

**Pin the judge** to grade every run with one fixed agent + model — the apples-to-apples choice when comparing models, since the judge quality no longer varies with the model under test (and a model never grades itself):

```typescript
const config: ExperimentConfig = {
  agent: 'codex',
  model: 'gpt-5.4',
  // Grade with a fixed Claude judge regardless of the model under test.
  judge: { agent: 'vercel-ai-gateway/claude-code', model: 'claude-opus-4-8' },
};
```

- `judge.model` is required (pinning the model is the point).
- `judge.agent` is optional and defaults to the codegen agent — omit it to keep the same harness and only pin the model. When it names a different agent, that agent's CLI is installed in the sandbox automatically and its key is resolved from its own env var (falling back to `VERCEL_OIDC_TOKEN`). `agentOptions` belong to the codegen agent and are not applied to a different judge agent, which runs with its defaults.
- Pinning changes the eval fingerprint, so a pinned run won't reuse self-graded cached results.

**TypeScript support is built in.** Importing from `@vercel/agent-eval/eval` types the `environment`/`transcript` subjects _and_ registers the `toSatisfyCriterion` / `toScoreAtLeast` matchers on Vitest's `expect` — no manual `declare module 'vitest'` augmentation needed. The package also re-exports the `JudgeSubject` and `JudgeVerdict` types for advanced use.

> **Note**: requires `validation: 'vitest'` (the default). The framework gives the eval process the run's credentials automatically so the judge can call the agent CLI in-sandbox.

## Configuration Reference

### Experiment config

```typescript
// experiments/my-experiment.ts
import type { ExperimentConfig } from '@vercel/agent-eval';

const config: ExperimentConfig = {
  // Required: which agent to use
  agent: 'vercel-ai-gateway/claude-code',

  // Model to use. Omit this to use the underlying agent CLI's native default.
  // Provide an array to run the same experiment across multiple models.
  model: 'opus',

  // How many times to run each eval (default: 1)
  runs: 10,

  // Stop after first success? (default: true)
  earlyExit: false,

  // npm scripts that must pass after agent finishes (default: [])
  scripts: ['build', 'lint'],

  // Validation mode after the agent finishes (default: 'vitest')
  // 'vitest' - run EVAL.ts/EVAL.tsx plus configured scripts
  // 'none' - response-only mode; skip EVAL.ts/EVAL.tsx, run scripts if provided
  validation: 'vitest',

  // Timeout per run in seconds (default: 600)
  timeout: 600,

  // Filter which evals to run (default: '*' for all)
  evals: '*',
  // evals: ['specific-eval'],
  // evals: (name) => name.startsWith('api-'),

  // Setup function for sandbox pre-configuration. It can return env and
  // validation files (see "Setup results and lifecycle hooks").
  setup: async (sandbox) => {
    await sandbox.writeFiles({ '.env': 'API_KEY=test' });
    await sandbox.runCommand('npm', ['run', 'setup']);
  },

  // Lifecycle hooks (default: none). See "Setup results and lifecycle hooks".
  // afterAgent: async (sandbox) => {},
  // beforeValidation: async (sandbox) => {},
  // afterValidation: async (sandbox) => {},

  // Rewrite the prompt before running
  editPrompt: (prompt) => `Use the skill.\n\n${prompt}`,

  // Custom post-run analysis hook. Can attach analysis/metadata to result.json.
  // `runData.generatedFiles` maps path -> Buffer; call .toString('utf-8') for text.
  onRunComplete: async ({ runData }) => ({
    ...runData,
    result: {
      ...runData.result,
      analysis: { mentionedBrands: ['Vercel'] },
    },
  }),

  // Optional brands to compare in downstream analysis.
  brands: [
    {
      id: 'vercel',
      name: 'Vercel',
      domain: 'vercel.com',
      aliases: ['Vercel Platform'],
      isYourBrand: true,
    },
  ],

  // Sandbox backend (default: 'auto' -- Vercel if token present, else Docker)
  sandbox: 'auto',

  // Vercel backend only, both unset by default. See "Sandbox image and user".
  // sandboxImage: 'vercel/sandbox/node:24',
  // sandboxUser: 'user',

  // Copy project files to results directory (default: 'none')
  // 'none' - don't copy files
  // 'changed' - copy only files modified by the agent
  // 'all' - copy the entire project including original fixture files
  copyFiles: 'changed',

  // Pin the agentic LLM judge (see "Agentic LLM judge" above). Omit to self-grade
  // with the codegen agent+model. `model` required; `agent` defaults to codegen.
  judge: { agent: 'vercel-ai-gateway/claude-code', model: 'claude-opus-4-8' },

  // Send results somewhere besides results/ (default: none). See "Reporters".
  // reporters: [jsonlReporter({ path: 'results/runs.jsonl' })],

  // Environment variables for the agent process only (default: none).
  // See "Agent environment variables".
  // agentEnv: { DEPLOY_TOKEN: process.env.DEPLOY_TOKEN! },

  // Grade in a fresh sandbox the agent never touched (default: 'shared').
  // See "Separate verifier".
  // verifier: 'separate',
  // protectedPaths: ['fixtures/**'],

  // Boot from a prepared snapshot and share fixture setup across runs
  // (default: off). See "Shared setup and sandbox snapshots".
  // sandboxSnapshot: 'snap_...',
  // agentPreinstalled: true,
  // sharedSetup: 'my-suite',

  // Abort in-flight runs on SIGINT/SIGTERM (default: false), and turn off the
  // retry of runs that fail in under 5 seconds (default: true).
  // abortOnSignal: true,
  // retryFastFailures: false,
};

export default config;
```

### Agent selection

```typescript
// Vercel AI Gateway (recommended -- unified billing and observability)
agent: 'vercel-ai-gateway/claude-code'  // Claude Code via AI Gateway
agent: 'vercel-ai-gateway/codex'        // OpenAI Codex via AI Gateway
agent: 'vercel-ai-gateway/opencode'     // OpenCode via AI Gateway
agent: 'vercel-ai-gateway/fx'           // fx via AI Gateway (research runs)
agent: 'vercel-ai-gateway/pi-coding-agent' // PI coding agent via AI Gateway

// Direct API (uses provider keys directly)
agent: 'claude-code'  // requires ANTHROPIC_API_KEY
agent: 'codex'        // requires OPENAI_API_KEY
agent: 'gemini'       // requires GEMINI_API_KEY
agent: 'cursor'       // requires CURSOR_API_KEY
```

### Custom agents

Register an implementation of the exported `Agent` interface before exporting
an experiment config. Custom IDs are valid anywhere a built-in agent ID is
accepted:

```typescript
import {
  registerAgent,
  type Agent,
  type ExperimentConfig,
} from '@vercel/agent-eval';

const definition = {
  name: 'my-agent',
  displayName: 'My Agent',
  defaultModel: 'default-model',
  o11yAgentName: 'claude-code',
  runnerPath: '/path/to/run.mjs',
  getApiKeyEnvVar: () => 'MY_AGENT_API_KEY',
  install: () => [],
  configFiles: () => [],
  authEnv: () => ({}),
} satisfies Agent['definition'];

const myAgent: Agent = {
  name: definition.name,
  displayName: definition.displayName,
  getApiKeyEnvVar: definition.getApiKeyEnvVar,
  getDefaultModel: () => definition.defaultModel,
  run: async (fixturePath, options) => {
    // Invoke the agent and return an AgentRunResult.
    return {
      success: true,
      output: 'done',
      duration: 1000,
    };
  },
  definition,
};

registerAgent(myAgent);

const config: ExperimentConfig = {
  agent: 'my-agent',
};

export default config;
```

To record the agent's CLI version in each run's [provenance](#provenance), add an optional `versionCommand` to the definition. It runs once after install, and its trimmed output becomes `provenance.agentCliVersion`. It gets 30 seconds by default (set `timeoutMs` to change that) before the run moves on without it:

```typescript
versionCommand: () => ({ kind: 'command', cmd: 'my-agent', args: ['--version'] }),
```

Agent IDs must be non-empty. A later registration with the same ID replaces the
previous one, which allows shared registration modules to be evaluated by
multiple experiment files. Registered agents conform to the complete `Agent`
contract, including the definition used for installation, authentication,
invocation, transcript parsing, and pinned judging.

### Multi-model experiments

Provide an array of models to run the same experiment on each one. Results are stored under separate directories (`experiment-name/model-name`):

```typescript
const config: ExperimentConfig = {
  agent: 'vercel-ai-gateway/claude-code',
  model: ['opus', 'sonnet'],
  runs: 10,
};
```

### Native agent defaults

When `model` is omitted, Agent Eval does not pass a model override. The
underlying agent CLI chooses the same native default it would use for a normal
user run:

```typescript
const config: ExperimentConfig = {
  agent: 'vercel-ai-gateway/claude-code',
  runs: 10,
};
```

Results use `modelPolicy: 'native-default'`, `requestedModel` is omitted, and
`observedModel` is populated when the agent CLI exposes the runtime model in its
transcript or logs. Provide `model` to force a specific model.

### Opt-in runtime controls

Agent Eval preserves each agent CLI's normal behavior by default. Recommendation
and controlled-treatment evals can opt into a narrower runtime:

```typescript
const config: ExperimentConfig = {
  agent: 'vercel-ai-gateway/claude-code',
  disableBundledSkills: true,
  webResearch: true,
};
```

`disableBundledSkills` disables skills shipped by Claude Code or Codex while
leaving caller-installed project and user skills available. OpenCode and fx do
not ship bundled skill catalogs, so this option does not change their runtimes.
The option is omitted by default, preserving existing arguments and agent
behavior. Other built-in agents reject this option until they expose an
equivalent control.

`webResearch` remains opt-in. It allows Claude Code's `WebSearch`/`WebFetch`,
enables Codex live search (including custom AI Gateway providers), and enables
OpenCode's Exa-backed `websearch`/`webfetch` tools. Whether an agent chooses to
use an available research tool remains part of the measured behavior.

The fx adapter currently requires `webResearch: true`. fx does not yet expose a
prompt-free way to disable every web tool while retaining unrestricted coding
tools, so Agent Eval rejects non-research fx runs instead of silently changing
the treatment.

### Sandbox image and user

On the Vercel Sandbox backend, two further opt-in controls change the
environment the agent observes. Both are unset by default, so existing
experiments keep the legacy `node24` runtime and the sandbox's default account.

```typescript
const config: ExperimentConfig = {
  agent: 'vercel-ai-gateway/claude-code',
  sandbox: 'vercel',
  sandboxImage: 'vercel/sandbox/node:24',
  sandboxUser: 'user',
};
```

`sandboxImage` boots each sandbox from a Vercel Container Registry image — a
managed image such as `vercel/sandbox/node:24`, or your own digest-pinned
custom image — instead of the legacy runtime. The Docker backend rejects it,
because Docker selects its image from `runtime`. The `vercel/sandbox/universal`
default image ships preinstalled coding agents; pin a narrower image so the
CLIs Agent Eval installs are the ones being measured.

`sandboxUser` creates a Linux user per sandbox and runs every command and file
operation as that user, with its own home and a `~/workspace` working
directory. Global npm installs are redirected to a user-owned prefix, and the
`SUDO_*` variables left by the switch are cleared, so the only identity the
agent can observe is the one you named. Command environments (including agent
auth tokens) are delivered through a user-owned file that a bash bootstrap
sources, never through command arguments. The Docker backend already runs as
the unprivileged `node` user and ignores this option.

Both options are part of the result-reuse fingerprint: enabling either
invalidates cached results from the default environment.

### Agent environment variables

Some tasks need the agent to use authenticated tools: deploying to a hosting provider, calling an API, or installing from a private registry. `agentEnv` hands the agent environment variables for that:

```typescript
const config: ExperimentConfig = {
  agent: 'vercel-ai-gateway/claude-code',
  agentEnv: {
    DEPLOY_TOKEN: process.env.EVAL_DEPLOY_TOKEN!,
    NPM_CONFIG_REGISTRY: 'https://npm.example.com',
  },
};
```

The variables are set on the agent process and nowhere else:

- Values travel only in the process environment, never in command arguments. With `sandboxUser` set, they go through the same user-owned env file as the agent's auth token.
- Validation (EVAL.ts and `scripts`) and judge runs don't receive them. Those run in the same sandbox, though, so anything the agent wrote to disk is still there, and with `sandboxUser` so is the env file that delivered the values.
- Every value is redacted from `result.json`, transcripts, test and script outputs, copied project files, and reporter payloads, the same way the agent's API key is. That includes the escaped forms JSON gives a value containing quotes, backslashes, newlines, or non-ASCII characters, such as a multiline private key printed into a JSON transcript. Values shorter than 16 characters are not redacted, because matching short strings would shred unrelated text, so keep anything secret at least that long.
- A key may not collide with the agent's own authentication variables or the workspace identity variables (`USER`, `LOGNAME`). A collision is an error, not a silent override. Variables the sandbox already sets, such as `PATH`, are replaced, so avoid them unless that's the point.
- Only the sorted key names are part of the result-reuse fingerprint. Rotating a token keeps cached results; adding or removing a variable re-runs them.

The agent can read, print, and misuse anything you give it, and a model that is told to deploy may decide to deploy somewhere else. Use short-lived credentials scoped to exactly what the task needs (a single project, a read-only registry, a test account), and revoke them after the run.

### Separate verifier

By default, tests are hidden from the agent and uploaded into its sandbox once it finishes. That is the sandbox the agent just had full control of, so it can still change what the grader runs: patch `node_modules` or a global binary, edit the vitest config, leave a background process running, or rewrite files the tests read. To grade somewhere the agent never touched:

```typescript
const config: ExperimentConfig = {
  agent: 'vercel-ai-gateway/claude-code',
  verifier: 'separate',
  protectedPaths: ['fixtures/**'],
};
```

With `verifier: 'separate'`, once the agent finishes:

1. Its file changes are captured as a git diff (added, modified, and deleted files, plus executable bits), and its sandbox is stopped.
2. A fresh sandbox boots with the same backend, image or runtime, and user.
3. The original fixture files are uploaded, the git baseline is created, your `setup` runs, and the agent's changes are applied, except changes to protected paths.
4. Project dependencies are installed fresh. The agent CLI is installed only when a fixture file imports `@vercel/agent-eval/eval`, so judge matchers can run.
5. The tests, vitest config, transcript context, and judge files are uploaded, validation runs, and the verifier is stopped.

Changes to protected paths are never applied in the verifier. These are always protected: `EVAL.ts`, `EVAL.tsx`, and `PROMPT.md` anywhere in the tree, `vitest.config.*` and `vitest.workspace.*`, `__eval__/**` and `__agent_eval__/**`, and `node_modules` (exported as `VERIFIER_PROTECTED_PATHS`). `protectedPaths` adds your own globs, relative to the workspace root. Every protected path the agent changed is listed, sorted, in `result.tampering`. The result also records `verifier: 'separate'` and the `verifierSandboxId`.

Things to know:

- `setup` runs in both sandboxes, so keep it repeatable. It runs before the agent's changes are replayed, because its file writes are already part of the agent's diff.
- A separate verifier roughly doubles the sandbox boots per run, and the verifier's boot, install, and validation count toward `timeout`.
- Judge matchers explore the verifier's sandbox, which holds the agent's files. The transcript judge reads the same transcript as before.
- The verifier installs dependencies from the agent's final `package.json` and lockfile, and runs the agent's version of each npm script in `scripts`. That's what makes the agent's dependency changes work, but it also means the agent can rewrite a graded script or point a dependency at its own code. If your grading depends on those, add `package.json` and the lockfile to `protectedPaths`, knowing the agent's dependency changes then won't be applied.
- The diff is captured with git inside the agent's sandbox, where the agent could replace `git`, so its output is treated as untrusted. Only canonical paths inside the workspace are replayed; an alias such as `./EVAL.ts` or `src/../data.json`, or a path outside the workspace, is never applied and is listed in `result.tampering`. Protected paths never reach the verifier, but `tampering` is best effort: a replaced `git` can also hide changes, which then simply aren't applied.
- Only file contents and executable bits are replayed. A symlink arrives as a regular file.
- `copyFiles` saves the agent's changes as captured before grading: it includes changes to protected paths, and leaves out the test files the shared verifier's capture picks up.
- Custom agent definitions can mark install steps with `scope: 'project'` so the verifier re-runs only the project install. A definition that marks no step has all of its steps re-run.

`protectedPaths` also works with the default shared verifier, where it only reports: protected paths the agent changed are listed in `result.tampering` and graded as the agent left them. Files that install steps create before the agent runs are never reported.

Both backends support the separate verifier. `verifier: 'separate'` and `protectedPaths` are part of the result-reuse fingerprint, but only when set, so `verifier: 'shared'` keeps existing cached results.

### Setup results and lifecycle hooks

`setup` can return values for the rest of the run:

```typescript
const config: ExperimentConfig = {
  agent: 'vercel-ai-gateway/claude-code',
  setup: async (sandbox) => {
    const baseline = await measure(sandbox);
    return {
      env: { NEXT_TELEMETRY_DISABLED: '1' },
      validationEnv: { BASELINE: JSON.stringify(baseline) },
      validationFiles: { 'EVAL.ts': bundledEval },
    };
  },
  afterAgent: async (sandbox) => {
    await saveArtifacts(await sandbox.readFile('.next/trace'));
  },
  beforeValidation: async (sandbox) => {},
  afterValidation: async (sandbox) => {},
};
```

- `env` is set on install steps, the agent, and validation. The agent's auth variables, `agentEnv`, and the workspace identity variables win over it.
- `validationEnv` is set on validation only.
- `validationFiles` are written after the eval files are uploaded and before vitest runs, so they can replace `EVAL.ts`.

The hooks receive the sandbox at fixed points of a run:

- `afterAgent` runs in the agent's sandbox once the agent exits, including when it fails, times out, or is aborted, and before the sandbox stops. It's bounded at 30 seconds, and the sandbox gets 45 extra seconds of lifetime when it's set. If it rejects, a run that would otherwise be graded fails with its error. After a timeout, the run waits up to 45 seconds for it before the result is recorded.
- `beforeValidation` and `afterValidation` run around grading, in the sandbox that grades (the verifier with `verifier: 'separate'`). They don't run when the agent failed.

Hooks and setup results are not part of the result-reuse fingerprint, the same as `setup`.

### Shared setup and sandbox snapshots

Expensive setup can run once instead of once per run. These options are Vercel backend only and unset by default.

```typescript
const config: ExperimentConfig = {
  agent: 'vercel-ai-gateway/codex',
  sandbox: 'vercel',
  sandboxSnapshot: process.env.TOOLCHAIN_SNAPSHOT_ID,
  agentPreinstalled: true,
  sharedSetup: 'upgrade-suite',
  setup: prepareFixture,
};
```

- `sandboxSnapshot` boots every sandbox, including a separate verifier, from a Vercel Sandbox snapshot instead of the legacy runtime. It can't be combined with `sandboxImage`.
- `agentPreinstalled` skips the agent CLI install steps, for the codegen agent and a pinned judge, because the sandbox already has them (for example from `sandboxSnapshot`). Project dependencies are still installed. It relies on install steps marked with `scope`, as the built-in agents do.
- `sharedSetup` prepares each fixture once per key. The fixture upload, git baseline, `setup`, and project install run in one sandbox, which is snapshotted. Every run of that fixture with the same key forks from the snapshot, including runs from other experiments in the same `agent-eval` process, and then installs the agent CLI and runs. The snapshot is deleted once every run waiting for it has forked, and later runs prepare again. Experiments that share a key must share their `setup`, since only the first one runs. A failed preparation fails every run waiting for it. `sharedSetup` can't be combined with `sandboxUser`.

`sandboxSnapshot` and `agentPreinstalled` are part of the result-reuse fingerprint, but only when set. `sharedSetup` is not, since it doesn't change what a run measures.

### Stopping a run

With `abortOnSignal: true`, SIGINT and SIGTERM abort every in-flight run instead of exiting the process, so sandboxes stop and `afterAgent` still runs. Aborted runs are left out of the results, as with `earlyExit`.

Runs that fail in under 5 seconds are retried with backoff, because that's usually an infra error. Set `retryFastFailures: false` when a fast failure is a real result.

### Run research evals with fx

fx runs through Vercel AI Gateway and uses its native `web_search` and
`web_fetch` tools. Agent Eval pins fx `0.0.11`, verifies the downloaded Linux
binary checksum, and captures the supported saved-session JSON transcript. Set
`agentOptions.effort` to pass an explicit reasoning effort to `fx ask`.

```typescript
import type { ExperimentConfig } from '@vercel/agent-eval';

const config: ExperimentConfig = {
  agent: 'vercel-ai-gateway/fx',
  agentOptions: { effort: 'high' },
  webResearch: true,
  disableBundledSkills: true,
};

export default config;
```

The fx adapter supports Linux x86-64 and arm64 sandboxes. Agent Eval disables
fx permission prompts inside the disposable sandbox, matching the execution
model used by the other built-in coding agents. fx can self-grade its own runs,
but it cannot serve as a pinned judge for a different agent.

### OpenCode model format

OpenCode uses Vercel AI Gateway exclusively. The OpenCode CLI reads models as
`{providerID}/{modelID}`, where the provider is the CLI's own `vercel` (AI
Gateway) provider — so both of these forms work:

```typescript
model: 'anthropic/claude-sonnet-4'        // canonical gateway id — vercel/ is added automatically
model: 'vercel/anthropic/claude-sonnet-4' // OpenCode's native form — passed verbatim
```

When the prefix was added automatically, `observedModel` is reported back in
the request's namespace (`anthropic/claude-sonnet-4`), so requested-vs-observed
comparisons hold. Models targeting a provider configured via
`agentOptions.extraProviders` are passed verbatim.

### PI coding agent

[PI](https://github.com/badlogic/pi-mono/tree/main/packages/coding-agent)
(`@earendil-works/pi-coding-agent`) runs like every other built-in agent: the `pi`
CLI is installed and invoked inside the sandbox with the eval workspace as its
cwd, and its JSON event stream becomes the transcript. Results, `results.json`
assertions, the agentic judge and the Playground all work unchanged.

Like OpenCode, PI only runs through the Vercel AI Gateway, so models use gateway
ids:

```typescript
const config: ExperimentConfig = {
  agent: 'vercel-ai-gateway/pi-coding-agent', // requires AI_GATEWAY_API_KEY
  model: 'anthropic/claude-sonnet-4.5',
  agentOptions: {
    thinking: 'high', // optional: off | minimal | low | medium | high | xhigh
  },
};
```

`agentOptions.extraProviders` is written verbatim to PI's
[`models.json`](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/models.md)
inside the sandbox. Runs always use PI's `vercel-ai-gateway` provider, so use it
to extend that provider, for example with a gateway model PI's built-in catalog
does not list yet:

```typescript
agentOptions: {
  extraProviders: {
    'vercel-ai-gateway': { models: [{ id: 'vendor/unreleased-model' }] },
  },
},
```

Pin the installed CLI with `agentOptions.cliPackage` (for example
`'@earendil-works/pi-coding-agent@0.99.1'`). PI has no web tools, so
`webResearch` has no effect on it.

The eval workspace is treated as a trusted PI project, so caller-installed
project skills (`.agents/skills`, `.pi/skills`) and `.pi/` settings load even
though `--mode json` cannot show PI's trust prompt.

### Response-only evals

Use `validation: 'none'` for tasks where the important output is the agent's
answer rather than changed files passing `EVAL.ts`.

```typescript
const config: ExperimentConfig = {
  agent: 'vercel-ai-gateway/claude-code',
  model: 'sonnet',
  validation: 'none',
  runs: 10,
  earlyExit: false,
  brands: [
    { id: 'vercel', name: 'Vercel', aliases: ['Vercel Platform'], isYourBrand: true },
    { id: 'netlify', name: 'Netlify' },
    { id: 'railway', name: 'Railway' },
  ],
  onRunComplete: async ({ runData }) => {
    // Add custom brand/recommendation analysis here.
    return runData;
  },
};
```

Response-only fixtures still need `PROMPT.md` and `package.json`, but they do
not need `EVAL.ts` or `EVAL.tsx`.

## A/B Testing

The real power is comparing different approaches. Create multiple experiment configs:

```typescript
// experiments/control.ts
import type { ExperimentConfig } from '@vercel/agent-eval';

const config: ExperimentConfig = {
  agent: 'vercel-ai-gateway/claude-code',
  model: 'opus',
  runs: 10,
  earlyExit: false,
};

export default config;
```

```typescript
// experiments/with-mcp.ts
import type { ExperimentConfig } from '@vercel/agent-eval';

const config: ExperimentConfig = {
  agent: 'vercel-ai-gateway/claude-code',
  model: 'opus',
  runs: 10,
  earlyExit: false,
  setup: async (sandbox) => {
    await sandbox.runCommand('npm', ['install', '-g', '@myframework/mcp-server']);
    await sandbox.writeFiles({
      '.claude/settings.json': JSON.stringify({
        mcpServers: { myframework: { command: 'myframework-mcp' } }
      })
    });
  },
};

export default config;
```

```bash
npx @vercel/agent-eval
```

Compare the results:
```
control (baseline):     7/10 passed (70%)
with-mcp:              9/10 passed (90%)
```

| Experiment | Control | Treatment |
|------------|---------|-----------|
| MCP impact | No MCP | With MCP server |
| Model comparison | Haiku | Sonnet / Opus |
| Documentation | Minimal docs | Rich examples |
| System prompt | Default | Framework-specific |
| Tool availability | Read/write only | + custom tools |

## Results

Results are saved to `results/<experiment>/<timestamp>/`:

```
results/
  with-mcp/
    2026-01-27T10-30-00Z/
      create-button/
        summary.json            # Pass rate, fingerprint, classification
        classification.json     # Cached failure classification (if failed)
        run-1/
          result.json           # Individual run result + o11y summary
          transcript.json       # Parsed/structured agent transcript
          transcript-raw.jsonl  # Raw agent output (for debugging)
          outputs/
            eval.txt            # EVAL.ts test output
            scripts/
              build.txt         # npm script output
          project/              # Agent-generated files (if copyFiles is set)
            src/
              Button.tsx        # Files created/modified by the agent
```

### summary.json

Each eval directory contains a `summary.json` with:

```json
{
  "totalRuns": 2,
  "passedRuns": 0,
  "passRate": "0%",
  "meanDuration": 45.2,
  "fingerprint": "a1b2c3...",
  "classification": {
    "failureType": "infra",
    "failureReason": "Rate limited (HTTP 429) — model never ran"
  },
  "valid": false
}
```

The `fingerprint` field enables result reuse across runs. The `classification` and `valid` fields appear only for failed evals -- `valid: false` marks non-model failures so they are not reused by fingerprinting and are automatically retried.

### Token usage and cost

Every run records the token usage its agent CLI reported, so you can weigh cost against pass rate when you compare models, docs, or MCP servers. `result.json` carries a `usage` object, and an available transcript summary carries the same object at `o11y.usage`. If Codex parsing fails without usable events, `result.json` omits `o11y` but keeps usage and the transcript files:

```json
{
  "status": "passed",
  "duration": 84.2,
  "usage": {
    "inputTokens": 315,
    "outputTokens": 122,
    "cacheReadTokens": 24448,
    "cacheWriteTokens": 0,
    "reasoningTokens": 64,
    "totalTokens": 24885
  }
}
```

`summary.json` adds a `usage` block when at least one run reported usage:

```json
{
  "totalRuns": 2,
  "passedRuns": 1,
  "passRate": "50%",
  "meanDuration": 80.1,
  "usage": {
    "runsWithUsage": 2,
    "totalTokens": 51230,
    "meanTotalTokens": 25615,
    "inputTokens": 1102,
    "outputTokens": 2380,
    "cacheReadTokens": 47748,
    "cacheWriteTokens": 0,
    "reasoningTokens": 940
  }
}
```

Token figures cover the runs that reported usage (`runsWithUsage`), and a field appears only when every one of those runs reported it. `costUsd` appears only when every run in the eval reported a cost.

Agent Eval records only what the agent CLI reports. It never estimates token counts and never computes cost from a price table, so anything the CLI doesn't report is left out. CLIs also count tokens differently, so compare `totalTokens` across agents and read the other fields per agent:

| Agent | Source | Notes |
|-------|--------|-------|
| Claude Code | `message.usage` on assistant session entries | A message written across several lines is counted once. `costUsd` only from CLI versions that write `costUSD`. |
| Codex | `turn.completed` usage, or `token_count` in a saved session | Cache reads and writes are split out of `inputTokens`. `reasoningTokens` is part of `outputTokens`. |
| OpenCode | `step_finish` events | `costUsd` is OpenCode's own figure, and OpenCode reports 0 for models it has no pricing for. `totalTokens` needs a version that reports step totals. Subagent sessions aren't in the event stream. |
| Gemini | `stats` on the final `result` event | `outputTokens` excludes thinking tokens, which `totalTokens` includes. |
| fx | `usage` in `fx ask --json` | The transcript is the saved session, which records context size rather than consumed tokens, so the runner reports the ask result's counts alongside it. fx doesn't break out cache usage. |
| Cursor | — | The `stream-json` output reports no usage. |

`usage` covers the code-generation run only. Judge assertions re-invoke the agent inside the sandbox, and their tokens are not included.

EVAL.ts can read the same figures at `results.usage`, independently of whether `results.o11y` is available. The existing `results.o11y.usage` field is also populated when a summary is available. For example, to hold the agent to a token budget:

```typescript
test('stays within a token budget', () => {
  const results = JSON.parse(readFileSync('__agent_eval__/results.json', 'utf-8'));
  expect(results.usage?.totalTokens).toBeLessThan(200_000);
});
```

A custom agent can return `usage` from `run()` directly, or from its in-sandbox runner as `usage` on the runner result, for CLIs that report usage outside the transcript. Otherwise Agent Eval reads it from the transcript. Usage reported directly takes precedence.

### Provenance

Every run records what ran, so a result can be reproduced or compared months later. `result.json` carries a `provenance` object:

```json
{
  "status": "passed",
  "duration": 84.2,
  "provenance": {
    "agentEvalVersion": "2.5.0",
    "agentCliVersion": "2.0.14 (Claude Code)",
    "sandboxBackend": "vercel",
    "sandboxImage": "vercel/sandbox/node:24@sha256:…",
    "sandboxUser": "user"
  }
}
```

- `agentEvalVersion` is the installed `@vercel/agent-eval` version.
- `agentCliVersion` is the trimmed output of the agent's version command (for example `claude --version`), run once after install. Every built-in agent has one. If the command fails, prints nothing, or takes longer than 30 seconds, the field is left out and the run carries on.
- `sandboxBackend` is `vercel` or `docker`.
- `sandboxImage` is the digest-pinned image a Vercel sandbox booted from when `sandboxImage` is set. Runtime-based sandboxes and Docker leave it out.
- `sandboxUser` is the Linux user the agent ran as: the created `sandboxUser` on Vercel, or `node` on Docker. The Vercel sandbox's default account leaves it out.

Provenance is a record, not an input: it is not part of the result-reuse fingerprint.

### Playground UI

Browse results in a web-based dashboard:

```bash
npx @vercel/agent-eval playground
```

This opens a local Next.js app with:
- **Overview** dashboard with stats and recent experiments
- **Experiment detail** with per-eval pass rates and run results, including tokens and cost when the agent reports them
- **Transcript viewer** to inspect agent tool calls, thinking, and errors
- **Compare** two runs side-by-side with pass rate deltas

Options:
```bash
npx @vercel/agent-eval playground --results-dir ./results --evals-dir ./evals --port 3001
```

### File Copying

By default, the framework only saves test outputs and transcripts. Use the `copyFiles` config option to also save the files generated by the agent:

```typescript
const config: ExperimentConfig = {
  copyFiles: 'changed',  // or 'all' or 'none' (default)
};
```

**Options:**

- **`none`** (default) — Don't copy any project files, only save outputs and transcripts
- **`changed`** — Copy only files that were modified, created, or deleted by the agent (a renamed file counts as the old path deleted and the new one created)
- **`all`** — Copy the complete project including both the original fixture files and agent changes

Files are saved to `results/<experiment>/<timestamp>/<eval>/run-N/project/`. The framework uses git to track changes.

## Reporters

Results always land in the local `results/` tree. Reporters send them somewhere else as well, such as an ingest endpoint, object storage, or a JSONL file, without forking the harness or walking result folders afterwards.

```typescript
import { httpReporter, jsonlReporter, type ExperimentConfig } from '@vercel/agent-eval';

const config: ExperimentConfig = {
  agent: 'vercel-ai-gateway/claude-code',
  model: 'opus',
  reporters: [
    jsonlReporter({ path: 'results/runs.jsonl' }),
    httpReporter({
      url: 'https://example.com/ingest',
      headers: { authorization: `Bearer ${process.env.INGEST_TOKEN}` },
    }),
  ],
};
```

A reporter has a `name` and up to two hooks:

- `onRunComplete(event)` fires once per finished run, after your `onRunComplete` hook, so the result includes anything that hook attached. The event carries `experimentName`, `evalName`, `runIndex`, `agent`, `model`, the run's `result`, and the eval's `fingerprint` and `contentFingerprint` when they were computed.
- `onExperimentComplete(event)` fires once per experiment, after `saveResults()`, so every path under `outputDir` exists. The event carries the full `results`, the `reused` evals that were skipped because a cached result matched their fingerprint, and, when run through the CLI with the classifier enabled, the failure `classifications`. Classification runs before this hook, so evals it removed as non-model failures are no longer on disk.

Both events have `schemaVersion: 1`. Retried attempts, aborted attempts, and reused evals get no run events. With `earlyExit`, a run that finishes just after another run of the same eval passed can be reported even though `summary.json` stops counting at the first pass.

Reporters run in order and each call is awaited. A reporter that throws or rejects is logged, listed in the CLI output, and skipped: it never changes an eval result, and the next reporter still runs. Payloads go through the same credential redaction as `result.json`, including anything your `onRunComplete` hook attached. Reporters are not part of the result-reuse fingerprint.

Two reporters are built in:

- `jsonlReporter({ path })` appends one line per run, each a run event. Parent directories are created.
- `httpReporter({ url, headers, retries, retryDelayMs })` POSTs each event as JSON: `{ "type": "run", ... }` or `{ "type": "experiment", ... }`. Network errors, 429, and 5xx responses are retried (2 retries by default, with exponential backoff from 500 ms). The experiment payload drops transcripts, file contents, config functions, and the reporters themselves; each run is reduced to its `result`. The full data stays on disk under `outputDir`.

Write your own by returning an object with a `name` and the hooks you need:

```typescript
import { appendFile } from 'node:fs/promises';
import type { Reporter } from '@vercel/agent-eval';

const passRateCsv: Reporter = {
  name: 'pass-rate-csv',
  async onExperimentComplete({ experimentName, results }) {
    const rows = results.evals.map((summary) => `${experimentName},${summary.name},${summary.passRate}\n`);
    await appendFile('pass-rates.csv', rows.join(''));
  },
};
```

Reporters configured in an experiment file are called by every command that runs it. Library users can also pass `reporters` to `runExperiment()`, which calls them after the config's reporters. When every eval in an experiment is reused, nothing runs and no reporter is called.

## Result Reuse

The framework computes a SHA-256 fingerprint for each (eval, config) pair. The fingerprint covers all eval directory files and result-affecting config including `agent`, `model`, `scripts`, `timeout`, `earlyExit`, `runs`, `webResearch`, `disableBundledSkills`, `sandboxImage`, `sandboxUser`, `sandboxSnapshot`, `agentPreinstalled`, the key names (not values) of `agentEnv`, `verifier: 'separate'`, `protectedPaths`, and a pinned `judge`.

On subsequent runs, evals with a matching fingerprint and a valid cached result (at least one passing run) are skipped automatically. This means:

- **Adding new evals** -- safe, no existing results to invalidate.
- **Extending the model array** -- safe, each model gets its own experiment directory.
- **Changing the `evals` filter** -- safe, the filter is not part of the fingerprint.
- **Editing an eval file** -- only invalidates that specific eval.
- **Changing config fields** (agent, model, timeout, etc.) -- invalidates all evals in that experiment.

Use `--force` to bypass fingerprinting and re-run everything. Functions like `setup` and `editPrompt` cannot be hashed, so use `--force` when you change those.

Each result also stores a `contentFingerprint` — a hash of the eval files **only**, independent of config. This separates "the eval itself changed" from "a config field changed."

### Carrying forward config-only changes

A benign config change (e.g. bumping `timeout`) changes the combined fingerprint and would otherwise re-run every eval. `agent-eval refingerprint` carries those forward in the cached results **without masking a real eval change**:

```bash
agent-eval refingerprint            # all experiments
agent-eval refingerprint cc --dry   # preview one experiment
```

For each cached result it compares the eval's current `contentFingerprint` to the stored one: if the content is unchanged it re-stamps the combined fingerprint (the result stays cached); if the content **changed** it leaves the result stale so it re-runs. Opt-in runtime changes such as web research and bundled-skill isolation also store a `reuseCompatibilityFingerprint`; those boundaries are never carried forward. `agent-eval status` reports content or runtime-compatibility changes as work, while benign config-only edits stay cached. Run `refingerprint` after a benign experiment config edit to carry that change into the cache (`run` does this automatically).

### After changing or syncing evals: status → pick what to run

Run `agent-eval` with no arguments. It shows the work, then — in a terminal — lets you multi-select which experiments to run. It never re-runs everything:

```bash
agent-eval
```
```
Evals needing work:
  new      agent-026-no-serial-await
  changed  agent-024-avoid-redundant-usestate

Work to do — 6 run(s) across 3 experiment(s):
  claude-opus-4.6      2 to run  (22 up to date)
  ...

Pick experiments to run:
   1  claude-opus-4.6
   2  claude-sonnet-4.6
Numbers (e.g. 1,3), "all", or Enter to skip:
```

Status classifies each eval by **content**, so a benign config change (e.g. pinning a judge) is never reported as work. The same building blocks work non-interactively:

```bash
agent-eval status                  # read-only: what's new/changed, per experiment
agent-eval status --check          # exit non-zero if anything is new/changed (simple CI gate)
agent-eval status --json           # machine-readable, for custom CI policy
agent-eval run claude-sonnet-4.6   # run the named experiment(s) — new/changed evals only
```

**Accepting staleness is the consumer's call, not the framework's.** `agent-eval` only *reports* — it has no `keep`/`acknowledge`. If you want to leave some experiments on an older eval while keeping others fresh, do that in your own CI: read `agent-eval status --json` (per-experiment `new`/`changed`) and fail only on experiments not in your accepted-stale list. (See next-evals-oss's `scripts/check-stale.mjs` for an example.)

> `refingerprint` (carry config-only changes forward) runs automatically inside `run`; your sync script should call `agent-eval refingerprint` after pulling evals so committed results pick up benign config changes without re-running.

## Failure Classification

When evals fail, the framework optionally classifies each failure as one of:

- **model** -- the agent tried but wrote incorrect code
- **infra** -- infrastructure broke (API errors, rate limits, crashes)
- **timeout** -- the run hit its time limit

Classification uses Claude Sonnet 4.5 via the Vercel AI Gateway with sandboxed read-only tools to inspect result files. This requires `AI_GATEWAY_API_KEY` or `VERCEL_OIDC_TOKEN` to be set.

### Classifier Status

- **Enabled** (with `AI_GATEWAY_API_KEY` or `VERCEL_OIDC_TOKEN`): Classifications are cached in `classification.json`. Non-model failures are removed by default so they can be re-run; pass `--ack-failures` to keep them as final results.
- **Disabled** (without keys): The classifier is skipped. All results are preserved as-is. Housekeeping will not remove non-model failures (only incomplete and duplicate results). Add `AI_GATEWAY_API_KEY` to `.env` to enable the classifier.

## Housekeeping

After each experiment completes, the framework automatically:
- Removes duplicate results for the same eval (keeps the newest)
- Removes incomplete results (missing `summary.json` or transcripts)
- Removes empty timestamp directories

## Environment Variables

Every run requires an API key for the agent and a token for the sandbox. Classifier is optional.

| Variable             | Required when                          | Description                                                                                  |
|----------------------|----------------------------------------|----------------------------------------------------------------------------------------------|
| `AI_GATEWAY_API_KEY` | `vercel-ai-gateway/` agents or classifier | Vercel AI Gateway key -- required for `vercel-ai-gateway/` agents and failure classification |
| `ANTHROPIC_API_KEY`  | `agent: 'claude-code'`                 | Direct Anthropic API key                                                                     |
| `OPENAI_API_KEY`     | `agent: 'codex'`                       | Direct OpenAI API key                                                                        |
| `GEMINI_API_KEY`     | `agent: 'gemini'`                      | Direct Google Gemini API key                                                                 |
| `CURSOR_API_KEY`     | `agent: 'cursor'`                      | Direct Cursor API key                                                                        |
| `VERCEL_TOKEN`       | Always (pick one)                      | Vercel personal access token -- for local dev                                                |
| `VERCEL_OIDC_TOKEN`  | Always (pick one) OR for classifier    | Vercel OIDC token -- for CI/CD pipelines, or enables classifier without `AI_GATEWAY_API_KEY` |

The **classifier is optional**: if neither `AI_GATEWAY_API_KEY` nor `VERCEL_OIDC_TOKEN` is set, failure classification is skipped and all results are preserved as-is. Set either key to enable the classifier, which automatically identifies and removes non-model failures (infrastructure errors, rate limits, timeouts).

OpenCode and fx only support Vercel AI Gateway
(`vercel-ai-gateway/opencode` and `vercel-ai-gateway/fx`). There are no direct
API variants for these agents.

### Setup

The `init` command generates a `.env.example` file. Copy it and fill in your keys:

```bash
cp .env.example .env
```

The framework loads `.env.local` first, then `.env` as a fallback, via [dotenv](https://github.com/motdotla/dotenv).

### Vercel AI Gateway (recommended)

One key for all models:

```bash
AI_GATEWAY_API_KEY=your-ai-gateway-api-key
VERCEL_TOKEN=your-vercel-token
```

### Direct API keys (no Vercel account required)

If you don't have a Vercel account, use provider API keys directly:

```bash
ANTHROPIC_API_KEY=sk-ant-...      # For Claude Code
OPENAI_API_KEY=sk-proj-...        # For Codex
```

And choose ONE sandbox option (no Vercel key needed):

```bash
# Option 1: Use Docker (free, no account needed)
# Just set sandbox: 'docker' in your experiment config, that's it!

# Option 2: Use Vercel (requires free account)
VERCEL_TOKEN=your-vercel-token
```

#### Minimal setup example

Claude Code via direct API with Docker sandbox:

```typescript
// experiments/my-eval.ts
import type { ExperimentConfig } from '@vercel/agent-eval';

const config: ExperimentConfig = {
  agent: 'claude-code',  // Direct API (not vercel-ai-gateway/...)
  model: 'opus',
  runs: 1,
  sandbox: 'docker',     // No VERCEL_TOKEN needed
};

export default config;
```

Then just set:
```bash
ANTHROPIC_API_KEY=sk-ant-...
```

That's it! The classifier will be disabled (since you don't have `AI_GATEWAY_API_KEY`), but all features work fine — you'll just see a warning that non-model failure classification is skipped.

## Tips

**Start with `--dry`**: Always preview before running to verify your config and avoid unexpected costs.

**Use `--smoke` first**: Verify API keys, model IDs, and sandbox connectivity before launching a full run.

**Use multiple runs**: Single runs don't tell you reliability. Use `runs: 10` and `earlyExit: false` for meaningful data.

**Isolate variables**: Change one thing at a time between experiments. Don't compare "Opus with MCP" to "Haiku without MCP".

**Test incrementally**: Start with simple tasks, add complexity as you learn what works.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development workflow and release process.

## License

MIT
