import { useEffect, useRef } from 'react'
import {
  command,
  destroy,
  getProperty,
  init,
  listenEvents,
  setProperty,
  type MpvEvent,
  type MpvObservableProperty
} from 'tauri-plugin-libmpv-api'
import type { AndroidCastState } from '../lib/tauri'
import { pathKey } from '../lib/types'

const OBSERVED_PROPERTIES = [
  ['time-pos', 'double', 'none']
] as const satisfies readonly MpvObservableProperty[]

/**
 * Drift past this and the audio is seeked to the phone's position outright. A seek is audible —
 * a repeated or skipped moment — so it is reserved for real detours (missed reports, track
 * changes); everything smaller is closed by the rate correction below.
 */
const DRIFT_SEEK_LIMIT = 1.5
/**
 * Drift past this starts a brief rate correction. A normal report round-trip already leaves the
 * computer a few tenths of a second behind the phone, so the threshold must be wider than that:
 * bending the speed for ordinary report latency would keep mpv's time-stretching filter engaged
 * the whole time, which makes the audio sound drawn out and smears the bass.
 */
const RATE_ADJUST_MIN = 0.35
/** While a correction is running, settle back to exact speed once drift falls inside this band. */
const RATE_RELEASE_MIN = 0.1
/** Seconds of drift the rate correction closes per second of playback (the catch-up speed). */
const RATE_WINDOW = 12
/**
 * The drift correction is never bent by more than this fraction. With pitch correction off the
 * bend is plain resampling, so it moves the pitch as well: 1% is about a sixth of a semitone and
 * stays under the ear, while a wider bend is heard as the voice wandering. Closing a gap then
 * takes longer, which is why the seek and wait limits above are what really hold the audio to
 * the phone.
 */
const RATE_MAX_DELTA = 0.01
/**
 * Smallest change in the effective rate worth writing to mpv. Every write re-runs mpv's audio
 * resampler setup, and a stream of tiny writes is heard as a faint roughness, so a correction
 * that would move the rate by less than this is left alone.
 */
const SPEED_WRITE_MIN = 0.002
/** While paused, positions are exact, so a smaller mismatch is worth a silent seek. */
const PAUSE_ALIGN_LIMIT = 0.3
/**
 * The phone's position is only a clock while it moves. A snapshot that repeats an old position
 * means the phone stalled to buffer, or its reports are not reaching the desktop; chasing such a
 * position drags the audio backwards and replays what was just heard, so after this long without
 * a moving position the computer stops correcting at all and simply keeps playing.
 */
const STALE_AFTER = 1.5
/**
 * How far the phone's reported position may fall back before it counts as a deliberate seek
 * rather than the ordinary lag of a report that arrived late. Anything smaller is report
 * latency, and rewinding to it is what makes the audio repeat a phrase it has already played.
 */
const BACKWARD_TOLERANCE = 1.0
/** While the computer waits for the phone to catch up, resume once the gap is this small. */
const HOLD_RELEASE = 0.15
/**
 * Waiting for the phone is bounded only so a phone that keeps reporting a position it never
 * advances past cannot silence the audio for good; a real gap closes at one second per second,
 * so the cap is generous. A phone that stops reporting at all is released by the stale clock
 * above long before this runs out.
 */
const HOLD_MAX = 12

interface Engine {
  ready: boolean
  token: string
  expectedPath: string
  loaded: boolean
  position: number
  /** The playback rate the cast state asks for. */
  baseRate: number
  /** The drift-correction multiplier currently folded into the effective rate. */
  factor: number
  /** The effective rate last written to mpv, so redundant writes are skipped. */
  speed: number
  /** Whether mpv's pitch-preserving time-stretch filter is currently enabled. */
  pitchCorrect: boolean
  volume: number
  mute: boolean
  paused: boolean
  /** The phone's reported position at the last snapshot that moved it. */
  phonePos: number
  /** When that position last moved, in `performance.now()` milliseconds. */
  phoneAt: number
  /** Whether any phone position has been seen for the loaded file. */
  phoneSeen: boolean
  /** True while the audio waits for the phone to catch up instead of rewinding to it. */
  holding: boolean
  /** When the current wait started, in `performance.now()` milliseconds. */
  holdSince: number
  chain: Promise<void>
}

function freshEngine(): Engine {
  return {
    ready: false,
    token: '',
    expectedPath: '',
    loaded: false,
    position: 0,
    baseRate: -1,
    factor: 1,
    speed: -1,
    pitchCorrect: false,
    volume: -1,
    mute: false,
    paused: true,
    phonePos: 0,
    phoneAt: 0,
    phoneSeen: false,
    holding: false,
    holdSince: 0,
    chain: Promise.resolve()
  }
}

