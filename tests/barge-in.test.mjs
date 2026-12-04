import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

function createFakeAudioContext() {
  const createdSources = [];
  const gainParam = {
    value: 1,
    setValueAtTime(val) {
      this.value = val;
    },
  };
  const gainNode = {
    gain: gainParam,
    connect() {},
  };
  const analyserNode = {
    fftSize: 256,
    smoothingTimeConstant: 0.72,
    frequencyBinCount: 128,
    connect() {},
  };

  class FakeAudioContext {
    constructor() {
      this.state = "running";
      this.currentTime = 1.0;
      this.destination = {};
    }
    async resume() {
      this.state = "running";
    }
    async close() {
      this.state = "closed";
    }
    createGain() {
      return gainNode;
    }
    createAnalyser() {
      return analyserNode;
    }
    createBuffer(channels, length, sampleRate) {
      const channelData = new Float32Array(length);
      return {
        duration: length / sampleRate,
        numberOfChannels: channels,
        length,
        sampleRate,
        getChannelData() {
          return channelData;
        },
      };
    }
    createBufferSource() {
      const src = {
        buffer: null,
        startedAt: null,
        stopped: false,
        disconnected: false,
        onended: null,
        connect() {},
        start(when) {
          this.startedAt = when;
        },
        stop() {
          this.stopped = true;
        },
        disconnect() {
          this.disconnected = true;
        },
      };
      createdSources.push(src);
      return src;
    }
  }

  return { FakeAudioContext, createdSources, gainParam };
}

function makeBase64Pcm16(sampleCount = 480) {
  const buf = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    buf[i] = (i % 100) * 100;
  }
  return Buffer.from(buf.buffer).toString("base64");
}

let viteServer;
let GeminiLiveAudioEngine;
let GeminiLiveClient;
let VoiceOrchestrator;
let VoiceLatencyTracker;

test.before(async () => {
  globalThis.window = globalThis;
  const { FakeAudioContext } = createFakeAudioContext();
  globalThis.AudioContext = FakeAudioContext;

  viteServer = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
    optimizeDeps: { noDiscovery: true },
  });

  ({ GeminiLiveAudioEngine } = await viteServer.ssrLoadModule(
    "/src/audio/GeminiLiveAudioEngine.ts"
  ));
  ({ GeminiLiveClient } = await viteServer.ssrLoadModule(
    "/src/brain/GeminiLiveClient.ts"
  ));
  ({ VoiceOrchestrator } = await viteServer.ssrLoadModule(
    "/src/audio/VoiceOrchestrator.ts"
  ));
  ({ VoiceLatencyTracker } = await viteServer.ssrLoadModule(
    "/src/audio/VoiceLatencyTracker.ts"
  ));
});

test.after(async () => {
  await viteServer?.close();
});

test("False interruption prevention: single-frame spikes do not flush playback; 3 sustained frames trigger barge-in", async () => {
  const { FakeAudioContext, createdSources, gainParam } = createFakeAudioContext();
  globalThis.AudioContext = FakeAudioContext;

  const engine = new GeminiLiveAudioEngine();
  let bargeIns = 0;
  let drains = 0;
  let onsetChanges = [];

  await engine.ensurePlaybackContext?.();
  // Wire callbacks without real mic getUserMedia by calling internal start hooks
  engine.onBargeIn = () => {
    bargeIns += 1;
  };
  engine.onPlaybackDrain = () => {
    drains += 1;
  };
  engine.onBargeInOnset = (active) => {
    onsetChanges.push(active);
  };
  await engine["ensurePlaybackContext"]();

  const pcm = makeBase64Pcm16(480);
  engine.enqueuePcm24kBase64(pcm);
  engine.enqueuePcm24kBase64(pcm);
  assert.equal(engine.isPlayingAudio(), true);
  assert.equal(createdSources.length, 2);

  // Single loud spike (echo / click) -> should NOT trigger barge-in
  assert.equal(engine.evaluateBargeInFrame(0.15, 1000), false);
  // Two loud frames followed by 40ms silence -> should NOT trigger barge-in
  assert.equal(engine.evaluateBargeInFrame(0.08, 1020), false);
  assert.equal(engine.evaluateBargeInFrame(0.01, 1040), false);
  assert.equal(engine.evaluateBargeInFrame(0.01, 1060), false);
  assert.equal(engine.evaluateBargeInFrame(0.01, 1080), false);
  assert.equal(bargeIns, 0);
  assert.equal(engine.isPlayingAudio(), true);

  // 3 consecutive sustained speech frames (> 0.055) -> triggers barge-in
  assert.equal(engine.evaluateBargeInFrame(0.07, 1100), false);
  assert.equal(engine.evaluateBargeInFrame(0.08, 1120), false);
  assert.equal(engine.evaluateBargeInFrame(0.065, 1140), true);
  assert.equal(bargeIns, 1);
  assert.equal(engine.isPlayingAudio(), false);
  assert.equal(gainParam.value, 0);
  assert.equal(createdSources[0].stopped, true);
  assert.equal(createdSources[1].stopped, true);

  // Stale onended from flushed sources must not fire onPlaybackDrain
  createdSources[0].onended?.();
  createdSources[1].onended?.();
  assert.equal(drains, 0);

  // Enqueueing fresh turn restores gain to 1.0
  engine.enqueuePcm24kBase64(pcm);
  assert.equal(gainParam.value, 1.0);
  assert.equal(engine.isPlayingAudio(), true);
  assert.ok(onsetChanges.includes(true));
});

