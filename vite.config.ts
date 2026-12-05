import { defineConfig, type Plugin } from "vite"
import react from "@vitejs/plugin-react"
import { cpSync, createReadStream, existsSync, statSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"
// @ts-expect-error type error without @types/node package
import process from "node:process"
const host = process.env.TAURI_DEV_HOST

const projectRoot = fileURLToPath(new URL(".", import.meta.url))
/** Where pdf.js keeps the decoders and CMaps it fetches at render time. */
const pdfjsDist = path.join(projectRoot, "node_modules", "pdfjs-dist")
/** The URL prefix the reader asks these under; see `PdfViewer`. */
const pdfjsAssetsBase = "/pdfjs-assets/"

/**
 * Serves pdf.js's own data files: the CMaps a CJK document names instead of embedding a font,
 * the standard font programs for documents that embed none, and the wasm decoders for JBIG2,
 * JPEG 2000 and colour management.
 *
 * They are read at render time rather than bundled, and without them a font such as
 * `UniGB-UCS2-H` cannot be translated at all — the page then draws its rules and pictures and
 * leaves every word blank, which is what a railway ticket looked like. In development they come
 * from `node_modules`; a build copies the three folders next to the app's own assets, and Tauri
 * embeds them with the rest of `dist`.
 */
function pdfjsData(): Plugin {
  const groups = ["cmaps", "standard_fonts", "wasm"]
  let outDir = path.join(projectRoot, "dist")
  return {
    name: "pdfjs-data",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir)
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = (req.url ?? "").split("?")[0]
        if (!url.startsWith(pdfjsAssetsBase)) return next()
        const rel = decodeURIComponent(url.slice(pdfjsAssetsBase.length))
        const group = rel.split(/[\\/]/)[0]
        const file = path.resolve(pdfjsDist, rel)
        // Only the three data folders are served, and nothing that climbs out of them.
        if (
          !groups.includes(group) ||
          !file.startsWith(path.join(pdfjsDist, group) + path.sep) ||
          !existsSync(file) ||
          statSync(file).isDirectory()
        ) {
          res.statusCode = 404
          res.end()
          return
        }
        const types: Record<string, string> = {
          ".wasm": "application/wasm",
          ".js": "text/javascript"
        }
        res.setHeader(
          "Content-Type",
          types[path.extname(file)] ?? "application/octet-stream"
        )
        createReadStream(file).pipe(res)
      })
    },
    closeBundle() {
      for (const group of groups) {
        cpSync(
          path.join(pdfjsDist, group),
          path.join(outDir, "pdfjs-assets", group),
          {
            recursive: true
          }
        )
      }
    }
  }
}

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react(), pdfjsData()],

  // Monaco's own module graph has to stay one copy. Vite pre-bundles dependencies, and a deep
  // import like `monaco-editor/platform/actions/common/actions` gets its *own* chunk next to the
  // bundled root — two live instances of `MenuRegistry` and `CommandsRegistry`, so anything
  // `src/lib/editorMenu.ts` registers lands in a registry the editor never reads. Excluding the
  // package leaves both the root and the deep paths as the real ESM files at one URL each.
  optimizeDeps: { exclude: ["monaco-editor"] },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1520,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1521
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"]
    }
  }
}))
