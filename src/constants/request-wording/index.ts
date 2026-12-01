import { UK_WORDING } from "./uk";
import { PH_WORDING } from "./ph";
import { KR_WORDING } from "./kr";
import type { RequestWording } from "./types";

export { fill } from "./types";
export type { RequestWording } from "./types";

/** The wording for a site: KR's Korean, PH's, else the UK's (the default, as everywhere else). */
export function wordingFor(site: string | null | undefined): RequestWording {
  if (site === "KR") return KR_WORDING;
  if (site === "PH") return PH_WORDING;
  return UK_WORDING;
}
