import { lockStatus } from "@/lib/lock";
import { getStorage } from "@/lib/storage";
import { blockedTelegramChannel, TELEGRAM_HOST } from "@/lib/telegram";

interface BlockOptions {
  tabId: number
  url: string
}

// What blockPage did, so the caller can report a temptation when it blocked.
export interface BlockResult {
  blocked: boolean
  target: string
}

// Agents such as Kimi create the tab before attaching their debugger. Give
// only newly created tabs a bounded grace period; existing tabs do not wait.
const ATTACH_GRACE_MS = 1000;
const ATTACH_POLL_MS = 50;
const newTabs = new Map<number, number>();
const pendingChecks = new Map<number, symbol>();

export function noteTabCreated(tabId: number): void {
  newTabs.set(tabId, Date.now() + ATTACH_GRACE_MS);
  setTimeout(() => newTabs.delete(tabId), ATTACH_GRACE_MS);
}

export function cancelPendingBlock(tabId: number): void {
  pendingChecks.delete(tabId);
}

export function forgetTab(tabId: number): void {
  cancelPendingBlock(tabId);
  newTabs.delete(tabId);
  void browser.storage.session?.remove(pageKey(tabId)).catch(() => {});
}

async function hasDebugger(tabId: number, isCurrent: () => boolean): Promise<boolean> {
  // Firefox has no debugger API. Coach only observes attachments; it never
  // attaches to a tab or interferes with the agent's debugging connection.
  if (!browser.debugger?.getTargets) return false;

  while (isCurrent()) {
    try {
      const targets = await browser.debugger.getTargets();
      if (targets.some(target => target.tabId === tabId && target.attached)) return true;
    } catch (error) {
      // A missing permission or API failure must not turn off blocking.
      console.warn("[coach] Could not check debugger attachment", error);
      return false;
    }

    const remaining = (newTabs.get(tabId) ?? 0) - Date.now();
    if (remaining <= 0) return false;
    await new Promise(resolve => setTimeout(resolve, Math.min(ATTACH_POLL_MS, remaining)));
  }
  return false;
}

async function blockedSite(url: string): Promise<string | undefined> {
  const { whitelist, ...times } = await getStorage('focus_until', 'release_until', 'whitelist');
  if (lockStatus(times, Date.now()).state === "released" || !URL.canParse(url)) return;
  const parsed = new URL(url);
  const channel = blockedTelegramChannel(parsed, whitelist);
  if (channel) return channel;
  if (!whitelist.some(site => url.includes(site))) return parsed.hostname;
}

function pageKey(tabId: number): string {
  return "previous_allowed_page:" + tabId;
}

export async function rememberAllowedPage(tabId: number, url: string): Promise<void> {
  if (!/^https?:\/\//.test(url) || !URL.canParse(url)) return;
  try {
    if (await blockedSite(url)) return;
    await browser.storage.session.set({ [pageKey(tabId)]: url });
  } catch {
    // Back can still leave the lock screen if session storage is unavailable.
  }
}

export async function backDestination(tabId: number | undefined, blockedUrl: string): Promise<string> {
  if (tabId !== undefined) {
    try {
      const key = pageKey(tabId);
      const entry = (await browser.storage.session.get(key))[key];
      if (typeof entry === "string" && entry !== blockedUrl && /^https?:\/\//.test(entry) &&
          URL.canParse(entry) && !(await blockedSite(entry))) {
        return entry;
      }
    } catch {
      // Treat an unreadable session as a tab without a previous page.
    }
  }
  return "about:blank";
}

export function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

// Where the chat page sends the user back once the lock opens. The redirect
// carries the full URL, so returning lands on the page that was asked for,
// not just its site. Only web pages come back out: anything else is ignored.
export function blockedTargetOf(search: string): { url: string; host: string } | null {
  const params = new URLSearchParams(search);
  const url = params.get("blocked") ?? "";
  if (!/^https?:\/\//.test(url)) return null;
  const host = hostnameOf(url);
  const channel = params.get("channel") ?? "";
  if (host === TELEGRAM_HOST && /^@[a-z0-9_]{1,32}$/.test(channel)) return { url, host: channel };
  return host ? { url, host } : null;
}

export async function blockPage(options: BlockOptions): Promise<BlockResult> {
  const notBlocked: BlockResult = { blocked: false, target: "" };
  const { tabId, url } = options;
  const check = Symbol();
  pendingChecks.set(tabId, check);
  const isCurrent = () => pendingChecks.get(tabId) === check;

  try {
    if (!(await blockedSite(url)) || !isCurrent()) return notBlocked;
    // A tab that was already open when Coach loaded may have a committed
    // page before the lock, even though we never saw its navigation event.
    const previous = (await browser.tabs.get(tabId).catch(() => undefined))?.url;
    if (isCurrent() && previous && previous !== url) await rememberAllowedPage(tabId, previous);
    if (await hasDebugger(tabId, isCurrent)) return notBlocked;

    // The grace period may span another navigation, a tab closing, a release,
    // or a whitelist edit. Never redirect using a superseded decision.
    if (!isCurrent()) return notBlocked;
    const target = await blockedSite(url);
    if (!target || !isCurrent()) return notBlocked;

    const channel = target.startsWith("@") ? "&channel=" + encodeURIComponent(target) : "";
    const chatUrl = `${browser.runtime.getURL('/chat.html')}?blocked=${encodeURIComponent(url)}${channel}`;
    try {
      await browser.tabs.update(tabId, { url: chatUrl });
      return { blocked: true, target };
    } catch {
      // The tab can disappear between the last check and the redirect.
      return notBlocked;
    }
  } finally {
    if (isCurrent()) pendingChecks.delete(tabId);
  }
}
