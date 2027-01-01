import { pathKey } from './types'

const EXT_LANG: Record<string, string> = {
  txt: 'plaintext',
  md: 'markdown',
  markdown: 'markdown',
  json: 'json',
  // A notebook has no cell view here, but it is a JSON document, so its source is highlighted
  // by the JSON tokenizer rather than shown as one flat colour.
  ipynb: 'json',
  // JSON Lines is one JSON value per line, not one JSON document. It gets its own language id
  // so that the editor does not try to validate the whole file as a single document.
  jsonl: 'jsonl',
  ndjson: 'jsonl',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  jsx: 'javascript',
  html: 'html',
  htm: 'html',
  vue: 'html',
  css: 'css',
  scss: 'scss',
  less: 'less',
  // The XML family, with the extensions Monaco's own xml registration names. All of them are
  // the same tokenizer: a project file, a schema or an SVG is markup, not plain text.
  xml: 'xml',
  xsd: 'xml',
  dtd: 'xml',
  xsl: 'xml',
  xslt: 'xml',
  svg: 'xml',
  svgz: 'xml',
  xaml: 'xml',
  plist: 'xml',
  resx: 'xml',
  csproj: 'xml',
  fsproj: 'xml',
  vbproj: 'xml',
  vcxproj: 'xml',
  props: 'xml',
  targets: 'xml',
  nuspec: 'xml',
  opf: 'xml',
  rss: 'xml',
  atom: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  env: 'dotenv',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  fish: 'shell',
  ksh: 'shell',
  bat: 'bat',
  cmd: 'bat',
  ps1: 'powershell',
  psm1: 'powershell',
  psd1: 'powershell',
  py: 'python',
  rs: 'rust',
  go: 'go',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  php: 'php',
  sql: 'sql',
  rb: 'ruby',
  rake: 'ruby',
  gemspec: 'ruby',
  swift: 'swift',
  dart: 'dart',
  scala: 'scala',
  sc: 'scala',
  lua: 'lua',
  pl: 'perl',
  pm: 'perl',
  r: 'r',
  jl: 'julia',
  clj: 'clojure',
  cljs: 'clojure',
  cljc: 'clojure',
  edn: 'clojure',
  ex: 'elixir',
  exs: 'elixir',
  fs: 'fsharp',
  fsi: 'fsharp',
  fsx: 'fsharp',
  vb: 'vb',
  tcl: 'tcl',
  scm: 'scheme',
  ss: 'scheme',
  // Monaco's ids for these two are the file suffixes, not the language names.
  proto: 'proto',
  // Groovy and the Gradle build scripts written in it; `.gradle.kts` is Kotlin (`kts` above).
  groovy: 'groovy',
  gradle: 'groovy',
  gvy: 'groovy',
  gsh: 'groovy',
  nginx: 'nginx',
  svelte: 'html',
  graphql: 'graphql',
  gql: 'graphql',
  hcl: 'hcl',
  tf: 'hcl',
  tfvars: 'hcl',
  sol: 'sol',
  wgsl: 'wgsl',
  pug: 'pug',
  jade: 'pug',
  twig: 'twig',
  liquid: 'liquid',
  mdx: 'mdx',
  rst: 'restructuredtext',
  properties: 'ini',
  log: 'plaintext'
}

/**
 * Files whose whole name is what identifies them. A dotfile has no extension to read —
 * `.gitignore` starts with a dot, it does not end with one — so it is looked up by name here
 * before `EXT_LANG` gets a chance to call it plaintext.
 */
const NAME_LANG: Record<string, string> = {
  '.gitignore': 'ignore',
  '.dockerignore': 'ignore',
  '.npmignore': 'ignore',
  '.eslintignore': 'ignore',
  '.prettierignore': 'ignore',
  '.stylelintignore': 'ignore',
  '.vscodeignore': 'ignore',
  '.ignore': 'ignore',
  // EditorConfig is INI: `[section]` headers, `key = value` entries, `#` and `;` comments.
  '.editorconfig': 'ini',
  dockerfile: 'dockerfile',
  containerfile: 'dockerfile',
  // `conf` is INI by extension; the one file whose name says it is not is nginx's.
  'nginx.conf': 'nginx'
}

