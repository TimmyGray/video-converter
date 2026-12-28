'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { Alert, Box, Button, Checkbox, FormControlLabel, MenuItem, Select, TextField, Typography } from '@mui/material';
import type { TranscriptChunk, TranscriptFormat } from '@/types';
import { serializeTranscript } from '@/utils/subtitleUtils';

const languages = ['english', 'spanish', 'french', 'german', 'italian', 'portuguese', 'russian', 'ukrainian', 'japanese', 'korean', 'chinese', 'arabic', 'hindi'];
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null; }
function isChunk(value: unknown): value is TranscriptChunk {
  return isRecord(value) && typeof value.text === 'string' && Array.isArray(value.timestamp)
    && value.timestamp.length === 2 && value.timestamp.every((t) => typeof t === 'number' && Number.isFinite(t));
}
function errorMessage(error: unknown): string { return typeof error === 'string' ? error : 'The Large V3 operation failed.'; }

// Tauri's runtime and platform are fixed for the lifetime of this WebView.
const subscribeAvailability = () => () => undefined;
const getClientAvailability = () => typeof window !== 'undefined' && isTauri() && /Windows/i.test(navigator.userAgent);
const getServerAvailability = () => false;

export default function WindowsLargeV3({ disabled, onActiveChange }: { disabled: boolean; onActiveChange: (active: boolean) => void }) {
  const available = useSyncExternalStore(subscribeAvailability, getClientAvailability, getServerAvailability);
  const [active, setActive] = useState(false);
  const [listening, setListening] = useState(false);
  const [selected, setSelected] = useState('');
  const [language, setLanguage] = useState('auto');
  const [translate, setTranslate] = useState(false);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [message, setMessage] = useState('');
  const [chunks, setChunks] = useState<TranscriptChunk[]>([]);
  const [format, setFormat] = useState<TranscriptFormat>('txt');
  const [complete, setComplete] = useState(false);
  const failure = useRef(false);
  const wasCancelled = useRef(false);
  const operation = useRef<'download' | 'transcribe'>('download');

  useEffect(() => {
    if (!available) return;
    let dispose: (() => void) | undefined;
    let cancelled = false;
    void listen<unknown>('large-v3-event', ({ payload }) => {
      if (!isRecord(payload) || typeof payload.type !== 'string') return;
      if (payload.type === 'stage' && typeof payload.stage === 'string') setMessage(payload.stage);
      if (payload.type === 'download' && typeof payload.done === 'number' && typeof payload.total === 'number' && payload.total > 0) setMessage(`Downloading: ${Math.floor(payload.done * 100 / payload.total)}%`);
      if (payload.type === 'segment' && isChunk(payload.chunk)) setChunks((old) => [...old, payload.chunk as TranscriptChunk]);
      if (payload.type === 'done' && Array.isArray(payload.chunks) && payload.chunks.every(isChunk)) setChunks(payload.chunks);
      if (payload.type === 'error') { failure.current = true; setMessage(typeof payload.message === 'string' ? payload.message : 'Local transcription failed.'); }
      if (payload.type === 'exit') {
        setActive(false); onActiveChange(false);
        if (wasCancelled.current) setMessage('Stopped.');
        else if (payload.success === true && !failure.current) { setMessage('Completed.'); setComplete(operation.current === 'transcribe'); }
        else if (!failure.current) setMessage('The local worker stopped before completion.');
      }
    }).then((unlisten) => { if (cancelled) unlisten(); else { dispose = unlisten; setListening(true); } }).catch(() => setMessage('Could not listen to the local worker.'));
    return () => { cancelled = true; dispose?.(); };
  }, [available, onActiveChange]);

  if (!available) return null;
  const busy = active || disabled || !listening;
  const startOperation = async (action: 'download' | 'transcribe') => {
    const hasTrim = start !== '' || end !== '';
    const trim = hasTrim ? { start: Number(start), end: Number(end) } : null;
    if (hasTrim && (!start || !end || !trim || !Number.isFinite(trim.start) || !Number.isFinite(trim.end) || trim.start < 0 || trim.end <= trim.start)) { setMessage('Enter a valid start and end in seconds.'); return; }
    operation.current = action; failure.current = false; wasCancelled.current = false; setChunks([]); setComplete(false); setMessage('Starting…');
    setActive(true); onActiveChange(true);
    try { await invoke('large_v3_start', { action, language: language === 'auto' ? null : language, translate, trim }); }
    catch (error) { setActive(false); onActiveChange(false); setMessage(errorMessage(error)); }
  };
  const choose = async () => {
    try { const name = await invoke<string | null>('large_v3_select_file'); if (name) { setSelected(name); setChunks([]); setComplete(false); } }
    catch (error) { setMessage(errorMessage(error)); }
  };
  const stop = async () => { wasCancelled.current = true; try { await invoke('large_v3_stop'); } catch (error) { setMessage(errorMessage(error)); } };
  const save = async () => {
    const text = serializeTranscript(format, chunks.map((c) => c.text).join(''), chunks);
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    try {
      const saved = await invoke<boolean>('save_file_with_dialog', { fileName: `${selected.replace(/\.[^.]+$/, '')}.${format}`, dataBase64: btoa(binary) });
      if (saved) setMessage('Transcript saved.');
    } catch (error) { setMessage(errorMessage(error)); }
  };
  return <Box data-testid="windows-large-v3" sx={{ mt: 2, p: 2, border: '1px solid #FFB74D', borderRadius: 2 }}>
    <Typography variant="h6">Local Large V3 (Windows NVIDIA)</Typography>
    <Alert severity="info">This separate local mode does not use cloud tokens. Model download requires about 3.1 GB and 1 GiB of free-space reserve. CUDA 12, cuDNN 9 and a compatible NVIDIA GPU are required.</Alert>
    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, mt: 1 }}>
      <Button disabled={busy} onClick={() => void startOperation('download')}>Download or verify model</Button>
      <Button disabled={busy} onClick={() => void choose()}>Choose local file</Button><Typography>{selected || 'No file selected'}</Typography>
      <Select size="small" value={language} disabled={busy} onChange={(event) => setLanguage(event.target.value)} aria-label="Large V3 spoken language"><MenuItem value="auto">Auto-detect</MenuItem>{languages.map((item) => <MenuItem value={item} key={item}>{item}</MenuItem>)}</Select>
      <FormControlLabel control={<Checkbox checked={translate} disabled={busy} onChange={(event) => setTranslate(event.target.checked)} />} label="Translate to English" />
      <TextField size="small" type="number" label="Start seconds (optional)" value={start} disabled={busy} onChange={(event) => setStart(event.target.value)} />
      <TextField size="small" type="number" label="End seconds (optional)" value={end} disabled={busy} onChange={(event) => setEnd(event.target.value)} />
      <Button disabled={busy || !selected} onClick={() => void startOperation('transcribe')}>Transcribe locally</Button>
      <Button disabled={!active} onClick={() => void stop()}>Stop</Button>
    </Box>
    {message && <Typography role="status">{message}</Typography>}
    {chunks.length > 0 && <Typography sx={{ whiteSpace: 'pre-wrap', mt: 1 }}>{chunks.map((chunk) => chunk.text).join('')}</Typography>}
    {complete && selected && <Box sx={{ mt: 1 }}><Select size="small" value={format} onChange={(event) => setFormat(event.target.value as TranscriptFormat)} aria-label="Transcript format"><MenuItem value="txt">TXT</MenuItem><MenuItem value="srt">SRT</MenuItem><MenuItem value="vtt">VTT</MenuItem></Select><Button onClick={() => void save()}>Save transcript</Button></Box>}
  </Box>;
}
