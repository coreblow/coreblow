import { describe, expect, it } from "vitest";
import {
  convertPcmToMulaw8k,
  mulawToPcm,
  pcmToMulaw,
  resamplePcm,
  resamplePcmTo8k,
} from "./audio-codec.js";

function makeSinePcm(
  sampleRate: number,
  frequencyHz: number,
  durationSeconds: number,
  amplitude = 12_000,
): Buffer {
  const samples = Math.floor(sampleRate * durationSeconds);
  const output = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    const value = Math.round(Math.sin((2 * Math.PI * frequencyHz * i) / sampleRate) * amplitude);
    output.writeInt16LE(value, i * 2);
  }
  return output;
}

function rmsPcm(buffer: Buffer): number {
  const samples = Math.floor(buffer.length / 2);
  if (samples === 0) {
    return 0;
  }
  let sum = 0;
  for (let i = 0; i < samples; i += 1) {
    const sample = buffer.readInt16LE(i * 2);
    sum += sample * sample;
  }
  return Math.sqrt(sum / samples);
}

describe("talk audio-codec", () => {
  it("returns identical buffer when input and output sample rates match", () => {
    const pcm = makeSinePcm(16_000, 1_000, 0.1);
    expect(resamplePcm(pcm, 16_000, 16_000)).toBe(pcm);
  });

  it("resamples 48kHz PCM down to 8kHz while preserving speech-band energy", () => {
    const input = makeSinePcm(48_000, 1_000, 0.5);
    const output = resamplePcmTo8k(input, 48_000);
    expect(output.length).toBe(8_000);
    expect(rmsPcm(output)).toBeGreaterThan(7_500);
  });

  it("round-trips 16-bit PCM through G.711 mu-law", () => {
    const input = makeSinePcm(8_000, 1_000, 0.2, 8_000);
    const mulaw = pcmToMulaw(input);
    expect(mulaw.length).toBe(input.length / 2);

    const decoded = mulawToPcm(mulaw);
    expect(decoded.length).toBe(input.length);
    expect(rmsPcm(decoded)).toBeGreaterThan(5_000);
  });

  it("converts 24kHz PCM directly to 8kHz mu-law", () => {
    const input = makeSinePcm(24_000, 1_000, 0.5);
    const mulaw = convertPcmToMulaw8k(input, 24_000);
    expect(mulaw.length).toBe(4_000);
  });
});
