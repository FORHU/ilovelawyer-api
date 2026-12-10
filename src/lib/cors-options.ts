import type { CorsOptions } from "cors";

/** The API's CORS for the lawyer and client web origins. Retry-After is exposed so a web app can
 * read when to retry a 503 MULTIPART_RETRYABLE upload completion (issue #845); a browser hides any
 * response header that isn't CORS-safelisted or listed here. */
export function apiCorsOptions(origins: string[]): CorsOptions {
  return { origin: origins, credentials: true, exposedHeaders: ["Retry-After"] };
}
