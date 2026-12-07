import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateStore } from "../src/store.js";
import { Watcher } from "../src/watcher.js";
import { Pushover } from "../src/pushover.js";
import { audit } from "../monitor/worker.js";

test("format-1 restart preserves existing watches and receipts, retries a failed stage only while useful", async t => {
  const dir = await mkdtemp(join(tmpdir(), "auction-restart-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "state.json");
  const now = 2_000_000;
  const auction = { auctionKey: "sale", mode: "timed", label: "Test", updatedAt: 1, lots: [
    { lot: "10", stages: [180] }, { lot: "12", stages: [180] }, { lot: "14", stages: [180] }
  ] };
  const old = { format: 1, revision: 42, auctions: { sale: auction },
    alerts: { "sale::10::180": { status: "sent", pushoverRequest: "old", sentAt: 12 } },
    completedLots: { old: { "2": { completedAt: 1 } } } };
  await writeFile(file, JSON.stringify(old));
  let attempts = 0;
  async function restart(deadline) {
    const store = new StateStore(file);
    await store.load();
    const monitor = { timedAuction: async () => ({ mode: "timed", lots: auction.lots.map(({ lot }) => ({
      lot, deadlineMs: lot === "14" ? deadline : now + 60000, ended: lot === "14" && deadline <= now
    })) }), closeAuction: async () => {} };
    const watcher = new Watcher({ store, monitor, now: () => now, pushover: {
      async send({ title }) {
        attempts++;
        const lot = title.match(/Lot (\d+)/)[1];
        const disk = JSON.parse(await readFile(file, "utf8"));
        assert.equal(disk.alerts[`sale::${lot}::180`].status, "pending");
        if (attempts <= 2) throw new Error("provider unavailable");
        return { request: "accepted" };
      }
    } });
    await watcher.run();
    return store.state;
  }
  let state = await restart(now + 60000);
  assert.equal(state.alerts["sale::12::180"].status, "pending");
  state = await restart(now - 1000);
  assert.equal(attempts, 3);
  assert.equal(state.alerts["sale::12::180"].status, "sent");
  assert.deepEqual(state.alerts["sale::10::180"], old.alerts["sale::10::180"]);
  assert.deepEqual(state.completedLots, old.completedLots);
  assert.deepEqual(state.auctions, old.auctions);
  await restart(now - 1000);
  assert.equal(attempts, 3);
});

test("an emergency push uses bounded expiry and the Pushover receipt is checked", async () => {
  const calls = [];
  const push = new Pushover({ userKey: "test", appToken: "test", fetchImpl: async (url, options) => {
    calls.push({ url, options });
    return Response.json({ status: 1, receipt: "receipt-test", acknowledged: 1 });
  } });
  const result = await push.send({ title: "must-bid", message: "test", acknowledgeFor: 59 });
  const state = { alerts: { "sale::12::0": { receipt: result.receipt } } };
  const watcher = new Watcher({ store: { event() {} }, pushover: push });
  await watcher.checkReceipts(state, { auctionKey: "sale" });
  assert.equal(calls[0].options.body.get("priority"), "2");
  assert.equal(calls[0].options.body.get("expire"), "59");
  assert.ok(calls[0].options.signal);
  assert.equal(state.alerts["sale::12::0"].acknowledgement, "acknowledged");
});

test("independent monitor survives restarts, retries failed warnings and sends one recovery", async () => {
  let saved, healthy = false, rejected = true;
  const messages = [];
  const storage = {
    async get() { return structuredClone(saved); },
    async put(_, value) { saved = structuredClone(value); }
  };
  const run = () => audit({ WATCHER_URL: "https://unit.test" }, storage, async (url, options) => {
    if (url instanceof URL) return Response.json({ ok: healthy, checkedAt: Date.now() });
    messages.push(options.body.get("title"));
    return Response.json({ status: rejected ? 0 : 1 });
  });
  await run();
  assert.equal(messages.length, 0);
  await assert.rejects(run(), /push failed/);
  rejected = false;
  await run();
  await run();
  healthy = true;
  await run();
  await run();
  assert.deepEqual(messages, ["Auction Alerts needs attention", "Auction Alerts needs attention", "Auction Alerts restored"]);
});

test("pre-sale test retries rejection and a successful test is sent once per advertised start", async () => {
  const state = {};
  let sends = 0;
  const watcher = new Watcher({ store: { event() {} }, now: () => 1_000_000,
    pushover: { async send() { if (++sends === 1) throw new Error("offline"); } } });
  const auction = { auctionKey: "a", lots: [{ lot: "12" }] };
  const snapshot = { startsAtMs: 1_100_000 };
  await watcher.preflight(state, auction, snapshot);
  await watcher.preflight(state, auction, snapshot);
  await watcher.preflight(state, auction, snapshot);
  assert.equal(sends, 2);
  assert.equal(state.preflights.a.acceptedAt, 1_000_000);
});

test("two unreadable timed checks warn about affected lots while other lots still send", async () => {
  const auction = { auctionKey: "sale", label: "Test sale", updatedAt: 1, mode: "timed",
    lots: [{ lot: "298", stages: [180] }, { lot: "301", stages: [180] }] };
  const store = new StateStore("unused");
  store.save = async () => {};
  store.state.auctions.sale = auction;
  const sent = [];
  const monitor = {
    async timedAuction() { return { mode: "timed", lots: [
      { lot: "298", unavailable: true }, { lot: "301", deadlineMs: 1_060_000 }
    ] }; },
    async closeAuction() {}
  };
  const watcher = new Watcher({ monitor, store, now: () => 1_000_000,
    pushover: { async send(message) { sent.push(message); return { request: "test" }; } } });
  await watcher.run();
  await watcher.run();
  await watcher.run();
  assert.equal(sent.length, 2);
  assert.match(sent[0].title, /301/);
  assert.match(sent[1].message, /298/);
  assert.equal(store.state.auctions.sale.lots.length, 2);
});
