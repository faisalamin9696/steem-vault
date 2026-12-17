import { listen, type UnlistenFn } from "@tauri-apps/api/event";

/** Why the OS asked the wallet to lock. */
export type OsLockReason = "session-lock" | "suspend" | "resume" | "sleep-gap";

/** A wall-clock jump this large means the machine was suspended. */
const SLEEP_GAP_MS = 20_000;
/** How often the wall clock is sampled for the sleep fallback. */
const GAP_TICK_MS = 5_000;

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** The wallet runs on a mobile OS, where the OS freezes JS timers once the
 * app leaves the foreground. */
export function isMobilePlatform(): boolean {
  return (
    typeof navigator !== "undefined" &&
    /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
  );
}

/**
 * Subscribe to operating-system lock and suspend signals.
 *
 * On Windows the Rust backend forwards `os-session-lock`, `os-suspend` and
 * `os-resume`. A wall-clock fallback covers other platforms (and a missed
 * native event): a suspended machine freezes timers, so the first tick after a
 * long gap means we just woke up.
 *
 * Returns an unsubscribe function.
 */
export function listenForOsLock(
  onLock: (reason: OsLockReason) => void,
): () => void {
  let disposed = false;
  const unlisteners: UnlistenFn[] = [];

  const lock = (reason: OsLockReason) => {
    if (!disposed) onLock(reason);
  };

  if (isTauriRuntime()) {
    const nativeEvents: Array<[string, OsLockReason]> = [
      ["os-session-lock", "session-lock"],
      ["os-suspend", "suspend"],
      // A missed suspend event still locks on resume.
      ["os-resume", "resume"],
    ];

    for (const [event, reason] of nativeEvents) {
      void listen(event, () => lock(reason))
        .then((unlisten) => {
          if (disposed) unlisten();
          else unlisteners.push(unlisten);
        })
        .catch(() => {
          // The native bridge is best-effort; the timer fallback still runs.
        });
    }
  }

  // Wall-clock time advances during sleep, but the monotonic clock does not on
  // suspend-aware platforms (macOS/Linux). Comparing the two separates real
  // sleep from ordinary background timer throttling.
  let lastWall = Date.now();
  let lastPerf = performance.now();
  let pendingSleepLock = false;

  const timer = window.setInterval(() => {
    const wall = Date.now();
    const perf = performance.now();
    const wallGap = wall - lastWall;
    const perfGap = perf - lastPerf;
    lastWall = wall;
    lastPerf = perf;

    // Background windows throttle timers, which is not a sleep. A real sleep
    // shows up as wall-clock time that the monotonic clock did not experience.
    if (wallGap - perfGap < SLEEP_GAP_MS) return;

    if (document.visibilityState === "visible") {
      lock("sleep-gap");
    } else {
      // Lock as soon as the window becomes visible again.
      pendingSleepLock = true;
    }
  }, GAP_TICK_MS);

  const handleVisibility = () => {
    if (document.visibilityState !== "visible") return;
    lastWall = Date.now();
    lastPerf = performance.now();
    if (pendingSleepLock) {
      pendingSleepLock = false;
      lock("sleep-gap");
    }
  };
  document.addEventListener("visibilitychange", handleVisibility);

  return () => {
    disposed = true;
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", handleVisibility);
    for (const unlisten of unlisteners) unlisten();
    unlisteners.length = 0;
  };
}