export function basename(path: string): string {
  const idx = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'))
  return idx < 0 ? path : path.slice(idx + 1)
}

export function extOf(name: string): string {
  const base = basename(name)
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase()
}

/**
 * Languages a `#!` line can name, keyed by the interpreter with its version suffix stripped
 * (`python3.11` → `python`). Only interpreters this editor has a language for are listed;
 * anything else stays plaintext, which is what it would have been without the line.
 */
const SHEBANG_LANG: Record<string, string> = {
  node: 'javascript',
  nodejs: 'javascript',
  python: 'python',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  ksh: 'shell',
  dash: 'shell',
  fish: 'shell',
  pwsh: 'powershell',
  powershell: 'powershell'
}

/**
 * The language a file's first line declares, or null when it declares none we know.
 *
 * Only the very first line counts, and only when it starts with `#!`: that is the line the OS
 * reads when it runs the file, while a `#!` anywhere else is just a comment. `env` is resolved
 * because it is how most shebangs are written, and its flags and `NAME=value` assignments come
 * before the interpreter it runs (`#!/usr/bin/env -S node`).
 */
function shebangLang(content: string): string | null {
  const text = content.startsWith('\uFEFF') ? content.slice(1) : content
  const end = text.indexOf('\n')
  const line = end < 0 ? text : text.slice(0, end)
  if (!line.startsWith('#!')) return null
  let argv = line.slice(2).trim().split(/\s+/).filter(Boolean)
  if (basename(argv[0] ?? '').toLowerCase() === 'env') {
    argv = argv.slice(1)
    // `-u` is the one `env` option that also takes an argument, so it skips two tokens.
    let i = 0
    while (i < argv.length) {
      const arg = argv[i]
      if (arg === '-u' || arg === '--unset') i += 2
      else if (arg.startsWith('-') || arg.includes('=')) i += 1
      else break
    }
    argv = argv.slice(i)
  }
  const interpreter = basename(argv[0] ?? '')
    .toLowerCase()
    .replace(/[\d.]+$/, '')
  return SHEBANG_LANG[interpreter] ?? null
}

/**
 * The Monaco language for `path`, by extension. An extension-less file has nothing in its
 * name to go on, so the text decides when the caller has read it: a `#!` line is the only
 * other evidence the file offers.
 */
export function langOf(path: string, content?: string): string {
  const name = basename(path).toLowerCase()
  // `.env`, `.env.local`, `.env.production.local`: the part after the dot names an environment,
  // not a file type, so the whole name decides before the extension table is consulted.
  if (name === '.env' || name.startsWith('.env.')) return 'dotenv'
  // `Dockerfile.dev` and `Dockerfile.prod` are the same file type with an environment suffix.
  if (name === 'dockerfile' || name.startsWith('dockerfile.'))
    return 'dockerfile'
  const named = NAME_LANG[name]
  if (named) return named
  const ext = extOf(path)
  if (ext) return EXT_LANG[ext] ?? 'plaintext'
  if (content === undefined) return 'plaintext'
  return (
    shebangLang(content) ??
    declaredMarkup(content) ??
    sniffDotenv(content) ??
    'plaintext'
  )
}

/** A dotenv assignment: an optional `export`, a name, then `=`. */
const DOTENV_LINE = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.]*\s*=/

/**
 * Whether a file with no extension to go on reads as a dotenv file. Every meaningful line has
 * to be an assignment or a comment: one `KEY=value` in prose is not enough to call it one.
 */
function sniffDotenv(content: string): string | null {
  const lines = content
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '' && !/^\s*#/.test(line))
  if (lines.length === 0) return null
  return lines.every((line) => DOTENV_LINE.test(line)) ? 'dotenv' : null
}

/**
 * Markup a file with no extension declares on its own first line: an XML declaration or an SVG
 * root. These are the patterns Monaco's xml registration tests a first line against, applied
 * here because the editor is told a language rather than left to sniff the model.
 */
function declaredMarkup(content: string): string | null {
  const first = content
    .slice(0, 512)
    .replace(/^\uFEFF/, '')
    .trimStart()
  return /^<\?xml\b/i.test(first) ||
    /^<svg\b/i.test(first) ||
    /^<!doctype\s+svg\b/i.test(first)
    ? 'xml'
    : null
}

