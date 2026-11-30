import { t } from './i18n'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, unlink } from 'node:fs/promises'
import { basename, posix } from 'node:path'
import type { Removal, SftpBackend } from './backend'
import { checkAbort, untilAbort } from './channel'
import { childPath, type Directory, type Entry, type EntryKind, homePath, localEntry, resolveRemote } from './files'
import { commitDownload, type CopyOptions, type Progress } from './scp'

// SFTP v3 SSH_FXF_* flags, also used by russh's open().
const READ = 1,
    WRITE = 2,
    CREATE = 8,
    EXCLUSIVE = 32
const BLOCK = 64 * 1024
const kinds: EntryKind[] = ['directory', 'file', 'link', 'other']

interface Metadata {
    type: number
    size: number
    permissions?: number
    mtime?: number
}
interface Handle {
    read(n: number): Promise<Uint8Array>
    writeAll(data: Uint8Array): Promise<void>
    shutdown(): Promise<void>
}
export interface SftpClient {
    readDirectory(path: string): Promise<{ name: string; metadata: Metadata }[]>
    stat(path: string): Promise<Metadata>
    open(path: string, flags: number): Promise<Handle>
    createDirectory(path: string): Promise<void>
    removeFile(path: string): Promise<void>
    removeDirectory(path: string): Promise<void>
    rename(from: string, to: string): Promise<void>
    chmod(path: string, mode: number): Promise<void>
    close(): Promise<void>
    closed$?: { subscribe(next: () => void): { unsubscribe(): void } }
}

/** The host exposes the login directory through ".". Keep "~" as its visible, stable anchor. */
function wire(path: string): string {
    if (path.includes('\0') || (!homePath(path) && !posix.isAbsolute(path)) || resolveRemote('/', path) !== path) {
        throw new Error(t('Enter an absolute remote path or a path starting with ~/'))
    }
    return path === '~' ? '.' : path.startsWith('~/') ? './' + path.slice(2) : path
}
function entry(name: string, md: Metadata): Entry {
    return {
        name,
        kind: kinds[md.type] ?? 'other',
        size: Number.isSafeInteger(md.size) && md.size >= 0 ? md.size : null,
        mode: md.permissions === undefined ? null : md.permissions & 0o7777,
        mtime: md.mtime ?? null,
    }
}
function child(parent: string, name: string): string {
    return childPath('remote', parent, name)
}

async function inspect(api: SftpClient, dir: string): Promise<Entry[]> {
    const rows = await api.readDirectory(wire(dir))
    const seen = new Set<string>()
    const result: Entry[] = []
    for (const row of rows) {
        if (row.name === '.' || row.name === '..') {
            continue
        }
        child(dir, row.name)
        if (seen.has(row.name)) {
            throw new Error(t('The SFTP folder contains duplicate filenames'))
        }
        seen.add(row.name)
        result.push(entry(row.name, row.metadata))
    }
    return result
}

async function info(api: SftpClient, path: string): Promise<Entry | null> {
    if (path === '/' || path === '~') {
        return entry(path, await api.stat(wire(path)))
    }
    wire(path)
    // russh stat follows links. READDIR returns the entry itself, including dangling links.
    return (await inspect(api, posix.dirname(path))).find(it => it.name === posix.basename(path)) ?? null
}

async function setMode(api: SftpClient, path: string, mode: number): Promise<void> {
    try {
        await api.chmod(wire(path), mode)
    } catch (error) {
        // Some russh versions send SIZE together with PERMISSIONS. OpenSSH applies the mode but
        // rejects SIZE on a directory. Accept that response only after verifying the resulting bits.
        const after = await info(api, path).catch(() => null)
        if (after?.mode !== mode) {
            throw error
        }
    }
}

async function withFile<T>(
    api: SftpClient,
    path: string,
    flags: number,
    fn: (handle: Handle) => Promise<T>,
): Promise<T> {
    const file = await api.open(wire(path), flags)
    try {
        return await fn(file)
    } finally {
        await file.shutdown()
    }
}

