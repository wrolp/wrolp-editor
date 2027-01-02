import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent
} from 'react'
import { convertFileSrc } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { t } from '../lib/i18n'
import {
  api,
  errorMessage,
  type FileStat,
  type FsEntry,
  type VideoPrefs,
  type VideoProgress,
  type VideoStore
} from '../lib/tauri'
import { basename, isAudio } from '../lib/path'
import { beginRowDrag } from '../lib/playlistDrag'
import { pathKey } from '../lib/types'
import {
  VIDEO_LOOP_MODES,
  VIDEO_SORT_KEYS,
  audioEntries,
  moveInOrder,
  nextPath,
  progressMap,
  resumePosition,
  sortPlaylist,
  stepPath,
  wasWatched,
  type VideoLoopMode,
  type VideoSortKey
} from '../lib/videoPlaylist'
import {
  IconChevron,
  IconClose,
  IconExternal,
  IconEye,
  IconEyeOff,
  IconLoop,
  IconMute,
  IconNext,
  IconPause,
  IconPlay,
  IconPrev,
  IconSort,
  IconSwap,
  IconVolume
} from './icons'

interface Props {
  path: string
  /** A sentence for the app's toast row (a failed hand-off to the system player). */
  onNotice: (message: string) => void
  /** Close the audio's tab. */
  onClose?: () => void
  /** Open another track from the playlist as the tab on screen. */
  onSelect: (path: string) => void
  /** What a row whose file is gone does: leave the list, or stay and be highlighted. */
  missingMode: 'remove' | 'mark'
}

/** What a write to the video store announces, so a window can merge one entry. */
interface StateEvent {
  kind: 'progress' | 'order' | 'prefs' | 'playlist'
  key?: string
  progress?: VideoProgress
}

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2]
const SEEK_STEP = 5
const VOLUME_STEP = 0.05
const PROGRESS_EVERY_MS = 5000
const MISSING_CHECK_MS = 15000
const DEFAULT_PREFS: VideoPrefs = {
  loopMode: 'sequence',
  side: 'right',
  hidden: true,
  sortKey: 'name',
  sortDesc: false,
  sinkId: '',
  audioLoop: false,
  syncOffsetMs: 0
}

let rememberedVolume = 1
let rememberedMuted = false
let rememberedRate = 1
/** Set when the list moves on by itself, so the next track starts playing. */
let autoPlayAudio = false

