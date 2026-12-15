const TIME_ZONES: Record<string, string> = { UK: "Europe/London", PH: "Asia/Manila", KR: "Asia/Seoul" };

export function timeZoneOf(site = "UK"): string {
  return TIME_ZONES[site] ?? TIME_ZONES.UK!;
}

export function siteDay(at: Date, site = "UK"): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timeZoneOf(site), year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}
