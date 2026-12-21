import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "../src/client.ts";
import { config, identity, response, task } from "./helpers.ts";

const prefix = "abcdef12-", id = (n: number) => `${prefix}0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const summary = (n: number) => ({
  id: id(n), peer: "other/sender", state: "TASK_STATE_WORKING",
  lastMessageAt: "2026-11-18T17:06:05.123456Z",
});
const page = (tasks: unknown[], nextPageToken = "") => ({ idPrefix: prefix, tasks, nextPageToken, pageSize: 50 });

function fixture(serve: (cursor: string) => unknown, expectedPrefix = prefix) {
  const calls: string[] = [];
  let tokenReads = 0;
  const client = new Client(config, async () => { tokenReads++; return "synthetic"; }, async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, config.origin);
    assert.equal(init?.method, "GET");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer synthetic");
    calls.push(url.pathname + url.search);
    if (url.pathname === "/api/identity") return response(identity);
    assert.equal(url.pathname, "/api/tasks");
    const cursor = url.searchParams.get("pageToken");
    assert.deepEqual([...url.searchParams.entries()], [["idPrefix", expectedPrefix], ["pageSize", "50"], ...(cursor ? [["pageToken", cursor]] : [])]);
    const value = serve(cursor ?? "");
    return value instanceof Response ? value : response(value);
  });
  return { client, calls, tokenReads: () => tokenReads };
}

const lookup = `/api/tasks?idPrefix=${prefix}&pageSize=50`;

test("finds one full ID with its actual message timestamp and normalizes the prefix", async () => {
  const f = fixture(() => page([summary(1)]));
  assert.deepEqual(await f.client.findTask(prefix.toUpperCase()), { idPrefix: prefix, tasks: [summary(1)], collision: false });
  assert.deepEqual(f.calls, ["/api/identity", lookup]);
});

test("accepts the minimum prefix and a full UUID", async () => {
  for (const value of [prefix.slice(0, 6), id(1)]) {
    const f = fixture(() => ({ ...page([summary(1)]), idPrefix: value }), value);
    assert.deepEqual((await f.client.findTask(value)).tasks, [summary(1)]);
  }
});

test("reports collisions across all pages; preserves null peer and last message time", async () => {
  const second = { ...summary(2), peer: null, lastMessageAt: null };
  const f = fixture(cursor => cursor === "" ? page([summary(1)], "opaque+token=") : page([second, summary(3)]));
  const result = await f.client.findTask(prefix);
  assert.deepEqual(result.tasks, [summary(1), second, summary(3)]);
  assert.equal(result.collision, true);
  assert.match(result.notice ?? "", /Multiple visible tasks/);
  assert.deepEqual(f.calls, ["/api/identity", lookup, lookup + "&pageToken=opaque%2Btoken%3D"]);
});

test("explicitly reports no visible matches after a complete read", async () => {
  const f = fixture(() => page([]));
  assert.deepEqual(await f.client.findTask(prefix), {
    idPrefix: prefix, tasks: [], collision: false, notice: "No visible tasks match this prefix.",
  });
});

test("refuses short and malformed prefixes before any token or network read", async () => {
  const f = fixture(() => { throw new Error("Unexpected lookup"); });
  for (const invalid of ["abcde", " abcdef", "abcdef\n", "abcdef-", "abcdef123", "abcdef12-0z", id(1) + "0"]) {
    await assert.rejects(f.client.findTask(invalid), /INVALID_TASK_PREFIX/);
  }
  assert.deepEqual(f.calls, []);
  assert.equal(f.tokenReads(), 0);
});

test("refuses legacy list responses, even when empty or containing the requested ID", async () => {
  for (const tasks of [[], [{ ...task(), id: id(1) }]]) {
    const f = fixture(() => ({ tasks, nextPageToken: "", pageSize: 50 }));
    await assert.rejects(f.client.findTask(prefix), /TASK_PREFIX_CONTRACT_REQUIRED/);
    assert.deepEqual(f.calls, ["/api/identity", lookup]);
  }
});

test("does not return partial results after a refused continuation", async () => {
  const f = fixture(cursor => cursor ? response({}, 503) : page([summary(1)], "next"));
  await assert.rejects(f.client.findTask(prefix), /HTTP_REFUSED_503/);
  assert.equal(f.calls.length, 3);
});

test("fails closed on malformed summaries or pagination, even after a valid first page", async () => {
  const { lastMessageAt: _omitted, ...missingTimestamp } = summary(2);
  const invalidPages = [
    { ...page([]), idPrefix: "000000" },
    { ...page([]), pageSize: 1 },
    { ...page([]), nextPageToken: null },
    page([summary(2)], "x".repeat(1025)),
    page([summary(2)], "not\na\ntoken"),
    page([summary(2)], "next"),
    page([], "another-token"),
    page([summary(1)]),
    page([summary(3), summary(2)]),
    page([{ ...summary(2), id: "00000000-0000-4000-8000-000000000002" }]),
    page([{ ...summary(2), id: id(2) + "\n" }]),
    page([{ ...summary(2), peer: "missing-owner" }]),
    page([{ ...summary(2), state: "working" }]),
    page([{ ...summary(2), lastMessageAt: "2026-02-31T17:06:05.123456Z" }]),
    page([missingTimestamp]),
    page(Array.from({ length: 51 }, (_, i) => summary(i + 2))),
  ];
  for (const invalid of invalidPages) {
    const f = fixture(cursor => cursor ? invalid : page([summary(1)], "next"));
    await assert.rejects(f.client.findTask(prefix), /INVALID_TASK_PREFIX_PAGE/);
    assert.equal(f.calls.length, 3);
  }
});

test("a stream of new cursors cannot exceed the lookup budget or return partial results", async () => {
  let pages = 0;
  const f = fixture(() => {
    pages++;
    assert.ok(pages <= 10, "must stop at the request budget");
    return page([summary(pages)], `cursor-${pages}`);
  });
  await assert.rejects(f.client.findTask(prefix), /TASK_PREFIX_PAGE_LIMIT.*longer prefix/);
  assert.equal(pages, 10);
});

test("returns all matches when the last allowed page ends the lookup", async () => {
  const f = fixture(cursor => {
    const n = Number(cursor) + 1;
    return page([summary(n)], n < 10 ? String(n) : "");
  });
  const result = await f.client.findTask(prefix);
  assert.deepEqual(result.tasks, Array.from({ length: 10 }, (_, i) => summary(i + 1)));
  assert.equal(f.calls.length, 11);
});
