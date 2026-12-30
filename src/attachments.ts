/**
 * Files people attach on Discord, downloaded by the bridge so a session gets a path it can open. The
 * bridge's own `fetch` is used, which goes through the local proxy when one is configured (see
 * proxy.ts); a session has no such route. The files are untrusted: each message gets a new folder
 * outside every project, names are reduced to plain characters, and size and count are limited.
 */
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { extname, join } from 'path'
import { cleanName, neutralise } from './label'
import { isDiscordUrl } from './proxy-hosts'

export type Attachment = { name: string; type?: string | null; size: number; url: string }
/** An attachment after the bridge tried to download it: where it is, or why it is not there. */
export type SavedAttachment = Attachment & { path?: string; problem?: string }

const MB = 1024 * 1024
export const LIMITS = {
  /** Files downloaded per message. */
  files: 10,
  fileBytes: 25 * MB,
  messageBytes: 50 * MB,
  /** For one try at one file. */
  timeoutMs: 60_000,
  /** Folders older than this are removed. */
  keepMs: 7 * 24 * 60 * 60_000,
}

const TRIES = 2
/** What mkdtemp makes from a message id. Nothing else in the folder is ever removed. */
const FOLDER = /^[A-Za-z0-9_]+-[A-Za-z0-9]{6}$/

/** A file name with only letters, digits, dots, hyphens and underscores, numbered so it is unique and never starts with a dot. */
export function safeFileName(index: number, name: string): string {
  const plain = (s: string) => s.normalize('NFKD').replace(/[^A-Za-z0-9._-]+/g, '_')
  const ext = plain(extname(name)).slice(0, 12)
  const stem = plain(name.slice(0, name.length - extname(name).length)).slice(0, 80) || 'file'
  return `${index + 1}-${stem}${ext === '.' ? '' : ext}`
}

/** The last line of a delivered message: each attachment with its URL and, once downloaded, its path. */
export function attachmentLine(list: SavedAttachment[]): string {
  if (list.length === 0) return ''
  const one = (a: SavedAttachment) => {
    const about = `${cleanName(a.name).replace(/;/g, '_')} (${cleanName(a.type ?? 'unknown')}, ${Math.max(1, Math.round(a.size / 1024))}KB)`
    const where = a.path ? ` (saved as ${a.path})` : a.problem ? ` (not downloaded: ${a.problem})` : ''
    return `${about} ${neutralise(a.url).replace(/\s/g, '')}${where}`
  }
  return `\nAttachments: ${list.map(one).join('; ')}`
}

/** The text of a message whose attachment line was written before the download, with the outcome in it. */
export function withSaved(text: string, before: Attachment[], saved: SavedAttachment[]): string {
  const line = attachmentLine(before)
  return line && text.endsWith(line) ? text.slice(0, -line.length) + attachmentLine(saved) : text
}

export type AttachmentStoreDeps = {
  /** Folder the messages' folders are made in. */
  dir: string
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>
  log?: (line: string) => void
  now?: () => number
  limits?: Partial<typeof LIMITS>
}

export function createAttachmentStore(deps: AttachmentStoreDeps) {
  const { dir } = deps
  const fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init))
  const log = deps.log ?? (() => {})
  const now = deps.now ?? Date.now
  const limits = { ...LIMITS, ...deps.limits }

  /** The whole file, or an error. The length must match what Discord said, which also catches an empty or cut-off reply. */
  async function download(a: Attachment): Promise<Uint8Array> {
    const res = await fetchImpl(a.url, { redirect: 'error', signal: AbortSignal.timeout(limits.timeoutMs) })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      throw new Error(`Discord answered ${res.status}`)
    }
    const parts: Uint8Array[] = []
    let got = 0
    if (res.body) {
      // Leaving the loop early cancels the rest of the download.
      for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
        got += part.byteLength
        if (got > a.size) throw new Error('it is larger than Discord said')
        parts.push(part)
      }
    }
    if (got !== a.size) throw new Error(`only ${got} of ${a.size} bytes arrived`)
    return Buffer.concat(parts)
  }

  /** Download a message's attachments. Never throws: a file that cannot be had comes back with the reason. */
  async function save(messageId: string, list: Attachment[]): Promise<SavedAttachment[]> {
    let folder: string | null = null
    /** Made for the first file that arrives, so a message with none leaves no folder. */
    const folderFor = () => {
      if (folder) return folder
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      return (folder = mkdtempSync(join(dir, `${messageId.replace(/[^A-Za-z0-9]/g, '_')}-`)))
    }
    const mb = (n: number) => `${Math.round(n / MB)} MB`
    let total = 0
    return Promise.all(
      list.map(async (a, i): Promise<SavedAttachment> => {
        if (i >= limits.files) return { ...a, problem: `only the first ${limits.files} files of a message are downloaded` }
        if (!a.url.startsWith('https://') || !isDiscordUrl(a.url)) return { ...a, problem: 'the address is not on Discord' }
        if (a.size > limits.fileBytes) return { ...a, problem: `larger than ${mb(limits.fileBytes)}` }
        if (total + a.size > limits.messageBytes) return { ...a, problem: `the files of this message add up to more than ${mb(limits.messageBytes)}` }
        total += a.size
        for (let attempt = 1; ; attempt++) {
          try {
            const data = await download(a)
            const path = join(folderFor(), safeFileName(i, a.name))
            writeFileSync(path, data, { flag: 'wx', mode: 0o600 })
            return { ...a, path }
          } catch (err) {
            const why = err instanceof Error ? err.message : String(err)
            log(`message ${messageId}: attachment ${i + 1}, try ${attempt} of ${TRIES}: ${why}`)
            if (attempt >= TRIES) return { ...a, problem: 'the download failed' }
          }
        }
      }),
    )
  }

  /** Remove the folders of messages older than the limit. */
  function sweep(): void {
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const name of names) {
      if (!FOLDER.test(name)) continue
      const path = join(dir, name)
      try {
        const s = lstatSync(path)
        if (s.isDirectory() && now() - s.mtimeMs > limits.keepMs) rmSync(path, { recursive: true, force: true })
      } catch (err) {
        log(`removing old attachments ${name}: ${err instanceof Error ? err.message : err}`)
      }
    }
  }

  return { save, sweep }
}

export type AttachmentStore = ReturnType<typeof createAttachmentStore>
