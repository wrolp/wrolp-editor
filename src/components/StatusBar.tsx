import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { t } from '../lib/i18n'
import { drawnLabel, isBitmapImage, isDrawnDoc } from '../lib/path'
import { IconBranch, IconLock } from './icons'
import {
  isFileTab,
  type DiffStats,
  type EditStats,
  type Tab
} from '../lib/types'

/** The Source Control summary, shown whatever file is on screen. */
export interface GitSummary {
  /** The repository's folder name, shown only when more than one is listed. */
  repo?: string
  branch: string
  ahead: number
  behind: number
  changed: number
}

interface Props {
  tab: Tab | null
  line: number
  column: number
  stats: EditStats
  /**
   * `LF`, `CRLF` or `CR` — what a save of this tab would write as its line ending, or empty
   * when the tab has no text to end. Language-neutral, like the size next to it.
   */
  eol: string
  /** Added/removed lines of a comparison tab; null while any other tab is showing. */
  diff: DiffStats | null
  /** Branch, divergence and changed-file count; null when there is no repository. */
  git: GitSummary | null
  /** Opens the Source Control view when the git summary is clicked. */
  onGitClick?: () => void
  /** Inline-completion state for the file on screen; null when there is no file to switch. */
  ai: { on: boolean; busy: boolean } | null
  /** Turns this file's inline completion on or off. */
  onToggleAi?: () => void
  /** How much one completion may cover, for the menu the status item opens. */
  aiLength?: 'line' | 'block'
  /** Picks the completion length; stored globally, unlike the per-file switch. */
  onAiLength?: (length: 'line' | 'block') => void
  /** Where the PDF reader stands; null when the file on screen is not a PDF. */
  pdf: { page: number; total: number } | null
  /** Take the PDF reader to a page the user typed. */
  onPdfGo?: (page: number) => void
  /** The stacked gallery's place; null when no stacked gallery is on screen. */
  gallery?: { current: number; total: number } | null
  /** Take the stacked gallery to a picture the user typed. */
  onGalleryGo?: (page: number) => void
}

/**
 * Bytes as Explorer shows them: 1024-based, at most one decimal. Units are
 * language-neutral, so this needs no translation.
 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

/**
 * The place a reader is at, and the way to another one.
 *
 * A reader's place is a number they think in, so the bar both says it and takes one: the same
 * box reports where the document is and jumps when a page is typed into it. Committed on Enter
 * or on leaving the box, like the reader's own size box, so a half-typed number is not a jump.
 *
 * The PDF's pages and the stacked gallery's pictures are the same thought in different words,
 * so they share this one box: it says what the number is of, takes a number, and lands on the
 * nearest place there is.
 */
function PlaceControl({
  label,
  place,
  total,
  hint,
  onGo
}: {
  /** What the number is of, written before the box; empty when the bar needs no word for it. */
  label?: string
  place: number
  total: number
  /** The box's tooltip: what typing a number into it does. */
  hint: string
  onGo: (place: number) => void
}) {
  const [draft, setDraft] = useState(String(place))
  /** While the box has focus the reader is typing, and a scroll must not overwrite that. */
  const typing = useRef(false)
  useEffect(() => {
    if (!typing.current) setDraft(String(place))
  }, [place])

  const commit = () => {
    const parsed = Number.parseInt(draft.trim(), 10)
    if (Number.isNaN(parsed)) {
      setDraft(String(place))
      return
    }
    // The reader's own range: a zero or a page past the end lands on the nearest page there is.
    const next = Math.min(total, Math.max(1, parsed))
    setDraft(String(next))
    if (next !== place) onGo(next)
  }

  return (
    <span className="sb-place">
      {label && <span>{label}</span>}
      <input
        className="sb-place-input"
        type="text"
        inputMode="numeric"
        value={draft}
        title={hint}
        aria-label={label ?? hint}
        onChange={(event) => setDraft(event.target.value)}
        onFocus={() => {
          typing.current = true
        }}
        onBlur={() => {
          typing.current = false
          commit()
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur()
        }}
      />
      <span>/ {total}</span>
    </span>
  )
}

