import React from 'react';
import { TextEncoder } from 'node:util';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import WindowsLargeV3 from '@/components/WindowsLargeV3';

const mockInvoke = jest.fn();
const mockIsTauri = jest.fn(() => true);
const mockListen = jest.fn();
let mockEvent: ((event: { payload: unknown }) => void) | undefined;
jest.mock('@tauri-apps/api/core', () => ({ isTauri: () => mockIsTauri(), invoke: (...args: unknown[]) => mockInvoke(...args) }));
jest.mock('@tauri-apps/api/event', () => ({ listen: (...args: unknown[]) => mockListen(...args) }));

beforeAll(() => {
  // jsdom does not expose the WebView's standard UTF-8 encoder.
  if (typeof globalThis.TextEncoder === 'undefined') {
    Object.defineProperty(globalThis, 'TextEncoder', { value: TextEncoder, configurable: true });
  }
});

beforeEach(() => {
  Object.defineProperty(navigator, 'userAgent', { value: 'Windows', configurable: true });
  mockInvoke.mockReset(); mockListen.mockReset(); mockEvent = undefined;
  mockIsTauri.mockReturnValue(true);
  mockListen.mockImplementation(async (_name, callback) => { mockEvent = callback; return () => undefined; });
  mockInvoke.mockImplementation(async (command: string) => command === 'large_v3_select_file' ? 'meeting.mp4' : true);
});

test('native local run passes no media or cloud tokens through JS and saves only after successful exit', async () => {
  render(<WindowsLargeV3 disabled={false} onActiveChange={() => undefined} />);
  const choose = await screen.findByRole('button', { name: 'Choose local file' });
  await waitFor(() => expect(choose).toBeEnabled());
  fireEvent.click(choose);
  await screen.findByText('meeting.mp4');
  fireEvent.click(screen.getByRole('button', { name: 'Transcribe locally' }));
  await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('large_v3_start', { action: 'transcribe', language: null, translate: false, trim: null }));
  const chunks = [{ text: 'Привет', timestamp: [0, 1] }];
  act(() => { mockEvent?.({ payload: { type: 'done', chunks } }); });
  expect(screen.queryByRole('button', { name: 'Save transcript' })).not.toBeInTheDocument();
  act(() => { mockEvent?.({ payload: { type: 'exit', success: true } }); });
  fireEvent.click(await screen.findByRole('button', { name: 'Save transcript' }));
  await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('save_file_with_dialog', { fileName: 'meeting.txt', dataBase64: Buffer.from('Привет\n', 'utf8').toString('base64') }));
});

test('model download does not offer a transcript and worker failure cannot report success', async () => {
  render(<WindowsLargeV3 disabled={false} onActiveChange={() => undefined} />);
  const button = await screen.findByRole('button', { name: 'Download or verify model' });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('large_v3_start', expect.objectContaining({ action: 'download' })));
  act(() => { mockEvent?.({ payload: { type: 'error', message: 'No GPU' } }); mockEvent?.({ payload: { type: 'exit', success: false } }); });
  expect(screen.getByRole('status')).toHaveTextContent('No GPU');
  expect(screen.queryByRole('button', { name: 'Save transcript' })).not.toBeInTheDocument();
});


test.each([[false, 'Windows'], [true, 'Linux']])('native mode is hidden outside Windows Tauri (Tauri=%s, platform=%s)', (runtime, platform) => {
  mockIsTauri.mockReturnValue(runtime);
  Object.defineProperty(navigator, 'userAgent', { value: platform, configurable: true });
  render(<WindowsLargeV3 disabled={false} onActiveChange={() => undefined} />);
  expect(screen.queryByTestId('windows-large-v3')).not.toBeInTheDocument();
  expect(mockListen).not.toHaveBeenCalled();
});