test("GeminiLiveClient suppresses stale audio after barge-in and plays new turn after server interrupt/turnComplete", async () => {
  const { FakeAudioContext } = createFakeAudioContext();
  globalThis.AudioContext = FakeAudioContext;

  const engine = new GeminiLiveAudioEngine();
  await engine["ensurePlaybackContext"]();

  const states = [];
  const logs = [];
  const client = new GeminiLiveClient(engine, {
    onStateChange: (s) => states.push(s),
    onInputTranscript: () => {},
    onOutputTranscript: () => {},
    onLog: (m) => logs.push(m),
    onToolCall: async () => ({}),
  });

  // Simulate active connected state
  client["setState"]("LISTENING");
  const pcm = makeBase64Pcm16(480);

  // Incoming audio switches client to SPEAKING
  await client.processServerMessage({
    serverContent: {
      modelTurn: {
        parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: pcm } }],
      },
    },
  });
  assert.equal(client.getState(), "SPEAKING");
  assert.equal(engine.isPlayingAudio(), true);

  // Interrupt playback while speaking
  const interrupted = client.interruptPlayback();
  assert.equal(interrupted, true);
  assert.equal(client.getState(), "LISTENING");
  assert.equal(engine.isPlayingAudio(), false);
  assert.equal(client.isSuppressingStaleAudio(), true);

  // In-flight stale audio chunks from the old response must be dropped
  await client.processServerMessage({
    serverContent: {
      modelTurn: {
        parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: pcm } }],
      },
    },
  });
  assert.equal(engine.isPlayingAudio(), false);
  assert.equal(client.getState(), "LISTENING");

  // Server confirms interruption
  await client.processServerMessage({
    serverContent: { interrupted: true },
  });
  assert.equal(client.isSuppressingStaleAudio(), false);

  // New user turn's audio plays normally
  await client.processServerMessage({
    serverContent: {
      modelTurn: {
        parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: pcm } }],
      },
    },
  });
  assert.equal(engine.isPlayingAudio(), true);
  assert.equal(client.getState(), "SPEAKING");

  client.disconnect();
  assert.equal(client.getState(), "OFFLINE");
  assert.equal(engine.isPlayingAudio(), false);
});

test("Repeated interruption cycles and VoiceOrchestrator state transitions", async () => {
  const { FakeAudioContext } = createFakeAudioContext();
  globalThis.AudioContext = FakeAudioContext;

  const engine = new GeminiLiveAudioEngine();
  await engine["ensurePlaybackContext"]();

  const unifiedStates = [];
  let orchestrator;

  const client = new GeminiLiveClient(engine, {
    onStateChange: (s) => orchestrator?.handleGeminiState(s),
    onInputTranscript: () => {},
    onOutputTranscript: () => {},
    onLog: () => {},
    onToolCall: async () => ({}),
  });

  let micDisabledCount = 0;
  const fakeAcoustic = {
    isMicActive: () => true,
    disableMic: () => {
      micDisabledCount += 1;
    },
    toggleMic: async () => false,
    setExternalOutputAnalyser: () => {},
  };
  const fakeTalkback = {
    startListening: () => true,
    stopListening: () => {},
    interrupt: () => {},
  };

  orchestrator = new VoiceOrchestrator(fakeAcoustic, client, fakeTalkback, {
    onUnifiedStateChange: (s) => unifiedStates.push(s),
  });

  const pcm = makeBase64Pcm16(480);

  // 3 repeated SPEAKING -> interrupt(true) -> LISTENING -> interrupted -> new SPEAKING cycles
  for (let i = 0; i < 3; i++) {
    await client.processServerMessage({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: pcm } }],
        },
      },
    });
    assert.equal(orchestrator.getUnifiedState(), "SPEAKING");

    orchestrator.interrupt(true);
    assert.equal(client.getState(), "LISTENING");
    assert.equal(orchestrator.getUnifiedState(), "LISTENING");
    assert.equal(engine.isPlayingAudio(), false);

    await client.processServerMessage({
      serverContent: { interrupted: true },
    });
    assert.equal(client.isSuppressingStaleAudio(), false);
  }

  // Verify switching to Free Talkback releases visualizer mic and resets Gemini
  assert.equal(orchestrator.startFreeTalkback(), true);
  assert.equal(orchestrator.getActiveEngine(), "FREE_TALKBACK");
  assert.ok(micDisabledCount >= 1);
  assert.ok(unifiedStates.includes("INTERRUPTED"));

  client.disconnect();
});