export default function StatusBar({
  tab,
  line,
  column,
  stats,
  eol,
  diff,
  git,
  onGitClick,
  ai,
  onToggleAi,
  aiLength = 'line',
  onAiLength,
  pdf,
  onPdfGo,
  gallery,
  onGalleryGo
}: Props) {
  // The bar is one row tall and clipped, so the AI menu lives in a portal above it. It sits
  // at the item's right edge, which keeps it on screen wherever the bar has pushed that item.
  const aiButtonRef = useRef<HTMLButtonElement>(null)
  const [aiMenu, setAiMenu] = useState<{ left: number; top: number } | null>(
    null
  )

  useEffect(() => {
    if (!aiMenu) return
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Element | null
      if (target?.closest?.('.sb-ai-menu')) return
      if (aiButtonRef.current?.contains(target as Node)) return
      setAiMenu(null)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setAiMenu(null)
    }
    document.addEventListener('pointerdown', dismiss, true)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', dismiss, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [aiMenu])

  const openAiMenu = () => {
    if (aiMenu) {
      setAiMenu(null)
      return
    }
    const rect = aiButtonRef.current?.getBoundingClientRect()
    if (!rect) return
    setAiMenu({ left: Math.max(8, rect.right - 200), top: rect.top - 6 })
  }
  // A comparison tab shows two files, so the file counters (selection, size, dirty) and
  // the single caret readout do not apply to it; it gets the diff totals instead.
  const file = tab && isFileTab(tab)
  const comparing = tab?.compare ?? null
  // A picture is not text: its "character count" is the byte decoder's opinion, and the
  // caret belongs to an editor that is not on screen. Only the size on disk is real.
  const picture = !!tab && !tab.isSettings && isBitmapImage(tab.path)
  // A PDF or an Office document is read rather than edited, so the same three readouts are
  // invented numbers here too: there is no buffer behind the viewer to count.
  const reader = !!tab && !tab.isSettings && isDrawnDoc(tab.path)
  const counters = file && !picture && !reader
  return (
    <div className="statusbar">
      <span className="sb-path">
        {tab
          ? tab.isSettings
            ? t('tab.settings')
            : tab.merge
              ? tab.name
              : tab.commit
                ? t('git.commitTab.status', { short: tab.commit.entry.short })
                : comparing
                  ? t('cmp.label', {
                      left: comparing.left.name,
                      right: comparing.right.name
                    })
                  : tab.path
          : t('status.noFile')}
      </span>
      <span className="sb-spacer" />
      {git && (
        <button
          type="button"
          className="sb-git"
          onClick={onGitClick}
          title={t('git.statusTitle', {
            branch: git.branch,
            ahead: git.ahead,
            behind: git.behind,
            changed: git.changed
          })}
        >
          <IconBranch size={11} />
          {git.repo && <span className="sb-git-repo">{git.repo} ·</span>}
          <span className="sb-git-branch">{git.branch}</span>
          {git.ahead > 0 && (
            <span className="ahead">
              <span className="git-arrow">↑</span>
              {git.ahead}
            </span>
          )}
          {git.behind > 0 && (
            <span className="behind">
              <span className="git-arrow">↓</span>
              {git.behind}
            </span>
          )}
          {git.changed > 0 && (
            <span className="sb-git-changes">{git.changed}</span>
          )}
        </button>
      )}
      {counters && stats.selectionChars > 0 && (
        <span className="sb-selection">
          {stats.selectionLines > 1
            ? t('status.selectionLines', {
                n: stats.selectionChars.toLocaleString(),
                lines: stats.selectionLines
              })
            : t('status.selection', {
                n: stats.selectionChars.toLocaleString()
              })}
        </span>
      )}
      {counters && (
        <span className="sb-total">
          {t('status.totalChars', { n: stats.totalChars.toLocaleString() })}
        </span>
      )}
      {file && tab.bytes !== null && (
        <span className="sb-size">{formatBytes(tab.bytes)}</span>
      )}
      {file && tab.encrypted && (
        <span className={`sb-lock${tab.locked ? ' is-locked' : ''}`}>
          <IconLock size={11} locked={!!tab.locked} />
          {t(tab.locked ? 'enc.statusLocked' : 'enc.statusEncrypted')}
        </span>
      )}
      {counters && tab.dirty && (
        <span className="sb-dirty is-dirty">{t('status.dirty')}</span>
      )}
      {counters && !tab.dirty && (
        <span className="sb-dirty">{t('status.saved')}</span>
      )}
      {comparing && (
        <span className="sb-diff">
          {diff && (diff.added > 0 || diff.removed > 0) ? (
            <>
              {diff.added > 0 && <span className="add">+{diff.added}</span>}
              {diff.removed > 0 && <span className="del">−{diff.removed}</span>}
            </>
          ) : (
            t('cmp.identical')
          )}
        </span>
      )}
      {/* A PDF has no caret to report, so the page box takes the cursor's place rather than
          sitting beside an empty slot. The stacked gallery's count takes that slot the same
          way, staying in view after its toolbar has slid away, and its number is a page the
          reader can ask for. */}
      {gallery ? (
        <PlaceControl
          label={t('status.galleryPage')}
          place={gallery.current}
          total={gallery.total}
          hint={t('status.galleryGoto')}
          onGo={(page) => onGalleryGo?.(page)}
        />
      ) : pdf ? (
        <PlaceControl
          label={t('status.pdfPage')}
          place={pdf.page}
          total={pdf.total}
          hint={t('status.pdfGoto')}
          onGo={(page) => onPdfGo?.(page)}
        />
      ) : (
        <span className="sb-cursor">
          {counters ? t('status.cursor', { line, column }) : ''}
        </span>
      )}
      {/* Only the ending itself, in the three letters every editor uses; a tab that is not a
          text file has none to show. */}
      {ai && (
        <button
          ref={aiButtonRef}
          type="button"
          className={`sb-ai${ai.busy ? ' is-busy' : ''}${ai.on ? '' : ' is-off'}`}
          title={t(ai.on ? 'status.aiHint' : 'status.aiOffHint')}
          aria-pressed={ai.on}
          aria-haspopup="menu"
          aria-expanded={!!aiMenu}
          onClick={openAiMenu}
        >
          <span className="sb-ai-dot" />
          AI:{' '}
          {t(
            ai.busy
              ? 'status.aiBusy'
              : ai.on
                ? 'status.aiReady'
                : 'status.aiOff'
          )}
        </button>
      )}
      {ai &&
        aiMenu &&
        createPortal(
          <div
            className="ctx-menu sb-ai-menu"
            style={{
              left: aiMenu.left,
              top: aiMenu.top,
              transform: 'translateY(-100%)'
            }}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div
              className="ctx-item"
              onClick={() => {
                onToggleAi?.()
                setAiMenu(null)
              }}
            >
              {t('status.aiMenuToggle')}
              <span className="ctx-check">{ai.on ? '✓' : ''}</span>
            </div>
            <div className="ws-sep" />
            <div className="ctx-title">{t('settings.aiCompletionLength')}</div>
            <div
              className="ctx-item"
              onClick={() => {
                onAiLength?.('line')
                setAiMenu(null)
              }}
            >
              {t('status.aiLengthLine')}
              <span className="ctx-check">
                {aiLength === 'line' ? '✓' : ''}
              </span>
            </div>
            <div
              className="ctx-item"
              onClick={() => {
                onAiLength?.('block')
                setAiMenu(null)
              }}
            >
              {t('status.aiLengthBlock')}
              <span className="ctx-check">
                {aiLength === 'block' ? '✓' : ''}
              </span>
            </div>
          </div>,
          document.body
        )}
      {eol && <span className="sb-eol">{eol}</span>}
      {/* A drawn document's type is the format's own letters: `tab.language` is the editor's
          language, and for an extension it cannot parse that says plaintext rather than what
          is on screen. */}
      <span className="sb-lang">
        {reader && tab ? drawnLabel(tab.path) : counters ? tab.language : ''}
      </span>
    </div>
  )
}
