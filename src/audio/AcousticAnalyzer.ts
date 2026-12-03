export interface AcousticMetrics {
  bass: number;
  mid: number;
  treble: number;
  overallAmplitude: number;
  source: "microphone" | "tts" | "procedural";
}

export class AcousticAnalyzer {
  private audioCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private stream: MediaStream | null = null;
  private freqData: Uint8Array<ArrayBuffer> | null = null;
  private micEnabled = false;
  private micAvailable = false;

  private ttsSpeaking = false;
  private ttsAmplitude = 0;

  private externalAnalyser: AnalyserNode | null = null;
  private externalFreqData: Uint8Array<ArrayBuffer> | null = null;
  private liveMicRms = 0;

  private smoothBass = 0;
  private smoothMid = 0;
  private smoothTreble = 0;
  private smoothOverall = 0;

  public setTtsAmplitude(amplitude: number, speaking: boolean): void {
    this.ttsSpeaking = speaking;
    this.ttsAmplitude = Math.max(0, Math.min(1, amplitude));
  }

  public setExternalOutputAnalyser(analyser: AnalyserNode | null): void {
    this.externalAnalyser = analyser;
    if (analyser) {
      this.externalFreqData = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
    } else {
      this.externalFreqData = null;
    }
  }

  public setLiveMicRms(rms: number): void {
    this.liveMicRms = Math.max(0, Math.min(1, rms * 3.2));
  }

