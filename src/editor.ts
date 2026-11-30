import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkAbort } from './channel'
import type { Endpoint } from './operations'
import { downloadFile, uploadFile } from './backend'

export const EDIT_LIMIT = 2 * 1024 * 1024
export interface TextDocument {
    absolute: string
    text: string
    digest: string
    bom: boolean
    eol: string
    mode: number | null
}

async function scratch<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), 'tabby-scp-edit-'))
    try {
        return await fn(dir)
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
}

async function readBounded(absolute: string): Promise<Buffer> {
    const file = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
    try {
        const info = await file.stat()
        if (!info.isFile() || info.size > EDIT_LIMIT) {
            throw new Error('编辑器支持 2 MiB 以内的普通文本文件')
        }
        const bytes = Buffer.alloc(info.size + 1)
        let count = 0
        while (count < bytes.length) {
            const { bytesRead } = await file.read(bytes, count, bytes.length - count, count)
            if (!bytesRead) {
                break
            }
            count += bytesRead
        }
        if (count !== info.size) {
            throw new Error('读取期间文件发生变化，请重新打开')
        }
        return bytes.subarray(0, count)
    } finally {
        await file.close()
    }
}

export async function openText(endpoint: Endpoint, absolute: string, signal: AbortSignal): Promise<TextDocument> {
    const entry = await endpoint.stat(absolute, signal)
    if (entry?.kind !== 'file' || (entry.size ?? 0) > EDIT_LIMIT) {
        throw new Error('编辑器支持 2 MiB 以内的普通文本文件')
    }
    const bytes =
        endpoint.side === 'local'
            ? await readBounded(absolute)
            : await scratch(async dir => {
                  await downloadFile(endpoint.backend, absolute, dir, () => {}, signal, {
                      name: 'content',
                      maxBytes: EDIT_LIMIT,
                  })
                  return readBounded(join(dir, 'content'))
              })
    checkAbort(signal)
    if (bytes.includes(0)) {
        throw new Error('二进制文件不能作为文本编辑')
    }
    let text: string
    try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
        throw new Error('文件不是有效的 UTF-8 文本')
    }
    const eol = text.includes('\r\n') ? '\r\n' : '\n'
    return {
        absolute,
        text: text.replace(/\r\n/g, '\n'),
        bom: bytes.subarray(0, 3).equals(Buffer.from([239, 187, 191])),
        eol,
        digest: createHash('sha256').update(bytes).digest('hex'),
        mode: entry.mode,
    }
}

export async function saveText(
    endpoint: Endpoint,
    doc: TextDocument,
    text: string,
    signal: AbortSignal,
): Promise<TextDocument> {
    const bytes = Buffer.from((doc.bom ? '\uFEFF' : '') + text.replace(/\r\n/g, '\n').replace(/\n/g, doc.eol))
    if (bytes.length > EDIT_LIMIT) {
        throw new Error('编辑后的文本超过 2 MiB')
    }
    if (bytes.includes(0)) {
        throw new Error('文本包含空字符')
    }
    const current = await endpoint.stat(doc.absolute, signal)
    if (current?.kind !== 'file' || (await endpoint.digest(doc.absolute, signal)) !== doc.digest) {
        throw new Error('文件已在其他位置修改，请重新加载。当前编辑内容仍保留在窗口中。')
    }
    if (endpoint.side === 'remote') {
        await scratch(async dir => {
            const temp = join(dir, 'content')
            await writeFile(temp, bytes, { mode: 0o600, flag: 'wx' })
            await uploadFile(endpoint.backend, temp, endpoint.paths.dirname(doc.absolute), () => {}, signal, {
                name: endpoint.paths.basename(doc.absolute),
                overwrite: true,
                expectedDigest: doc.digest,
                mode: current.mode ?? 0o600,
            })
        })
    } else {
        const temp = join(endpoint.paths.dirname(doc.absolute), '.tabby-edit-' + randomUUID())
        const file = await open(temp, 'wx', 0o600)
        try {
            try {
                await file.writeFile(bytes)
                await file.chmod((current.mode ?? 0o600) & 0o777)
            } finally {
                await file.close()
            }
            if ((await endpoint.digest(doc.absolute, signal)) !== doc.digest) {
                throw new Error('保存前文件已变化，请重新加载')
            }
            checkAbort(signal)
            await rename(temp, doc.absolute)
        } finally {
            await rm(temp, { force: true })
        }
    }
    return { ...doc, text, digest: createHash('sha256').update(bytes).digest('hex'), mode: current.mode }
}
