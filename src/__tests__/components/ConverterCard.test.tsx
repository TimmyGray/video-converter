import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import ConverterCard from '@/components/ConverterCard';
import { ConversionJob } from '@/types';

const mockUseFileConverter = jest.fn();

const mockSelectFile = jest.fn();
const mockSelectFormat = jest.fn();
const mockSelectCropMode = jest.fn();
const mockUpdateCustomCrop = jest.fn();
const mockApplyTrim = jest.fn();
const mockSelectConversionMode = jest.fn();
const mockSelectTranscriptionLanguage = jest.fn();
const mockSetTranscriptionTranslate = jest.fn();
const mockStartConversion = jest.fn();
const mockReset = jest.fn();
const mockStopConversion = jest.fn();
const mockFinishStoppedTranscription = jest.fn();
const mockVerifyHfToken = jest.fn();
const mockVerifyOpenRouterToken = jest.fn();
const mockIsTauri = jest.fn(() => false);
const mockNativeInvoke = jest.fn();

jest.mock('@tauri-apps/api/core', () => ({
  isTauri: () => mockIsTauri(),
  invoke: (...args: unknown[]) => mockNativeInvoke(...args),
}));
jest.mock('@tauri-apps/api/event', () => ({ listen: async () => () => undefined }));

jest.mock('@/utils/providerTokenValidation', () => ({
  verifyHfToken: (...args: unknown[]) => mockVerifyHfToken(...args),
  verifyOpenRouterToken: (...args: unknown[]) => mockVerifyOpenRouterToken(...args),
}));

jest.mock('@/hooks/useFileConverter', () => ({
  useFileConverter: () => mockUseFileConverter(),
}));

jest.mock('@/components/FileDropZone', () =>
  function FileDropZoneMock() {
    return <div data-testid="file-drop-zone-mock" />;
  }
);

jest.mock('@/components/FormatSelector', () =>
  function FormatSelectorMock({ formats }: { formats?: string[] }) {
    return <div data-testid="format-selector-mock">{(formats ?? []).join(',')}</div>;
  }
);

jest.mock('@/components/CropSelector', () =>
  function CropSelectorMock() {
    return <div data-testid="crop-selector-mock" />;
  }
);

jest.mock('@/components/CropPreviewPanel', () =>
  function CropPreviewPanelMock() {
    return <div data-testid="crop-preview-panel-mock" />;
  }
);

jest.mock('@/components/TrimTimeline', () =>
  function TrimTimelineMock() {
    return <div data-testid="trim-timeline-mock" />;
  }
);

jest.mock('@/components/ConversionProgress', () =>
  function ConversionProgressMock() {
    return <div data-testid="conversion-progress-mock" />;
  }
);

jest.mock('@/components/FileInfoCard', () =>
  function FileInfoCardMock() {
    return <div data-testid="file-info-card-mock" />;
  }
);

jest.mock('@/components/SaveDestinationDialog', () =>
  function SaveDestinationDialogMock() {
    return <div data-testid="save-destination-dialog-mock" />;
  }
);

function createJob(overrides: Partial<ConversionJob> = {}): ConversionJob {
  return {
    file: null,
    conversionMode: 'video',
    outputFormat: 'mp4',
    trimRange: null,
    cropSettings: {
      mode: 'none',
      custom: {
        width: '',
        height: '',
        x: '0',
        y: '0',
      },
    },
    status: 'idle',
    progress: 0,
    outputUrl: null,
    outputFileName: null,
    outputSizeBytes: null,
    conversionDurationMs: null,
    ffmpegMode: null,
    performanceNote: null,
    errorMessage: null,
    transcriptionLanguage: null,
    transcriptionTranslate: false,
    transcriptText: null,
    transcriptChunks: null,
    hostedTranscriptionNotice: null,
    localTranscriptionNotice: null,
    polishNotice: null,
    ...overrides,
  };
}

function mockConverterState(job: ConversionJob) {
  mockUseFileConverter.mockReturnValue({
    job,
    isFFmpegLoaded: true,
    isFFmpegLoading: false,
    ffmpegLoadError: null,
    selectFile: mockSelectFile,
    selectFormat: mockSelectFormat,
    selectCropMode: mockSelectCropMode,
    updateCustomCrop: mockUpdateCustomCrop,
    applyTrim: mockApplyTrim,
    selectConversionMode: mockSelectConversionMode,
    selectTranscriptionLanguage: mockSelectTranscriptionLanguage,
    setTranscriptionTranslate: mockSetTranscriptionTranslate,
    startConversion: mockStartConversion,
    stopConversion: mockStopConversion,
    finishStoppedTranscription: mockFinishStoppedTranscription,
    reset: mockReset,
  });
}

