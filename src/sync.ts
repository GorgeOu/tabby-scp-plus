import { checkAbort } from './channel'
import type { Entry, Side } from './files'
import { Endpoint } from './operations'
import { downloadFile, uploadFile, type Backend } from './backend'
import { type Direction, type Request, type Result, relativePath, scanTree } from './transfer'

export type SyncMode = Direction | 'both'
export type SyncAction = Direction | 'removeLocal' | 'removeRemote' | 'choose' | 'blocked'
export interface Difference {
    relative: string
    local: Entry | null
    remote: Entry | null
    localHash?: string
    remoteHash?: string
    action: SyncAction
    reason: string
    selected: boolean
    choice?: Direction
}
export interface Comparison {
    localRoot: string
    remoteRoot: string
    rows: Difference[]
}

export async function compareDirectories(
    backend: Backend,
    localRoot: string,
    remoteRoot: string,
    mode: SyncMode,
    mirror: boolean,
    signal: AbortSignal,
    scanned: (relative: string) => void = () => {},
): Promise<Comparison> {
    const local = new Endpoint('local', backend),
        remote = new Endpoint('remote', backend)
    const [left, right] = await Promise.all([scanTree(local, localRoot, signal), scanTree(remote, remoteRoot, signal)])
    const names = [...new Set([...left.keys(), ...right.keys()])].sort()
    const rows: Difference[] = [],
        blocked = new Set<string>()
    for (const relative of names) {
        checkAbort(signal)
        const parent = relative.slice(0, Math.max(0, relative.lastIndexOf('/')))
        if (blocked.has(parent)) {
            blocked.add(relative)
            continue
        }
        const a = left.get(relative) ?? null,
            b = right.get(relative) ?? null
        const row: Difference = { relative, local: a, remote: b, action: 'blocked', reason: '', selected: false }
        scanned(relative)
        if ((a && b && a.kind !== b.kind) || [a, b].some(e => e?.kind === 'link' || e?.kind === 'other')) {
            row.reason = '类型冲突、符号链接或特殊文件'
            blocked.add(relative)
            rows.push(row)
            continue
        }
        if (a?.kind === 'directory' && b?.kind === 'directory') {
            continue
        }
        if (!a || !b) {
            const send: Direction = a ? 'upload' : 'download'
            if (mode === send || mode === 'both') {
                row.action = send
                row.reason = a ? '仅本地存在' : '仅远程存在'
            } else if (mirror) {
                row.action = a ? 'removeLocal' : 'removeRemote'
                row.reason = '镜像目标端多余条目'
            } else {
                continue
            }
        }
        const [lh, rh] = await Promise.all([
            a?.kind === 'file' ? local.digest(relativePath(local, localRoot, relative), signal) : undefined,
            b?.kind === 'file' ? remote.digest(relativePath(remote, remoteRoot, relative), signal) : undefined,
        ])
        row.localHash = lh
        row.remoteHash = rh
        if (a && b) {
            if (lh === rh) {
                continue
            }
            row.reason = '文件内容不同'
            if (mode !== 'both') {
                row.action = mode
            } else if (a.mtime !== null && b.mtime !== null && a.mtime !== b.mtime) {
                row.action = a.mtime > b.mtime ? 'upload' : 'download'
                row.reason = a.mtime > b.mtime ? '本地版本较新' : '远程版本较新'
            } else {
                row.action = 'choose'
                row.reason = '无法按时间判定，请选择方向'
            }
        }
        row.selected = row.action !== 'choose'
        rows.push(row)
    }
    return { localRoot, remoteRoot, rows }
}

async function inspectPath(
    endpoint: Endpoint,
    root: string,
    relative: string,
    signal: AbortSignal,
): Promise<Entry | null> {
    let abs = root
    const parts = relative.split('/')
    for (let i = 0; i < parts.length; i++) {
        if ((await endpoint.stat(abs, signal))?.kind !== 'directory') {
            throw new Error('父目录已变化：' + abs)
        }
        abs = endpoint.child(abs, parts[i])
        const entry = await endpoint.stat(abs, signal)
        if (!entry || i === parts.length - 1) {
            return entry
        }
    }
    return null
}

