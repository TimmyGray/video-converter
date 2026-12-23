import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { TranscribeRequest } from '@/workers/whisper.worker';
import { SAMPLE_RATE, SEGMENT_SAMPLES, WINDOW_SECONDS, pickLanguageDetectionWindows } from '@/utils/transcriptionSegments';
import type { LocalEngine } from './config';

/** One supervised Python child per pass. No HTTP listener, audio files or model downloads. */
export function spawnFasterWhisper(config: Extract<LocalEngine, { kind: 'faster-whisper' }>) {
  const child = spawn(config.python, ['-I', '-u', path.join(__dirname, 'faster_whisper_worker.py'), config.modelDir, String(process.pid)], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      PATH: process.env.PATH,
      NODE_ENV: process.env.NODE_ENV,
      LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
      CUDA_DEVICE_ORDER: 'PCI_BUS_ID',
      HF_HUB_OFFLINE: '1',
      HF_HUB_DISABLE_TELEMETRY: '1',
      OMP_NUM_THREADS: '2',
      OPENBLAS_NUM_THREADS: '1',
      TOKENIZERS_PARALLELISM: 'false',
    },
  });

  const sendPcm = (request: TranscribeRequest) => {
    const { audio, ...header } = request;
    const fail = (message: string) => child.emit('message', { type: 'error', id: request.id, message });
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        fail('Invalid response from the Faster Whisper process.');
        return;
      }
      child.emit('message', event);
    });
    // Killing the worker while PCM is queued closes the pipe. A real crash is reported on close.
    child.stdin.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'EPIPE' && !child.killed) fail('Could not send PCM to Faster Whisper.');
    });

    const windows = request.language ? [] : pickLanguageDetectionWindows(audio);
    const probes = windows.map((start) => audio.subarray(start, start + WINDOW_SECONDS * SAMPLE_RATE));
    const metadata = {
      ...header,
      samples: audio.length,
      segmentSamples: SEGMENT_SAMPLES,
      sampleRate: SAMPLE_RATE,
      probeSamples: probes.reduce((sum, probe) => sum + probe.length, 0),
    };
    // Binary, native-endian float32 views. Python reads up to 90 seconds of language detection probes, then one minute at a time for transcription.
    const bytes = (pcm: Float32Array) => Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    child.stdin.write(JSON.stringify(metadata) + '\n');
    for (const probe of probes) child.stdin.write(bytes(probe));
    child.stdin.end(bytes(audio));
  };
  return { child, sendPcm };
}
