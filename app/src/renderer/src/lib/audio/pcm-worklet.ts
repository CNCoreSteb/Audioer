// AudioWorklet: mixes input channels to mono, converts to PCM16 and posts ~100 ms chunks.
// The AudioContext runs at 16 kHz, so the browser already resamples the input for us.
import { floatToInt16 } from './pcm'

declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort
  abstract process(inputs: Float32Array[][]): boolean
}
declare function registerProcessor(name: string, ctor: new () => AudioWorkletProcessor): void

const CHUNK = 1600 // 100 ms at 16 kHz

class PcmCapture extends AudioWorkletProcessor {
  private buf = new Int16Array(CHUNK)
  private n = 0

  process(inputs: Float32Array[][]): boolean {
    const channels = inputs[0]
    if (!channels || channels.length === 0) return true
    const len = channels[0].length
    for (let i = 0; i < len; i++) {
      let v = 0
      for (const c of channels) v += c[i]
      this.buf[this.n++] = floatToInt16(v / channels.length)
      if (this.n === CHUNK) {
        this.port.postMessage(this.buf, [this.buf.buffer])
        this.buf = new Int16Array(CHUNK)
        this.n = 0
      }
    }
    return true
  }
}

registerProcessor('pcm-capture', PcmCapture)
