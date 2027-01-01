#!/usr/bin/env node
/**
 * Fetches the native mpv libraries into `src-tauri/lib/`.
 *
 * Only `libmpv-wrapper.dll` (~0.4 MB) is committed. `libmpv-2.dll` is ~104 MB, over GitHub's
 * comfortable per-file limit, so it is gitignored and fetched locally with this script
 * before `npm run tauri dev` or `npm run tauri build`:
 *
 *   node scripts/download-libmpv.mjs
 *   node scripts/download-libmpv.mjs path/to/mpv-dev-lgpl-*.7z   (use an already-downloaded archive)
 *
 * `libmpv-2.dll` comes from zhongfly's mpv-winbuild releases (the non-v3 `mpv-dev-lgpl` build,
 * matching tauri-plugin-libmpv's README). Extracting a .7z archive needs `7z` on PATH (or 7-Zip
 * installed in the default location).
 */
import { existsSync, mkdirSync, readdirSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const root = path.resolve(import.meta.dirname, '..')
const libDir = path.join(root, 'src-tauri', 'lib')
mkdirSync(libDir, { recursive: true })

function findSevenZip() {
  for (const cmd of ['7z', 'C:/Program Files/7-Zip/7z.exe', 'C:/Program Files (x86)/7-Zip/7z.exe']) {
    if (spawnSync(cmd, ['i'], { stdio: 'ignore' }).status === 0) return cmd
  }
  return null
}

async function ghJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'wrolp-editor-setup' } })
  if (!res.ok) throw new Error(`GitHub API ${res.status}: ${url}`)
  return res.json()
}

async function download(url, dest) {
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) throw new Error(`Download failed ${res.status}: ${url}`)
  const { writeFileSync } = await import('node:fs')
  writeFileSync(dest, Buffer.from(await res.arrayBuffer()))
}

const tmp = mkdtempSync(path.join(tmpdir(), 'wrolp-libmpv-'))
try {
  if (!existsSync(path.join(libDir, 'libmpv-wrapper.dll'))) {
    const rel = await ghJson('https://api.github.com/repos/nini22P/libmpv-wrapper/releases/latest')
    const asset = rel.assets.find((a) => a.name === 'libmpv-wrapper-windows-x86_64.zip')
    if (!asset) throw new Error('libmpv-wrapper-windows-x86_64.zip not found in latest release')
    const zipPath = path.join(tmp, asset.name)
    await download(asset.browser_download_url, zipPath)
    const zipDir = path.join(tmp, 'wrapper')
    mkdirSync(zipDir)
    // Windows 10+ ships bsdtar as tar.exe, which reads zip archives.
    const r = spawnSync('tar', ['-xf', zipPath, '-C', zipDir], { stdio: 'inherit' })
    if (r.status !== 0) throw new Error('Failed to extract libmpv-wrapper zip')
    const walkFind = (dir, name) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name)
        if (entry.isDirectory()) { const hit = walkFind(p, name); if (hit) return hit }
        else if (entry.name.toLowerCase() === name) return p
      }
      return null
    }
    const wrapper = walkFind(zipDir, 'libmpv-wrapper.dll')
    if (!wrapper) throw new Error('libmpv-wrapper.dll not found inside archive')
    copyFileSync(wrapper, path.join(libDir, 'libmpv-wrapper.dll'))
    console.log('Placed src-tauri/lib/libmpv-wrapper.dll')
  }

  if (!existsSync(path.join(libDir, 'libmpv-2.dll'))) {
    let archive = process.argv[2] ? path.resolve(process.argv[2]) : null
    if (!archive) {
      const rel = await ghJson('https://api.github.com/repos/zhongfly/mpv-winbuild/releases/latest')
      const asset = rel.assets.find(
        (a) => a.name.includes('mpv-dev-lgpl') && a.name.includes('x86_64') && !a.name.includes('v3') && a.name.endsWith('.7z')
      )
      if (!asset) throw new Error('mpv-dev-lgpl x86_64 .7z asset not found; download manually from https://github.com/zhongfly/mpv-winbuild/releases')
      archive = path.join(tmp, asset.name)
      console.log(`Downloading ${asset.name}...`)
      await download(asset.browser_download_url, archive)
    }
    const sevenZip = findSevenZip()
    if (!sevenZip) throw new Error('7z not found. Install 7-Zip or pass an extracted libmpv-2.dll path by placing it in src-tauri/lib/.')
    const outDir = path.join(tmp, 'mpv')
    mkdirSync(outDir)
    const r = spawnSync(sevenZip, ['x', archive, `-o${outDir}`, '-y'], { stdio: 'inherit' })
    if (r.status !== 0) throw new Error('Failed to extract libmpv 7z archive')
    let hit = null
    const walkFind = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name)
        if (entry.isDirectory()) { hit = walkFind(p); if (hit) return hit }
        else if (entry.name.toLowerCase() === 'libmpv-2.dll') { hit = p; return hit }
      }
      return null
    }
    if (!walkFind(outDir)) throw new Error('libmpv-2.dll not found in archive')
    copyFileSync(hit, path.join(libDir, 'libmpv-2.dll'))
    console.log('Placed src-tauri/lib/libmpv-2.dll')
  } else {
    console.log('src-tauri/lib/libmpv-2.dll already exists; nothing to do.')
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
