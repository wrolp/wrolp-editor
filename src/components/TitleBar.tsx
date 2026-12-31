import { useEffect, useRef, useState, type ReactNode } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'
import TabBar from './TabBar'
import { TabIcon } from './FileIcon'
import NameText from './NameText'
import { t } from '../lib/i18n'
import {
  IconChevron,
  IconClose,
  IconMaximize,
  IconMinimize,
  IconModePreview,
  IconModeSplit,
  IconModeText,
  IconModeWysiwyg,
  IconOpenFolder,
  IconRestore,
  IconSettings,
  IconSidebar,
  IconTable
} from './icons'
import type { Tab } from '../lib/types'
import type { NameEllipsis } from '../lib/nameEllipsis'
import { useMenuPlacement } from '../hooks/useMenuPlacement'

/** How the editor and the markdown preview share the space. */
export type PreviewMode = 'text' | 'split' | 'wysiwyg' | 'preview'

const MODE_ICON = {
  text: IconModeText,
  split: IconModeSplit,
  wysiwyg: IconModeWysiwyg,
  preview: IconModePreview
} as const

interface Props {
  tabs: Tab[]
  activeId: number | null
  sidebarVisible: boolean
  /** Rendered at the left of the tab strip: the group switcher. */
  groupSlot?: ReactNode
  /** Current preview layout; null hides the control (not a markdown document). */
  previewMode: PreviewMode | null
  onPreviewMode: (mode: PreviewMode) => void
  /** Whether the in-place editing layout is offered; markdown only. */
  wysiwygAvailable: boolean
  /** CSV only: the table view or the text; null hides the control. */
  sheetMode: 'sheet' | 'text' | null
  onSheetMode: (mode: 'sheet' | 'text') => void
  onSelect: (id: number) => void
  onClose: (id: number) => void
  /** Writes the file behind one tab, asked for by that tab's dirty mark. */
  onSave: (id: number) => void
  onTabContextMenu: (id: number, x: number, y: number) => void
  /** Drop a dragged tab at this position in the strip. */
  onReorder: (id: number, toIndex: number) => void
  /** Where a tab's name is cut when the tab cannot hold it: both ends, or the end. */
  nameEllipsis: NameEllipsis
  /** The tab whose name is being edited in place, or null. */
  renamingId: number | null
  /** Renames the file behind the tab; resolves false when the name was refused. */
  onRenameTab: (id: number, name: string) => Promise<boolean>
  /** Gives up on the tab rename in progress. */
  onRenameTabEnd: () => void
  onToggleSidebar: () => void
  onNewFile: () => void
  onOpenFiles: () => void
  onOpenSettings: () => void
  /** Whether the AI features are switched on; false hides the dock's toggle. */
  aiEnabled: boolean
  /** Whether the right-hand chat dock is open. */
  aiOpen: boolean
  onToggleAi: () => void
}

