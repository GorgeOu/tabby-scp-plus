import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, link, lstat, open, rename, unlink } from 'node:fs/promises'
import { basename, join, posix } from 'node:path'
import type { Readable } from 'node:stream'
import { checkAbort, type Exec, shellQuote, withProcess } from './channel'
import { hashScript, localDigest, publishNew } from './operations'

const ACK = Buffer.from([0])
const COMPLETE = 'SCP-PLUS-OK'
const CHUNK = 64 * 1024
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
            if (chunk.done) { throw new Error('SCP 通道提前关闭') }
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
            if (length > 8192) { throw new Error('SCP 响应行过长') }
            parts.push(text)
            if (end >= 0) {
                this.rest = part.subarray(end + 1)
                return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts))
            }
        }
    }

    async record(): Promise<number> {
        const code = (await this.take(1))[0]
        if (code === 1 || code === 2) { throw new Error((await this.line()) || '远端 SCP 返回错误') }
        return code
    }

    async ack(): Promise<void> {
        if (await this.record() !== 0) { throw new Error('远端没有确认 SCP 数据') }
    }

    async completed(): Promise<void> {
        if (await this.line() !== COMPLETE) { throw new Error('未收到远端完成确认') }
    }
}

function checkName(name: string, localDestination = false): void {
    if (!name || name === '.' || name === '..' || name.includes('/') || /\p{Cc}/u.test(name)) {
        throw new Error('SCP 无法传输这个文件名')
    }
    if (localDestination && process.platform === 'win32' &&
        (/[<>:"\\|?*]|[. ]$/u.test(name) ||
            /^(con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/iu.test(name))) {
        throw new Error('此文件名无法保存到 Windows，请先在远程端重命名')
    }
}

function errorCode(error: unknown): string | undefined {
    return (error as NodeJS.ErrnoException)?.code
}

export async function uploadFile(
    exec: Exec, localPath: string, remoteDirectory: string, progress: Progress, signal: AbortSignal,
    options: CopyOptions = {},
): Promise<void> {
    checkAbort(signal)
    const name = options.name ?? basename(localPath)
    checkName(name)
    if (!posix.isAbsolute(remoteDirectory)) { throw new Error('远程目标目录必须是绝对路径') }
    // Receive in a private directory. Linking into "." atomically refuses every existing name,
    // including a directory or a dangling symlink created after the initial check.
    const before = options.overwrite
        ? `if [ -L "./$name" ] || { [ -e "./$name" ] && [ ! -f "./$name" ]; }; then printf '\\001%s\\n' '只能覆盖普通文件'; exit 1; fi`
        : `if [ -e "./$name" ] || [ -L "./$name" ]; then printf '\\001%s\\n' '远程已存在同名文件或目录'; exit 1; fi`
    const verify = options.expectedDigest ? `${hashScript}
[ ! -L "./$name" ] && [ -f "./$name" ] && [ "$(digest "./$name")" = ${shellQuote(options.expectedDigest)} ] ||
    { echo '目标文件已变化，请重新加载或比较' >&2; exit 1; }` : ''
    const publish = options.overwrite
        ? `[ ! -L "./$name" ] && { [ ! -e "./$name" ] || [ -f "./$name" ]; } && mv -f "$stage/$name" .`
        : 'publish_new "$stage/$name" "./$name"'
    const command = `CDPATH=; cd ${shellQuote(remoteDirectory)} || exit 1
name=${shellQuote(name)}
${publishNew}
${before}
umask 077
stage=$(mktemp -d ./.tabby-scp.XXXXXXXX) || exit 1
cleanup() { rm -f "$stage/$name" && rmdir "$stage"; }
trap cleanup 0
trap 'exit 1' HUP INT TERM
scp -t ${options.preserve || options.mode !== undefined ? '-p ' : ''}"$stage" || exit 1
${verify}
${publish} && cleanup && trap - 0 && printf '%s\\n' '${COMPLETE}'`
    const file = await open(localPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
    try {
        const stat = await file.stat()
        if (!stat.isFile() || !Number.isSafeInteger(stat.size)) { throw new Error('请选择一个普通文件') }
        const total = stat.size
        await withProcess(exec, command, signal, async proc => {
            const reader = new ScpReader(proc.stdout)
            await reader.ack()
            if (options.preserve) {
                const time = Math.max(0, Math.floor(stat.mtimeMs / 1000))
                await proc.write(Buffer.from(`T${time} 0 ${time} 0\n`))
                await reader.ack()
            }
            const mode = (options.mode ?? (options.preserve ? stat.mode : 0o600)) & 0o777
            await proc.write(Buffer.from(`C${mode.toString(8).padStart(4, '0')} ${total} ${name}\n`))
            await reader.ack()
            let sent = 0
            progress(0, total)
            const buffer = Buffer.allocUnsafe(CHUNK)
            const hash = options.sourceDigest ? createHash('sha256') : null
            while (sent < total) {
                checkAbort(signal)
                const { bytesRead } = await file.read(buffer, 0, Math.min(CHUNK, total - sent), sent)
                if (!bytesRead) { throw new Error('本地文件在上传期间变短了') }
                const chunk = buffer.subarray(0, bytesRead)
                hash?.update(chunk)
                await proc.write(chunk)
                sent += bytesRead
                progress(sent, total)
            }
            checkAbort(signal)
            if (hash && hash.digest('hex') !== options.sourceDigest) { throw new Error('源文件已经变化，请重新比较') }
            await proc.write(ACK)
            await reader.ack()
            await proc.end()
            await reader.completed()
        })
    } finally {
        await file.close()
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
        if (errorCode(error) === 'EEXIST') { throw new Error('本地已存在同名文件或目录') }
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
        if (current && !current.isFile()) { throw new Error('只能覆盖普通文件') }
        if (options.expectedDigest && (!current || await localDigest(destination, signal) !== options.expectedDigest)) {
            throw new Error('目标文件已变化，请重新加载或比较')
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
    if (!posix.isAbsolute(remotePath)) { throw new Error('远程文件必须是绝对路径') }
    const name = posix.basename(remotePath)
    checkName(name)
    const targetName = options.name ?? name
    checkName(targetName, true)
    const destination = join(localDirectory, targetName)
    try {
        const existing = await lstat(destination)
        if (!options.overwrite) { throw new Error('本地已存在同名文件或目录') }
        if (!existing.isFile()) { throw new Error('只能覆盖普通文件') }
    } catch (error) {
        if (errorCode(error) !== 'ENOENT') { throw error }
    }
    const command = `p=${shellQuote(remotePath)}
if [ -L "$p" ] || [ ! -f "$p" ]; then printf '\\001%s\\n' '请选择一个远程普通文件'; exit 1; fi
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
                    if (!time || !Number.isSafeInteger(Number(time[1]))) { throw new Error('无效的 SCP 时间记录') }
                    mtime = Number(time[1])
                    await proc.write(ACK)
                    code = await reader.record()
                }
                if (code !== 67) { throw new Error('仅支持下载普通文件记录') }
                const header = /^([0-7]{4}) ([0-9]+) (.+)$/u.exec(await reader.line())
                if (!header || header[3] !== name) { throw new Error('远端文件名与所选文件不一致') }
                const total = Number(header[2])
                if (!Number.isSafeInteger(total)) { throw new Error('远端文件大小无效') }
                if (options.maxBytes !== undefined && total > options.maxBytes) { throw new Error('文件超过编辑器大小限制') }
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
                if (hash && hash.digest('hex') !== options.sourceDigest) { throw new Error('源文件已经变化，请重新比较') }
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
