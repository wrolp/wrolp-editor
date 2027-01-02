import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent
} from 'react'
import { listen } from '@tauri-apps/api/event'
import { t } from '../lib/i18n'
import { beginRowDrag } from '../lib/playlistDrag'
import { pathKey } from '../lib/types'
import { VIDEO_SORT_KEYS } from '../lib/videoPlaylist'
import {
  SEEK_STEP,
  SPEEDS,
  sendDetachedCommand,
  type DetachedAction,
  type DetachedPlaybackState
} from '../lib/detachedVideo'
import {
  IconExitFullscreen,
  IconFullscreen,
  IconList,
  IconLoop,
  IconMute,
  IconNext,
  IconPause,
  IconPlay,
  IconPrev,
  IconSort,
  IconVolume
} from './icons'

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

/** Remote playback bar for the main-window page left behind by a detached video window. */
export default function DetachedVideoControls({
  label
}: {
  label: string
}) {
  const [state, setState] = useState<DetachedPlaybackState | null>(null)
  const [scrub, setScrub] = useState<number | null>(null)
  const [listShown, setListShown] = useState(true)
  const [drag, setDrag] = useState<{
    path: string
    from: number
    gap: number
  } | null>(null)
  const rowsRef = useRef<HTMLDivElement>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  useEffect(() => () => dragCleanupRef.current?.(), [])

  useEffect(() => {
    let live = true
    setState(null)
    setScrub(null)
    const un = listen<DetachedPlaybackState>('video-detached-state', (event) => {
      if (!live || event.payload?.label !== label) return
      const payload = event.payload
      setState((prev) =>
        payload.playlist || !prev
          ? payload
          : { ...payload, playlist: prev.playlist }
      )
    })
    void sendDetachedCommand(label, 'request')
    return () => {
      live = false
      void un.then((off) => off()).catch(() => {})
    }
  }, [label])

  const currentPath = state?.path
  // Vertical-only scrolling on the list box so nothing scrolls the page or panel sideways.
  useEffect(() => {
    if (!listShown) return
    const box = rowsRef.current
    const row = box?.querySelector<HTMLElement>('.video-row-item.active')
    if (!box || !row) return
    const boxRect = box.getBoundingClientRect()
    const rowRect = row.getBoundingClientRect()
    let delta = 0
    if (rowRect.top < boxRect.top) delta = rowRect.top - boxRect.top
    else if (rowRect.bottom > boxRect.bottom) delta = rowRect.bottom - boxRect.bottom
    if (delta !== 0) box.scrollTo({ top: box.scrollTop + delta, behavior: 'smooth' })
  }, [currentPath, listShown])

  const listLength = state?.playlist?.length
  const prevListLength = useRef<number | null>(null)
  // Newly added items land at the end of the added list: show them by scrolling to the bottom.
  useEffect(() => {
    if (!listShown || listLength === undefined) return
    const prev = prevListLength.current
    prevListLength.current = listLength
    if (prev === null || listLength <= prev) return
    const frame = window.requestAnimationFrame(() => {
      const box = rowsRef.current
      box?.scrollTo({ top: box.scrollHeight, behavior: 'smooth' })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [listLength, listShown])

  const cmd = (action: DetachedAction, value?: number, path?: string) => {
    void sendDetachedCommand(label, action, value, path)
  }

  // Left/Right skip through the video the way they do in the player itself. This page has no
  // focusable host of its own, so the listener sits on the window; a control that owns the
  // arrow keys natively (a slider, the rate menu) keeps them, and the seek bar deliberately
  // does not — it is the same rule the player's own key handler applies.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      if (event.defaultPrevented) return
      const target = event.target as HTMLElement | null
      if (
        target?.closest(
          'input:not(.video-seek), textarea, select, [contenteditable]'
        )
      )
        return
      event.preventDefault()
      cmd(
        'seekBy',
        event.key === 'ArrowLeft' ? -SEEK_STEP : SEEK_STEP
      )
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [label])

  const duration = state?.duration ?? 0
  const position = scrub ?? state?.position ?? 0
  const clamped = duration > 0 ? Math.min(Math.max(position, 0), duration) : 0
  const played = duration > 0 ? (clamped / duration) * 100 : 0
  const volume = state?.volume ?? 1
  const muted = state?.muted ?? false
  const silent = muted || volume === 0
  const rate = state?.rate ?? 1
  const playing = state?.playing ?? false
  const loopOne = state?.loopOne ?? false
  const fullscreen = state?.fullscreen ?? false
  const oneItem = (state?.playlistLength ?? 0) <= 1
  const playlist = state?.playlist ?? []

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
        cmd('reorder', toIndex, rowPath)
      },
      onCancel: () => setDrag(null)
    })
  }

  return (
    <div
      className="detached-panel"
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="detached-video-bar">
        <div className="video-row">
          <button
            type="button"
            className="video-ctl"
            data-tip={t('video.prev')}
            disabled={oneItem}
            onClick={() => cmd('prev')}
          >
            <IconPrev size={16} />
          </button>
          <button
            type="button"
            className="video-ctl"
            data-tip={playing ? t('video.pause') : t('video.play')}
            disabled={!state?.ready}
            onClick={() => cmd('toggle')}
          >
            {playing ? <IconPause size={16} /> : <IconPlay size={16} />}
          </button>
          <button
            type="button"
            className="video-ctl"
            data-tip={t('video.next')}
            disabled={oneItem}
            onClick={() => cmd('next')}
          >
            <IconNext size={16} />
          </button>
          <span className="video-time">
            {formatTime(clamped)} / {formatTime(duration)}
          </span>
          <input
            className="video-seek"
            type="range"
            min={0}
            max={duration || 0}
            step={0.01}
            value={clamped}
            aria-label={t('video.seek')}
            style={
              {
                '--video-played': `${played}%`,
                '--video-buffered': '100%'
              } as CSSProperties
            }
            onChange={(event) => {
              const next = Number(event.target.value)
              setScrub(next)
              cmd('seek', next)
            }}
            onPointerUp={() => {
              window.setTimeout(() => setScrub(null), 300)
            }}
            onKeyUp={() => {
              window.setTimeout(() => setScrub(null), 300)
            }}
          />
          <button
            type="button"
            className="video-ctl"
            data-tip={silent ? t('video.unmute') : t('video.mute')}
            onClick={() => cmd('mute')}
          >
            {silent ? <IconMute size={16} /> : <IconVolume size={16} />}
          </button>
          <input
            className="video-volume"
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={silent ? 0 : volume}
            style={
              { '--video-volume': `${(silent ? 0 : volume) * 100}%` } as CSSProperties
            }
            aria-label={t('video.volume')}
            onChange={(event) => cmd('volume', Number(event.target.value))}
          />
          <button
            type="button"
            className={`video-ctl${loopOne ? ' on' : ''}`}
            data-tip={t('video.loop.one')}
            aria-pressed={loopOne}
            onClick={() => cmd('loopOne')}
          >
            <IconLoop size={16} />
          </button>
          <select
            className="video-select video-rate-select"
            value={SPEEDS.includes(rate) ? rate : 1}
            aria-label={t('video.speed')}
            data-tip={t('video.speed')}
            onChange={(event) => cmd('rate', Number(event.target.value))}
          >
            {SPEEDS.map((speed) => (
              <option key={speed} value={speed}>
                {speed}x
              </option>
            ))}
          </select>
          <button
            type="button"
            className="video-ctl"
            data-tip={fullscreen ? t('video.exitFullscreen') : t('video.fullscreen')}
            aria-pressed={fullscreen}
            onClick={() => cmd('fullscreen')}
          >
            {fullscreen ? <IconExitFullscreen size={16} /> : <IconFullscreen size={16} />}
          </button>
          <button
            type="button"
            className={`video-ctl${listShown ? ' on' : ''}`}
            data-tip={t('video.playlist')}
            aria-pressed={listShown}
            onClick={() => setListShown((shown) => !shown)}
          >
            <IconList size={16} />
          </button>
        </div>
      </div>
      {listShown && (
        <div className="detached-playlist">
          <div className="detached-playlist-head">
            <span className="detached-playlist-title">
              {state?.playlistTitle ?? t('video.playlist')}{' '}
              <span className="detached-playlist-count">{playlist.length}</span>
            </span>
            <div className="detached-playlist-sort">
              <select
                className="video-select detached-sort-select"
                value={state?.sortKey ?? 'name'}
                aria-label={t('video.sort')}
                data-tip={t('video.sort')}
                onChange={(event) =>
                  void sendDetachedCommand(
                    label,
                    'sortKey',
                    undefined,
                    undefined,
                    event.target.value
                  )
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
                className={`video-ctl detached-sort-btn${state?.sortDesc ? ' desc' : ''}`}
                data-tip={state?.sortDesc ? t('video.sortDesc') : t('video.sortAsc')}
                onClick={() => cmd('sortDesc')}
              >
                <IconSort size={15} />
              </button>
            </div>
          </div>
          <div className="video-playlist-rows" ref={rowsRef}>
            {playlist.map((item, index) => (
              <div
                key={item.path}

                className={`video-row-item${pathKey(item.path) === pathKey(currentPath ?? '') ? ' active' : ''}${
                  item.watched ? ' played' : ''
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
                  onPointerDown={(event) => startRowDrag(event, item.path, index)}
                >
                  ⋮
                </span>
                <button
                  type="button"
                  className="video-row-name"
                  data-tip={item.missing ? t('video.missingFile') : item.name}
                  onClick={() => cmd('play', undefined, item.path)}
                >
                  {item.name}
                </button>
                {item.played && (
                  <span className="video-row-flag" title={t('video.watched')}>
                    ✓
                  </span>
                )}
                <button
                  type="button"
                  className="video-row-remove"
                  data-tip={t('video.remove')}
                  aria-label={t('video.remove')}
                  onClick={() => cmd('remove', undefined, item.path)}
                >
                  ×
                </button>
              </div>
            ))}
            {playlist.length === 0 && (
              <div className="video-playlist-empty">{t('video.playlistEmpty')}</div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
