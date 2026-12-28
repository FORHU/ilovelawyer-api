/** AWS Transcribe's diarization (ShowSpeakerLabels: true) always returns a speaker_labels
 * .segments array, even for a solo recording — every segment just gets tagged "spk_0". Before
 * this fix, fetchTranscriptText tagged every paragraph/pause split with "[TS:...] [Speaker N]:"
 * regardless of how many distinct speakers were actually detected, so a single-speaker
 * recording rendered as a multi-turn conversation transcript. Only a transcript with more than
 * one distinct speaker label should get that tagged format now.
 *
 * No AWS/network: axios.get is monkeypatched to return a synthetic Transcribe result JSON,
 * same pattern as message-persistence-durability.spec.ts's sqs monkeypatching.
 */
import { expect } from "chai";
import { describe, it, afterEach } from "mocha";
import axios from "axios";
import { fetchTranscript, fetchTranscriptText, timedTranscriptFrom } from "../src/services/transcription.service";

function mockAxiosGet(data: unknown) {
  (axios as any).get = async () => ({ data });
}

describe("fetchTranscriptText — single vs. multi speaker formatting", () => {
  const originalGet = axios.get;
  afterEach(() => {
    axios.get = originalGet;
  });

  it("omits speaker/timestamp tags when only one speaker is detected, even across a pause split", async () => {
    // Two words five seconds apart (> the 2s pause threshold) forces a paragraph split
    // mid-transcript — the bug reproduced specifically at a split, not just on a single buffer.
    mockAxiosGet({
      results: {
        transcripts: [{ transcript: "Hello. World." }],
        items: [
          { type: "pronunciation", start_time: "0.00", end_time: "0.50", alternatives: [{ content: "Hello" }] },
          { type: "punctuation", alternatives: [{ content: "." }] },
          { type: "pronunciation", start_time: "5.00", end_time: "5.50", alternatives: [{ content: "World" }] },
          { type: "punctuation", alternatives: [{ content: "." }] },
        ],
        speaker_labels: {
          segments: [
            { start_time: "0.00", end_time: "0.50", speaker_label: "spk_0", items: [{ start_time: "0.00" }] },
            { start_time: "5.00", end_time: "5.50", speaker_label: "spk_0", items: [{ start_time: "5.00" }] },
          ],
        },
      },
    });

    const result = await fetchTranscriptText("https://example.com/fake-transcript.json");

    expect(result).to.not.match(/\[Speaker/);
    expect(result).to.not.match(/\[TS:/);
    expect(result).to.include("Hello");
    expect(result).to.include("World");
  });

  it("keeps the tagged conversational format when more than one speaker is detected", async () => {
    mockAxiosGet({
      results: {
        transcripts: [{ transcript: "Hello. World." }],
        items: [
          { type: "pronunciation", start_time: "0.00", end_time: "0.50", alternatives: [{ content: "Hello" }] },
          { type: "punctuation", alternatives: [{ content: "." }] },
          { type: "pronunciation", start_time: "1.00", end_time: "1.50", alternatives: [{ content: "World" }] },
          { type: "punctuation", alternatives: [{ content: "." }] },
        ],
        speaker_labels: {
          segments: [
            { start_time: "0.00", end_time: "0.50", speaker_label: "spk_0", items: [{ start_time: "0.00" }] },
            { start_time: "1.00", end_time: "1.50", speaker_label: "spk_1", items: [{ start_time: "1.00" }] },
          ],
        },
      },
    });

    const result = await fetchTranscriptText("https://example.com/fake-transcript.json");

    expect(result).to.include("[Speaker 0]:");
    expect(result).to.include("[Speaker 1]:");
  });

  it("falls back to the plain transcript when there is no diarization data at all", async () => {
    mockAxiosGet({ results: { transcripts: [{ transcript: "Just plain text." }] } });

    const result = await fetchTranscriptText("https://example.com/fake-transcript.json");

    expect(result).to.equal("Just plain text.");
  });
});

describe("timedTranscriptFrom: a time on every line, for the video analysis backup", () => {
  const word = (start: number, content: string) => ({ type: "pronunciation", start_time: String(start), end_time: String(start + 0.4), alternatives: [{ content }] });
  const dot = { type: "punctuation", alternatives: [{ content: "." }] };

  it("gives one line per sentence, with its start and its speaker when there are two or more", () => {
    const results = {
      items: [word(236, "Stop"), word(236.5, "the"), word(237, "car"), dot, word(238, "Why"), dot, word(300, "Okay"), dot],
      speaker_labels: {
        segments: [
          { start_time: "236", end_time: "237.4", speaker_label: "spk_1", items: [{ start_time: "236" }, { start_time: "236.5" }, { start_time: "237" }] },
          { start_time: "238", end_time: "238.4", speaker_label: "spk_0", items: [{ start_time: "238" }] },
          { start_time: "300", end_time: "300.4", speaker_label: "spk_1", items: [{ start_time: "300" }] },
        ],
      },
    };
    expect(timedTranscriptFrom(results)).to.equal("[00:03:56] Speaker 1: Stop the car.\n[00:03:58] Speaker 0: Why.\n[00:05:00] Speaker 1: Okay.");
  });

  it("leaves the speaker out for one speaker, and starts a new line at a long pause", () => {
    const results = { items: [word(1, "hello"), word(1.5, "there"), word(5, "again")] };
    expect(timedTranscriptFrom(results)).to.equal("[00:00:01] Hello there\n[00:00:05] Again");
  });

  it("is empty without word times", () => {
    expect(timedTranscriptFrom({})).to.equal("");
  });

  it("comes with the app's own transcript from a finished job", async () => {
    const originalGet = axios.get;
    (axios as any).get = async () => ({ data: { results: { transcripts: [{ transcript: "Hi." }], items: [word(2, "Hi"), dot] } } });
    try {
      expect(await fetchTranscript("https://example.com/t.json")).to.deep.equal({ text: "Hi.", timed: "[00:00:02] Hi." });
    } finally {
      axios.get = originalGet;
    }
  });
});
