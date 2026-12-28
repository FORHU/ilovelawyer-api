import { expect } from "chai";
import { describe, it } from "mocha";
import { EventEmitter } from "events";
import {
  NOTIFY_MAX_BYTES,
  VIDEO_PROGRESS_CHANNEL,
  handleNotification,
  listenConnectionString,
  listenForVideoProgress,
  notifyPayload,
} from "../src/lib/video-progress-relay";

describe("video worker: live progress through Postgres", () => {
  const payload = { documentId: "doc-1", status: "RUNNING", stage: "segments", segmentsDone: 1, segmentCount: 3 };

  it("sends the uploader and the event, and turns it back into a push for that uploader", () => {
    const pushed: any[] = [];
    handleNotification({ channel: VIDEO_PROGRESS_CHANNEL, payload: notifyPayload("user-1", payload) }, (...args: any[]) => void pushed.push(args));
    expect(pushed).to.deep.equal([["user-1", "document:video-progress", payload]]);
  });

  it("ignores other channels and anything it can't read", () => {
    const pushed: any[] = [];
    const emit = (...args: any[]) => void pushed.push(args);
    handleNotification({ channel: "other", payload: notifyPayload("user-1", payload) }, emit);
    handleNotification({ channel: VIDEO_PROGRESS_CHANNEL, payload: "not json" }, emit);
    handleNotification({ channel: VIDEO_PROGRESS_CHANNEL, payload: JSON.stringify({ payload }) }, emit);
    expect(pushed).to.deep.equal([]);
  });

  it("keeps an event under Postgres's limit by leaving a long timeline out", () => {
    const long = { ...payload, segment: { index: 1, startSec: 235, endSec: 475, timeline: "x".repeat(20_000) } };
    const body = notifyPayload("user-1", long);
    expect(Buffer.byteLength(body)).to.be.at.most(NOTIFY_MAX_BYTES);
    expect(JSON.parse(body).payload.segment).to.deep.equal({ index: 1, startSec: 235, endSec: 475, timeline: "" });
    // A short one goes whole.
    const short = { ...payload, segment: { index: 1, startSec: 235, endSec: 475, timeline: "[00:04:00] A car stops." } };
    expect(JSON.parse(notifyPayload("user-1", short)).payload).to.deep.equal(short);
  });

  it("reads sslmode the way Prisma does", () => {
    expect(listenConnectionString("postgresql://u:p@db:5432/x?sslmode=require")).to.equal("postgresql://u:p@db:5432/x?sslmode=require&uselibpqcompat=true");
    expect(listenConnectionString("postgresql://u:p@db:5432/x")).to.equal("postgresql://u:p@db:5432/x");
  });

  it("listens, and opens the connection again when it drops", async () => {
    const clients: any[] = [];
    const connect = () => {
      const c: any = new EventEmitter();
      c.queries = [];
      c.connect = async () => {};
      c.query = async (q: string) => void c.queries.push(q);
      c.end = async () => {};
      clients.push(c);
      return c;
    };
    const stop = listenForVideoProgress(connect as any);
    await new Promise((r) => setImmediate(r));
    expect(clients).to.have.length(1);
    expect(clients[0].queries).to.deep.equal([`LISTEN ${VIDEO_PROGRESS_CHANNEL}`]);
    clients[0].emit("error", new Error("connection lost"));
    await new Promise((r) => setTimeout(r, 1100));
    expect(clients).to.have.length(2);
    expect(clients[1].queries).to.deep.equal([`LISTEN ${VIDEO_PROGRESS_CHANNEL}`]);
    await stop();
  });
});