function clampRate(rate: number): number {
  if (!Number.isFinite(rate) || rate <= 0) return 1
  return Math.min(12, Math.max(0.25, rate))
}

function clampVolume(volume: number): number {
  if (!Number.isFinite(volume)) return 100
  return Math.round(Math.min(1, Math.max(0, volume)) * 100)
}

/**
 * Whether the phone's clock is moving. `playing` is what the desktop asked for; the audio must
 * follow what the phone is really doing, or it runs ahead during a stall and then has to rewind
 * — which is heard as a phrase being played twice.
 */
function phoneAdvancing(state: AndroidCastState): boolean {
  return state.playing && !state.ended && state.ready && !state.buffering
}

function enqueue(engine: Engine, task: () => Promise<void>) {
  engine.chain = engine.chain.then(task).catch(() => {})
}

/** Bring the local audio in line with one snapshot of the cast state. */
function followState(engine: Engine, state: AndroidCastState | null) {
  if (!engine.ready || !state || !state.active || !state.audioOnPc) return
  // Taken before the task is queued: the chain may run it a tick later, and the projection
  // below wants the moment the report arrived, not the moment it is applied.
  const reportAt = performance.now()
  enqueue(engine, async () => {
    if (!engine.ready) return
    if (engine.token !== state.token) {
      engine.token = state.token
      engine.expectedPath = state.path
      engine.loaded = false
      engine.position = state.position
      engine.baseRate = -1
      engine.factor = 1
      engine.speed = -1
      engine.volume = -1
      engine.holding = false
      engine.phoneSeen = false
      engine.phonePos = 0
      engine.phoneAt = reportAt
      await setProperty('pause', true).catch(() => {})
      await command('loadfile', [state.path, 'replace'])
      return
    }
    if (!engine.loaded) return
    const now = performance.now()
    const wanted = state.playing && !state.ended && state.ready
    const advancing = phoneAdvancing(state)
    // A position that falls back this far is a seek somebody asked for; a smaller fallback is
    // only a late report, and following it is what replays a phrase the audio already played.
    const jumpedBack =
      engine.phoneSeen && state.position < engine.phonePos - BACKWARD_TOLERANCE
    if (!engine.phoneSeen || state.position > engine.phonePos || jumpedBack) {
      engine.phoneSeen = true
      engine.phonePos = state.position
      engine.phoneAt = reportAt
    }
    const stale = reportAt - engine.phoneAt > STALE_AFTER

    if (advancing) {
      // A report is a moment in the past; the phone has advanced since it was taken, so the
      // comparison is against the projected "now" position, at the phone's own rate.
      const elapsed = Math.max(0, (now - reportAt) / 1000)
      const phoneNow = Math.max(0, state.position + elapsed * state.rate)
      const drift = engine.position - phoneNow
      if (jumpedBack) {
        // Somebody seeked backwards on purpose: follow it, replay included.
        engine.holding = false
        engine.factor = 1
        engine.position = phoneNow
        await command('seek', [engine.position, 'absolute']).catch(() => {})
      } else if (stale) {
        // No clock to follow (stalled or dropped reports): leave the audio where it is rather
        // than rewinding or skipping it to a position the phone reported long ago.
        engine.holding = false
        engine.factor = 1
      } else if (drift > DRIFT_SEEK_LIMIT) {
        // The audio ran ahead of the phone. Rewinding would replay what was just heard, so wait
        // for the phone to come back instead; the sound stops rather than repeats.
        if (!engine.holding) {
          engine.holding = true
          engine.holdSince = now
        }
        engine.factor = 1
      } else if (drift < -DRIFT_SEEK_LIMIT) {
        // The audio fell far behind: skipping forwards is the only way back in step.
        engine.holding = false
        engine.factor = 1
        engine.position = phoneNow
        await command('seek', [engine.position, 'absolute']).catch(() => {})
      } else {
        if (engine.holding && drift <= HOLD_RELEASE) engine.holding = false
        // Hysteresis: start correcting only past the outer band and return to exact speed
        // inside the inner one, so the speed stays at 1.0 most of the time instead of holding
        // a permanent small offset that keeps a time-stretch filter running.
        const band =
          Math.abs(engine.factor - 1) > 0.001
            ? RATE_RELEASE_MIN
            : RATE_ADJUST_MIN
        if (Math.abs(drift) > band) {
          engine.factor = Math.max(
            1 - RATE_MAX_DELTA,
            Math.min(1 + RATE_MAX_DELTA, 1 - drift / RATE_WINDOW)
          )
        } else {
          engine.factor = 1
        }
      }
      if (engine.holding && now - engine.holdSince > HOLD_MAX) {
        engine.holding = false
      }
    } else {
      engine.holding = false
      engine.factor = 1
      if (!wanted) {
        // Really paused: both positions are exact and stay put, so a quiet seek settles any
        // mismatch without being heard.
        const drift = engine.position - Math.max(0, state.position)
        if (Math.abs(drift) > PAUSE_ALIGN_LIMIT) {
          engine.position = Math.max(0, state.position)
          await command('seek', [engine.position, 'absolute']).catch(() => {})
        }
      }
      // Otherwise the phone is merely stalled (buffering, or not playing yet): the audio pauses
      // where it is and is never dragged back to the frozen position.
    }
    // The effective rate is the cast rate bent by the drift factor; one write covers both a
    // user rate change and the drift correction.
    const base = clampRate(state.rate)
    if (engine.baseRate !== base) {
      engine.baseRate = base
      engine.factor = 1
    }
    // At normal speed the drift bend stays within RATE_MAX_DELTA: resampling (no scaletempo)
    // avoids the stretched feel and low-frequency artifacts of mpv's pitch-preserving time
    // stretch. An explicit non-1x rate keeps pitch correction so 0.5x does not drop an octave.
    const pitchCorrect = Math.abs(base - 1) > 0.001
    if (engine.pitchCorrect !== pitchCorrect) {
      engine.pitchCorrect = pitchCorrect
      await setProperty(
        'audio-pitch-correction',
        pitchCorrect ? 'yes' : 'no'
      ).catch(() => {})
    }
    const speed = base * engine.factor
    if (Math.abs(engine.speed - speed) > SPEED_WRITE_MIN) {
      engine.speed = speed
      await setProperty('speed', speed).catch(() => {})
    }
    const volume = clampVolume(state.volume)
    if (engine.volume !== volume) {
      engine.volume = volume
      await setProperty('volume', volume).catch(() => {})
    }
    const mute = Boolean(state.muted)
    if (engine.mute !== mute) {
      engine.mute = mute
      await setProperty('mute', mute).catch(() => {})
    }
    const paused = !advancing || engine.holding
    if (engine.paused !== paused) {
      engine.paused = paused
      await setProperty('pause', paused).catch(() => {})
    }
  })
}

