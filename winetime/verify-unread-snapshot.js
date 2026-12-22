#!/usr/bin/env node

/* Regression checks for the production unread persistence helpers in app.js. */
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const assert = require("node:assert/strict");

const source = fs.readFileSync(path.join(__dirname, "app.js"), "utf8");
function extractFunction(name) {
  const plain = source.indexOf(`function ${name}(`);
  const asyncStart = source.indexOf(`async function ${name}(`);
  const start = asyncStart >= 0 && (plain < 0 || asyncStart < plain) ? asyncStart : plain;
  assert.notEqual(start, -1, `could not find ${name} in app.js`);
  const bodyStart = source.indexOf("{", start);
  let depth = 0;
  for (let i = bodyStart; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`could not parse ${name} in app.js`);
}

const storage = new Map();
const localStorage = {
  get length() { return storage.size; },
  key(index) { return [...storage.keys()][index] || null; },
  getItem(key) { return storage.has(key) ? storage.get(key) : null; },
  setItem(key, value) {
    if (this.failSet) throw new Error("quota exceeded");
    storage.set(String(key), String(value));
  },
  removeItem(key) { storage.delete(key); },
};
const context = {
  KEY_UNREAD: "winetime.channel-unread.v1",
  UNREAD_TAB_ID: "tab-a",
  UNREAD_MAX_OPERATIONS_PER_CHANNEL: 64,
  state: { account: { id: "me" }, unread: { counts: {}, markers: {}, revisions: {} } },
  localStorage,
  renderChannels() {},
  setTimeout,
  Promise,
};
vm.createContext(context);
const helpers = [
  "normalizeUnreadState", "unreadStorageKey", "unreadOperationPrefix", "readUnreadOperations",
  "pruneUnreadOperations", "messagePosition", "isAfterMessage", "operationIsAfter",
  "unreadOperationOrder", "deriveUnreadState", "readUnreadState", "unreadKey", "latestMessage", "unreadCount",
  "appendUnreadOperation", "updateUnreadSnapshot", "mapWithConcurrency",
].map(extractFunction).join("\n");
const exported = vm.runInContext(`${helpers}\n({ updateUnreadSnapshot, appendUnreadOperation, deriveUnreadState, mapWithConcurrency, readUnreadState })`, context);
const { updateUnreadSnapshot, appendUnreadOperation, mapWithConcurrency, readUnreadState } = exported;

function reset() {
  storage.clear();
  localStorage.failSet = false;
  context.state.unread = { counts: {}, markers: {}, revisions: {} };
  context.state.unreadMemoryOperations = [];
  context.state.unreadOperationCounter = 0;
  context.UNREAD_TAB_ID = "tab-a";
}
function opKeys(channel) {
  return [...storage.keys()].filter((key) => key.endsWith(".op." + key.split(".op.").pop()) && JSON.parse(storage.get(key)).channel === channel);
}
const focusedFailures = [];
function runFocusedTest(name, test) {
  try {
    test();
    console.log(`PASS ${name}`);
  } catch (error) {
    focusedFailures.push({ name, error });
    console.error(`FAIL ${name}: ${error.message}`);
  }
}

// Empty history establishes a baseline; each subsequent message increments once, excluding self-authored rows.
reset();
updateUnreadSnapshot("server", "empty", [], false, false);
assert.deepEqual(JSON.parse(JSON.stringify(readUnreadState().markers["server:empty"])), { ts: 0, id: "" });
assert.equal(readUnreadState().counts["server:empty"], undefined);
updateUnreadSnapshot("server", "empty", [{ id: "m1", ts: 100, uid: "other" }], false, false);
assert.equal(readUnreadState().counts["server:empty"], 1);
updateUnreadSnapshot("server", "empty", [{ id: "m1", ts: 100, uid: "other" }], false, false);
assert.equal(readUnreadState().counts["server:empty"], 1, "the same message must not be counted twice");
updateUnreadSnapshot("server", "empty", [
  { id: "m1", ts: 100, uid: "other" },
  { id: "m2", ts: 200, uid: "me" },
  { id: "m3", ts: 300, uid: "other" },
], false, false);
assert.equal(readUnreadState().counts["server:empty"], 2, "self-authored messages must not count as unread");

