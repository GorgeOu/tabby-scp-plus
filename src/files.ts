import { lstat, readdir } from 'node:fs/promises'
import * as path from 'node:path'
import { checkAbort, type Exec, shellQuote, withProcess } from './channel'

export type Side = 'local' | 'remote'
export type EntryKind = 'directory' | 'file' | 'link' | 'other'
export interface Entry {
    name: string
    kind: EntryKind
    size: number | null
    mtime: number | null // whole Unix seconds, also available on BusyBox
    mode: number | null
}
export interface Directory { path: string; entries: Entry[] }
export const pathsFor = (side: Side) => side === 'local' ? path : path.posix
export const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

export function homePath(value: string): boolean {
    return value === '~' || value.startsWith('~/')
}

/** Keep the SFTP login directory distinct from the server's absolute root. */
export function resolveRemote(base: string, target: string): string {
    if (homePath(target)) { return '~' + path.posix.resolve('/', target.slice(2)).replace(/^\/$/u, '') }
    if (path.posix.isAbsolute(target) || !homePath(base)) { return path.posix.resolve(base || '/', target) }
    return '~' + path.posix.resolve('/', base.slice(2), target).replace(/^\/$/u, '')
}

export function childPath(side: Side, parent: string, name: string): string {
    const paths = pathsFor(side)
    if ((!paths.isAbsolute(parent) && !(side === 'remote' && homePath(parent))) ||
        !name || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) {
        throw new Error('请输入单个文件名或文件夹名')
    }
    if (side === 'local' && process.platform === 'win32' && (/[<>:"\\|?*]|[. ]$/u.test(name) || /\p{Cc}/u.test(name) ||
        /^(con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/iu.test(name))) {
        throw new Error('此名称无法保存到 Windows')
    }
    return paths.join(parent, name)
}

export function decodeName(bytes: string): string {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(bytes, 'latin1'))
}

function sorted(entries: Entry[]): Entry[] {
    return entries.sort((a, b) =>
        Number(b.kind === 'directory') - Number(a.kind === 'directory') || collator.compare(a.name, b.name))
}

export async function localEntry(absolute: string): Promise<Entry | null> {
    try {
        const info = await lstat(absolute)
        const kind = info.isDirectory() ? 'directory' : info.isFile() ? 'file' : info.isSymbolicLink() ? 'link' : 'other'
        return { name: path.basename(absolute), kind, size: info.size, mtime: Math.floor(info.mtimeMs / 1000), mode: info.mode & 0o7777 }
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') { return null }
        throw e
    }
}

export async function listLocal(dir: string, signal?: AbortSignal): Promise<Directory> {
    const names = await readdir(dir, { encoding: 'latin1' })
    const entries: Entry[] = []
    for (let i = 0; i < names.length; i += 32) {
        if (signal) { checkAbort(signal) }
        const batch = await Promise.all(names.slice(i, i + 32).map(async raw => {
            let name: string
            try { name = decodeName(raw) } catch { return null }
            return localEntry(path.join(dir, name))
        }))
        for (const item of batch) { if (item) { entries.push(item) } }
    }
    return { path: dir, entries: sorted(entries) }
}

// The same record format serves listings and single-path lookups. Names never pass through stat output.
const describe = `describe() {
    if [ -L "$1" ]; then k=l; elif [ -d "$1" ]; then k=d; elif [ -f "$1" ]; then k=f
    elif [ -e "$1" ]; then k=o; else return; fi
    case "$fmt" in
        g) info=$(stat -c '%s %Y %a' "$1" 2>/dev/null) ;;
        b) info=$(stat -f '%z %m %Lp' "$1" 2>/dev/null) ;;
        *) info='' ;;
    esac
    printf '%s%s\\000%s\\000' "$k" "$2" "$info"
}
if stat -c %s . >/dev/null 2>&1; then fmt=g
elif stat -f %z . >/dev/null 2>&1; then fmt=b
else fmt=''; fi`

async function records(exec: Exec, script: string, signal: AbortSignal): Promise<string[]> {
    return withProcess(exec, script, signal, async proc => {
        const chunks: Buffer[] = []
        let count = 0
        for await (const chunk of proc.stdout) {
            count += chunk.length
            if (count > 16 * 1024 * 1024) { throw new Error('目录过大，请直接打开子目录') }
            chunks.push(chunk)
        }
        const data = Buffer.concat(chunks).toString('latin1').split('\0')
        if (data.shift() !== 'SCP2' || data.pop() !== '' || data.pop() !== '') {
            throw new Error('远端未返回完整的文件信息')
        }
        return data
    })
}

function parseEntries(raw: string[]): Entry[] {
    if (raw.length % 2) { throw new Error('远端文件信息不完整') }
    const kinds: Record<string, EntryKind> = { f: 'file', d: 'directory', l: 'link', o: 'other' }
    const entries: Entry[] = []
    for (let i = 0; i < raw.length; i += 2) {
        const kind = kinds[raw[i][0]]
        let name: string
        try { name = decodeName(raw[i].slice(1)) } catch { continue }
        if (!kind || !name || name === '.' || name === '..' || name.includes('/')) { throw new Error('远端返回的名称无效') }
        const info = /^(\d+) (-?\d+) ([0-7]{1,4})$/u.exec(raw[i + 1])
        entries.push({ name, kind, size: info ? Number(info[1]) : null, mtime: info ? Number(info[2]) : null,
            mode: info ? parseInt(info[3], 8) : null })
    }
    return entries
}

export async function listRemote(exec: Exec, dir: string, signal: AbortSignal): Promise<Directory> {
    const target = dir === '~' ? '"$HOME"' : dir.startsWith('~/') ? '"$HOME"/' + shellQuote(dir.slice(2)) : shellQuote(dir)
    if (!dir.startsWith('/') && dir !== '~' && !dir.startsWith('~/')) { throw new Error('请输入绝对路径或 ~/ 路径') }
    const fields = await records(exec, `CDPATH=; cd -P ${target} || exit 1
[ -r . ] && [ -x . ] || { echo '无法读取远程目录' >&2; exit 1; }
${describe}
printf 'SCP2\\000%s\\000' "$PWD"
for f in ./* ./.[!.]* ./..?*; do describe "$f" "\${f#./}"; done
printf '\\000'`, signal)
    const cwd = decodeName(fields.shift() ?? '')
    if (!path.posix.isAbsolute(cwd)) { throw new Error('远端目录无效') }
    return { path: cwd, entries: sorted(parseEntries(fields)) }
}

export async function remoteEntry(exec: Exec, absolute: string, signal: AbortSignal): Promise<Entry | null> {
    if (!path.posix.isAbsolute(absolute)) { throw new Error('请输入远程绝对路径') }
    const name = path.posix.basename(absolute) || 'root'
    const data = await records(exec, `p=${shellQuote(absolute)}
[ -x ${shellQuote(path.posix.dirname(absolute))} ] || { echo '无法访问父目录' >&2; exit 1; }
${describe}
printf 'SCP2\\000'; describe "$p" ${shellQuote(name)}; printf '\\000'`, signal)
    return parseEntries(data)[0] ?? null
}
