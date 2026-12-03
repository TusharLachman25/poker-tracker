/**
 * The phone itself, at the table: a sound and a buzz when it's your turn,
 * and keeping the screen on while you're sitting down.
 */

// --- Sound -----------------------------------------------------------------

const SOUND_KEY = 'poker-tracker/poker-sound/v1';

/** Per phone, on unless turned off. */
export function soundEnabled(): boolean {
  try {
    return localStorage.getItem(SOUND_KEY) !== 'off';
  } catch {
    return true;
  }
}

export function setSoundEnabled(on: boolean): void {
  try {
    localStorage.setItem(SOUND_KEY, on ? 'on' : 'off');
  } catch {
    // Private mode: it lasts as long as the app stays open.
  }
}

type AudioCtor = typeof AudioContext;
let ctx: AudioContext | null = null;

/**
 * Browsers only let a page make sound once it's been tapped, so the table
 * screen calls this on every tap (it's cheap once done) and once when it
 * opens, which is enough on its own where an earlier tap still counts. On a
 * phone it has to be the end of a tap -- a click, touchend or pointerup -- as
 * a finger going down doesn't count. The "ambient" audio session (Safari
 * 16.4+) mixes with whatever else is playing -- music, a call -- and stays
 * silent while an iPhone's silent switch is on.
 */
export function unlockSound(): void {
  try {
    const nav = navigator as Navigator & { audioSession?: { type: string } };
    if (nav.audioSession && nav.audioSession.type !== 'ambient') nav.audioSession.type = 'ambient';
    const Ctor: AudioCtor | undefined =
      window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext;
    if (!Ctor) return;
    ctx ??= new Ctor();
    // Safari also has "interrupted": a call, or the phone being locked.
    if (ctx.state === 'running' || ctx.state === 'closed') return;
    void ctx.resume().catch(() => {});
    // Older iPhones only count sound as started once something has played,
    // and one silent sample is enough.
    const blip = ctx.createBufferSource();
    blip.buffer = ctx.createBuffer(1, 1, 22050);
    blip.connect(ctx.destination);
    blip.start(0);
  } catch {
    // No sound, then. Nothing else depends on it.
  }
}

/** One soft note: a quick rise and a decay, so it rings rather than clicks. */
function note(at: number, freq: number, length: number, volume: number): void {
  if (!ctx) return;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(volume, at + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + length);
  osc.connect(gain).connect(ctx.destination);
  osc.start(at);
  osc.stop(at + length + 0.02);
}

function play(kind: 'turn' | 'hurry'): void {
  if (!ctx) return;
  const t = ctx.currentTime + 0.01;
  if (kind === 'turn') {
    note(t, 880, 0.16, 0.2);
    note(t + 0.14, 1318.5, 0.24, 0.2);
  } else {
    note(t, 587.3, 0.09, 0.14);
    note(t + 0.17, 587.3, 0.09, 0.14);
  }
}

/** How late a chime can be and still be worth playing. */
const STALE_MS = 1500;

/**
 * 'turn': a rising two-note chime. 'hurry': two low pips as time runs out.
 * Locking the phone or taking a call pauses the page's sound; a page that's
 * been allowed sound once may ask for it back without a tap, so try, but
 * skip the chime if that takes too long: late is worse than not at all.
 */
export function chime(kind: 'turn' | 'hurry'): void {
  if (!soundEnabled() || !ctx || ctx.state === 'closed') return;
  if (ctx.state === 'running') {
    play(kind);
    return;
  }
  const asked = Date.now();
  ctx.resume().then(
    () => {
      if (Date.now() - asked < STALE_MS && ctx?.state === 'running') play(kind);
    },
    () => {},
  );
}

/** A buzz, where the phone allows it (Android does; iPhones don't). */
export function buzz(pattern: number | number[]): void {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    // Not supported.
  }
}

// --- Keeping the screen on ---------------------------------------------------

interface KeepAwakePlugin {
  keepAwake(): Promise<void>;
  allowSleep(): Promise<void>;
}

const isNative = (): boolean =>
  Boolean(
    (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.(),
  );

let plugin: Promise<KeepAwakePlugin | null> | null = null;

/** The Android app's own plugin (see KeepAwakePlugin.java), loaded only there. */
function keepAwakePlugin(): Promise<KeepAwakePlugin | null> {
  plugin ??= import('@capacitor/core')
    .then(({ registerPlugin }) => registerPlugin<KeepAwakePlugin>('KeepAwake'))
    .catch(() => null);
  return plugin;
}

/**
 * Keep the screen on until the returned function is called. In the Android
 * app that's a native call (its WebView has no wake lock); in a browser, the
 * Screen Wake Lock API, taken again whenever the app comes back to the front.
 */
export function keepScreenOn(): () => void {
  let done = false;

  if (isNative()) {
    void keepAwakePlugin().then((p) => {
      if (!done) void p?.keepAwake().catch(() => {});
    });
    return () => {
      done = true;
      void keepAwakePlugin().then((p) => p?.allowSleep().catch(() => {}));
    };
  }

  if (!('wakeLock' in navigator)) return () => {};
  let lock: WakeLockSentinel | null = null;
  const take = async () => {
    try {
      const next = await navigator.wakeLock.request('screen');
      // Stood up while it was being granted: let it go again.
      if (done) void next.release().catch(() => {});
      else lock = next;
    } catch {
      // Battery saver, or not allowed: the screen may dim, that's all.
    }
  };
  const onVisible = () => {
    if (document.visibilityState === 'visible' && !done) void take();
  };
  void take();
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    done = true;
    document.removeEventListener('visibilitychange', onVisible);
    void lock?.release().catch(() => {});
  };
}
