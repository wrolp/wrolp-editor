// Build the Android cast client without Gradle: aapt2 + javac + d8 + zipalign + apksigner.
//
// Requirements: JDK 17+ (JAVA_HOME or javac on PATH) and Android SDK platform-tools/build-tools
// (ANDROID_HOME or the default %LOCALAPPDATA%\Android\Sdk location).
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const androidDir = path.dirname(fileURLToPath(import.meta.url))
const buildDir = path.join(androidDir, 'build')
const isWindows = process.platform === 'win32'
const exe = (name) => (isWindows ? `${name}.exe` : name)

function fail(message) {
  console.error(`build-android: ${message}`)
  process.exit(1)
}

function findSdk() {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    isWindows
      ? path.join(os.homedir(), 'AppData', 'Local', 'Android', 'Sdk')
      : path.join(os.homedir(), 'Android', 'Sdk')
  ].filter(Boolean)
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'platforms'))) return dir
  }
  fail('Android SDK not found. Set ANDROID_HOME.')
}

function pickVersionDir(parent, prefix, requiredFile) {
  if (!fs.existsSync(parent)) return null
  const names = fs
    .readdirSync(parent)
    .filter((name) => name.startsWith(prefix))
    .sort((a, b) => {
      const na = Number((a.match(/\d+/) || ['0'])[0])
      const nb = Number((b.match(/\d+/) || ['0'])[0])
      return nb - na
    })
  for (const name of names) {
    const dir = path.join(parent, name)
    if (fs.existsSync(path.join(dir, requiredFile))) return dir
  }
  return null
}

function findJdk() {
  const candidates = [
    process.env.JAVA_HOME,
    isWindows ? 'C:/Program Files/Java' : null
  ].filter(Boolean)
  for (const base of candidates) {
    if (!base || !fs.existsSync(base)) continue
    const direct = path.join(base, 'bin', exe('javac'))
    if (fs.existsSync(direct)) return base
    if (base.endsWith('Java')) {
      for (const name of fs.readdirSync(base)) {
        const home = path.join(base, name)
        if (fs.existsSync(path.join(home, 'bin', exe('javac')))) return home
      }
    }
  }
  // Fall back to javac on PATH when it is new enough for the SDK's class files.
  try {
    const output = execFileSync(exe('javac'), ['-version'], { encoding: 'utf8' })
    const match = output.match(/(\d+)(?:\.(\d+))?/)
    if (match && (Number(match[1]) >= 17 || Number(match[2] || 0) >= 17)) {
      return null
    }
  } catch {
    // handled below
  }
  fail('JDK 17+ not found. Set JAVA_HOME.')
}

function walk(dir, suffix) {
  const out = []
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full, suffix))
    else if (entry.name.endsWith(suffix)) out.push(full)
  }
  return out
}

const sdk = findSdk()
const buildTools = pickVersionDir(path.join(sdk, 'build-tools'), '36', 'aapt2.exe')
  || pickVersionDir(path.join(sdk, 'build-tools'), '3', 'aapt2.exe')
const platform = pickVersionDir(path.join(sdk, 'platforms'), 'android-', 'android.jar')
if (!buildTools) fail('Android build-tools not found.')
if (!platform) fail('Android platform android.jar not found.')
const javaHome = findJdk()
const bin = (name) => (javaHome ? path.join(javaHome, 'bin', exe(name)) : exe(name))
const java = bin('java')
const javac = bin('javac')
const jar = bin('jar')
const keytool = bin('keytool')
const aapt2 = path.join(buildTools, exe('aapt2'))
const zipalign = path.join(buildTools, exe('zipalign'))
const d8Jar = path.join(buildTools, 'lib', 'd8.jar')
const apksignerJar = path.join(buildTools, 'lib', 'apksigner.jar')
const androidJar = path.join(platform, 'android.jar')

fs.rmSync(buildDir, { recursive: true, force: true })
fs.mkdirSync(buildDir, { recursive: true })

// Third-party dependencies (Media3 ExoPlayer for audio-clock A/V sync).
run(process.execPath, [path.join(androidDir, 'fetch-libs.mjs')])
const libsDir = path.join(androidDir, 'libs')

/**
 * The resolver walks POMs breadth-first, so one artifact can be downloaded in
 * several versions (declared transitively at different depths). Dexing two
 * versions of the same classes together fails, so keep only the highest
 * version of each artifact. The versionless-compatibility `listenablefuture`
 * marker jar would duplicate classes guava already contains, so it is dropped.
 */
function thirdPartyJars() {
  const versionless = /[^0-9]/g
  const compare = (a, b) => {
    const pa = a.split('.')
    const pb = b.split('.')
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const na = parseInt(pa[i], 10) || 0
      const nb = parseInt(pb[i], 10) || 0
      if (na !== nb) return na - nb
      const sa = (pa[i] || '').replace(versionless, '')
      const sb = (pb[i] || '').replace(versionless, '')
      if (sa !== sb) return sa < sb ? -1 : 1
    }
    return 0
  }
  const best = new Map()
  for (const name of fs.readdirSync(libsDir)) {
    if (!name.endsWith('.jar') && !name.endsWith('.aar')) continue
    if (!/^(media3-|guava-|failureaccess-|kotlin-stdlib|annotation|annotations-|exifinterface-)/.test(name)) {
      continue
    }
    if (name.startsWith('listenablefuture-')) continue
    const match = name.match(/^(.+?)-([\d].+)\.(jar|aar)$/)
    if (!match) continue
    const [, artifact, version, ext] = match
    const current = best.get(artifact)
    if (!current || compare(version, current.version) > 0) {
      best.set(artifact, { version, ext, file: path.join(libsDir, name) })
    }
  }
  return [...best.values()]
}

