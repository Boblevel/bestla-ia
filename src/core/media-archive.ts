import { createHash } from 'node:crypto'
import { lstat, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { MediaType, WAMessage, WASocket } from '@whiskeysockets/baileys'
import type { AppConfig } from '../config.js'
import { downloadMedia, findMedia } from '../utils/message.js'
import { archiveRetentionDays, checkedArchiveDirectory, maintainArchiveStorage, storeArchivePair, validMediaFile } from './archive-storage.js'

export interface ArchivedMedia {
  messageId: string
  chatId: string | null
  type: MediaType
  mimetype: string
  fileName: string
  size: number
  archivedAt: string
  filePath: string
}

interface ArchivedMediaMetadata extends Omit<ArchivedMedia, 'filePath'> {
  storageFile: string
}

function archiveKey(messageId: string): string {
  return createHash('sha256').update(messageId).digest('hex')
}

function extensionFor(mimetype: string, type: MediaType): string {
  const known: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'video/mp4': 'mp4',
    'audio/mpeg': 'mp3',
    'audio/ogg': 'ogg',
    'audio/ogg; codecs=opus': 'ogg',
    'application/pdf': 'pdf',
    'application/vnd.android.package-archive': 'apk',
  }
  const normalized = mimetype.toLowerCase().trim()
  const fromMime = normalized.split('/')[1]?.split(';')[0]?.replace(/[^a-z0-9]/g, '')
  const extension = known[normalized] ?? (fromMime || (type === 'sticker' ? 'webp' : 'bin'))
  // Le suffixe JSON est réservé aux métadonnées de l’archive.
  return extension === 'json' ? 'bin' : extension
}

function safeFileName(value: string | null | undefined, fallback: string): string {
  const base = (value ?? '').trim().replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 120)
  return base || fallback
}

function documentFileName(message: WAMessage, mimetype: string, type: MediaType): string {
  const media = findMedia(message)
  const node = media?.node as ({ fileName?: string | null } | undefined)
  const ext = extensionFor(mimetype, type)
  const fallback = `bestla_${message.key.id ?? Date.now()}.${ext}`
  return safeFileName(node?.fileName, fallback)
}

function maxArchiveBytes(config: AppConfig): number {
  return Math.max(config.maxMediaBytes, config.maxApkBytes)
}

export async function archiveMediaMessage(
  config: AppConfig,
  sessionName: string,
  message: WAMessage,
  sock: WASocket,
): Promise<ArchivedMedia | undefined> {
  if (!config.mediaArchive.enabled) return undefined
  const messageId = message.key.id
  const media = findMedia(message)
  if (!messageId || !media) return undefined

  const existing = await getArchivedMedia(config, sessionName, messageId)
  if (existing) return existing
  const key = archiveKey(messageId)

  const downloaded = await downloadMedia(message, maxArchiveBytes(config), sock)
  const ext = extensionFor(downloaded.mimetype, downloaded.type)
  const storageFile = `${key}.${ext}`
  const fileName = documentFileName(message, downloaded.mimetype, downloaded.type)
  const metadata: ArchivedMediaMetadata = {
    messageId,
    chatId: message.key.remoteJid ?? null,
    type: downloaded.type,
    mimetype: downloaded.mimetype,
    fileName,
    size: downloaded.buffer.length,
    archivedAt: new Date().toISOString(),
    storageFile,
  }

  const stored = await storeArchivePair(
    config, sessionName, key, storageFile, downloaded.buffer,
    `${JSON.stringify(metadata)}\n`,
    async () => Boolean(await getArchivedMedia(config, sessionName, messageId)),
  )
  return stored ? getArchivedMedia(config, sessionName, messageId) : undefined
}

export async function getArchivedMedia(
  config: AppConfig,
  sessionName: string,
  messageId: string | null | undefined,
): Promise<ArchivedMedia | undefined> {
  if (!messageId) return undefined
  const key = archiveKey(messageId)
  try {
    const directory = await checkedArchiveDirectory(config, sessionName)
    if (!directory) return undefined
    const metadataPath = path.join(directory, `${key}.json`)
    if (!(await lstat(metadataPath)).isFile()) return undefined
    const raw = await readFile(metadataPath, 'utf8')
    const metadata = JSON.parse(raw) as ArchivedMediaMetadata
    const archivedAt = Date.parse(metadata.archivedAt)
    if (!Number.isFinite(archivedAt) || archivedAt <= Date.now() - archiveRetentionDays(config) * 86_400_000) return undefined
    if (metadata.messageId !== messageId || !validMediaFile(key, metadata.storageFile)) return undefined
    const filePath = path.join(directory, metadata.storageFile)
    const fileStat = await lstat(filePath)
    if (!fileStat.isFile()) return undefined
    return { ...metadata, size: fileStat.size, filePath }
  } catch {
    return undefined
  }
}

export async function readArchivedMedia(archived: ArchivedMedia): Promise<Buffer> {
  return readFile(archived.filePath)
}

export async function mediaArchiveStats(config: AppConfig, sessionName: string): Promise<{ files: number; bytes: number }> {
  let directory: string
  let entries: string[]
  try {
    const checked = await checkedArchiveDirectory(config, sessionName)
    if (!checked) return { files: 0, bytes: 0 }
    directory = checked
    entries = await readdir(directory)
  } catch {
    return { files: 0, bytes: 0 }
  }

  let files = 0
  let bytes = 0
  for (const entry of entries.filter((name) => name.endsWith('.json'))) {
    try {
      const metadataPath = path.join(directory, entry)
      if (!(await lstat(metadataPath)).isFile()) continue
      const raw = await readFile(metadataPath, 'utf8')
      const metadata = JSON.parse(raw) as ArchivedMediaMetadata
      const key = entry.slice(0, -5)
      if (!validMediaFile(key, metadata.storageFile)) continue
      const fileStat = await lstat(path.join(directory, metadata.storageFile))
      if (!fileStat.isFile()) continue
      files += 1
      bytes += fileStat.size
    } catch {
      // Ignore les entrées incomplètes, elles seront nettoyées plus tard.
    }
  }
  return { files, bytes }
}

export async function cleanupMediaArchive(
  config: AppConfig,
  sessionName: string,
  retentionDays = config.mediaArchive.retentionDays,
): Promise<number> {
  const removed = await maintainArchiveStorage(config, retentionDays, false)
  return removed.get(sessionName) ?? 0
}