async function verify(endpoint: Endpoint, root: string, row: Difference, signal: AbortSignal): Promise<void> {
    const original = row[endpoint.side]
    const current = await inspectPath(endpoint, root, row.relative, signal)
    if (original?.kind !== current?.kind) {
        throw new Error('预览后条目已变化，请重新比较：' + row.relative)
    }
    const digest = endpoint.side === 'local' ? row.localHash : row.remoteHash
    if (
        current?.kind === 'file' &&
        (original?.size !== current.size ||
            original?.mtime !== current.mtime ||
            !digest ||
            (await endpoint.digest(relativePath(endpoint, root, row.relative), signal)) !== digest)
    ) {
        throw new Error('预览后文件已变化，请重新比较：' + row.relative)
    }
}

export function syncRequests(backend: Backend, plan: Comparison): Request[] {
    const local = new Endpoint('local', backend),
        remote = new Endpoint('remote', backend)
    const selected = plan.rows.filter(
        row => row.selected && row.action !== 'blocked' && (row.action !== 'choose' || row.choice),
    )
    // Parent directories first; mirror removal only removes empty directories, deepest first.
    const rank = (row: Difference) =>
        row.action.startsWith('remove') ? 2 : (row.local ?? row.remote)?.kind === 'directory' ? 0 : 1
    const depth = (row: Difference) => row.relative.split('/').length
    selected.sort((a, b) => rank(a) - rank(b) || (rank(a) === 2 ? depth(b) - depth(a) : depth(a) - depth(b)))
    return selected.map(original => {
        const row = { ...original }
        const action = row.choice ?? row.action
        const side: Side = action === 'upload' || action === 'removeRemote' ? 'remote' : 'local'
        const direction: Direction = side === 'remote' ? 'upload' : 'download'
        const target = side === 'remote' ? remote : local,
            source = side === 'remote' ? local : remote
        const targetRoot = side === 'remote' ? plan.remoteRoot : plan.localRoot
        const sourceRoot = side === 'remote' ? plan.localRoot : plan.remoteRoot
        const src = relativePath(source, sourceRoot, row.relative),
            dest = relativePath(target, targetRoot, row.relative)
        const removing = action === 'removeRemote' || action === 'removeLocal'
        return {
            name: row.relative,
            direction,
            source: src,
            destination: target.paths.dirname(dest),
            label: removing ? '同步删除' : direction === 'upload' ? '同步上传' : '同步下载',
            execute: async (progress, signal): Promise<Result> => {
                await Promise.all([
                    verify(local, plan.localRoot, row, signal),
                    verify(remote, plan.remoteRoot, row, signal),
                ])
                checkAbort(signal)
                if (removing) {
                    const directory = row[side]?.kind === 'directory'
                    await target.remove(dest, signal, directory ? 'empty' : 'leaf')
                    return { files: directory ? 0 : 1, directories: directory ? 1 : 0, skipped: 0 }
                }
                const parent = await target.descend(targetRoot, row.relative.split('/').slice(0, -1), true, signal)
                if (row[source.side]?.kind === 'directory') {
                    await target.mkdir(dest, signal)
                    return { files: 0, directories: 1, skipped: 0 }
                }
                await (direction === 'upload' ? uploadFile : downloadFile)(backend, src, parent, progress, signal, {
                    preserve: true,
                    overwrite: !!row[side],
                    expectedDigest: side === 'remote' ? row.remoteHash : row.localHash,
                    sourceDigest: side === 'remote' ? row.localHash : row.remoteHash,
                })
                return { files: 1, directories: 0, skipped: 0 }
            },
        }
    })
}
