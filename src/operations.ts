import { t } from './i18n'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import {
    chmod,
    copyFile,
    cp,
    link,
    lstat,
    mkdir,
    mkdtemp,
    open,
    realpath,
    rename,
    rm,
    rmdir,
    unlink,
    utimes,
} from 'node:fs/promises'
import { checkAbort, type Exec, shellQuote } from './channel'
import { shellOutput } from './control'
import type { Backend, Removal } from './backend'
import { childPath, type Entry, homePath, listLocal, listRemote, localEntry, pathsFor, remoteEntry, resolveRemote, type Side } from './files'

export const hashScript = (): string => `digest() {
    if command -v sha256sum >/dev/null 2>&1; then h=$(sha256sum < "$1") || return 1
    elif command -v shasum >/dev/null 2>&1; then h=$(shasum -a 256 < "$1") || return 1
    elif command -v openssl >/dev/null 2>&1; then h=$(openssl dgst -sha256 < "$1") || return 1; h=\${h##* }
    else echo ${shellQuote(t('The remote server needs sha256sum, shasum, or openssl to calculate SHA-256'))} >&2; return 1; fi
    printf '%.64s' "$h"
}`

// A hard link is exclusive. On volumes without links, use mv's no-clobber, exact-target mode.
// Some mv implementations report success even when -n skips, so check whether the staged name was consumed.
export const publishNew = (): string => `publish_new() {
    if ln "$1" . 2>/dev/null; then return 0; fi
    if [ -e "$2" ] || [ -L "$2" ]; then echo ${shellQuote(t('The destination name already exists'))} >&2; return 1; fi
    mv -nT "$1" "$2" && [ ! -e "$1" ]
}`

export async function localDigest(absolute: string, signal: AbortSignal): Promise<string> {
    const file = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
    try {
        if (!(await file.stat()).isFile()) {
            throw new Error(t('Only regular files can be checksummed'))
        }
        const hash = createHash('sha256'),
            buf = Buffer.allocUnsafe(128 * 1024)
        while (true) {
            checkAbort(signal)
            const { bytesRead } = await file.read(buf, 0, buf.length)
            if (!bytesRead) {
                return hash.digest('hex')
            }
            hash.update(buf.subarray(0, bytesRead))
        }
    } finally {
        await file.close()
    }
}

export async function command(exec: Exec, script: string, signal: AbortSignal): Promise<string> {
    return (await shellOutput(exec, script, signal)).toString('utf8')
}

export class Endpoint {
    readonly paths
    constructor(
        readonly side: Side,
        readonly backend: Backend,
    ) {
        this.paths = pathsFor(side)
    }

    child(parent: string, name: string): string {
        return childPath(this.side, parent, name)
    }

    resolve(base: string, target: string): string {
        return this.side === 'remote' ? resolveRemote(base, target) : this.paths.resolve(base, target)
    }

    list(dir: string, signal: AbortSignal) {
        if (this.side === 'local') { return listLocal(dir, signal) }
        return typeof this.backend === 'function' ? listRemote(this.backend, dir, signal) : this.backend.list(dir, signal)
    }

    stat(absolute: string, signal: AbortSignal): Promise<Entry | null> {
        checkAbort(signal)
        if (this.side === 'local') { return localEntry(absolute) }
        return typeof this.backend === 'function' ? remoteEntry(this.backend, absolute, signal) : this.backend.stat(absolute, signal)
    }

    private mutable(absolute: string): void {
        if (this.side === 'remote' && typeof this.backend !== 'function' && homePath(absolute)
            && absolute !== '~' && absolute === resolveRemote('~', absolute)) { return }
        if (
            !this.paths.isAbsolute(absolute) ||
            absolute !== this.paths.resolve(absolute) ||
            this.paths.dirname(absolute) === absolute
        ) {
            throw new Error(t('Select an item inside the folder'))
        }
    }

    async mkdir(absolute: string, signal: AbortSignal): Promise<void> {
        this.mutable(absolute)
        checkAbort(signal)
        if (this.side === 'local') {
            await mkdir(absolute)
            return
        }
        if (typeof this.backend !== 'function') { return this.backend.mkdir(absolute, signal) }
        await command(this.backend, 'mkdir ' + shellQuote(absolute), signal)
    }