describe('ConverterCard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.localStorage.clear();
    mockVerifyHfToken.mockResolvedValue(undefined);
    mockVerifyOpenRouterToken.mockResolvedValue(undefined);
    mockIsTauri.mockReturnValue(false);
    mockNativeInvoke.mockResolvedValue(undefined);
  });

  it('renders mode controls and dispatches audio mode changes', () => {
    mockConverterState(createJob());

    render(<ConverterCard />);

    const audioModeControl = screen.getByRole('button', {
      name: /audio extraction mode/i,
    });

    fireEvent.click(audioModeControl);

    expect(mockSelectConversionMode).toHaveBeenCalledWith('audio-extraction');
  });

  it('disables conversion mode controls while conversion is active', () => {
    mockConverterState(
      createJob({
        status: 'converting',
      })
    );

    render(<ConverterCard />);

    const audioModeControl = screen.getByRole('button', {
      name: /audio extraction mode/i,
    });

    expect(audioModeControl).toBeDisabled();

    fireEvent.click(audioModeControl);

    expect(mockSelectConversionMode).not.toHaveBeenCalled();
  });

  it('shows only the native Stop during a Windows Large V3 operation', async () => {
    const userAgent = jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Windows');
    try {
      mockIsTauri.mockReturnValue(true);
      mockConverterState(createJob({ conversionMode: 'transcription', outputFormat: 'txt' }));
      render(<ConverterCard />);
      const download = await screen.findByRole('button', { name: 'Download or verify model' });
      await waitFor(() => expect(download).toBeEnabled());
      fireEvent.click(download);
      await waitFor(() => expect(mockNativeInvoke).toHaveBeenCalledWith('large_v3_start', expect.objectContaining({ action: 'download' })));
      expect(screen.queryByTestId('stop-transcription-button')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Stop', exact: true }));
      expect(mockNativeInvoke).toHaveBeenCalledWith('large_v3_stop');
      expect(mockStopConversion).not.toHaveBeenCalled();
    } finally {
      userAgent.mockRestore();
    }
  });

  it('keeps Stop and save progress for the existing transcription engine', () => {
    mockConverterState(createJob({ conversionMode: 'transcription', outputFormat: 'txt', status: 'converting' }));
    render(<ConverterCard />);
    fireEvent.click(screen.getByTestId('stop-transcription-button'));
    expect(mockStopConversion).toHaveBeenCalledTimes(1);
    expect(mockNativeInvoke).not.toHaveBeenCalled();
  });

  it('shows MP3-only format options and hides crop controls in audio mode', () => {
    mockConverterState(
      createJob({
        conversionMode: 'audio-extraction',
        outputFormat: 'mp3',
      })
    );

    render(<ConverterCard />);

    expect(screen.getByTestId('conversion-mode-chip')).toHaveTextContent('Audio Extraction Mode');
    expect(screen.getByTestId('format-selector-mock')).toHaveTextContent('mp3');
    expect(screen.queryByTestId('crop-selector-mock')).not.toBeInTheDocument();
    expect(screen.queryByTestId('crop-preview-panel-mock')).not.toBeInTheDocument();
  });

  it('keeps convert disabled until a valid source video is selected', () => {
    const invalidSource = new File(['doc'], 'notes.pdf', { type: 'application/pdf' });

    mockConverterState(
      createJob({
        conversionMode: 'audio-extraction',
        outputFormat: 'mp3',
        file: invalidSource,
      })
    );

    render(<ConverterCard />);

    expect(screen.getByRole('button', { name: /^convert$/i })).toBeDisabled();
  });

  // Regression (Story 1.5): audio-mode constraints must not leak into video mode.
  describe('video mode regression safety', () => {
    it('offers all six non-audio formats and keeps crop controls in video mode', () => {
      mockConverterState(createJob({ conversionMode: 'video', outputFormat: 'mp4' }));

      render(<ConverterCard />);

      expect(screen.getByTestId('conversion-mode-chip')).toHaveTextContent('Video Conversion Mode');

      const formatSelector = screen.getByTestId('format-selector-mock');
      ['mp4', 'avi', 'mov', 'mkv', 'webm', 'gif'].forEach((fmt) => {
        expect(formatSelector).toHaveTextContent(fmt);
      });
      expect(formatSelector).not.toHaveTextContent('mp3');

      // Crop is a video-only capability and must remain available in video mode.
      expect(screen.getByTestId('crop-selector-mock')).toBeInTheDocument();
      expect(screen.getByTestId('crop-preview-panel-mock')).toBeInTheDocument();
    });

    it('enables convert for a valid source video in video mode', () => {
      const validSource = new File(['data'], 'holiday.mp4', { type: 'video/mp4' });

      mockConverterState(
        createJob({ conversionMode: 'video', outputFormat: 'mp4', file: validSource })
      );

      render(<ConverterCard />);

      expect(screen.getByRole('button', { name: /^convert$/i })).toBeEnabled();
    });
  });

  describe('transcription mode', () => {
    it('dispatches a transcription mode change from the toggle', () => {
      mockConverterState(createJob());

      render(<ConverterCard />);

      fireEvent.click(screen.getByRole('button', { name: /^transcription$/i }));

      expect(mockSelectConversionMode).toHaveBeenCalledWith('transcription');
    });

    it('shows transcript format options + language/translate controls and hides crop', () => {
      mockConverterState(createJob({ conversionMode: 'transcription', outputFormat: 'txt' }));

      render(<ConverterCard />);

      expect(screen.getByTestId('conversion-mode-chip')).toHaveTextContent('Transcription Mode');

      const formatSelector = screen.getByTestId('format-selector-mock');
      ['txt', 'srt', 'vtt'].forEach((fmt) => expect(formatSelector).toHaveTextContent(fmt));

      expect(screen.getByTestId('transcription-options')).toBeInTheDocument();
      expect(screen.getByTestId('transcription-translate-checkbox')).toBeInTheDocument();
      expect(screen.queryByTestId('crop-selector-mock')).not.toBeInTheDocument();
      expect(screen.queryByTestId('crop-preview-panel-mock')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /^transcribe$/i })).toBeInTheDocument();
    });

    it('dispatches the translate flag when the checkbox is toggled', () => {
      mockConverterState(createJob({ conversionMode: 'transcription', outputFormat: 'txt' }));

      render(<ConverterCard />);

      fireEvent.click(screen.getByRole('checkbox'));

      expect(mockSetTranscriptionTranslate).toHaveBeenCalledWith(true);
    });

    it('renders the transcript text and copy control once a transcript exists', () => {
      mockConverterState(
        createJob({
          conversionMode: 'transcription',
          outputFormat: 'txt',
          status: 'done',
          transcriptText: 'Hello there, world.',
          outputUrl: 'blob:transcript',
          outputFileName: 'clip.txt',
        })
      );

      render(<ConverterCard />);

      expect(screen.getByTestId('transcript-panel')).toBeInTheDocument();
      expect(screen.getByTestId('transcript-text')).toHaveTextContent('Hello there, world.');
      expect(screen.getByTestId('copy-transcript-button')).toBeInTheDocument();
    });

    it('renders separate Hugging Face and OpenRouter token inputs in transcription mode', () => {
      mockConverterState(createJob({ conversionMode: 'transcription', outputFormat: 'txt' }));

      render(<ConverterCard />);

      expect(screen.getByTestId('hf-token-input')).toBeInTheDocument();
      expect(screen.getByTestId('openrouter-token-input')).toBeInTheDocument();
    });

    it('activates a Hugging Face token only after the Add check succeeds', async () => {
      mockConverterState(createJob({ conversionMode: 'transcription', outputFormat: 'txt' }));

      render(<ConverterCard />);
      fireEvent.change(screen.getByTestId('hf-token-input').querySelector('input')!, {
        target: { value: 'hf_new' },
      });
      expect(window.localStorage.getItem('vf_hf_token')).toBeNull();

      fireEvent.click(screen.getByTestId('add-hf-token-button'));

      await waitFor(() => expect(mockVerifyHfToken).toHaveBeenCalledWith('hf_new'));
      expect(window.localStorage.getItem('vf_hf_token')).toBe('hf_new');
      expect(screen.getByTestId('hf-token-status')).toHaveTextContent(/verified and added/i);
    });

    it('shows a keep-or-polish choice after transcription is stopped', () => {
      mockConverterState(createJob({ conversionMode: 'transcription', outputFormat: 'txt', status: 'paused' }));

      render(<ConverterCard />);

      expect(screen.getByTestId('stopped-transcription-dialog')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /keep as is/i }));
      expect(mockFinishStoppedTranscription).toHaveBeenCalledWith(false);
    });

    // AC4: the notice informs without interrupting — it renders alongside a still-running job
    // and never replaces the progress, transcript, or action controls.
    it('renders the hosted-transcription notice while transcription is still running', () => {
      mockConverterState(
        createJob({
          conversionMode: 'transcription',
          outputFormat: 'txt',
          status: 'converting',
          progress: 42,
          hostedTranscriptionNotice: 'Hugging Face rejected your token. Continuing on-device.',
        })
      );

      render(<ConverterCard />);

      const notice = screen.getByTestId('hosted-transcription-notice');
      expect(notice).toHaveTextContent(/rejected your token/i);
      expect(screen.getByTestId('conversion-progress-mock')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /transcribing/i })).toBeInTheDocument();
    });

    it('keeps the hosted-transcription notice visible after the job completes', () => {
      mockConverterState(
        createJob({
          conversionMode: 'transcription',
          outputFormat: 'txt',
          status: 'done',
          transcriptText: 'Hello there, world.',
          outputUrl: 'blob:transcript',
          outputFileName: 'clip.txt',
          hostedTranscriptionNotice: 'Could not reach Hugging Face. Transcribed on-device.',
        })
      );

      render(<ConverterCard />);

      expect(screen.getByTestId('hosted-transcription-notice')).toHaveTextContent(/on-device/i);
      expect(screen.getByTestId('transcript-text')).toHaveTextContent('Hello there, world.');
    });

    it('renders the local-transcription notice for skipped stretches', () => {
      mockConverterState(
        createJob({
          conversionMode: 'transcription',
          outputFormat: 'txt',
          status: 'converting',
          progress: 50,
          localTranscriptionNotice: 'The on-device engine got stuck and skipped 12:00–13:00.',
        })
      );

      render(<ConverterCard />);

      expect(screen.getByTestId('local-transcription-notice')).toHaveTextContent(/skipped 12:00–13:00/);
    });

    it('hides the notice when there is nothing to report', () => {
      mockConverterState(
        createJob({ conversionMode: 'transcription', outputFormat: 'txt', status: 'done' })
      );

      render(<ConverterCard />);

      expect(screen.queryByTestId('hosted-transcription-notice')).not.toBeInTheDocument();
    });

    // Polish notice mirrors the hosted notice: informational, never gating the transcript.
    it('renders the polish notice alongside the finished transcript', () => {
      mockConverterState(
        createJob({
          conversionMode: 'transcription',
          outputFormat: 'txt',
          status: 'done',
          transcriptText: 'raw transcript text',
          outputUrl: 'blob:transcript',
          outputFileName: 'clip.txt',
          polishNotice: 'Rate limit reached. The transcript was left unpolished.',
        })
      );

      render(<ConverterCard />);

      expect(screen.getByTestId('transcript-polish-notice')).toHaveTextContent(/unpolished/i);
      expect(screen.getByTestId('transcript-text')).toHaveTextContent('raw transcript text');
      expect(screen.getByRole('button', { name: /save clip\.txt/i })).toBeInTheDocument();
    });

    it('can show hosted and polish notices at the same time', () => {
      mockConverterState(
        createJob({
          conversionMode: 'transcription',
          outputFormat: 'txt',
          status: 'done',
          transcriptText: 'raw transcript text',
          hostedTranscriptionNotice: 'Hosted transcription failed. Transcribed on-device.',
          polishNotice: 'AI cleanup failed. The transcript was left unpolished.',
        })
      );

      render(<ConverterCard />);

      expect(screen.getByTestId('hosted-transcription-notice')).toBeInTheDocument();
      expect(screen.getByTestId('transcript-polish-notice')).toBeInTheDocument();
    });

    it('hides the polish notice when null', () => {
      mockConverterState(
        createJob({ conversionMode: 'transcription', outputFormat: 'txt', status: 'done' })
      );

      render(<ConverterCard />);

      expect(screen.queryByTestId('transcript-polish-notice')).not.toBeInTheDocument();
    });
  });
});
