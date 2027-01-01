import {
  ClientFrameType,
  ServerFrameType,
  fallbackOffer,
  historyMessages,
  offerOf,
  questionOf,
  type ChatMessage,
  type MessageContext,
  type ServerFrame
} from "./protocol";

const FALLBACK_NOTICE = "The coach can't answer right now. Go ahead when you're ready.";
const REPLY_TIMEOUT_MS = 30_000;

// Page-lifetime chat connection: the tab holds it open, closing the tab
// drops it. No keepalive — a chat page has a human in it, and a dead
// socket surfaces as a Reconnect button instead of silent retries.
export class ChatClient {
  messages = $state<ChatMessage[]>([]);
  streamText = $state("");
  awaitingReply = $state(false);
  status = $state<"connecting" | "open" | "closed">("connecting");

  private ws: WebSocket | null = null;
  private queuedMessage: ChatMessage | null = null;
  private replyTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private url: string,
    private context?: MessageContext,
    // Messages said by then stay hidden: clearing only tidies this page.
    private clearedAt = 0
  ) {}

  connect(): void {
    this.disconnect();
    this.status = "connecting";
    const ws = new WebSocket(this.url);
    this.ws = ws;

    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      try {
        this.handleFrame(JSON.parse(event.data as string) as ServerFrame);
      } catch {
        // Not a protocol frame; nothing to render.
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return; // superseded by a reconnect
      this.foldStream();
      // A turn the socket dropped will never be answered.
      if (this.awaitingReply) this.offerFallback();
      this.endTurn();
      this.status = "closed";
    };
  }

  disconnect(): void {
    const ws = this.ws;
    this.ws = null;
    this.endTurn();
    ws?.close(1000, "Page closed");
  }

  // With the coach out of reach the reason still counts: the page offers
  // the OK itself instead of leaving the user stuck behind the lock.
  send(content: string): void {
    const trimmed = content.trim();
    if (!trimmed || this.awaitingReply) return;
    const message: ChatMessage = { role: "human", content: trimmed, at: Date.now() };
    this.messages = [...this.messages, message];
    if (this.status === "closed") {
      this.offerFallback();
      return;
    }
    this.awaitingReply = true;
    this.waitForReply();
    if (this.status === "connecting") {
      this.queuedMessage = message;
    } else {
      this.sendMessage(message);
    }
  }

  private sendMessage(message: ChatMessage): void {
    this.ws!.send(JSON.stringify({ type: ClientFrameType.Message, content: message.content, context: this.context }));
  }

  private waitForReply(): void {
    clearTimeout(this.replyTimer);
    this.replyTimer = setTimeout(() => {
      this.foldStream();
      this.offerFallback();
      this.disconnect();
      this.status = "closed";
    }, REPLY_TIMEOUT_MS);
  }

  private endTurn(): void {
    clearTimeout(this.replyTimer);
    this.queuedMessage = null;
    this.awaitingReply = false;
  }

  // Hide everything said so far from this page; the coach's thread keeps it.
  // Not mid-reply, which would leave the reply's OK without its reason.
  clear(now = Date.now()): void {
    if (this.awaitingReply) return;
    this.clearedAt = now;
    this.messages = [];
  }

  // A clicked OK is spent: the page stops showing it.
  takeOffer(index: number): void {
    this.messages = this.messages.map((m, i) => (i === index ? { role: m.role, content: m.content, at: m.at } : m));
  }

  private handleFrame(frame: ServerFrame): void {
    switch (frame.type) {
      case ServerFrameType.History:
        this.messages = historyMessages(frame.messages, this.clearedAt);
        this.status = "open";
        if (this.queuedMessage) {
          const message = this.queuedMessage;
          this.queuedMessage = null;
          this.messages = [...this.messages, message];
          this.sendMessage(message);
        }
        break;
      case ServerFrameType.Chunk:
        if (this.awaitingReply && frame.content) {
          this.streamText += frame.content;
          this.waitForReply();
        }
        break;
      case ServerFrameType.Ok: {
        const offer = offerOf(frame);
        if (offer) this.closeReply({ offer });
        break;
      }
      case ServerFrameType.Ask: {
        const question = questionOf(frame);
        if (question) this.closeReply({ question });
        break;
      }
      case ServerFrameType.Done: {
        if (!this.awaitingReply) break;
        this.foldStream();
        const reply = this.messages.at(-1);
        if (reply?.role !== "ai" || (!reply.content.trim() && !reply.offer)) this.offerFallback();
        this.endTurn();
        break;
      }
      case ServerFrameType.Error:
        this.foldStream();
        this.messages = [...this.messages, { role: "error", content: frame.message, at: Date.now() }];
        if (this.awaitingReply) this.offerFallback();
        this.endTurn();
        break;
    }
  }

  // An OK or a question closes the turn's reply; a turn with no text gets an
  // empty one.
  private closeReply(ending: Pick<ChatMessage, "offer" | "question">): void {
    if (!this.awaitingReply) return;
    this.waitForReply();
    this.foldStream();
    const last = this.messages[this.messages.length - 1];
    this.messages =
      last?.role === "ai"
        ? [...this.messages.slice(0, -1), { ...last, ...ending }]
        : [...this.messages, { role: "ai", content: "", at: Date.now(), ...ending }];
  }

  private offerFallback(): void {
    const now = Date.now();
    this.messages = [...this.messages, { role: "notice", content: FALLBACK_NOTICE, at: now, offer: fallbackOffer(now) }];
  }

  // Move whatever has streamed so far into the message list, so a close or
  // error mid-turn never loses text.
  private foldStream(): void {
    if (this.streamText) {
      this.messages = [...this.messages, { role: "ai", content: this.streamText, at: Date.now() }];
      this.streamText = "";
    }
  }
}
