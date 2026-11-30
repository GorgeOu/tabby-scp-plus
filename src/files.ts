import { t } from './i18n'
import { lstat, readdir } from 'node:fs/promises'
import * as path from 'node:path'
import { checkAbort, type Exec, IncompleteReply, shellQuote } from './channel'
import { readOnly, shellOutput } from './control'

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
        throw new Error(t('Enter a single file or folder name'))
    }
    if (side === 'local' && process.platform === 'win32' && (/[<>:"\\|?*]|[. ]$/u.test(name) || /\p{Cc}/u.test(name) ||
        /^(con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/iu.test(name))) {
        throw new Error(t('This name cannot be saved on Windows'))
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

// Use byte lengths and an explicit entry count. Names can contain newlines and arbitrary
// UTF-8, and a truncated reply must never look like an empty directory or an absent file.
const describe = `LC_ALL=C; export LC_ALL
tabby_count=0
native_stat() {
    case "$tabby_format" in
        gnu) stat -c '%s %Y %a' "$1" ;;
        bsd) stat -f '%z %m %Lp' "$1" ;;
    esac
}
parse_stat() {
    read -r tabby_size tabby_time tabby_mode tabby_extra <<TABBY_STAT
$1
TABBY_STAT
    case "$tabby_size" in ''|*[!0-9]*) return 1;; esac
    case "\${tabby_time#-}" in ''|*[!0-9]*) return 1;; esac
    case "$tabby_mode" in ''|*[!0-7]*) return 1;; esac
    [ -z "$tabby_extra" ]
}
tabby_format=gnu
if tabby_line=$(native_stat . 2>/dev/null) && parse_stat "$tabby_line"; then :
else
    tabby_format=bsd
    if tabby_line=$(native_stat . 2>/dev/null) && parse_stat "$tabby_line"; then :
    elif LC_ALL=C ls -ldn --full-time . >/dev/null 2>&1; then tabby_format=long
    else tabby_format=basic; fi
fi
metadata() {
    case "$tabby_format" in gnu|bsd)
        if tabby_line=$(native_stat "$1" 2>/dev/null) && parse_stat "$tabby_line"; then return 0; fi;;
    esac
    tabby_size=-; tabby_time=-; tabby_mode=-
    # Read only fixed metadata columns for a single path; the displayed name is never parsed.
    if [ "$tabby_format" = long ]; then
        tabby_line=$(TZ=UTC0 LS_BLOCK_SIZE=1 BLOCK_SIZE=1 ls -ldn --full-time "$1" 2>/dev/null) || tabby_line=''
    else
        tabby_line=$(LS_BLOCK_SIZE=1 BLOCK_SIZE=1 ls -ldn "$1" 2>/dev/null) || tabby_line=''
    fi
    if [ -n "$tabby_line" ]; then
        read -r tabby_mode tabby_links tabby_uid tabby_gid tabby_size tabby_day tabby_clock tabby_zone tabby_rest <<TABBY_LS
$tabby_line
TABBY_LS
        case "$tabby_size" in ''|*[!0-9]*) tabby_size=-;; esac
        if [ "$tabby_format" = long ]; then
            case "$tabby_day $tabby_clock $tabby_zone" in
                ????-??-??\\ ??:??:??*\\ [+-][0-9][0-9][0-9][0-9]) tabby_time="\${tabby_day}T\${tabby_clock}\${tabby_zone}";;
            esac
        fi
    fi
    if [ "$tabby_time" = - ] && [ "$2" != l ]; then
        tabby_time=$(date -r "$1" +%s 2>/dev/null) || tabby_time=-
        case "\${tabby_time#-}" in ''|*[!0-9]*) tabby_time=-;; esac
    fi
}
describe() {
    if [ -L "$1" ]; then tabby_kind=l; elif [ -d "$1" ]; then tabby_kind=d
    elif [ -f "$1" ]; then tabby_kind=f; elif [ -e "$1" ]; then tabby_kind=o; else return 0; fi
    metadata "$1" "$tabby_kind"
    printf '%s %s %s %s %s\\n%s\\n' "$tabby_kind" "\${#2}" "\${tabby_size:--}" "\${tabby_time:--}" "\${tabby_mode:--}" "$2" || return 1
    tabby_count=$((tabby_count + 1))
}`

function permissions(value: string): number | null {
    if (/^[0-7]{1,4}$/u.test(value)) { return parseInt(value, 8) }
    if (!/^[bcdlps-][r-][w-][xsS-][r-][w-][xsS-][r-][w-][xtT-][.+@]?$/u.test(value)) { return null }
    let mode = 0
    for (let i = 1; i <= 9; i++) {
        if ('rwxst'.includes(value[i])) { mode |= 1 << (9 - i) }
    }
    if (/[sS]/u.test(value[3])) { mode |= 0o4000 }
    if (/[sS]/u.test(value[6])) { mode |= 0o2000 }
    if (/[tT]/u.test(value[9])) { mode |= 0o1000 }
    return mode
}

function modifiedTime(value: string): number | null {
    if (/^-?\d+$/u.test(value)) {
        const seconds = Number(value)
        return Number.isSafeInteger(seconds) && Math.abs(seconds) <= 8640000000000 ? seconds : null
    }
    const iso = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?([+-]\d{2})(\d{2})$/u.exec(value)
    if (!iso) { return null }
    const ms = Date.parse(iso[1] + iso[2] + ':' + iso[3])
    return Number.isFinite(ms) ? ms / 1000 : null
}

function parseRecords(data: Buffer, listing: boolean): Directory {
    let offset = 0, count = 0, cwd = ''
    const entries: Entry[] = []
    const names = new Set<string>()
    const kinds: Record<string, EntryKind> = { f: 'file', d: 'directory', l: 'link', o: 'other' }
    const invalid = () => new IncompleteReply(t('Incomplete remote directory records'))
    const line = (): string => {
        const stop = data.indexOf(10, offset)
        if (stop < 0 || stop - offset > 256) { throw invalid() }
        const header = data.toString('latin1', offset, stop)
        offset = stop + 1
        return header
    }
    const nameBytes = (length: string): Buffer => {
        const stop = offset + Number(length)
        if (!Number.isSafeInteger(stop) || stop <= offset || stop >= data.length || data[stop] !== 10) { throw invalid() }
        const bytes = data.subarray(offset, stop)
        offset = stop + 1
        return bytes
    }
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    if (listing) {
        const header = /^P (\d+)$/u.exec(line())
        if (!header) { throw invalid() }
        const bytes = nameBytes(header[1])
        try { cwd = decoder.decode(bytes) } catch { throw invalid() }
        if (!path.posix.isAbsolute(cwd) || cwd.includes('\0')) { throw invalid() }
    }
    for (;;) {
        const header = line()
        if (header === 'END ' + count && offset === data.length) { return { path: cwd, entries: sorted(entries) } }
        const row = /^([fdlo]) (\d+) (\S+) (\S+) (\S+)$/u.exec(header)
        if (!row || (!listing && count !== 0)) { throw invalid() }
        const bytes = nameBytes(row[2])
        count++
        let name: string
        try { name = decoder.decode(bytes) } catch { continue }
        if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\0') || names.has(name)) {
            throw invalid()
        }
        names.add(name)
        const size = /^\d+$/u.test(row[3]) ? Number(row[3]) : NaN
        entries.push({ name, kind: kinds[row[1]], size: Number.isSafeInteger(size) ? size : null,
            mtime: modifiedTime(row[4]), mode: permissions(row[5]) })
    }
}

function records(exec: Exec, script: string, listing: boolean, signal: AbortSignal): Promise<Directory> {
    return readOnly(async () => {
        const bytes = await shellOutput(exec, script + `\nprintf 'END %s\\n' "$tabby_count"`, signal, 16 * 1024 * 1024)
        return parseRecords(bytes, listing)
    }, signal)
}

export async function listRemote(exec: Exec, dir: string, signal: AbortSignal): Promise<Directory> {
    const target = dir === '~' ? '"$HOME"' : dir.startsWith('~/') ? '"$HOME"/' + shellQuote(dir.slice(2)) : shellQuote(dir)
    if (!dir.startsWith('/') && dir !== '~' && !dir.startsWith('~/')) { throw new Error(t('Enter an absolute path or a path starting with ~/')) }
    return records(exec, `CDPATH=; cd -P ${target} || exit 1
[ -r . ] && [ -x . ] || { echo ${shellQuote(t('Could not read the remote folder'))} >&2; exit 1; }
${describe}
printf 'P %s\\n%s\\n' "\${#PWD}" "$PWD"
for f in ./* ./.[!.]* ./..?*; do describe "$f" "\${f#./}" || exit 1; done`, true, signal)
}

export async function remoteEntry(exec: Exec, absolute: string, signal: AbortSignal): Promise<Entry | null> {
    if (!path.posix.isAbsolute(absolute)) { throw new Error(t('Enter an absolute remote path')) }
    const name = path.posix.basename(absolute) || 'root'
    const { entries } = await records(exec, `p=${shellQuote(absolute)}
[ -x ${shellQuote(path.posix.dirname(absolute))} ] || { echo ${shellQuote(t('Could not access the parent folder'))} >&2; exit 1; }
${describe}
describe "$p" ${shellQuote(name)} || exit 1`, false, signal)
    return entries[0] ?? null
}