/** New, never-saved files have no real path; they are marked with this prefix. */
export function isUntitled(path: string): boolean {
  return path.startsWith('untitled://')
}

/**
 * Whether `path` is `root` itself or sits inside it, compared the way the app compares
 * paths everywhere else: separators unified, case ignored. The boundary has to be a
 * separator, because `C:\ab` is not inside `C:\a`.
 */
export function isUnder(path: string, root: string): boolean {
  const key = pathKey(path)
  // A root written with a trailing separator would otherwise demand that the child put a
  // second separator after it: `C:\a\` would not contain `C:\a\b`.
  const from = pathKey(root).replace(/[\\/]+$/, '')
  if (key === from) return true
  const boundary = key.charAt(from.length)
  return key.startsWith(from) && boundary === '/'
}

/**
 * Swap the leading `oldRoot` for `newRoot`, leaving the rest of the path alone.
 *
 * A file rename matches the exact path only, while a folder rename carries its whole subtree
 * along, which is why one rule covers both sides of a rename.
 */
export function rekeyPath(
  path: string,
  oldRoot: string,
  newRoot: string
): string {
  if (pathKey(path) === pathKey(oldRoot)) return newRoot
  return isUnder(path, oldRoot) ? newRoot + path.slice(oldRoot.length) : path
}

/** Monaco model URI: one-to-one with the backend-normalized path, so a file reuses its model. */
export function modelUri(path: string): string {
  if (isUntitled(path)) return path
  const forward = path.replace(/\\/g, '/')
  return /^[a-zA-Z]:\//.test(forward)
    ? `file:///${forward}`
    : `file://${forward}`
}

/** A file-type glyph: the character to draw plus the class that colours it. */
export interface FileGlyph {
  cls: string
  sym: string
}

/**
 * One entry per type family, not per extension: extensions map to a family in
 * `EXT_GLYPH`, and the family owns the colour. Adding a type is therefore two
 * edits (family + extensions) rather than one per extension.
 *
 * Glyphs are one or two characters on purpose — they sit in a 16px box right
 * next to the file name, so a word would crowd it. Colour carries most of the
 * meaning; the character only has to break ties inside a family.
 */
const GLYPHS: Record<string, FileGlyph> = {
  file: { cls: 'icon-file', sym: '▯' },

  // Prose and documents
  text: { cls: 'icon-text', sym: '≡' },
  markdown: { cls: 'icon-md', sym: 'M' },
  doc: { cls: 'icon-doc', sym: 'W' },
  sheet: { cls: 'icon-sheet', sym: 'X' },
  slides: { cls: 'icon-slides', sym: '◫' },
  pdf: { cls: 'icon-pdf', sym: '▤' },
  license: { cls: 'icon-license', sym: '©' },

  // Markup and styles
  html: { cls: 'icon-html', sym: '</>' },
  css: { cls: 'icon-css', sym: '#' },
  scss: { cls: 'icon-scss', sym: '#' },
  xml: { cls: 'icon-xml', sym: '</>' },
  svg: { cls: 'icon-svg', sym: '◇' },
  graphviz: { cls: 'icon-gv', sym: 'Gv' },
  vue: { cls: 'icon-vue', sym: 'V' },
  svelte: { cls: 'icon-svelte', sym: 'Sv' },

  // Structured data and config
  json: { cls: 'icon-json', sym: '{}' },
  yaml: { cls: 'icon-yaml', sym: 'Y' },
  toml: { cls: 'icon-toml', sym: 'T' },
  ini: { cls: 'icon-ini', sym: '≡' },
  sql: { cls: 'icon-sql', sym: 'DB' },

  // Shells
  shell: { cls: 'icon-sh', sym: '$' },
  batch: { cls: 'icon-batch', sym: '%' },
  powershell: { cls: 'icon-ps', sym: '»' },

  // Code
  ts: { cls: 'icon-ts', sym: 'TS' },
  js: { cls: 'icon-js', sym: 'JS' },
  py: { cls: 'icon-py', sym: 'Py' },
  rs: { cls: 'icon-rs', sym: 'rs' },
  go: { cls: 'icon-go', sym: 'Go' },
  java: { cls: 'icon-java', sym: 'J' },
  kt: { cls: 'icon-kt', sym: 'Kt' },
  swift: { cls: 'icon-swift', sym: 'Sw' },
  c: { cls: 'icon-c', sym: 'C' },
  cpp: { cls: 'icon-cpp', sym: 'C+' },
  cs: { cls: 'icon-cs', sym: 'C#' },
  php: { cls: 'icon-php', sym: 'P' },
  rb: { cls: 'icon-rb', sym: 'Rb' },
  pl: { cls: 'icon-pl', sym: 'Pl' },
  lua: { cls: 'icon-lua', sym: 'Lu' },
  r: { cls: 'icon-r', sym: 'R' },

  // Assets and binaries
  image: { cls: 'icon-image', sym: '▣' },
  font: { cls: 'icon-font', sym: 'F' },
  audio: { cls: 'icon-audio', sym: '♪' },
  video: { cls: 'icon-video', sym: '▶' },
  archive: { cls: 'icon-archive', sym: '▦' },
  binary: { cls: 'icon-binary', sym: '◆' },

  // The app's own encrypted container. What a file is remains a question about its bytes --
  // a container under any name is still one -- so this glyph only covers the extension the
  // app hands a file it names itself.
  encrypted: { cls: 'icon-enc', sym: 'En' },

  // Project files that carry no extension
  docker: { cls: 'icon-docker', sym: 'D' },
  git: { cls: 'icon-git', sym: 'G' },
  env: { cls: 'icon-env', sym: 'E' }
}

