import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent
} from 'react'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow, ProgressBarStatus } from '@tauri-apps/api/window'
import { t } from '../lib/i18n'
import {
  api,
  errorMessage,
  type AndroidCastState,
  type FileStat,
  type FsEntry,
  type VideoPrefs,
  type VideoProgress,
  type VideoStore
} from '../lib/tauri'
import { basename, isVideo } from '../lib/path'
import { SEEK_STEP, SPEEDS } from '../lib/detachedVideo'
import { beginRowDrag } from '../lib/playlistDrag'
import {
  VIDEO_LOOP_MODES,
  VIDEO_SORT_KEYS,
  moveInOrder,
  playlistEntries,
  progressMap,
  sortPlaylist,
  wasWatched,
  type VideoLoopMode,
  type VideoSortKey
} from '../lib/videoPlaylist'
import { pathKey } from '../lib/types'
import {
  IconMute,
  IconNext,
  IconPause,
  IconPlay,
  IconPrev,
  IconReload,
  IconSort,
  IconStop,
  IconVolume
} from './icons'

interface StateEvent {
  kind: 'progress' | 'order' | 'prefs' | 'playlist'
  key?: string
  progress?: VideoProgress
}

function dirOf(filePath: string): string {
  const cut = filePath.replace(/[\\/][^\\/]*$/, '')
  return cut || filePath
}

