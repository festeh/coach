import type { FocusingMessage } from "@/lib/background/types";

// When the focus session and the release end, ms epoch; 0 when there is none.
// The server sends seconds left, and only when something changes, so the
// moments are what gets stored: they stay true while nothing arrives.
export interface LockTimes {
  focus_until: number;
  release_until: number;
}

export interface LockStatus {
  state: "locked" | "focus" | "released";
  // Seconds until the state ends; 0 when locked, which has no end.
  left: number;
}

export function lockTimes(message: FocusingMessage, now: number): LockTimes {
  const { focusing, focus_time_left, agent_release_time_left } = message;
  return {
    focus_until: focusing ? now + focus_time_left * 1000 : 0,
    release_until: agent_release_time_left === null ? 0 : now + agent_release_time_left * 1000
  };
}

// A focus session keeps pages shut even while a release runs, so it goes first.
export function lockStatus({ focus_until, release_until }: LockTimes, now: number): LockStatus {
  const left = (until: number) => Math.ceil((until - now) / 1000);
  if (focus_until > now) return { state: "focus", left: left(focus_until) };
  if (release_until > now) return { state: "released", left: left(release_until) };
  return { state: "locked", left: 0 };
}
