import { execFile } from "node:child_process";
import { join } from "node:path";

let active = 0;

/** Optional Windows OCR. Input stays in process memory; only recognized lines return. */
export async function readLocalProofImage(
  bytes: Buffer,
  kind: "pdf" | "image",
): Promise<string> {
  if (
    process.platform !== "win32" ||
    bytes.length > 12 * 1024 * 1024 ||
    active >= 2
  )
    return "";
  active++;
  try {
    return await new Promise<string>((resolve) => {
      const child = execFile(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-File",
          join(__dirname, "local-proof-ocr.ps1"),
          kind,
        ],
        {
          windowsHide: true,
          timeout: 12000,
          maxBuffer: 256 * 1024,
          encoding: "utf8",
        },
        (error, stdout) => resolve(error ? "" : stdout),
      );
      child.stdin?.on("error", () => {});
      child.stdin?.end(bytes);
    });
  } finally {
    active--;
  }
}
