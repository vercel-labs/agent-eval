import type { SandboxSnapshotHandle } from '../sandbox.js';
import type { SetupResult } from '../types.js';

export interface PreparedFixture {
  snapshotId: string;
  cwd: string;
  env: Record<string, string>;
  setupResult?: SetupResult;
}

export interface PreparedFixtureLease {
  ready(signal?: AbortSignal): Promise<PreparedFixture>;
  release(): Promise<void>;
}

export type PrepareFixture = (
  signal: AbortSignal
) => Promise<{ fixture: PreparedFixture; snapshot: SandboxSnapshotHandle }>;

export function leasePreparedFixture(key: string, prepare: PrepareFixture): PreparedFixtureLease {
  const preparation = preparations.get(key) ?? startPreparation(key, prepare);
  preparation.consumers++;
  let released = false;

  return {
    ready(signal) {
      if (!signal) return preparation.result.then((prepared) => prepared.fixture);
      if (signal.aborted) return Promise.reject(new Error('Aborted'));
      return new Promise<PreparedFixture>((resolve, reject) => {
        const onAbort = () => reject(new Error('Aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
        preparation.result
          .then((prepared) => resolve(prepared.fixture), reject)
          .finally(() => signal.removeEventListener('abort', onAbort));
      });
    },
    async release() {
      if (released) return;
      released = true;
      preparation.consumers--;
      if (preparation.consumers > 0) return;
      if (preparations.get(key) === preparation) preparations.delete(key);
      preparation.controller.abort();
      await preparation.prepared?.snapshot.delete().catch(() => {});
    },
  };
}

interface Preparation {
  consumers: number;
  controller: AbortController;
  result: ReturnType<PrepareFixture>;
  prepared?: Awaited<ReturnType<PrepareFixture>>;
}

const preparations = new Map<string, Preparation>();

function startPreparation(key: string, prepare: PrepareFixture): Preparation {
  const controller = new AbortController();
  const preparation: Preparation = { consumers: 0, controller, result: prepare(controller.signal) };
  preparation.result.then(
    (prepared) => {
      preparation.prepared = prepared;
      if (preparation.consumers === 0) prepared.snapshot.delete().catch(() => {});
    },
    () => {
      if (preparations.get(key) === preparation) preparations.delete(key);
    }
  );
  preparations.set(key, preparation);
  return preparation;
}
