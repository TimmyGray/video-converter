/** @jest-environment node */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createNodeWhisperSession } from '../../../service/localEngine';
import { SEGMENT_SAMPLES } from '@/utils/transcriptionSegments';

jest.mock('node:child_process', () => ({ spawn: jest.fn() }));

const config = { kind: 'faster-whisper', python: '/venv/bin/python', modelDir: '/weights' } as const;
const options = { language: 'ru', translate: false };

function prepareChild() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: jest.fn(),
  });
  jest.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  return child;
}

afterEach(() => {
  jest.clearAllMocks();
});

describe('Faster Whisper session', () => {
  it('sends only the remaining PCM, reports progress, and releases the GPU after a file', async () => {
    const child = prepareChild();
    const session = createNodeWhisperSession(config);
    const audio = new Float32Array(SEGMENT_SAMPLES + 2);
    audio.set([0.25, -0.75], SEGMENT_SAMPLES);
    const onTranscribeProgress = jest.fn();
    const onPartialText = jest.fn();
    const result = session.run(audio, { ...options, startSegment: 1, onTranscribeProgress, onPartialText });
    const input = child.stdin.read() as Buffer;
    const newline = input.indexOf(10);
    const header = JSON.parse(input.subarray(0, newline).toString());
    expect(header).toMatchObject({ firstSegment: 1, samples: 2, sampleRate: 16000, language: 'ru', probeSamples: 0 });
    expect(input.subarray(newline + 1)).toEqual(Buffer.from(audio.buffer, SEGMENT_SAMPLES * 4));
    const [executable, args, settings] = jest.mocked(spawn).mock.calls[0];
    expect(executable).toBe(config.python);
    expect(args).toContain(config.modelDir);
    expect(settings?.env).toMatchObject({ HF_HUB_OFFLINE: '1', OMP_NUM_THREADS: '2' });
    expect(settings?.env).not.toHaveProperty('HF_TOKEN');
    expect(settings?.env).not.toHaveProperty('OPENROUTER_TOKEN');
    const chunks = [{ text: 'test', timestamp: [60, 60.0001] }];
    for (const event of [
      { type: 'ready' },
      { type: 'heartbeat', segment: 1, fraction: 0.5 },
      { type: 'segment', segment: 1, text: 'test', chunks },
      { type: 'done' },
    ]) child.stdout.write(JSON.stringify({ id: header.id, ...event }) + '\n');
    await expect(result).resolves.toMatchObject({ text: 'test', chunks, language: 'ru', skippedSegments: [] });
    expect(onPartialText).toHaveBeenCalledWith('test');
    expect(onTranscribeProgress.mock.calls).toEqual([[75], [100]]);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('cancels the Python process even while paused', async () => {
    const child = prepareChild();
    const session = createNodeWhisperSession(config);
    const result = session.run(new Float32Array(16), options);
    session.setPaused(true);
    session.setPaused(false);
    session.setPaused(true);
    session.cancel();
    await expect(result).rejects.toHaveProperty('name', 'AbortError');
    if (process.platform !== 'win32') {
      expect(child.kill.mock.calls).toEqual([['SIGSTOP'], ['SIGCONT'], ['SIGSTOP'], ['SIGKILL']]);
    }
    expect(child.kill).toHaveBeenLastCalledWith('SIGKILL');
  });

  it('surfaces a worker error without retrying a GPU failure on another engine', async () => {
    const child = prepareChild();
    const session = createNodeWhisperSession(config);
    const result = session.run(new Float32Array(16), options);
    child.stdout.write(JSON.stringify({ type: 'error', id: 1, message: 'Not enough memory' }) + '\n');
    await expect(result).rejects.toThrow('Not enough memory');
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('reports invalid output and starts a fresh child for the next file', async () => {
    const bad = prepareChild();
    const next = prepareChild();
    const session = createNodeWhisperSession(config);
    const audio = new Float32Array(4).fill(0.1);
    const first = session.run(audio, { language: null, translate: false });
    const header = JSON.parse(bad.stdin.read().toString().split('\n')[0]);
    expect(header.probeSamples).toBe(4);
    bad.stdout.write('invalid\n');
    await expect(first).rejects.toThrow('Invalid response');
    expect(bad.kill).toHaveBeenCalledWith('SIGKILL');
    const second = session.run(audio, options);
    next.emit('close', 1, null);
    await expect(second).rejects.toThrow('exited unexpectedly');
    expect(spawn).toHaveBeenCalledTimes(2);
  });
});
