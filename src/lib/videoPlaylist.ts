import { isAudio, isVideo } from './path'
import { pathKey } from './types'
import type { FsEntry, VideoProgress, VideoStore } from './tauri'

/** The sorts the playlist offers. `manual` is the order the reader dragged rows into. */
export type VideoSortKey =
  | 'manual'
  | 'name'
  | 'mtime'
  | 'size'
  | 'played'
  | 'progress'

export const VIDEO_SORT_KEYS: VideoSortKey[] = [
  'manual',
  'name',
  'mtime',
  'size',
  'played',
  'progress'
]

/** What happens when a video ends. */
export type VideoLoopMode = 'one' | 'sequence' | 'list'

export const VIDEO_LOOP_MODES: VideoLoopMode[] = ['one', 'sequence', 'list']

/** One row of the playlist: the file, and what the store remembers about it. */
export interface PlaylistItem {
  path: string
  name: string
  /** Last write time in epoch milliseconds; 0 when the filesystem reported none. */
  mtime: number
  bytes: number
  progress: VideoProgress | null
  /** True when the file is no longer on disk. */
  missing: boolean
}

/** The videos of a listing, in the order the disk answered. */
export function playlistEntries(entries: FsEntry[]): FsEntry[] {
  return entries.filter((entry) => !entry.isDir && isVideo(entry.path))
}

/** The audio files of a listing, in the order the disk answered. */
export function audioEntries(entries: FsEntry[]): FsEntry[] {
  return entries.filter((entry) => !entry.isDir && isAudio(entry.path))
}

/**
 * Every remembered place, keyed the way the frontend spells a path. The store keys are the
 * backend's normalized paths, so both sides are folded to the same key here rather than
 * compared as strings.
 */
export function progressMap(store: VideoStore | null): Map<string, VideoProgress> {
  const map = new Map<string, VideoProgress>()
  for (const [key, progress] of Object.entries(store?.items ?? {}))
    map.set(pathKey(key), progress)
  return map
}

/** A folder's hand-made order as path keys mapped to positions; unknown files sort last. */
export function orderIndex(order: string[] | undefined): Map<string, number> {
  const map = new Map<string, number>()
  const list = order ?? []
  list.forEach((path, index) => map.set(pathKey(path), index))
  return map
}

function progressRatio(item: PlaylistItem): number {
  const progress = item.progress
  if (!progress || !(progress.duration > 0)) return 0
  return Math.min(Math.max(progress.position / progress.duration, 0), 1)
}

const COMPARERS: Record<
  VideoSortKey,
  (a: PlaylistItem, b: PlaylistItem, order: Map<string, number>) => number
> = {
  manual: (a, b, order) =>
    (order.get(pathKey(a.path)) ?? Number.MAX_SAFE_INTEGER) -
    (order.get(pathKey(b.path)) ?? Number.MAX_SAFE_INTEGER),
  name: (a, b) =>
    a.name.localeCompare(b.name, undefined, {
      numeric: true,
      sensitivity: 'base'
    }),
  mtime: (a, b) => a.mtime - b.mtime,
  size: (a, b) => a.bytes - b.bytes,
  played: (a, b) =>
    Number(a.progress?.played ?? false) - Number(b.progress?.played ?? false),
  progress: (a, b) => progressRatio(a) - progressRatio(b)
}

/**
 * The rows in the order the list shows them. Every sort falls back to the name so two files
 * that tie never swap places between renders, and `manual` puts a file no order names last
 * rather than dropping it.
 */
export function sortPlaylist(
  items: PlaylistItem[],
  key: VideoSortKey,
  desc: boolean,
  order: string[] | undefined
): PlaylistItem[] {
  const index = orderIndex(order)
  const byName = COMPARERS.name
  return [...items].sort((a, b) => {
    const primary = COMPARERS[key](a, b, index)
    if (primary !== 0) return desc ? -primary : primary
    return byName(a, b, index)
  })
}

/**
 * The list with one row moved to another position, as raw paths. Dragging a row always
 * produces a full order, so a later sort can be switched back to it without losing files.
 */
export function moveInOrder(
  paths: string[],
  fromPath: string,
  toIndex: number
): string[] {
  const from = paths.indexOf(fromPath)
  if (from < 0) return paths
  const next = [...paths]
  const [moved] = next.splice(from, 1)
  const target = Math.min(Math.max(toIndex, 0), next.length)
  next.splice(target, 0, moved)
  return next
}

/**
 * The video one step before or after the current one in the list, wrapping round at either
 * end so the two buttons always have somewhere to go. Null when the current row is not in the
 * list at all.
 */
export function stepPath(
  items: PlaylistItem[],
  currentPath: string,
  step: -1 | 1
): string | null {
  if (items.length === 0) return null
  const index = items.findIndex((item) => item.path === currentPath)
  if (index < 0) return null
  return items[(index + step + items.length) % items.length].path
}

/**
 * The video to play once the current one ends, or null when the list stops here. `one`
 * replays the same file; `sequence` refuses to wrap; `list` wraps round to the first row.
 */
export function nextPath(
  items: PlaylistItem[],
  currentPath: string,
  mode: VideoLoopMode
): string | null {
  const index = items.findIndex((item) => item.path === currentPath)
  if (index < 0) return null
  if (mode === 'one') return currentPath
  const following = index + 1
  if (following < items.length) return items[following].path
  if (mode === 'list' && items.length > 0) return items[0].path
  return null
}

/** True once a video counts as watched: it ended, or the reader is within its last stretch. */
export function watched(
  progress: VideoProgress | null,
  position: number,
  duration: number
): boolean {
  if (progress?.played) return true
  return duration > 0 && position / duration >= 0.95
}

/**
 * True once a video has been played at all: it ended, or it was left somewhere past its
 * start. This is what greys a row, so a file the reader has opened and watched part of is
 * told apart from one never played.
 */
export function wasWatched(progress: VideoProgress | null): boolean {
  return !!progress && (progress.played || progress.position > 0)
}

/**
 * Where a video should start when it opens again. A place at the very end means the last
 * visit finished the file, so it starts over rather than sitting on its final frame.
 */
export function resumePosition(
  progress: VideoProgress | null,
  duration: number
): number {
  if (!progress || !(progress.position > 0)) return 0
  // A finished track always starts over, whatever the element currently knows about its
  // length — restoring its last place here would put the playhead at the end, where the
  // track ends immediately and the list just hops to the next file.
  if (progress.played) return 0
  if (duration > 0 && progress.position >= duration - 1.5) return 0
  return duration > 0 ? Math.min(progress.position, duration - 0.5) : progress.position
}
