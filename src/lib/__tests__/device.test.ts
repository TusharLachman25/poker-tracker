import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The sound and the screen at the table. Phones are the whole point of this
 * code and the tests run in Node, so the browser's audio and wake lock are
 * stand-ins that record what they were asked to do.
 */

class FakeAudio {
  static made: FakeAudio[] = [];
  static startState = 'suspended';
  state = FakeAudio.startState;
  /** How long the browser takes to give the sound back. */
  resumeDelay = 0;
  resumes = 0;
  blips = 0;
  currentTime = 0;
  sampleRate = 48_000;
  destination = {};
  notes: number[] = [];

  constructor() {
    FakeAudio.made.push(this);
  }

  resume(): Promise<void> {
    this.resumes++;
    return new Promise((done) =>
      setTimeout(() => {
        this.state = 'running';
        done();
      }, this.resumeDelay),
    );
  }

  createOscillator() {
    const osc = {
      type: '',
      frequency: {
        value: 0,
        setValueAtTime: (v: number) => void (osc.frequency.value = v),
        exponentialRampToValueAtTime: () => {},
      },
      connect: <T>(next: T) => next,
      start: () => this.notes.push(osc.frequency.value),
      stop: () => {},
    };
    return osc;
  }

  createGain() {
    return { gain: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} }, connect: <T>(next: T) => next };
  }

  createBiquadFilter() {
    return {
      type: '',
      frequency: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} },
      Q: { value: 0 },
      connect: <T>(next: T) => next,
    };
  }

  createBuffer(_channels = 1, length = 1, sampleRate = 48_000) {
    return { sampleRate, getChannelData: () => new Float32Array(length) };
  }

  /** Noise and the silent unlock sample both start one of these. */
  createBufferSource() {
    return { buffer: null as unknown, connect: <T>(next: T) => next, start: () => void this.blips++, stop: () => {} };
  }
}

const SOUND_KEY = 'poker-tracker/poker-sound/v1';
let storage: Map<string, string>;
let nav: Record<string, unknown>;

/** A fresh copy of the module, as if the app had just opened. */
async function load(startState = 'suspended') {
  vi.resetModules();
  FakeAudio.made = [];
  FakeAudio.startState = startState;
  return import('../poker/device');
}

beforeEach(() => {
  vi.useFakeTimers();
  storage = new Map();
  nav = { audioSession: { type: 'auto' } };
  vi.stubGlobal('window', { AudioContext: FakeAudio });
  vi.stubGlobal('navigator', nav);
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.doUnmock('@capacitor/core');
});

describe('the turn sound', () => {
  it('stays quiet until someone has tapped the table', async () => {
    const d = await load();
    d.chime('turn');
    expect(FakeAudio.made).toHaveLength(0);
  });

  it('wakes up on a tap, as ambient sound so an iPhone on silent stays quiet', async () => {
    const d = await load('suspended');
    d.unlockSound();
    const ctx = FakeAudio.made[0];
    expect((nav.audioSession as { type: string }).type).toBe('ambient');
    expect(ctx.resumes).toBe(1);
    expect(ctx.blips).toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.state).toBe('running');

    // Every tap calls it again; once it's going, that costs nothing.
    d.unlockSound();
    expect(FakeAudio.made).toHaveLength(1);
    expect(ctx.resumes).toBe(1);

    d.chime('turn');
    expect(ctx.notes).toEqual([880, 1318.5]);
    d.chime('hurry');
    expect(ctx.notes.slice(2)).toEqual([587.3, 587.3]);
  });

  it('asks for the sound back after the phone locks, and skips a chime that would come late', async () => {
    const d = await load('running');
    d.unlockSound();
    const ctx = FakeAudio.made[0];

    ctx.state = 'interrupted';
    ctx.resumeDelay = 200;
    d.chime('hurry');
    expect(ctx.notes).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(ctx.notes).toEqual([587.3, 587.3]);

    ctx.state = 'suspended';
    ctx.resumeDelay = 5_000;
    d.chime('turn');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ctx.state).toBe('running');
    expect(ctx.notes).toEqual([587.3, 587.3]);
  });

  it('can be switched off on one phone, and remembers', async () => {
    const d = await load('running');
    d.unlockSound();
    const ctx = FakeAudio.made[0];
    expect(d.soundEnabled()).toBe(true);

    d.setSoundEnabled(false);
    expect(storage.get(SOUND_KEY)).toBe('off');
    d.chime('turn');
    expect(ctx.notes).toEqual([]);

    d.setSoundEnabled(true);
    d.chime('turn');
    expect(ctx.notes).toEqual([880, 1318.5]);
  });

  it('gives up quietly where there is no sound at all', async () => {
    vi.stubGlobal('window', {});
    const d = await load();
    expect(() => d.unlockSound()).not.toThrow();
    expect(() => d.chime('turn')).not.toThrow();
  });
});