  public async enableMic(): Promise<boolean> {
    if (this.micEnabled && this.analyser) {
      if (this.audioCtx?.state === "suspended") {
        await this.audioCtx.resume();
      }
      return true;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.micAvailable = false;
      this.micEnabled = false;
      return false;
    }

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });

      this.audioCtx = new AudioContext();
      const source = this.audioCtx.createMediaStreamSource(this.stream);
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.78;
      source.connect(this.analyser);

      const buffer = new ArrayBuffer(this.analyser.frequencyBinCount);
      this.freqData = new Uint8Array(buffer);
      this.micEnabled = true;
      this.micAvailable = true;
      return true;
    } catch {
      this.micAvailable = false;
      this.micEnabled = false;
      return false;
    }
  }

  public disableMic(): void {
    this.micEnabled = false;
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    if (this.audioCtx) {
      void this.audioCtx.close();
      this.audioCtx = null;
    }
    this.analyser = null;
    this.freqData = null;
  }

  public async toggleMic(): Promise<boolean> {
    if (this.micEnabled) {
      this.disableMic();
      return false;
    }
    return this.enableMic();
  }

  public isMicActive(): boolean {
    return this.micEnabled && this.micAvailable && this.analyser !== null;
  }

  public getMetrics(): AcousticMetrics {
    if (this.externalAnalyser && this.externalFreqData) {
      this.externalAnalyser.getByteFrequencyData(this.externalFreqData);
      const bins = this.externalFreqData.length;
      const bassEnd = Math.max(1, Math.floor(bins * 0.14));
      const midEnd = Math.max(bassEnd + 1, Math.floor(bins * 0.48));

      const rawBass = this.averageRange(this.externalFreqData, 0, bassEnd) / 255;
      const rawMid = this.averageRange(this.externalFreqData, bassEnd, midEnd) / 255;
      const rawTreble = this.averageRange(this.externalFreqData, midEnd, bins) / 255;
      const rawOverall = rawBass * 0.45 + rawMid * 0.35 + rawTreble * 0.2;

      if (rawOverall > 0.015 || this.liveMicRms > 0.015) {
        const combinedBass = Math.max(rawBass, this.liveMicRms * 0.85);
        const combinedMid = Math.max(rawMid, this.liveMicRms * 0.7);
        const combinedTreble = Math.max(rawTreble, this.liveMicRms * 0.45);
        const combinedOverall = Math.max(rawOverall, this.liveMicRms * 0.75);

        this.smoothBass = this.lerp(this.smoothBass, combinedBass, 0.34);
        this.smoothMid = this.lerp(this.smoothMid, combinedMid, 0.32);
        this.smoothTreble = this.lerp(this.smoothTreble, combinedTreble, 0.28);
        this.smoothOverall = this.lerp(this.smoothOverall, combinedOverall, 0.32);

        return {
          bass: this.smoothBass,
          mid: this.smoothMid,
          treble: this.smoothTreble,
          overallAmplitude: this.smoothOverall,
          source: rawOverall > 0.015 ? "tts" : "microphone",
        };
      }
    }

    if (this.ttsSpeaking && this.ttsAmplitude > 0.01) {
      const t = performance.now() * 0.001;
      const rawBass = Math.min(1, this.ttsAmplitude * (0.85 + 0.2 * Math.sin(t * 9.0)));
      const rawMid = Math.min(1, this.ttsAmplitude * (0.95 + 0.15 * Math.cos(t * 14.0)));
      const rawTreble = Math.min(1, this.ttsAmplitude * (0.7 + 0.25 * Math.sin(t * 21.0)));

      this.smoothBass = this.lerp(this.smoothBass, rawBass, 0.35);
      this.smoothMid = this.lerp(this.smoothMid, rawMid, 0.35);
      this.smoothTreble = this.lerp(this.smoothTreble, rawTreble, 0.35);
      this.smoothOverall = this.lerp(this.smoothOverall, this.ttsAmplitude, 0.35);

      return {
        bass: this.smoothBass,
        mid: this.smoothMid,
        treble: this.smoothTreble,
        overallAmplitude: this.smoothOverall,
        source: "tts",
      };
    }

    if (this.micEnabled && this.analyser && this.freqData) {
      this.analyser.getByteFrequencyData(this.freqData);

      const bins = this.freqData.length;
      const bassEnd = Math.max(1, Math.floor(bins * 0.14));
      const midEnd = Math.max(bassEnd + 1, Math.floor(bins * 0.48));

      const rawBass = this.averageRange(this.freqData, 0, bassEnd) / 255;
      const rawMid = this.averageRange(this.freqData, bassEnd, midEnd) / 255;
      const rawTreble = this.averageRange(this.freqData, midEnd, bins) / 255;
      const rawOverall = rawBass * 0.45 + rawMid * 0.35 + rawTreble * 0.2;

      this.smoothBass = this.lerp(this.smoothBass, rawBass, 0.28);
      this.smoothMid = this.lerp(this.smoothMid, rawMid, 0.25);
      this.smoothTreble = this.lerp(this.smoothTreble, rawTreble, 0.22);
      this.smoothOverall = this.lerp(this.smoothOverall, rawOverall, 0.25);

      return {
        bass: this.smoothBass,
        mid: this.smoothMid,
        treble: this.smoothTreble,
        overallAmplitude: this.smoothOverall,
        source: "microphone",
      };
    }

    // Graceful procedural harmonic fallback when microphone is muted or denied
    const t = performance.now() * 0.001;
    const rawBass = 0.22 + 0.14 * Math.sin(t * 2.1) + 0.06 * Math.sin(t * 4.7);
    const rawMid = 0.18 + 0.12 * Math.sin(t * 3.3 + 1.1) + 0.05 * Math.cos(t * 6.1);
    const rawTreble = 0.12 + 0.09 * Math.sin(t * 5.2 + 2.4) + 0.04 * Math.sin(t * 9.4);
    const rawOverall = rawBass * 0.45 + rawMid * 0.35 + rawTreble * 0.2;

    this.smoothBass = this.lerp(this.smoothBass, rawBass, 0.15);
    this.smoothMid = this.lerp(this.smoothMid, rawMid, 0.15);
    this.smoothTreble = this.lerp(this.smoothTreble, rawTreble, 0.15);
    this.smoothOverall = this.lerp(this.smoothOverall, rawOverall, 0.15);

    return {
      bass: this.smoothBass,
      mid: this.smoothMid,
      treble: this.smoothTreble,
      overallAmplitude: this.smoothOverall,
      source: "procedural",
    };
  }

  private averageRange(data: Uint8Array, start: number, end: number): number {
    if (end <= start) return 0;
    let sum = 0;
    for (let i = start; i < end; i++) {
      sum += data[i];
    }
    return sum / (end - start);
  }

  private lerp(a: number, b: number, t: number): number {
    return a + (b - a) * t;
  }

  public dispose(): void {
    this.disableMic();
  }
}