// Existing history is a read baseline; reading advances the persisted tuple boundary, not just the count.
reset();
updateUnreadSnapshot("server", "position", [{ id: "old", ts: 100, uid: "other" }], false, false);
assert.equal(readUnreadState().counts["server:position"], undefined);
updateUnreadSnapshot("server", "position", [
  { id: "old", ts: 100, uid: "other" },
  { id: "m1", ts: 200, uid: "other" },
], false, false);
assert.equal(readUnreadState().counts["server:position"], 1);
updateUnreadSnapshot("server", "position", [
  { id: "old", ts: 100, uid: "other" },
  { id: "m1", ts: 200, uid: "other" },
], true, false);
assert.equal(readUnreadState().counts["server:position"], undefined, "marking the channel read must clear its unread count");
assert.deepEqual(JSON.parse(JSON.stringify(readUnreadState().markers["server:position"])), { ts: 200, id: "m1" });
context.state.unread = { counts: {}, markers: {}, revisions: {} };
assert.deepEqual(JSON.parse(JSON.stringify(readUnreadState().markers["server:position"])), { ts: 200, id: "m1" }, "the read position must survive state reload");
updateUnreadSnapshot("server", "position", [
  { id: "old", ts: 100, uid: "other" },
  { id: "backfill", ts: 200, uid: "other" },
  { id: "m1", ts: 200, uid: "other" },
], false, false);
assert.equal(readUnreadState().counts["server:position"], undefined, "messages at or before the read position must stay read");
updateUnreadSnapshot("server", "position", [
  { id: "old", ts: 100, uid: "other" },
  { id: "backfill", ts: 200, uid: "other" },
  { id: "m1", ts: 200, uid: "other" },
  { id: "m2", ts: 200, uid: "other" },
], false, false);
assert.equal(readUnreadState().counts["server:position"], 1, "a message after the read tuple must count as unread");

// Race: tab B records m2, then stale tab A marks through m2 without receiving a storage event.
runFocusedTest("stale tab read clears another tab's unread count", () => {
  reset();
  const raceChannel = "server:stale-read";
  const throughM2 = [
    { id: "m1", ts: 100, uid: "other" },
    { id: "m2", ts: 200, uid: "other" },
  ];
  context.UNREAD_TAB_ID = "tab-a";
  updateUnreadSnapshot("server", "stale-read", [throughM2[0]], false, false);
  context.UNREAD_TAB_ID = "tab-b";
  updateUnreadSnapshot("server", "stale-read", throughM2, false, false);
  assert.equal(readUnreadState().counts[raceChannel], 1, "tab B must publish m2 as unread");
  context.UNREAD_TAB_ID = "tab-a";
  context.state.unread = {
    counts: {},
    markers: { [raceChannel]: { ts: 100, id: "m1" } },
    revisions: {},
  };
  updateUnreadSnapshot("server", "stale-read", throughM2, true, false);
  assert.equal(readUnreadState().counts[raceChannel] || 0, 0, "tab A's read through m2 must clear tab B's shared unread count");
});

// Migration: operations for one channel must not erase legacy state for another channel.
reset();
storage.set("winetime.channel-unread.v1.me", JSON.stringify({ counts: { "server:legacy": 4 }, markers: { "server:legacy": { ts: 40, id: "old" } }, revisions: {} }));
appendUnreadOperation("server:new", "observe", [{ id: "m1", ts: 100, uid: "other" }], { ts: 100, id: "m1" }, true);
assert.equal(readUnreadState().counts["server:legacy"], 4);
assert.equal(readUnreadState().counts["server:new"], undefined);

// Migration: a first non-baseline operation for a channel must retain its legacy unread count.
reset();
storage.set("winetime.channel-unread.v1.me", JSON.stringify({ counts: { "server:same": 4 }, markers: { "server:same": { ts: 40, id: "old" } }, revisions: {} }));
appendUnreadOperation("server:same", "observe", [{ id: "m5", ts: 50, uid: "other" }], { ts: 50, id: "m5" }, false);
assert.equal(readUnreadState().counts["server:same"], 5);

