import { useEffect, useRef, useState } from 'react'
import { emit } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { t } from '../lib/i18n'
import { api } from '../lib/tauri'
import { basename } from '../lib/path'
import VideoPreview from './VideoPreview'

/**
 * A video playing in a window of its own.
 *
 * The window is a second page of the same app: it knows which file it was opened on from its
 * own address, and it draws the same player the main window draws, playlist included. The
 * playlist comes from the shared store, so both windows see the same order, places and
 * settings; the place of whatever plays here is written back before this window closes.
 */
export default function VideoWindow() {
  const [path, setPath] = useState<string | null>(
    () => new URLSearchParams(window.location.search).get('video')
  )
  const [notice, setNotice] = useState<string | null>(null)
  const [missingMode, setMissingMode] = useState<'remove' | 'mark'>('remove')
  const [pinned, setPinned] = useState(false)
  const current = useRef<string | null>(path)
  current.current = path

  // The window has no settings page of its own, so it reads the one the app is set up with.
  useEffect(() => {
    api
      .getSettings()
      .then((settings) =>
        setMissingMode(settings.videoMissing === 'mark' ? 'mark' : 'remove')
      )
      .catch(() => {})
  }, [])

  useEffect(() => {
    const win = getCurrentWindow()
    const un = win.onCloseRequested(() => {
      void emit('video-window-closed', {
        label: win.label,
        path: current.current
      }).catch(() => {})
    })
    return () => {
      void un.then((off) => off()).catch(() => {})
    }
  }, [])

  useEffect(() => {
    if (!path) return
    void getCurrentWindow().setTitle(basename(path)).catch(() => {})
    document.title = basename(path)
    // Report the track now playing so the main window's tab can carry the same name.
    void emit('video-window-path', {
      label: getCurrentWindow().label,
      path
    }).catch(() => {})
  }, [path])

  // The pin belongs to this window alone: each detached window starts unpinned, and the
  // choice lasts for as long as the window stays open, across videos from the playlist.
  const togglePinned = () => {
    const next = !pinned
    void getCurrentWindow()
      .setAlwaysOnTop(next)
      .then(() => setPinned(next))
      .catch(() => {})
  }

  useEffect(() => {
    if (!notice) return
    const id = window.setTimeout(() => setNotice(null), 4000)
    return () => window.clearTimeout(id)
  }, [notice])

  if (!path)
    return (
      <div className="video-window">
        <div className="video-playlist-empty">{t('video.playlistEmpty')}</div>
      </div>
    )

  return (
    <div className="video-window">
      {notice && <div className="video-window-notice">{notice}</div>}
      {/* No key on the player: the element stays mounted across videos so a fullscreen
          window keeps its fullscreen container while the next file loads into it. */}
      <VideoPreview
        path={path}
        onNotice={setNotice}
        onSelect={setPath}
        onClose={() => void getCurrentWindow().close()}
        missingMode={missingMode}
        remoteLabel={getCurrentWindow().label}
        pinned={pinned}
        onTogglePinned={togglePinned}
      />
    </div>
  )
}
