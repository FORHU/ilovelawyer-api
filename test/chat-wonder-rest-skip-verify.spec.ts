/** Evidence-only REST calls (contradiction scan, case outlook) opt out of Chat Wonder's
 * verify-and-refine round and the UK forced research call with `skip_legal_verify`. */
import { expect } from "chai";
import { describe, it, before, after, beforeEach } from "mocha";
import { createServer, Server } from "node:http";
import { AddressInfo } from "net";
import * as config from "../src/config";
import { callChatWonderRest } from "../src/utils/chatWonder";

describe("Chat Wonder REST payload: skip_legal_verify", () => {
  let http: Server;
  let bodies: any[];
  const original = { CHAT_WONDER_API_URL: config.CHAT_WONDER_API_URL, CHAT_WONDER_API_KEY: config.CHAT_WONDER_API_KEY };

  before(async () => {
    http = createServer(async (request, response) => {
      let data = "";
      for await (const chunk of request) data += chunk;
      bodies.push(JSON.parse(data));
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ response: "ok" }));
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    Object.assign(config, {
      CHAT_WONDER_API_KEY: "local-rest-skip-verify-fixture",
      CHAT_WONDER_API_URL: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
    });
  });

  after(async () => {
    Object.assign(config, original);
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });

  beforeEach(() => {
    bodies = [];
  });

  it("sends skip_legal_verify only when the caller asks", async () => {
    await callChatWonderRest("evidence-only prompt", "fixture", undefined, "UK", { skipLegalVerify: true });
    await callChatWonderRest("legal question", "fixture", undefined, "UK");
    expect(bodies[0].skip_legal_verify).to.equal(true);
    expect(bodies[1]).not.to.have.property("skip_legal_verify");
  });
});
