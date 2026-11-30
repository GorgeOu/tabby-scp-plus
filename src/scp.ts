import { t } from './i18n'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, link, lstat, open, rename, unlink } from 'node:fs/promises'
import { basename, join, posix } from 'node:path'
import type { Readable } from 'node:stream'
import { checkAbort, type Exec, IncompleteReply, type RemoteProcess, shellQuote, withProcess } from './channel'
import { shellOutput } from './control'
import { command, hashScript, localDigest, publishNew } from './operations'
import { remoteEntry } from './files'

const ACK = Buffer.from([0])
const COMPLETE = 'SCP-PLUS-OK'
const CLEANUP_PENDING = 'SCP-PLUS-CLEANUP'
const REJECTED = 'SCP-PLUS-ERROR '
const CHUNK = 64 * 1024
class ScpEof extends Error {
    constructor() { super(t('The SCP channel closed early')) }
}
export type Progress = (bytes: number, total: number) => void
export interface CopyOptions {
    name?: string
    overwrite?: boolean
    expectedDigest?: string
    sourceDigest?: string
    preserve?: boolean
    mode?: number
    maxBytes?: number
}

/** SCP records and their following payload may share, or span, SSH packets. */
class ScpReader {
    private readonly input: AsyncIterator<Buffer>
    private rest = Buffer.alloc(0)

    constructor(stdout: Readable) { this.input = stdout[Symbol.asyncIterator]() }

    async take(max = Infinity): Promise<Buffer> {
        while (!this.rest.length) {
            const chunk = await this.input.next()
            if (chunk.done) { throw new ScpEof() }
            this.rest = chunk.value
        }
        const part = this.rest.subarray(0, max)
        this.rest = this.rest.subarray(part.length)
        return part
    }

    async line(): Promise<string> {
        const parts: Buffer[] = []
        let length = 0
        while (true) {
            const part = await this.take()
            const end = part.indexOf(10)
            const text = end < 0 ? part : part.subarray(0, end)
            length += text.length
            if (length > 8192) { throw new Error(t('The SCP response line is too long')) }
            parts.push(text)
            if (end >= 0) {
                this.rest = part.subarray(end + 1)
                return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts))
            }
        }
    }

    async record(): Promise<number> {
        const code = (await this.take(1))[0]
        if (code === 1 || code === 2) { throw new Error((await this.line()) || t('The remote SCP process returned an error')) }
        return code
    }

    async ack(): Promise<void> {
        if (await this.record() !== 0) { throw new Error(t('The remote server did not acknowledge the SCP data')) }
    }

    async completed(): Promise<void> {
        if (await this.line() !== COMPLETE) { throw new Error(t('The remote completion confirmation was not received')) }
    }
}

