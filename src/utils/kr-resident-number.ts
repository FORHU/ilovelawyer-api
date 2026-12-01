import logger from "./logger";

/** Mask the serial portion only when the six-digit prefix represents a real birth date. */
export function maskResidentNumbers(text: string, tenantCode: string | null | undefined): string {
  if (tenantCode !== "KR") return text;
  let count = 0;
  const masked = text.replace(/(?<!\d)(\d{2})(\d{2})(\d{2})(-?)([1-8])\d{6}(?!\d)/g, (match, yy, mm, dd, hyphen, group) => {
    const year = ("3478".includes(group) ? 2000 : 1900) + Number(yy);
    const date = new Date(Date.UTC(year, Number(mm) - 1, Number(dd)));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== Number(mm) - 1 || date.getUTCDate() !== Number(dd)) return match;
    count++;
    return `${yy}${mm}${dd}${hyphen}*******`;
  });
  if (count) logger.info("Korean resident numbers masked", { count });
  return masked;
}
