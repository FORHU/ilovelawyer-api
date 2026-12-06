import { execFile } from "node:child_process";
import { join } from "node:path";
import type { LanguageCode } from "@aws-sdk/client-transcribe-streaming";
import type { StreamTranscriber } from "../services/live-dictation.service";
import HttpError from "./http-error";

// Used only by the Windows development server. PCM and text stay in memory.
function invoke(args: string[], input?: Buffer, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", join(__dirname, "local-dictation.ps1"), ...args],
      { windowsHide: true, timeout: 15000, maxBuffer: 64 * 1024, signal, encoding: "utf8" },
      (error, output) => error ? reject(new HttpError("The local speech recognizer could not run. Try again, or type instead.", 503, "DICTATION_PROVIDER_UNAVAILABLE")) : resolve(output.trim()));
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

let languages: string[] | undefined;
export async function localSpeechLanguage(requested: LanguageCode): Promise<LanguageCode> {
  languages ??= (await invoke(["list"])).split(/\s+/).filter(Boolean);
  const match = languages.find(language => language === requested) ?? languages.find(language => language.split("-")[0] === requested.split("-")[0]);
  if (!match) throw new HttpError("On-device speech recognition is unavailable for this language. You can type instead.", 503, "DICTATION_LANGUAGE_UNAVAILABLE");
  return match as LanguageCode;
}

// Release complete phrases at a pause so the UI can display words before Stop. The normal
// session already caps the total PCM bytes and recording duration. Never write audio to disk.
export const localStreamTranscriber: StreamTranscriber = async function* ({ languageCode, sampleRate, audio, signal }) {
  let phrase: Buffer[] = [];
  let bytes = 0;
  let quiet = 0;
  let voiced = false;
  const recognize = () => invoke([languageCode, String(sampleRate)], Buffer.concat(phrase, bytes), signal);
  for await (const chunk of audio) {
    if (signal.aborted) return;
    const pcm = Buffer.from(chunk);
    let energy = 0;
    for (let i = 0; i + 1 < pcm.length; i += 2) energy += pcm.readInt16LE(i) ** 2;
    const hasVoice = energy > 32 ** 2 * pcm.length / 2;
    if (!voiced && !hasVoice) continue;
    voiced ||= hasVoice;
    phrase.push(pcm);
    bytes += pcm.length;
    quiet = hasVoice ? 0 : quiet + pcm.length;
    if (quiet >= sampleRate * 1.4 || bytes >= sampleRate * 2 * 20) {
      const text = await recognize();
      if (text) yield { text, partial: false };
      phrase = []; bytes = 0; quiet = 0; voiced = false;
    }
  }
  if (voiced && !signal.aborted) {
    const text = await recognize();
    if (text) yield { text, partial: false };
  }
};
