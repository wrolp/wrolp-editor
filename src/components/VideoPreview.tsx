import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent
} from 'react'
import { invoke } from '@tauri-apps/api/core'
import { emit, listen } from '@tauri-apps/api/event'
import {
  getCurrentWindow,
  ProgressBarStatus
} from '@tauri-apps/api/window'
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
import { t } from '../lib/i18n'
import {
  api,
  errorMessage,
  type FileStat,
  type FsEntry,
  type CastPlaylistItem,
  type VideoPrefs,
  type VideoProgress,
  type VideoStore
} from '../lib/tauri'
import { basename, isVideo } from '../lib/path'
import { subscribeShelter } from '../lib/videoShelter'
import { beginRowDrag } from '../lib/playlistDrag'
import {
  SPEEDS,
  SEEK_STEP,
  type DetachedCommand,
  type DetachedPlaybackState
} from '../lib/detachedVideo'
import { pathKey } from '../lib/types'
import {
  VIDEO_LOOP_MODES,
  VIDEO_SORT_KEYS,
  moveInOrder,
  nextPath,
  playlistEntries,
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
  IconPencil,
  IconPlus,
  IconDetach,
  IconExitFullscreen,
  IconExternal,
  IconEye,
  IconEyeOff,
  IconFullscreen,
  IconLoop,
  IconMute,
  IconNext,
  IconPause,
  IconPlay,
  IconPhonePlay,
  IconPrev,
  IconPushpin,
  IconSettings,
  IconSort,
  IconSwap,
  IconVolume
} from './icons'

interface Props {
  path: string
  /** A sentence for the app's toast row (a failed hand-off to the system player). */
  onNotice: (message: string) => void
  /** Open another video from the playlist: a tab in the main window, the pane itself in its own. */
  onSelect: (path: string) => void
  /** Move this video into a window of its own; absent in a window that already is one. */
  onDetach?: () => void
  /** Play this video on an Android device (USB or local network); absent in a detached window. */
  onUsbCast?: (playlist: CastPlaylistItem[], position: number) => void
  /** Close the video: its tab in the main window, the window itself in a detached one. */
  onClose?: () => void
  /** What a row whose file is gone does: leave the list, or stay and be highlighted. */
  missingMode: 'remove' | 'mark'
  /** Set in a window of its own: the label of this window, for the main tab's remote controls. */
  remoteLabel?: string
  /** Set in a window of its own: whether that window is pinned above others. */
  pinned?: boolean
  /** Set in a window of its own: toggle the pin; absent where there is no window to pin. */
  onTogglePinned?: () => void
}

interface StateEvent {
  kind: 'progress' | 'order' | 'prefs' | 'playlist'
  key?: string
  progress?: VideoProgress
}

interface AudioDeviceOption {
  deviceId: string
  label: string
}

/** How much an Up/Down press changes the volume by, while playback skips by `SEEK_STEP`. */
const VOLUME_STEP = 0.05
/** How long the controls stay up while nothing moves over a playing video. */
const IDLE_CONTROLS_MS = 2200
/** How often the listed files are checked against the disk for one that has been deleted. */
const MISSING_CHECK_MS = 15000
/** How often a playing video's place is written to the store. */
const PROGRESS_EVERY_MS = 5000
/** How close to the end the next video is queued in mpv's playlist to be opened and cached ahead. */
const PREFETCH_LEAD_SECONDS = 20
/** What the player is set up like before the store has answered. */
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

const OBSERVED_PROPERTIES = [
  ['pause', 'flag'],
  ['time-pos', 'double', 'none'],
  ['duration', 'double', 'none'],
  ['seeking', 'flag'],
  ['paused-for-cache', 'flag'],
  ['eof-reached', 'flag'],
  ['volume', 'double'],
  ['mute', 'flag'],
  ['speed', 'double'],
  ['audio-delay', 'double']
] as const satisfies readonly MpvObservableProperty[]

/** Volume, mute and speed follow the reader from one video to the next within a session. */
let rememberedVolume = 1
let rememberedMuted = false
let rememberedRate = 1
/** Set when a video ended and the list moved on by itself. */
let autoPlayNext = false

function dirOf(filePath: string): string {
  const cut = filePath.replace(/[\\/][^\\/]*$/, '')
  return cut || filePath
}

/** `mm:ss`, or `h:mm:ss` once the video passes an hour; `--:--` while the length is unknown. */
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
 * The video player, driven by libmpv. mpv owns demuxing, hardware decoding, the audio
 * device clock, frame scheduling and A/V sync; this pane draws only the controls and
 * playlist and positions mpv's native surface over the transparent stage.
 */
