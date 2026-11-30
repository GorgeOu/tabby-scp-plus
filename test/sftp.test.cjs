const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { randomBytes, createHash } = require('node:crypto')
const { SftpFiles } = require('../dist/sftp')
const { setLocale } = require('../dist/i18n')

setLocale('zh-CN')
const { Endpoint } = require('../dist/operations')
const { resolveRemote } = require('../dist/files')
const { openText, saveText } = require('../dist/editor')
const { transferItem } = require('../dist/transfer')
const { TransferQueue } = require('../dist/queue')
const { compareDirectories, syncRequests } = require('../dist/sync')

const signal = new AbortController().signal
const noop = () => {}

async function fixture(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tabby-sftp-test-'))
    t.after(() => fs.rm(dir, { recursive: true, force: true }))
    const local = path.join(dir, 'local'),
        root = path.join(dir, 'server'),
        home = path.join(root, 'user')
    await fs.mkdir(local)
    await fs.mkdir(home, { recursive: true })
    const wire = p => (p.startsWith('/') ? path.join(root, p) : path.join(home, p))
    const metadata = s => ({
        type: s.isDirectory() ? 0 : s.isFile() ? 1 : s.isSymbolicLink() ? 2 : 3,
        size: s.size,
        permissions: s.mode,
        mtime: Math.floor(s.mtimeMs / 1000),
    })
    const api = {
        readDirectory: async p =>
            Promise.all(
                (await fs.readdir(wire(p))).map(async name => ({
                    name,
                    metadata: metadata(await fs.lstat(path.join(wire(p), name))),
                })),
            ),
        stat: async p => metadata(await fs.stat(wire(p))),
        open: async (p, flags) => {
            assert.ok([1, 2 | 8 | 32].includes(flags))
            const fd = await fs.open(wire(p), flags === 1 ? 'r' : 'wx')
            return {
                read: async n => {
                    const buf = Buffer.alloc(n)
                    const { bytesRead } = await fd.read(buf, 0, n, null)
                    return buf.subarray(0, bytesRead)
                },
                writeAll: chunk => fd.writeFile(chunk),
                shutdown: () => fd.close(),
            }
        },
        createDirectory: p => fs.mkdir(wire(p)),
        removeDirectory: p => fs.rmdir(wire(p)),
        removeFile: p => fs.unlink(wire(p)),
        chmod: (p, mode) => fs.chmod(wire(p), mode),
        rename: async (a, b) => {
            const current = await fs.lstat(wire(b)).catch(e => {
                if (e.code !== 'ENOENT') throw e
            })
            if (current) throw new Error('SFTP v3 destination exists')
            await fs.rename(wire(a), wire(b))
        },
        close: async () => {},
    }
    const backend = new SftpFiles(async () => api)
    return { local, root, home, api, backend, endpoint: new Endpoint('remote', backend) }
}

test('SFTP keeps home and absolute paths distinct, and retries a rejected subsystem on demand', async t => {
    const { api, endpoint, root } = await fixture(t)
    assert.equal(resolveRemote('~/reports', '../子目录'), '~/子目录')
    assert.equal(resolveRemote('~', '..'), '~')
    assert.equal(resolveRemote('/other', '~/reports/../a'), '~/a')
    assert.equal(resolveRemote('~/reports', '/'), '/')
    assert.equal(resolveRemote('~', './~'), '~/~')
    assert.deepEqual(
        (await endpoint.list('/', signal)).entries.map(e => e.name),
        ['user'],
    )
    await endpoint.createFile('~/login file', signal)
    await endpoint.createFile('/root file', signal)
    assert.equal((await fs.stat(path.join(root, 'root file'))).size, 0)
    await assert.rejects(endpoint.createFile('~/login file', signal))
    await assert.rejects(endpoint.remove('~', signal))
    let count = 0
    const retry = new SftpFiles(async () => {
        if (++count === 1) throw Error('subsystem refused')
        return api
    })
    await assert.rejects(retry.list('~', signal), /SFTP.*subsystem refused/)
    await Promise.all([retry.list('~', signal), retry.list('/', signal)])
    assert.equal(count, 2)
    retry.close()
    await assert.rejects(retry.list('~', signal), /关闭/)
    api.readDirectory = async () => [{ name: '../invalid', metadata: { type: 1, size: 0 } }]
    await assert.rejects(endpoint.list('~', signal), /文件名/)
})

