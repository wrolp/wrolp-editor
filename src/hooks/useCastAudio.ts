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
/** The drift correction is never bent by more than this fraction. */
const RATE_MAX_DELTA = 0.02
/** While paused, positions are exact, so a smaller mismatch is worth a silent seek. */
const PAUSE_ALIGN_LIMIT = 0.3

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

function shouldPlay(state: AndroidCastState): boolean {
  return state.playing && !state.ended && state.ready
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
      await setProperty('pause', true).catch(() => {})
      await command('loadfile', [state.path, 'replace'])
      return
    }
    if (!engine.loaded) return
    const play = shouldPlay(state)
    if (play) {
      // A report is a moment in the past; the phone has advanced since it was taken, so the
      // comparison is against the projected "now" position, at the phone's own rate.
      const elapsed = Math.max(0, (performance.now() - reportAt) / 1000)
      const phonePos = Math.max(0, state.position + elapsed * state.rate)
      const drift = engine.position - phonePos
      if (Math.abs(drift) > DRIFT_SEEK_LIMIT) {
        // A real detour (missed reports, a track change): snap to the phone outright.
        engine.position = phonePos
        engine.factor = 1
        await command('seek', [engine.position, 'absolute']).catch(() => {})
      } else {
        // Hysteresis: start correcting only past the outer band and return to exact speed
        // inside the inner one, so the speed stays at 1.0 most of the time instead of holding
        // a permanent small offset that keeps a time-stretch filter running.
        const band =
          Math.abs(engine.factor - 1) > 0.001 ? RATE_RELEASE_MIN : RATE_ADJUST_MIN
        if (Math.abs(drift) > band) {
          engine.factor = Math.max(
            1 - RATE_MAX_DELTA,
            Math.min(1 + RATE_MAX_DELTA, 1 - drift / RATE_WINDOW)
          )
        } else {
          engine.factor = 1
        }
      }
    } else {
      // Paused positions are exact on both sides; a quiet seek settles any mismatch.
      const drift = engine.position - Math.max(0, state.position)
      if (Math.abs(drift) > PAUSE_ALIGN_LIMIT) {
        engine.position = Math.max(0, state.position)
        await command('seek', [engine.position, 'absolute']).catch(() => {})
      }
      engine.factor = 1
    }
    // The effective rate is the cast rate bent by the drift factor; one write covers both a
    // user rate change and the drift correction.
    const base = clampRate(state.rate)
    if (engine.baseRate !== base) {
      engine.baseRate = base
      engine.factor = 1
    }
    // At normal speed the drift bend is at most 2%: resampling (no scaletempo) avoids the
    // stretched feel and low-frequency artifacts of mpv's pitch-preserving time stretch.
    // An explicit non-1x rate keeps pitch correction so 0.5x does not drop an octave.
    const pitchCorrect = Math.abs(base - 1) > 0.001
    if (engine.pitchCorrect !== pitchCorrect) {
      engine.pitchCorrect = pitchCorrect
      await setProperty('audio-pitch-correction', pitchCorrect ? 'yes' : 'no').catch(
        () => {}
      )
    }
    const speed = base * engine.factor
    if (Math.abs(engine.speed - speed) > 0.001) {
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
    const paused = !play
    if (engine.paused !== paused) {
      engine.paused = paused
      await setProperty('pause', paused).catch(() => {})
    }
  })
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
    engine.paused = !shouldPlay(latest)
    await command('seek', [engine.position, 'absolute']).catch(() => {})
    await setProperty('audio-pitch-correction', engine.pitchCorrect ? 'yes' : 'no').catch(
      () => {}
    )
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
 * the bass). A seek is reserved for drift past the seek limit (missed reports, a track change),
 * and a paused report is settled with a silent seek because a paused position is exact.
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
        // A previous engine may still be tearing down; the plugin ignores an init that races
        // an existing instance for the same window, which would leave this side attached to
        // the wrong mpv.
        await destroyRef.current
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
        if (!live) {
          await destroy().catch(() => {})
          return
        }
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
      if (unlisten) unlisten()
      unlisten = null
      destroyRef.current = destroy().catch(() => {})
    }
  }, [enabled])

  useEffect(() => {
    if (enabled) followState(engineRef.current, state)
  }, [enabled, state])
}
