/** Feature 13.2: PH ID numbers are hidden where text leaves the API for an AI model. Every call to
 * chat-wonder, OpenAI or Jev goes through a helper that masks (maskForAi). Fails if a new module
 * starts calling one of them directly, so the masking can't be skipped by accident. */
import { expect } from "chai";
import { describe, it } from "mocha";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative, sep } from "path";

const SRC = join(__dirname, "..", "src");

/** Modules allowed to reach an AI service directly, and why. */
const ALLOWED: Record<string, string> = {
  "config.ts": "defines the URLs",
  "utils/chatWonder.ts": "the chat-wonder helpers; mask with maskForAi",
  "utils/intakeChatWonder.ts": "the client intake helper; masks with maskForAi",
  "utils/embedding.ts": "the one OpenAI client; masks every input with maskForAi",
  "utils/chat-wonder-video.ts": "the video analysis endpoints; masks the whole request with maskForAiDeep",
  "services/legal-rag.service.ts": "formats law-library documents (public law), sends no case text",
  "services/trace-collector.service.ts": "reads chat-wonder's reasoning trace back, sends no case text",
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

const rel = (path: string) => relative(SRC, path).split(sep).join("/");

describe("AI calls go through the masking helpers", () => {
  it("only the allowed modules reach chat-wonder or OpenAI directly", () => {
    const offenders = sourceFiles(SRC)
      .filter((path) => /CHAT_WONDER_(API|WS|REST)_URL|new\s+OpenAI\s*\(/.test(readFileSync(path, "utf8")))
      .map(rel)
      .filter((path) => !(path in ALLOWED));
    expect(offenders, "send AI work through utils/chatWonder.ts or utils/embedding.ts").to.deep.equal([]);
  });

  it("the helpers mask what they send", () => {
    for (const path of ["utils/chatWonder.ts", "utils/intakeChatWonder.ts", "utils/embedding.ts", "utils/typesafeClient.ts", "utils/chat-wonder-video.ts"]) {
      expect(readFileSync(join(SRC, path), "utf8"), path).to.match(/maskForAi(Deep)?\(/);
    }
    expect(readFileSync(join(SRC, "services/document-chunk.service.ts"), "utf8")).to.match(/maskPersonalNumbers\(/);
  });

  it("storage keeps the real PH numbers: only KR masks there", () => {
    const krOnly = readFileSync(join(SRC, "utils/kr-resident-number.ts"), "utf8");
    expect(krOnly).to.contain('if (tenantCode !== "KR") return text;');
  });
});
