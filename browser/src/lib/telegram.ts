export const TELEGRAM_HOST = "web.telegram.org";

export interface TelegramBlock {
  line: string;
  username: string;
  channelId?: string;
}

export function telegramBlockRules(lines: string[]): TelegramBlock[] {
  return lines.flatMap(line => {
    const match = /^!telegram\s+@([a-z0-9_]{1,32})(?:\s+([1-9]\d*))?$/i.exec(line);
    return match ? [{ line, username: match[1].toLowerCase(), channelId: match[2] }] : [];
  });
}

function telegramPeer(url: URL): string {
  let hash: string;
  try {
    hash = decodeURIComponent(url.hash.slice(1));
  } catch {
    return "";
  }
  const handle = /^(@[a-z0-9_]{1,32})(?=$|[/?])/i.exec(hash);
  if (handle) return handle[1].toLowerCase();
  // Web K and Web A use different numeric peer IDs. A suffix can identify
  // a message or a thread, so match just the leading peer.
  const peer = /^(-\d+)(?=$|[/?_])/.exec(hash);
  if (peer) return peer[1];

  const hashQuery = url.hash.split("?")[1] ?? url.hash.slice(1);
  const address = new URLSearchParams(hashQuery).get("tgaddr") ?? url.searchParams.get("tgaddr");
  if (!address) return "";
  try {
    const link = new URL(address);
    if (link.protocol !== "tg:") return "";
    if (link.hostname === "resolve") return "@" + (link.searchParams.get("domain") ?? "").toLowerCase();
    if (link.hostname === "privatepost") return "-" + (link.searchParams.get("channel") ?? "");
  } catch {
    return "";
  }
  return "";
}

export function blockedTelegramChannel(url: URL, lines: string[]): string | undefined {
  if (url.hostname !== TELEGRAM_HOST) return;
  const peer = telegramPeer(url);
  if (!peer) return;
  const rule = telegramBlockRules(lines).find(({ username, channelId }) =>
    peer === "@" + username || (channelId !== undefined && (peer === "-" + channelId || peer === "-100" + channelId))
  );
  return rule ? "@" + rule.username : undefined;
}
