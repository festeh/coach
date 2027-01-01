// Wire protocol of the agents server's chat WebSocket
// (my-agents serving.py, the same one Android's AgentChatService speaks).

import type { ReleaseMessage, ReleaseSource } from "../background/types";

// An OK the user can click: a release of `minutes`, offered at `at` (ms
// epoch) — by the coach's reply, or by the page when the coach can't answer.
export interface Offer {
  minutes: number;
  at: number;
  source: ReleaseSource;
}

// The coach's question: until it is answered in `minChars` or more, or goes
// stale like an OK, nothing shorter is sent.
export interface Question {
  minChars: number;
  at: number;
}

export interface ChatMessage {
  // "notice" is page-local (e.g. the fallback OK when the coach can't
  // answer) — never sent, never part of the agent thread.
  role: "human" | "ai" | "error" | "notice";
  content: string;
  // When it was said, ms epoch: the server's stamp for history, this page's
  // clock for what happens while it is open.
  at: number;
  offer?: Offer;
  question?: Question;
}

// Every device talks in this one thread, so the coach hears the phone and the
// browser alike. The server keeps the last 30 days of it.
export const CHAT_THREAD_ID = "main";

// An OK reaches the user only while it is fresh: an old one in the history
// must not open the lock without a new reason.
export const OFFER_FRESH_MS = 5 * 60 * 1000;
// What the page offers on its own when the coach can't answer.
export const FALLBACK_MINUTES = 10;

// Frame kinds on the chat socket — mirror my-agents' WsIn/WsOut enums.
export const ClientFrameType = {
  Message: "message"
} as const;

export const ServerFrameType = {
  History: "history",
  Chunk: "chunk",
  Ok: "ok",
  Ask: "ask",
  Done: "done",
  Error: "error",
  Pong: "pong"
} as const;

// What the client tells the coach beyond the text: `blocked` names the site
// whose blocking brought the user here.
export interface MessageContext {
  blocked?: string;
}

// The coach's OK: the reply it closes lets the user in for `minutes`.
export interface OkEvent {
  type: typeof ServerFrameType.Ok;
  minutes: number;
  at: string;
}

// The coach's question: the reply it closes waits for an answer.
export interface AskEvent {
  type: typeof ServerFrameType.Ask;
  min_chars: number;
  at: string;
}

export interface HistoryEntry {
  role: string;
  content: string;
  at: string;
  events?: { type: string }[];
}

// Frames the server sends. History arrives once on connect (and after a
// clear); a turn is zero or more chunks, an optional ok or ask, then done; error
// ends a turn.
export type ServerFrame =
  | { type: typeof ServerFrameType.History; messages: HistoryEntry[] }
  | { type: typeof ServerFrameType.Chunk; content: string }
  | OkEvent
  | AskEvent
  | { type: typeof ServerFrameType.Done; message_id: string }
  | { type: typeof ServerFrameType.Error; message: string }
  | { type: typeof ServerFrameType.Pong };

function isOkEvent(event: { type: string }): event is OkEvent {
  const ok = event as Partial<OkEvent>;
  return ok.type === ServerFrameType.Ok && typeof ok.minutes === "number" && ok.minutes > 0;
}

export function offerOf(event: { type: string }): Offer | undefined {
  if (!isOkEvent(event)) return undefined;
  const at = Date.parse(event.at);
  return Number.isNaN(at) ? undefined : { minutes: event.minutes, at, source: "chat" };
}

export function questionOf(event: { type: string }): Question | undefined {
  const ask = event as Partial<AskEvent>;
  if (ask.type !== ServerFrameType.Ask || typeof ask.min_chars !== "number") return undefined;
  const at = Date.parse(ask.at ?? "");
  return Number.isNaN(at) ? undefined : { minChars: ask.min_chars, at };
}

export function fallbackOffer(now: number): Offer {
  return { minutes: FALLBACK_MINUTES, at: now, source: "fallback" };
}

// Tool and system rows are the coach's internals, not dialogue; an AI row
// keeps the OK its turn offered or the question it asked. Clearing the chat only hides it on this
// device: rows said by `clearedAt` stay out of view, the thread keeps them.
export function historyMessages(entries: HistoryEntry[], clearedAt = 0): ChatMessage[] {
  return entries
    .filter((m) => m.role === "human" || m.role === "ai")
    .map((m) => {
      const message: ChatMessage = { role: m.role as "human" | "ai", content: m.content, at: Date.parse(m.at) };
      const offer = m.events?.map(offerOf).find((o) => o !== undefined);
      if (offer) message.offer = offer;
      const question = m.events?.map(questionOf).find((q) => q !== undefined);
      if (question) message.question = question;
      return message;
    })
    // Written this way round so a row without a readable stamp stays in view.
    .filter((m) => !(m.at <= clearedAt));
}

// The OK on show, if any: only the conversation's last message carries one,
// and only while it is fresh.
export function liveOfferIndex(messages: ChatMessage[], now: number): number {
  const last = messages.length - 1;
  const offer = messages[last]?.offer;
  if (!offer || now - offer.at >= OFFER_FRESH_MS) return -1;
  return last;
}

// How long the next message has to be: the coach's question sets it, as long
// as it is the last thing said and fresh.
export function minChars(messages: ChatMessage[], now: number): number {
  const question = messages[messages.length - 1]?.question;
  return question && now - question.at < OFFER_FRESH_MS ? question.minChars : 1;
}

// What the user said to get an offer: their last message before it. When that
// answered the coach's question, the request it was asked about goes first.
function reasonFor(messages: ChatMessage[], index: number): string {
  const said: string[] = [];
  for (let i = index - 1; i >= 0; i--) {
    const { role, content } = messages[i];
    if (role !== "human") continue;
    said.unshift(content);
    const question = messages[i - 1]?.question;
    if (!question || content.length < question.minChars) break;
  }
  return said.join(" — ");
}

// The release an OK asks for. The coach's reply rides along when the coach
// made the offer.
export function releaseFor(messages: ChatMessage[], index: number): ReleaseMessage | null {
  const message = messages[index];
  if (!message?.offer) return null;
  return {
    type: "release",
    duration: message.offer.minutes * 60,
    message: reasonFor(messages, index),
    agent_message: message.role === "ai" ? message.content : "",
    source: message.offer.source
  };
}

// Build the chat socket URL the way Android does: https→wss, http→ws,
// pass ws(s) through untouched. The token rides the query string — the
// browser WebSocket API can't set headers.
export function chatWsUrl(baseUrl: string, token = ""): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  const withoutScheme = trimmed.replace(/^(https?|wss?):\/\//, "");
  const scheme = trimmed.startsWith("http://") || trimmed.startsWith("ws://") ? "ws://" : "wss://";
  const url = `${scheme}${withoutScheme}/api/coach/ws/${CHAT_THREAD_ID}`;
  return token ? `${url}?token=${token}` : url;
}
