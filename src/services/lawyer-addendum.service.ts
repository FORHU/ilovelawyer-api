import prisma from "../lib/prisma";
import { publishedLawyerAddendum, type LawyerAddendum } from "../markets/kr/lawyer-addendum";
import HttpError from "../utils/http-error";

export default class LawyerAddendumSvc {
  static document(): LawyerAddendum | null { return publishedLawyerAddendum; }

  static async status(userId: string) {
    const doc = this.document();
    if (!doc) return { required: false, version: null, acceptedAt: null };
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, tenant: { select: { code: true } } } });
    if (user?.role !== "LAWYER" || user.tenant?.code !== "KR") return { required: false, version: null, acceptedAt: null };
    const accepted = await prisma.lawyerAddendumAcceptance.findUnique({ where: { userId_version: { userId, version: doc.version } } });
    return { required: !accepted, version: doc.version, acceptedAt: accepted?.acceptedAt ?? null };
  }

  static async assertAccepted(userId: string) {
    if ((await this.status(userId)).required) throw new HttpError("Review the Korean lawyer processing agreement first.", 403, "LAWYER_ADDENDUM_REQUIRED");
  }

  static async accept(userId: string, version: unknown) {
    const status = await this.status(userId);
    if (!status.version || version !== status.version) throw new HttpError("The displayed agreement is unavailable or has changed.", 409, "ADDENDUM_VERSION_CHANGED");
    const accepted = await prisma.lawyerAddendumAcceptance.upsert({
      where: { userId_version: { userId, version: status.version } }, create: { userId, version: status.version }, update: {},
    });
    return { required: false, version: accepted.version, acceptedAt: accepted.acceptedAt };
  }
}
