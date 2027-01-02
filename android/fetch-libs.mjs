// Resolve and download the Android cast client's third-party dependencies
// (Media3 ExoPlayer for audio-clock video sync, plus its transitive tree)
// into android/libs/ without Gradle. POMs are walked by hand: scopes compile
// and runtime are followed, test/provided/optional are skipped, and each
// artifact is tried on Google's Maven first, then Maven Central.
//
// `node fetch-libs.mjs` runs on its own; build.mjs also runs it before
// compiling, so a plain clone builds without a manual step. Files already
// present are kept, so repeated builds are offline after the first run.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const androidDir = path.dirname(fileURLToPath(import.meta.url))
const libsDir = path.join(androidDir, 'libs')

const REPOS = [
  'https://dl.google.com/android/maven2',
  'https://repo1.maven.org/maven2'
]

const ROOTS = [['androidx.media3', 'media3-exoplayer', '1.11.2', 'aar']]

function repoPath(group, artifact, version, ext) {
  return `${group.replace(/\./g, '/')}/${artifact}/${version}/${artifact}-${version}${ext}`
}

function download(relativePath, dest) {
  for (const repo of REPOS) {
    const url = `${repo}/${relativePath}`
    try {
      execFileSync('curl', [
        '-fsSL',
        '--retry',
        '2',
        '--max-time',
        '120',
        '-o',
        dest,
        url
      ], { stdio: 'pipe' })
      if (fs.existsSync(dest)) return true
    } catch (error) {
      process.stderr.write(
        `${url} failed: ${String(error.stderr || error.message).slice(0, 200)}\n`)
      // Try the next repository.
    }
  }
  return false
}

function fetchPom(group, artifact, version) {
  const dest = path.join(libsDir, `${artifact}-${version}.pom`)
  if (!fs.existsSync(dest)) {
    if (!download(repoPath(group, artifact, version, '.pom'), dest)) {
      throw new Error(`POM not found for ${group}:${artifact}:${version}`)
    }
  }
  const pom = fs
    .readFileSync(dest, 'utf8')
    // dependencyManagement only pins versions; treating its entries as real
    // dependencies would pull modules the artifact never uses.
    .replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, '')
    .replace(/<parent>[\s\S]*?<\/parent>/g, '')
  // Own version and <properties> entries, so ${...} placeholders in dependency
  // versions resolve the way a real resolver would.
  const properties = {}
  const ownVersion = (pom.match(/<version>([^<{}]+)<\/version>/) || [])[1]
  if (ownVersion) properties['project.version'] = ownVersion
  const propsBlock = pom.match(/<properties>([\s\S]*?)<\/properties>/)
  if (propsBlock) {
    for (const [, name, value] of propsBlock[1].matchAll(
      /<([^/>]+)>([^<]+)<\/\1>/g
    )) {
      properties[name.trim()] = value.trim()
    }
  }
  const deps = []
  for (const [, block] of pom.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
    const field = (name) => (block.match(new RegExp(`<${name}>([^<]+)</${name}>`)) || [])[1]
    let ver = field('version')
    if (ver) {
      ver = ver.replace(/\$\{([^}]+)\}/g, (whole, name) => {
        const resolved = properties[name.trim()]
        if (!resolved) {
          throw new Error(
            `Unresolved property \${${name}} in ${artifact}-${version}.pom`)
        }
        return resolved
      })
    }
    deps.push({
      group: field('groupId'),
      artifact: field('artifactId'),
      version: ver,
      scope: field('scope') || 'compile',
      type: field('type') || 'jar',
      optional: /<optional>true<\/optional>/.test(block)
    })
  }
  return deps
}

function extensionOf(type) {
  if (type === 'aar') return '.aar'
  if (type === 'pom') return '.pom'
  if (type === undefined || type === 'jar') return '.jar'
  throw new Error(`Unsupported dependency type "${type}"`)
}

const pending = ROOTS.map(([group, artifact, version, type]) => (
  { group, artifact, version, type }))
const seen = new Set(ROOTS.map(([g, a, v]) => `${g}:${a}:${v}`))

fs.mkdirSync(libsDir, { recursive: true })
while (pending.length > 0) {
  const dep = pending.shift()
  const key = `${dep.group}:${dep.artifact}:${dep.version}`
  const dest = path.join(
    libsDir, `${dep.artifact}-${dep.version}${extensionOf(dep.type)}`)
  if (!fs.existsSync(dest)) {
    process.stdout.write(`Fetching ${key}\n`)
    if (!download(repoPath(dep.group, dep.artifact, dep.version, extensionOf(dep.type)), dest)) {
      throw new Error(`Artifact not found for ${key}`)
    }
  }
  // POM walk: the POM sits next to the artifact; every artifact gets one.
  const pomPath = path.join(libsDir, `${dep.artifact}-${dep.version}.pom`)
  if (!fs.existsSync(pomPath)) {
    if (!download(repoPath(dep.group, dep.artifact, dep.version, '.pom'), pomPath)) {
      console.warn(`No POM for ${key}; its dependencies are skipped`)
      continue
    }
  }
  for (const child of fetchPom(dep.group, dep.artifact, dep.version)) {
    if (child.optional) continue
    if (child.scope !== 'compile' && child.scope !== 'runtime') continue
    if (!child.version) {
      // Version-less entries get their version from a parent POM's
      // dependencyManagement we do not walk; in practice these are
      // compile-time-only annotation libraries whose classes never reach the
      // dex, so skipping them is safe. A code dependency missing here would
      // surface as a d8 warning about an unresolved class.
      console.warn(`Skipping ${child.group}:${child.artifact}: no version in ${key}'s POM`)
      continue
    }
    const childKey = `${child.group}:${child.artifact}:${child.version}`
    if (seen.has(childKey)) continue
    seen.add(childKey)
    pending.push(child)
  }
}
console.log(`Dependencies ready in ${libsDir}`)
