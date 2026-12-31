/** Legal Terminal pane generations ask Chat Wonder for the reasoning extra only: they discard the
 * timeline and decision records, and each extra is one more model call they wait on after __END__.
 * Lawyer chat (no `trace` run, only traceTurnId) keeps every extra. */
import { expect } from "chai";
import { describe, it } from "mocha";
import { paneExtras } from "../src/utils/chatWonder";

describe("Chat Wonder: pane extras", () => {
  it("asks a traced pane generation for the reasoning only", () => {
    expect(paneExtras({ trace: { source: "redTeam" } })).to.deep.equal(["reasoning"]);
  });

  it("sends nothing (all extras) for a call with no trace run, such as lawyer chat", () => {
    expect(paneExtras({})).to.equal(undefined);
    expect(paneExtras(undefined)).to.equal(undefined);
  });

  it("lets a caller name its extras", () => {
    expect(paneExtras({ trace: { source: "x" }, extras: [] })).to.deep.equal([]);
    expect(paneExtras({ extras: ["decisions"] })).to.deep.equal(["decisions"]);
  });
});
