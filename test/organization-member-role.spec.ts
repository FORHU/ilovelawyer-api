/** Who may change a member's role: an ADMIN manages MANAGERs and MEMBERs, and only an OWNER
 * changes an ADMIN's or an OWNER's role, the same line removeMember draws. Against the database. */
import { expect } from "chai";
import crypto from "crypto";
import { describe, it, after } from "mocha";
import prisma from "../src/lib/prisma";
import OrganizationSvc from "../src/services/organization.service";
import OrganizationMemberRepo from "../src/repositories/organization-member.repository";

describe("Changing a member's role", () => {
  const userIds: string[] = [];
  const makeUser = async () => {
    const id = crypto.randomUUID();
    await prisma.user.create({ data: { id, email: `role-${id}@example.com`, username: `role-${id}` } });
    userIds.push(id);
    return id;
  };
  const roleOf = async (organizationId: string, userId: string) => (await OrganizationMemberRepo.find(organizationId, userId))?.role;
  const firm = async () => {
    const owner = await makeUser();
    const coOwner = await makeUser();
    const admin = await makeUser();
    const otherAdmin = await makeUser();
    const member = await makeUser();
    const org = await OrganizationSvc.create(owner, "Role Firm", undefined, "UK");
    await OrganizationMemberRepo.add(org.id, coOwner, "OWNER");
    await OrganizationMemberRepo.add(org.id, admin, "ADMIN");
    await OrganizationMemberRepo.add(org.id, otherAdmin, "ADMIN");
    await OrganizationMemberRepo.add(org.id, member, "MEMBER");
    return { org, owner, coOwner, admin, otherAdmin, member };
  };

  after(async () => {
    await prisma.organizationMember.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.organization.deleteMany({ where: { createdById: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it("refuses an admin who demotes an owner, and leaves the owner as they were", async () => {
    const { org, coOwner, admin } = await firm();
    const err = await OrganizationSvc.changeMemberRole(org.id, "ADMIN", coOwner, "MEMBER", admin).catch((e) => e);
    expect(err.statusCode).to.equal(403);
    expect(await roleOf(org.id, coOwner)).to.equal("OWNER");
  });

  it("refuses an admin who changes another admin's role", async () => {
    const { org, admin, otherAdmin } = await firm();
    const err = await OrganizationSvc.changeMemberRole(org.id, "ADMIN", otherAdmin, "MEMBER", admin).catch((e) => e);
    expect(err.statusCode).to.equal(403);
    expect(await roleOf(org.id, otherAdmin)).to.equal("ADMIN");
  });

  it("still lets an admin change a member's role", async () => {
    const { org, admin, member } = await firm();
    await OrganizationSvc.changeMemberRole(org.id, "ADMIN", member, "MANAGER", admin);
    expect(await roleOf(org.id, member)).to.equal("MANAGER");
  });

  it("still lets an owner demote another owner and an admin", async () => {
    const { org, owner, coOwner, admin } = await firm();
    await OrganizationSvc.changeMemberRole(org.id, "OWNER", coOwner, "ADMIN", owner);
    await OrganizationSvc.changeMemberRole(org.id, "OWNER", admin, "MEMBER", owner);
    expect(await roleOf(org.id, coOwner)).to.equal("ADMIN");
    expect(await roleOf(org.id, admin)).to.equal("MEMBER");
  });
});
