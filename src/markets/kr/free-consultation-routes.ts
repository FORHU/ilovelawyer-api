// Limit plan-independent access to the named consultation and conflict-check flow.
// Other subroutes, including AI top-ups, still pass through the standard plan gate.
const read = /^\/api(?:\/v1)?\/client-requests(?:\/[0-9a-f-]{36}(?:\/parties)?)?$/i;
const write = /^\/api(?:\/v1)?\/client-requests\/[0-9a-f-]{36}\/(?:claim|pass|approve|release)$/i;

export function isFreeConsultationRoute(method: string, path: string): boolean {
  return (method === "GET" && read.test(path)) || (method === "POST" && write.test(path));
}