async function streamFile(
    api: SftpClient,
    path: string,
    signal: AbortSignal,
    consume: (chunk: Uint8Array, done: number, size: number) => Promise<void>,
    maxBytes?: number,
): Promise<Entry> {
    const initial = await info(api, path)
    if (initial?.kind !== 'file' || initial.size === null) {
        throw new Error(t('Select a regular remote file with a valid size'))
    }
    const size = initial.size
    if (maxBytes !== undefined && size > maxBytes) {
        throw new Error(t('The file exceeds the editor size limit'))
    }
    await withFile(api, path, READ, async file => {
        let done = 0
        await consume(new Uint8Array(0), done, size)
        for (;;) {
            checkAbort(signal)
            const buf = await file.read(BLOCK)
            if (!buf.byteLength) {
                break
            }
            done += buf.byteLength
            if (done > size) {
                throw new Error(t('The remote file grew while being read. Try again.'))
            }
            await consume(buf, done, size)
        }
        if (done !== size) {
            throw new Error(t('The remote file became shorter while being read. Try again.'))
        }
    })
    checkAbort(signal)
    return initial
}

async function hashFile(api: SftpClient, path: string, signal: AbortSignal): Promise<string> {
    const hash = createHash('sha256')
    await streamFile(api, path, signal, async chunk => {
        hash.update(chunk)
    })
    return hash.digest('hex')
}

async function removeEntry(api: SftpClient, path: string, removal: Removal, signal: AbortSignal): Promise<void> {
    checkAbort(signal)
    if (removal === 'leaf') {
        return api.removeFile(wire(path))
    }
    if (removal === 'tree') {
        if ((await info(api, path))?.kind !== 'directory') {
            throw new Error(t('The folder changed: {path}', { path }))
        }
        for (const item of await inspect(api, path)) {
            await removeEntry(api, child(path, item.name), item.kind === 'directory' ? 'tree' : 'leaf', signal)
        }
    }
    checkAbort(signal)
    await api.removeDirectory(wire(path))
}

/** All content is staged in a sibling directory. Never remove an uncommitted backup during cleanup. */
async function stage(api: SftpClient, parent: string, fn: (dir: string, item: string) => Promise<void>): Promise<void> {
    const dir = child(parent, '.tabby-sftp-' + randomUUID()),
        item = child(dir, 'item')
    await api.createDirectory(wire(dir))
    let completed = false
    try {
        await setMode(api, dir, 0o700)
        await fn(dir, item)
        completed = true
    } finally {
        const cleanup = new AbortController().signal
        try {
            const remaining = await info(api, item)
            if (remaining) {
                await removeEntry(api, item, remaining.kind === 'directory' ? 'tree' : 'leaf', cleanup)
            }
            // A failed rollback leaves "previous" in place for recovery, even on retry or disconnect.
            await api.removeDirectory(wire(dir))
        } catch (error) {
            if (completed) {
                throw new Error(t('The operation completed, but the temporary folder could not be removed: {path} ({error})', { path: dir, error: String(error) }))
            }
        }
    }
}

async function publish(
    api: SftpClient,
    dir: string,
    item: string,
    target: string,
    options: CopyOptions,
    signal: AbortSignal,
): Promise<void> {
    checkAbort(signal)
    const current = await info(api, target)
    if (!current) {
        if (options.expectedDigest) {
            throw new Error(t('The destination file changed. Reload it or compare again.'))
        }
        checkAbort(signal)
        return api.rename(wire(item), wire(target))
    }
    if (!options.overwrite) {
        throw new Error(t('A remote file or folder with this name already exists'))
    }
    if (current.kind !== 'file') {
        throw new Error(t('Only regular files can be overwritten'))
    }
    // SFTP v3 RENAME requires a free target. Move the original aside and restore it on a failed commit.
    const previous = child(dir, 'previous')
    await api.rename(wire(target), wire(previous))
    try {
        if (
            (await info(api, previous))?.kind !== 'file' ||
            (options.expectedDigest && (await hashFile(api, previous, signal)) !== options.expectedDigest)
        ) {
            throw new Error(t('The destination file changed. Reload it or compare again.'))
        }
        checkAbort(signal)
        await api.rename(wire(item), wire(target))
    } catch (error) {
        try {
            await api.rename(wire(previous), wire(target))
        } catch {
            throw new Error(t('Could not restore the original file. The backup is at {path}', { path: previous }))
        }
        throw error
    }
    await api.removeFile(wire(previous))
}

