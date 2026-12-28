import Joi from "joi";
import prisma from "../lib/prisma";

/**
 * The kinds of push notification a client can turn on or off for their phones. The bell row is
 * written either way: these only decide whether a phone is told.
 * - lawyer: a lawyer's answer to a request, a request closing, a refund, a lawyer joining
 * - story: the client's story has been read (STORY_READY)
 * - evidence: files the client added have been read (EVIDENCE_READY); off until the client turns
 *   it on, because it is the noisiest (decided 17 Dec 2026)
 * - account: account notices, such as an account being restored (SYSTEM)
 */
export const PUSH_KINDS = ["lawyer", "story", "evidence", "account"] as const;
export type PushKind = (typeof PUSH_KINDS)[number];
export type PushPreferences = Record<PushKind, boolean>;

const DEFAULTS: PushPreferences = { lawyer: true, story: true, evidence: false, account: true };

export function pushKindOf(type: string): PushKind {
  switch (type) {
    case "STORY_READY":
      return "story";
    case "EVIDENCE_READY":
      return "evidence";
    case "SYSTEM":
      return "account";
    default:
      return "lawyer";
  }
}

/** The stored choices over the defaults; anything that isn't a boolean for a known kind is ignored. */
export function readPushPreferences(stored: unknown): PushPreferences {
  const saved = stored && typeof stored === "object" && !Array.isArray(stored) ? (stored as Record<string, unknown>) : {};
  const out = { ...DEFAULTS };
  for (const kind of PUSH_KINDS) {
    if (typeof saved[kind] === "boolean") out[kind] = saved[kind] as boolean;
  }
  return out;
}

export const pushPreferencesSchema = Joi.object(Object.fromEntries(PUSH_KINDS.map((k) => [k, Joi.boolean()])))
  .min(1)
  .required();

export default class PushPrefs {
  static async get(userId: string): Promise<PushPreferences> {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { pushPreferences: true } });
    return readPushPreferences(user?.pushPreferences);
  }

  /** Saves the kinds named in [changes]; the others keep their current value. */
  static async save(userId: string, changes: Partial<PushPreferences>): Promise<PushPreferences> {
    const next = { ...(await PushPrefs.get(userId)), ...changes };
    await prisma.user.update({ where: { id: userId }, data: { pushPreferences: next } });
    return next;
  }

  static async allows(userId: string, type: string): Promise<boolean> {
    return (await PushPrefs.get(userId))[pushKindOf(type)];
  }
}
