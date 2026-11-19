import assert from "node:assert/strict";
import { test } from "node:test";
import { getVisits, recordVisit, type Visit } from "../src/lib/visits";

test("recent visits reduce old and new entries to registrable domains", async () => {
  let visits: Visit[] = [{ host: "docs.shop.example.co.uk", at: 1, blocked: true }];
  const api = {
    storage: {
      session: {
        get: async () => ({ recent_visits: visits }),
        set: async (data: { recent_visits: Visit[] }) => { visits = data.recent_visits; },
      },
    },
  };
  (globalThis as unknown as { browser: typeof api }).browser = api;
  assert.equal((await getVisits())[0].host, "example.co.uk");
  await recordVisit("sub.web.telegram.org", false);
  await recordVisit("localhost", false);
  await recordVisit("127.0.0.1", false);
  assert.deepEqual(visits.map(visit => visit.host), ["127.0.0.1", "localhost", "telegram.org", "example.co.uk"]);
  assert.equal(visits.at(-1)?.blocked, true);
});