export default function TitleBar(props: Props) {
  const { tabs, activeId, sidebarVisible } = props
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const btnRef = useRef<HTMLButtonElement>(null)
  /**
   * Where the panel is pinned: the button's bottom-left corner while it is open.
   *
   * The panel is measured rather than anchored in CSS because its width follows the longest
   * name it lists, and a long one put its right half outside the window — off the edge, with
   * the close buttons on it. The hook pulls it back from the edge, and the stylesheet caps the
   * width so the name is cut inside the panel instead.
   */
  const [dropdownAt, setDropdownAt] = useState<{ x: number; y: number } | null>(
    null
  )
  const dropdownRef = useRef<HTMLDivElement>(null)
  const dropdownPlace = useMenuPlacement(dropdownAt, dropdownRef)
  const appWindow = useRef(getCurrentWindow())
  /**
   * Whether the window is maximized, which decides whether the middle button offers
   * "Restore" or "Maximize" and which glyph it draws. It cannot be derived from state:
   * the window can also be maximized by double-clicking the title bar, by snapping it to
   * a screen edge, or by the system, none of which go through the button.
   */
  const [maximized, setMaximized] = useState(false)

  useEffect(() => {
    const win = appWindow.current
    const sync = () => {
      win
        .isMaximized()
        .then(setMaximized)
        .catch(() => {})
    }
    sync()
    // Resizing covers maximize, restore, snap and the taskbar jumps alike: one event for
    // every way the state can change, and it fires for the button press as well.
    let dispose: (() => void) | undefined
    void win.onResized(sync).then((unlisten) => {
      dispose = unlisten
    })
    return () => dispose?.()
  }, [])

  useEffect(() => {
    if (!dropdownOpen) return
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node
      if (btnRef.current?.contains(target)) return
      if ((target as HTMLElement).closest?.('.tab-dropdown')) return
      setDropdownOpen(false)
    }
    document.addEventListener('click', onDocClick, true)
    return () => document.removeEventListener('click', onDocClick, true)
  }, [dropdownOpen])

  return (
    <div className="titlebar" data-tauri-drag-region>
      <button
        className={`title-toggle${sidebarVisible ? ' active' : ''}`}
        title={t('title.toggleSidebar')}
        onClick={props.onToggleSidebar}
      >
        <IconSidebar />
      </button>

      {props.groupSlot}

      <TabBar
        tabs={tabs}
        activeId={activeId}
        onSelect={props.onSelect}
        onClose={props.onClose}
        onSave={props.onSave}
        onContextMenu={props.onTabContextMenu}
        onReorder={props.onReorder}
        nameEllipsis={props.nameEllipsis}
        renamingId={props.renamingId}
        onRename={props.onRenameTab}
        onRenameEnd={props.onRenameTabEnd}
      />

      {/* Drag handle for the empty space at the end of the tab strip. It sits before the
          tab-list and new-file buttons on purpose: they belong with the window controls on
          the right, and a flexible gap here is what leaves the drag area free without
          pushing them into the middle of the bar. */}
      <div
        className="titlebar-drag"
        data-tauri-drag-region
        aria-hidden="true"
      />

      <div className="tab-list-wrap">
        <button
          className="tab-list-btn"
          ref={btnRef}
          title={t('title.openFiles')}
          onClick={() => {
            if (!dropdownOpen) {
              const r = btnRef.current?.getBoundingClientRect()
              if (r) setDropdownAt({ x: r.left, y: r.bottom + 4 })
            }
            setDropdownOpen((v) => !v)
          }}
        >
          <IconChevron />
        </button>

        {dropdownOpen && (
          <div
            className="tab-dropdown"
            ref={dropdownRef}
            style={{ left: dropdownPlace.left, top: dropdownPlace.top }}
          >
            {tabs.length === 0 ? (
              <div className="dd-empty">{t('tab.empty')}</div>
            ) : (
              tabs.map((tab) => (
                <div
                  key={tab.id}
                  className={`dd-row${tab.id === activeId ? ' active' : ''}`}
                  onClick={() => {
                    props.onSelect(tab.id)
                    setDropdownOpen(false)
                  }}
                >
                  <TabIcon tab={tab} />
                  <NameText
                    name={tab.name}
                    mode="end"
                    className="dd-name"
                    // The row cuts a long name with an ellipsis; hovering it names the file.
                    tooltip
                  />
                  <button
                    className="dd-close"
                    title={t('tab.close')}
                    onClick={(e) => {
                      e.stopPropagation()
                      props.onClose(tab.id)
                    }}
                  >
                    ×
                  </button>
                </div>
              ))
            )}
          </div>
        )}
      </div>

      <button
        className="tab-new"
        title={t('title.newFile')}
        onClick={props.onNewFile}
      >
        +
      </button>

      <div className="titlebar-actions">
        {props.sheetMode && (
          <div
            className="mode-seg"
            role="group"
            aria-label={t('office.sheetModeLabel')}
            data-tauri-drag-region="false"
          >
            {(['sheet', 'text'] as const).map((mode) => {
              const Glyph = mode === 'sheet' ? IconTable : IconModeText
              const active = props.sheetMode === mode
              return (
                <button
                  key={mode}
                  className={`mode-btn${active ? ' active' : ''}`}
                  title={t(`office.sheetMode.${mode}`)}
                  aria-pressed={active}
                  onClick={() => props.onSheetMode(mode)}
                >
                  <Glyph />
                </button>
              )
            })}
          </div>
        )}
        {props.previewMode && (
          <div
            className="mode-seg"
            role="group"
            aria-label={t('preview.label')}
            data-tauri-drag-region="false"
          >
            {(props.wysiwygAvailable
              ? (['text', 'split', 'wysiwyg', 'preview'] as const)
              : (['text', 'split', 'preview'] as const)
            ).map((mode) => {
              const Glyph = MODE_ICON[mode]
              const active = props.previewMode === mode
              return (
                <button
                  key={mode}
                  className={`mode-btn${active ? ' active' : ''}`}
                  title={t(`preview.${mode}`)}
                  aria-pressed={active}
                  onClick={() => props.onPreviewMode(mode)}
                >
                  <Glyph />
                </button>
              )
            })}
          </div>
        )}
        <button
          className="tb-icon"
          title={t('title.open')}
          onClick={props.onOpenFiles}
        >
          <IconOpenFolder />
        </button>
        {props.aiEnabled && (
          <button
            className={`tb-icon${props.aiOpen ? ' active' : ''}`}
            title={t('title.toggleAi')}
            aria-pressed={props.aiOpen}
            onClick={props.onToggleAi}
          >
            <IconSidebar side="right" />
          </button>
        )}
        <button
          className="tb-icon"
          title={t('title.settings')}
          onClick={props.onOpenSettings}
        >
          <IconSettings />
        </button>
        <div className="win-controls">
          <button
            className="win-btn"
            title={t('title.minimize')}
            onClick={() => appWindow.current.minimize()}
          >
            <IconMinimize />
          </button>
          <button
            className="win-btn"
            title={maximized ? t('title.restore') : t('title.maximize')}
            onClick={() => appWindow.current.toggleMaximize()}
          >
            {maximized ? <IconRestore /> : <IconMaximize />}
          </button>
          <button
            className="win-btn win-close"
            title={t('tab.close')}
            onClick={() => appWindow.current.close()}
          >
            <IconClose />
          </button>
        </div>
      </div>
    </div>
  )
}
