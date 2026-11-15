import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const packageDir = fileURLToPath(new URL('..', import.meta.url))

test('skills resolve from the installed research package, not the profile root', () => {
  const profile = mkdtempSync(join(tmpdir(), 'research-profile-'))
  try {
    mkdirSync(join(profile, 'node_modules'))
    symlinkSync(packageDir, join(profile, 'node_modules', 'dsh-preset-research'), 'dir')
    const require = createRequire(pathToFileURL(join(profile, 'package.json')))
    const manifest = require.resolve('dsh-preset-research/package.json')
    const skills = join(dirname(manifest), 'skills')
    assert.ok(existsSync(join(skills, 'search', 'SKILL.md')))
  } finally {
    rmSync(profile, { recursive: true, force: true })
  }
})

test('the preset expression uses package resolution', () => {
  const text = readFileSync(new URL('../preset.patch.yml', import.meta.url), 'utf8')
  assert.match(text, /createRequire\(baseUrl\)\.resolve\('dsh-preset-research\/package\.json'\)/)
  assert.doesNotMatch(text, /new URL\('skills\/', baseUrl\)/)
})
