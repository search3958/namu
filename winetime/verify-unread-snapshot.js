#!/usr/bin/env node

/*
 * Regression checks for updateUnreadSnapshot. This script extracts the
 * production helpers from app.js, so the scenarios exercise the shipped
 * implementation rather than a copied test model.
 */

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
  for (let index = bodyStart; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`could not parse ${name} in app.js`);
}

const context = {
  UNREAD_TAB_ID: "test-tab",
  state: { account: { id: "me" }, unread: { counts: {}, markers: {}, revisions: {} } },
  saveUnreadState() {},
  renderChannels() {},
};
vm.createContext(context);

const helpers = [
  "normalizeUnreadState",
  "revisionIsNewer",
  "mergeUnreadStates",
  "messagePosition",
  "isAfterMessage",
  "latestMessage",
  "unreadKey",
  "nextUnreadRevision",
  "updateUnreadSnapshot",
  "mapWithConcurrency",
]
  .map(extractFunction)
  .join("\n");
const exported = vm.runInContext(`${helpers}\n({ updateUnreadSnapshot, mapWithConcurrency, mergeUnreadStates })`, context);
const updateUnreadSnapshot = exported.updateUnreadSnapshot;
const mapWithConcurrency = exported.mapWithConcurrency;
const mergeUnreadStates = exported.mergeUnreadStates;

function snapshot() {
  return context.state.unread;
}

function reset() {
  context.state.unread = { counts: {}, markers: {}, revisions: {} };
}

// Empty first history must initialize a marker, then count the first message
// from another user as unread.
reset();
updateUnreadSnapshot("server", "empty", [], false);
assert.equal(JSON.stringify(snapshot().markers["server:empty"]), JSON.stringify({ ts: 0, id: "" }));
assert.equal(snapshot().counts["server:empty"], undefined);
updateUnreadSnapshot("server", "empty", [{ id: "m1", ts: 100, uid: "other" }], false);
assert.equal(snapshot().counts["server:empty"], 1);
updateUnreadSnapshot("server", "empty", [{ id: "m1", ts: 100, uid: "other" }], false);
assert.equal(snapshot().counts["server:empty"], 1, "the same message must not be counted twice");

// Existing first history establishes a baseline and remains read/unread-zero.
reset();
updateUnreadSnapshot("server", "existing", [{ id: "old", ts: 100, uid: "other" }], false);
assert.equal(snapshot().counts["server:existing"], undefined);
updateUnreadSnapshot("server", "existing", [{ id: "old", ts: 100, uid: "other" }, { id: "new", ts: 200, uid: "other" }], false);
assert.equal(snapshot().counts["server:existing"], 1);

// Reading a selected channel still clears its count and advances the marker.
updateUnreadSnapshot("server", "existing", [{ id: "old", ts: 100, uid: "other" }, { id: "new", ts: 200, uid: "other" }], true);
assert.equal(snapshot().counts["server:existing"], 0);
assert.equal(JSON.stringify(snapshot().markers["server:existing"]), JSON.stringify({ ts: 200, id: "new" }));

// A batch poll must be able to update multiple channels without sharing state.
reset();
updateUnreadSnapshot("server", "one", [], false);
updateUnreadSnapshot("server", "two", [], false);
updateUnreadSnapshot("server", "one", [{ id: "m1", ts: 100, uid: "other" }], false);
updateUnreadSnapshot("server", "two", [{ id: "m2", ts: 100, uid: "other" }], false);
assert.equal(snapshot().counts["server:one"], 1);
assert.equal(snapshot().counts["server:two"], 1);
assert.ok(snapshot().revisions["server:one"]);


(async () => {
  let active = 0;
  let peak = 0;
  await mapWithConcurrency(Array.from({ length: 8 }, (_, index) => index), 3, async (index) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, index % 2));
    active -= 1;
  });
  assert.ok(peak <= 3, `poll concurrency exceeded limit: ${peak}`);

  const merged = mergeUnreadStates(
    { counts: { "s:a": 2 }, markers: { "s:a": { ts: 1, id: "a" } }, revisions: { "s:a": "z-tab-1" } },
    { counts: { "s:b": 4 }, markers: { "s:b": { ts: 2, id: "b" } }, revisions: { "s:b": "z-tab-2" } }
  );
  assert.equal(merged.counts["s:a"], 2);
  assert.equal(merged.counts["s:b"], 4);
  console.log("Unread snapshot regression checks passed (6 scenarios).");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
