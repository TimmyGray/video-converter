import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_INSTANCE_PORT } from './singleInstance';

export const MIN_VIDEO_BYTES = 5 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;
export const VIDEO_EXTENSIONS = ['.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v'];
export const POLL_INTERVAL_MS = 5_000;
export const STABLE_MS = 10_000;
export const LEDGER_FILE_NAME = '.videoforge-watch-state.json';
export const PARTIAL_SUFFIX = '.partial';

export type LocalEngine =
  | { kind: 'onnx' }
  | { kind: 'faster-whisper'; python: string; modelDir: string };

export interface ServiceConfig {
  watchDir: string;
  outputDir: string;
  localEngine: LocalEngine;
  hfToken: string;
  openRouterToken: string;
  /** Empty = use the built-in model ladder. */
  hfPolishModels: string[];
  openRouterPolishModels: string[];
  ffmpegPath: string | null;
  instancePort: number;
}

export type ConfigResult = { ok: true; config: ServiceConfig } | { ok: false; errors: string[] };

function checkDirectory(name: string, value: string | undefined, mode: number, modeLabel: string): string[] {
  const trimmed = value?.trim();
  if (!trimmed) return [`${name} is not set. Add it to .env as an absolute path.`];
  if (!path.isAbsolute(trimmed)) return [`${name} must be an absolute path, got "${trimmed}".`];

  let stat: fs.Stats;
  try {
    stat = fs.statSync(trimmed);
  } catch {
    return [`${name} does not exist: ${trimmed}`];
  }
  if (!stat.isDirectory()) return [`${name} is not a directory: ${trimmed}`];

  try {
    fs.accessSync(trimmed, mode);
  } catch {
    return [`${name} is not ${modeLabel} for this user: ${trimmed}`];
  }
  return [];
}

const MODEL_ID_PATTERN = /^[^\s/,]+\/\S+$/;

function parseModelList(name: string, value: string | undefined): { models: string[]; errors: string[] } {
  const entries = [...new Set((value ?? '').split(/[\s,]+/).filter(Boolean))];
  const invalid = entries.filter((entry) => !MODEL_ID_PATTERN.test(entry));
  return {
    models: invalid.length > 0 ? [] : entries,
    errors: invalid.map((entry) => `${name} has "${entry}", which is not a model id like org/model[:provider].`),
  };
}

function parsePort(value: string | undefined): { port: number; errors: string[] } {
  const trimmed = value?.trim();
  if (!trimmed) return { port: DEFAULT_INSTANCE_PORT, errors: [] };
  const port = Number(trimmed);
  const valid = /^\d+$/.test(trimmed) && port >= 1024 && port <= 65535;
  return {
    port: valid ? port : DEFAULT_INSTANCE_PORT,
    errors: valid ? [] : [`INSTANCE_PORT must be a whole number from 1024 to 65535, got "${trimmed}".`],
  };
}

function parseLocalEngine(env: Record<string, string | undefined>, errors: string[]): LocalEngine {
  const kind = env.LOCAL_ENGINE?.trim() || 'onnx';
  if (kind === 'onnx') return { kind };
  if (kind !== 'faster-whisper') {
    errors.push('LOCAL_ENGINE must be onnx or faster-whisper.');
    return { kind: 'onnx' };
  }
  const python = env.FASTER_WHISPER_PYTHON?.trim() ?? '';
  const modelDir = env.FASTER_WHISPER_MODEL_DIR?.trim() ?? '';
  try {
    if (!path.isAbsolute(python) || !fs.statSync(python).isFile()) throw new Error();
    fs.accessSync(python, fs.constants.X_OK);
  } catch {
    errors.push('FASTER_WHISPER_PYTHON must be an absolute path to the Python executable in the virtual environment.');
  }
  const files = ['model.bin', 'config.json', 'preprocessor_config.json', 'tokenizer.json', 'vocabulary.json'];
  try {
    if (!path.isAbsolute(modelDir)) throw new Error();
    for (const file of files) {
      const location = path.join(modelDir, file);
      if (!fs.statSync(location).isFile()) throw new Error();
      fs.accessSync(location, fs.constants.R_OK);
    }
  } catch {
    errors.push('FASTER_WHISPER_MODEL_DIR must be an absolute path to the complete local Faster Whisper Large V3 model.');
  }
  return { kind, python, modelDir };
}

export function loadConfig(env: Record<string, string | undefined>): ConfigResult {
  const instance = parsePort(env.INSTANCE_PORT);
  const errors = [
    ...checkDirectory('WATCH_DIR', env.WATCH_DIR, fs.constants.R_OK, 'readable'),
    ...checkDirectory('OUTPUT_DIR', env.OUTPUT_DIR, fs.constants.W_OK, 'writable'),
    ...instance.errors,
  ];
  const localEngine = parseLocalEngine(env, errors);
  // The opt-in GPU mode is strictly offline, including when .env still contains provider tokens.
  const providers = localEngine.kind === 'faster-whisper' ? {} : env;
  const hfModels = parseModelList('HF_POLISH_MODELS', providers.HF_POLISH_MODELS);
  const openRouterModels = parseModelList('OPENROUTER_POLISH_MODELS', providers.OPENROUTER_POLISH_MODELS);
  errors.push(...hfModels.errors, ...openRouterModels.errors);
  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    config: {
      watchDir: path.resolve(env.WATCH_DIR!.trim()),
      outputDir: path.resolve(env.OUTPUT_DIR!.trim()),
      localEngine,
      hfToken: providers.HF_TOKEN?.trim() ?? '',
      openRouterToken: providers.OPENROUTER_TOKEN?.trim() ?? '',
      hfPolishModels: hfModels.models,
      openRouterPolishModels: openRouterModels.models,
      ffmpegPath: env.FFMPEG_PATH?.trim() || null,
      instancePort: instance.port,
    },
  };
}