// Migration uses the legacy marker to reject older history while retaining its count.
reset();
storage.set("winetime.channel-unread.v1.me", JSON.stringify({
  counts: { "server:migrated": 4 },
  markers: { "server:migrated": { ts: 40, id: "old" } },
  revisions: {},
}));
updateUnreadSnapshot("server", "migrated", [
  { id: "older", ts: 39, uid: "other" },
  { id: "old", ts: 40, uid: "other" },
  { id: "new", ts: 50, uid: "other" },
], false, false);
assert.equal(readUnreadState().counts["server:migrated"], 5);
assert.deepEqual(JSON.parse(JSON.stringify(readUnreadState().markers["server:migrated"])), { ts: 50, id: "new" });

// A failed localStorage write must still update this tab's UI from bounded memory.
reset();
localStorage.failSet = true;
updateUnreadSnapshot("server:memory", "channel", [{ id: "m1", ts: 1, uid: "other" }], false, false);
updateUnreadSnapshot("server:memory", "channel", [{ id: "m1", ts: 1, uid: "other" }, { id: "m2", ts: 2, uid: "other" }], false, false);
assert.equal(readUnreadState().counts["server:memory:channel"], 1);
assert.equal(storage.size, 0);
localStorage.failSet = false;

// Failed writes remain counted in memory; after recovery, a new write must persist the backlog through reload.
runFocusedTest("recovered storage persists earlier in-memory unread operations", () => {
  reset();
  const channel = "server:recovery";
  const m0 = { id: "m0", ts: 0, uid: "other" };
  const m1 = { id: "m1", ts: 1, uid: "other" };
  const m2 = { id: "m2", ts: 2, uid: "other" };
  const m3 = { id: "m3", ts: 3, uid: "other" };
  updateUnreadSnapshot("server", "recovery", [m0], false, false);
  localStorage.failSet = true;
  updateUnreadSnapshot("server", "recovery", [m0, m1], false, false);
  updateUnreadSnapshot("server", "recovery", [m0, m1, m2], false, false);
  assert.equal(readUnreadState().counts[channel], 2, "failed writes should still update the live tab count");
  localStorage.failSet = false;
  updateUnreadSnapshot("server", "recovery", [m0, m1, m2, m3], false, false);
  assert.equal(readUnreadState().counts[channel], 3, "live state should include the in-memory backlog and m3");
  context.state.unread = { counts: {}, markers: {}, revisions: {} };
  context.state.unreadMemoryOperations = [];
  assert.equal(readUnreadState().counts[channel], 3, "reload should retain m1, m2, and m3");
});

// A storage read failure must fall back to the last in-memory unread state, not an empty snapshot.
reset();
context.state.unread = { counts: { "server:fallback": 6 }, markers: {}, revisions: {} };
const originalGetItem = localStorage.getItem;
localStorage.getItem = () => { throw new Error("storage unavailable"); };
assert.equal(readUnreadState().counts["server:fallback"], 6);
localStorage.getItem = originalGetItem;

// Pruning must retain the baseline: 65 observed messages must not become 64 after the 65th operation.
reset();
appendUnreadOperation("server:prune", "observe", [{ id: "m0", ts: 0, uid: "other" }], { ts: 0, id: "m0" }, true);
for (let i = 1; i <= 65; i += 1) {
  appendUnreadOperation("server:prune", "observe", [{ id: `m${i}`, ts: i, uid: "other" }], { ts: i, id: `m${i}` }, false);
}
assert.equal(readUnreadState().counts["server:prune"], 65);
assert.ok([...storage.values()].some((raw) => JSON.parse(raw).channel === "server:prune" && JSON.parse(raw).baseline), "baseline operation was pruned");

// The 66th observed unread message must not be lost when the bounded operation log prunes.
runFocusedTest("66 observed unread messages survive pruning", () => {
  reset();
  appendUnreadOperation("server:prune-66", "observe", [{ id: "m0", ts: 0, uid: "other" }], { ts: 0, id: "m0" }, true);
  for (let i = 1; i <= 66; i += 1) {
    appendUnreadOperation("server:prune-66", "observe", [{ id: `m${i}`, ts: i, uid: "other" }], { ts: i, id: `m${i}` }, false);
  }
  assert.equal(readUnreadState().counts["server:prune-66"], 66, "pruning must not cap the unread count at 65");
});

