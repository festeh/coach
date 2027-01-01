import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OFFER_FRESH_MS,
  chatWsUrl,
  fallbackOffer,
  historyMessages,
  liveOfferIndex,
  minChars,
  releaseFor,
  type ChatMessage
} from "../src/lib/chat/protocol";

const AT = "2026-10-12T10:00:00Z";
const AT_MS = Date.parse(AT);

test("history keeps the OK on the reply that offered it and drops tool rows", () => {
  const messages = historyMessages([
    { role: "human", content: "pay the electricity bill", at: AT },
    { role: "tool", content: "{}", at: AT },
    { role: "ai", content: "Go for it.", at: AT, events: [{ type: "ok", minutes: 10, at: AT } as { type: string }] }
  ]);
  assert.deepEqual(messages, [
    { role: "human", content: "pay the electricity bill", at: AT_MS },
    { role: "ai", content: "Go for it.", at: AT_MS, offer: { minutes: 10, at: AT_MS, source: "chat" } }
  ]);
});

test("history ignores events it does not know and malformed OKs", () => {
  const messages = historyMessages([
    { role: "ai", content: "Hm?", at: AT, events: [{ type: "other" }, { type: "ok", minutes: 0, at: AT } as { type: string }] }
  ]);
  assert.deepEqual(messages, [{ role: "ai", content: "Hm?", at: AT_MS }]);
});

test("history hides what was said by the time this device cleared the chat", () => {
  const later = "2026-10-12T10:00:00.500Z";
  const messages = historyMessages(
    [
      { role: "human", content: "before", at: AT },
      { role: "human", content: "after", at: later }
    ],
    AT_MS
  );
  assert.deepEqual(
    messages.map((m) => m.content),
    ["after"]
  );
});

test("history keeps a row without a readable stamp in view", () => {
  const messages = historyMessages([{ role: "human", content: "old", at: "" }], AT_MS);
  assert.equal(messages.length, 1);
  assert.ok(Number.isNaN(messages[0].at));
});

test("every device talks in the one shared thread", () => {
  assert.equal(chatWsUrl("https://agents.example/", "t0k"), "wss://agents.example/api/coach/ws/main?token=t0k");
  assert.equal(chatWsUrl("http://localhost:8000"), "ws://localhost:8000/api/coach/ws/main");
});

test("only the last message's fresh OK is on show", () => {
  const ok: ChatMessage = { role: "ai", content: "Sure.", at: AT_MS, offer: { minutes: 10, at: AT_MS, source: "chat" } };
  const ask: ChatMessage = { role: "human", content: "x", at: AT_MS };
  assert.equal(liveOfferIndex([ask, ok], AT_MS + 1000), 1);
  assert.equal(liveOfferIndex([ask, ok], AT_MS + OFFER_FRESH_MS), -1);
  assert.equal(liveOfferIndex([ok, ask], AT_MS), -1);
  assert.equal(liveOfferIndex([], AT_MS), -1);
});

test("a coach OK releases with the reason it answered and the reply", () => {
  const messages: ChatMessage[] = [
    { role: "human", content: "idk", at: AT_MS },
    { role: "ai", content: "Could you say a bit more?", at: AT_MS },
    { role: "human", content: "checking the bus schedule", at: AT_MS },
    { role: "ai", content: "Safe travels.", at: AT_MS, offer: { minutes: 5, at: AT_MS, source: "chat" } }
  ];
  assert.deepEqual(releaseFor(messages, 3), {
    type: "release",
    duration: 300,
    message: "checking the bus schedule",
    agent_message: "Safe travels.",
    source: "chat"
  });
});

test("a fallback OK releases ten minutes without a coach reply", () => {
  const messages: ChatMessage[] = [
    { role: "human", content: "one video", at: AT_MS },
    { role: "error", content: "upstream down", at: AT_MS },
    { role: "notice", content: "The coach can't answer right now.", at: AT_MS, offer: fallbackOffer(AT_MS) }
  ];
  assert.deepEqual(releaseFor(messages, 2), {
    type: "release",
    duration: 600,
    message: "one video",
    agent_message: "",
    source: "fallback"
  });
});

test("a message without an OK releases nothing", () => {
  assert.equal(releaseFor([{ role: "ai", content: "Hi", at: AT_MS }], 0), null);
});

const QUESTION = { minChars: 40, at: AT_MS };
const asked: ChatMessage[] = [
  { role: "human", content: "30 минут твиттер", at: AT_MS },
  { role: "ai", content: "Было там что-то стоящее?", at: AT_MS, question: QUESTION }
];

test("history keeps the question on the reply that asked it", () => {
  const ask = { type: "ask", min_chars: 40, at: AT };
  assert.deepEqual(historyMessages([{ role: "ai", content: "Ну что там?", at: AT, events: [ask] }]), [
    { role: "ai", content: "Ну что там?", at: AT_MS, question: QUESTION }
  ]);
});

test("a question holds back short messages while it is fresh and the last thing said", () => {
  assert.equal(minChars(asked, AT_MS + 1000), 40);
  assert.equal(minChars(asked, AT_MS + OFFER_FRESH_MS), 1);
  assert.equal(minChars([...asked, { role: "human", content: "x", at: AT_MS }], AT_MS), 1);
  assert.equal(minChars([], AT_MS), 1);
});

test("the OK for an answer journals the request and the answer", () => {
  const answer = "нет, просто листал, потому что не хотел работать";
  const ok: ChatMessage = { role: "ai", content: "Третий раз.", at: AT_MS, offer: { minutes: 15, at: AT_MS, source: "chat" } };
  const reason = (said: string) => releaseFor([...asked, { role: "human", content: said, at: AT_MS }, ok], 3)?.message;
  assert.equal(reason(answer), `30 минут твиттер — ${answer}`);
  // The question had gone stale: this is a request of its own.
  assert.equal(reason("напечатать договор"), "напечатать договор");
});