/**
 * Resampler settings asked for once the engine is up. mpv's own defaults (filter size 16, no
 * interpolation between the polyphase entries) are tuned for speed; the drift correction above
 * bends the rate, which means the audio is resampled rather than passed through, so the better
 * filter is what keeps that bend from sounding coarse. Each one is applied on its own and a
 * failure is ignored: an older libmpv that does not know an option must not cost the audio.
 */
const QUALITY_OPTIONS: readonly (readonly [
  string,
  string | number | boolean
])[] = [
  // FFmpeg's own defaults for the same resampler.
  ['audio-resample-filter-size', 32],
  ['audio-resample-linear', true],
  // Keep a surround track from clipping when it is folded down to the computer's speakers.
  ['audio-normalize-downmix', true]
]

async function applyQualityOptions() {
  for (const [name, value] of QUALITY_OPTIONS) {
    await setProperty(name, value).catch(() => {})
  }
}

/**
 * Only one mpv may live per window, and the plugin silently ignores an init that arrives while
 * another instance is still registered for it. The video pane tears its player down when a cast
 * begins, but that teardown runs in the background — an init that lands inside it leaves the
 * audio owning no player at all, so no sound plays until the checkbox is tapped again. Claim the
 * slot deliberately instead: wait for the old instance to disappear, then make sure ours really
 * exists, asking again if the init was swallowed.
 */
const MPV_FREE_TIMEOUT = 4000
const MPV_INIT_RETRIES = 3
const MPV_INIT_RETRY_DELAY = 250