describe('the sounds of cards and chips', () => {
  it('play once the sound is going, under the same switch as the chime', async () => {
    const d = await load('running');
    d.sfx('chip');
    expect(FakeAudio.made).toHaveLength(0);

    d.unlockSound();
    const ctx = FakeAudio.made[0];
    d.sfx('check');
    // Two knocks on the table.
    expect(ctx.notes).toEqual([150, 150]);
    const noise = ctx.blips;
    d.sfx('deal');
    expect(ctx.blips).toBe(noise + 1);
    d.sfx('win');
    expect(ctx.notes.slice(2)).toEqual([1046.5, 1318.5, 1568]);

    d.setSoundEnabled(false);
    d.sfx('win');
    d.sfx('chips');
    expect(ctx.notes).toHaveLength(5);
    expect(ctx.blips).toBe(noise + 1);
  });

  it('never wait for the sound to come back: they belong to the moment', async () => {
    const d = await load('running');
    d.unlockSound();
    const ctx = FakeAudio.made[0];
    ctx.state = 'interrupted';
    d.sfx('win');
    await vi.advanceTimersByTimeAsync(100);
    expect(ctx.resumes).toBe(0);
    expect(ctx.notes).toEqual([]);
  });
});

describe('keeping the screen on', () => {
  it('in a browser, holds a wake lock while sitting and lets it go after', async () => {
    const release = vi.fn(() => Promise.resolve());
    const request = vi.fn(() => Promise.resolve({ release }));
    nav.wakeLock = { request };
    const listeners = new Map<string, () => void>();
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: (e: string, f: () => void) => listeners.set(e, f),
      removeEventListener: (e: string) => listeners.delete(e),
    });
    const d = await load();

    const stop = d.keepScreenOn();
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledWith('screen');

    // The browser drops the lock whenever the app goes to the background.
    listeners.get('visibilitychange')?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(2);

    stop();
    expect(release).toHaveBeenCalled();
    expect(listeners.has('visibilitychange')).toBe(false);
  });

  it('lets go of a lock that only arrives after standing up', async () => {
    const release = vi.fn(() => Promise.resolve());
    let grant: (lock: { release: () => Promise<void> }) => void = () => {};
    nav.wakeLock = { request: () => new Promise((done) => (grant = done)) };
    vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {} });
    const d = await load();

    const stop = d.keepScreenOn();
    stop();
    grant({ release });
    await vi.advanceTimersByTimeAsync(0);
    expect(release).toHaveBeenCalled();
  });

  it('in the Android app, asks the app itself, and lets the screen sleep again after', async () => {
    const calls: string[] = [];
    vi.doMock('@capacitor/core', () => ({
      registerPlugin: () => ({
        keepAwake: () => (calls.push('keepAwake'), Promise.resolve()),
        allowSleep: () => (calls.push('allowSleep'), Promise.resolve()),
      }),
    }));
    vi.stubGlobal('window', { Capacitor: { isNativePlatform: () => true } });
    const d = await load();

    const stop = d.keepScreenOn();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['keepAwake']);
    stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['keepAwake', 'allowSleep']);

    // Standing straight back up: it never turns the screen-on flag on at all.
    const quick = d.keepScreenOn();
    quick();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['keepAwake', 'allowSleep', 'allowSleep']);
  });
});