const EXT_GLYPH: Record<string, string> = {
  // Prose and documents
  txt: 'text',
  text: 'text',
  log: 'text',
  nfo: 'text',
  me: 'text',
  md: 'markdown',
  markdown: 'markdown',
  mdown: 'markdown',
  mkd: 'markdown',
  mdx: 'markdown',
  pdf: 'pdf',
  doc: 'doc',
  docx: 'doc',
  odt: 'doc',
  rtf: 'doc',
  xls: 'sheet',
  xlsx: 'sheet',
  xlsm: 'sheet',
  ods: 'sheet',
  csv: 'sheet',
  tsv: 'sheet',
  ppt: 'slides',
  pptx: 'slides',
  odp: 'slides',

  // Markup and styles
  html: 'html',
  htm: 'html',
  xhtml: 'html',
  css: 'css',
  scss: 'scss',
  sass: 'scss',
  less: 'scss',
  xml: 'xml',
  xsd: 'xml',
  dtd: 'xml',
  svg: 'svg',
  dot: 'graphviz',
  gv: 'graphviz',
  vue: 'vue',
  svelte: 'svelte',

  // Structured data and config
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  jsonl: 'json',
  ndjson: 'json',
  webmanifest: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  config: 'ini',
  properties: 'ini',
  sql: 'sql',
  db: 'sql',
  sqlite: 'sql',
  sqlite3: 'sql',
  mdb: 'sql',

  // Shells
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  fish: 'shell',
  ksh: 'shell',
  bat: 'batch',
  cmd: 'batch',
  ps1: 'powershell',
  psm1: 'powershell',
  psd1: 'powershell',

  // Code
  ts: 'ts',
  mts: 'ts',
  cts: 'ts',
  tsx: 'ts',
  js: 'js',
  mjs: 'js',
  cjs: 'js',
  jsx: 'js',
  py: 'py',
  pyw: 'py',
  pyi: 'py',
  rs: 'rs',
  go: 'go',
  java: 'java',
  class: 'java',
  jar: 'java',
  kt: 'kt',
  kts: 'kt',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hxx: 'cpp',
  cs: 'cs',
  php: 'php',
  rb: 'rb',
  gemspec: 'rb',
  pl: 'pl',
  pm: 'pl',
  lua: 'lua',
  r: 'r',
  rmd: 'r',

  // Assets and binaries
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  bmp: 'image',
  ico: 'image',
  avif: 'image',
  tif: 'image',
  tiff: 'image',
  heic: 'image',
  ttf: 'font',
  otf: 'font',
  woff: 'font',
  woff2: 'font',
  eot: 'font',
  mp3: 'audio',
  wav: 'audio',
  flac: 'audio',
  m4a: 'audio',
  aac: 'audio',
  ogg: 'audio',
  oga: 'audio',
  opus: 'audio',
  mp4: 'video',
  m4v: 'video',
  mkv: 'video',
  mov: 'video',
  avi: 'video',
  webm: 'video',
  ogv: 'video',
  flv: 'video',
  wmv: 'video',
  '3gp': 'video',
  zip: 'archive',
  rar: 'archive',
  '7z': 'archive',
  tar: 'archive',
  gz: 'archive',
  bz2: 'archive',
  xz: 'archive',
  tgz: 'archive',
  exe: 'binary',
  dll: 'binary',
  bin: 'binary',
  so: 'binary',
  dylib: 'binary',
  obj: 'binary',

  // The container extension a new encrypted file gets when the typed name has none.
  wrolpenc: 'encrypted'
}

