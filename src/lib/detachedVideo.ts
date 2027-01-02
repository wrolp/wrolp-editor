import { emit } from '@tauri-apps/api/event'

/** Playback rates offered by the speed selector, from half speed to 12x. */
export const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2, 4, 6, 8, 12]

/** Seconds a Left/Right press skips, in the player and on the remote bar that mirrors it. */
export const SEEK_STEP = 5

export interface DetachedPlaylistItem {
  path: string
  name: string
  /** Watched to the end — the row gets its ✓, as in the player's own list. */
  played: boolean
  /** Opened and left anywhere past the start — the row's name goes dim, as in the player's own list. */
  watched: boolean
  missing: boolean
}

/** Snapshot of a detached window's player, sent to the main window's placeholder page. */
export interface DetachedPlaybackState {
  label: string
  path: string
  playing: boolean
  position: number
  duration: number
  volume: number
  muted: boolean
  rate: number
  loopOne: boolean
  fullscreen: boolean
  sortKey: string
  sortDesc: boolean
  ready: boolean
  playlistLength: number
  playlistTitle?: string
  /** Present on full snapshots (request and list changes), omitted on progress ticks. */
  playlist?: DetachedPlaylistItem[]
}

export type DetachedAction =
  | 'request'
  | 'toggle'
  | 'prev'
  | 'next'
  | 'seek'
  | 'seekBy'
  | 'volume'
  | 'mute'
  | 'rate'
  | 'loopOne'
  | 'fullscreen'
  | 'play'
  | 'reorder'
  | 'sortKey'
  | 'sortDesc'
  | 'remove'

export interface DetachedCommand {
  label: string
  action: DetachedAction
  value?: number
  path?: string
  key?: string
}

export function sendDetachedCommand(
  label: string,
  action: DetachedAction,
  value?: number,
  path?: string,
  key?: string
) {
  return emit('video-detached-cmd', { label, action, value, path, key }).catch(() => {})
}
