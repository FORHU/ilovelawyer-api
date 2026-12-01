import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";
import { once } from "node:events";
import { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import * as config from "../src/config";
import { resolveLawyerTierPin, runLawyerTierAction } from "../src/lib/lawyer-tier-action";
import TierModelBudgetSvc from "../src/services/tier-model-budget.service";
import { streamChatWonderMessage } from "../src/utils/chatWonder";

describe("lawyer tier action dispatch", () => {
  const input = { userId: "lawyer", actionId: "turn", tenantCode: "PH", feature: "chat" };
  const pin = { actionId: "turn", model: "example", tenant: "PH" as const, header: "test-claim" };
  const { open, close } = TierModelBudgetSvc;
  let opens = 0;
  let closed: string[];

  beforeEach(() => {
    closed = [];
    opens = 0;
    TierModelBudgetSvc.open = async action => {
      expect(action).to.deep.equal(input);
      opens++;
      return pin;
    };
    TierModelBudgetSvc.close = async id => { closed.push(id); };
  });
  afterEach(() => { Object.assign(TierModelBudgetSvc, { open, close }); });

  it("opens one reservation across concurrent passes, closes it on error, and isolates background work", async () => {
    expect(await resolveLawyerTierPin("PH")).to.equal(null);
    const error = new Error("provider unavailable");
    const result = await runLawyerTierAction(input, async () => {
      expect(await Promise.all([resolveLawyerTierPin("PH"), resolveLawyerTierPin("PH")])).to.deep.equal([pin, pin]);
      throw error;
    }).catch(reason => reason);
    expect(result).to.equal(error);
    expect(opens).to.equal(1);
    expect(closed).to.deep.equal(["turn"]);
    expect(await resolveLawyerTierPin("PH")).to.equal(null);
  });

  it("withholds the question from an older WebSocket runtime", async () => {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await once(server, "listening");
    const oldUrl = config.CHAT_WONDER_WS_URL;
    const messages: string[] = [];
    const claims: (string | string[] | undefined)[] = [];
    try {
      Object.assign(config, { CHAT_WONDER_WS_URL: `ws://127.0.0.1:${(server.address() as AddressInfo).port}` });
      server.on("connection", (socket, request) => {
        claims.push(request.headers["x-routing-tier"]);
        socket.on("message", frame => messages.push(frame.toString()));
      });
      const error = await runLawyerTierAction(input, () =>
        streamChatWonderMessage("session", "private question", () => {}, undefined, undefined, undefined, "PH"),
      ).catch(reason => reason);
      expect(error).to.be.instanceOf(Error);
      expect(error.message).to.contain("could not confirm");
    } finally {
      Object.assign(config, { CHAT_WONDER_WS_URL: oldUrl });
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    expect(claims).to.deep.equal([pin.header]);
    expect(messages).to.deep.equal([]);
    expect(closed).to.deep.equal(["turn"]);
  });
});