/** Extension-less files that still deserve a known face. Keyed by full name. */
const NAME_GLYPH: Record<string, string> = {
  dockerfile: 'docker',
  containerfile: 'docker',
  '.gitignore': 'git',
  '.gitattributes': 'git',
  '.gitmodules': 'git',
  '.env': 'env',
  license: 'license',
  licence: 'license',
  copying: 'license',
  notice: 'license'
}

/** The glyph for a file name, chosen by exact name first, then by extension. */
export function fileIcon(name: string): FileGlyph {
  const byName = NAME_GLYPH[basename(name).toLowerCase()]
  const group = byName ?? EXT_GLYPH[extOf(name)] ?? 'file'
  return GLYPHS[group]
}

/**
 * Every extension the editor claims to handle, sorted. It is derived from `EXT_GLYPH`
 * rather than kept as a second list: those are the types the app recognizes, so they are
 * exactly the types the app knows by name, which is what the context-menu integration
 * walks when it counts exclusions and clears what an earlier build wrote. It is not the
 * set of types the menu applies to: the verb is registered for every file.
 */
export function openableExtensions(): string[] {
  return Object.keys(EXT_GLYPH).sort()
}

/**
 * Turns what the user typed into a list of extensions: `PNG, .jpg  gif` is three entries.
 * Commas (either kind) and whitespace all separate, so a list typed with or without them
 * reads the same. Entries that cannot be a registry key name are dropped rather than
 * reported, because the field has no room for per-entry errors and a silently ignored
 * entry is the smaller problem next to a rejected one.
 */
export function parseExtensionList(text: string): string[] {
  const out: string[] = []
  for (const raw of text.split(/[,\s，、]+/)) {
    const ext = raw.trim().replace(/^\.+/, '').toLowerCase()
    if (!ext || /[\\/" ]/.test(ext)) continue
    if (!out.includes(ext)) out.push(ext)
  }
  return out
}

/** Extensions the preview treats as markdown. */
const MARKDOWN_EXT = new Set(['md', 'markdown', 'mdown', 'mkd'])

/** True when a path looks like markdown, which is what the preview is for. */
export function isMarkdown(path: string): boolean {
  return MARKDOWN_EXT.has(extOf(path).toLowerCase())
}

/**
 * Graphviz source. `.gv` is the extension Graphviz itself recommends, because `.dot` is also
 * Word's old template extension — but `.dot` is what diagrams are named in practice, and a
 * file that turns out to be a binary template is refused by the text reader before it can
 * reach the drawing pane.
 */
const DOT_EXT = new Set(['dot', 'gv'])

/** True when a path is a Graphviz DOT file, which the preview draws with the local `dot`. */
export function isDot(path: string): boolean {
  return DOT_EXT.has(extOf(path).toLowerCase())
}

/** Raster images: bytes with no text in them, so the editor has nothing to show. */
const BITMAP_EXT = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'bmp',
  'ico',
  'tif',
  'tiff',
  'heic'
])

/**
 * Extensions the OS treats as programs, not documents: "open with the default app" on one of
 * these *runs* it. They get a confirmation before anything is launched, because a checked-out
 * repository can hand the user a `.bat` or `.js` that one click executes.
 */
const EXECUTABLE_EXT = new Set([
  'exe',
  'bat',
  'cmd',
  'com',
  'scr',
  'msi',
  'ps1',
  'vbs',
  'js',
  'jse',
  'wsf',
  'lnk',
  'reg'
])