    /** Check every descendant before descending. A user-selected root can be a mount point. */
    async descend(root: string, parts: string[], create: boolean, signal: AbortSignal): Promise<string> {
        let dir = root
        for (const part of ['', ...parts]) {
            if (part) {
                dir = this.child(dir, part)
            }
            let entry = await this.stat(dir, signal)
            if (!entry && create && part) {
                try {
                    await this.mkdir(dir, signal)
                } catch (error) {
                    if ((await this.stat(dir, signal))?.kind !== 'directory') {
                        throw error
                    }
                }
                entry = await this.stat(dir, signal)
            }
            if (entry?.kind !== 'directory') {
                throw new Error(t('The folder changed or is a symbolic link: {path}', { path: dir }))
            }
        }
        return dir
    }

    async createFile(absolute: string, signal: AbortSignal): Promise<void> {
        this.mutable(absolute)
        checkAbort(signal)
        if (this.side === 'local') {
            await (await open(absolute, 'wx', 0o600)).close()
            return
        }
        // Reuse the no-clobber publication used by SCP. A dangling link is an existing name.
        if (typeof this.backend !== 'function') { return this.backend.createFile(absolute, signal) }
        const name = this.paths.basename(absolute)
        await command(
            this.backend,
            `cd ${shellQuote(this.paths.dirname(absolute))} || exit 1
umask 077; d=$(mktemp -d ./.tabby-new.XXXXXXXX) || exit 1
n=${shellQuote(name)}
trap 'rm -f "$d/$n"; rmdir "$d"' 0
${publishNew()}
: > "$d/$n" && publish_new "$d/$n" "./$n" && rm -f "$d/$n" && rmdir "$d" && trap - 0`,
            signal,
        )
    }

    async remove(absolute: string, signal: AbortSignal, mode?: Removal): Promise<void> {
        this.mutable(absolute)
        checkAbort(signal)
        const item = await this.stat(absolute, signal)
        if (!item) {
            throw new Error(t('The item no longer exists'))
        }
        const removal = mode ?? (item.kind === 'directory' ? 'tree' : 'leaf')
        const expectDirectory = removal !== 'leaf'
        if (expectDirectory !== (item.kind === 'directory')) {
            throw new Error(t('The item type changed. Refresh the folder.'))
        }
        if (this.side === 'local') {
            if (removal === 'leaf') {
                await unlink(absolute)
            } else if (removal === 'empty') {
                await rmdir(absolute)
            } else {
                await rm(absolute, { recursive: true })
            }
        } else {
            if (typeof this.backend !== 'function') { return this.backend.remove(absolute, signal, removal) }
            const utility = removal === 'leaf' ? 'rm ' : removal === 'empty' ? 'rmdir ' : 'rm -r '
            await command(this.backend, utility + shellQuote(absolute), signal)
        }
    }

    async move(from: string, to: string, signal: AbortSignal): Promise<void> {
        this.mutable(from)
        this.mutable(to)
        if (await this.stat(to, signal)) {
            throw new Error(t('The destination name already exists'))
        }
        const source = await this.stat(from, signal)
        if (!source) {
            throw new Error(t('The source item no longer exists'))
        }
        if (from === to || (source.kind === 'directory' && to.startsWith(from + this.paths.sep))) {
            throw new Error(t('The destination cannot be inside the source folder'))
        }
        checkAbort(signal)
        if (this.side === 'local') {
            if (source.kind === 'file') {
                const initial = await lstat(from)
                try {
                    await link(from, to)
                } catch (error) {
                    if (
                        !['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(
                            (error as NodeJS.ErrnoException).code ?? '',
                        )
                    ) {
                        throw error
                    }
                    await copyFile(from, to, constants.COPYFILE_EXCL)
                    await utimes(to, initial.atime, initial.mtime)
                }
                checkAbort(signal)
                const now = await lstat(from)
                if (
                    now.dev !== initial.dev ||
                    now.ino !== initial.ino ||
                    now.size !== initial.size ||
                    now.mtimeMs !== initial.mtimeMs
                ) {
                    throw new Error(t('The source changed during the move. Both copies have been kept.'))
                }
                await unlink(from)
            } else {
                await rename(from, to)
            }
        } else {
            if (typeof this.backend !== 'function') { return this.backend.move(from, to, signal) }
            await command(
                this.backend,
                `a=${shellQuote(from)}; b=${shellQuote(to)}
[ ! -e "$b" ] && [ ! -L "$b" ] && mv -nT "$a" "$b" && [ ! -e "$a" ] && [ ! -L "$a" ]`,
                signal,
            )
        }
    }

