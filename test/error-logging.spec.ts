/** "Request failed" lines say what failed and where — the error's class, its code, the table or
 * column a Prisma error names, the line it was thrown at, and the route — without the error's
 * message, which can quote client content. */
import { expect } from "chai";
import { describe, it } from "mocha";
import { Prisma } from "@prisma/client";
import type { Request } from "express";
import { errorMetadata, metadataOnly } from "../src/utils/logger";
import { requestRoute } from "../src/middleware/error-handler.middleware";
import { isMissingSchema } from "../src/repositories/chat.repository";

const missingTable = () =>
  new Prisma.PrismaClientKnownRequestError("The table `public.MessageProposedEdit` does not exist in the current database. secret-value", {
    code: "P2021",
    clientVersion: "test",
    meta: { table: "public.MessageProposedEdit" },
  });

describe("error logging", () => {
  it("keeps a Prisma error's class, code and table, and where it was thrown, but not its message", () => {
    const meta = errorMetadata(missingTable());
    expect(meta).to.include({ type: "error", name: "PrismaClientKnownRequestError", code: "P2021", table: "public.MessageProposedEdit" });
    expect(meta.at).to.be.a("string");
    const line = JSON.stringify(metadataOnly().transform({ level: "error", message: "Request failed", err: missingTable() }));
    expect(line).to.include("P2021").and.include("MessageProposedEdit").and.not.include("secret-value");
  });

  it("names a plain error's class and the file and line it came from", () => {
    const meta = errorMetadata(new TypeError("client said something private"));
    expect(meta.name).to.equal("TypeError");
    expect(String(meta.at)).to.match(/error-logging\.spec\.ts:\d+/);
    expect(JSON.stringify(meta)).not.to.include("private");
  });

  it("names the route a request matched, or its path without ids or query", () => {
    const matched = { method: "GET", baseUrl: "/api/chat", route: { path: "/consultations/:id/messages" }, originalUrl: "/api/chat/consultations/x/messages" };
    expect(requestRoute(matched as unknown as Request)).to.deep.equal({ method: "GET", route: "/api/chat/consultations/:id/messages" });
    const unmatched = { method: "POST", originalUrl: "/api/cases/3f2b1c9e-1d2a-4b3c-9d8e-112233445566/notes?q=secret" };
    expect(requestRoute(unmatched as unknown as Request)).to.deep.equal({ method: "POST", route: "/api/cases/:id/notes" });
  });

  it("knows a missing table or column from any other database error", () => {
    expect(isMissingSchema(missingTable())).to.equal(true);
    expect(isMissingSchema(new Prisma.PrismaClientKnownRequestError("x", { code: "P2002", clientVersion: "test" }))).to.equal(false);
    expect(isMissingSchema(new Error("x"))).to.equal(false);
  });
});