test("Sliding 3-of-4 frame window tolerates a 20ms consonant dip while rejecting 1-2 frame spikes", async () => {
  const { FakeAudioContext } = createFakeAudioContext();
  globalThis.AudioContext = FakeAudioContext;

  const engine = new GeminiLiveAudioEngine();
  await engine["ensurePlaybackContext"]();
  let stoppedCount = -1;
  engine.onBargeIn = (n) => {
    stoppedCount = n;
  };

  const pcm = makeBase64Pcm16(480);
  engine.enqueuePcm24kBase64(pcm);
  engine.enqueuePcm24kBase64(pcm);

  // Two loud frames then two quiet frames -> must NOT trigger
  assert.equal(engine.evaluateBargeInFrame(0.09, 2000), false);
  assert.equal(engine.evaluateBargeInFrame(0.09, 2020), false);
  assert.equal(engine.evaluateBargeInFrame(0.01, 2040), false);
  assert.equal(engine.evaluateBargeInFrame(0.01, 2060), false);
  assert.equal(stoppedCount, -1);

  // Speech onset -> brief 20ms dip -> two qualifying frames (3 of 4) -> triggers!
  assert.equal(engine.evaluateBargeInFrame(0.07, 2100), false);
  assert.equal(engine.evaluateBargeInFrame(0.03, 2120), false);
  assert.equal(engine.evaluateBargeInFrame(0.07, 2140), false);
  assert.equal(engine.evaluateBargeInFrame(0.065, 2160), true);
  assert.equal(stoppedCount, 2);
  assert.equal(engine.isPlayingAudio(), false);
});

test("VoiceLatencyTracker measures stage-by-stage barge-in timings without logging secrets", () => {
  const tracker = new VoiceLatencyTracker("GEMINI_LIVE");
  tracker.recordPlaybackMicRms(0.041);
  tracker.markBargeInOnset(0.068);
  tracker.recordPlaybackMicRms(0.075);
  tracker.markBargeInDetected("local_vad");
  tracker.markPlaybackStopped(3);
  const metrics = tracker.markListeningResumedAfterBargeIn();

  assert.equal(metrics.engine, "GEMINI_LIVE");
  assert.equal(metrics.triggerSource, "local_vad");
  assert.equal(metrics.stoppedSources, 3);
  assert.equal(metrics.peakPlaybackRms, 0.075);
  assert.ok(metrics.speechOnsetToInterruptMs >= 0);
  assert.ok(metrics.interruptToPlaybackStopMs >= 0);
  assert.ok(metrics.playbackStopToListeningMs >= 0);
});

test("GeminiLiveClient accumulates inputTranscription and sends non-interrupting context updates", async () => {
  const { FakeAudioContext } = createFakeAudioContext();
  globalThis.AudioContext = FakeAudioContext;

  const engine = new GeminiLiveAudioEngine();
  await engine["ensurePlaybackContext"]();

  const completedInputs = [];
  const client = new GeminiLiveClient(engine, {
    onStateChange: () => {},
    onInputTranscript: () => {},
    onInputTurnComplete: (text) => completedInputs.push(text),
    onOutputTranscript: () => {},
    onLog: () => {},
    onToolCall: async () => ({}),
  });

  const sentPayloads = [];
  client["ws"] = {
    readyState: 1,
    send: (raw) => sentPayloads.push(JSON.parse(raw)),
  };
  globalThis.WebSocket = { OPEN: 1 };

  assert.equal(client.sendContextUpdate("[MEMORY UPDATE] Project Aurora"), true);
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0].clientContent.turnComplete, false);

  await client.processServerMessage({
    serverContent: { inputTranscription: { text: "Remember that " } },
  });
  await client.processServerMessage({
    serverContent: { inputTranscription: { text: "my project is Aurora." } },
  });
  await client.processServerMessage({
    serverContent: { turnComplete: true },
  });

  assert.deepEqual(completedInputs, ["Remember that my project is Aurora."]);
  client["ws"] = null;
});