    async duplicate(from: string, to: string, signal: AbortSignal): Promise<void> {
        this.mutable(from)
        this.mutable(to)
        if (from === to || to.startsWith(from + this.paths.sep)) {
            throw new Error(t('The destination cannot be inside the source folder'))
        }
        if (await this.stat(to, signal)) {
            throw new Error(t('The destination name already exists'))
        }
        checkAbort(signal)
        const source = await this.stat(from, signal)
        if (!source) {
            throw new Error(t('The source item no longer exists'))
        }
        const backend = this.backend
        if (this.side === 'remote' && typeof backend !== 'function') { return backend.duplicate(from, to, signal) }
        if (source.kind === 'directory') {
            const physical = (p: string) =>
                this.side === 'remote' && typeof backend === 'function'
                    ? command(backend, `CDPATH=; cd -P ${shellQuote(p)} && printf '%s' "$PWD"`, signal)
                    : realpath(p)
            const [a, b] = await Promise.all([physical(from), physical(this.paths.dirname(to))])
            if (a === b || b.startsWith(a + this.paths.sep)) {
                throw new Error(t('The destination cannot be inside the source folder'))
            }
        }
        if (this.side === 'local') {
            const temp = await mkdtemp(this.child(this.paths.dirname(to), '.tabby-copy-'))
            const staged = this.child(temp, 'item')
            try {
                await cp(from, staged, {
                    recursive: true,
                    dereference: false,
                    verbatimSymlinks: true,
                    force: false,
                    errorOnExist: true,
                    preserveTimestamps: true,
                })
                checkAbort(signal)
                await this.move(staged, to, signal)
            } finally {
                await rm(temp, { recursive: true, force: true })
            }
        } else if (typeof backend === 'function') {
            // Copy in a private sibling before publishing. A failed copy never becomes the final object.
            const parent = this.paths.dirname(to)
            await command(
                backend,
                `cd ${shellQuote(parent)} || exit 1
a=${shellQuote(from)}; b=${shellQuote(to)}
[ ! -e "$b" ] && [ ! -L "$b" ] || exit 1
d=$(mktemp -d ./.tabby-copy.XXXXXXXX) || exit 1
trap 'rm -rf "$d"' 0
cp -RP "$a" "$d/item" && mv -nT "$d/item" "$b" && [ ! -e "$d/item" ] && [ ! -L "$d/item" ] && rmdir "$d" && trap - 0`,
                signal,
            )
        }
    }

    async permissions(absolute: string, mode: number, signal: AbortSignal): Promise<void> {
        this.mutable(absolute)
        const entry = await this.stat(absolute, signal)
        if (
            !entry ||
            (entry.kind !== 'file' && entry.kind !== 'directory') ||
            !Number.isInteger(mode) ||
            mode < 0 ||
            mode > 0o777
        ) {
            throw new Error(t('Select a regular file or folder and enter permissions from 000 to 777'))
        }
        checkAbort(signal)
        if (this.side === 'local') {
            await chmod(absolute, mode)
        } else {
            if (typeof this.backend !== 'function') { return this.backend.permissions(absolute, mode, signal) }
            await command(
                this.backend,
                `p=${shellQuote(absolute)}; [ ! -L "$p" ] && chmod ${mode.toString(8)} "$p"`,
                signal,
            )
        }
    }

    async digest(absolute: string, signal: AbortSignal): Promise<string> {
        checkAbort(signal)
        if (this.side === 'local') {
            return localDigest(absolute, signal)
        }
        if (typeof this.backend !== 'function') { return this.backend.digest(absolute, signal) }
        const hash = await command(
            this.backend,
            `${hashScript()}
p=${shellQuote(absolute)}; [ -f "$p" ] && [ ! -L "$p" ] && digest "$p"`,
            signal,
        )
        if (!/^[0-9a-f]{64}$/u.test(hash)) {
            throw new Error(t('The remote server returned an invalid SHA-256 digest'))
        }
        return hash
    }
}
