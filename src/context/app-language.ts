import { AsyncLocalStorage } from "async_hooks";
import type { NextFunction, Request, Response } from "express";
import type { PlanLanguage } from "../utils/client-questions-plan";

/** The language chosen in the app (its language toggle), sent as X-App-Language on every client API
 * call and, since #963, on the lawyer app's case routes too. Kept for the length of the request, so a run the request starts (a refresh, or
 * an automatic one after a message) can write its output in it without every caller passing it on. */
export const APP_LANGUAGE_HEADER = "x-app-language";

const appLanguageContext = new AsyncLocalStorage<PlanLanguage>();

/** "en", "ko" or "tl" (a region such as "en-GB" counts); anything else is no choice at all. */
export function parseAppLanguage(value: unknown): PlanLanguage | undefined {
  const code = (Array.isArray(value) ? value[0] : value);
  if (typeof code !== "string") return undefined;
  const base = code.trim().toLowerCase().split(/[-_]/)[0];
  return base === "en" || base === "ko" || base === "tl" ? base : undefined;
}

/** The app language of the request being served, when it sent one. */
export function currentAppLanguage(): PlanLanguage | undefined {
  return appLanguageContext.getStore();
}

/** Runs `fn` with `language` as the app language, as a request that sent it would. A queued job
 * carries the language of the request that queued it, so the worker writes in it too (#963). */
export function runWithAppLanguage<T>(language: PlanLanguage | undefined, fn: () => T): T {
  return language ? appLanguageContext.run(language, fn) : fn();
}

export function withAppLanguage(req: Request, _res: Response, next: NextFunction): void {
  const language = parseAppLanguage(req.headers[APP_LANGUAGE_HEADER]);
  if (language) appLanguageContext.run(language, next);
  else next();
}
