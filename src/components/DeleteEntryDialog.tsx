import { useState } from 'react'
import { t } from '../lib/i18n'
import { useModalDrag } from '../hooks/useModalDrag'

interface Props {
  /** The name as the tree shows it, so the answer is about something the user can see. */
  name: string
  isDir: boolean
  /** Carries the delete out: true sends the entry to the Recycle Bin, false erases it
   * straight off disk. Runs only after the user has confirmed with the delete button. */
  onDelete: (recycle: boolean) => void
  onCancel: () => void
}

/**
 * Asked for before anything is deleted from disk.
 *
 * The two ways out do not promise the same thing: the Recycle Bin keeps the entry until it
 * is emptied, while a permanent delete never reaches it. The choice sits above the buttons
 * with the Recycle Bin picked by default, because the unrecoverable one should take a
 * deliberate pick rather than a stray click. The folder case says what a folder means — a
 * recursive delete of a folder the user was only looking through is the one that cannot be
 * undone by editing a name.
 *
 * What neither delete takes is the unsaved text: the drafts outlive the file, and are
 * offered back if the same path ever opens again. The file case says so, because otherwise
 * "cannot be undone" would read as "your unsaved work is gone too", which is not true.
 */
export default function DeleteEntryDialog({
  name,
  isDir,
  onDelete,
  onCancel
}: Props) {
  const drag = useModalDrag<HTMLDivElement>()
  const [recycle, setRecycle] = useState(true)
  return (
    <div className="modal-overlay">
      <div className="modal" ref={drag.ref}>
        <h3 className="modal-title" {...drag.handleProps}>
          {t('del.title', { name })}
        </h3>
        <p>{t('del.body')}</p>
        <p className="muted">{t(isDir ? 'del.folderNote' : 'del.fileNote')}</p>
        <div className="del-modes" role="radiogroup">
          <label className="del-mode">
            <input
              type="radio"
              name="del-mode"
              checked={recycle}
              onChange={() => setRecycle(true)}
            />
            <span>{t('del.recycle')}</span>
          </label>
          <label className="del-mode">
            <input
              type="radio"
              name="del-mode"
              checked={!recycle}
              onChange={() => setRecycle(false)}
            />
            <span>{t('del.permanent')}</span>
          </label>
        </div>
        <div className="modal-actions">
          <button
            className="btn primary"
            onClick={() => onDelete(recycle)}
            autoFocus
          >
            {t('del.confirm')}
          </button>
          <button className="btn" onClick={onCancel}>
            {t('close.cancel')}
          </button>
        </div>
      </div>
    </div>
  )
}