/** True when opening this path with the default app would execute it rather than open it. */
export function isExecutableExt(path: string): boolean {
  return EXECUTABLE_EXT.has(extOf(path).toLowerCase())
}

/** A raster image, as opposed to SVG, which is text that renders as a picture. */
export function isBitmapImage(path: string): boolean {
  return BITMAP_EXT.has(extOf(path))
}

/** SVG is a text file, so it is worth editing — and worth seeing rendered. */
export function isSvg(path: string): boolean {
  return extOf(path) === 'svg'
}

/**
 * A CSV is plain text, but it is a table of rows and columns: it opens in the sheet viewer
 * like a workbook, and the text is where it is edited.
 */
export function isCsv(path: string): boolean {
  return extOf(path) === 'csv'
}

/**
 * A whole HTML document. Like SVG it is both source and picture, so it gets the same
 * preview pane treatment rather than being lumped in with the images: what renders here is
 * a page, with its own stylesheet and behaviour, not a picture of one.
 */
const HTML_EXT = new Set(['html', 'htm', 'xhtml'])

export function isHtml(path: string): boolean {
  return HTML_EXT.has(extOf(path).toLowerCase())
}

/** Everything the preview pane can draw, whether or not it is also editable text. */
export function isPreviewableImage(path: string): boolean {
  return isBitmapImage(path) || isSvg(path)
}

/**
 * A PDF. Not text, and not a picture either: the reader draws it from its own bytes, so the
 * text reader's refusal says nothing about whether the file can be shown.
 */
export function isPdf(path: string): boolean {
  return extOf(path).toLowerCase() === 'pdf'
}

/** The three Office families, each drawn by its own renderer. */
export type OfficeKind = 'word' | 'sheet' | 'slides'

/**
 * The extension-to-family table.
 *
 * Only the OOXML formats are listed: the older `.doc`, `.xls` and `.ppt` are different
 * binary formats entirely, and the renderers that read the modern ones cannot read them.
 * Offering a viewer for a file it would then fail on is worse than not offering one.
 */
const OFFICE_KINDS: Record<string, OfficeKind> = {
  docx: 'word',
  xlsx: 'sheet',
  pptx: 'slides'
}

/** Which renderer draws this document, or null when it is not one of the three. */
export function officeKind(path: string): OfficeKind | null {
  return OFFICE_KINDS[extOf(path).toLowerCase()] ?? null
}

/**
 * A Word document, a spreadsheet or a slide deck: a zip of XML that the app draws from its
 * own bytes rather than editing as text.
 */
export function isOfficeDoc(path: string): boolean {
  return officeKind(path) !== null
}

/**
 * A video container. Not text, and not drawn by an app renderer either: the webview's own
 * media element plays it from the asset protocol, so the pane only owns the controls.
 */
const VIDEO_EXT = new Set([
  'mp4',
  'm4v',
  'webm',
  'mov',
  'ogv',
  'mkv',
  'avi',
  'flv',
  'wmv',
  '3gp'
])

export function isVideo(path: string): boolean {
  return VIDEO_EXT.has(extOf(path).toLowerCase())
}

/**
 * An audio file. Not text, and not drawn by an app renderer either: the webview's audio
 * element plays it from the asset protocol, and the pane owns only the controls.
 */
const AUDIO_EXT = new Set([
  'mp3',
  'wav',
  'flac',
  'm4a',
  'aac',
  'ogg',
  'oga',
  'opus'
])

export function isAudio(path: string): boolean {
  return AUDIO_EXT.has(extOf(path).toLowerCase())
}

/** Anything the app draws instead of editing: the same "no text buffer" answer as a picture. */
export function isDrawnDoc(path: string): boolean {
  return isPdf(path) || isOfficeDoc(path) || isVideo(path) || isAudio(path)
}

/**
 * How the status bar names a drawn document, in the format's own letters.
 *
 * Taken from the extension rather than from the tab's language: for an extension the editor
 * cannot parse, the language says `plaintext`, which is not what is on screen.
 */
export function drawnLabel(path: string): string {
  return isDrawnDoc(path) ? extOf(path).toUpperCase() : ''
}