/** Whether an mpv instance is registered for this window. */
function mpvClaimed(): Promise<boolean> {
  return getProperty<string>('mpv-version', 'string').then(
    () => true,
    () => false
  )
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function claimMpv(): Promise<boolean> {
  const deadline = performance.now() + MPV_FREE_TIMEOUT
  // Wait for whatever mpv still holds this window (a video pane that is being torn down,
  // or our own previous engine) to disappear before asking for the slot.
  while (performance.now() < deadline && (await mpvClaimed())) {
    await wait(100)
  }
  for (let attempt = 0; attempt <= MPV_INIT_RETRIES; attempt++) {
    await init({
      initialOptions: {
        // The plugin skips window embedding when the video output is off, so this mpv
        // stays headless even though the window is showing the cast panel.
        vid: 'no',
        vo: 'null',
        'audio-display': 'no',
        'keep-open': 'yes',
        'force-window': 'no',
        'input-default-bindings': 'no',
        'input-vo-keyboard': 'no',
        'audio-pitch-correction': 'no',
        pause: 'yes'
      },
      observedProperties: OBSERVED_PROPERTIES
    })
    await applyQualityOptions()
    if (await mpvClaimed()) return true
    await wait(MPV_INIT_RETRY_DELAY)
  }
  return false
}

/** Seek to the phone's place and apply the settling state once mpv has opened the file. */
function applyFileLoaded(
  engine: Engine,
  stateRef: { current: AndroidCastState | null }
) {
  const state = stateRef.current
  if (!state || !state.audioOnPc) return
  enqueue(engine, async () => {
    if (!engine.ready || !engine.expectedPath) return
    const actual = await getProperty<string>('path', 'string').catch(() => '')
    if (!actual || pathKey(actual) !== pathKey(engine.expectedPath)) return
    engine.loaded = true
    const latest = stateRef.current ?? state
    engine.position = Math.max(0, latest.position)
    engine.baseRate = clampRate(latest.rate)
    engine.factor = 1
    engine.speed = engine.baseRate
    engine.pitchCorrect = Math.abs(engine.baseRate - 1) > 0.001
    engine.volume = clampVolume(latest.volume)
    engine.mute = Boolean(latest.muted)
    engine.paused = !phoneAdvancing(latest)
    engine.holding = false
    engine.phoneSeen = true
    engine.phonePos = Math.max(0, latest.position)
    engine.phoneAt = performance.now()
    await command('seek', [engine.position, 'absolute']).catch(() => {})
    await setProperty(
      'audio-pitch-correction',
      engine.pitchCorrect ? 'yes' : 'no'
    ).catch(() => {})
    await setProperty('speed', engine.speed).catch(() => {})
    await setProperty('volume', engine.volume).catch(() => {})
    await setProperty('mute', engine.mute).catch(() => {})
    await setProperty('pause', engine.paused).catch(() => {})
  })
}

/**
 * Play the casting video's audio on this computer while the phone shows only the picture.
 *
 * The phone stays the clock: it keeps decoding the video and reports its position, and this
 * headless mpv follows. Pause, rate, volume and mute come from the cast state. Normal report
 * latency is tolerated with the speed left at exactly 1.0; only sustained clock drift triggers
 * a short, bounded speed correction, with pitch correction off so mpv never runs its
 * time-stretching filter on ordinary-speed audio (that filter draws out the sound and muddies
 * the bass).
 *
 * The audio is never rewound to a position the phone has merely stopped reporting: a seek
 * backwards replays what was just heard, which is far more disturbing than a short silence. So
 * the audio only seeks backwards for a real backward seek (a scrub or a replay), pauses where it
 * is while the phone buffers or its reports go quiet, waits for the phone when it has run ahead,
 * and still seeks forwards when it has fallen far behind.
 *
 * Sound quality is kept by three things: the drift bend is small enough to stay under the ear,
 * the rate is only written to mpv when the change is worth the resampler restart it causes, and
 * mpv's resampler is asked for its higher-quality settings because that bend resamples the audio
 * instead of passing it through.
 */
export function useCastAudio(state: AndroidCastState | null) {
  const stateRef = useRef(state)
  stateRef.current = state
  const engineRef = useRef<Engine>(freshEngine())
  const destroyRef = useRef<Promise<void>>(Promise.resolve())
  const enabled = Boolean(state?.active && state?.audioOnPc)

  useEffect(() => {
    if (!enabled) return
    const engine = engineRef.current
    let live = true
    let unlisten: (() => void) | null = null
    const handleEvent = (event: MpvEvent) => {
      if (event.event === 'property-change') {
        if (
          event.name === 'time-pos' &&
          typeof event.data === 'number' &&
          Number.isFinite(event.data)
        ) {
          engine.position = event.data
        }
        return
      }
      if (event.event === 'file-loaded') applyFileLoaded(engine, stateRef)
    }
    const start = async () => {
      try {
        // A previous engine may still be tearing down; claimMpv waits for that and for the
        // video pane's player, then makes sure the init actually produced a player.
        await destroyRef.current
        const claimed = await claimMpv()
        if (!live) {
          await destroy().catch(() => {})
          return
        }
        if (!claimed) return
        unlisten = await listenEvents(handleEvent)
        if (!live) {
          unlisten()
          unlisten = null
          await destroy().catch(() => {})
          return
        }
        engine.ready = true
        followState(engine, stateRef.current)
      } catch {
        // The phone keeps playing; losing the computer's audio output is not fatal.
      }
    }
    void start()
    return () => {
      live = false
      engine.ready = false
      engine.token = ''
      engine.expectedPath = ''
      engine.loaded = false
      engine.holding = false
      engine.phoneSeen = false
      if (unlisten) unlisten()
      unlisten = null
      destroyRef.current = destroy().catch(() => {})
    }
  }, [enabled])

  useEffect(() => {
    if (enabled) followState(engineRef.current, state)
  }, [enabled, state])
}
