import { useEffect, useSyncExternalStore } from "react";

/**
 * Avatar loading for Steem accounts.
 *
 * Steemit's avatar endpoint is shared by every client, so hammering it for the
 * same account on every render is wasteful. This module keeps a single
 * in-memory cache for the lifetime of the session:
 *
 *  - one network request per username (in-flight requests are de-duplicated),
 *  - failed lookups are cached too, so a broken account is never retried in a
 *    loop,
 *  - components subscribe through `useAvatar`, so every avatar of the same
 *    account re-renders together once the image is ready,
 *  - `clearAvatarCache()` drops everything and is called on manual refresh.
 *
 * Images are preloaded with `new Image()` instead of relying on `<img src>`,
 * which lets us distinguish "loading" from "failed" and render initials as a
 * stable fallback.
 */

const AVATAR_ENDPOINT = "https://steemitimages.com/u";

export type AvatarStatus = "idle" | "loading" | "loaded" | "error";

export interface AvatarState {
  status: AvatarStatus;
  /** Resolved image URL once `status === "loaded"`, otherwise `null`. */
  url: string | null;
}

const IDLE_STATE: AvatarState = Object.freeze({ status: "idle", url: null });
const LOADING_STATE: AvatarState = Object.freeze({ status: "loading", url: null });
const ERROR_STATE: AvatarState = Object.freeze({ status: "error", url: null });

const cache = new Map<string, AvatarState>();
const inFlight = new Map<string, Promise<AvatarState>>();
const listeners = new Set<() => void>();

/**
 * Errors are cached briefly instead of forever: a transient network failure or
 * a rate limit should not force initials for the entire session.
 */
const errorTimes = new Map<string, number>();
const ERROR_RETRY_MS = 2 * 60 * 1000;

/**
 * Incremented on every cache clear. In-flight requests started before a clear
 * are resolved but no longer written back into the fresh cache.
 */
let generation = 0;

function normalizeUsername(username: string): string {
  return username.trim().toLowerCase();
}

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function storeState(username: string, state: AvatarState): void {
  cache.set(username, state);
  emit();
}

/** Canonical Steem avatar URL for a username. */
export function getAvatarUrl(username: string): string | null {
  const key = normalizeUsername(username);
  if (!key) return null;
  return `${AVATAR_ENDPOINT}/${encodeURIComponent(key)}/avatar/small`;
}

/**
 * Avatar candidates in preference order. The small variant is used first and
 * the full-size endpoint is a fallback for accounts where it is unavailable.
 */
export function getAvatarUrls(username: string): string[] {
  const key = normalizeUsername(username);
  if (!key) return [];
  const encoded = encodeURIComponent(key);
  return [
    `${AVATAR_ENDPOINT}/${encoded}/avatar/small`,
    `${AVATAR_ENDPOINT}/${encoded}/avatar`,
  ];
}

/** Current cached state for a username (safe to call during render). */
export function getAvatarState(username: string): AvatarState {
  const key = normalizeUsername(username);
  if (!key) return IDLE_STATE;
  return cache.get(key) ?? IDLE_STATE;
}

function loadImage(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => resolve(true);
    image.onerror = () => resolve(false);
    image.referrerPolicy = "no-referrer";
    image.decoding = "async";
    image.src = url;
  });
}

/**
 * Load an avatar exactly once per session (or until the cache is cleared).
 * Concurrent callers share the same promise.
 */
export function loadAvatar(username: string): Promise<AvatarState> {
  const key = normalizeUsername(username);
  if (!key) return Promise.resolve(IDLE_STATE);

  const cached = cache.get(key);
  if (cached?.status === "loaded") return Promise.resolve(cached);
  if (cached?.status === "error") {
    const failedAt = errorTimes.get(key) ?? 0;
    if (Date.now() - failedAt < ERROR_RETRY_MS) return Promise.resolve(cached);
  }

  const pending = inFlight.get(key);
  if (pending) return pending;

  const urls = getAvatarUrls(key);
  if (urls.length === 0) return Promise.resolve(IDLE_STATE);

  const startedAt = generation;
  let resolveRequest!: (state: AvatarState) => void;
  const request = new Promise<AvatarState>((resolve) => {
    resolveRequest = resolve;
  });
  inFlight.set(key, request);
  storeState(key, LOADING_STATE);

  const finish = (state: AvatarState) => {
    if (inFlight.get(key) === request) inFlight.delete(key);
    // A refresh cleared the cache while this request was running: keep the
    // result for the caller but do not repopulate the new cache.
    if (startedAt === generation) {
      if (state.status === "error") errorTimes.set(key, Date.now());
      else errorTimes.delete(key);
      storeState(key, state);
    }
    resolveRequest(state);
  };

  if (typeof Image === "undefined") {
    finish(ERROR_STATE);
    return request;
  }

  void (async () => {
    for (const url of urls) {
      if (startedAt !== generation) break;
      const ok = await loadImage(url);
      if (ok) {
        finish({ status: "loaded", url });
        return;
      }
    }
    finish(ERROR_STATE);
  })();

  return request;
}

/** Fire-and-forget preload; never rejects. */
export function preloadAvatar(username: string): void {
  void loadAvatar(username).catch(() => undefined);
}

/**
 * Drop every cached avatar and abort cache writes from in-flight requests.
 * Call this from the manual refresh action so a fresh session starts clean.
 */
export function clearAvatarCache(): void {
  generation += 1;
  cache.clear();
  inFlight.clear();
  errorTimes.clear();
  emit();
}

/** Two-letter initials, supporting dotted/dashed Steem usernames. */
export function getInitials(username: string): string {
  const clean = username.trim();
  if (!clean) return "?";
  const parts = clean.split(/[.\-_]+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}

/** Deterministic gradient for the initials fallback. */
export function getAvatarGradient(username: string): string {
  const clean = username.trim().toLowerCase();
  let hash = 0;
  for (let i = 0; i < clean.length; i += 1) {
    hash = clean.charCodeAt(i) + ((hash << 5) - hash);
  }
  const hue = Math.abs(hash) % 360;
  const hue2 = (hue + 38) % 360;
  return `linear-gradient(135deg, hsl(${hue} 72% 55%), hsl(${hue2} 72% 44%))`;
}

/** Subscribe to a username's avatar state and load it on first mount. */
export function useAvatar(username: string): AvatarState {
  const key = normalizeUsername(username);

  const state = useSyncExternalStore(
    subscribe,
    () => getAvatarState(key),
    () => IDLE_STATE,
  );

  // Re-run the loader after a cache clear so mounted avatars repopulate.
  const revision = useSyncExternalStore(
    subscribe,
    () => generation,
    () => 0,
  );

  useEffect(() => {
    if (key) void loadAvatar(key);
  }, [key, revision]);

  return state;
}
