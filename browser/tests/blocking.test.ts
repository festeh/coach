import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { backDestination, blockedTargetOf, blockPage, cancelPendingBlock, forgetTab, noteTabCreated, rememberAllowedPage } from "../src/lib/blocking";

let tabId = 0;
let attached: boolean;
let storage: { focus_until: number; release_until: number; whitelist: string[] };
let redirects: string[];
let currentUrl: string | undefined;
let api: {
  debugger?: { getTargets: () => Promise<{ tabId: number; attached: boolean }[]> };
  storage: {
    local: { get: () => Promise<typeof storage> };
    session: {
      get: (key: string) => Promise<Record<string, string>>;
      set: (items: Record<string, string>) => Promise<void>;
      remove: (key: string) => Promise<void>;
    };
  };
  runtime: { getURL: (path: string) => string };
  tabs: {
    get: (id: number) => Promise<{ url?: string }>;
    update: (id: number, options: { url: string }) => Promise<void>;
  };
};

beforeEach(() => {
  tabId++;
  attached = false;
  storage = { focus_until: 0, release_until: 0, whitelist: ["allowed.example"] };
  redirects = [];
  currentUrl = undefined;
  const pages: Record<string, string> = {};
  api = {
    debugger: { getTargets: async () => [{ tabId, attached }] },
    storage: {
      local: { get: async () => ({ ...storage }) },
      session: {
        get: async key => ({ [key]: pages[key] }),
        set: async items => { Object.assign(pages, items); },
        remove: async key => { delete pages[key]; },
      },
    },
    runtime: { getURL: path => `chrome-extension://coach${path}` },
    tabs: {
      get: async () => ({ url: currentUrl }),
      update: async (_id, options) => { redirects.push(options.url); },
    },
  };
  (globalThis as unknown as { browser: typeof api }).browser = api;
});

afterEach(() => forgetTab(tabId));

const visit = (url = "https://blocked.example/") => blockPage({ tabId, url });

test("an attached agent can navigate to an otherwise blocked URL", async () => {
  attached = true;
  assert.equal((await visit()).blocked, false);
  assert.deepEqual(redirects, []);
});

test("ordinary tabs still redirect into Coach", async () => {
  assert.deepEqual(await visit(), { blocked: true, target: "blocked.example" });
  assert.deepEqual(redirects, ["chrome-extension://coach/chat.html?blocked=https%3A%2F%2Fblocked.example%2F"]);
});

test("a focus session blocks even while a release runs", async () => {
  storage.release_until = Date.now() + 60_000;
  assert.equal((await visit()).blocked, false);
  storage.focus_until = Date.now() + 30_000;
  assert.equal((await visit()).blocked, true);
});

test("a release that ran out blocks again without word from the server", async () => {
  storage.release_until = Date.now() - 1;
  assert.equal((await visit()).blocked, true);
});

test("the chat page reads back the full blocked URL", async () => {
  await visit("https://blocked.example/watch?v=1#t=30");
  const target = blockedTargetOf(new URL(redirects[0]).search);
  assert.deepEqual(target, { url: "https://blocked.example/watch?v=1#t=30", host: "blocked.example" });
});

test("the chat page never navigates to a non-web blocked target", () => {
  assert.equal(blockedTargetOf("?blocked=javascript%3Aalert(1)"), null);
  assert.equal(blockedTargetOf("?blocked=blocked.example"), null);
  assert.equal(blockedTargetOf(""), null);
});

test("Back returns to the same tab's previous allowed page", async () => {
  const previous = "https://allowed.example/docs?q=one#section";
  const blocked = "https://blocked.example/";
  await rememberAllowedPage(tabId, previous);
  await rememberAllowedPage(tabId, blocked);
  assert.equal(await backDestination(tabId, blocked), previous);
  assert.equal(await backDestination(tabId + 1, blocked), "about:blank");

  storage.whitelist = [];
  assert.equal(await backDestination(tabId, blocked), "about:blank");
});

test("a block can recover the previous page from an already-open tab", async () => {
  currentUrl = "https://allowed.example/already-open";
  assert.equal((await visit()).blocked, true);
  assert.equal(await backDestination(tabId, "https://blocked.example/"), currentUrl);
});

