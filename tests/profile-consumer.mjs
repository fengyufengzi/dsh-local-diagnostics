import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const temporaryRoot = await mkdtemp(join(tmpdir(), 'dsh-local-diagnostics-profile-'))
const packDirectory = join(temporaryRoot, 'pack')
const consumerDirectory = join(temporaryRoot, 'consumer')
const dshHome = join(temporaryRoot, 'dsh-home')
const dshVersion = process.env.DSH_VERSION ?? '0.1.0-rc.7'
const pnpmExecPath = process.env.npm_execpath

assert.ok(pnpmExecPath, 'npm_execpath must identify the pnpm launcher')

function run(command, args, cwd, options = {}) {
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: options.capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    env: options.env,
  })
}

try {
  await mkdir(packDirectory)
  await mkdir(consumerDirectory)

  const packed = JSON.parse(run('npm', [
    'pack',
    '--ignore-scripts',
    '--json',
    '--pack-destination',
    packDirectory,
  ], projectRoot, { capture: true }))
  assert.equal(packed.length, 1)
  const tarball = join(packDirectory, packed[0].filename)

  await writeFile(join(consumerDirectory, 'package.json'), `${JSON.stringify({
    name: 'dsh-local-diagnostics-profile-consumer',
    private: true,
    dependencies: {
      '@deepseek-ai/dsh': dshVersion,
      pnpm: '11.7.0',
    },
  }, null, 2)}\n`)

  run(process.execPath, [pnpmExecPath, 'install', '--ignore-scripts'], consumerDirectory)

  const executableDirectory = join(consumerDirectory, 'node_modules', '.bin')
  const env = {
    ...process.env,
    DSH_HOME: dshHome,
    PATH: `${executableDirectory}${delimiter}${process.env.PATH ?? ''}`,
  }
  const dsh = join(executableDirectory, 'dsh')
  run(dsh, ['plugin', '--profile', 'web', 'add', tarball], consumerDirectory, { env })

  const manifest = JSON.parse(await readFile(join(dshHome, 'profiles', 'web', 'package.json'), 'utf8'))
  assert.ok(manifest.dependencies?.['dsh-local-diagnostics'])
  assert.ok(manifest.dsh?.profile?.bundles?.includes('dsh-local-diagnostics'))

  const dump = run(dsh, ['--profile', 'web', '--dump-config'], consumerDirectory, {
    capture: true,
    env,
  })
  assert.match(dump, /id: local-diagnostics/)
  assert.match(dump, /name: dsh-local-diagnostics/)
  assert.match(dump, /slowThresholdMs: 1000/)
  console.log(`profile consumer test passed with @deepseek-ai/dsh@${dshVersion}`)
} finally {
  await rm(temporaryRoot, { recursive: true, force: true })
}