export class SftpFiles implements SftpBackend {
    private opening?: Promise<SftpClient>
    private closed = false
    private writes = new Set<Promise<void>>()
    constructor(private readonly connect: () => Promise<SftpClient>) {}

    private async client(signal: AbortSignal): Promise<SftpClient> {
        checkAbort(signal)
        if (this.closed) {
            throw new Error(t('The SFTP file manager is closed'))
        }
        if (!this.opening) {
            const pending = this.connect()
                .then(api => {
                    if (this.closed) {
                        void api.close().catch(() => {})
                        throw new Error(t('The SFTP file manager is closed'))
                    }
                    let subscription: { unsubscribe(): void } | undefined
                    subscription = api.closed$?.subscribe(() => {
                        if (this.opening === pending) {
                            this.opening = undefined
                        }
                        subscription?.unsubscribe()
                    })
                    return api
                })
                .catch(error => {
                    if (this.opening === pending) {
                        this.opening = undefined
                    }
                    throw new Error(t('Could not open the SFTP subsystem: {error}', { error: error instanceof Error ? error.message : String(error) }))
                })
            this.opening = pending
        }
        const api = await untilAbort(this.opening, signal)
        checkAbort(signal)
        return api
    }

    private async stagedWrite(
        api: SftpClient,
        parent: string,
        signal: AbortSignal,
        work: (dir: string, item: string) => Promise<void>,
    ): Promise<void> {
        checkAbort(signal)
        if (this.closed) {
            throw new Error(t('The SFTP file manager is closed'))
        }
        const pending = stage(api, parent, work)
        this.writes.add(pending)
        try {
            await pending
        } finally {
            this.writes.delete(pending)
        }
    }

    async close(): Promise<void> {
        this.closed = true
        // Keep the channel alive until interrupted writes have restored the original and removed their staging files.
        await Promise.allSettled(this.writes)
        await this.opening?.then(api => api.close()).catch(() => {})
    }

    async list(path: string, signal: AbortSignal): Promise<Directory> {
        const api = await this.client(signal)
        const entries = await untilAbort(inspect(api, path), signal)
        checkAbort(signal)
        return { path, entries }
    }
    async stat(path: string, signal: AbortSignal): Promise<Entry | null> {
        return info(await this.client(signal), path)
    }
    async mkdir(path: string, signal: AbortSignal): Promise<void> {
        await (await this.client(signal)).createDirectory(wire(path))
    }
    async createFile(path: string, signal: AbortSignal): Promise<void> {
        const api = await this.client(signal)
        await withFile(api, path, WRITE | CREATE | EXCLUSIVE, async () => {})
    }
    async remove(path: string, signal: AbortSignal, removal: Removal): Promise<void> {
        await removeEntry(await this.client(signal), path, removal, signal)
    }
    async move(from: string, to: string, signal: AbortSignal): Promise<void> {
        await (await this.client(signal)).rename(wire(from), wire(to))
    }
    async permissions(path: string, mode: number, signal: AbortSignal): Promise<void> {
        await setMode(await this.client(signal), path, mode)
    }
    async digest(path: string, signal: AbortSignal): Promise<string> {
        return hashFile(await this.client(signal), path, signal)
    }

    async upload(
        source: string,
        directory: string,
        progress: Progress,
        signal: AbortSignal,
        options: CopyOptions = {},
    ): Promise<void> {
        const target = child(directory, options.name ?? basename(source))
        const api = await this.client(signal)
        const file = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
        try {
            const initial = await file.stat()
            if (!initial.isFile() || !Number.isSafeInteger(initial.size)) {
                throw new Error(t('Select a regular local file'))
            }
            await this.stagedWrite(api, directory, signal, async (dir, item) => {
                const hash = options.sourceDigest ? createHash('sha256') : null
                await withFile(api, item, WRITE | CREATE | EXCLUSIVE, async remote => {
                    const buffer = Buffer.allocUnsafe(BLOCK)
                    let sent = 0
                    progress(sent, initial.size)
                    for (;;) {
                        checkAbort(signal)
                        const { bytesRead } = await file.read(buffer, 0, BLOCK, null)
                        if (!bytesRead) {
                            break
                        }
                        sent += bytesRead
                        if (sent > initial.size) {
                            throw new Error(t('The local source file changed during upload'))
                        }
                        const chunk = buffer.subarray(0, bytesRead)
                        hash?.update(chunk)
                        await remote.writeAll(chunk)
                        progress(sent, initial.size)
                    }
                    if (sent !== initial.size || (hash && hash.digest('hex') !== options.sourceDigest)) {
                        throw new Error(t('The source file changed. Compare again.'))
                    }
                })
                await setMode(api, item, (options.mode ?? (options.preserve ? initial.mode : 0o600)) & 0o777)
                await publish(api, dir, item, target, options, signal)
            })
        } finally {
            await file.close()
        }
    }

