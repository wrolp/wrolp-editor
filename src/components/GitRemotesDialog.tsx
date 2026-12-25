import { useEffect, useState } from 'react'
import { t } from '../lib/i18n'
import { useModalDrag } from '../hooks/useModalDrag'
import type { GitRemote } from '../lib/tauri'
import { IconClose } from './icons'

interface Props {
  /** The folder name, for the title. */
  name: string
  remotes: GitRemote[]
  /** Add a remote, or move an existing one to a new URL; resolves false when it was refused. */
  onSave: (name: string, url: string) => Promise<boolean>
  /** Rename a remote; resolves false when the name was refused. */
  onRename: (name: string, newName: string) => Promise<boolean>
  /** Choose the remote the repository falls back to, or clear the choice with null. */
  onSetDefault: (name: string | null) => Promise<boolean>
  onRemove: (name: string) => Promise<boolean>
  onClose: () => void
  onError: (message: string) => void
}

/**
 * The remotes a repository fetches from and pushes to.
 *
 * A remote is a name for an address, and both parts are editable: a repository moved, a fork
 * replaced, a typo in the first clone, or a name that never said what the address is for. Editing
 * here writes the git config; nothing is fetched or pushed from this dialog.
 */
export default function GitRemotesDialog({
  name,
  remotes,
  onSave,
  onRename,
  onSetDefault,
  onRemove,
  onClose,
  onError
}: Props) {
  const drag = useModalDrag<HTMLDivElement>()
  /** The remote whose row is open for editing, by its current name, or null. */
  const [editing, setEditing] = useState<string | null>(null)
  /** The name and address in the open row. */
  const [draftName, setDraftName] = useState('')
  const [draft, setDraft] = useState('')
  /** The remote a second click would remove. */
  const [confirming, setConfirming] = useState<string | null>(null)
  const [newName, setNewName] = useState('')
  const [newUrl, setNewUrl] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  // A remote removed elsewhere (another window, `git remote remove`) must not leave its edit box
  // pointing at a name that no longer exists.
  useEffect(() => {
    if (editing && !remotes.some((item) => item.name === editing)) {
      setEditing(null)
      setDraftName('')
      setDraft('')
    }
    if (confirming && !remotes.some((item) => item.name === confirming))
      setConfirming(null)
  }, [remotes, editing, confirming])

  /**
   * Write one row's edit. A rename goes first, so a refused name leaves the row open rather than
   * half-applied.
   */
  const save = async (current: string, nextName: string, url: string) => {
    if (busy) return
    const name = nextName.trim()
    if (!name) {
      onError(t('git.remotes.nameRequired'))
      return
    }
    if (!url.trim()) {
      onError(t('git.remotes.urlRequired'))
      return
    }
    const known = remotes.find((item) => item.name === current)
    const renamed = name !== current
    // The row shows the address the way the panel does, with user name and token stripped;
    // writing an untouched box back would erase them from the configuration.
    const addressChanged = known ? url !== known.url : true
    setBusy(true)
    try {
      if (renamed && !(await onRename(current, name))) return
      if (addressChanged && !(await onSave(name, url))) return
      setEditing(null)
      setDraftName('')
      setDraft('')
    } finally {
      setBusy(false)
    }
  }

  const remove = async (remoteName: string) => {
    if (busy) return
    setBusy(true)
    try {
      if (await onRemove(remoteName)) setConfirming(null)
    } finally {
      setBusy(false)
    }
  }

  /** Write (or clear) the remembered fallback. A failure is surfaced by the panel's toast. */
  const setDefault = async (target: string | null) => {
    if (busy) return
    setBusy(true)
    try {
      await onSetDefault(target)
    } finally {
      setBusy(false)
    }
  }

  const add = async () => {
    const name = newName.trim()
    if (!name || !newUrl.trim()) {
      onError(t('git.remotes.bothRequired'))
      return
    }
    if (busy) return
    setBusy(true)
    try {
      if (await onSave(name, newUrl)) {
        setNewName('')
        setNewUrl('')
      }
    } finally {
      setBusy(false)
    }
  }

  const existing = remotes.some((item) => item.name === newName.trim())

  return (
    <div className="modal-overlay">
      <div className="modal remotes" ref={drag.ref}>
        <h3 className="modal-title" {...drag.handleProps}>
          <span className="modal-title-text">
            {t('git.remotes.title')} — {name}
          </span>
          <span className="modal-title-actions">
            <button
              className="btn small icon-btn"
              onClick={onClose}
              title={t('tab.close')}
              aria-label={t('tab.close')}
            >
              <IconClose size={14} />
            </button>
          </span>
        </h3>
        <p className="muted local-git-intro">{t('git.remotes.intro')}</p>

        {remotes.length === 0 ? (
          <p className="muted">{t('git.remotes.empty')}</p>
        ) : (
          <ul className="remote-list">
            {remotes.map((item) => (
              <li className="remote-item" key={item.name}>
                <div className="remote-row">
                  <span className="remote-name">{item.name}</span>
                  {item.isDefault && (
                    <span className="remote-default">
                      {t('git.remotes.default')}
                    </span>
                  )}
                  <span className="remote-url" title={item.url}>
                    {item.url}
                  </span>
                  {/* The remote a fetch, a pull or a push falls back to when the branch tracks
                      nothing: one of them at most, so the row toggles rather than picks. */}
                  <button
                    className="btn small"
                    disabled={busy}
                    title={
                      item.isDefault
                        ? t('git.remotes.clearDefault')
                        : t('git.remotes.setDefaultHint', { name: item.name })
                    }
                    onClick={() =>
                      void setDefault(item.isDefault ? null : item.name)
                    }
                  >
                    {item.isDefault
                      ? t('git.remotes.clearDefault')
                      : t('git.remotes.setDefault')}
                  </button>
                  <button
                    className="btn small"
                    disabled={busy}
                    onClick={() => {
                      if (editing === item.name) {
                        setEditing(null)
                        return
                      }
                      setEditing(item.name)
                      setDraftName(item.name)
                      setDraft(item.url)
                      setConfirming(null)
                    }}
                  >
                    {editing === item.name
                      ? t('close.cancel')
                      : t('git.remotes.edit')}
                  </button>
                  <button
                    className="btn small"
                    disabled={busy}
                    onClick={() => {
                      if (confirming === item.name) void remove(item.name)
                      else {
                        setConfirming(item.name)
                        setEditing(null)
                      }
                    }}
                  >
                    {confirming === item.name
                      ? t('git.remotes.confirm')
                      : t('git.remotes.remove')}
                  </button>
                </div>
                {editing === item.name && (
                  <div className="remote-edit">
                    {/* The name is editable too: it is the remote's identity in the config, and
                        renaming it here keeps the tracking refs and the branches in step. */}
                    <input
                      className="settings-text remote-edit-name"
                      type="text"
                      spellCheck={false}
                      value={draftName}
                      autoFocus
                      placeholder={t('git.remotes.namePlaceholder')}
                      aria-label={t('git.remotes.namePlaceholder')}
                      onChange={(e) => setDraftName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter')
                          void save(item.name, draftName, draft)
                        if (e.key === 'Escape') {
                          e.stopPropagation()
                          setEditing(null)
                        }
                      }}
                    />
                    <input
                      className="settings-text"
                      type="text"
                      spellCheck={false}
                      value={draft}
                      aria-label={t('git.remotes.urlPlaceholder')}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter')
                          void save(item.name, draftName, draft)
                        if (e.key === 'Escape') {
                          e.stopPropagation()
                          setEditing(null)
                        }
                      }}
                    />
                    <button
                      className="btn small primary"
                      disabled={busy}
                      onClick={() => void save(item.name, draftName, draft)}
                    >
                      {t('git.remotes.save')}
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}

        <section className="remote-add">
          <h4>{t('git.remotes.addTitle')}</h4>
          <div className="remote-add-row">
            <input
              className="settings-text remote-add-name"
              type="text"
              spellCheck={false}
              placeholder={t('git.remotes.namePlaceholder')}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
            <input
              className="settings-text"
              type="text"
              spellCheck={false}
              placeholder={t('git.remotes.urlPlaceholder')}
              value={newUrl}
              onChange={(e) => setNewUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void add()
              }}
            />
            <button
              className="btn small primary"
              disabled={busy || !newName.trim() || !newUrl.trim()}
              onClick={() => void add()}
            >
              {existing ? t('git.remotes.update') : t('git.remotes.add')}
            </button>
          </div>
          <p className="muted local-git-note">{t('git.remotes.urlNote')}</p>
        </section>
      </div>
    </div>
  )
}
