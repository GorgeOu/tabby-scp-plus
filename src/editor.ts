import { t } from './i18n'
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
            throw new Error(t('The editor supports regular text files up to 2 MiB'))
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
            throw new Error(t('The file changed while being read. Open it again.'))
        }
        return bytes.subarray(0, count)
    } finally {
        await file.close()
    }
}

export async function openText(endpoint: Endpoint, absolute: string, signal: AbortSignal): Promise<TextDocument> {
    const entry = await endpoint.stat(absolute, signal)
    if (entry?.kind !== 'file' || (entry.size ?? 0) > EDIT_LIMIT) {
        throw new Error(t('The editor supports regular text files up to 2 MiB'))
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
        throw new Error(t('Binary files cannot be edited as text'))
    }
    let text: string
    try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
        throw new Error(t('The file is not valid UTF-8 text'))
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
        throw new Error(t('The edited text exceeds 2 MiB'))
    }
    if (bytes.includes(0)) {
        throw new Error(t('The text contains a null character'))
    }
    const current = await endpoint.stat(doc.absolute, signal)
    if (current?.kind !== 'file' || (await endpoint.digest(doc.absolute, signal)) !== doc.digest) {
        throw new Error(t('The file was modified elsewhere. Your edits are still in the editor. Reload to read the current version.'))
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
                throw new Error(t('The file changed before saving. Reload it.'))
            }
            checkAbort(signal)
            await rename(temp, doc.absolute)
        } finally {
            await rm(temp, { force: true })
        }
    }
    return { ...doc, text, digest: createHash('sha256').update(bytes).digest('hex'), mode: current.mode }
}
