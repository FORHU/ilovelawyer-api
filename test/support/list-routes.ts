import type { Router } from "express";

export interface RouteEntry {
  method: string;
  path: string;
}

/** Express 4 keeps a mounted router's prefix only as a regexp — "/auth" is stored as
 * ^\/auth\/?(?=\/|$). Use the layer's ordered keys for named path parameters. */
function mountPath(regexp: RegExp, keys: { name: string }[]): string {
  let source = regexp.source;
  if (source.startsWith("^")) source = source.slice(1);
  const tail = "\\/?(?=\\/|$)";
  if (source.endsWith(tail)) source = source.slice(0, -tail.length);
  let path = source.split("\\/").join("/");
  for (const key of keys) path = path.replace("(?:/([^/]+?))", `/:${key.name}`);
  return path;
}

/** Every route reachable through `router`, with Express's own :param names. */
export function listRoutes(router: Router, prefix = ""): RouteEntry[] {
  const out: RouteEntry[] = [];
  for (const layer of (router as any).stack) {
    if (layer.route) {
      const paths: string[] = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const method of Object.keys(layer.route.methods)) {
        for (const path of paths) out.push({ method: method.toUpperCase(), path: `${prefix}${path}` });
      }
    } else if (layer.name === "router" && layer.handle?.stack) {
      out.push(...listRoutes(layer.handle, `${prefix}${mountPath(layer.regexp, layer.keys)}`));
    }
  }
  return out;
}