// Library classes: plain jars are used directly; an AAR carries its classes in
// an embedded classes.jar, unpacked with the JDK jar tool into the build dir.
function libraryClassJars(entry) {
  if (entry.ext === 'jar') return [entry.file]
  const out = path.join(
      buildDir, 'libs',
      `${path.basename(entry.file, `.${entry.ext}`)}-classes.jar`)
  if (!fs.existsSync(out)) {
    fs.mkdirSync(path.dirname(out), { recursive: true })
    const work = path.join(buildDir, 'libs', 'unpack')
    fs.mkdirSync(work, { recursive: true })
    fs.copyFileSync(entry.file, path.join(work, 'lib.aar'))
    const savedCwd = process.cwd()
    process.chdir(work)
    try {
      run(jar, ['xf', 'lib.aar', 'classes.jar'])
      fs.renameSync(path.join(work, 'classes.jar'), out)
    } finally {
      process.chdir(savedCwd)
      fs.rmSync(work, { recursive: true, force: true })
    }
  }
  return [out]
}

const libJars = thirdPartyJars().flatMap(libraryClassJars)
fs.mkdirSync(buildDir, { recursive: true })

function run(command, args, options = {}) {
  console.log(`> ${path.basename(command)} ${args.join(' ')}`)
  execFileSync(command, args, { stdio: 'inherit', ...options })
}

// 1. Compile and link resources, generating R.java.
run(aapt2, [
  'compile',
  '--dir',
  path.join(androidDir, 'res'),
  '-o',
  path.join(buildDir, 'res.zip')
])
run(aapt2, [
  'link',
  '-o',
  path.join(buildDir, 'base.apk'),
  '-I',
  androidJar,
  '--manifest',
  path.join(androidDir, 'AndroidManifest.xml'),
  path.join(buildDir, 'res.zip'),
  '--java',
  path.join(buildDir, 'gen')
])

// 2. Compile Java sources against the Android framework and the libraries.
const sources = [
  ...walk(path.join(androidDir, 'java'), '.java'),
  ...walk(path.join(buildDir, 'gen'), '.java')
]
fs.mkdirSync(path.join(buildDir, 'classes'), { recursive: true })
run(javac, [
  '-encoding',
  'UTF-8',
  '-source',
  '8',
  '-target',
  '8',
  '-Xlint:-options',
  '-classpath',
  [androidJar, ...libJars].join(path.delimiter),
  '-d',
  path.join(buildDir, 'classes'),
  ...sources
])
run(jar, [
  '--create',
  '--file',
  path.join(buildDir, 'classes.jar'),
  '-C',
  path.join(buildDir, 'classes'),
  '.'
])

// 3. Dex the app classes together with the libraries and put every dex file
// (automatic multidex, min-api 23) into the APK.
fs.mkdirSync(path.join(buildDir, 'dex'), { recursive: true })
run(java, [
  '-cp',
  d8Jar,
  'com.android.tools.r8.D8',
  '--release',
  '--lib',
  androidJar,
  '--min-api',
  '23',
  '--output',
  path.join(buildDir, 'dex'),
  path.join(buildDir, 'classes.jar'),
  ...libJars
])
for (const dex of fs.readdirSync(path.join(buildDir, 'dex'))) {
  if (!dex.endsWith('.dex')) continue
  run(jar, [
    '--update',
    '--file',
    path.join(buildDir, 'base.apk'),
    '-C',
    path.join(buildDir, 'dex'),
    dex
  ])
}

// 4. Align and sign with the debug key.
run(zipalign, [
  '-f',
  '4',
  path.join(buildDir, 'base.apk'),
  path.join(buildDir, 'aligned.apk')
])
// Keep the debug key outside build/ so clean rebuilds keep the same signature and can be
// installed as an update over an existing copy of the app.
const keystore = path.join(os.homedir(), '.android', 'debug.keystore')
fs.mkdirSync(path.dirname(keystore), { recursive: true })
if (!fs.existsSync(keystore)) {
  run(keytool, [
    '-genkeypair',
    '-keystore',
    keystore,
    '-storepass',
    'android',
    '-keypass',
    'android',
    '-alias',
    'androiddebugkey',
    '-dname',
    'CN=Android Debug,O=Android,C=US',
    '-keyalg',
    'RSA',
    '-keysize',
    '2048',
    '-validity',
    '10000'
  ])
}
const output = path.join(buildDir, 'WrolpCast-debug.apk')
run(java, [
  '-jar',
  apksignerJar,
  'sign',
  '--ks',
  keystore,
  '--ks-pass',
  'pass:android',
  '--key-pass',
  'pass:android',
  '--ks-key-alias',
  'androiddebugkey',
  '--out',
  output,
  path.join(buildDir, 'aligned.apk')
])
console.log(`APK written to ${output}`)
