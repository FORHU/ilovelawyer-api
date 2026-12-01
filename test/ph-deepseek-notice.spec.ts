import { strict as assert } from "node:assert";
import { describe, it } from "mocha";
import { applyDeepSeekPolicy, newDeepSeekNotice, readDeepSeekNotices } from "../src/markets/ph/deepseek-notice";

describe("PH DeepSeek advance notice", () => {
  const now = new Date("2030-02-01T10:00:00.000Z");
  const deadline = new Date("2030-02-01T15:30:00.000Z");
  const input = { audience: "lawyers", model: "deepseek-chat", contractConfirmed: true, effectiveAfter: deadline.toISOString() };
  const disabled = { clients: ["gpt-5.6-luna"], lawyers: ["gpt-5.6-luna"] };
  const enabled = { ...disabled, lawyers: [...disabled.lawyers, input.model] };
  const notice = newDeepSeekNotice(input, now);
  const confirmed = { confirmActivation: true, noticePublishedAt: notice.publishedAt };

  it("publishes a pending, dated notice for a confirmed contract and future deadline only", () => {
    assert.equal(notice.active, false);
    assert.equal(notice.publishedAt, now.toISOString());
    assert.deepEqual(readDeepSeekNotices([notice]), [notice]);
    assert.deepEqual(readDeepSeekNotices([{ ...notice, active: "true" }]), []);
    for (const change of [{ effectiveAfter: now.toISOString() }, { contractConfirmed: false }, { audience: "all" }])
      assert.throws(() => newDeepSeekNotice({ ...input, ...change }, now));
  });
  it("requires the right published pair, a passed deadline and confirmation of this revision", () => {
    assert.throws(() => applyDeepSeekPolicy(disabled, enabled, [], confirmed, deadline));
    assert.throws(() => applyDeepSeekPolicy(disabled, enabled, [notice], confirmed, now));
    assert.throws(() => applyDeepSeekPolicy(disabled, enabled, [notice], {}, deadline));
    assert.throws(() => applyDeepSeekPolicy(disabled, enabled, [notice], { ...confirmed, noticePublishedAt: "stale" }, deadline));
    assert.throws(() => applyDeepSeekPolicy(disabled, { ...disabled, clients: enabled.lawyers }, [notice], confirmed, deadline));
    assert.deepEqual(applyDeepSeekPolicy(disabled, disabled, [notice], {}, deadline), [notice]);
    assert.deepEqual(applyDeepSeekPolicy(disabled, enabled, [notice], confirmed, deadline), [{ ...notice, active: true }]);
  });
  it("withdraws an active notice when its approval is removed", () => {
    assert.deepEqual(applyDeepSeekPolicy(enabled, disabled, [{ ...notice, active: true }], {}, deadline), []);
  });
});
