import { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import type { ProposedEdit, ProposedEditStatus } from "../types/proposed-edit";

export default class MessageProposedEditRepo {
  static async create(messageId: string, caseId: string, payload: ProposedEdit) {
    return prisma.messageProposedEdit.create({
      data: { messageId, caseId, payload: payload as unknown as Prisma.InputJsonValue },
    });
  }

  static async findByMessage(messageId: string) {
    return prisma.messageProposedEdit.findUnique({ where: { messageId } });
  }

  /** Moves the proposal from `from` to `to` only if it is still at `from`, so two clicks (or two
   * people) can't both apply or undo it. True when this call made the move. */
  static async claim(messageId: string, from: ProposedEditStatus, to: ProposedEditStatus): Promise<boolean> {
    const { count } = await prisma.messageProposedEdit.updateMany({ where: { messageId, status: from }, data: { status: to } });
    return count === 1;
  }

  static async settle(messageId: string, status: ProposedEditStatus, payload: ProposedEdit) {
    return prisma.messageProposedEdit.update({
      where: { messageId },
      data: { status, payload: payload as unknown as Prisma.InputJsonValue },
    });
  }
}
