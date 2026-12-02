import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const VERSION = '0.58.0'
const here = dirname(fileURLToPath(import.meta.url))
const out = join(here, '..', 'vendor', `monaco-${VERSION}`)
// Heavy language-service workers (ts 6.9 MB, css 1.1 MB, html 0.7 MB, json 0.4 MB) are dropped: the diff only needs
// syntax colours (Monarch), and the client turns the language-service features off (see lib/client.js, disableLanguageServices).
const DROP_ASSETS = [/^ts\.worker/, /^css\.worker/, /^html\.worker/, /^json\.worker/]

const work = mkdtempSync(join(tmpdir(), 'monaco-vendor-'))
const pack = mkdtempSync(join(tmpdir(), 'monaco-pack-'))
try {
  execFileSync('npm', ['pack', `monaco-editor@${VERSION}`, '--silent'], { cwd: pack, shell: process.platform === 'win32' })
  const tgz = readdirSync(pack).find((f) => f.endsWith('.tgz'))
  execFileSync('tar', ['-xzf', join(pack, tgz), '-C', work])
  const pkg = join(work, 'package')
  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  cpSync(join(pkg, 'min', 'vs'), join(out, 'vs'), {
    recursive: true,
    filter: (src) => !(src.includes(`${join('vs', 'assets')}${process.platform === 'win32' ? '\\' : '/'}`) && DROP_ASSETS.some((re) => re.test(src.split(/[\\/]/).pop()))),
  })
  cpSync(join(pkg, 'LICENSE'), join(out, 'LICENSE'))
  cpSync(join(pkg, 'ThirdPartyNotices.txt'), join(out, 'ThirdPartyNotices.txt'))
  writeFileSync(join(out, 'VERSION.txt'), `monaco-editor ${VERSION} (MIT), min/vs build, language-service workers removed. Regenerate: node scripts/vendor-monaco.mjs\n`)
  if (!existsSync(join(out, 'vs', 'loader.js'))) throw new Error('loader.js missing after copy')
  console.log('vendored to', out)
} finally { rmSync(work, { recursive: true, force: true }); rmSync(pack, { recursive: true, force: true }) }
