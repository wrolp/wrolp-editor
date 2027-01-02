// The Explorer's row orders: the keys the sort menu offers, and the comparison the tree
// draws with. The name comparison keeps the backend listing's shape (`name_order::natural_cmp`:
// stem first, extension as a tie-break, digit runs by value) but reads the characters in the
// system locale's collation — the same reading the playlist's `localeCompare` takes — so a
// Chinese Windows sorts Han names by pinyin (北京 before 上海) where the raw code-point order
// the backend lists with does not.

import type { FsEntry } from './tauri'

export type ExplorerSortKey = 'name' | 'date' | 'type' | 'size'
export type ExplorerSortDir = 'asc' | 'desc'
export type ExplorerSort = `${ExplorerSortKey}-${ExplorerSortDir}`

export const DEFAULT_EXPLORER_SORT: ExplorerSort = 'name-asc'

/** Every order the menu offers, in the order it lists them. */
export const EXPLORER_SORTS: readonly ExplorerSort[] = [
  'name-asc',
  'name-desc',
  'date-desc',
  'date-asc',
  'type-asc',
  'type-desc',
  'size-desc',
  'size-asc'
]

/** A stored order, or the default for a value this build does not know. */
export function parseExplorerSort(value: string): ExplorerSort {
  return (EXPLORER_SORTS as readonly string[]).includes(value)
    ? (value as ExplorerSort)
    : DEFAULT_EXPLORER_SORT
}

export function sortKeyOf(sort: ExplorerSort): ExplorerSortKey {
  return (
    sort.endsWith('-desc') ? sort.slice(0, -5) : sort.slice(0, -4)
  ) as ExplorerSortKey
}

export function sortDirOf(sort: ExplorerSort): ExplorerSortDir {
  return sort.endsWith('-desc') ? 'desc' : 'asc'
}

/**
 * The rows of one folder in `sort` order. Folders always come first: the tree mixes both,
 * and a file between two folders reads as a folder somebody forgot to expand. The direction
 * applies inside each group, and to the name breaks ties in every order.
 */
export function sortEntries(
  entries: readonly FsEntry[],
  sort: ExplorerSort
): FsEntry[] {
  const key = sortKeyOf(sort)
  const sign = sortDirOf(sort) === 'desc' ? -1 : 1
  return [...entries].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
    return sign * compareWithin(a, b, key)
  })
}

function compareWithin(a: FsEntry, b: FsEntry, key: ExplorerSortKey): number {
  switch (key) {
    case 'date':
      return a.mtime - b.mtime || naturalCompare(a.name, b.name)
    case 'size':
      return a.bytes - b.bytes || naturalCompare(a.name, b.name)
    case 'type':
      return (
        compareText(extOf(a.name), extOf(b.name)) ||
        naturalCompare(a.name, b.name)
      )
    default:
      return naturalCompare(a.name, b.name)
  }
}

/**
 * Compare two names the way a reader goes down the list: stems first, extensions only as a
 * tie-break, digit runs by value — `IMG_2` before `IMG_10` — and the characters in the
 * system locale's collation, so a Chinese Windows reads Han names in pinyin order (阿波罗
 * before 北京). What the collation calls equal — `A.png` and `a.png` — keeps the order the
 * listing arrived in.
 */
export function naturalCompare(left: string, right: string): number {
  const [leftStem, leftExt] = splitName(left)
  const [rightStem, rightExt] = splitName(right)
  return compareText(leftStem, rightStem) || compareText(leftExt, rightExt)
}

/** The name without a folder's trailing separator and without its extension. */
function splitName(name: string): [string, string] {
  const trimmed = name.endsWith('/') ? name.slice(0, -1) : name
  const dot = trimmed.lastIndexOf('.')
  return dot <= 0
    ? [trimmed, '']
    : [trimmed.slice(0, dot), trimmed.slice(dot + 1)]
}

/** A folder's type order: the extension without the dot, so `.png` groups together. */
function extOf(name: string): string {
  return splitName(name)[1]
}

/**
 * The name collator: the runtime's own locale — the same reading the playlist's
 * `localeCompare(undefined)` takes — so both lists order names the same way whatever the UI
 * language is set to. `numeric` keeps digit runs by value — `IMG_2` before `IMG_10` — and
 * `base` keeps the reading case-blind, the way the old lowercase compare did.
 */
const nameCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base'
})

/**
 * Text in the system locale's collation: pinyin on a Chinese Windows (北京大学 before 上海),
 * digit runs by value, case-blind. What the collation calls equal falls through to the
 * spelled digit runs, then to the listing's own order.
 */
function compareText(left: string, right: string): number {
  const byLocale = nameCollator.compare(left, right)
  if (byLocale) return byLocale
  // Numeric collation counts `02` and `2` as the same value, but the spellings still keep an
  // order of their own — the fewer leading zeros, the earlier — instead of leaving every tie
  // to whatever the listing happened to read.
  return spelledDigitRuns(left, right)
}

/** The order digit runs spell in when the collation calls two names equal. */
function spelledDigitRuns(left: string, right: string): number {
  const a = Array.from(left)
  const b = Array.from(right)
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (isDigit(a[i]) && isDigit(b[j])) {
      const aStart = i
      const bStart = j
      while (i < a.length && isDigit(a[i])) i++
      while (j < b.length && isDigit(b[j])) j++
      const bySpelling = i - aStart - (j - bStart)
      if (bySpelling) return bySpelling
    } else if (a[i] === b[j]) {
      i++
      j++
    } else {
      // The names differ somewhere the collation does not read — `A` against `a` — and the
      // listing's order is as good a tie-break as any.
      return 0
    }
  }
  return 0
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9'
}