function dirOf(filePath: string): string {
  const cut = filePath.replace(/[\\/][^\\/]*$/, '')
  return cut || filePath
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '--:--'
  const total = Math.floor(seconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const rest = total % 60
  const pad = (value: number) => String(value).padStart(2, '0')
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(rest)}`
    : `${pad(minutes)}:${pad(rest)}`
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

function known<T extends string>(list: T[], value: string, fallback: T): T {
  return (list as string[]).includes(value) ? (value as T) : fallback
}

/**
 * The audio player: a local file played by the webview's audio element, with the controls
 * drawn around it and a playlist of the folder's other tracks beside it.
 *
 * The bytes come through the asset protocol like the video player's; the place is kept in the
 * same store, so a track left part-way through opens at that place next time. Removing the
 * pane pauses and releases the element, because a detached media element can keep playing
 * sound from a tab that is no longer on screen.
 */
export default function AudioPreview({
  path,
  onNotice,
  onClose,
  onSelect,
  missingMode
}: Props) {
  const hostRef = useRef<HTMLDivElement>(null)
  const audioRef = useRef<HTMLAudioElement>(null)
  const seekRef = useRef<HTMLInputElement>(null)
  const timeRef = useRef<HTMLSpanElement>(null)
  const rowsRef = useRef<HTMLDivElement>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  useEffect(() => () => dragCleanupRef.current?.(), [])
  const scrubbing = useRef(false)
  const resumed = useRef(false)
  const pruned = useRef('')
  const lastLoopMode = useRef<VideoLoopMode>('sequence')
  const [src, setSrc] = useState<string | null>(null)
  const [diskVersion, setDiskVersion] = useState(0)
  const [failed, setFailed] = useState(false)
  const [ready, setReady] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const [duration, setDuration] = useState(0)
  const [volume, setVolume] = useState(rememberedVolume)
  const [muted, setMuted] = useState(rememberedMuted)
  const [rate, setRate] = useState(rememberedRate)
  const [entries, setEntries] = useState<FsEntry[]>([])
  const [addedStats, setAddedStats] = useState<FileStat[]>([])
  const [store, setStore] = useState<VideoStore | null>(null)
  const [prefs, setPrefs] = useState<VideoPrefs>(DEFAULT_PREFS)
  const [localProgress, setLocalProgress] = useState<Map<string, VideoProgress>>(
    new Map()
  )
  const [missingKeys, setMissingKeys] = useState<Set<string>>(new Set())
  const [hiddenRows, setHiddenRows] = useState<Set<string>>(new Set())
  const [listOpen, setListOpen] = useState(false)
  const [drag, setDrag] = useState<{
    path: string
    from: number
    gap: number
  } | null>(null)

  const dir = dirOf(path)
  const dirKey = pathKey(dir)
  const sortKey = known<VideoSortKey>(VIDEO_SORT_KEYS, prefs.sortKey, 'name')
  const loopMode = known<VideoLoopMode>(VIDEO_LOOP_MODES, prefs.loopMode, 'sequence')
  const side = prefs.side === 'left' ? 'left' : 'right'
  const listShown = !prefs.hidden || listOpen

  useEffect(() => {
    setListOpen(false)
  }, [prefs.hidden, side])

  useEffect(() => {
    let live = true
    resumed.current = false
    setSrc(null)
    setFailed(false)
    setReady(false)
    setPlaying(false)
    setWaiting(false)
    setDuration(0)
    void api
      .allowAssetDir(dir)
      .catch(() => {})
      .then(() => {
        if (live) setSrc(convertFileSrc(path))
      })
    return () => {
      live = false
    }
  }, [path, dir])

  useEffect(() => {
    const audio = audioRef.current
    return () => {
      if (!audio) return
      const total = Number.isFinite(audio.duration) ? audio.duration : 0
      const position = audio.currentTime
      const played = total > 0 && position / total >= 0.95
      void api.videoProgressSave(path, position, total, played).catch(() => {})
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
    }
  }, [path])

  useEffect(() => {
    rememberedVolume = volume
    rememberedMuted = muted
    rememberedRate = rate
  }, [volume, muted, rate])

  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return
    audio.volume = volume
    audio.muted = muted
  }, [volume, muted, src])

  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return
    audio.defaultPlaybackRate = rate
    if (audio.playbackRate !== rate) audio.playbackRate = rate
  }, [rate, src])

  useEffect(() => {
    hostRef.current?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    const un = listen('entry-removed', () => setDiskVersion((v) => v + 1))
    return () => {
      void un.then((off) => off()).catch(() => {})
    }
  }, [])

  useEffect(() => {
    let live = true
    api
      .listDir(dir)
      .then((list) => {
        if (live) setEntries(audioEntries(list))
      })
      .catch(() => {
        if (live) setEntries([])
      })
    return () => {
      live = false
    }
  }, [dir, diskVersion])

  const loadStore = useCallback(() => {
    api
      .videoState()
      .then((next) => setStore(next))
      .catch(() => {})
  }, [])

  useEffect(() => {
    void loadStore()
    const un = listen<StateEvent>('video-state-changed', (event) => {
      const payload = event.payload
      if (payload?.kind === 'progress' && payload.key && payload.progress) {
        const key = payload.key
        const progress = payload.progress
        setStore((prev) =>
          prev ? { ...prev, items: { ...prev.items, [key]: progress } } : prev
        )
        return
      }
      void loadStore()
    })
    return () => {
      void un.then((off) => off()).catch(() => {})
    }
  }, [loadStore])

  const storePrefs = store?.prefs
  useEffect(() => {
    if (storePrefs) setPrefs(storePrefs)
  }, [storePrefs])

  const addedKey = (store?.added ?? []).join('\n')
  useEffect(() => {
    const added = store?.added ?? []
    if (added.length === 0) {
      setAddedStats([])
      return
    }
    let live = true
    api
      .statFiles(added)
      .then((results) => {
        if (!live) return
        setAddedStats(
          results.flatMap((result) => (result.stat ? [result.stat] : []))
        )
      })
      .catch(() => {
        if (live) setAddedStats([])
      })
    return () => {
      live = false
    }
    // `addedKey` is what changes: the store object is replaced on every progress tick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addedKey])

  const progressByKey = useMemo(() => {
    const map = progressMap(store)
    for (const [key, progress] of localProgress) map.set(key, progress)
    return map
  }, [store, localProgress])

  const order = useMemo(() => {
    for (const [key, list] of Object.entries(store?.orders ?? {}))
      if (pathKey(key) === dirKey) return list
    return undefined
  }, [store, dirKey])

  const removedKeys = useMemo(() => {
    for (const [key, list] of Object.entries(store?.removed ?? {}))
      if (pathKey(key) === dirKey) return new Set(list.map(pathKey))
    return new Set<string>()
  }, [store, dirKey])

  const items = useMemo(() => {
    const seen = new Set(entries.map((entry) => pathKey(entry.path)))
    const left = (itemPath: string) =>
      hiddenRows.has(pathKey(itemPath)) || removedKeys.has(pathKey(itemPath))
    const rows = entries
      .filter((entry) => !left(entry.path))
      .map((entry) => ({
        path: entry.path,
        name: entry.name,
        mtime: entry.mtime,
        bytes: entry.bytes,
        progress: progressByKey.get(pathKey(entry.path)) ?? null,
        missing: missingKeys.has(pathKey(entry.path))
      }))
    for (const stat of addedStats) {
      if (!isAudio(stat.path)) continue
      const key = pathKey(stat.path)
      if (seen.has(key) || left(stat.path)) continue
      rows.push({
        path: stat.path,
        name: basename(stat.path),
        mtime: stat.mtime,
        bytes: stat.bytes,
        progress: progressByKey.get(key) ?? null,
        missing: missingKeys.has(key)
      })
    }
    return sortPlaylist(rows, sortKey, prefs.sortDesc, order)
  }, [
    entries,
    addedStats,
    hiddenRows,
    removedKeys,
    missingKeys,
    progressByKey,
    sortKey,
    prefs.sortDesc,
    order
  ])

  const visibleItems = useMemo(
    () =>
      missingMode === 'remove' ? items.filter((item) => !item.missing) : items,
    [items, missingMode]
  )

  // Mirror the video playlist: adding files scrolls the list to its bottom.
  const prevAddedCount = useRef<{ dirKey: string; length: number } | null>(null)
  useEffect(() => {
    const prev = prevAddedCount.current
    prevAddedCount.current = { dirKey, length: visibleItems.length }
    if (!prev || prev.dirKey !== dirKey || visibleItems.length <= prev.length) return
    const frame = window.requestAnimationFrame(() => {
      const box = rowsRef.current
      box?.scrollTo({ top: box.scrollHeight, behavior: 'smooth' })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [dirKey, visibleItems.length])

  const listedKey = useMemo(
    () =>
      [...entries.map((entry) => entry.path), ...(store?.added ?? [])].join('\n'),
    [entries, store]
  )
  useEffect(() => {
    const paths = listedKey ? listedKey.split('\n') : []
    if (paths.length === 0) {
      setMissingKeys(new Set())
      return
    }
    let live = true
    const check = () => {
      void api
        .statFiles(paths)
        .then((results) => {
          if (!live) return
          const gone = new Set<string>()
          for (const result of results)
            if (!result.stat) gone.add(pathKey(result.path))
          setMissingKeys(gone)
        })
        .catch(() => {})
    }
    check()
    const id = window.setInterval(check, MISSING_CHECK_MS)
    return () => {
      live = false
      window.clearInterval(id)
    }
  }, [listedKey, diskVersion])

  useEffect(() => {
    if (missingMode !== 'remove') return
    const gone = items.filter((item) => item.missing).map((item) => item.path)
    const key = gone.join('\n')
    if (gone.length === 0 || key === pruned.current) return
    pruned.current = key
    api.videoPlaylistForget(gone).catch(() => {})
  }, [items, missingMode])

  const updatePrefs = useCallback(
    (patch: Partial<VideoPrefs>) => {
      const next = { ...prefs, ...patch }
      setPrefs(next)
      api.videoPrefsSave(next).catch((e) => onNotice(errorMessage(e)))
    },
    [prefs, onNotice]
  )

  const removeRow = useCallback(
    (rowPath: string) => {
      setHiddenRows((current) => new Set(current).add(pathKey(rowPath)))
      api
        .videoPlaylistRemove(rowPath, dir)
        .catch((e) => onNotice(errorMessage(e)))
    },
    [dir, onNotice]
  )

  const paintTimeline = useCallback((position: number, total: number) => {
    const seek = seekRef.current
    const time = timeRef.current
    if (time)
      time.textContent = `${formatTime(position)} / ${formatTime(total)}`
    if (!seek) return
    const clamped = total > 0 ? clamp(position, 0, total) : 0
    seek.value = String(clamped)
    const played = total > 0 ? clamp(position / total, 0, 1) * 100 : 0
    seek.style.setProperty('--video-played', `${played}%`)
    seek.setAttribute(
      'aria-valuetext',
      `${formatTime(position)} / ${formatTime(total)}`
    )
  }, [])

  const paintProgress = useCallback(() => {
    const audio = audioRef.current
    if (!audio || scrubbing.current) return
    const total = Number.isFinite(audio.duration) ? audio.duration : 0
    paintTimeline(audio.currentTime, total)
    const seek = seekRef.current
    if (!seek) return
    const buffered =
      audio.buffered.length > 0
        ? audio.buffered.end(audio.buffered.length - 1)
        : 0
    const bufferedPct = total > 0 ? clamp(buffered / total, 0, 1) * 100 : 0
    seek.style.setProperty('--video-buffered', `${bufferedPct}%`)
  }, [paintTimeline])

  useEffect(() => {
    if (ready) paintProgress()
  }, [ready, paintProgress])

  useEffect(() => {
    if (!playing) return
    const id = window.setInterval(paintProgress, 250)
    return () => window.clearInterval(id)
  }, [playing, paintProgress])

  // A track left part-way through opens at that place once the store has answered — and once
  // the element knows its length: a place read before the length is known cannot tell "the
  // end" from "halfway", and restoring it blindly is what made ended tracks bounce.
  useEffect(() => {
    const audio = audioRef.current
    if (!ready || !store || resumed.current || !audio) return
    if (!Number.isFinite(audio.duration)) return
    resumed.current = true
    const total = audio.duration
    const start = resumePosition(progressByKey.get(pathKey(path)) ?? null, total)
    if (start > 0) {
      audio.currentTime = start
      paintTimeline(start, total)
    }
  }, [ready, store, path, duration, progressByKey, paintTimeline])

  const saveProgress = useCallback(
    (finished = false) => {
      const audio = audioRef.current
      if (!audio || !ready) return
      const total = Number.isFinite(audio.duration) ? audio.duration : 0
      const position = audio.currentTime
      const played = finished || (total > 0 && position / total >= 0.95)
      const key = pathKey(path)
      setLocalProgress((current) => {
        const next = new Map(current)
        if (position === 0 && !played) next.delete(key)
        else next.set(key, { position, duration: total, played })
        return next
      })
      void api.videoProgressSave(path, position, total, played).catch(() => {})
    },
    [path, ready]
  )

  useEffect(() => {
    if (!playing) return
    const id = window.setInterval(() => saveProgress(), PROGRESS_EVERY_MS)
    return () => window.clearInterval(id)
  }, [playing, saveProgress])

  const requestPlay = useCallback(() => {
    const audio = audioRef.current
    if (!audio) return
    const start = () => {
      audio.volume = volume
      audio.muted = muted
      void audio.play().catch((error: unknown) => {
        if (audio.error) {
          setFailed(true)
          return
        }
        if (error instanceof DOMException && error.name === 'NotAllowedError')
          onNotice(t('video.needsGesture'))
      })
    }
    if (audio.readyState >= 3 && !audio.seeking) {
      start()
      return
    }
    setWaiting(true)
    const done = () => {
      setWaiting(false)
      start()
    }
    audio.addEventListener('canplay', done, { once: true })
    audio.addEventListener('error', () => setWaiting(false), { once: true })
  }, [volume, muted, onNotice])

  // A track the list moved on to starts by itself, the same way a video's list does.
  useEffect(() => {
    if (!ready || !autoPlayAudio) return
    autoPlayAudio = false
    requestPlay()
  }, [ready, requestPlay])

  const togglePlay = () => {
    const audio = audioRef.current
    if (!audio || failed || !ready) return
    if (audio.paused || audio.ended) requestPlay()
    else audio.pause()
  }

  const seekBy = (delta: number) => {
    const audio = audioRef.current
    if (!audio || !Number.isFinite(audio.duration)) return
    const next = clamp(audio.currentTime + delta, 0, audio.duration)
    audio.currentTime = next
    paintTimeline(next, audio.duration)
  }

  const changeVolume = (next: number) => {
    const value = clamp(next, 0, 1)
    setVolume(value)
    if (value > 0) setMuted(false)
  }

  const toggleMute = () => {
    if (muted || volume === 0) {
      setMuted(false)
      if (volume === 0) setVolume(0.5)
    } else setMuted(true)
  }

  const cycleRate = () => {
    const index = SPEEDS.indexOf(rate)
    setRate(SPEEDS[(index + 1) % SPEEDS.length] ?? 1)
  }

  const toggleOneLoop = () => {
    if (loopMode === 'one') updatePrefs({ loopMode: lastLoopMode.current })
    else {
      lastLoopMode.current = loopMode
      updatePrefs({ loopMode: 'one' })
    }
  }

  /** Play another row of the list; the place of the one on screen is written first. */
  const select = useCallback(
    (next: string) => {
      if (next === path) return
      if (missingKeys.has(pathKey(next))) {
        onNotice(t('video.missingFile'))
        return
      }
      saveProgress()
      onSelect(next)
    },
    [path, saveProgress, onSelect, missingKeys, onNotice]
  )

  const step = (delta: -1 | 1) => {
    const next = stepPath(visibleItems, path, delta)
    if (!next || next === path) return
    if (missingKeys.has(pathKey(next))) {
      onNotice(t('video.missingFile'))
      return
    }
    autoPlayAudio = true
    saveProgress()
    onSelect(next)
  }

  const onEnded = () => {
    paintProgress()
    const next = nextPath(visibleItems, path, loopMode)
    if (loopMode === 'one' || next === path) {
      const audio = audioRef.current
      setPlaying(false)
      if (audio) {
        audio.currentTime = 0
        requestPlay()
      }
      return
    }
    saveProgress(true)
    setPlaying(false)
    setWaiting(false)
    if (next === null) return
    autoPlayAudio = true
    onSelect(next)
  }

  const startDrag = (
    event: ReactPointerEvent<HTMLSpanElement>,
    rowPath: string,
    index: number
  ) => {
    event.preventDefault()
    dragCleanupRef.current?.()
    setDrag({ path: rowPath, from: index, gap: index })
    dragCleanupRef.current = beginRowDrag({
      index,
      clientY: event.clientY,
      getContainer: () => rowsRef.current,
      onGapChange: (gap) => setDrag({ path: rowPath, from: index, gap }),
      onDrop: (toIndex) => {
        setDrag(null)
        const shown = visibleItems.map((item) => item.path)
        const from = shown.indexOf(rowPath)
        if (from < 0 || from === toIndex) return
        const next = moveInOrder(shown, rowPath, toIndex)
        updatePrefs({ sortKey: 'manual' })
        setStore((prev) =>
          prev ? { ...prev, orders: { ...prev.orders, [dir]: next } } : prev
        )
        api.videoOrderSave(dir, next).catch((e) => onNotice(errorMessage(e)))
      },
      onCancel: () => setDrag(null)
    })
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest('input, button, select')) return
    if (event.key === ' ' || event.key === 'k' || event.key === 'K') {
      event.preventDefault()
      togglePlay()
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      seekBy(event.key === 'ArrowLeft' ? -SEEK_STEP : SEEK_STEP)
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault()
      const base = muted ? 0 : volume
      changeVolume(base + (event.key === 'ArrowUp' ? VOLUME_STEP : -VOLUME_STEP))
    } else if (event.key === 'm' || event.key === 'M') toggleMute()
  }

  const openExternal = () => {
    api.openInSystem(path).catch((e) => onNotice(errorMessage(e)))
  }

  const soundLevel = muted ? 0 : volume
  const silent = muted || volume === 0

  return (
    <div
      ref={hostRef}
      className="video-view audio-view"
      tabIndex={0}
      data-controls="shown"
      data-list={prefs.hidden ? (listShown ? 'hover' : 'hidden') : 'pinned'}
      data-side={side}
      onKeyDown={onKeyDown}
      onMouseMove={() => {
        /* the card does not hide its controls */
      }}
    >
      <div className="video-stage">
        {failed ? (
          <div className="video-error" role="alert">
            <div className="video-error-title">{t('audio.error')}</div>
            <div className="video-error-actions">
              <button type="button" className="btn" onClick={openExternal}>
                {t('unopenable.open')}
              </button>
            </div>
          </div>
        ) : (
          <div className="audio-card">
            <div className="audio-card-head">
              <span className="audio-name" title={path}>
                {basename(path)}
              </span>
              {onClose && (
                <button
                  type="button"
                  className="video-ctl"
                  title={t('video.close')}
                  aria-label={t('video.close')}
                  onClick={onClose}
                >
                  <IconClose size={15} />
                </button>
              )}
            </div>
            <div className="audio-art" aria-hidden="true">
              <IconVolume size={40} />
            </div>
            <audio
              ref={audioRef}
              src={src ?? undefined}
              preload="auto"
              onLoadedMetadata={(event) => {
                const audio = event.currentTarget
                setDuration(
                  Number.isFinite(audio.duration) ? audio.duration : 0
                )
                setReady(true)
                setWaiting(false)
                audio.volume = volume
                audio.muted = muted
                audio.defaultPlaybackRate = rate
                if (audio.playbackRate !== rate) audio.playbackRate = rate
              }}
              onDurationChange={(event) => {
                const value = event.currentTarget.duration
                if (Number.isFinite(value)) setDuration(value)
              }}
              onCanPlay={() => setWaiting(false)}
              onPlay={() => setPlaying(true)}
              onPlaying={() => {
                setWaiting(false)
                setPlaying(true)
              }}
              onPause={() => {
                setPlaying(false)
                saveProgress()
              }}
              onWaiting={() => setWaiting(true)}
              onEnded={onEnded}
              onError={() => {
                setFailed(true)
                setReady(false)
                setPlaying(false)
                setWaiting(false)
              }}
              onProgress={paintProgress}
              onTimeUpdate={paintProgress}
              onSeeked={paintProgress}
            />
            {!ready && !failed && (
              <div className="audio-waiting">{t('audio.loading')}</div>
            )}
            {ready && (
              <div className="audio-controls">
                <button
                  type="button"
                  className="video-ctl"
                  title={t('video.prev')}
                  aria-label={t('video.prev')}
                  disabled={visibleItems.length <= 1}
                  onClick={() => step(-1)}
                >
                  <IconPrev size={16} />
                </button>
                <button
                  type="button"
                  className="video-ctl"
                  title={playing ? t('video.pause') : t('video.play')}
                  aria-label={playing ? t('video.pause') : t('video.play')}
                  disabled={waiting}
                  onClick={togglePlay}
                >
                  {playing ? <IconPause size={16} /> : <IconPlay size={16} />}
                </button>
                <button
                  type="button"
                  className="video-ctl"
                  title={t('video.next')}
                  aria-label={t('video.next')}
                  disabled={visibleItems.length <= 1}
                  onClick={() => step(1)}
                >
                  <IconNext size={16} />
                </button>
                <span ref={timeRef} className="video-time" aria-hidden="true" />
                <input
                  ref={seekRef}
                  className="video-seek"
                  type="range"
                  min={0}
                  max={duration || 0}
                  step={0.01}
                  defaultValue={0}
                  aria-label={t('video.seek')}
                  onChange={(event) => {
                    const next = Number(event.target.value)
                    const audio = audioRef.current
                    if (!audio) return
                    const total = Number.isFinite(audio.duration)
                      ? audio.duration
                      : duration
                    audio.currentTime = next
                    paintTimeline(next, total)
                  }}
                  onPointerDown={() => {
                    scrubbing.current = true
                  }}
                  onPointerUp={() => {
                    scrubbing.current = false
                    paintProgress()
                  }}
                  onPointerCancel={() => {
                    scrubbing.current = false
                    paintProgress()
                  }}
                />
                <button
                  type="button"
                  className="video-ctl"
                  title={silent ? t('video.unmute') : t('video.mute')}
                  aria-label={silent ? t('video.unmute') : t('video.mute')}
                  onClick={toggleMute}
                >
                  {silent ? <IconMute size={16} /> : <IconVolume size={16} />}
                </button>
                <input
                  className="video-volume"
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  value={soundLevel}
                  style={
                    { '--video-volume': `${soundLevel * 100}%` } as CSSProperties
                  }
                  aria-label={t('video.volume')}
                  onChange={(event) => changeVolume(Number(event.target.value))}
                />
                <button
                  type="button"
                  className="video-ctl video-rate"
                  title={t('video.speed')}
                  aria-label={t('video.speed')}
                  onClick={cycleRate}
                >
                  {rate}x
                </button>
                <button
                  type="button"
                  className={`video-ctl${loopMode === 'one' ? ' on' : ''}`}
                  title={t('audio.loop')}
                  aria-label={t('audio.loop')}
                  aria-pressed={loopMode === 'one'}
                  onClick={toggleOneLoop}
                >
                  <IconLoop size={16} />
                </button>
                <button
                  type="button"
                  className="video-ctl"
                  title={t('unopenable.open')}
                  aria-label={t('unopenable.open')}
                  onClick={openExternal}
                >
                  <IconExternal size={14} />
                </button>
              </div>
            )}
          </div>
        )}
      </div>
      <div className="video-list-zone">
        <button
          type="button"
          className="video-list-expand"
          data-tip-skip
          aria-label={listOpen ? t('video.playlistHide') : t('video.playlistShow')}
          onClick={() => setListOpen((open) => !open)}
        >
          <IconChevron size={13} />
        </button>
      </div>
      <aside
        className="video-playlist"
        aria-label={t('video.playlist')}
      >
        <div className="video-playlist-head">
          <span className="video-playlist-title">{t('video.playlist')}</span>
          <button
            type="button"
            className="video-ctl"
            title={t('video.playlistSide')}
            aria-label={t('video.playlistSide')}
            onClick={() =>
              updatePrefs({ side: side === 'left' ? 'right' : 'left' })
            }
          >
            <IconSwap size={15} />
          </button>
          <button
            type="button"
            className="video-ctl"
            title={
              prefs.hidden ? t('video.playlistShow') : t('video.playlistHide')
            }
            aria-label={
              prefs.hidden ? t('video.playlistShow') : t('video.playlistHide')
            }
            onClick={() => updatePrefs({ hidden: !prefs.hidden })}
          >
            {prefs.hidden ? <IconEye size={15} /> : <IconEyeOff size={15} />}
          </button>
        </div>
        <div className="video-playlist-tools">
          <select
            className="video-select"
            value={sortKey}
            aria-label={t('video.sort')}
            title={t('video.sort')}
            onChange={(event) => updatePrefs({ sortKey: event.target.value })}
          >
            {VIDEO_SORT_KEYS.map((key) => (
              <option key={key} value={key}>
                {t(`video.sort.${key}`)}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="video-ctl"
            title={prefs.sortDesc ? t('video.sortDesc') : t('video.sortAsc')}
            aria-label={
              prefs.sortDesc ? t('video.sortDesc') : t('video.sortAsc')
            }
            onClick={() => updatePrefs({ sortDesc: !prefs.sortDesc })}
          >
            <IconSort size={15} />
          </button>
          <select
            className="video-select"
            value={loopMode}
            aria-label={t('video.loop')}
            title={t('video.loop')}
            onChange={(event) => updatePrefs({ loopMode: event.target.value })}
          >
            {VIDEO_LOOP_MODES.map((mode) => (
              <option key={mode} value={mode}>
                {t(`video.loop.${mode}`)}
              </option>
            ))}
          </select>
        </div>
        <div className="video-playlist-rows" ref={rowsRef}>
          {visibleItems.map((item, index) => (
            <div
              key={item.path}
              className={`video-row-item${pathKey(item.path) === pathKey(path) ? ' active' : ''}${
                wasWatched(item.progress) ? ' played' : ''
              }${item.missing ? ' missing' : ''}${
                drag?.path === item.path ? ' dragging' : ''
              }${
                drag &&
                drag.gap === index &&
                drag.gap !== drag.from &&
                drag.gap !== drag.from + 1
                  ? ' drop-before'
                  : ''
              }${
                drag &&
                drag.gap === visibleItems.length &&
                index === visibleItems.length - 1 &&
                drag.gap !== drag.from + 1
                  ? ' drop-after'
                  : ''
              }`}
            >
              <span
                className="video-row-grip"
                title={t('video.drag')}
                onPointerDown={(event) => startDrag(event, item.path, index)}
              >
                ⋮
              </span>
              <button
                type="button"
                className="video-row-name"
                title={item.missing ? t('video.missingFile') : item.name}
                onClick={() => select(item.path)}
              >
                {item.name}
              </button>
              {item.progress?.played && (
                <span className="video-row-flag" title={t('video.watched')}>
                  ✓
                </span>
              )}
              <button
                type="button"
                className="video-row-remove"
                title={t('video.remove')}
                aria-label={t('video.remove')}
                onClick={() => removeRow(item.path)}
              >
                ×
              </button>
            </div>
          ))}
          {visibleItems.length === 0 && (
            <div className="video-playlist-empty">{t('video.playlistEmpty')}</div>
          )}
        </div>
      </aside>
    </div>
  )
}
