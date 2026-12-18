import prisma from "../lib/prisma";

export interface PushDeviceInput {
  installationId: string;
  token: string;
  userId: string;
  tenantCode: string;
  platform: "ANDROID" | "IOS";
  locale?: string | null;
  appVersion?: string | null;
}

export default class PushDeviceRepo {
  /** The app's installation, now for this client. Taking over a row from another account (a shared
   * phone) or a token another row still holds (app data cleared, so a new installationId with the
   * old token) leaves exactly one row with this token. */
  static async register(input: PushDeviceInput) {
    const { installationId, ...fields } = input;
    return prisma.$transaction(async (tx) => {
      await tx.pushDevice.deleteMany({ where: { token: input.token, installationId: { not: installationId } } });
      return tx.pushDevice.upsert({
        where: { installationId },
        create: { installationId, ...fields },
        update: { ...fields, lastSeenAt: new Date() },
      });
    });
  }

  /** Only the caller's own row: another account's installation is none of their business. */
  static async remove(installationId: string, userId: string) {
    return prisma.pushDevice.deleteMany({ where: { installationId, userId } });
  }

  static async forUser(userId: string) {
    return prisma.pushDevice.findMany({ where: { userId }, orderBy: { lastSeenAt: "desc" } });
  }

  static async removeTokens(tokens: string[]) {
    if (!tokens.length) return { count: 0 };
    return prisma.pushDevice.deleteMany({ where: { token: { in: tokens } } });
  }
}