// Legacy count without a marker must survive the first history baseline.
runFocusedTest("legacy unread count survives first baseline without a marker", () => {
  reset();
  storage.set("winetime.channel-unread.v1.me", JSON.stringify({
    counts: { "server:no-legacy-marker": 4 },
    markers: {},
    revisions: {},
  }));
  updateUnreadSnapshot("server", "no-legacy-marker", [{ id: "existing", ts: 100, uid: "other" }], false, false);
  assert.equal(readUnreadState().counts["server:no-legacy-marker"] || 0, 4, "baseline initialization must not clear the legacy unread count");
});

// Repeated bounded polls store only new rows, not another copy of all 60 rows.
reset();
const history = Array.from({ length: 60 }, (_, i) => ({ id: `m${i}`, ts: i + 1, uid: "other" }));
updateUnreadSnapshot("server", "bounded", history, false, false);
for (let i = 60; i < 120; i += 1) updateUnreadSnapshot("server", "bounded", [...history.slice(Math.max(0, i - 59)), { id: `m${i}`, ts: i + 1, uid: "other" }], false, false);
const boundedOps = [...storage.values()].map((raw) => JSON.parse(raw)).filter((op) => op.channel === "server:bounded");
assert.ok(boundedOps.length <= 64, `operation log grew to ${boundedOps.length}`);
assert.ok(boundedOps.every((op) => op.rows.length <= 60));
assert.ok(readUnreadState().counts["server:bounded"] <= 60, "bounded history must not claim >60 completeness");

// Two tabs interleaving different channels and overlapping rows retain both increments.
reset();
context.UNREAD_TAB_ID = "tab-a";
appendUnreadOperation("server:race", "observe", [{ id: "old", ts: 100, uid: "other" }], { ts: 100, id: "old" }, true);
context.UNREAD_TAB_ID = "tab-b";
appendUnreadOperation("server:other", "observe", [{ id: "x", ts: 10, uid: "other" }], { ts: 10, id: "x" }, true);
appendUnreadOperation("server:other", "observe", [{ id: "x", ts: 10, uid: "other" }, { id: "y", ts: 20, uid: "other" }], { ts: 20, id: "y" }, false);
appendUnreadOperation("server:race", "observe", [{ id: "old", ts: 100, uid: "other" }, { id: "a", ts: 200, uid: "other" }, { id: "b", ts: 300, uid: "other" }], { ts: 300, id: "b" }, false);
assert.equal(readUnreadState().counts["server:race"], 2);
assert.equal(readUnreadState().counts["server:other"], 1);

// Logical operation order, not insertion order or wall-clock text, controls read-after-observe.
reset();
for (const operation of [
  { v: 1, id: "read", tab: "tab-a", seq: 3, channel: "server:order", kind: "read", rows: [], marker: { ts: 2, id: "new" }, baseline: false },
  { v: 1, id: "new", tab: "tab-b", seq: 2, channel: "server:order", kind: "observe", rows: [{ id: "new", ts: 2, uid: "other" }], marker: { ts: 2, id: "new" }, baseline: false },
]) storage.set(`winetime.channel-unread.v1.me.op.${operation.id}`, JSON.stringify(operation));
assert.equal(readUnreadState().counts["server:order"], undefined);

// Async decrypt results must be discarded after channel selection/socket generation changes.
assert.match(source, /const view = await toMessageView\(data\.message\);[\s\S]{0,300}selectionToken !== state\.channelSelectionToken/);
assert.match(source, /const view = await toMessageView\(row\);[\s\S]{0,180}selectionToken !== state\.channelSelectionToken/);

// A visible transition while a poll is busy must request a follow-up poll rather than being dropped.
assert.match(source, /state\.unreadPollPending/);
assert.match(source, /visibilityState === "visible"[\s\S]{0,120}pollUnreadChannels\(\)/);

(async () => {
  let active = 0;
  let peak = 0;
  await mapWithConcurrency(Array.from({ length: 8 }, (_, i) => i), 3, async (i) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, i % 2));
    active -= 1;
  });
  assert.ok(peak <= 3, `poll concurrency exceeded limit: ${peak}`);
  if (focusedFailures.length) {
    console.error(`${focusedFailures.length} focused regression check(s) failed.`);
    process.exitCode = 1;
  } else {
    console.log("Unread count, legacy migration, read-position, and persistence regression checks passed.");
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
