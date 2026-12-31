import { expect } from "chai";
import { redis } from "../src/lib/redis";
import { bumpCaseSnapshot, cachedForViewer, snapshotWriteMiddleware } from "../src/utils/case-snapshot-cache";

// An in-memory stand-in for lib/redis, so the cache can be checked without a Redis server.
const store = new Map<string, unknown>();
const restore: (() => void)[] = [];
function stub(key: keyof typeof redis, value: unknown) {
  const target = redis as unknown as Record<string, unknown>;
  const original = target[key as string];
  restore.push(() => { target[key as string] = original; });
  target[key as string] = value;
}

beforeEach(() => {
  store.clear();
  stub("get", async (k: string) => (store.has(k) ? store.get(k) : null));
  stub("set", async (k: string, v: unknown) => { store.set(k, JSON.parse(JSON.stringify(v))); });
  stub("incr", async (k: string) => { const n = ((store.get(k) as number) ?? 0) + 1; store.set(k, n); return n; });
});
afterEach(() => { while (restore.length) restore.pop()!(); });

const CASE = "768b7f9f-c441-4cfc-a9df-a3ddbc1a5c14";

describe("case snapshot cache", () => {
  it("serves the second read from the cache, as JSON", async () => {
    let builds = 0;
    const build = async () => { builds += 1; return { at: new Date("2026-12-30T00:00:00Z"), n: builds }; };
    const first = await cachedForViewer("terminal", CASE, "u1", null, build);
    await new Promise((r) => setImmediate(r));
    const second = await cachedForViewer("terminal", CASE, "u1", null, build);
    expect(builds).to.equal(1);
    expect(second).to.deep.equal(first);
    expect(first.at).to.equal("2026-12-30T00:00:00.000Z");
  });

  it("rebuilds after the case changes, and keeps viewers and scopes apart", async () => {
    let builds = 0;
    const build = async () => ({ n: ++builds });
    await cachedForViewer("terminal", CASE, "u1", null, build);
    await new Promise((r) => setImmediate(r));
    await cachedForViewer("terminal", CASE, "u2", null, build);
    await cachedForViewer("terminal", CASE, "u1", { organizationId: "o1" }, build);
    expect(builds).to.equal(3);
    await bumpCaseSnapshot(CASE);
    await cachedForViewer("terminal", CASE, "u1", null, build);
    expect(builds).to.equal(4);
  });

  it("leaves a value uncached when told to", async () => {
    let builds = 0;
    const build = async () => ({ hasSharedOutlooks: true, n: ++builds });
    const skip = (v: { hasSharedOutlooks: boolean }) => v.hasSharedOutlooks;
    await cachedForViewer("terminal", CASE, "u1", null, build, skip);
    await new Promise((r) => setImmediate(r));
    await cachedForViewer("terminal", CASE, "u1", null, build, skip);
    expect(builds).to.equal(2);
  });

  it("drops the writer's cached copies on a successful write", async () => {
    let builds = 0;
    const build = async () => ({ n: ++builds });
    await cachedForViewer("terminal", CASE, "u1", null, build);
    await new Promise((r) => setImmediate(r));

    let endedWith: unknown[] | null = null;
    const res: any = { statusCode: 200, end: (...args: unknown[]) => { endedWith = args; return res; } };
    const req: any = { method: "POST", originalUrl: `/api/my-cases/${CASE}/risks`, user: { userId: "u1" } };
    snapshotWriteMiddleware(req, res, () => undefined);
    res.end("ok");
    expect(endedWith).to.deep.equal(["ok"]);
    await new Promise((r) => setImmediate(r));
    expect(store.get(`snapshot:case-ver:${CASE}`)).to.equal(1);
    expect(store.get("snapshot:user-ver:u1")).to.equal(1);

    await cachedForViewer("terminal", CASE, "u1", null, build);
    expect(builds).to.equal(2);
  });

  it("leaves reads and failed writes alone", async () => {
    for (const [method, status] of [["GET", 200], ["POST", 403]] as const) {
      let ended = false;
      const res: any = { statusCode: status, end: () => { ended = true; return res; } };
      snapshotWriteMiddleware({ method, originalUrl: `/api/my-cases/${CASE}`, user: { userId: "u1" } } as any, res, () => undefined);
      res.end();
      expect(ended).to.equal(true);
    }
    expect(store.size).to.equal(0);
  });
});