export default function VideoPreview({
  path,
  onNotice,
  onSelect,
  onDetach,
  onUsbCast,
  onClose,
  missingMode,
  remoteLabel,
  pinned,
  onTogglePinned
}: Props) {
  const hostRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const controlsRef = useRef<HTMLDivElement>(null)
  const rateWrapRef = useRef<HTMLDivElement>(null)
  const rateMenuRef = useRef<HTMLDivElement>(null)
  const rateTriggerRef = useRef<HTMLButtonElement>(null)
  const syncWrapRef = useRef<HTMLDivElement>(null)
  const syncPopRef = useRef<HTMLDivElement>(null)
  const syncInputRef = useRef<HTMLInputElement>(null)
  const syncTriggerRef = useRef<HTMLButtonElement>(null)
  const playlistRef = useRef<HTMLElement>(null)
  const surfaceRef = useRef(0)
  const surfaceSize = useRef({ width: 0, height: 0 })
  const surfaceClickRef = useRef<() => void>(() => {})
  const surfaceDoubleClickRef = useRef<() => void>(() => {})
  const surfaceMoveRef = useRef<(y: number, height: number) => void>(() => {})
  const seekRef = useRef<HTMLInputElement>(null)
  const timeRef = useRef<HTMLSpanElement>(null)
  const rowsRef = useRef<HTMLDivElement>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  useEffect(() => () => dragCleanupRef.current?.(), [])
  const hideTimer = useRef<number | null>(null)
  const lastLoopMode = useRef<VideoLoopMode>('sequence')
  const hoveringControls = useRef(false)
  const scrubbing = useRef(false)
  const positionRef = useRef(0)
  const durationRef = useRef(0)
  const readyRef = useRef(false)
  const endedRef = useRef(false)
  // Mirrors the `playing` state synchronously: surface double clicks fire two click
  // events before React re-renders, so togglePlay must read the live value, not state.
  const playingRef = useRef(false)
  const resumePending = useRef(true)
  const loadedPath = useRef('')
  /** The next video appended to mpv's playlist for prefetching, empty when none is queued. */
  const prefetchRef = useRef('')
  /** Set once the finished video's place has been written at the end of the file. */
  const endSavedRef = useRef(false)
  const eventHandler = useRef<(event: MpvEvent) => void>(() => {})
  const [diskVersion, setDiskVersion] = useState(0)
  const [mpvReady, setMpvReady] = useState(false)
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const [duration, setDuration] = useState(0)
  const [volume, setVolume] = useState(rememberedVolume)
  const [muted, setMuted] = useState(rememberedMuted)
  const [rate, setRate] = useState(rememberedRate)
  const [rateOpen, setRateOpen] = useState(false)
  const [syncOpen, setSyncOpen] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [controlsShown, setControlsShown] = useState(true)
  const sinks: AudioDeviceOption[] = []
  const [missingKeys, setMissingKeys] = useState<Set<string>>(new Set())
  const [hiddenRows, setHiddenRows] = useState<Set<string>>(new Set())
  const [localProgress, setLocalProgress] = useState<Map<string, VideoProgress>>(
    new Map()
  )
  const [entries, setEntries] = useState<FsEntry[]>([])
  const [addedStats, setAddedStats] = useState<FileStat[]>([])
  const [store, setStore] = useState<VideoStore | null>(null)
  const [prefs, setPrefs] = useState<VideoPrefs>(DEFAULT_PREFS)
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
  const pathRef = useRef(path)
  const storeRef = useRef(store)
  pathRef.current = path
  storeRef.current = store
  readyRef.current = ready

  // The floating list opens on the trigger button and stays open until its button closes it;
  // switching between pinned/hidden or left/right resets only that temporary open state.
  useEffect(() => {
    setListOpen(false)
  }, [prefs.hidden, side])

  // The window is transparent so mpv's native surface shows through the video stage. Only
  // while a video pane is mounted does the page become transparent; every other view stays
  // painted by its own opaque surfaces.
  useEffect(() => {
    document.documentElement.classList.add('video-open')
    document.body.classList.add('video-open')
    hostRef.current?.focus({ preventScroll: true })
    return () => {
      document.documentElement.classList.remove('video-open')
      document.body.classList.remove('video-open')
    }
  }, [])

  // A delete from the Explorer leaves a row in the playlist until the periodic stat check
  // notices it; the backend announces the delete so both the listing and the check run now.
  useEffect(() => {
    const un = listen('entry-removed', () => setDiskVersion((v) => v + 1))
    return () => {
      void un.then((off) => off()).catch(() => {})
    }
  }, [])

  /** The folder's videos, for the playlist beside the picture. */
  useEffect(() => {
    let live = true
    api
      .listDir(dir)
      .then((list) => {
        if (live) setEntries(playlistEntries(list))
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

  const namedPlaylists = store?.playlists ?? []
  const activeList =
    namedPlaylists.find((item) => item.id === (prefs.activePlaylist ?? '')) ??
    null
  // A named list takes its items only from its own paths; the default list mixes the folder's
  // listing with the shared added list, as before.
  const sourcePaths = activeList ? activeList.paths : (store?.added ?? [])
  const sourceKey = sourcePaths.join('\n')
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
  }, [sourceKey])

  const progressByKey = useMemo(() => {
    const map = progressMap(store)
    for (const [key, progress] of localProgress) map.set(key, progress)
    return map
  }, [store, localProgress])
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

  const items = useMemo(() => {
    const seen = new Set<string>()
    const left = (itemPath: string) =>
      hiddenRows.has(pathKey(itemPath)) ||
      (!activeList && removedKeys.has(pathKey(itemPath)))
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
          missing: missingKeys.has(pathKey(entry.path))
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
        missing: missingKeys.has(key)
      })
    }
    return sortPlaylist(rows, sortKey, prefs.sortDesc, order)
  }, [
    entries,
    addedStats,
    activeList,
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

  /** The video that will follow the current one, or '' when the list stops or the next is gone. */
  const expectedNext = useMemo(() => {
    const next = nextPath(visibleItems, path, loopMode)
    if (!next || next === path) return ''
    return missingKeys.has(pathKey(next)) ? '' : next
  }, [visibleItems, path, loopMode, missingKeys])

  // Adding files to the playlist grows the list: scroll to the end to show the new rows.
  // Length-only check keeps sorting, stepping and removals from jumping the scrollbar.
  const prevAddedCount = useRef<{ scope: string; length: number } | null>(null)
  const listScope = activeList ? activeList.id : dirKey
  useEffect(() => {
    const prev = prevAddedCount.current
    prevAddedCount.current = { scope: listScope, length: visibleItems.length }
    if (!prev || prev.scope !== listScope || visibleItems.length <= prev.length)
      return
    const frame = window.requestAnimationFrame(() => {
      const box = rowsRef.current
      box?.scrollTo({ top: box.scrollHeight, behavior: 'smooth' })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [listScope, visibleItems.length])

  useEffect(() => setHiddenRows(new Set()), [listScope])

  // Keep the highlighted playing row in view when the playlist opens or steps to a track.
  // Vertical-only on the rows box: scrollIntoView would also scroll overflow-hidden ancestors
  // horizontally while the playlist is mid-transform, shifting stage.getBoundingClientRect().
  const currentKey = pathKey(path)
  useEffect(() => {
    if (!listShown) return
    const frame = window.requestAnimationFrame(() => {
      const box = rowsRef.current
      const row = box?.querySelector<HTMLElement>('.video-row-item.active')
      if (!box || !row) return
      const boxRect = box.getBoundingClientRect()
      const rowRect = row.getBoundingClientRect()
      let delta = 0
      if (rowRect.top < boxRect.top) delta = rowRect.top - boxRect.top
      else if (rowRect.bottom > boxRect.bottom)
        delta = rowRect.bottom - boxRect.bottom
      if (delta !== 0)
        box.scrollTo({ top: box.scrollTop + delta, behavior: 'smooth' })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [currentKey, listShown])

  const listedKey = useMemo(
    () =>
      activeList
        ? activeList.paths.join('\n')
        : [...entries.map((entry) => entry.path), ...(store?.added ?? [])].join(
            '\n'
          ),
    [entries, store, activeList]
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

  const pruned = useRef('')
  useEffect(() => {
    if (missingMode !== 'remove') return
    const gone = items.filter((item) => item.missing).map((item) => item.path)
    const key = gone.join('\n')
    if (gone.length === 0 || key === pruned.current) return
    pruned.current = key
    api.videoPlaylistForget(gone).catch(() => {})
  }, [items, missingMode])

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
          .catch((e) => onNotice(errorMessage(e)))
        return
      }
      api
        .videoPlaylistRemove(rowPath, dir)
        .catch((e) => onNotice(errorMessage(e)))
    },
    [dir, onNotice, activeList]
  )

  const updatePrefs = useCallback(
    (patch: Partial<VideoPrefs>) => {
      const next = { ...prefs, ...patch }
      setPrefs(next)
      api.videoPrefsSave(next).catch((e) => onNotice(errorMessage(e)))
    },
    [prefs, onNotice]
  )

  const reorderRow = useCallback(
    (rowPath: string, over: number) => {
      const shown = visibleItems.map((item) => item.path)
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
          .catch((e) => onNotice(errorMessage(e)))
        return
      }
      setStore((prev) =>
        prev ? { ...prev, orders: { ...prev.orders, [dir]: next } } : prev
      )
      api.videoOrderSave(dir, next).catch((e) => onNotice(errorMessage(e)))
    },
    [visibleItems, updatePrefs, dir, onNotice, activeList]
  )

  type ListEditor = { mode: 'create' | 'rename'; id?: string; value: string } | null
  const [listEditor, setListEditorRaw] = useState<ListEditor>(null)
  const listEditorRef = useRef<ListEditor>(null)
  const setListEditor = (next: ListEditor) => {
    listEditorRef.current = next
    setListEditorRaw(next)
  }

  const commitListEditor = async () => {
    const ed = listEditorRef.current
    if (!ed) return
    setListEditor(null)
    const name = ed.value.trim()
    if (!name) return
    try {
      if (ed.mode === 'create') {
        const id = await api.videoNamedListCreate(name)
        updatePrefs({ activePlaylist: id })
      } else if (ed.id) {
        await api.videoNamedListRename(ed.id, name)
      }
      loadStore()
    } catch (e) {
      onNotice(errorMessage(e))
    }
  }

  const deleteActiveList = async () => {
    if (!activeList) return
    try {
      await api.videoNamedListDelete(activeList.id)
      updatePrefs({ activePlaylist: '' })
      loadStore()
    } catch (e) {
      onNotice(errorMessage(e))
    }
  }

  const applySink = useCallback(
    async (sinkId: string) => {
      if (!mpvReady) return
      try {
        await setProperty('audio-device', sinkId || 'auto')
      } catch {
        if (sinkId) await setProperty('audio-device', 'auto').catch(() => {})
      }
    },
    [mpvReady]
  )

  useEffect(() => {
    if (mpvReady) void applySink(prefs.sinkId ?? '')
  }, [mpvReady, prefs.sinkId, applySink])

  useEffect(() => {
    rememberedVolume = volume
    rememberedMuted = muted
    rememberedRate = rate
  }, [volume, muted, rate])

  useEffect(() => {
    if (!mpvReady) return
    void setProperty('volume', volume * 100).catch(() => {})
  }, [mpvReady, volume])

  useEffect(() => {
    if (!mpvReady) return
    void setProperty('mute', muted).catch(() => {})
  }, [mpvReady, muted])

  useEffect(() => {
    if (!mpvReady) return
    void setProperty('speed', rate).catch(() => {})
  }, [mpvReady, rate])

  // Taskbar icon progress on Windows. Each window's icon has its own taskbar button, so a
  // detached player drives its own window's bar and the main window drives its own.
  useEffect(() => {
    const win = getCurrentWindow()
    if (!ready || failed) {
      void win
        .setProgressBar({ status: ProgressBarStatus.None, progress: 0 })
        .catch((e) => console.warn('taskbar progress clear failed', e))
      return
    }
    let lastKey = ''
    let warned = false
    const push = () => {
      const total = durationRef.current
      const pos = positionRef.current
      const progress =
        total > 0 ? clamp(Math.round((pos / total) * 100), 0, 100) : 0
      const status = playing ? ProgressBarStatus.Normal : ProgressBarStatus.Paused
      const key = `${status}:${progress}`
      if (key === lastKey) return
      lastKey = key
      void win.setProgressBar({ status, progress }).catch((e) => {
        if (!warned) {
          warned = true
          console.warn('taskbar progress update failed', e)
        }
      })
    }
    push()
    const id = window.setInterval(push, 500)
    return () => window.clearInterval(id)
  }, [playing, ready, failed, path])

  useEffect(
    () => () => {
      void getCurrentWindow()
        .setProgressBar({ status: ProgressBarStatus.None, progress: 0 })
        .catch((e) => console.warn('taskbar progress unmount clear failed', e))
    },
    []
  )

  // mpv's audio-delay is added to the sound: positive values delay audio, which shows the
  // picture earlier. This is the manual trim exposed beside the volume control.
  useEffect(() => {
    if (!mpvReady) return
    void setProperty(
      'audio-delay',
      clamp(prefs.syncOffsetMs || 0, -300, 300) / 1000
    ).catch(() => {})
  }, [mpvReady, prefs.syncOffsetMs])

  useEffect(() => {
    const onChange = () =>
      setFullscreen(document.fullscreenElement === hostRef.current)
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])

  useEffect(
    () => () => {
      if (hideTimer.current !== null) window.clearTimeout(hideTimer.current)
    },
    []
  )

  const clearHideTimer = useCallback(() => {
    if (hideTimer.current !== null) {
      window.clearTimeout(hideTimer.current)
      hideTimer.current = null
    }
  }, [])

  const inBottomBand = useRef(false)

  const scheduleHide = useCallback(() => {
    clearHideTimer()
    if (
      !playing ||
      hoveringControls.current ||
      inBottomBand.current ||
      rateOpen ||
      syncOpen
    )
      return
    hideTimer.current = window.setTimeout(() => {
      hideTimer.current = null
      if (
        !hoveringControls.current &&
        !scrubbing.current &&
        !inBottomBand.current
      )
        setControlsShown(false)
    }, IDLE_CONTROLS_MS)
  }, [clearHideTimer, playing, rateOpen, syncOpen])

  // A native <select> popup opens up into mpv's native child window and gets hidden behind
  // it, so speed uses a custom menu placed inside the strip the native surface leaves clear.
  useEffect(() => {
    if (!rateOpen) return
    clearHideTimer()
    const active = rateMenuRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')
    active?.focus({ preventScroll: true })
    const onPointerDown = (event: PointerEvent) => {
      if (!rateWrapRef.current?.contains(event.target as Node)) setRateOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [rateOpen, clearHideTimer])

  // Vertical A/V sync popup follows the same rule: mpv steps clear of it while it is open.
  useEffect(() => {
    if (!syncOpen) return
    clearHideTimer()
    syncInputRef.current?.focus({ preventScroll: true })
    const onPointerDown = (event: PointerEvent) => {
      if (!syncWrapRef.current?.contains(event.target as Node)) setSyncOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [syncOpen, clearHideTimer])

  useEffect(() => {
    if (!controlsShown) {
      setRateOpen(false)
      setSyncOpen(false)
    }
  }, [controlsShown])

  const pokeControls = useCallback(() => {
    setControlsShown(true)
    scheduleHide()
  }, [scheduleHide])

  useEffect(() => {
    if (playing) scheduleHide()
    else {
      clearHideTimer()
      setControlsShown(true)
    }
    return clearHideTimer
  }, [playing, scheduleHide, clearHideTimer])

  // Leaving the window or losing focus while in the bottom strip releases the hold.
  useEffect(() => {
    const release = () => {
      inBottomBand.current = false
      scheduleHide()
    }
    window.addEventListener('blur', release)
    document.documentElement.addEventListener('mouseleave', release)
    return () => {
      window.removeEventListener('blur', release)
      document.documentElement.removeEventListener('mouseleave', release)
    }
  }, [scheduleHide])

  /** Draw the timeline thumb, its played fill, and the clock for a position. */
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
    seek.style.setProperty('--video-buffered', '100%')
    seek.setAttribute(
      'aria-valuetext',
      `${formatTime(position)} / ${formatTime(total)}`
    )
  }, [])

  const paintProgress = useCallback(() => {
    if (scrubbing.current) return
    paintTimeline(positionRef.current, durationRef.current)
  }, [paintTimeline])

  useEffect(() => {
    if (ready) paintProgress()
  }, [ready, paintProgress])

  useEffect(() => {
    if (!playing) return
    const id = window.setInterval(paintProgress, 250)
    return () => window.clearInterval(id)
  }, [playing, paintProgress])

  const saveProgress = useCallback(
    (finished = false) => {
      if (!readyRef.current) return
      const total = durationRef.current
      const position = positionRef.current
      if (total <= 0) return
      const played = finished || (total > 0 && position / total >= 0.95)
      const key = pathKey(pathRef.current)
      setLocalProgress((current) => {
        const next = new Map(current)
        if (position === 0 && !played) next.delete(key)
        else next.set(key, { position, duration: total, played })
        return next
      })
      api
        .videoProgressSave(pathRef.current, position, total, played)
        .catch(() => {})
    },
    []
  )

  useEffect(() => {
    if (!playing) return
    const id = window.setInterval(() => saveProgress(), PROGRESS_EVERY_MS)
    return () => window.clearInterval(id)
  }, [playing, saveProgress])

  const togglePlay = useCallback(() => {
    if (!mpvReady || !ready || failed) return
    const nowPlaying = playingRef.current
    playingRef.current = !nowPlaying
    if (nowPlaying) {
      setPlaying(false)
      setWaiting(false)
      void setProperty('pause', true).catch(() => {})
      saveProgress()
      return
    }
    if (endedRef.current) {
      endedRef.current = false
      positionRef.current = 0
      void command('seek', [0, 'absolute']).catch(() => {})
    }
    setPlaying(true)
    void setProperty('pause', false).catch((e) => {
      playingRef.current = false
      setPlaying(false)
      onNotice(errorMessage(e))
    })
  }, [failed, mpvReady, onNotice, ready, saveProgress])

  const seekTo = useCallback(
    (next: number) => {
      const total = durationRef.current
      if (!mpvReady || !ready || total <= 0) return
      const target = clamp(next, 0, total)
      positionRef.current = target
      paintTimeline(target, total)
      void command('seek', [target, 'absolute']).catch(() => {})
    },
    [mpvReady, paintTimeline, ready]
  )

  const seekBy = useCallback(
    (delta: number) => {
      seekTo(positionRef.current + delta)
      pokeControls()
    },
    [pokeControls, seekTo]
  )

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

  const toggleOneLoop = () => {
    if (loopMode === 'one') updatePrefs({ loopMode: lastLoopMode.current })
    else {
      lastLoopMode.current = loopMode
      updatePrefs({ loopMode: 'one' })
    }
  }

  const toggleFullscreen = useCallback(async () => {
    const host = hostRef.current
    if (!host) return
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else if (host.requestFullscreen) await host.requestFullscreen()
    } catch {
      // Denied by the webview: the pane simply stays as it is.
    }
  }, [])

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
    autoPlayNext = true
    saveProgress()
    onSelect(next)
  }

  /** What the end of a video does: the same one again, the next one, or nothing. */
  const onEnded = useCallback(() => {
    endedRef.current = true
    playingRef.current = false
    setPlaying(false)
    setWaiting(false)
    if (!endSavedRef.current) {
      endSavedRef.current = true
      saveProgress(true)
    }
    const current = pathRef.current
    const next = nextPath(visibleItems, current, loopMode)
    if (next === null) return
    if (next === current) {
      endedRef.current = false
      endSavedRef.current = false
      positionRef.current = 0
      paintTimeline(0, durationRef.current)
      void command('seek', [0, 'absolute'])
        .then(() => setProperty('pause', false))
        .catch(() => {})
      playingRef.current = true
      setPlaying(true)
      return
    }
    autoPlayNext = true
    // The next video is already queued in mpv's playlist: mpv moves on to it by itself at
    // the end of the file, and the file-loaded handler brings the path over.
    if (prefetchRef.current && pathKey(prefetchRef.current) === pathKey(next)) return
    onSelect(next)
  }, [loopMode, onSelect, paintTimeline, saveProgress, visibleItems])

  /** Near the end, queue the next video in mpv's playlist so mpv opens and caches it ahead. */
  const prefetchNext = (position: number) => {
    if (!mpvReady || failed) return
    const total = durationRef.current
    if (!(total > 0) || total - position > PREFETCH_LEAD_SECONDS) return
    if (prefetchRef.current) return
    const current = pathRef.current
    if (!loadedPath.current || pathKey(loadedPath.current) !== pathKey(current))
      return
    const next = nextPath(visibleItems, current, loopMode)
    if (!next || next === current) return
    if (missingKeys.has(pathKey(next))) return
    prefetchRef.current = next
    void command('loadfile', [next, 'append']).catch(() => {
      if (prefetchRef.current === next) prefetchRef.current = ''
    })
  }

  // When mounted inside a detached window, mirror playback state to the main window's tab
  // and execute commands from the remote bar drawn there.
  const remoteRef = useRef<{
    togglePlay: () => void
    seekTo: (next: number) => void
    seekBy: (delta: number) => void
    changeVolume: (next: number) => void
    toggleMute: () => void
    toggleOneLoop: () => void
    toggleFullscreen: () => Promise<void>
    setSortKey: (key: string) => void
    toggleSortDesc: () => void
    removeRow: (rowPath: string) => void
    select: (next: string) => void
    reorderRow: (rowPath: string, over: number) => void
    step: (delta: -1 | 1) => void
    publish: (withPlaylist?: boolean) => void
  } | null>(null)
  remoteRef.current = {
    togglePlay,
    seekTo,
    seekBy,
    changeVolume,
    toggleMute,
    toggleOneLoop,
    toggleFullscreen,
    setSortKey: (key) => updatePrefs({ sortKey: key }),
    toggleSortDesc: () => updatePrefs({ sortDesc: !prefs.sortDesc }),
    removeRow,
    select,
    reorderRow,
    step,
    publish: (withPlaylist = false) => {
      if (!remoteLabel) return
      const snapshot: DetachedPlaybackState = {
        label: remoteLabel,
        path,
        playing,
        position: positionRef.current,
        duration: durationRef.current,
        volume,
        muted,
        rate,
        loopOne: loopMode === 'one',
        fullscreen,
        sortKey,
        sortDesc: Boolean(prefs.sortDesc),
        ready,
        playlistLength: visibleItems.length,
        playlistTitle: activeList ? activeList.name : t('video.playlist'),
        ...(withPlaylist
          ? {
              playlist: visibleItems.map((item) => ({
                path: item.path,
                name: item.name,
                played: Boolean(item.progress?.played),
                watched: wasWatched(item.progress),
                missing: Boolean(item.missing)
              }))
            }
          : {})
      }
      void emit('video-detached-state', snapshot).catch(() => {})
    }
  }
  const playlistSignature = useMemo(
    () =>
      `${activeList?.id ?? ''}:${activeList?.name ?? ''}\n` +
      visibleItems
        .map(
          (item) =>
            `${item.path}\u0001${item.name}\u0001${item.missing ? 1 : 0}\u0001${
              wasWatched(item.progress) ? 1 : 0
            }\u0001${item.progress?.played ? 1 : 0}`
        )
        .join('\u0002'),
    [visibleItems, activeList]
  )
  useEffect(() => {
    if (!remoteLabel) return
    remoteRef.current?.publish(true)
    const id = window.setInterval(() => remoteRef.current?.publish(false), 300)
    const un = listen<DetachedCommand>('video-detached-cmd', (event) => {
      const cmd = event.payload
      const actions = remoteRef.current
      if (!cmd || cmd.label !== remoteLabel || !actions) return
      switch (cmd.action) {
        case 'request':
          actions.publish(true)
          break
        case 'toggle':
          actions.togglePlay()
          break
        case 'prev':
          actions.step(-1)
          break
        case 'next':
          actions.step(1)
          break
        case 'seek':
          if (typeof cmd.value === 'number') {
            actions.seekTo(cmd.value)
            actions.publish(false)
          }
          break
        case 'seekBy':
          if (typeof cmd.value === 'number') {
            actions.seekBy(cmd.value)
            actions.publish(false)
          }
          break
        case 'volume':
          if (typeof cmd.value === 'number') actions.changeVolume(cmd.value)
          break
        case 'mute':
          actions.toggleMute()
          break
        case 'rate':
          if (typeof cmd.value === 'number') setRate(cmd.value)
          break
        case 'loopOne':
          actions.toggleOneLoop()
          break
        case 'fullscreen':
          void actions.toggleFullscreen()
          break
        case 'play':
          if (cmd.path) actions.select(cmd.path)
          break
        case 'reorder':
          if (cmd.path && typeof cmd.value === 'number')
            actions.reorderRow(cmd.path, cmd.value)
          break
        case 'sortKey':
          if (cmd.key) actions.setSortKey(cmd.key)
          break
        case 'sortDesc':
          actions.toggleSortDesc()
          break
        case 'remove':
          if (cmd.path) actions.removeRow(cmd.path)
          break
      }
    })
    return () => {
      window.clearInterval(id)
      void un.then((off) => off()).catch(() => {})
    }
  }, [remoteLabel])
  useEffect(() => {
    if (remoteLabel) remoteRef.current?.publish(false)
  }, [
    remoteLabel,
    path,
    playing,
    volume,
    muted,
    rate,
    loopMode,
    duration,
    ready,
    fullscreen,
    sortKey,
    prefs.sortDesc,
    visibleItems.length
  ])
  useEffect(() => {
    if (remoteLabel) remoteRef.current?.publish(true)
  }, [remoteLabel, playlistSignature, sortKey, prefs.sortDesc])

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
        reorderRow(rowPath, toIndex)
      },
      onCancel: () => setDrag(null)
    })
  }

  const onStageClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    hostRef.current?.focus({ preventScroll: true })
    if (event.detail > 1) return
    togglePlay()
    pokeControls()
  }

  // The native surface's Tauri listener is registered once, so it must call the latest
  // playback closure rather than the one captured when the player first mounted.
  surfaceClickRef.current = () => {
    hostRef.current?.focus({ preventScroll: true })
    togglePlay()
    pokeControls()
  }
  surfaceDoubleClickRef.current = () => {
    hostRef.current?.focus({ preventScroll: true })
    pokeControls()
    void toggleFullscreen()
  }
  surfaceMoveRef.current = (y, height) => {
    const band = 96 * (window.devicePixelRatio || 1)
    if (height - y <= band) {
      // Pointer is in the bottom strip: show controls and hold them until it leaves.
      inBottomBand.current = true
      clearHideTimer()
      setControlsShown(true)
      return
    }
    inBottomBand.current = false
    pokeControls()
  }

  const onStageDoubleClick = () => {
    void toggleFullscreen()
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const key = event.key
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      const target = event.target as HTMLElement
      if (
        target.closest(
          'input:not(.video-seek), textarea, select, [contenteditable]'
        )
      )
        return
      event.preventDefault()
      seekBy(key === 'ArrowLeft' ? -SEEK_STEP : SEEK_STEP)
      return
    }
    if ((event.target as HTMLElement).closest('input, button, select')) return
    if (key === ' ' || key === 'k' || key === 'K') {
      event.preventDefault()
      togglePlay()
      pokeControls()
    } else if (key === 'ArrowUp' || key === 'ArrowDown') {
      event.preventDefault()
      const base = muted ? 0 : volume
      changeVolume(base + (key === 'ArrowUp' ? VOLUME_STEP : -VOLUME_STEP))
      pokeControls()
    } else if (key === 'm' || key === 'M') {
      toggleMute()
      pokeControls()
    } else if (key === 'f' || key === 'F') {
      void toggleFullscreen()
    }
  }

  const openExternal = () => {
    api.openInSystem(path).catch((e) => onNotice(errorMessage(e)))
  }

  const soundLevel = muted ? 0 : volume
  const silent = muted || volume === 0

  // Any webview layer that has to sit over the picture — the sidebar's menus, a dialog, the
  // tab strip's panels — cannot: the native child window is composited above the webview
  // whatever CSS says. While one is open the surface hides outright, and the picture is back
  // the moment the layer closes. The player's own popups take the narrower road below, where
  // the rectangle shrinks instead, because they live inside the picture.
  useEffect(() => {
    if (!mpvReady) return
    return subscribeShelter((open) => {
      const hwnd = surfaceRef.current
      if (hwnd) {
        void invoke('video_surface_set_visible', {
          hwnd,
          visible: !open
        }).catch(() => {})
      }
    })
  }, [mpvReady])

  // Position mpv's native video surface over exactly the stage, leaving the playlist and
  // every other pane to be painted by the webview.
  useEffect(() => {
    if (!mpvReady) return
    const stage = stageRef.current
    if (!stage) return
    let frame = 0
    const update = () => {
      window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(() => {
        const rect = stage.getBoundingClientRect()
        const hostRect = hostRef.current?.getBoundingClientRect()
        let left = hostRect ? Math.max(rect.left, hostRect.left) : rect.left
        let right = hostRect ? Math.min(rect.right, hostRect.right) : rect.right
        let top = rect.top
        let bottom = rect.bottom
        const controls = controlsRef.current
        if (ready && controlsShown && controls) {
          const bar = controls.getBoundingClientRect()
          if (bar.height > 0) bottom = Math.min(bottom, bar.top)
        }
        if (ready) {
          for (const openEl of [
            rateOpen ? rateMenuRef.current : null,
            syncOpen ? syncPopRef.current : null
          ]) {
            if (!openEl) continue
            const box = openEl.getBoundingClientRect()
            if (box.height > 0) bottom = Math.min(bottom, box.top)
          }
        }
        if (prefs.hidden) {
          // mpv is a native child window above the webview, so the trigger strip must stay
          // outside its rect to stay hoverable; an open list takes its column plus a 20px
          // column outside it for the collapse button.
          const reserve = listShown ? 280 : 20
          if (side === 'right') right = Math.min(right, rect.right - reserve)
          else left = Math.max(left, rect.left + reserve)
        }
        if (surfaceRef.current) {
          const scale = window.devicePixelRatio || 1
          const width = Math.max(1, Math.round((right - left) * scale))
          const height = Math.max(1, Math.round((bottom - top) * scale))
          void invoke('video_surface_set_rect', {
            hwnd: surfaceRef.current,
            x: Math.round(left * scale),
            y: Math.round(top * scale),
            width,
            height
          })
            .then(() => {
              const previous = surfaceSize.current
              if (
                mpvReady &&
                (previous.width !== width || previous.height !== height)
              )
                return command('video-reconfig', [])
              return undefined
            })
            .then(() => {
              surfaceSize.current = { width, height }
            })
            .catch(() => {})
        }
      })
    }
    const observer = new ResizeObserver(update)
    observer.observe(stage)
    if (controlsRef.current) observer.observe(controlsRef.current)
    if (playlistRef.current) observer.observe(playlistRef.current)
    window.addEventListener('resize', update)
    document.addEventListener('fullscreenchange', update)
    update()
    return () => {
      window.cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('resize', update)
      document.removeEventListener('fullscreenchange', update)
    }
  }, [mpvReady, prefs.hidden, prefs.side, fullscreen, ready, controlsShown, rateOpen, syncOpen, listShown, side])

  // Register mpv's event listener after initialization, then load the current file once
  // the remembered store is available so the saved place can be restored.
  const handleEvent = (event: MpvEvent) => {
    if (event.event === 'property-change') {
      switch (event.name) {
        case 'pause':
          playingRef.current = !event.data
          setPlaying(!event.data)
          if (!event.data) setWaiting(false)
          break
        case 'time-pos':
          if (typeof event.data === 'number' && Number.isFinite(event.data)) {
            positionRef.current = event.data
            if (!scrubbing.current)
              paintTimeline(event.data, durationRef.current)
            prefetchNext(event.data)
          }
          break
        case 'duration':
          if (typeof event.data === 'number' && Number.isFinite(event.data)) {
            durationRef.current = event.data
            setDuration(event.data)
          }
          break
        case 'seeking':
          setWaiting(Boolean(event.data))
          break
        case 'paused-for-cache':
          setWaiting(Boolean(event.data))
          break
        case 'eof-reached':
          if (
            event.data &&
            !endedRef.current &&
            (durationRef.current <= 0 ||
              positionRef.current >= durationRef.current - 1)
          )
            onEnded()
          break
        case 'volume':
          if (typeof event.data === 'number' && Number.isFinite(event.data))
            setVolume(clamp(event.data / 100, 0, 1))
          break
        case 'mute':
          setMuted(Boolean(event.data))
          break
        case 'speed':
          if (typeof event.data === 'number' && event.data > 0)
            setRate(event.data)
          break
        default:
          break
      }
      return
    }
    if (event.event === 'file-loaded') {
      void (async () => {
        try {
          const loaded = await getProperty<string>('path', 'string')
          let current = pathRef.current
          let adopted = false
          if (loaded && pathKey(loaded) !== pathKey(current)) {
            // mpv moved on to the next playlist entry by itself: the one queued for prefetch.
            if (
              !prefetchRef.current ||
              pathKey(loaded) !== pathKey(prefetchRef.current)
            )
              return
            prefetchRef.current = ''
            adopted = true
            current = loaded
            loadedPath.current = loaded
            endedRef.current = false
            endSavedRef.current = false
            resumePending.current = true
            positionRef.current = 0
            durationRef.current = 0
            readyRef.current = false
            autoPlayNext = false
            setFailed(false)
            setDuration(0)
            setWaiting(true)
            paintTimeline(0, 0)
            onSelect(loaded)
          }
          const value = await getProperty<number>('duration', 'double')
          const total =
            typeof value === 'number' && Number.isFinite(value) ? value : 0
          durationRef.current = total
          setDuration(total)
          if (resumePending.current) {
            resumePending.current = false
            const start = resumePosition(
              progressMap(storeRef.current).get(pathKey(current)) ?? null,
              total
            )
            if (start > 0) {
              positionRef.current = start
              paintTimeline(start, total)
              await command('seek', [start, 'absolute'])
            }
          }
          // The host may have been resized while mpv attached; ask the video output to
          // adopt the current window rectangle once the file has actually loaded.
          await command('video-reconfig', []).catch(() => {})
          readyRef.current = true
          setReady(true)
          setWaiting(false)
          const active = document.activeElement as HTMLElement | null
          if (
            !active ||
            !active.closest('input, textarea, select, button, [contenteditable]')
          )
            hostRef.current?.focus({ preventScroll: true })
          const play = adopted || autoPlayNext
          autoPlayNext = false
          await setProperty('pause', !play)
          playingRef.current = play
          if (play) setPlaying(true)
        } catch (e) {
          setFailed(true)
          setWaiting(false)
          onNotice(errorMessage(e))
        }
      })()
      return
    }
    if (event.event === 'end-file') {
      if (event.reason === 'eof') {
        // mpv moves straight on to a queued next entry without stopping, so the finished
        // video's place is recorded here before the next one takes over.
        if (!endSavedRef.current) {
          endSavedRef.current = true
          saveProgress(true)
        }
      } else if (event.reason === 'error') {
        prefetchRef.current = ''
        setFailed(true)
        setReady(false)
        setWaiting(false)
        playingRef.current = false
        setPlaying(false)
        const hwnd = surfaceRef.current
        surfaceRef.current = 0
        void (async () => {
          if (hwnd)
            await invoke('video_surface_uninstall_click', { hwnd }).catch(() => {})
          await destroy().catch(() => {})
          if (hwnd) await invoke('video_surface_destroy', { hwnd }).catch(() => {})
        })()
      }
      return
    }
    if (event.event === 'playback-restart') setWaiting(false)
  }
  eventHandler.current = (event) => handleEvent(event)

  useEffect(() => {
    let live = true
    let unlisten: (() => void) | null = null
    let unlistenClick: (() => void) | null = null
    let unlistenDoubleClick: (() => void) | null = null
    let unlistenMove: (() => void) | null = null
    const dropSurface = (): number => {
      const hwnd = surfaceRef.current
      surfaceRef.current = 0
      return hwnd
    }
    const start = async () => {
      let surface = 0
      try {
        surface = await invoke<number>('video_surface_create')
        if (!live) {
          if (surface) await invoke('video_surface_destroy', { hwnd: surface })
          return
        }
        surfaceRef.current = surface
        // Size the host before mpv attaches. Starting at 1x1 and enlarging later can leave
        // the embedded output configured for the old window size.
        const stage = stageRef.current
        if (stage) {
          const rect = stage.getBoundingClientRect()
          const scale = window.devicePixelRatio || 1
          const width = Math.max(1, Math.round(rect.width * scale))
          const height = Math.max(1, Math.round(rect.height * scale))
          await invoke('video_surface_set_rect', {
            hwnd: surface,
            x: Math.round(rect.left * scale),
            y: Math.round(rect.top * scale),
            width,
            height
          })
          surfaceSize.current = { width, height }
        }
        await init({
          initialOptions: {
            vo: 'gpu-next',
            hwdec: 'auto-safe',
            'keep-open': 'yes',
            'force-window': 'yes',
            // Open and cache the queued next playlist entry in the background so the
            // hand-off at the end of the current file is smooth.
            'prefetch-playlist': 'yes',
            // The app owns keyboard and mouse controls; mpv only renders the video.
            'input-default-bindings': 'no',
            'input-vo-keyboard': 'no',
            wid: surface,
            pause: 'yes'
          },
          observedProperties: OBSERVED_PROPERTIES
        })
        if (!live) {
          await destroy().catch(() => {})
          if (surface) await invoke('video_surface_destroy', { hwnd: surface })
          return
        }
        unlisten = await listenEvents((event) => eventHandler.current(event))
        if (!live) {
          unlisten()
          await destroy().catch(() => {})
          if (surface) await invoke('video_surface_destroy', { hwnd: surface })
          return
        }
        unlistenClick = await listen<{ hwnd: number }>(
          'video-surface-click',
          ({ payload }) => {
            if (payload?.hwnd !== surfaceRef.current) return
            surfaceClickRef.current()
          }
        )
        unlistenDoubleClick = await listen<{ hwnd: number }>(
          'video-surface-dblclick',
          ({ payload }) => {
            if (payload?.hwnd !== surfaceRef.current) return
            surfaceDoubleClickRef.current()
          }
        )
        unlistenMove = await listen<{
          hwnd: number
          y: number
          height: number
        }>('video-surface-move', ({ payload }) => {
          if (payload?.hwnd !== surfaceRef.current) return
          surfaceMoveRef.current(payload.y, payload.height)
        })
        if (!live) {
          unlisten()
          unlistenClick()
          unlistenDoubleClick()
          unlistenMove()
          await destroy().catch(() => {})
          if (surface) await invoke('video_surface_destroy', { hwnd: surface })
          return
        }
        await invoke('video_surface_install_click', { hwnd: surface }).catch(
          () => {}
        )
        setMpvReady(true)
      } catch (e) {
        if (surface) {
          await invoke('video_surface_uninstall_click', { hwnd: surface }).catch(() => {})
          void invoke('video_surface_destroy', { hwnd: surface })
        }
        if (!live) return
        setFailed(true)
        setReady(false)
        onNotice(errorMessage(e))
      }
    }
    void start()
    return () => {
      live = false
      if (unlisten) unlisten()
      if (unlistenClick) unlistenClick()
      if (unlistenDoubleClick) unlistenDoubleClick()
      if (unlistenMove) unlistenMove()
      setMpvReady(false)
      const hwnd = dropSurface()
      void (async () => {
        if (hwnd)
          await invoke('video_surface_uninstall_click', { hwnd }).catch(() => {})
        await destroy().catch(() => {})
        if (hwnd) await invoke('video_surface_destroy', { hwnd }).catch(() => {})
      })()
    }
    // Initialized once for the lifetime of the pane; changing files only changes the load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!mpvReady || !store) return
    if (loadedPath.current && pathKey(loadedPath.current) === pathKey(path)) {
      loadedPath.current = path
      return
    }
    loadedPath.current = path
    endedRef.current = false
    endSavedRef.current = false
    prefetchRef.current = ''
    resumePending.current = true
    positionRef.current = 0
    durationRef.current = 0
    readyRef.current = false
    setReady(false)
    setFailed(false)
    setDuration(0)
    playingRef.current = false
    setPlaying(false)
    setWaiting(true)
    paintTimeline(0, 0)
    void command('loadfile', [path, 'replace']).catch((e) => {
      setFailed(true)
      setWaiting(false)
      onNotice(errorMessage(e))
    })
  }, [mpvReady, store, path, onNotice, paintTimeline])

  // A queued prefetch that is no longer the next video (sort, order, loop mode or a vanished
  // file changed it) is dropped from mpv's playlist so it cannot take over at the end.
  useEffect(() => {
    const queued = prefetchRef.current
    if (!queued) return
    if (expectedNext && pathKey(expectedNext) === pathKey(queued)) return
    prefetchRef.current = ''
    void command('playlist-clear', []).catch(() => {})
  }, [expectedNext, path])

  // The active file's own watched state must not trigger a reload when the store ticks.
  useEffect(() => {
    if (loadedPath.current && loadedPath.current !== path) loadedPath.current = ''
  }, [path])

  return (
    <div
      ref={hostRef}
      className={`video-view${failed ? ' failed' : ''}`}
      tabIndex={0}
      data-controls={controlsShown ? 'shown' : 'hidden'}
      data-list={prefs.hidden ? (listShown ? 'hover' : 'hidden') : 'pinned'}
      data-side={side}
      onKeyDown={onKeyDown}
      onMouseMove={pokeControls}
      onMouseLeave={() => {
        if (playing) scheduleHide()
      }}
    >
      <div className="video-stage" ref={stageRef}>
        {failed ? (
          <div className="video-error" role="alert">
            <div className="video-error-title">{t('video.error')}</div>
            <div className="video-error-actions">
              <button type="button" className="btn" onClick={openExternal}>
                {t('unopenable.open')}
              </button>
            </div>
          </div>
        ) : (
          <>
            <div
              className="video-el"
              role="presentation"
              onClick={onStageClick}
              onDoubleClick={onStageDoubleClick}
            />
            {!ready && (
              <div className="video-loading">{t('video.loading')}</div>
            )}
            {ready && waiting && (
              <div className="video-spinner" aria-hidden="true" />
            )}
            {ready && !playing && !waiting && (
              <button
                type="button"
                className="video-big-play"
                title={t('video.play')}
                aria-label={t('video.play')}
                onClick={() => {
                  togglePlay()
                  hostRef.current?.focus({ preventScroll: true })
                }}
              >
                <IconPlay size={32} />
              </button>
            )}
            {ready && (
              <div
                ref={controlsRef}
                className="video-controls"
                data-tip-off
                onMouseEnter={() => {
                  hoveringControls.current = true
                  clearHideTimer()
                  setControlsShown(true)
                }}
                onMouseLeave={() => {
                  hoveringControls.current = false
                  if (playing) scheduleHide()
                }}
              >
                <div className="video-row">
                  <button
                    type="button"
                    className="video-ctl"
                    data-tip={t('video.prev')}
                    data-tip-align="left"
                    aria-label={t('video.prev')}
                    disabled={visibleItems.length <= 1}
                    onClick={() => step(-1)}
                  >
                    <IconPrev size={16} />
                  </button>
                  <button
                    type="button"
                    className="video-ctl"
                    data-tip={playing ? t('video.pause') : t('video.play')}
                    data-tip-align="left"
                    aria-label={playing ? t('video.pause') : t('video.play')}
                    onClick={togglePlay}
                  >
                    {playing ? <IconPause size={16} /> : <IconPlay size={16} />}
                  </button>
                  <button
                    type="button"
                    className="video-ctl"
                    data-tip={t('video.next')}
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
                    onChange={(event) => seekTo(Number(event.target.value))}
                    onPointerDown={() => {
                      scrubbing.current = true
                      clearHideTimer()
                      setControlsShown(true)
                    }}
                    onPointerUp={() => {
                      scrubbing.current = false
                      paintProgress()
                      if (playing) scheduleHide()
                    }}
                    onPointerCancel={() => {
                      scrubbing.current = false
                      paintProgress()
                      if (playing) scheduleHide()
                    }}
                  />
                  <button
                    type="button"
                    className="video-ctl"
                    data-tip={silent ? t('video.unmute') : t('video.mute')}
                    aria-label={silent ? t('video.unmute') : t('video.mute')}
                    onClick={() => {
                      toggleMute()
                      pokeControls()
                    }}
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
                      {
                        '--video-volume': `${soundLevel * 100}%`
                      } as CSSProperties
                    }
                    aria-label={t('video.volume')}
                    onChange={(event) => {
                      changeVolume(Number(event.target.value))
                      pokeControls()
                    }}
                  />
                  {(() => {
                    const syncMs = prefs.syncOffsetMs ?? 0
                    const label = `${syncMs > 0 ? '+' : ''}${syncMs}ms`
                    const pct = ((clamp(syncMs, -300, 300) + 300) / 600) * 100
                    return (
                      <div ref={syncWrapRef} className="video-sync-wrap">
                        <button
                          ref={syncTriggerRef}
                          type="button"
                          className={`video-rate-btn video-sync-btn${syncOpen ? ' open' : ''}${syncMs !== 0 ? ' active' : ''}`}
                          data-tip={syncOpen ? undefined : t('video.sync')}
                          aria-label={t('video.sync')}
                          aria-haspopup="dialog"
                          aria-expanded={syncOpen}
                          onClick={() => {
                            setSyncOpen((open) => !open)
                            setRateOpen(false)
                            pokeControls()
                          }}
                        >
                          {label}
                        </button>
                        {syncOpen && (
                          <div
                            ref={syncPopRef}
                            className="video-sync-pop"
                            role="dialog"
                            aria-label={t('video.sync')}
                            onKeyDown={(event) => {
                              if (event.key === 'Escape') {
                                event.preventDefault()
                                event.stopPropagation()
                                setSyncOpen(false)
                                syncTriggerRef.current?.focus({ preventScroll: true })
                              }
                            }}
                          >
                            <span className="video-sync-pop-value">{label}</span>
                            <div className="video-sync-slider-box">
                              <input
                                ref={syncInputRef}
                                className="video-sync-vertical"
                                type="range"
                                min={-300}
                                max={300}
                                step={10}
                                value={syncMs}
                                style={
                                  {
                                    '--sync-fill-start': `${Math.min(50, pct)}%`,
                                    '--sync-fill-end': `${Math.max(50, pct)}%`
                                  } as CSSProperties
                                }
                                aria-label={t('video.sync')}
                                onChange={(event) => {
                                  updatePrefs({
                                    syncOffsetMs: Number(event.target.value)
                                  })
                                  pokeControls()
                                }}
                              />
                            </div>
                            <button
                              type="button"
                              className="video-sync-reset"
                              onClick={() => {
                                updatePrefs({ syncOffsetMs: 0 })
                                pokeControls()
                                syncInputRef.current?.focus({ preventScroll: true })
                              }}
                            >
                              0ms
                            </button>
                          </div>
                        )}
                      </div>
                    )
                  })()}
                  <div ref={rateWrapRef} className="video-rate-wrap">
                    <button
                      ref={rateTriggerRef}
                      type="button"
                      className={`video-rate-btn${rateOpen ? ' open' : ''}`}
                      data-tip={rateOpen ? undefined : t('video.speed')}
                      aria-label={t('video.speed')}
                      aria-haspopup="menu"
                      aria-expanded={rateOpen}
                      onClick={() => {
                        setRateOpen((open) => !open)
                        setSyncOpen(false)
                        pokeControls()
                      }}
                    >
                      {rate}x
                    </button>
                    {rateOpen && (
                      <div
                        ref={rateMenuRef}
                        className="video-rate-menu"
                        role="menu"
                        aria-label={t('video.speed')}
                        onKeyDown={(event) => {
                          if (event.key === 'Escape') {
                            event.preventDefault()
                            event.stopPropagation()
                            setRateOpen(false)
                            rateTriggerRef.current?.focus({ preventScroll: true })
                            return
                          }
                          const steps: Record<string, number> = {
                            ArrowRight: 1,
                            ArrowLeft: -1,
                            ArrowDown: 2,
                            ArrowUp: -2
                          }
                          const step = steps[event.key]
                          if (!step) return
                          event.preventDefault()
                          event.stopPropagation()
                          const items = Array.from(
                            rateMenuRef.current?.querySelectorAll<HTMLButtonElement>(
                              '[role="menuitemradio"]'
                            ) ?? []
                          )
                          const index = items.indexOf(
                            document.activeElement as HTMLButtonElement
                          )
                          const next = (index + step + items.length) % items.length
                          items[next]?.focus()
                        }}
                      >
                        {SPEEDS.map((speed) => (
                          <button
                            key={speed}
                            type="button"
                            role="menuitemradio"
                            aria-checked={rate === speed}
                            className={`video-rate-item${rate === speed ? ' active' : ''}`}
                            onClick={() => {
                              setRate(speed)
                              setRateOpen(false)
                              pokeControls()
                              rateTriggerRef.current?.focus({ preventScroll: true })
                            }}
                          >
                            {speed}x
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    className={`video-ctl${loopMode === 'one' ? ' on' : ''}`}
                    data-tip={t('video.loop.one')}
                    aria-label={t('video.loop.one')}
                    aria-pressed={loopMode === 'one'}
                    onClick={toggleOneLoop}
                  >
                    <IconLoop size={16} />
                  </button>
                  <button
                    type="button"
                    className="video-ctl"
                    data-tip={
                      fullscreen
                        ? t('video.exitFullscreen')
                        : t('video.fullscreen')
                    }
                    aria-label={
                      fullscreen
                        ? t('video.exitFullscreen')
                        : t('video.fullscreen')
                    }
                    onClick={() => void toggleFullscreen()}
                  >
                    {fullscreen ? (
                      <IconExitFullscreen size={16} />
                    ) : (
                      <IconFullscreen size={16} />
                    )}
                  </button>
                  {onDetach && (
                    <button
                      type="button"
                      className="video-ctl"
                      data-tip={t('video.detach')}
                      data-tip-align="right"
                      aria-label={t('video.detach')}
                      onClick={onDetach}
                    >
                      <IconDetach size={15} />
                    </button>
                  )}
                  {onUsbCast && (
                    <button
                      type="button"
                      className="video-ctl"
                      data-tip={t('video.usbCast')}
                      data-tip-align="right"
                      aria-label={t('video.usbCast')}
                      onClick={() =>
                        onUsbCast(
                          visibleItems.map((item) => ({
                            path: item.path,
                            name: item.name,
                            mtime: item.mtime,
                            bytes: item.bytes
                          })),
                          positionRef.current
                        )
                      }
                    >
                      <IconPhonePlay size={15} />
                    </button>
                  )}
                  {onTogglePinned && (
                    <button
                      type="button"
                      className={`video-ctl${pinned ? ' on' : ''}`}
                      data-tip={t('video.pinOnTop')}
                      data-tip-align="right"
                      aria-label={t('video.pinOnTop')}
                      aria-pressed={Boolean(pinned)}
                      onClick={() => {
                        onTogglePinned()
                        pokeControls()
                      }}
                    >
                      <IconPushpin size={15} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="video-ctl"
                    data-tip={t('unopenable.open')}
                    data-tip-align="right"
                    aria-label={t('unopenable.open')}
                    onClick={openExternal}
                  >
                    <IconExternal size={14} />
                  </button>
                  {onClose && (
                    <button
                      type="button"
                      className="video-ctl"
                      data-tip={t('video.close')}
                      data-tip-align="right"
                      aria-label={t('video.close')}
                      onClick={() => {
                        saveProgress()
                        onClose()
                      }}
                    >
                      <IconClose size={15} />
                    </button>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </div>
      {ready && !failed && (
        <div className="video-controls-backplate" aria-hidden="true" />
      )}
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
        ref={playlistRef}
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
            title={prefs.hidden ? t('video.playlistShow') : t('video.playlistHide')}
            aria-label={
              prefs.hidden ? t('video.playlistShow') : t('video.playlistHide')
            }
            onClick={() => updatePrefs({ hidden: !prefs.hidden })}
          >
            {prefs.hidden ? <IconEye size={15} /> : <IconEyeOff size={15} />}
          </button>
        </div>
        <div className="video-playlist-lists">
          <select
            className="video-select"
            value={activeList ? activeList.id : ''}
            aria-label={t('video.playlist')}
            title={activeList?.name ?? t('video.playlistDefault')}
            onChange={(event) => {
              setListEditor(null)
              updatePrefs({ activePlaylist: event.target.value })
            }}
          >
            <option value="">{t('video.playlistDefault')}</option>
            {namedPlaylists.map((list) => (
              <option key={list.id} value={list.id}>
                {list.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="video-ctl"
            title={t('video.playlistNew')}
            aria-label={t('video.playlistNew')}
            onClick={() => setListEditor({ mode: 'create', value: '' })}
          >
            <IconPlus size={15} />
          </button>
          <button
            type="button"
            className="video-ctl"
            title={t('video.playlistRename')}
            aria-label={t('video.playlistRename')}
            disabled={!activeList}
            onClick={() =>
              activeList &&
              setListEditor({
                mode: 'rename',
                id: activeList.id,
                value: activeList.name
              })
            }
          >
            <IconPencil size={14} />
          </button>
          <button
            type="button"
            className="video-ctl"
            title={t('video.playlistDelete')}
            aria-label={t('video.playlistDelete')}
            disabled={!activeList}
            onClick={() => void deleteActiveList()}
          >
            <IconClose size={15} />
          </button>
        </div>
        {listEditor && (
          <div className="video-playlist-editor">
            <input
              className="video-list-name-input"
              autoFocus
              value={listEditor.value}
              placeholder={t('video.playlistName')}
              aria-label={t('video.playlistName')}
              onChange={(event) =>
                setListEditor({ ...listEditor, value: event.target.value })
              }
              onBlur={() => void commitListEditor()}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  void commitListEditor()
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  setListEditor(null)
                }
              }}
            />
          </div>
        )}
        <div className="video-playlist-tools">
          <select
            className="video-select"
            value={sortKey}
            aria-label={t('video.sort')}
            title={t('video.sort')}
            onChange={(event) =>
              updatePrefs({ sortKey: event.target.value })
            }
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
            aria-label={prefs.sortDesc ? t('video.sortDesc') : t('video.sortAsc')}
            onClick={() => updatePrefs({ sortDesc: !prefs.sortDesc })}
          >
            <IconSort size={15} />
          </button>
          <select
            className="video-select"
            value={loopMode}
            aria-label={t('video.loop')}
            title={t('video.loop')}
            onChange={(event) =>
              updatePrefs({ loopMode: event.target.value })
            }
          >
            {VIDEO_LOOP_MODES.map((mode) => (
              <option key={mode} value={mode}>
                {t(`video.loop.${mode}`)}
              </option>
            ))}
          </select>
          <select
            className="video-select"
            value={prefs.sinkId ?? ''}
            aria-label={t('video.sink')}
            title={t('video.sink')}
            onChange={(event) => {
              const sinkId = event.target.value
              updatePrefs({ sinkId })
              void applySink(sinkId)
            }}
          >
            <option value="">{t('video.sinkDefault')}</option>
            {sinks.map((device) => (
              <option key={device.deviceId} value={device.deviceId}>
                {device.label || t('video.sinkDefault')}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="video-ctl"
            title={t('video.sinkSettings')}
            aria-label={t('video.sinkSettings')}
            onClick={() => {
              api
                .openSoundSettings()
                .catch((e) => onNotice(errorMessage(e)))
            }}
          >
            <IconSettings size={15} />
          </button>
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
