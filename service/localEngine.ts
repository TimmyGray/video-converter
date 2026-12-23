import { fork, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import type { TranscribeRequest } from '@/workers/whisper.worker';
import type { LocalEngine } from './config';
import { spawnFasterWhisper } from './fasterWhisper';
import { suspendProcess } from './processSignal';
import { createLocalTranscriptionSession, type WorkerLike } from '@/utils/localTranscriptionSession';

type Listener = (event: never) => void;

/**
 * Exposes a forked engine process through the DOM Worker surface the session supervisor uses
 * (`{ data }` message events, `{ message }` error events, `terminate`).
 */
export function adaptEngineProcess(child: ChildProcess, sendPcm?: (request: TranscribeRequest) => void): WorkerLike {
  const handlers = new Map<string, Map<Listener, (...args: never[]) => void>>();
  let terminating = false;

  const dispatchError = (message: string) => {
    for (const handler of handlers.get('error')?.values() ?? []) handler({ message } as never);
  };

  // Wait for stdout to drain before treating a Python exit as a crash.
  child.on(sendPcm ? 'close' : 'exit', (code, signal) => {
    if (!terminating) dispatchError(`Transcription engine exited unexpectedly (${signal ?? `code ${code}`}).`);
  });

  const adapter = {
    addEventListener(type: string, listener: Listener) {
      const wrapped =
        type === 'message'
          ? (data: unknown) => listener({ data } as never)
          : (err: Error) => listener({ message: err.message } as never);
      const forType = handlers.get(type) ?? new Map();
      forType.set(listener, wrapped as (...args: never[]) => void);
      handlers.set(type, forType);
      child.on(type, wrapped as never);
    },
    removeEventListener(type: string, listener: Listener) {
      const wrapped = handlers.get(type)?.get(listener);
      if (!wrapped) return;
      child.off(type, wrapped as never);
      handlers.get(type)?.delete(listener);
    },
    postMessage(message: TranscribeRequest) {
      if (sendPcm) return sendPcm(message);
      child.send(message as never, (err) => {
        if (err) dispatchError(`Could not reach the transcription engine: ${err.message}`);
      });
    },
    terminate() {
      terminating = true;
      child.kill('SIGKILL');
    },
  };
  return adapter as unknown as WorkerLike;
}

export function createNodeWhisperSession(config: LocalEngine = { kind: 'onnx' }) {
  let engine: ChildProcess | null = null;
  let paused = false;

  const session = createLocalTranscriptionSession(() => {
    const gpu = config.kind === 'faster-whisper' ? spawnFasterWhisper(config) : null;
    const child = gpu?.child ?? fork(path.join(__dirname, 'whisperNode.process.ts'), { serialization: 'advanced' });
    engine = child;
    child.once('exit', () => {
      if (engine === child) engine = null;
    });
    if (paused) suspendProcess(child, true);
    return adaptEngineProcess(child, gpu?.sendPcm);
  });

  const cancel = () => {
    paused = false;
    session.cancel();
  };

  return {
    // Keep Small warm as before, but release VRAM after every GPU job, including failures.
    run: (...args: Parameters<typeof session.run>) => {
      const result = session.run(...args);
      return config.kind === 'faster-whisper' ? result.finally(cancel) : result;
    },
    cancel,
    dispose: cancel,
    /** Freezes or thaws the engine process; the stall watchdog is suspended for the duration. */
    setPaused: (next: boolean) => {
      paused = next;
      if (next) {
        session.pause();
        suspendProcess(engine, true);
      } else {
        suspendProcess(engine, false);
        session.resume();
      }
    },
  };
}
