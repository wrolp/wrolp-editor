import { t } from '../lib/i18n'
import { useModalDrag } from '../hooks/useModalDrag'

interface Props {
  name: string
  /** The translated reason the save was refused, shown as the OS described it. */
  detail: string
  /** Restart the window elevated and reopen the file. */
  onReopen: () => void
  onCancel: () => void
}

/**
 * Asked for when a file could not be saved because the current account has no write permission.
 *
 * The edits are already kept as drafts, so restarting loses nothing: the elevated window brings
 * the session back and the buffer can be saved from there.
 */
export default function AdminPermissionDialog({
  name,
  detail,
  onReopen,
  onCancel
}: Props) {
  const drag = useModalDrag<HTMLDivElement>()
  return (
    <div className="modal-overlay">
      <div className="modal" ref={drag.ref}>
        <h3 className="modal-title" {...drag.handleProps}>
          {t('adminSave.title')}
        </h3>
        <p>{t('adminSave.body', { name })}</p>
        <p className="muted">{detail}</p>
        <p className="muted">{t('adminSave.note')}</p>
        <div className="modal-actions">
          <button className="btn primary" onClick={onReopen} autoFocus>
            {t('adminSave.reopen')}
          </button>
          <button className="btn" onClick={onCancel}>
            {t('close.cancel')}
          </button>
        </div>
      </div>
    </div>
  )
}
