import { useEffect, useRef, useState } from "react"
import { t } from "../lib/i18n"
import { LINE_ENDINGS } from "../lib/types"
import { useModalDrag } from "../hooks/useModalDrag"
import SettingCheck from "./SettingCheck"
import {
  api,
  errorMessage,
  EMPTY_FILE_SETTINGS,
  type FileSettings,
  type FileSettingsView
} from "../lib/tauri"

interface Props {
  path: string
  name: string
  /** The encoding the file was actually read in, shown so the override has context. */
  detectedEncoding: string
  /** The line ending the file was read in, which is what "no override" means here. */
  detectedEol: string
  onSave: (path: string, next: FileSettings) => Promise<void>
  onClose: () => void
  onError: (message: string) => void
}

export default function FileSettingsDialog({
  path,
  name,
  detectedEncoding,
  detectedEol,
  onSave,
  onClose,
  onError
}: Props) {
  const [view, setView] = useState<FileSettingsView | null>(null)
  const [overrides, setOverrides] = useState<FileSettings | null>(null)
  const drag = useModalDrag<HTMLDivElement>()
  const closeRef = useRef(onClose)
  closeRef.current = onClose

  useEffect(() => {
    let live = true
    api
      .fileSettingsView(path)
      .then((v) => {
        if (!live) return
        setView(v)
        setOverrides(v.overrides)
      })
      .catch((e) => onError(errorMessage(e)))
    return () => {
      live = false
    }
  }, [path, onError])

  // Escape closes, matching the editor's own habits.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        closeRef.current()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  const set = (patch: Partial<FileSettings>) =>
    setOverrides((prev) => (prev ? { ...prev, ...patch } : prev))

  const save = async () => {
    if (overrides) await onSave(path, overrides)
    onClose()
  }

  const resetAll = async () => {
    try {
      await api.clearFileSettings(path)
    } catch (e) {
      onError(errorMessage(e))
      return
    }
    await onSave(path, EMPTY_FILE_SETTINGS)
    onClose()
  }

  const hasOverride =
    !!overrides && Object.values(overrides).some((v) => v !== null)

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal"
        ref={drag.ref}
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="modal-title" {...drag.handleProps}>
          {t("fileSettings.title", { name })}
        </h3>
        {!view || !overrides ? (
          <p className="muted">{t("app.loading")}</p>
        ) : (
          <>
            <p className="muted">
              {t("fileSettings.detected", { encoding: detectedEncoding })}
            </p>
            <div className="setting-group">
              <FollowSelect
                label={t("settings.renderWhitespace")}
                value={overrides.renderWhitespace}
                inherited={view.defaults.renderWhitespace}
                options={view.whitespace.map((m) => [
                  m,
                  t(`settings.whitespace.${m}`)
                ])}
                onChange={(v) => set({ renderWhitespace: v })}
              />
              <SettingCheck
                label={t("settings.wordWrap")}
                checked={overrides.wordWrap ?? view.defaults.wordWrap ?? false}
                indeterminate={overrides.wordWrap === null}
                hint={
                  overrides.wordWrap === null
                    ? t("fileSettings.inherits", {
                        value: String(view.defaults.wordWrap)
                      })
                    : undefined
                }
                onChange={(v) => set({ wordWrap: v })}
              />
              <SettingCheck
                label={t("settings.stickyScroll")}
                checked={
                  overrides.stickyScroll ?? view.defaults.stickyScroll ?? false
                }
                indeterminate={overrides.stickyScroll === null}
                hint={
                  overrides.stickyScroll === null
                    ? t("fileSettings.inherits", {
                        value: String(view.defaults.stickyScroll)
                      })
                    : undefined
                }
                onChange={(v) => set({ stickyScroll: v })}
              />
              <label className="setting-row">
                <span className="setting-title">{t("settings.tabSize")}</span>
                <select
                  className="select"
                  value={overrides.tabSize ?? ""}
                  onChange={(e) =>
                    set({
                      tabSize:
                        e.target.value === "" ? null : Number(e.target.value)
                    })
                  }
                >
                  <option value="">
                    {t("fileSettings.follow", {
                      value: String(view.defaults.tabSize)
                    })}
                  </option>
                  {[2, 4, 8].map((n) => (
                    <option key={n} value={n}>
                      {String(n)}
                    </option>
                  ))}
                </select>
              </label>
              <SettingCheck
                label={t("settings.insertSpaces")}
                checked={
                  overrides.insertSpaces ?? view.defaults.insertSpaces ?? true
                }
                indeterminate={overrides.insertSpaces === null}
                hint={
                  overrides.insertSpaces === null
                    ? t("fileSettings.inherits", {
                        value: String(view.defaults.insertSpaces)
                      })
                    : undefined
                }
                onChange={(v) => set({ insertSpaces: v })}
              />
              <SettingCheck
                label={t("settings.detectIndentation")}
                checked={
                  overrides.detectIndentation ??
                  view.defaults.detectIndentation ??
                  true
                }
                indeterminate={overrides.detectIndentation === null}
                hint={
                  overrides.detectIndentation === null
                    ? t("fileSettings.inherits", {
                        value: String(view.defaults.detectIndentation)
                      })
                    : undefined
                }
                onChange={(v) => set({ detectIndentation: v })}
              />
              <SettingCheck
                label={t("settings.minimap")}
                checked={overrides.minimap ?? view.defaults.minimap ?? false}
                indeterminate={overrides.minimap === null}
                hint={
                  overrides.minimap === null
                    ? t("fileSettings.inherits", {
                        value: String(view.defaults.minimap)
                      })
                    : undefined
                }
                onChange={(v) => set({ minimap: v })}
              />
              <SettingCheck
                label={t("fileSettings.aiCompletion")}
                checked={overrides.aiCompletion === true}
                onChange={(v) => set({ aiCompletion: v ? true : null })}
              />
              <FollowSelect
                label={t("settings.encoding")}
                value={overrides.encoding}
                inherited={view.defaults.encoding}
                options={view.encodings.map(([v, k]) => [
                  v,
                  t(`settings.enc.${k}`)
                ])}
                onChange={(v) => set({ encoding: v })}
              />
              {/* Deliberately not `view.defaults.lineEnding`: the global value only speaks for a
                  document that has no line endings yet, and this file has. Leaving this on the
                  first entry is what keeps the file exactly as it is. */}
              <FollowSelect
                label={t("settings.lineEnding")}
                value={overrides.lineEnding}
                inherited={detectedEol}
                followText={t("fileSettings.keepAsIs", { eol: detectedEol })}
                options={LINE_ENDINGS.map((v) => [
                  v,
                  t(`settings.lineEnding.${v}`)
                ])}
                onChange={(v) => set({ lineEnding: v })}
              />
              {/* Here the global value is the honest fallback, unlike the line ending above: this
                  setting says whether this file's saves are recorded, and following it means doing
                  whatever Settings says. */}
              <FollowSelect
                label={t("ver.defaultEnabled")}
                value={overrides.versioning}
                inherited={view.defaults.versioning}
                followText={t("ver.followDefault", {
                  mode:
                    view.defaults.versioning === "on"
                      ? t("ver.on")
                      : t("ver.off")
                })}
                options={[
                  ["on", t("ver.on")],
                  ["off", t("ver.off")]
                ]}
                onChange={(v) => set({ versioning: v })}
              />
            </div>
            <p className="muted">{t("fileSettings.scopeNote")}</p>
            <div className="modal-actions">
              <button
                className="btn"
                onClick={() => void resetAll()}
                disabled={!hasOverride}
              >
                {t("fileSettings.resetAll")}
              </button>
              <button className="btn" onClick={onClose}>
                {t("fileSettings.cancel")}
              </button>
              <button className="btn primary" onClick={() => void save()}>
                {t("fileSettings.save")}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

type Option = [string, string]

/** A select whose first entry means "inherit the global value". */
function FollowSelect({
  label,
  value,
  inherited,
  options,
  onChange,
  followText
}: {
  label: string
  value: string | null
  inherited: string | null
  options: Option[]
  onChange: (value: string | null) => void
  /**
   * Wording for the first entry, when "follow the default" is not what leaving it alone does.
   * Line endings are the case: nothing is inherited, the file keeps what it was read with.
   */
  followText?: string
}) {
  return (
    <label className="setting-row">
      <span className="setting-title">{label}</span>
      <select
        className="select"
        value={value ?? ""}
        onChange={(e) =>
          onChange(e.target.value === "" ? null : e.target.value)
        }
      >
        <option value="">
          {followText ?? t("fileSettings.follow", { value: inherited ?? "" })}
        </option>
        {options.map(([v, text]) => (
          <option key={v} value={v}>
            {text}
          </option>
        ))}
      </select>
    </label>
  )
}
