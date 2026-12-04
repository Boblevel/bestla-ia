import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { AppConfig } from '../src/config.js'
import { archiveRetentionDays, maintainArchiveStorage, storeArchivePair } from '../src/core/archive-storage.js'

const DAY = 86_400_000
const key = (n: number) => n.toString(16).padStart(64, '0')

async function fixture(run: (config: AppConfig, root: string) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'bestla-archive-test-'))
  const config = { dataDir, mediaArchive: { enabled: true, retentionDays: 90, backfillDays: 30, maxBytes: 2200 } } as AppConfig
  try { await run(config, path.join(dataDir, 'media-archive')) }
  finally { await rm(dataDir, { recursive: true, force: true }) }
}

async function seed(root: string, session: string, id: string, age: number, bytes = 500): Promise<void> {
  const dir = path.join(root, session)
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, `${id}.jpg`), Buffer.alloc(bytes))
  await writeFile(path.join(dir, `${id}.json`), JSON.stringify({ archivedAt: new Date(Date.now() - age * DAY).toISOString(), storageFile: `${id}.jpg` }))
}

function store(config: AppConfig, session: string, id: string, bytes = 750): Promise<boolean> {
  return storeArchivePair(config, session, id, `${id}.jpg`, Buffer.alloc(bytes), JSON.stringify({ archivedAt: new Date().toISOString(), storageFile: `${id}.jpg` }), async () => false)
}

test('15 jours maximum, nettoyage multi-session y compris session inactive', async () => fixture(async (config, root) => {
  assert.equal(archiveRetentionDays(config), 15)
  await seed(root, 'main', key(1), 16)
  await seed(root, 'ancienne', key(2), 20)
  await seed(root, 'main', key(3), 2)
  const removed = await maintainArchiveStorage(config)
  assert.equal(removed.get('main'), 1)
  assert.equal(removed.get('ancienne'), 1)
  assert.deepEqual((await readdir(path.join(root, 'main'))).sort(), [`${key(3)}.jpg`, `${key(3)}.json`])
  assert.deepEqual(await readdir(path.join(root, 'ancienne')), [])
}))

test('quota global, médias et index comptabilisés, ancien média évincé', async () => fixture(async (config, root) => {
  await seed(root, 'main', key(1), 3, 900)
  await seed(root, 'Joker', key(2), 1, 650)
  assert.equal(await store(config, 'bok', key(3)), true)
  assert.deepEqual(await readdir(path.join(root, 'main')), [])
  assert.equal((await readdir(path.join(root, 'Joker'))).length, 2)
  assert.equal((await readdir(path.join(root, 'bok'))).length, 2)
  let bytes = 0
  for (const session of await readdir(root)) for (const file of await readdir(path.join(root, session))) bytes += (await stat(path.join(root, session, file))).size
  assert.ok(bytes <= 2200)
}))

test('écritures concurrentes sérialisées et refus des médias trop gros', async () => fixture(async (config, root) => {
  const values = await Promise.all([store(config, 'main', key(1)), store(config, 'Joker', key(2)), store(config, 'bok', key(3))])
  assert.deepEqual(values, [true, true, true])
  assert.equal(await store(config, 'main', key(4), 4000), false)
  let bytes = 0
  for (const session of await readdir(root)) for (const file of await readdir(path.join(root, session))) bytes += (await stat(path.join(root, session, file))).size
  assert.ok(bytes <= 2200)
}))

test('aucune suppression en dehors des archives, même avec lien ou index malformé', async () => fixture(async (config, root) => {
  const protectedFile = path.join(config.dataDir, 'sessions.json')
  await writeFile(protectedFile, 'session importante')
  await mkdir(path.join(root, 'main'), { recursive: true })
  await symlink(protectedFile, path.join(root, 'main', `${key(1)}.jpg`))
  await writeFile(path.join(root, 'main', `${key(1)}.json`), JSON.stringify({ storageFile: '../../sessions.json', archivedAt: new Date(0).toISOString() }))
  await symlink(config.dataDir, path.join(root, 'foreign'))
  await maintainArchiveStorage(config)
  await assert.rejects(store(config, 'foreign', key(2)))
  assert.equal(await readFile(protectedFile, 'utf8'), 'session importante')
}))

test('fichier étranger préservé même si le quota empêche une nouvelle archive', async () => fixture(async (config, root) => {
  const dir = path.join(root, 'main')
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'keep.txt'), Buffer.alloc(2100))
  assert.equal(await store(config, 'main', key(1)), false)
  assert.deepEqual(await readdir(dir), ['keep.txt'])
}))
