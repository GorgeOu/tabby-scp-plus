import { t, type MessageKey } from './i18n'
import { checkAbort } from './channel'
import type { Entry } from './files'
import { Endpoint } from './operations'
import { type CopyOptions } from './scp'
import { downloadFile, uploadFile, type Backend } from './backend'

export type Direction = 'upload' | 'download'
export type Policy = 'error' | 'skip' | 'replace' | 'keepBoth'
export type ReportProgress = (bytes: number, total: number, relative?: string) => void
export interface Result {
    files: number
    skipped: number
    directories: number
}
export interface Request {
    name: string
    direction: Direction
    source: string
    destination: string
    policy?: Policy
    preserve?: boolean
    label?: MessageKey
    execute?: (progress: ReportProgress, signal: AbortSignal) => Promise<Result>
}

export function relativePath(endpoint: Endpoint, root: string, relative: string): string {
    return relative.split('/').reduce((dir, name) => endpoint.child(dir, name), root)
}

/** Take the complete source inventory before making any destination changes. Includes empty and hidden directories. */
export async function scanTree(endpoint: Endpoint, root: string, signal: AbortSignal): Promise<Map<string, Entry>> {
    const tree = new Map<string, Entry>()
    const pending = ['']
    while (pending.length) {
        checkAbort(signal)
        const relative = pending.pop()
        if (relative === undefined) {
            break
        }
        const dir = await endpoint.descend(root, relative ? relative.split('/') : [], false, signal)
        for (const entry of (await endpoint.list(dir, signal)).entries) {
            const key = relative ? relative + '/' + entry.name : entry.name
            tree.set(key, entry)
            if (entry.kind === 'directory') {
                pending.push(key)
            }
        }
    }
    return tree
}

async function unusedName(
    endpoint: Endpoint,
    dir: string,
    name: string,
    directory: boolean,
    signal: AbortSignal,
): Promise<string> {
    const extension = directory ? '' : endpoint.paths.extname(name)
    const stem = extension ? name.slice(0, -extension.length) : name
    const entries = new Set((await endpoint.list(dir, signal)).entries.map(entry => entry.name))
    for (let n = 1; ; n++) {
        const candidate = `${stem} (${n})${extension}`
        if (!entries.has(candidate) && !(await endpoint.stat(endpoint.child(dir, candidate), signal))) {
            return candidate
        }
    }
}

export async function transferItem(
    backend: Backend,
    request: Request,
    progress: ReportProgress,
    signal: AbortSignal,
): Promise<Result> {
    const upload = request.direction === 'upload'
    const source = new Endpoint(upload ? 'local' : 'remote', backend)
    const dest = new Endpoint(upload ? 'remote' : 'local', backend)
    const policy = request.policy ?? 'error'
    const root = await source.stat(request.source, signal)
    if (!root || (root.kind !== 'file' && root.kind !== 'directory')) {
        throw new Error(t('Select a regular file or folder'))
    }
    await dest.descend(request.destination, [], false, signal)
    const nodes = root.kind === 'directory' ? await scanTree(source, request.source, signal) : new Map<string, Entry>()
    const result: Result = { files: 0, skipped: 0, directories: 0 }
    let total = root.kind === 'file' ? (root.size ?? 0) : 0
    for (const entry of nodes.values()) {
        if (entry.kind === 'file') {
            total += entry.size ?? 0
        }
    }
    let bytes = 0
    const destinations = new Map<string, string>()
    const blocked = new Set<string>()
    for (const [relative, entry] of [['', root] as const, ...nodes]) {
        checkAbort(signal)
        const segments = relative ? relative.split('/') : []
        const parentKey = segments.slice(0, -1).join('/')
        if ((relative && blocked.has(parentKey)) || entry.kind === 'link' || entry.kind === 'other') {
            blocked.add(relative)
            result.skipped++
            continue
        }
        const parent = relative ? destinations.get(parentKey) : request.destination
        if (!parent) {
            throw new Error(t('Could not find the destination parent folder: {path}', { path: parentKey }))
        }
        const targetParts = dest.paths.relative(request.destination, parent)
        await dest.descend(request.destination, targetParts ? targetParts.split(dest.paths.sep) : [], false, signal)
        let name = relative ? entry.name : request.name
        let target = dest.child(parent, name)
        let existing = await dest.stat(target, signal)
        if (existing && policy === 'keepBoth') {
            name = await unusedName(dest, parent, name, entry.kind === 'directory', signal)
            target = dest.child(parent, name)
            existing = null
        }
        if (entry.kind === 'directory' && (!existing || existing.kind === 'directory')) {
            if (!existing) {
                await dest.mkdir(target, signal)
                result.directories++
            }
            destinations.set(relative, target)
            continue
        }
        if (existing && policy === 'skip') {
            blocked.add(relative)
            result.skipped++
            total -= entry.kind === 'file' ? (entry.size ?? 0) : 0
            continue
        }
        if (entry.kind !== 'file' || (existing && (existing.kind !== 'file' || policy !== 'replace'))) {
            throw new Error(t('The destination name already exists or the type differs: {path}', { path: target }))
        }
        if (relative) {
            await source.descend(request.source, segments.slice(0, -1), false, signal)
        }
        const src = relative ? relativePath(source, request.source, relative) : request.source
        const options: CopyOptions = { name, overwrite: !!existing, preserve: request.preserve ?? true }
        let fileSize = 0
        await (upload ? uploadFile : downloadFile)(
            backend,
            src,
            parent,
            (done, size) => {
                fileSize = size
                progress(bytes + done, total - (entry.size ?? 0) + size, relative || name)
            },
            signal,
            options,
        )
        bytes += fileSize
        total += fileSize - (entry.size ?? 0)
        result.files++
    }
    progress(bytes, bytes)
    return result
}
