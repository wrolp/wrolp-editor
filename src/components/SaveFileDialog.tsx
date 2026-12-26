import { useEffect, useRef, useState } from 'react'
import { t } from '../lib/i18n'
import { basename } from '../lib/path'
import { pathKey } from '../lib/types'
import { useModalDrag } from '../hooks/useModalDrag'
import type { FolderHistoryEntry } from '../lib/tauri'
import { IconFolder } from './icons'

interface Props {
  /** The name proposed for the buffer, editable before saving. */
  defaultName: string
  /** The Explorer's current directory, offered first and chosen by default. */
  currentDir: string | null
  /** A directory suggested by the caller, e.g. the folder of the file being saved as encrypted. */
  defaultDir: string | null
  /** Folders opened in the current workspace, newest first. */
  recentDirs: FolderHistoryEntry[]
  /** Open the OS folder picker, starting at `currentDir` when there is one. */
  onPickFolder: (startDir?: string) => Promise<string | null>
  /** Whether a file already exists at the destination. */
  onExists: (target: string) => Promise<boolean>
  /** Resolve with the chosen absolute path, or null when canceled. */
  onClose: (target: string | null) => void
}

/** What Windows refuses inside a single path segment. */
const INVALID = /[\\/:*?"<>|]/

/** The backend normalizes separators, so a forward slash joins cleanly on every platform. */
function joinPath(dir: string, name: string): string {
  return `${dir.replace(/[\\/]+$/, '')}/${name}`
}

interface DirOption {
  path: string
  label: string
  missing?: boolean
}

/**
 * Where a file that has no path yet should land.
 *
 * The Explorer's current directory is the default, the workspace's recently opened folders are
 * one click away, and the OS folder picker covers anywhere else. The name is collected here too,
 * so choosing a destination is one gesture rather than a directory dialog followed by a Save As
 * dialog. Canceling leaves the buffer untouched.
 */
export default function SaveFileDialog({
  defaultName,
  currentDir,
  defaultDir,
  recentDirs,
  onPickFolder,
  onExists,
  onClose
}: Props) {
  const [name, setName] = useState(defaultName)
  const [dir, setDir] = useState(
    defaultDir ?? currentDir ?? recentDirs.find((item) => item.exists)?.path ?? ''
  )
  /** A folder chosen through the OS picker, kept in the list so the choice stays visible. */
  const [picked, setPicked] = useState<string | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [overwrite, setOverwrite] = useState(false)
  const [busy, setBusy] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const drag = useModalDrag<HTMLDivElement>()
  const closeRef = useRef(onClose)
  closeRef.current = onClose

  useEffect(() => {
    const input = inputRef.current
    if (!input) return
    input.focus()
    input.select()
  }, [])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) closeRef.current(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy])

  const seen = new Set<string>()
  const remember = (path: string) => {
    const key = pathKey(path)
    const fresh = !seen.has(key)
    seen.add(key)
    return fresh
  }
  const primary: DirOption[] = []
  if (picked && remember(picked)) {
    primary.push({ path: picked, label: basename(picked) })
  }
  if (currentDir && remember(currentDir)) {
    primary.push({ path: currentDir, label: t('savePath.explorerDir') })
  }
  if (defaultDir && remember(defaultDir)) {
    primary.push({ path: defaultDir, label: basename(defaultDir) })
  }
  const recent: DirOption[] = []
  for (const entry of recentDirs) {
    if (!remember(entry.path)) continue
    recent.push({ path: entry.path, label: entry.name, missing: !entry.exists })
  }

  const target = dir ? joinPath(dir, name.trim()) : ''
  const submit = async () => {
    if (busy) return
    const trimmed = name.trim()
    if (!trimmed) {
      setProblem(t('imgName.empty'))
      return
    }
    if (
      INVALID.test(trimmed) ||
      trimmed === '.' ||
      trimmed === '..' ||
      trimmed.endsWith('.')
    ) {
      setProblem(t('imgName.invalid'))
      return
    }
    if (!dir) {
      setProblem(t('savePath.noDir'))
      return
    }
    setBusy(true)
    try {
      if (!overwrite && (await onExists(joinPath(dir, trimmed)))) {
        setOverwrite(true)
        return
      }
      onClose(joinPath(dir, trimmed))
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const browse = async () => {
    if (busy) return
    setBusy(true)
    try {
      const chosen = await onPickFolder(currentDir ?? dir ?? undefined)
      if (chosen) {
        setPicked(chosen)
        setDir(chosen)
        setOverwrite(false)
        setProblem(null)
      }
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const optionRow = (option: DirOption) => (
    <button
      type="button"
      key={option.path}
      className={`save-dir-item${pathKey(dir) === pathKey(option.path) ? ' active' : ''}`}
      disabled={option.missing}
      title={
        option.missing
          ? `${option.path} — ${t('side.folderGone')}`
          : option.path
      }
      onClick={() => {
        setDir(option.path)
        setOverwrite(false)
        setProblem(null)
      }}
    >
      <IconFolder size={13} />
      <span className="save-dir-text">
        <span className="save-dir-label">{option.label}</span>
        <span className="save-dir-path">{option.path}</span>
      </span>
      {option.missing && <span className="git-folder-missing">×</span>}
    </button>
  )

  return (
    <div className="modal-overlay">
      <div className="modal save-path-modal" ref={drag.ref}>
        <h3 className="modal-title" {...drag.handleProps}>
          {t('savePath.title')}
        </h3>
        <label className="paste-name-label" htmlFor="save-file-name">
          {t('imgName.hint')}
        </label>
        <input
          id="save-file-name"
          ref={inputRef}
          className="grp-input"
          value={name}
          spellCheck={false}
          disabled={busy}
          onChange={(event) => {
            setName(event.target.value)
            if (problem || overwrite) {
              setProblem(null)
              setOverwrite(false)
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void submit()
          }}
        />
        <div className="save-dir-head">{t('savePath.dir')}</div>
        <div className="save-dir-list" role="listbox">
          {primary.map(optionRow)}
          {recent.length > 0 && (
            <div className="save-dir-sep">{t('savePath.recent')}</div>
          )}
          {recent.map(optionRow)}
        </div>
        <div className="save-dir-foot">
          <button
            type="button"
            className="btn small"
            onClick={() => void browse()}
            disabled={busy}
          >
            {t('savePath.browse')}
          </button>
          <span className="save-dir-target" title={target}>
            {target}
          </span>
        </div>
        {overwrite && <p className="modal-warn">{t('savePath.exists')}</p>}
        {problem && <p className="modal-error">{problem}</p>}
        <div className="modal-actions">
          <button
            className="btn primary"
            onClick={() => void submit()}
            disabled={busy}
          >
            {overwrite ? t('savePath.overwrite') : t('imgName.save')}
          </button>
          <button className="btn" onClick={() => onClose(null)} disabled={busy}>
            {t('grp.cancel')}
          </button>
        </div>
      </div>
    </div>
  )
}