function checkName(name: string, localDestination = false): void {
    if (!name || name === '.' || name === '..' || name.includes('/') || /\p{Cc}/u.test(name)) {
        throw new Error(t('SCP cannot transfer this filename'))
    }
    if (localDestination && process.platform === 'win32' &&
        (/[<>:"\\|?*]|[. ]$/u.test(name) ||
            /^(con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/iu.test(name))) {
        throw new Error(t('This filename cannot be saved on Windows. Rename it on the remote server first.'))
    }
}

function errorCode(error: unknown): string | undefined {
    return (error as NodeJS.ErrnoException)?.code
}

// Only a clean EOF can make an acknowledgement ambiguous. Explicit SCP errors and stderr still fail the task.
async function readUploadReply<T>(proc: RemoteProcess, read: () => Promise<T>): Promise<T | null> {
    try {
        return await read()
    } catch (error) {
        if (!(error instanceof ScpEof) || proc.stderr()) { throw error }
        return null
    }
}

async function discardUploadStage(exec: Exec, location: string): Promise<void> {
    // The transfer signal may already be cancelled. Bound cleanup on a disconnected host.
    const cleanup = new AbortController()
    const timer = setTimeout(() => cleanup.abort(), 5000)
    try {
        await command(exec, `${location}
if [ -d "$stage" ] && [ ! -L "$stage" ]; then rm -f "$stage/$name" && rmdir "$stage"; fi`, cleanup.signal)
    } catch { /* Preserve the original transfer error. */ }
    finally { clearTimeout(timer) }
}

/** A lost acknowledgement has an independent, read-only verification path. The SCP source
 * waits for our final ACK, so proof does not depend on shell trailers or a remote hash utility. */
async function verifyUploadBytes(exec: Exec, location: string, phase: 'staged' | 'published',
    name: string, size: number, expectedHash: string, signal: AbortSignal): Promise<void> {
    const published = phase === 'published'
    const expectedStage = published ? '[ ! -e "$stage" ] && [ ! -L "$stage" ]' : '[ -d "$stage" ] && [ ! -L "$stage" ]'
    const label = published ? t('destination file') : t('staged file')
    const verify = `${location}
file="${published ? './$name' : '$stage/$name'}"
${expectedStage} && [ -f "$file" ] && [ ! -L "$file" ] ||
    { printf '\\001%s\\n' ${shellQuote(t('Could not verify the {file}', { file: label }))}; exit 1; }
exec scp -f "$file"`
    await withProcess(exec, verify, signal, async proc => {
        const reader = new ScpReader(proc.stdout)
        await proc.write(ACK)
        if (await reader.record() !== 67) { throw new Error(t('Could not verify the {file}', { file: label })) }
        const header = /^[0-7]{4} (\d+) (.+)$/u.exec(await reader.line())
        if (!header || Number(header[1]) !== size || header[2] !== name) {
            throw new Error(t('The name or size of the {file} does not match', { file: label }))
        }
        const hash = createHash('sha256')
        await proc.write(ACK)
        let left = size
        while (left > 0) {
            checkAbort(signal)
            const chunk = await reader.take(Math.min(CHUNK, left))
            hash.update(chunk)
            left -= chunk.length
        }
        await reader.ack()
        if (hash.digest('hex') !== expectedHash) { throw new Error(t('The SHA-256 digest of the {file} does not match', { file: label })) }
        try { await proc.write(ACK) } catch { checkAbort(signal) }
    })
}

export async function uploadFile(
    exec: Exec, localPath: string, remoteDirectory: string, progress: Progress, signal: AbortSignal,
    options: CopyOptions = {},
): Promise<void> {
    checkAbort(signal)
    const name = options.name ?? basename(localPath)
    checkName(name)
    if (!posix.isAbsolute(remoteDirectory)) { throw new Error(t('The remote destination folder must be an absolute path')) }
    const stage = '.tabby-scp-' + randomUUID()
    const location = `CDPATH=; cd ${shellQuote(remoteDirectory)} || exit 1
name=${shellQuote(name)}
stage=${shellQuote('./' + stage)}`
    const before = options.overwrite
        ? `if [ -L "./$name" ] || { [ -e "./$name" ] && [ ! -f "./$name" ]; }; then printf '\\001%s\\n' ${shellQuote(t('Only regular files can be overwritten'))}; exit 1; fi`
        : `if [ -e "./$name" ] || [ -L "./$name" ]; then printf '\\001%s\\n' ${shellQuote(t('A remote file or folder with this name already exists'))}; exit 1; fi`
    const receive = `${location}
${before}
umask 077
mkdir "$stage" || exit 1
printf '\\000' || { rmdir "$stage"; exit 1; }
exec scp -t ${options.preserve || options.mode !== undefined ? '-p ' : ''}"$stage"`
    const file = await open(localPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
    let ownsStage = false
    try {
        const stat = await file.stat()
        if (!stat.isFile() || !Number.isSafeInteger(stat.size)) { throw new Error(t('Select a regular file')) }
        const total = stat.size
        const time = Math.max(0, Math.floor(stat.mtimeMs / 1000))
        const mode = (options.mode ?? (options.preserve ? stat.mode : 0o600)) & 0o777
        const hash = createHash('sha256')
        let sentDigest = ''
        const accepted = await withProcess(exec, receive, signal, async proc => {
            const reader = new ScpReader(proc.stdout)
            await reader.ack() // The remote mkdir succeeded for this upload.
            ownsStage = true
            await reader.ack() // The SCP sink is ready.
            if (options.preserve) {
                await proc.write(Buffer.from(`T${time} 0 ${time} 0\n`))
                await reader.ack()
            }
            await proc.write(Buffer.from(`C${mode.toString(8).padStart(4, '0')} ${total} ${name}\n`))
            await reader.ack()
            let sent = 0
            progress(0, total)
            const buffer = Buffer.allocUnsafe(CHUNK)
            while (sent < total) {
                checkAbort(signal)
                const { bytesRead } = await file.read(buffer, 0, Math.min(CHUNK, total - sent), sent)
                if (!bytesRead) { throw new Error(t('The local file became shorter during upload')) }
                const chunk = buffer.subarray(0, bytesRead)
                hash.update(chunk)
                await proc.write(chunk)
                sent += bytesRead
                progress(sent, total)
            }
            checkAbort(signal)
            sentDigest = hash.digest('hex')
            if (options.sourceDigest && sentDigest !== options.sourceDigest) { throw new Error(t('The source file changed. Compare again.')) }
            await proc.write(ACK)
            const reply = await readUploadReply(proc, () => reader.record())
            if (reply !== null && reply !== 0) { throw new Error(t('The remote server did not acknowledge the SCP data')) }
            // The sink has already closed the file before its ACK. No shell trailer is needed on this channel.
            if (reply === 0) {
                try { await proc.end() } catch { checkAbort(signal) }
            }
            return reply === 0
        })
        checkAbort(signal)
        if (!accepted) {
            const item = await remoteEntry(exec, posix.join(remoteDirectory, stage, name), signal)
            if (item?.kind !== 'file' || item.size !== total ||
                ((options.preserve || options.mode !== undefined) && item.mode !== mode) ||
                (options.preserve && item.mtime !== time)) {
                throw new Error(t('The remote server did not confirm receipt and the staged file failed verification'))
            }
            await verifyUploadBytes(exec, location, 'staged', name, total, sentDigest, signal)
        }
        const verifyTarget = options.expectedDigest ? `[ ! -L "./$name" ] && [ -f "./$name" ] &&
    [ "$(digest "./$name")" = ${shellQuote(options.expectedDigest)} ] ||
    reject ${shellQuote(t('The destination file changed. Reload it or compare again.'))}` : ''
        const publish = options.overwrite
            ? `[ ! -L "./$name" ] && { [ ! -e "./$name" ] || [ -f "./$name" ]; } && mv -f "$stage/$name" .`
            : 'publish_new "$stage/$name" "./$name"'
        const commit = `${location}
reject() { printf '%s%s\\n' '${REJECTED}' "$1"; exit 0; }
[ -d "$stage" ] && [ ! -L "$stage" ] && [ -f "$stage/$name" ] && [ ! -L "$stage/$name" ] ||
    reject ${shellQuote(t('The staged file changed'))}
${options.expectedDigest ? hashScript() : ''}
${verifyTarget}
${publishNew()}
${publish} || reject ${shellQuote(t('Could not move the staged file to the destination name'))}
if rm -f "$stage/$name" && rmdir "$stage"; then printf '%s\\n' '${COMPLETE}'
else printf '%s\\n' '${CLEANUP_PENDING}'; fi`
        let result: string | undefined
        try {
            const reply = (await shellOutput(exec, commit, signal)).toString('utf8').trimEnd()
            if (reply.startsWith(REJECTED)) { throw new Error(reply.slice(REJECTED.length)) }
            if (reply !== COMPLETE && reply !== CLEANUP_PENDING) { throw new IncompleteReply(t('The remote completion confirmation was not received')) }
            result = reply
        } catch (error) {
            checkAbort(signal)
            if (!(error instanceof IncompleteReply)) { throw error }
            await verifyUploadBytes(exec, location, 'published', name, total, sentDigest, signal)
        }
        ownsStage = result === CLEANUP_PENDING
    } finally {
        try { await file.close() }
        finally { if (ownsStage) { await discardUploadStage(exec, location) } }
    }
}

async function publishDownload(temp: string, destination: string): Promise<void> {
    try {
        try {
            await link(temp, destination)
        } catch (error) {
            if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(errorCode(error) ?? '')) { throw error }
            // Filesystems such as FAT cannot hard-link. The exclusive copy still preserves existing files.
            await copyFile(temp, destination, constants.COPYFILE_EXCL)
        }
    } catch (error) {
        if (errorCode(error) === 'EEXIST') { throw new Error(t('A local file or folder with this name already exists')) }
        throw error
    }
}

export async function commitDownload(temp: string, destination: string, options: CopyOptions, signal: AbortSignal): Promise<void> {
    checkAbort(signal)
    if (options.overwrite) {
        const current = await lstat(destination).catch(err => {
            if (errorCode(err) === 'ENOENT') { return null }
            throw err
        })
        if (current && !current.isFile()) { throw new Error(t('Only regular files can be overwritten')) }
        if (options.expectedDigest && (!current || await localDigest(destination, signal) !== options.expectedDigest)) {
            throw new Error(t('The destination file changed. Reload it or compare again.'))
        }
        checkAbort(signal)
        await rename(temp, destination)
    } else { await publishDownload(temp, destination) }
}

export async function downloadFile(
    exec: Exec, remotePath: string, localDirectory: string, progress: Progress, signal: AbortSignal,
    options: CopyOptions = {},
): Promise<void> {
    checkAbort(signal)
    if (!posix.isAbsolute(remotePath)) { throw new Error(t('The remote file must have an absolute path')) }
    const name = posix.basename(remotePath)
    checkName(name)
    const targetName = options.name ?? name
    checkName(targetName, true)
    const destination = join(localDirectory, targetName)
    try {
        const existing = await lstat(destination)
        if (!options.overwrite) { throw new Error(t('A local file or folder with this name already exists')) }
        if (!existing.isFile()) { throw new Error(t('Only regular files can be overwritten')) }
    } catch (error) {
        if (errorCode(error) !== 'ENOENT') { throw error }
    }
    const command = `p=${shellQuote(remotePath)}
if [ -L "$p" ] || [ ! -f "$p" ]; then printf '\\001%s\\n' ${shellQuote(t('Select a regular remote file'))}; exit 1; fi
scp -f ${options.preserve ? '-p ' : ''}"$p" && printf '%s\\n' '${COMPLETE}'`
    const temp = join(localDirectory, '.tabby-scp-' + randomUUID() + '.part')
    const file = await open(temp, 'wx', 0o600)
    try {
        try {
            await withProcess(exec, command, signal, async proc => {
                const reader = new ScpReader(proc.stdout)
                await proc.write(ACK)
                let code = await reader.record()
                let mtime: number | undefined
                if (code === 84) {
                    const time = /^(\d+) \d+ \d+ \d+$/u.exec(await reader.line())
                    if (!time || !Number.isSafeInteger(Number(time[1]))) { throw new Error(t('Invalid SCP timestamp record')) }
                    mtime = Number(time[1])
                    await proc.write(ACK)
                    code = await reader.record()
                }
                if (code !== 67) { throw new Error(t('Only regular files can be downloaded')) }
                const header = /^([0-7]{4}) ([0-9]+) (.+)$/u.exec(await reader.line())
                if (!header || header[3] !== name) { throw new Error(t('The remote filename does not match the selected file')) }
                const total = Number(header[2])
                if (!Number.isSafeInteger(total)) { throw new Error(t('Invalid remote file size')) }
                if (options.maxBytes !== undefined && total > options.maxBytes) { throw new Error(t('The file exceeds the editor size limit')) }
                let received = 0
                const hash = options.sourceDigest ? createHash('sha256') : null
                progress(0, total)
                await proc.write(ACK)
                while (received < total) {
                    checkAbort(signal)
                    const chunk = await reader.take(Math.min(CHUNK, total - received))
                    await file.writeFile(chunk)
                    hash?.update(chunk)
                    received += chunk.length
                    progress(received, total)
                }
                if (hash && hash.digest('hex') !== options.sourceDigest) { throw new Error(t('The source file changed. Compare again.')) }
                await reader.ack()
                await proc.write(ACK)
                await reader.completed()
                if (options.preserve) {
                    await file.chmod(parseInt(header[1], 8) & 0o777)
                    if (mtime !== undefined) { await file.utimes(mtime, mtime) }
                }
            })
        } finally {
            await file.close()
        }
        await commitDownload(temp, destination, options, signal)
    } finally {
        await unlink(temp).catch(error => { if (errorCode(error) !== 'ENOENT') { throw error } })
    }
}