test("a listed Telegram channel takes precedence over the web app whitelist", async () => {
  storage.whitelist.push("web.telegram.org", "!telegram @kekanalytics 1548817114");
  const links = [
    "https://web.telegram.org/k/#%40KekAnalytics",
    "https://web.telegram.org/k/#-1548817114/123",
    "https://web.telegram.org/a/#-1001548817114_123",
    "https://web.telegram.org/a/#?tgaddr=tg%3A%2F%2Fresolve%3Fdomain%3Dkekanalytics",
  ];
  for (const url of links) {
    assert.deepEqual(await visit(url), { blocked: true, target: "@kekanalytics" });
    assert.deepEqual(blockedTargetOf(new URL(redirects.at(-1)!).search), { url, host: "@kekanalytics" });
  }
  for (const url of [
    "https://web.telegram.org/k/",
    "https://web.telegram.org/k/#@kekanalytics_other",
    "https://web.telegram.org/k/#1548817114",
  ]) {
    assert.equal((await visit(url)).blocked, false);
  }
  assert.deepEqual(await visit("https://other.example/#@kekanalytics"), {
    blocked: true, target: "other.example",
  });
  storage.release_until = Date.now() + 60_000;
  assert.equal((await visit(links[0])).blocked, false);
});

test("another tab's debugger does not exempt this tab", async () => {
  api.debugger!.getTargets = async () => [{ tabId: tabId + 100, attached: true }];
  assert.equal((await visit()).blocked, true);
});

test("an agent attaching after a new tab starts navigating is allowed", async () => {
  noteTabCreated(tabId);
  const result = visit();
  await delay(75);
  attached = true;
  assert.equal((await result).blocked, false);
  assert.deepEqual(redirects, []);
});

test("new ordinary tabs are blocked once the bounded grace period ends", async () => {
  noteTabCreated(tabId);
  const started = Date.now();
  assert.equal((await visit()).blocked, true);
  assert.ok(Date.now() - started >= 950, "must wait for possible agent attachment");
  assert.equal(redirects.length, 1);
});

test("a newer allowed navigation cancels an older pending redirect", async () => {
  noteTabCreated(tabId);
  const oldVisit = visit();
  await delay(10);
  assert.equal((await visit("https://allowed.example/")).blocked, false);
  assert.equal((await oldVisit).blocked, false);
  assert.deepEqual(redirects, []);
});

test("navigation to a browser page cancels a pending redirect", async () => {
  noteTabCreated(tabId);
  const result = visit();
  await delay(10);
  cancelPendingBlock(tabId);
  assert.equal((await result).blocked, false);
  assert.deepEqual(redirects, []);
});

test("closing a tab cancels a pending redirect", async () => {
  noteTabCreated(tabId);
  const result = visit();
  await delay(10);
  forgetTab(tabId);
  assert.equal((await result).blocked, false);
  assert.deepEqual(redirects, []);
});

test("a release during the grace period is respected", async () => {
  noteTabCreated(tabId);
  const result = visit();
  await delay(10);
  storage.release_until = Date.now() + 30_000;
  assert.equal((await result).blocked, false);
  assert.deepEqual(redirects, []);
});

test("a whitelist edit during the grace period is respected", async () => {
  noteTabCreated(tabId);
  const result = visit();
  await delay(10);
  storage.whitelist.push("blocked.example");
  assert.equal((await result).blocked, false);
  assert.deepEqual(redirects, []);
});

test("detaching the debugger restores blocking on the next navigation", async () => {
  attached = true;
  assert.equal((await visit()).blocked, false);
  attached = false;
  assert.equal((await visit()).blocked, true);
});

test("Firefox without the debugger API still blocks normally", async () => {
  delete api.debugger;
  noteTabCreated(tabId);
  assert.equal((await visit()).blocked, true);
  assert.equal(redirects.length, 1);
});

test("a debugger API failure does not exempt the tab", async (t) => {
  t.mock.method(console, "warn", () => {});
  api.debugger!.getTargets = async () => { throw new Error("permission unavailable"); };
  assert.equal((await visit()).blocked, true);
});