    async download(
        source: string,
        directory: string,
        progress: Progress,
        signal: AbortSignal,
        options: CopyOptions = {},
    ): Promise<void> {
        const target = childPath('local', directory, options.name ?? posix.basename(source))
        const api = await this.client(signal)
        const existing = await localEntry(target)
        if (existing && (!options.overwrite || existing.kind !== 'file')) {
            throw new Error(t('A local file or folder with this name already exists'))
        }
        const temp = childPath('local', directory, '.tabby-sftp-' + randomUUID() + '.part')
        const file = await open(temp, 'wx', 0o600)
        try {
            try {
                const hash = options.sourceDigest ? createHash('sha256') : null
                const sourceInfo = await streamFile(
                    api,
                    source,
                    signal,
                    async (chunk, done, size) => {
                        if (chunk.length) {
                            await file.writeFile(chunk)
                            hash?.update(chunk)
                        }
                        progress(done, size)
                    },
                    options.maxBytes,
                )
                if (hash && hash.digest('hex') !== options.sourceDigest) {
                    throw new Error(t('The source file changed. Compare again.'))
                }
                if (options.preserve) {
                    if (sourceInfo.mode !== null) {
                        await file.chmod(sourceInfo.mode & 0o777)
                    }
                    if (sourceInfo.mtime !== null) {
                        await file.utimes(sourceInfo.mtime, sourceInfo.mtime)
                    }
                }
            } finally {
                await file.close()
            }
            await commitDownload(temp, target, options, signal)
        } finally {
            await unlink(temp).catch(error => {
                if (error.code !== 'ENOENT') {
                    throw error
                }
            })
        }
    }

    async duplicate(from: string, to: string, signal: AbortSignal): Promise<void> {
        const api = await this.client(signal)
        const root = await info(api, from)
        if (!root) {
            throw new Error(t('The source item no longer exists'))
        }
        // Finish inventory before creating the staging directory, even when paths alias the same tree.
        const inventory: { relative: string; item: Entry }[] = [{ relative: '', item: root }]
        for (const { relative, item } of inventory) {
            checkAbort(signal)
            if (item.kind === 'directory') {
                const path = relative ? posix.join(from, relative) : from
                if ((await info(api, path))?.kind !== 'directory') {
                    throw new Error(t('The source folder changed'))
                }
                for (const nested of await inspect(api, path)) {
                    inventory.push({ relative: posix.join(relative, nested.name), item: nested })
                }
            } else if (item.kind !== 'file') {
                throw new Error(t('SFTP copies regular files and folders. A link or special item was found: {name}', { name: item.name }))
            }
        }
        await this.stagedWrite(api, posix.dirname(to), signal, async (_dir, staged) => {
            for (const { relative, item } of inventory) {
                checkAbort(signal)
                const dest = relative ? posix.join(staged, relative) : staged
                if (item.kind === 'directory') {
                    await api.createDirectory(wire(dest))
                    continue
                }
                const src = relative ? posix.join(from, relative) : from
                await withFile(api, dest, WRITE | CREATE | EXCLUSIVE, async out => {
                    await streamFile(api, src, signal, async chunk => {
                        if (chunk.length) {
                            await out.writeAll(chunk)
                        }
                    })
                })
                if (item.mode !== null) {
                    await setMode(api, dest, item.mode & 0o777)
                }
            }
            checkAbort(signal)
            await api.rename(wire(staged), wire(to))
        })
    }
}