function known<T extends string>(list: T[], value: string, fallback: T): T {
  return (list as string[]).includes(value) ? (value as T) : fallback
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

/**
 * The pane a video leaves behind while it plays on an Android device (USB or local network).
 *
 * The phone polls the desktop for commands and reports what it is actually doing; this panel
 * shows that report and sends the same commands the phone's own controls send, so either side
 * can drive playback and the other follows. Its playlist is the player's own list: same rows,
 * same scrollbar, same drag-to-reorder and the same dimming for videos already watched.
 */
export default function AndroidCastPanel({
  path,
  onStop,
  onNotice
}: {
  path: string
  onStop: () => void
  onNotice: (message: string) => void
}) {
  const [state, setState] = useState<AndroidCastState | null>(null)
  const [scrub, setScrub] = useState<number | null>(null)
  /**
   * The newest snapshot seen, by session and revision. Snapshots reach the panel over two
   * channels that can cross in flight — state events and command responses — and an event
   * emitted before a seek can land after the seek's own response, pulling the bar back to
   * the old position. Anything older than what is already shown is ignored.
   */
  const newestRef = useRef<{ session: number; rev: number } | null>(null)
  const applyState = useCallback((next: AndroidCastState) => {
    const seen = newestRef.current
    if (
      seen &&
      (next.session < seen.session ||
        (next.session === seen.session && next.rev < seen.rev))
    ) {
      return
    }
    newestRef.current = { session: next.session, rev: next.rev }
    setState(next)
  }, [])
  const [busy, setBusy] = useState(false)
  const [portDraft, setPortDraft] = useState('')
  const [pinDraft, setPinDraft] = useState('')
  const [configBusy, setConfigBusy] = useState(false)
  const [store, setStore] = useState<VideoStore | null>(null)
  const [diskVersion, setDiskVersion] = useState(0)
  const [entries, setEntries] = useState<FsEntry[]>([])
  const [addedStats, setAddedStats] = useState<FileStat[]>([])
  const [entriesReady, setEntriesReady] = useState(false)
  const [hiddenRows, setHiddenRows] = useState<Set<string>>(new Set())
  const [missingKeys, setMissingKeys] = useState<Set<string>>(new Set())
  const [drag, setDrag] = useState<{
    path: string
    from: number
    gap: number
  } | null>(null)
  const rowsRef = useRef<HTMLDivElement>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  useEffect(() => () => dragCleanupRef.current?.(), [])
  const onStopRef = useRef(onStop)
  onStopRef.current = onStop

  // Windows taskbar progress for the casting window, matching the embedded player: the phone
  // reports its real position and duration, and the bar clears when casting ends.
  const lastProgressKey = useRef('')
  useEffect(() => {
    const total = state?.duration ?? 0
    const pos = state?.position ?? 0
    const progress =
      total > 0
        ? Math.min(100, Math.max(0, Math.round((pos / total) * 100)))
        : 0
    const status = state?.ended
      ? ProgressBarStatus.Paused
      : state?.playing
        ? ProgressBarStatus.Normal
        : ProgressBarStatus.Paused
    const key = `${status}:${progress}`
    if (key === lastProgressKey.current) return
    lastProgressKey.current = key
    void getCurrentWindow()
      .setProgressBar({ status, progress })
      .catch((error) => console.warn('taskbar progress update failed', error))
  }, [state?.playing, state?.ended, state?.position, state?.duration])
  useEffect(
    () => () => {
      void getCurrentWindow()
        .setProgressBar({ status: ProgressBarStatus.None, progress: 0 })
        .catch((error) => console.warn('taskbar progress clear failed', error))
    },
    []
  )

  // The cast pane owns the keyboard while casting (the desktop's own video pane is torn
  // down): Left/Right step the phone's playback by the same five seconds the embedded
  // player skips by.
  const stateRef = useRef(state)
  stateRef.current = state
  const sendRef = useRef<(action: string, value?: number) => void>(() => {})
  useEffect(() => {
    if (!state?.active) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      const current = stateRef.current
      if (!current) return
      const target = event.target as HTMLElement
      if (
        target.closest('input, textarea, select, [contenteditable]')
      )
        return
      event.preventDefault()
      const step = event.key === 'ArrowRight' ? SEEK_STEP : -SEEK_STEP
      const base = current.position
      const bounded =
        current.duration > 0
          ? Math.min(Math.max(base + step, 0), current.duration - 0.25)
          : Math.max(base + step, 0)
      sendRef.current('seek', bounded)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [state?.active])

  useEffect(() => {
    let live = true
    const un = listen<AndroidCastState>('android-cast-state', (event) => {
      if (!live) return
      const payload = event.payload
      if (!payload?.active) {
        onStopRef.current()
        return
      }
      applyState(payload)
    })
    api
      .androidCastState()
      .then((next) => {
        if (!live) return
        if (next?.active) applyState(next)
        else onStopRef.current()
      })
      .catch(() => {})
    return () => {
      live = false
      void un.then((off) => off()).catch(() => {})
    }
  }, [applyState])

  const serverPort = state?.port
  const serverPin = state?.pin
  // The fields follow what the backend reports, but only when that value itself changes, so a
  // report tick halfway through typing a new PIN does not overwrite the draft.
  useEffect(() => {
    if (serverPort !== undefined) setPortDraft(String(serverPort))
  }, [serverPort])
  useEffect(() => {
    if (serverPin !== undefined) setPinDraft(serverPin)
  }, [serverPin])

  // The player's own playlist store: its prefs carry the sort, its added/removed/order entries
  // decide which rows the list holds. The pane watches it so files added from the Explorer and
  // sort changes reach the connected phone through the cast session.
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

  // The remembered places tell which files were finished before; the row dims for those
  // just like it does in the player's own list.
  const progressByKey = useMemo(() => progressMap(store), [store])

  const dir = useMemo(() => dirOf(path), [path])
  const dirKey = pathKey(dir)
  // A delete from the Explorer must leave the cast list and the phone's copy right away, not
  // wait for the next store tick or a directory change to re-check the files.
  useEffect(() => {
    const un = listen('entry-removed', () => setDiskVersion((v) => v + 1))
    return () => {
      void un.then((off) => off()).catch(() => {})
    }
  }, [])
  useEffect(() => {
    let live = true
    setEntriesReady(false)
    api
      .listDir(dir)
      .then((list) => {
        if (!live) return
        setEntries(playlistEntries(list))
        setEntriesReady(true)
      })
      .catch(() => {
        if (!live) return
        setEntries([])
        setEntriesReady(true)
      })
    return () => {
      live = false
    }
  }, [dir, diskVersion])

  const prefs = store?.prefs
  const sortKey = known<VideoSortKey>(VIDEO_SORT_KEYS, prefs?.sortKey ?? 'name', 'name')
  const sortDesc = Boolean(prefs?.sortDesc)
  const loopMode = known<VideoLoopMode>(
    VIDEO_LOOP_MODES,
    prefs?.loopMode ?? 'sequence',
    'sequence'
  )
  const namedPlaylists = store?.playlists ?? []
  const activeList =
    namedPlaylists.find((item) => item.id === (prefs?.activePlaylist ?? '')) ??
    null

  const sourceKey = (activeList
    ? activeList.paths
    : store?.added ?? []
  ).join('\n')
  useEffect(() => {
    const paths = sourceKey ? sourceKey.split('\n') : []
    if (paths.length === 0) {
      setAddedStats([])
      return
    }
    let live = true
    api
      .statFiles(paths)
      .then((results) => {
        if (!live) return
        setAddedStats(results.flatMap((result) => (result.stat ? [result.stat] : [])))
      })
      .catch(() => {
        if (live) setAddedStats([])
      })
    return () => {
      live = false
    }
  }, [sourceKey])

  const listedKey = useMemo(
    () =>
      activeList
        ? activeList.paths.join('\n')
        : [...entries.map((entry) => entry.path), ...(store?.added ?? [])].join('\n'),
    [entries, store, activeList]
  )
  useEffect(() => {
    const paths = listedKey ? listedKey.split('\n') : []
    if (paths.length === 0) {
      setMissingKeys(new Set())
      return
    }
    let live = true
    api
      .statFiles(paths)
      .then((results) => {
        if (!live) return
        const gone = new Set<string>()
        for (const result of results)
          if (!result.stat) gone.add(pathKey(result.path))
        setMissingKeys(gone)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [listedKey, diskVersion])

  const order = useMemo(() => {
    if (activeList) return activeList.paths
    for (const [key, list] of Object.entries(store?.orders ?? {}))
      if (pathKey(key) === dirKey) return list
    return undefined
  }, [store, dirKey, activeList])
  const removedKeys = useMemo(() => {
    for (const [key, list] of Object.entries(store?.removed ?? {}))
      if (pathKey(key) === dirKey) return new Set(list.map(pathKey))
    return new Set<string>()
  }, [store, dirKey])

  const desiredItems = useMemo(() => {
    if (!store) return []
    const left = (itemPath: string) =>
      hiddenRows.has(pathKey(itemPath)) ||
      missingKeys.has(pathKey(itemPath)) ||
      (!activeList && removedKeys.has(pathKey(itemPath)))
    const seen = new Set<string>()
    const rows = (activeList ? [] : entries)
      .filter((entry) => !left(entry.path))
      .map((entry) => {
        seen.add(pathKey(entry.path))
        return {
          path: entry.path,
          name: entry.name,
          mtime: entry.mtime,
          bytes: entry.bytes,
          progress: progressByKey.get(pathKey(entry.path)) ?? null,
          missing: false
        }
      })
    for (const stat of addedStats) {
      if (!isVideo(stat.path)) continue
      const key = pathKey(stat.path)
      if (seen.has(key) || left(stat.path)) continue
      seen.add(key)
      rows.push({
        path: stat.path,
        name: basename(stat.path),
        mtime: stat.mtime,
        bytes: stat.bytes,
        progress: progressByKey.get(key) ?? null,
        missing: false
      })
    }
    return sortPlaylist(rows, sortKey, sortDesc, order).map((item) => ({
      path: item.path,
      name: item.name,
      mtime: item.mtime,
      bytes: item.bytes
    }))
  }, [
    store,
    entries,
    addedStats,
    activeList,
    hiddenRows,
    missingKeys,
    removedKeys,
    progressByKey,
    sortKey,
    sortDesc,
    order
  ])

  // Push the playlist derived from the player's own list to the cast session whenever it
  // differs from what the phone holds: an Explorer add/remove, a drag or a sort change ends
  // up on the phone through the same path.
  const pushingRef = useRef(false)
  useEffect(() => {
    if (!state?.active || !store || !entriesReady) return
    if (pushingRef.current) return
    const currentKey = (state.playlist ?? []).map((item) => pathKey(item.path)).join('\n')
    const desiredKey = desiredItems.map((item) => pathKey(item.path)).join('\n')
    if (currentKey === desiredKey) return
    pushingRef.current = true
    api
      .androidCastPlaylist(desiredItems)
      .then((next) => applyState(next))
      .catch((error) =>
        onNotice(t('androidCast.sendFailed', { detail: errorMessage(error) }))
      )
      .finally(() => {
        pushingRef.current = false
      })
  }, [state?.active, state?.playlist, desiredItems, store, entriesReady, onNotice])

  const updatePrefs = useCallback(
    (patch: Partial<VideoPrefs>) => {
      if (!store) return
      const next = { ...store.prefs, ...patch }
      setStore((prev) => (prev ? { ...prev, prefs: next } : prev))
      api.videoPrefsSave(next).catch((error) => onNotice(errorMessage(error)))
    },
    [store, onNotice]
  )

  const currentPath = state?.path
  // Keep the playing row inside the list's box as the session moves through the playlist.
  useEffect(() => {
    const box = rowsRef.current
    const row = box?.querySelector<HTMLElement>('.video-row-item.active')
    if (!box || !row) return
    const boxRect = box.getBoundingClientRect()
    const rowRect = row.getBoundingClientRect()
    let delta = 0
    if (rowRect.top < boxRect.top) delta = rowRect.top - boxRect.top
    else if (rowRect.bottom > boxRect.bottom) delta = rowRect.bottom - boxRect.bottom
    if (delta !== 0) box.scrollTo({ top: box.scrollTop + delta, behavior: 'smooth' })
  }, [currentPath])

  const send = (action: string, value?: number, itemPath?: string) => {
    api
      .androidCastCommand(action, value, itemPath)
      .then((next) => applyState(next))
      .catch((error) =>
        onNotice(t('androidCast.sendFailed', { detail: errorMessage(error) }))
      )
  }
  sendRef.current = send

  const prepare = () => {
    setBusy(true)
    api
      .androidCastPrepare()
      .then((next) => applyState(next))
      .catch((error) =>
        onNotice(t('androidCast.sendFailed', { detail: errorMessage(error) }))
      )
      .finally(() => setBusy(false))
  }

  const stop = () => {
    void api
      .androidCastStop()
      .catch(() => {})
      .finally(onStop)
  }

  const saveConfig = () => {
    const port = Number(portDraft)
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      onNotice(t('androidCast.portInvalid'))
      return
    }
    const pin = pinDraft.trim()
    if (!/^\d{4,8}$/.test(pin)) {
      onNotice(t('androidCast.pinInvalid'))
      return
    }
    setConfigBusy(true)
    api
      .androidCastConfig(port, pin)
      .then((next) => applyState(next))
      .catch((error) =>
        onNotice(t('androidCast.configFailed', { detail: errorMessage(error) }))
      )
      .finally(() => setConfigBusy(false))
  }

  const reorderRow = useCallback(
    (rowPath: string, over: number) => {
      const shown = (state?.playlist ?? []).map((item) => item.path)
      const from = shown.indexOf(rowPath)
      if (
        from < 0 ||
        from === over ||
        over < 0 ||
        over >= shown.length
      )
        return
      const next = moveInOrder(shown, rowPath, over)
      updatePrefs({ sortKey: 'manual' })
      if (activeList) {
        setStore((prev) =>
          prev
            ? {
                ...prev,
                playlists: (prev.playlists ?? []).map((item) =>
                  item.id === activeList.id ? { ...item, paths: next } : item
                )
              }
            : prev
        )
        api
          .videoNamedListItems(activeList.id, next)
          .catch((error) => onNotice(errorMessage(error)))
        return
      }
      setStore((prev) =>
        prev ? { ...prev, orders: { ...prev.orders, [dir]: next } } : prev
      )
      api.videoOrderSave(dir, next).catch((error) => onNotice(errorMessage(error)))
    },
    [state?.playlist, updatePrefs, activeList, dir, onNotice]
  )

  const removeRow = useCallback(
    (rowPath: string) => {
      setHiddenRows((current) => new Set(current).add(pathKey(rowPath)))
      if (activeList) {
        const nextPaths = activeList.paths.filter(
          (item) => pathKey(item) !== pathKey(rowPath)
        )
        setStore((prev) =>
          prev
            ? {
                ...prev,
                playlists: (prev.playlists ?? []).map((item) =>
                  item.id === activeList.id ? { ...item, paths: nextPaths } : item
                )
              }
            : prev
        )
        api
          .videoNamedListItems(activeList.id, nextPaths)
          .catch((error) => onNotice(errorMessage(error)))
        return
      }
      api
        .videoPlaylistRemove(rowPath, dir)
        .catch((error) => onNotice(errorMessage(error)))
    },
    [activeList, dir, onNotice]
  )

  const startRowDrag = (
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
        reorderRow(rowPath, toIndex)
      },
      onCancel: () => setDrag(null)
    })
  }

  const playing = state?.playing ?? false
  const silent = (state?.muted ?? false) || (state?.volume ?? 0) <= 0
  const duration = state?.duration ?? 0
  const position = scrub ?? state?.position ?? 0
  const clamped = duration > 0 ? Math.min(Math.max(position, 0), duration) : 0
  const played = duration > 0 ? (clamped / duration) * 100 : 0
  /**
   * The seek bar is uncontrolled on purpose. Reports arrive twice a second and each one
   * re-renders the panel; a controlled `value` written back on those renders yanks the
   * native thumb out of the drag, so the bar is painted from the cast state only while the
   * user is not holding it, and the browser owns the thumb during a drag.
   */
  const seekRef = useRef<HTMLInputElement>(null)
  const scrubbing = useRef(false)
  const shownPosition =
    duration > 0 ? Math.min(Math.max(state?.position ?? 0, 0), duration) : 0
  useEffect(() => {
    if (scrubbing.current) return
    const bar = seekRef.current
    if (bar) bar.value = String(shownPosition)
  }, [shownPosition, duration])

  /** Commit a seek and hold the thumb where it was let go until the response lands. */
  const commitSeek = (value: number) => {
    setScrub(value)
    api
      .androidCastCommand('seek', value)
      .then((next) => {
        applyState(next)
        scrubbing.current = false
        setScrub(null)
      })
      .catch((error) => {
        scrubbing.current = false
        setScrub(null)
        onNotice(t('androidCast.sendFailed', { detail: errorMessage(error) }))
      })
  }
  const connected = Boolean(state?.connected)
  const oneItem = (state?.playlist.length ?? 0) <= 1
  const adb = state?.adb
  const rate = state?.rate ?? 1
  const title = state?.title || path.replace(/^.*[\\/]/, '')
  const playlist = state?.playlist ?? []

  return (
    <div className="android-cast">
      <div className="android-cast-panel">
        <div className="android-cast-head">
          <div className="android-cast-title" title={title}>
            {title}
          </div>
          <div className="android-cast-status">
            <span
              className={`android-cast-dot${connected ? ' on' : ''}`}
              aria-hidden="true"
            />
            {connected ? t('androidCast.connected') : t('androidCast.waiting')}
          </div>
        </div>
        <div className="android-cast-bar">
          <div className="video-row">
            <button
              type="button"
              className="video-ctl"
              data-tip={t('video.prev')}
              aria-label={t('video.prev')}
              disabled={!state || oneItem}
              onClick={() => send('prev')}
            >
              <IconPrev size={16} />
            </button>
            <button
              type="button"
              className="video-ctl"
              data-tip={playing ? t('video.pause') : t('video.play')}
              aria-label={playing ? t('video.pause') : t('video.play')}
              disabled={!state}
              onClick={() => send(playing ? 'pause' : 'play')}
            >
              {playing ? <IconPause size={16} /> : <IconPlay size={16} />}
            </button>
            <button
              type="button"
              className="video-ctl"
              data-tip={t('video.next')}
              aria-label={t('video.next')}
              disabled={!state || oneItem}
              onClick={() => send('next')}
            >
              <IconNext size={16} />
            </button>
            <span className="video-time">
              {formatTime(clamped)} / {formatTime(duration)}
            </span>
            <input
              ref={seekRef}
              className="video-seek"
              type="range"
              min={0}
              max={duration || 0}
              step={0.01}
              defaultValue={0}
              aria-label={t('video.seek')}
              disabled={!state || duration <= 0}
              style={
                {
                  '--video-played': `${played}%`,
                  '--video-buffered': '100%'
                } as CSSProperties
              }
              onChange={(event) => setScrub(Number(event.target.value))}
              onPointerDown={(event) => {
                scrubbing.current = true
                // Capture the pointer so the release still arrives when the thumb is dragged
                // past the bar's edge (the left end, the start of the video) instead of
                // being lost to whatever sits beside the bar.
                try {
                  event.currentTarget.setPointerCapture(event.pointerId)
                } catch {
                  // The pointer was already released; the window still ends the gesture.
                }
              }}
              onPointerUp={(event) => {
                commitSeek(Number(event.currentTarget.value))
              }}
              onPointerCancel={() => {
                scrubbing.current = false
                setScrub(null)
                if (seekRef.current) {
                  seekRef.current.value = String(shownPosition)
                }
              }}
              onKeyUp={(event) => {
                commitSeek(Number(event.currentTarget.value))
              }}
              onBlur={(event) => {
                if (scrub !== null) {
                  commitSeek(Number(event.currentTarget.value))
                }
              }}
            />
            <button
              type="button"
              className="video-ctl"
              data-tip={silent ? t('video.unmute') : t('video.mute')}
              aria-label={silent ? t('video.unmute') : t('video.mute')}
              disabled={!state}
              onClick={() => send('toggleMute')}
            >
              {silent ? <IconMute size={16} /> : <IconVolume size={16} />}
            </button>
            <input
              className="video-volume"
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={silent ? 0 : state?.volume ?? 1}
              aria-label={t('video.volume')}
              disabled={!state}
              style={
                {
                  '--video-volume': `${(silent ? 0 : state?.volume ?? 1) * 100}%`
                } as CSSProperties
              }
              onChange={(event) => send('volume', Number(event.target.value))}
            />
            <select
              className="video-select video-rate-select"
              value={SPEEDS.includes(rate) ? rate : 1}
              aria-label={t('video.speed')}
              disabled={!state}
              onChange={(event) => send('rate', Number(event.target.value))}
            >
              {SPEEDS.map((speed) => (
                <option key={speed} value={speed}>
                  {speed}x
                </option>
              ))}
            </select>
          </div>
        </div>
        {state && playlist.length > 0 && (
          <div className="detached-playlist android-cast-playlist">
            <div className="detached-playlist-head">
              <span className="detached-playlist-title">
                {t('video.playlist')}{' '}
                <span className="detached-playlist-count">{playlist.length}</span>
              </span>
              <div className="detached-playlist-sort">
                <select
                  className="video-select detached-sort-select"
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
                  className={`video-ctl detached-sort-btn${sortDesc ? ' desc' : ''}`}
                  title={sortDesc ? t('video.sortDesc') : t('video.sortAsc')}
                  aria-label={sortDesc ? t('video.sortDesc') : t('video.sortAsc')}
                  onClick={() => updatePrefs({ sortDesc: !sortDesc })}
                >
                  <IconSort size={15} />
                </button>
                <select
                  className="video-select detached-sort-select detached-loop-select"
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
            </div>
            <div className="video-playlist-rows" ref={rowsRef}>
              {playlist.map((item, index) => {
                const progress = progressByKey.get(pathKey(item.path)) ?? null
                const watched = Boolean(item.watched) || wasWatched(progress)
                const finished = Boolean(item.watched) || Boolean(progress?.played)
                return (
                  <div
                    key={item.path}
                    className={`video-row-item${
                      index === state.index ? ' active' : ''
                    }${watched ? ' played' : ''}${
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
                      drag.gap === playlist.length &&
                      index === playlist.length - 1 &&
                      drag.gap !== drag.from + 1
                        ? ' drop-after'
                        : ''
                    }`}
                  >
                    <span
                      className="video-row-grip"
                      data-tip={t('video.drag')}
                      onPointerDown={(event) =>
                        startRowDrag(event, item.path, index)
                      }
                    >
                      ⋮
                    </span>
                    <button
                      type="button"
                      className="video-row-name"
                      data-tip={item.name}
                      onClick={() => send('play', undefined, item.path)}
                    >
                      {item.name}
                    </button>
                    {finished && (
                      <span className="video-row-flag" title={t('video.watched')}>
                        ✓
                      </span>
                    )}
                    <button
                      type="button"
                      className="video-row-remove"
                      data-tip={t('video.remove')}
                      aria-label={t('video.remove')}
                      onClick={() => removeRow(item.path)}
                    >
                      ×
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
        )}
        <div className="android-cast-audio">
          <label className="android-cast-toggle">
            <input
              type="checkbox"
              checked={Boolean(state?.audioOnPc)}
              disabled={!state}
              onChange={(event) => send('audioOnPc', event.target.checked ? 1 : 0)}
            />
            <span>{t('androidCast.audioOnPc')}</span>
          </label>
          <div className="android-cast-audio-note">
            {t('androidCast.audioOnPcNote')}
          </div>
        </div>
        <div className="android-cast-config">
          <label className="android-cast-field">
            <span>{t('androidCast.port')}</span>
            <input
              className="android-cast-input"
              type="number"
              min={1024}
              max={65535}
              value={portDraft}
              disabled={!state || configBusy}
              onChange={(event) => setPortDraft(event.target.value)}
              aria-label={t('androidCast.port')}
            />
          </label>
          <label className="android-cast-field">
            <span>{t('androidCast.pin')}</span>
            <input
              className="android-cast-input"
              inputMode="numeric"
              maxLength={8}
              value={pinDraft}
              disabled={!state || configBusy}
              onChange={(event) =>
                setPinDraft(event.target.value.replace(/\D/g, ''))
              }
              aria-label={t('androidCast.pin')}
            />
          </label>
          <button
            type="button"
            className="btn"
            disabled={!state || configBusy}
            onClick={saveConfig}
          >
            {t('androidCast.apply')}
          </button>
          {state?.deviceUrl && (
            <span className="android-cast-url">{state.deviceUrl}</span>
          )}
        </div>
        <div className="android-cast-detail">
          {state?.error
            ? state.error
            : state?.buffering
              ? t('androidCast.buffering')
              : state?.ended
                ? t('androidCast.ended')
                : !connected
                  ? t('androidCast.hint', {
                      host: state?.host || '127.0.0.1',
                      port: state?.port ?? 18765,
                      pin: state?.pin || ''
                    })
                  : ''}
        </div>
        <div className="android-cast-actions">
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={prepare}
          >
            <IconReload size={13} />
            {t('androidCast.retry')}
          </button>
          <button type="button" className="btn" onClick={stop}>
            <IconStop size={13} />
            {t('androidCast.stop')}
          </button>
        </div>
        {adb && (
          <div className={`android-cast-adb${adb.available ? '' : ' warn'}`}>
            {adb.available ? adb.message : t('androidCast.adbMissing')}
          </div>
        )}
      </div>
    </div>
  )
}
