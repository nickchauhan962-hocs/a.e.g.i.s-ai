const MIC_WORKLET_SOURCE = /* js */ `
class AegisPcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = [];
    this._ratio = sampleRate / 16000;
    this._phase = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) {
      return true;
    }

    const channel = input[0];
    for (let i = 0; i < channel.length; i++) {
      this._buffer.push(channel[i]);
    }

    // Downsample to 16kHz mono Float32 -> Int16
    const outSamples = [];
    while (this._phase < this._buffer.length - 1) {
      const idx = Math.floor(this._phase);
      const frac = this._phase - idx;
      const s0 = this._buffer[idx];
      const s1 = this._buffer[idx + 1];
      const sample = s0 + (s1 - s0) * frac;
      outSamples.push(sample);
      this._phase += this._ratio;
    }

    const consumed = Math.floor(this._phase);
    if (consumed > 0) {
      this._buffer.splice(0, consumed);
      this._phase -= consumed;
    }

    if (outSamples.length >= 320) {
      const int16 = new Int16Array(outSamples.length);
      let sumSq = 0;
      for (let i = 0; i < outSamples.length; i++) {
        const clamped = Math.max(-1, Math.min(1, outSamples[i]));
        sumSq += clamped * clamped;
        int16[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
      }
      const rms = Math.sqrt(sumSq / outSamples.length);
      this.port.postMessage({ buffer: int16.buffer, rms }, [int16.buffer]);
    }

    return true;
  }
}

registerProcessor("aegis-pcm-capture", AegisPcmCaptureProcessor);
`;

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToInt16Array(base64: string): Int16Array {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Int16Array(bytes.buffer);
}

export class GeminiLiveAudioEngine {
  private micCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private workletNode: AudioWorkletNode | null = null;

  private playbackCtx: AudioContext | null = null;
  private playbackGain: GainNode | null = null;
  private outputAnalyser: AnalyserNode | null = null;
  private activeSources = new Set<AudioBufferSourceNode>();
  private nextPlayTime = 0;

  private onMicChunk: ((base64Pcm: string, rms: number) => void) | null = null;
  private onBargeIn: ((stoppedSources: number) => void) | null = null;
  private onBargeInOnset: ((active: boolean, rms: number) => void) | null = null;
  private onFirstAudiblePlayback: (() => void) | null = null;
  private onPlaybackDrain: (() => void) | null = null;
  private bargeInCooldownUntil = 0;
  private bargeInWindow: boolean[] = [];
  private audioEpoch = 0;

  private readonly bargeInRmsThreshold = 0.055;
  private readonly bargeInRequiredFrames = 3;
  private readonly bargeInWindowSize = 4;

  public async start(
    onMicChunk: (base64Pcm: string, rms: number) => void,
    onBargeIn?: (stoppedSources: number) => void,
    onFirstAudiblePlayback?: () => void,
    onPlaybackDrain?: () => void,
    onBargeInOnset?: (active: boolean, rms: number) => void
  ): Promise<void> {
    this.onMicChunk = onMicChunk;
    this.onBargeIn = onBargeIn ?? null;
    this.onBargeInOnset = onBargeInOnset ?? null;
    this.onFirstAudiblePlayback = onFirstAudiblePlayback ?? null;
    this.onPlaybackDrain = onPlaybackDrain ?? null;

    await this.ensurePlaybackContext();
    await this.startMicCapture();
  }

  /**
   * Evaluates a single 20ms mic RMS frame during playback using a 3-of-4
   * sliding window (60-80ms). Rejects single-frame echo spikes while
   * tolerating one 20ms consonant dip during natural interrupting speech.
   */
  public evaluateBargeInFrame(rms: number, nowMs = performance.now()): boolean {
    if (this.activeSources.size === 0 || nowMs <= this.bargeInCooldownUntil) {
      if (this.bargeInWindow.length > 0) {
        this.bargeInWindow = [];
        this.onBargeInOnset?.(false, rms);
      }
      return false;
    }

    const qualified = rms > this.bargeInRmsThreshold;
    const hadAnyQualified = this.bargeInWindow.some(Boolean);
    if (qualified && !hadAnyQualified) {
      this.onBargeInOnset?.(true, rms);
    }

    this.bargeInWindow.push(qualified);
    if (this.bargeInWindow.length > this.bargeInWindowSize) {
      this.bargeInWindow.shift();
    }

    let hitCount = 0;
    for (const hit of this.bargeInWindow) {
      if (hit) hitCount += 1;
    }

    if (hitCount >= this.bargeInRequiredFrames) {
      this.bargeInWindow = [];
      this.bargeInCooldownUntil = nowMs + 500;
      const stopped = this.flushPlayback();
      this.onBargeIn?.(stopped);
      return true;
    }

    if (!this.bargeInWindow.some(Boolean) && hadAnyQualified) {
      this.bargeInWindow = [];
      this.onBargeInOnset?.(false, rms);
    }

    return false;
  }

