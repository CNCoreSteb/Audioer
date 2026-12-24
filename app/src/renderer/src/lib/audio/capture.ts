import { LIVE_SAMPLE_RATE, type LiveSource } from '@shared/realtime'
import workletUrl from './pcm-worklet.ts?worker&url'
import { rmsInt16 } from './pcm'

export type CaptureErrorCode = 'permission-denied' | 'no-microphone' | 'system-audio-unavailable' | 'unknown'

export class CaptureError extends Error {
  constructor(
    readonly code: CaptureErrorCode,
    message?: string
  ) {
    super(message ?? code)
  }
}

export interface CaptureOptions {
  source: LiveSource
  micDeviceId?: string
  /** Also record the mixed input to a compressed file (opus/webm) */
  record: boolean
  onChunk: (pcm: Int16Array, rms: number) => void
}

export async function listMicrophones(): Promise<MediaDeviceInfo[]> {
  const devices = await navigator.mediaDevices.enumerateDevices()
  return devices.filter((d) => d.kind === 'audioinput')
}

function toCaptureError(err: unknown): CaptureError {
  if (err instanceof CaptureError) return err
  const name = (err as DOMException)?.name
  if (name === 'NotAllowedError' || name === 'SecurityError') return new CaptureError('permission-denied')
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return new CaptureError('no-microphone')
  return new CaptureError('unknown', String((err as Error)?.message ?? err))
}

async function openMic(deviceId?: string): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({
    audio: {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true
    }
  })
}

async function openSystemAudio(): Promise<MediaStream> {
  // Electron answers with the screen + WASAPI loopback (see main/system-services.ts).
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
  stream.getVideoTracks().forEach((t) => {
    t.stop()
    stream.removeTrack(t)
  })
  if (stream.getAudioTracks().length === 0) throw new CaptureError('system-audio-unavailable')
  return stream
}

/**
 * Captures microphone and/or system audio, mixes to mono 16 kHz and streams PCM16 chunks.
 */
export class AudioCapture {
  private constructor(
    private readonly ctx: AudioContext,
    private readonly streams: MediaStream[],
    private readonly node: AudioWorkletNode,
    private readonly recorder: MediaRecorder | null,
    private readonly chunks: Blob[]
  ) {}

  static async start(opts: CaptureOptions): Promise<AudioCapture> {
    const streams: MediaStream[] = []
    try {
      if (opts.source === 'system' || opts.source === 'both') streams.push(await openSystemAudio())
      if (opts.source === 'mic' || opts.source === 'both') streams.push(await openMic(opts.micDeviceId))
    } catch (err) {
      streams.forEach((s) => s.getTracks().forEach((t) => t.stop()))
      throw toCaptureError(err)
    }

    let ctx: AudioContext | null = null
    try {
      ctx = new AudioContext({ sampleRate: LIVE_SAMPLE_RATE, latencyHint: 'interactive' })
      return await AudioCapture.build(ctx, streams, opts)
    } catch (err) {
      // 音源已经打开：初始化失败时必须释放，否则麦克风一直被占用（系统显示正在使用）
      streams.forEach((s) => s.getTracks().forEach((t) => t.stop()))
      await ctx?.close().catch(() => {})
      throw toCaptureError(err)
    }
  }

  private static async build(ctx: AudioContext, streams: MediaStream[], opts: CaptureOptions): Promise<AudioCapture> {
    await ctx.audioWorklet.addModule(workletUrl)
    const node = new AudioWorkletNode(ctx, 'pcm-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 })
    node.port.onmessage = (e: MessageEvent<Int16Array>) => opts.onChunk(e.data, rmsInt16(e.data))

    // Every source connects into the worklet's single input; Web Audio sums them (= the mix).
    const mix = ctx.createGain()
    for (const s of streams) ctx.createMediaStreamSource(s).connect(mix)
    mix.connect(node)
    // Keep the worklet pulled by the graph without making any sound
    const mute = ctx.createGain()
    mute.gain.value = 0
    node.connect(mute).connect(ctx.destination)

    let recorder: MediaRecorder | null = null
    const chunks: Blob[] = []
    if (opts.record) {
      const dest = ctx.createMediaStreamDestination()
      mix.connect(dest)
      const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : ''
      recorder = new MediaRecorder(dest.stream, mime ? { mimeType: mime, audioBitsPerSecond: 32000 } : undefined)
      recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data)
      recorder.start(1000)
    }

    // A system-audio share can be ended from outside (e.g. display removed)
    return new AudioCapture(ctx, streams, node, recorder, chunks)
  }

  onEnded(cb: () => void): void {
    for (const s of this.streams) for (const t of s.getAudioTracks()) t.addEventListener('ended', cb, { once: true })
  }

  /** Stops capture; resolves with the recording if one was requested. */
  async stop(): Promise<Blob | null> {
    let recording: Blob | null = null
    if (this.recorder && this.recorder.state !== 'inactive') {
      recording = await new Promise<Blob>((resolve) => {
        this.recorder!.onstop = () => resolve(new Blob(this.chunks, { type: this.recorder!.mimeType || 'audio/webm' }))
        this.recorder!.stop()
      })
    }
    this.node.port.onmessage = null
    this.streams.forEach((s) => s.getTracks().forEach((t) => t.stop()))
    await this.ctx.close().catch(() => {})
    return recording
  }
}
