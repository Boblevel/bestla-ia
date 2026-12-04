import { lstat, mkdir, open, readFile, readdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import type { AppConfig } from '../config.js'

const DAY = 86_400_000
const HARD_LIMIT = 2 * 1024 ** 3
const SESSION = /^[a-zA-Z0-9_-]{1,32}$/
const FILE = /^([a-f0-9]{64})\.([a-z0-9]+)$/

interface Entry { name: string; bytes: number; mtime: number }
interface Group { session: string; key: string; files: Entry[]; time: number }
interface Inventory { bytes: number; groups: Map<string, Group> }
interface State { tail: Promise<unknown>; inventory?: Inventory }
const states = new Map<string, State>()

export function archiveRetentionDays(config: AppConfig): number {
  return Math.max(1, Math.min(15, config.mediaArchive.retentionDays))
}

function limit(config: AppConfig): number {
  return Math.min(HARD_LIMIT, config.mediaArchive.maxBytes ?? HARD_LIMIT)
}

function rootFor(config: AppConfig): string {
  return path.resolve(config.dataDir, 'media-archive')
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

async function directoryExists(directory: string): Promise<boolean> {
  try {
    if (!(await lstat(directory)).isDirectory()) throw new Error('Répertoire d’archive invalide')
    return true
  } catch (error) {
    if (missing(error)) return false
    throw error
  }
}

export async function checkedArchiveDirectory(config: AppConfig, session: string, create = false): Promise<string | undefined> {
  if (!SESSION.test(session)) throw new Error('Session d’archive invalide')
  const root = rootFor(config)
  if (!(await directoryExists(root))) {
    if (!create) return undefined
    await mkdir(root, { recursive: true, mode: 0o700 })
    await directoryExists(root)
  }
  const directory = path.join(root, session)
  if (!(await directoryExists(directory))) {
    if (!create) return undefined
    await mkdir(directory, { mode: 0o700 })
    await directoryExists(directory)
  }
  return directory
}

export function validMediaFile(key: string, name: unknown): name is string {
  if (typeof name !== 'string') return false
  const match = FILE.exec(name)
  return match?.[1] === key && match[2] !== 'json'
}

function groupId(session: string, key: string): string { return `${session}/${key}` }

async function scan(config: AppConfig): Promise<Inventory> {
  const inventory: Inventory = { bytes: 0, groups: new Map() }
  const root = rootFor(config)
  if (!(await directoryExists(root))) return inventory
  for (const session of await readdir(root, { withFileTypes: true })) {
    // Les liens symboliques et dossiers étrangers ne sont jamais parcourus.
    if (!session.isDirectory() || !SESSION.test(session.name)) continue
    const directory = await checkedArchiveDirectory(config, session.name)
    if (!directory) continue
    for (const item of await readdir(directory, { withFileTypes: true })) {
      if (!item.isFile()) continue
      const filePath = path.join(directory, item.name)
      const info = await lstat(filePath)
      if (!info.isFile()) continue
      inventory.bytes += info.size
      const match = FILE.exec(item.name)
      if (!match) continue // Comptabilisé, mais jamais supprimé automatiquement.
      const key = match[1]!
      const id = groupId(session.name, key)
      let group = inventory.groups.get(id)
      if (!group) {
        group = { session: session.name, key, files: [], time: 0 }
        inventory.groups.set(id, group)
      }
      group.files.push({ name: item.name, bytes: info.size, mtime: info.mtimeMs })
      group.time = Math.max(group.time, info.mtimeMs)
    }
  }
  for (const group of inventory.groups.values()) {
    if (!group.files.some((file) => file.name === `${group.key}.json`)) continue
    try {
      const raw = await readFile(path.join(root, group.session, `${group.key}.json`), 'utf8')
      const metadata = JSON.parse(raw)
      const time = Date.parse(metadata.archivedAt)
      if (validMediaFile(group.key, metadata.storageFile) && Number.isFinite(time)) group.time = time
    } catch {
      // Pour un index endommagé ou incomplet, utiliser la date des fichiers.
    }
  }
  return inventory
}

async function serial<T>(config: AppConfig, action: (state: State) => Promise<T>): Promise<T> {
  const root = rootFor(config)
  let state = states.get(root)
  if (!state) {
    state = { tail: Promise.resolve() }
    states.set(root, state)
  }
  const current = state
  const task = current.tail.then(async () => {
    try { return await action(current) }
    catch (error) { delete current.inventory; throw error }
  })
  current.tail = task.catch(() => undefined)
  return task
}

async function removeGroup(config: AppConfig, inventory: Inventory, group: Group): Promise<void> {
  const directory = await checkedArchiveDirectory(config, group.session)
  // Retirer l'index avant le média ; une écriture interrompue est ainsi récupérable.
  const files = [...group.files].sort((a, b) => Number(b.name.endsWith('.json')) - Number(a.name.endsWith('.json')))
  if (directory) {
    for (const file of files) {
      if (FILE.exec(file.name)?.[1] !== group.key) throw new Error('Fichier d’archive invalide')
      const target = path.join(directory, file.name)
      try {
        const info = await lstat(target)
        if (!info.isFile()) throw new Error('Fichier d’archive non régulier')
        await unlink(target)
      } catch (error) { if (!missing(error)) throw error }
    }
  }
  inventory.bytes -= group.files.reduce((total, file) => total + file.bytes, 0)
  inventory.groups.delete(groupId(group.session, group.key))
}

async function prune(config: AppConfig, inventory: Inventory, reserve: number, retentionDays: number): Promise<Map<string, number>> {
  const removed = new Map<string, number>()
  const cutoff = Date.now() - Math.min(archiveRetentionDays(config), Math.max(1, retentionDays)) * DAY
  for (const group of [...inventory.groups.values()].sort((a, b) => a.time - b.time)) {
    if (group.time > cutoff && inventory.bytes + reserve <= limit(config)) break
    await removeGroup(config, inventory, group)
    removed.set(group.session, (removed.get(group.session) ?? 0) + 1)
  }
  return removed
}

export async function maintainArchiveStorage(config: AppConfig, retentionDays = archiveRetentionDays(config), forceScan = true): Promise<Map<string, number>> {
  return serial(config, async (state) => {
    if (forceScan || !state.inventory) state.inventory = await scan(config)
    return prune(config, state.inventory, 0, retentionDays)
  })
}

export async function storeArchivePair(
  config: AppConfig, session: string, key: string, storageFile: string,
  buffer: Buffer, metadata: string, alreadyStored: () => Promise<boolean>,
): Promise<boolean> {
  if (!validMediaFile(key, storageFile)) throw new Error('Nom de média invalide')
  const bytes = buffer.length + Buffer.byteLength(metadata)
  if (bytes > limit(config)) return false
  return serial(config, async (state) => {
    if (!state.inventory) {
      state.inventory = await scan(config)
      await prune(config, state.inventory, 0, archiveRetentionDays(config))
    }
    const inventory = state.inventory
    if (await alreadyStored()) return true
    const directory = await checkedArchiveDirectory(config, session, true)
    if (!directory) throw new Error('Archive indisponible')
    const old = inventory.groups.get(groupId(session, key))
    if (old) await removeGroup(config, inventory, old)
    if (inventory.bytes + bytes > limit(config)) {
      await prune(config, inventory, bytes, archiveRetentionDays(config))
    }
    // Les fichiers étrangers comptent aussi ; ne jamais les supprimer pour libérer de la place.
    if (inventory.bytes + bytes > limit(config)) return false
    const metadataName = `${key}.json`
    const mediaPath = path.join(directory, storageFile)
    const metadataPath = path.join(directory, metadataName)
    let mediaCreated = false
    let metadataCreated = false
    try {
      // wx empêche tout écrasement ou suivi d’un lien symbolique existant.
      const mediaHandle = await open(mediaPath, 'wx', 0o600)
      mediaCreated = true
      try { await mediaHandle.writeFile(buffer) } finally { await mediaHandle.close() }
      const indexHandle = await open(metadataPath, 'wx', 0o600)
      metadataCreated = true
      try { await indexHandle.writeFile(metadata) } finally { await indexHandle.close() }
    } catch (error) {
      if (metadataCreated) await unlink(metadataPath).catch(() => undefined)
      if (mediaCreated) await unlink(mediaPath).catch(() => undefined)
      throw error
    }
    const now = Date.now()
    inventory.groups.set(groupId(session, key), {
      session, key, time: now,
      files: [{ name: storageFile, bytes: buffer.length, mtime: now }, { name: metadataName, bytes: Buffer.byteLength(metadata), mtime: now }],
    })
    inventory.bytes += bytes
    return true
  })
}