test('SFTP transfers binary trees and empty files without a command channel', async t => {
    const { backend, endpoint, local, home } = await fixture(t)
    const name = process.platform === 'win32' ? '项目 空格' : '项目\n空格'
    const folder = path.join(local, name),
        dest = path.join(local, 'out')
    await fs.mkdir(path.join(folder, 'sub'), { recursive: true })
    await fs.mkdir(dest)
    const bytes = randomBytes(280013)
    await fs.writeFile(path.join(folder, 'payload'), bytes)
    await fs.writeFile(path.join(folder, '.empty'), '')
    if (process.platform !== 'win32') await fs.symlink('missing', path.join(folder, 'link'))
    const req = { name, direction: 'upload', source: folder, destination: '~', preserve: true }
    const sent = await transferItem(backend, req, noop, signal)
    assert.equal(sent.files, 2)
    assert.ok((await fs.stat(path.join(home, name, 'sub'))).isDirectory())
    await transferItem(backend, { ...req, direction: 'download', source: '~/' + name, destination: dest }, noop, signal)
    assert.deepEqual(await fs.readFile(path.join(dest, name, 'payload')), bytes)
    assert.ok((await fs.stat(path.join(dest, name, 'sub'))).isDirectory())
    assert.equal(
        await endpoint.digest('~/' + name + '/payload', signal),
        createHash('sha256').update(bytes).digest('hex'),
    )
    await endpoint.duplicate('~/' + name, '~/copy', signal)
    await endpoint.move('~/copy/payload', '~/copy/renamed', signal)
    assert.deepEqual(await fs.readFile(path.join(home, 'copy/renamed')), bytes)
    await assert.rejects(endpoint.move('~/copy/renamed', '~/copy/.empty', signal), /已存在/)
    await endpoint.remove('~/copy', signal, 'tree')
    assert.deepEqual(await fs.readdir(home), [name])
})

test('SFTP editor and sync detect stale destinations and roll back a failed replacement', async t => {
    const { local, home, endpoint, backend, api } = await fixture(t)
    const target = path.join(home, 'note.txt')
    await fs.writeFile(target, Buffer.from('\uFEFF一\r\n'))
    const doc = await openText(endpoint, '~/note.txt', signal)
    const saved = await saveText(endpoint, doc, '二\n', signal)
    assert.equal(await fs.readFile(target, 'utf8'), '\uFEFF二\r\n')
    await fs.writeFile(target, 'server change')
    await assert.rejects(saveText(endpoint, saved, '三', signal), /修改/)
    const from = path.join(local, 'note.txt')
    await fs.writeFile(from, 'planned')
    const plan = await compareDirectories(backend, local, '~', 'upload', false, signal)
    const [work] = syncRequests(backend, plan)
    await fs.writeFile(target, 'race')
    await assert.rejects(work.execute(noop, signal), /变化|改变/)
    const originalRename = api.rename
    api.rename = async (a, b) => {
        if (a.endsWith('/item') && b.endsWith('/note.txt')) throw Error('publication failed')
        await originalRename(a, b)
    }
    await assert.rejects(backend.upload(from, '~', noop, signal, { overwrite: true }), /publication failed/)
    assert.equal(await fs.readFile(target, 'utf8'), 'race')
    assert.deepEqual(await fs.readdir(home), ['note.txt'])
    api.rename = originalRename
    await backend.upload(from, '~', noop, signal, { overwrite: true })
    assert.equal(await fs.readFile(target, 'utf8'), 'planned')
    assert.equal((await compareDirectories(backend, local, '~', 'both', false, signal)).rows.length, 0)
})

