/** Event create/update validation — a bad notify email (clientEmail) is answered with a friendly
 * message and the INVALID_EMAIL code, never Joi's `"clientEmail" must be a valid email`, which
 * names an internal field. Any other validation failure keeps its own message and carries no code.
 *
 * No live Postgres: a bad body is refused before the controller reaches the service or the DB.
 */
import { expect } from "chai";
import { describe, it } from "mocha";
import type { Request, Response } from "express";
import EventCtrl from "../src/controllers/event.controller";
import HttpError from "../src/utils/http-error";
import { createEventSchema, eventValidationError } from "../src/validation/event.validation";

const FRIENDLY = "Enter a valid email address, like name@example.com.";
const DATE_TIME = "2030-01-01T10:00:00.000Z";

function req(body: unknown, params: Record<string, string> = {}) {
  return { body, params, user: { userId: "user-1" } } as unknown as Request;
}

async function refusal(run: () => Promise<unknown>): Promise<HttpError> {
  try {
    await run();
  } catch (err) {
    return err as HttpError;
  }
  throw new Error("expected the request to be refused");
}

describe("event notify-email validation", () => {
  it("answers a bad clientEmail with the friendly message and INVALID_EMAIL on create", async () => {
    const err = await refusal(() => EventCtrl.create(req({ dateTime: DATE_TIME, clientEmail: "mamamamma" }), {} as Response));
    expect(err).to.be.instanceOf(HttpError);
    expect(err.statusCode).to.equal(400);
    expect(err.code).to.equal("INVALID_EMAIL");
    expect(err.message).to.equal(FRIENDLY);
    expect(err.message).to.not.include("clientEmail");
  });

  it("does the same for the snake_case client_email", async () => {
    const err = await refusal(() => EventCtrl.create(req({ date_time: DATE_TIME, client_email: "nope" }), {} as Response));
    expect(err.code).to.equal("INVALID_EMAIL");
    expect(err.message).to.equal(FRIENDLY);
  });

  it("does the same on update by id", async () => {
    const err = await refusal(() => EventCtrl.updateById(req({ clientEmail: "a@b" }, { id: "e1" }), {} as Response));
    expect(err.statusCode).to.equal(400);
    expect(err.code).to.equal("INVALID_EMAIL");
    expect(err.message).to.equal(FRIENDLY);
  });

  it("does the same on update by Google event id", async () => {
    const err = await refusal(() =>
      EventCtrl.updateByGoogleEventId(req({ clientEmail: "a@@b.com" }, { googleEventId: "g1" }), {} as Response)
    );
    expect(err.code).to.equal("INVALID_EMAIL");
    expect(err.message).to.equal(FRIENDLY);
  });

  it("still accepts an empty clientEmail, which clears it", () => {
    const { error } = createEventSchema.validate({ dateTime: DATE_TIME, clientEmail: "" });
    expect(error).to.equal(undefined);
  });

  it("leaves other validation messages alone and gives them no code", async () => {
    const err = await refusal(() => EventCtrl.create(req({ dateTime: DATE_TIME, title: "x".repeat(51) }), {} as Response));
    expect(err.statusCode).to.equal(400);
    expect(err.code).to.equal(undefined);
    expect(err.message).to.equal("Title must be 50 characters or fewer.");
  });

  it("eventValidationError builds the same refusal from a Joi error", () => {
    const { error } = createEventSchema.validate({ dateTime: DATE_TIME, clientEmail: "mamamamma" });
    const refused = eventValidationError(error!);
    expect(refused.statusCode).to.equal(400);
    expect(refused.code).to.equal("INVALID_EMAIL");
  });
});
