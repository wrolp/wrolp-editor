import { useEffect, useRef, useState } from 'react'
import { t } from '../lib/i18n'
import { copyText } from '../lib/tauri'
import { shelterHold } from '../lib/videoShelter'

/**
 * What a message is about, which is what decides its colour. `info` is the neutral default:
 * a hint, a count, a "nothing to do". The other three are claims about an outcome.
 */
export type ToastKind = 'info' | 'success' | 'warn' | 'error'

interface Props {
  message: string
  kind: ToastKind
  visible: boolean
  /**
   * A pointer resting on the toast holds it up — a message worth reading is a message worth
   * keeping on screen — and leaving it is what lets it go.
   */
  onHold: () => void
  onRelease: () => void
}

export default function Toast({
  message,
  kind,
  visible,
  onHold,
  onRelease
}: Props) {
  /** What the last double-click did, shown for a moment after the message. */
  const [note, setNote] = useState<'copied' | 'failed' | null>(null)
  const noteTimer = useRef<number | undefined>(undefined)

  // A failure has to be read even while the video picture is playing: an error or warning
  // toast holds the native surface aside while visible, the way a menu does. Info and
  // success notes are not worth blacking the picture out for.
  const needsThePictureAside = visible && (kind === 'error' || kind === 'warn')
  useEffect(() => {
    if (!needsThePictureAside) return
    return shelterHold()
  }, [needsThePictureAside])

  // A new message is a new sentence; the note belongs to the one that was copied.
  useEffect(() => {
    setNote(null)
    window.clearTimeout(noteTimer.current)
  }, [message])
  useEffect(() => () => window.clearTimeout(noteTimer.current), [])

  const copyOnDoubleClick = () => {
    void copyText(message).then((ok) => {
      setNote(ok ? 'copied' : 'failed')
      window.clearTimeout(noteTimer.current)
      noteTimer.current = window.setTimeout(() => setNote(null), 1400)
    })
  }

  return (
    <div
      className={`toast ${kind}${visible ? ' show' : ''}`}
      role="status"
      title={t('toast.copyHint')}
      onMouseEnter={onHold}
      onMouseLeave={onRelease}
      onDoubleClick={copyOnDoubleClick}
    >
      {message}
      {note && (
        <span className={`toast-note${note === 'failed' ? ' failed' : ''}`}>
          {t(note === 'copied' ? 'toast.copied' : 'side.copyFailed')}
        </span>
      )}
    </div>
  )
}
