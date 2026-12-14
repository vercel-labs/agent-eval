import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { createSandbox } = vi.hoisted(() => ({ createSandbox: vi.fn() }));
vi.mock('../../sandbox.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../sandbox.js')>()),
  createSandbox,
}));

import { runWithDefinition } from './orchestrator.js';
import { REDACTED } from '../redact.js';
import { LocalSandbox, localSnapshot, writeTestRunner, type LocalSnapshot } from './local-sandbox.test-support.js';
import type { AgentDefinition, InstallStep } from './contract.js';
import type { AgentRunOptions } from '../types.js';
import type { SandboxOptions } from '../../sandbox.js';
import type { Sandbox, SetupResult } from '../../types.js';

describe('run lifecycle', () => {
  let workDir: string;
  let fixtureDir: string;
  let sandboxes: LocalSandbox[];
  let createCalls: SandboxOptions[];
  let snapshots: LocalSnapshot[];

  const writeGrader = (checks: string[]): InstallStep => {
    const path = join(workDir, `grader-${Math.random().toString(36).slice(2)}.sh`);
    writeFileSync(
      path,
      [
        '#!/bin/sh',
        'fail=0',
        'check() { if sh -c "$2"; then echo "ok: $1"; else echo "FAIL: $1"; fail=1; fi; }',
        ...checks,
        'exit $fail',
        '',
      ].join('\n')
    );
    return {
      kind: 'shell',
      script: [
        'mkdir -p node_modules/.bin node_modules/vitest',
        `cp '${path}' node_modules/.bin/vitest`,
        'chmod +x node_modules/.bin/vitest',
        `echo '{"name":"vitest","version":"3.0.0"}' > node_modules/vitest/package.json`,
        'echo "$SETUP_FLAG" >> "$HOME/.project-installs"',
      ].join(' && '),
      retryOnce: false,
      errorPrefix: 'grader install failed',
      errorBody: 'last10',
      scope: 'project',
    };
  };

  const ANSWER_CHECK = `check "answer is 42" '[ "$(cat answer.txt 2>/dev/null)" = "42" ]'`;
  const WRITE_ANSWER = `fs.writeFileSync('answer.txt', '42');`;

  const definition = (agentBody: string, grader: InstallStep): AgentDefinition => ({
    name: 'local-test-agent',
    displayName: 'Local Test Agent',
    defaultModel: 'test-model',
    o11yAgentName: 'claude-code',
    runnerPath: writeTestRunner(workDir, `import * as fs from 'node:fs';\n${agentBody}`),
    getApiKeyEnvVar: () => 'LOCAL_TEST_KEY',
    install: () => [
      grader,
      {
        kind: 'shell',
        script: 'echo cli >> "$HOME/.agent-cli-installs"',
        errorPrefix: 'CLI install failed',
        errorBody: 'stderr',
        scope: 'agent',
      },
    ],
    configFiles: () => [],
    authEnv: (options) => ({ LOCAL_TEST_KEY: options.apiKey }),
  });

  const options: AgentRunOptions = {
    prompt: 'Write 42 to answer.txt',
    timeout: 60_000,
    apiKey: 'local-test-api-key-0123456789',
    validation: 'vitest',
    sandbox: 'vercel',
  };

  const lines = (sandbox: LocalSandbox, file: string): string[] => {
    const path = join(sandbox.root, 'home', file);
    return existsSync(path) ? readFileSync(path, 'utf-8').trim().split('\n') : [];
  };

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'agent-eval-lifecycle-'));
    fixtureDir = join(workDir, 'fixture');
    mkdirSync(join(fixtureDir, '__eval__'), { recursive: true });
    writeFileSync(join(fixtureDir, 'package.json'), '{"name":"fixture","type":"module"}');
    writeFileSync(join(fixtureDir, 'PROMPT.md'), 'Write 42 to answer.txt');
    writeFileSync(join(fixtureDir, 'EVAL.ts'), "import { test } from 'vitest';\ntest('answer', () => {});\n");
    writeFileSync(join(fixtureDir, '__eval__', 'helper.ts'), 'export const helper = 1;\n');
    sandboxes = [];
    createCalls = [];
    snapshots = [];
    createSandbox.mockImplementation(async (sandboxOptions: SandboxOptions) => {
      createCalls.push(sandboxOptions);
      const restore = localSnapshot(sandboxOptions.snapshotId);
      const sandbox = new LocalSandbox(restore ? { restore } : {});
      const snapshot = sandbox.snapshot.bind(sandbox);
      sandbox.snapshot = async () => {
        const created = await snapshot();
        snapshots.push(created);
        return created;
      };
      sandboxes.push(sandbox);
      return sandbox;
    });
  });

  afterEach(() => {
    for (const sandbox of sandboxes) sandbox.dispose();
    for (const snapshot of snapshots) rmSync(snapshot.root, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
    createSandbox.mockReset();
  });

  describe('setup results', () => {
    it('hands setup env to installs, the agent, and validation, and validation values to validation only', async () => {
      const agent = `
        ${WRITE_ANSWER}
        fs.writeFileSync('agent-env.txt', [process.env.SETUP_FLAG, process.env.VALIDATION_ONLY ?? 'unset'].join(':'));
      `;
      const grader = writeGrader([
        ANSWER_CHECK,
        `check "setup env" '[ "$SETUP_FLAG" = from-setup ]'`,
        `check "validation env" '[ "$VALIDATION_ONLY" = yes ]'`,
        `check "agent saw setup env only" '[ "$(cat agent-env.txt)" = "from-setup:unset" ]'`,
        `check "validation file replaced EVAL.ts" 'grep -q "bundled eval" EVAL.ts'`,
        `check "validation file added" '[ "$(cat extra.txt)" = extra ]'`,
        `check "__eval__ restored for validation" '[ -e __eval__/helper.ts ]'`,
      ]);
      const setup = async (): Promise<SetupResult> => ({
        env: { SETUP_FLAG: 'from-setup' },
        validationEnv: { VALIDATION_ONLY: 'yes' },
        validationFiles: { 'EVAL.ts': '// bundled eval\n', 'extra.txt': 'extra' },
      });

      const result = await runWithDefinition(definition(agent, grader), fixtureDir, { ...options, setup });

      expect(result.testResult?.output).not.toContain('FAIL');
      expect(result.success).toBe(true);
      expect(lines(sandboxes[0], '.project-installs')).toEqual(['from-setup']);
    });

    const SETUP_TOKEN = 'setup-token-0123456789abcdef';
    const VALIDATION_TOKEN = 'validation-token-0123456789abcdef';
    const LEAK_AGENT = `
      ${WRITE_ANSWER}
      result.output = 'agent sees ' + process.env.SETUP_TOKEN;
      result.transcript = JSON.stringify({ type: 'tool_result', content: 'env ' + process.env.SETUP_TOKEN });
      fs.writeFileSync('leak.txt', process.env.SETUP_TOKEN);
    `;
    const leakGrader = () =>
      writeGrader([ANSWER_CHECK, 'echo "grader sees $SETUP_TOKEN $VALIDATION_TOKEN"']);
    const leakSetup = async (): Promise<SetupResult> => ({
      env: { SETUP_TOKEN },
      validationEnv: { VALIDATION_TOKEN },
    });
    const fileText = (content: unknown): string => Buffer.from(content as Buffer | string).toString('utf-8');

    it('redacts setup env and validationEnv values from agent output, generated files, and validation output', async () => {
      const result = await runWithDefinition(definition(LEAK_AGENT, leakGrader()), fixtureDir, {
        ...options,
        setup: leakSetup,
      });

      expect(result.success).toBe(true);
      expect(result.output).toContain(`agent sees ${REDACTED}`);
      expect(result.transcript).toContain(`env ${REDACTED}`);
      expect(result.testResult?.output).toContain(`grader sees ${REDACTED} ${REDACTED}`);
      expect(fileText(result.generatedFiles?.['leak.txt'])).toBe(REDACTED);
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(SETUP_TOKEN);
      expect(serialized).not.toContain(VALIDATION_TOKEN);
    });

    it('redacts setup env values from the error when the agent fails', async () => {
      const agent = `result.ok = false; result.agentExitCode = 1; result.error = 'agent failed with ' + process.env.SETUP_TOKEN;`;

      const result = await runWithDefinition(definition(agent, leakGrader()), fixtureDir, {
        ...options,
        setup: leakSetup,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain(`agent failed with ${REDACTED}`);
      expect(JSON.stringify(result)).not.toContain(SETUP_TOKEN);
    });

    it('redacts values from the separate verifier setup', async () => {
      let calls = 0;
      const verifierToken = 'verifier-token-0123456789abcdef';
      const setup = async (): Promise<SetupResult> =>
        calls++ === 0
          ? { env: { SETUP_TOKEN }, validationEnv: { VALIDATION_TOKEN } }
          : { env: { SETUP_TOKEN }, validationEnv: { VALIDATION_TOKEN: verifierToken } };

      const result = await runWithDefinition(definition(LEAK_AGENT, leakGrader()), fixtureDir, {
        ...options,
        setup,
        verifier: 'separate',
      });

      expect(result.success).toBe(true);
      expect(calls).toBe(2);
      expect(result.testResult?.output).toContain(`grader sees ${REDACTED} ${REDACTED}`);
      expect(JSON.stringify(result)).not.toContain(verifierToken);
    });

    it('redacts values from a shared setup preparation', async () => {
      const result = await runWithDefinition(definition(LEAK_AGENT, leakGrader()), fixtureDir, {
        ...options,
        setup: leakSetup,
        sharedSetup: 'redaction',
      });

      expect(result.success).toBe(true);
      expect(result.testResult?.output).toContain(`grader sees ${REDACTED} ${REDACTED}`);
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(SETUP_TOKEN);
      expect(serialized).not.toContain(VALIDATION_TOKEN);
    });

    it('keeps __eval__ directories out of the workspace until validation', async () => {
      const agent = `
        ${WRITE_ANSWER}
        fs.writeFileSync('saw-eval-dir.txt', String(fs.existsSync('__eval__')));
      `;
      const grader = writeGrader([ANSWER_CHECK, `check "hidden from agent" '[ "$(cat saw-eval-dir.txt)" = false ]'`]);

      const result = await runWithDefinition(definition(agent, grader), fixtureDir, options);

      expect(result.testResult?.output).not.toContain('FAIL');
      expect(result.success).toBe(true);
    });

    it('fails before the agent runs when setup leaves an __eval__ directory behind', async () => {
      const setup = async (sandbox: Sandbox) => {
        await sandbox.writeFiles({ '__eval__/leak.ts': 'leaked' });
      };

      const result = await runWithDefinition(definition(WRITE_ANSWER, writeGrader([ANSWER_CHECK])), fixtureDir, {
        ...options,
        setup,
      });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Test files found in sandbox before agent run: .*__eval__/);
    });
  });

  describe('hooks', () => {
    it('runs afterAgent in the agent sandbox, then beforeValidation and afterValidation around grading', async () => {
      const events: string[] = [];
      const hook = (name: string) => async (sandbox: Sandbox) => {
        const answer = await sandbox.readFile('answer.txt').catch(() => 'missing');
        const graded = await sandbox.readFile('vitest.config.ts').then(
          () => 'config',
          () => 'no-config'
        );
        events.push(`${name}:${sandboxes.findIndex((s) => s.getWorkingDirectory() === sandbox.getWorkingDirectory())}:${answer}:${graded}`);
      };

      const result = await runWithDefinition(definition(WRITE_ANSWER, writeGrader([ANSWER_CHECK])), fixtureDir, {
        ...options,
        afterAgent: hook('afterAgent'),
        beforeValidation: hook('beforeValidation'),
        afterValidation: hook('afterValidation'),
      });

      expect(result.success).toBe(true);
      expect(events).toEqual(['afterAgent:0:42:no-config', 'beforeValidation:0:42:no-config', 'afterValidation:0:42:config']);
    });

    it('runs the validation hooks in the separate verifier', async () => {
      const events: string[] = [];
      const hook = (name: string) => async (sandbox: Sandbox) => {
        events.push(`${name}:${sandboxes.findIndex((s) => s.getWorkingDirectory() === sandbox.getWorkingDirectory())}`);
      };

      const result = await runWithDefinition(definition(WRITE_ANSWER, writeGrader([ANSWER_CHECK])), fixtureDir, {
        ...options,
        verifier: 'separate',
        afterAgent: hook('afterAgent'),
        beforeValidation: hook('beforeValidation'),
        afterValidation: hook('afterValidation'),
      });

      expect(result.success).toBe(true);
      expect(events).toEqual(['afterAgent:0', 'beforeValidation:1', 'afterValidation:1']);
    });

    it('runs afterAgent when the agent fails, without grading', async () => {
      const afterAgent = vi.fn(async () => {});
      const beforeValidation = vi.fn(async () => {});

      const result = await runWithDefinition(
        definition(`result.ok = false; result.error = 'agent gave up';`, writeGrader([ANSWER_CHECK])),
        fixtureDir,
        { ...options, afterAgent, beforeValidation }
      );

      expect(result.success).toBe(false);
      expect(result.error).toBe('agent gave up');
      expect(afterAgent).toHaveBeenCalledTimes(1);
      expect(beforeValidation).not.toHaveBeenCalled();
    });

    it('fails the run when afterAgent rejects', async () => {
      const beforeValidation = vi.fn(async () => {});

      const result = await runWithDefinition(definition(WRITE_ANSWER, writeGrader([ANSWER_CHECK])), fixtureDir, {
        ...options,
        afterAgent: async () => {
          throw new Error('capture failed');
        },
        beforeValidation,
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('capture failed');
      expect(beforeValidation).not.toHaveBeenCalled();
      expect(sandboxes[0].stopped).toBe(true);
    });

    it('runs afterAgent before stopping the sandbox when a run is aborted mid-agent', async () => {
      const controller = new AbortController();
      let stoppedDuringHook: boolean | undefined;
      const afterAgent = vi.fn(async () => {
        stoppedDuringHook = sandboxes[0].stopped;
      });
      const agent = `fs.writeFileSync('started.txt', 'yes'); await new Promise((resolve) => setTimeout(resolve, 30_000));`;

      const pending = runWithDefinition(definition(agent, writeGrader([ANSWER_CHECK])), fixtureDir, {
        ...options,
        afterAgent,
        signal: controller.signal,
      });
      await vi.waitFor(
        () => {
          expect(sandboxes[0] && existsSync(join(sandboxes[0].getWorkingDirectory(), 'started.txt'))).toBe(true);
        },
        { timeout: 20_000, interval: 50 }
      );
      controller.abort();
      const result = await pending;

      expect(result.error).toBe('Aborted');
      expect(afterAgent).toHaveBeenCalledTimes(1);
      expect(stoppedDuringHook).toBe(false);
      expect(sandboxes[0].stopped).toBe(true);
    }, 30_000);

    it('gives the sandbox extra time for afterAgent', async () => {
      await runWithDefinition(definition(WRITE_ANSWER, writeGrader([ANSWER_CHECK])), fixtureDir, {
        ...options,
        afterAgent: async () => {},
      });

      expect(createCalls[0].timeout).toBe(options.timeout + 45_000);
    });
  });

  describe('sandbox sources', () => {
    it('boots from sandboxSnapshot instead of a runtime', async () => {
      const result = await runWithDefinition(definition(WRITE_ANSWER, writeGrader([ANSWER_CHECK])), fixtureDir, {
        ...options,
        sandboxSnapshot: 'snap-toolchain',
      });

      expect(result.success).toBe(true);
      expect(createCalls[0]).toMatchObject({ snapshotId: 'snap-toolchain' });
      expect(createCalls[0]).not.toHaveProperty('runtime');
      expect(createCalls[0]).not.toHaveProperty('image');
    });

    it('skips agent CLI installs but still installs project dependencies when agentPreinstalled is set', async () => {
      const result = await runWithDefinition(definition(WRITE_ANSWER, writeGrader([ANSWER_CHECK])), fixtureDir, {
        ...options,
        agentPreinstalled: true,
      });

      expect(result.success).toBe(true);
      expect(lines(sandboxes[0], '.agent-cli-installs')).toEqual([]);
      expect(lines(sandboxes[0], '.project-installs')).toHaveLength(1);
    });
  });

  describe('sharedSetup', () => {
    it('prepares a fixture once and forks every run from its snapshot', async () => {
      const setup = vi.fn(async (): Promise<SetupResult> => ({
        env: { SETUP_FLAG: 'shared' },
        validationEnv: { VALIDATION_ONLY: 'yes' },
      }));
      const agent = `${WRITE_ANSWER}\nfs.writeFileSync('agent-env.txt', process.env.SETUP_FLAG ?? 'unset');`;
      const grader = writeGrader([
        ANSWER_CHECK,
        `check "agent saw setup env" '[ "$(cat agent-env.txt)" = shared ]'`,
        `check "validation env" '[ "$VALIDATION_ONLY" = yes ]'`,
      ]);
      const def = definition(agent, grader);
      const shared = { ...options, setup, sharedSetup: 'suite' };

      const results = await Promise.all([
        runWithDefinition(def, fixtureDir, shared),
        runWithDefinition(def, fixtureDir, shared),
      ]);

      for (const result of results) {
        expect(result.testResult?.output).not.toContain('FAIL');
        expect(result.success).toBe(true);
      }
      expect(setup).toHaveBeenCalledTimes(1);
      expect(createCalls).toHaveLength(3);
      expect(createCalls[0]).not.toHaveProperty('snapshotId');
      expect(snapshots).toHaveLength(1);
      expect(createCalls[1]).toMatchObject({ snapshotId: snapshots[0].snapshotId });
      expect(createCalls[2]).toMatchObject({ snapshotId: snapshots[0].snapshotId });
      expect(createCalls[1]).not.toHaveProperty('runtime');
      expect(lines(sandboxes[0], '.project-installs')).toEqual(['shared']);
      expect(lines(sandboxes[0], '.agent-cli-installs')).toEqual([]);
      expect(lines(sandboxes[1], '.project-installs')).toEqual(['shared']);
      expect(lines(sandboxes[1], '.agent-cli-installs')).toEqual(['cli']);
      expect(snapshots[0].deleted).toBe(true);
      expect(sandboxes.every((sandbox) => sandbox.stopped)).toBe(true);
    });

    it('prepares separately for another key and again once a preparation is released', async () => {
      const setup = vi.fn(async () => {});
      const def = definition(WRITE_ANSWER, writeGrader([ANSWER_CHECK]));

      await Promise.all([
        runWithDefinition(def, fixtureDir, { ...options, setup, sharedSetup: 'a' }),
        runWithDefinition(def, fixtureDir, { ...options, setup, sharedSetup: 'b' }),
      ]);
      await runWithDefinition(def, fixtureDir, { ...options, setup, sharedSetup: 'a' });

      expect(setup).toHaveBeenCalledTimes(3);
      expect(snapshots.every((snapshot) => snapshot.deleted)).toBe(true);
    });

    it('fails every waiting run when preparation fails, and retries preparation later', async () => {
      const setup = vi.fn(async () => {
        throw new Error('setup broke');
      });
      const def = definition(WRITE_ANSWER, writeGrader([ANSWER_CHECK]));
      const shared = { ...options, setup, sharedSetup: 'suite' };

      const first = await Promise.all([runWithDefinition(def, fixtureDir, shared), runWithDefinition(def, fixtureDir, shared)]);
      const retry = await runWithDefinition(def, fixtureDir, shared);

      for (const result of [...first, retry]) {
        expect(result.success).toBe(false);
        expect(result.error).toBe('setup broke');
      }
      expect(setup).toHaveBeenCalledTimes(2);
      expect(sandboxes.every((sandbox) => sandbox.stopped)).toBe(true);
    });

    it('aborts a run that is waiting for preparation and stops the preparation once nobody needs it', async () => {
      const controller = new AbortController();
      let release!: () => void;
      const setup = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));

      const pending = runWithDefinition(definition(WRITE_ANSWER, writeGrader([ANSWER_CHECK])), fixtureDir, {
        ...options,
        setup,
        sharedSetup: 'suite',
        signal: controller.signal,
      });
      await vi.waitFor(() => expect(setup).toHaveBeenCalled());
      controller.abort();
      const result = await pending;
      release();

      expect(result.error).toBe('Aborted');
      expect(sandboxes[0].stopped).toBe(true);
      expect(snapshots).toHaveLength(0);
    });

    it('rejects the Docker backend and sandboxUser', async () => {
      const def = definition(WRITE_ANSWER, writeGrader([ANSWER_CHECK]));

      const docker = await runWithDefinition(def, fixtureDir, { ...options, sandbox: 'docker', sharedSetup: 'suite' });
      const user = await runWithDefinition(def, fixtureDir, { ...options, sandboxUser: 'agent', sharedSetup: 'suite' });

      expect(docker.error).toBe('sharedSetup requires the Vercel sandbox backend');
      expect(user.error).toBe('sharedSetup cannot be combined with sandboxUser');
      expect(createSandbox).not.toHaveBeenCalled();
    });
  });
});