  private async ensurePlaybackContext(): Promise<void> {
    if (!this.playbackCtx) {
      this.playbackCtx = new AudioContext({ sampleRate: 24000 });
      this.playbackGain = this.playbackCtx.createGain();
      this.playbackGain.gain.value = 1.0;

      this.outputAnalyser = this.playbackCtx.createAnalyser();
      this.outputAnalyser.fftSize = 256;
      this.outputAnalyser.smoothingTimeConstant = 0.72;

      this.playbackGain.connect(this.outputAnalyser);
      this.outputAnalyser.connect(this.playbackCtx.destination);
    }

    if (this.playbackCtx.state === "suspended") {
      await this.playbackCtx.resume();
    }
  }

  private async startMicCapture(): Promise<void> {
    if (this.micCtx && this.workletNode) {
      if (this.micCtx.state === "suspended") {
        await this.micCtx.resume();
      }
      return;
    }

    this.micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    this.micCtx = new AudioContext();
    const source = this.micCtx.createMediaStreamSource(this.micStream);

    const blob = new Blob([MIC_WORKLET_SOURCE], { type: "application/javascript" });
    const workletUrl = URL.createObjectURL(blob);
    try {
      await this.micCtx.audioWorklet.addModule(workletUrl);
    } finally {
      URL.revokeObjectURL(workletUrl);
    }

    this.workletNode = new AudioWorkletNode(this.micCtx, "aegis-pcm-capture");
    this.workletNode.port.onmessage = (event: MessageEvent<{ buffer: ArrayBuffer; rms: number }>) => {
      const { buffer, rms } = event.data;

      this.evaluateBargeInFrame(rms);

      const b64 = arrayBufferToBase64(buffer);
      this.onMicChunk?.(b64, rms);
    };

    // Route through a muted gain node so mic isn't echoed to speakers locally
    const silentMonitor = this.micCtx.createGain();
    silentMonitor.gain.value = 0;
    source.connect(this.workletNode);
    this.workletNode.connect(silentMonitor);
    silentMonitor.connect(this.micCtx.destination);
  }

  public enqueuePcm24kBase64(base64Pcm: string): void {
    if (!this.playbackCtx || !this.playbackGain) return;

    if (this.playbackCtx.state === "suspended") {
      void this.playbackCtx.resume();
    }

    if (this.playbackGain.gain.value < 0.99) {
      this.playbackGain.gain.setValueAtTime(1.0, this.playbackCtx.currentTime);
    }

    const int16 = base64ToInt16Array(base64Pcm);
    if (int16.length === 0) return;

    const float32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) {
      float32[i] = int16[i] / 32768.0;
    }

    const audioBuffer = this.playbackCtx.createBuffer(1, float32.length, 24000);
    audioBuffer.getChannelData(0).set(float32);

    const source = this.playbackCtx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.playbackGain);

    const now = this.playbackCtx.currentTime;
    if (this.nextPlayTime < now + 0.01) {
      this.nextPlayTime = now + 0.02;
    }

    const wasIdle = this.activeSources.size === 0;
    const epoch = this.audioEpoch;
    source.start(this.nextPlayTime);
    this.nextPlayTime += audioBuffer.duration;
    this.activeSources.add(source);
    if (wasIdle) {
      this.onFirstAudiblePlayback?.();
    }

    source.onended = () => {
      this.activeSources.delete(source);
      if (epoch === this.audioEpoch && this.activeSources.size === 0) {
        this.onPlaybackDrain?.();
      }
    };
  }

  public flushPlayback(): number {
    this.audioEpoch += 1;
    this.bargeInWindow = [];
    if (this.playbackGain && this.playbackCtx) {
      this.playbackGain.gain.setValueAtTime(0, this.playbackCtx.currentTime);
    }
    const stoppedCount = this.activeSources.size;
    for (const src of this.activeSources) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // Ignore already-stopped nodes
      }
    }
    this.activeSources.clear();
    this.nextPlayTime = 0;
    return stoppedCount;
  }

  public isPlayingAudio(): boolean {
    return this.activeSources.size > 0;
  }

  public getOutputAnalyser(): AnalyserNode | null {
    return this.outputAnalyser;
  }

  public stop(): void {
    this.flushPlayback();

    if (this.workletNode) {
      this.workletNode.disconnect();
      this.workletNode.port.onmessage = null;
      this.workletNode = null;
    }
    if (this.micStream) {
      for (const track of this.micStream.getTracks()) {
        track.stop();
      }
      this.micStream = null;
    }
    if (this.micCtx) {
      void this.micCtx.close();
      this.micCtx = null;
    }
    if (this.playbackCtx) {
      void this.playbackCtx.close();
      this.playbackCtx = null;
      this.playbackGain = null;
      this.outputAnalyser = null;
    }
  }
}
