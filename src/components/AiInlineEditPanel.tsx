import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent
} from 'react'
import type { AiInlineEditController } from '../hooks/useInlineEdit'
import { t } from '../lib/i18n'
import { MarkdownAnswer } from './AiChatPanel'

/**
 * The panel inside the editor's content widget: the instruction box first, then the streamed
 * replacement — or, in answer mode, the streamed answer, which is only read.
 */
export default function AiInlineEditPanel({
  edit,
  mathRendering
}: {
  edit: AiInlineEditController
  /** The app-wide formula default, since an inline answer belongs to no file of its own. */
  mathRendering: boolean
}) {
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  /** The size a corner drag set; null keeps the stylesheet's width and a content-sized body. */
  const [size, setSize] = useState<{ width: number; height: number } | null>(
    null
  )
  const [resizing, setResizing] = useState(false)
  const resizeDrag = useRef<{
    startX: number
    startY: number
    width: number
    height: number
  } | null>(null)

  const scrollBody = () =>
    rootRef.current?.querySelector<HTMLElement>(
      '.ai-edit-answer, .ai-edit-preview'
    ) ?? null

  /**
   * Drag the bottom-right corner to widen the panel and give the answer/preview more height.
   * The width stays inside the window and the height inside the editor's view, so the panel
   * cannot be pulled off screen.
   */
  const startResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    const root = rootRef.current
    if (!root) return
    e.preventDefault()
    const body = scrollBody()
    resizeDrag.current = {
      startX: e.clientX,
      startY: e.clientY,
      width: root.offsetWidth,
      height: body?.offsetHeight ?? 0
    }
    setResizing(true)
    document.body.classList.add('resizing-diag')
  }

  useEffect(() => {
    if (!resizing) return
    const move = (event: PointerEvent) => {
      const drag = resizeDrag.current
      if (!drag) return
      setSize({
        width: Math.round(
          Math.min(
            window.innerWidth - 80,
            Math.max(280, drag.width + event.clientX - drag.startX)
          )
        ),
        height: Math.round(
          Math.min(
            window.innerHeight - 120,
            Math.max(96, drag.height + event.clientY - drag.startY)
          )
        )
      })
    }
    const finish = () => {
      resizeDrag.current = null
      setResizing(false)
      document.body.classList.remove('resizing-diag')
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
    }
  }, [resizing])

  useEffect(() => {
    if (edit.phase === 'input') {
      // Monaco takes the keyboard back when the key that opened the widget finishes, so the
      // field asks again for a few frames rather than losing to it once.
      let cancelled = false
      let tries = 0
      const focus = () => {
        if (cancelled) return
        const field = inputRef.current
        if (!field) return
        field.focus()
        if (document.activeElement !== field && tries < 12) {
          tries += 1
          window.setTimeout(focus, 25)
        }
      }
      const timer = window.setTimeout(focus, 0)
      return () => {
        cancelled = true
        window.clearTimeout(timer)
      }
    }
    if (edit.phase !== 'idle') rootRef.current?.focus()
  }, [edit.phase])

  useEffect(() => {
    edit.layout()
  }, [edit.phase, edit.preview, edit.instruction, edit.layout, size])

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    // Monaco scrolls the editor from a wheel listener on the editor's root node, and this
    // panel is mounted inside that node: a wheel over the panel would scroll the document
    // behind it instead of the answer. Stopping the bubble here leaves the event to the
    // browser, which scrolls the nearest scroller inside the panel; it is deliberately not
    // prevented, or that inner scroll would be cancelled too.
    const keepWheel = (event: WheelEvent) => event.stopPropagation()
    root.addEventListener('wheel', keepWheel)
    return () => root.removeEventListener('wheel', keepWheel)
  }, [])

  const isAnswer = edit.mode === 'answer'

  const hint =
    edit.phase === 'input'
      ? t('ai.editSubmitHint')
      : edit.phase === 'generating'
        ? t('ai.editStopHint')
        : edit.phase === 'preview'
          ? t('ai.editApplyHint')
          : ''

  return (
    <div
      className="ai-edit-widget"
      ref={rootRef}
      tabIndex={-1}
      style={size ? { width: size.width } : undefined}
    >
      <div className="ai-edit-head">
        <span className="ai-edit-title">
          {t(isAnswer ? 'ai.answerTitle' : 'ai.editTitle')}
        </span>
        <span className="ai-edit-head-right">
          {hint && <span className="ai-edit-hint">{hint}</span>}
          {isAnswer && edit.phase !== 'input' && (
            // The answer only needs a way out, so it sits in the title row instead of taking
            // a row of its own at the bottom; while it streams the same button stops it.
            <button
              type="button"
              className="ai-edit-close"
              title={t(
                edit.phase === 'generating' ? 'ai.stop' : 'ai.editClose'
              )}
              aria-label={t(
                edit.phase === 'generating' ? 'ai.stop' : 'ai.editClose'
              )}
              onClick={edit.cancel}
            >
              ×
            </button>
          )}
        </span>
      </div>

      {edit.phase === 'input' && (
        <>
          <textarea
            ref={inputRef}
            className="ai-edit-input"
            rows={2}
            value={edit.instruction}
            placeholder={t('ai.editPlaceholder')}
            onChange={(event) => edit.setInstruction(event.target.value)}
            onKeyDown={(event) => {
              // Chinese input uses Enter to pick a candidate.
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault()
                edit.submit()
              }
            }}
          />
          <div className="ai-edit-actions">
            <button className="btn small" onClick={edit.cancel}>
              {t('ai.editCancel')}
            </button>
            <button
              className="btn primary small"
              onClick={edit.submit}
              disabled={!edit.instruction.trim()}
            >
              {t('ai.editGenerate')}
            </button>
          </div>
        </>
      )}

      {(edit.phase === 'generating' ||
        edit.phase === 'preview' ||
        edit.phase === 'answer') && (
        <>
          {isAnswer ? (
            <div
              className="ai-edit-answer"
              style={
                size ? { height: size.height, maxHeight: 'none' } : undefined
              }
            >
              {edit.preview ? (
                <MarkdownAnswer
                  text={edit.preview}
                  mathRendering={mathRendering}
                />
              ) : (
                t(
                  edit.phase === 'generating'
                    ? 'ai.editGenerating'
                    : 'ai.answerEmpty'
                )
              )}
            </div>
          ) : (
            <pre
              className={`ai-edit-preview${edit.preview ? '' : ' is-empty'}`}
              style={
                size ? { height: size.height, maxHeight: 'none' } : undefined
              }
            >
              {edit.preview ||
                t(
                  edit.phase === 'generating'
                    ? 'ai.editGenerating'
                    : 'ai.editEmpty'
                )}
            </pre>
          )}
          {!isAnswer && (
            <div className="ai-edit-actions">
              {edit.phase === 'preview' ? (
                <>
                  <button className="btn small" onClick={edit.cancel}>
                    {t('ai.editDiscard')}
                  </button>
                  <button className="btn primary small" onClick={edit.apply}>
                    {t('ai.editApply')}
                  </button>
                </>
              ) : (
                <button className="btn small" onClick={edit.cancel}>
                  {t('ai.editCancel')}
                </button>
              )}
            </div>
          )}
        </>
      )}

      {edit.phase === 'error' && (
        <>
          <div className="ai-edit-error">{edit.error}</div>
          <div className="ai-edit-actions">
            {!isAnswer && (
              <button className="btn small" onClick={edit.cancel}>
                {t('ai.editClose')}
              </button>
            )}
            <button className="btn primary small" onClick={edit.retry}>
              {t('ai.editRetry')}
            </button>
          </div>
        </>
      )}

      {edit.phase !== 'input' && (
        // Sized from this corner: width for the whole panel, height for the scrolling body.
        <div
          className={`ai-edit-resize${resizing ? ' active' : ''}`}
          role="separator"
          onPointerDown={startResize}
        />
      )}
    </div>
  )
}