test('SFTP cancellation and size limits leave no published or temporary file', async t => {
    const { local, home, backend } = await fixture(t)
    await fs.writeFile(path.join(local, 'large'), randomBytes(180000))
    const upload = new AbortController()
    await assert.rejects(
        backend.upload(
            path.join(local, 'large'),
            '~',
            n => {
                if (n) upload.abort()
            },
            upload.signal,
        ),
        /取消/,
    )
    assert.deepEqual(await fs.readdir(home), [])
    await backend.upload(path.join(local, 'large'), '~', noop, signal)
    const download = new AbortController()
    await assert.rejects(
        backend.download(
            '~/large',
            local,
            n => {
                if (n) download.abort()
            },
            download.signal,
            { name: 'out' },
        ),
        /取消/,
    )
    await assert.rejects(backend.download('~/large', local, noop, signal, { name: 'out', maxBytes: 32 }), /大小限制/)
    assert.deepEqual(await fs.readdir(local), ['large'])
    await assert.rejects(backend.upload(path.join(local, 'large'), '~', noop, signal), /已存在/)
})

test('same paths queued under different protocols stay independent, including retries', async t => {
    const { local, home, backend, api } = await fixture(t)
    const request = { direction: 'upload', name: 'q', source: path.join(local, 'q'), destination: '/user' }
    await fs.writeFile(request.source, 'payload')
    const listing = api.readDirectory
    api.readDirectory = async () => {
        throw Error('SFTP unavailable')
    }
    let calls = 0
    const scp = async () => {
        calls++
        throw Error('SCP offline')
    }
    const queue = new TransferQueue(scp, noop, noop)
    queue.togglePause()
    queue.add([request], scp)
    queue.add([request, request], backend)
    assert.deepEqual(
        queue.jobs.map(j => j.protocol),
        ['SCP', 'SFTP'],
    )
    queue.togglePause()
    const wait = async () => {
        for (let i = 0; queue.pending && i < 300; i++) await new Promise(r => setTimeout(r, 10))
        assert.equal(queue.pending, 0)
    }
    await wait()
    assert.deepEqual(
        queue.jobs.map(j => j.state),
        ['failed', 'failed'],
    )
    assert.match(queue.jobs[0].error, /SCP offline/)
    assert.match(queue.jobs[1].error, /SFTP unavailable/)
    api.readDirectory = listing
    queue.retry(queue.jobs[1])
    await wait()
    assert.equal(queue.jobs[2].protocol, 'SFTP')
    assert.equal(queue.jobs[2].state, 'done')
    assert.equal(calls, 1)
    assert.equal(await fs.readFile(path.join(home, 'q'), 'utf8'), 'payload')
})

test(
    'SFTP checks applied directory permissions after a partial SETSTAT failure',
    { skip: process.platform === 'win32' },
    async t => {
        const { endpoint, api, home } = await fixture(t)
        await endpoint.mkdir('~/dir', signal)
        const chmod = api.chmod
        api.chmod = async (p, mode) => {
            await chmod(p, mode)
            throw Error('server rejected directory size')
        }
        await endpoint.permissions('~/dir', 0o701, signal)
        assert.equal((await fs.stat(path.join(home, 'dir'))).mode & 0o777, 0o701)
        api.chmod = async () => {
            throw Error('permission denied')
        }
        await assert.rejects(endpoint.permissions('~/dir', 0o700, signal), /permission denied/)
    },
)

test('closing a workspace during SFTP replacement restores the original before releasing its channel', async t => {
    const { backend, api, home, local } = await fixture(t)
    const abort = new AbortController()
    const source = path.join(local, 'file')
    await fs.writeFile(source, 'new content')
    await fs.writeFile(path.join(home, 'file'), 'original')
    const rename = api.rename
    let channelClosed = false
    let finish
    api.close = async () => {
        channelClosed = true
    }
    api.rename = async (from, to) => {
        assert.equal(channelClosed, false)
        await rename(from, to)
        if (to.endsWith('/previous')) {
            abort.abort()
            finish = backend.close()
        }
    }
    await assert.rejects(backend.upload(source, '~', noop, abort.signal, { overwrite: true }), /取消/)
    await finish
    assert.equal(channelClosed, true)
    assert.deepEqual(await fs.readdir(home), ['file'])
    assert.equal(await fs.readFile(path.join(home, 'file'), 'utf8'), 'original')
})
