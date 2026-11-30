const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawn, spawnSync } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { PassThrough, Readable } = require('node:stream')
const { downloadFile, uploadFile } = require('../dist/scp')
const { listLocal, listRemote, remoteEntry } = require('../dist/files')
const { TransferQueue } = require('../dist/queue')
const { shellQuote } = require('../dist/channel')
const { readOnly, shellOutput } = require('../dist/control')
const { setLocale } = require('../dist/i18n')

setLocale('zh-CN')

const scpAvailable = process.platform !== 'win32' && !spawnSync('scp', ['-V']).error
const interop = { skip: !scpAvailable && 'requires POSIX sh and scp', timeout: 15000 }
const noop = () => {}

// Substitute only the SSH channel. The peer and filesystem operations are real.
function shellExec(command, signal) {
    const child = spawn('sh', ['-c', command], { stdio: ['pipe', 'pipe', 'pipe'] })
    const exited = new Promise(resolve => child.once('close', resolve))
    let diagnostic = ''
    child.stderr.on('data', bytes => { diagnostic += bytes })
    child.stdin.on('error', noop)
    child.stdout.on('error', noop)
    const close = () => {
        child.stdin.end()
        child.stdout.destroy()
    }
    const abort = () => { child.stdout.destroy(new Error('操作已取消')); close() }
    signal.addEventListener('abort', abort, { once: true })
    void exited.then(() => signal.removeEventListener('abort', abort))
    return Promise.resolve({
        stdout: child.stdout,
        stderr: () => diagnostic.trim(),
        write: data => new Promise((resolve, reject) => child.stdin.write(data, error => error ? reject(error) : resolve())),
        end: () => new Promise(resolve => child.stdin.end(resolve)),
        close,
    })
}

async function dirs(t) {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'tabby-scp-test-'))
    t.after(() => fs.rm(base, { recursive: true, force: true }))
    const folders = ['local', "remote '目录", 'downloads'].map(name => path.join(base, name))
    await Promise.all(folders.map(dir => fs.mkdir(dir)))
    return folders
}

test('the first home listing recovers a truncated reply without a manual refresh', interop, async t => {
    const [, remote] = await dirs(t)
    await fs.writeFile(path.join(remote, 'home-item'), 'first')
    let reads = 0
    const exec = (cmd, signal) => {
        if (++reads === 1) {
            return scripted(['SCP2\0' + remote + '\0fhome-item\0\0'])()
        }
        return shellExec('export HOME=' + shellQuote(remote) + '; ' + cmd, signal)
    }
    const dir = await listRemote(exec, '~', new AbortController().signal)
    assert.equal(dir.path, remote)
    assert.deepEqual(dir.entries.map(e => e.name), ['home-item'])
    assert.equal(reads, 2)
})

test('a published upload succeeds when exec EOF can overtake the last output of both command channels', interop, async t => {
    const [local, remote] = await dirs(t)
    const source = path.join(local, 'delayed'), dest = path.join(remote, 'delayed')
    const content = randomBytes(8317)
    await fs.writeFile(source, content)
    const exec = async (cmd, signal) => {
        const proc = await shellExec(cmd, signal)
        if (cmd.includes('scp -t')) { return proc }
        const stdout = new PassThrough()
        let tail = Buffer.alloc(0), timer
        proc.stdout.on('data', chunk => {
            clearTimeout(timer)
            const data = Buffer.concat([tail, chunk])
            const split = Math.max(0, data.length - 6)
            stdout.write(data.subarray(0, split))
            tail = data.subarray(split)
            timer = setTimeout(() => { stdout.write(tail); tail = Buffer.alloc(0) }, 35)
        })
        proc.stdout.on('end', () => { clearTimeout(timer); stdout.end() })
        return { ...proc, stdout }
    }
    let failure
    try { await uploadFile(exec, source, remote, noop, new AbortController().signal) } catch (e) { failure = e }
    assert.deepEqual(await fs.readFile(dest), content)
    assert.ifError(failure)
})

test('remote files retain their sizes and modification times on a minimal host without the stat utility', interop, async t => {
    const [bin, remote] = await dirs(t)
    for (const tool of ['sh', 'ls', 'date', 'wc']) {
        await fs.symlink('/bin/' + tool, path.join(bin, tool))
    }
    const file = path.join(remote, '两个 字\n.txt'), empty = path.join(remote, 'zero')
    await fs.writeFile(file, Buffer.alloc(1057))
    await fs.writeFile(empty, '')
    await fs.utimes(file, 1234567890, 1234567890)
    await fs.utimes(empty, 1000000000, 1000000000)
    const exec = (cmd, signal) => shellExec('export PATH=' + shellQuote(bin) + '; ' + cmd, signal)
    const entries = (await listRemote(exec, remote, new AbortController().signal)).entries
    assert.deepEqual(entries.map(e => [e.name, e.size, e.mtime]).sort(),
        [['zero', 0, 1000000000], [path.basename(file), 1057, 1234567890]].sort())
    // A smaller ls applet may also lack --full-time. date -r still yields epoch seconds.
    await fs.unlink(path.join(bin, 'ls'))
    await fs.writeFile(path.join(bin, 'ls'),
        '#!/bin/sh\nfor arg do [ "$arg" != --full-time ] || exit 1; done\nexec /bin/ls "$@"\n', { mode: 0o700 })
    await fs.chmod(file, 0o751)
    const item = await remoteEntry(exec, file, new AbortController().signal)
    assert.deepEqual([item.size, item.mtime, item.mode], [1057, 1234567890, 0o751])
})

test('framed commands keep binary output across split markers and report a real exit status without retrying', { timeout: 2000 }, async () => {
    const signal = new AbortController().signal
    let calls = 0, exit = 0
    const exec = async cmd => {
        calls++
        const tag = cmd.match(/TABBY-CTL-[0-9a-f-]{36}/u)[0]
        const data = Buffer.from('login banner\n' + tag + '-BEGIN;a\0b\n' + tag + '-END:' + exit + ';')
        // The remote can close immediately after the response. Its stdin may never acknowledge EOF.
        return { stdout: Readable.from([...data].map(n => Buffer.from([n]))), stderr: () => '',
            close: noop, end: () => new Promise(() => {}), write: async () => {} }
    }
    assert.deepEqual(await shellOutput(exec, 'unused', signal), Buffer.from('a\0b\n'))
    exit = 7
    await assert.rejects(readOnly(() => shellOutput(exec, 'unused', signal), signal), /退出码 7/)
    assert.equal(calls, 2)
})

test('complete outer frames with missing directory entries cannot stand in for a valid listing', interop, async t => {
    const [, remote] = await dirs(t)
    await fs.writeFile(path.join(remote, 'one'), 'one')
    let calls = 0
    const exec = (cmd, signal) => {
        calls++
        return shellExec(cmd.replace('"$tabby_count"', '"99"'), signal)
    }
    await assert.rejects(listRemote(exec, remote, new AbortController().signal), /远端目录记录不完整/)
    assert.equal(calls, 2)
})

test('real SCP round trip for binary and empty files, Unicode and literal shell punctuation', interop, async t => {
    const [local, remote, downloads] = await dirs(t)
    const signal = new AbortController().signal
    for (const [name, bytes] of [["-记录 ' [a] $x.bin", randomBytes(400019)], ['empty', Buffer.alloc(0)]]) {
        await fs.writeFile(path.join(local, name), bytes)
        const upload = [], download = []
        await uploadFile(shellExec, path.join(local, name), remote, (n, size) => upload.push([n, size]), signal)
        await downloadFile(shellExec, path.join(remote, name), downloads, (n, size) => download.push([n, size]), signal)
        assert.deepEqual(await fs.readFile(path.join(downloads, name)), bytes)
        for (const samples of [upload, download]) {
            assert.deepEqual(samples[0], [0, bytes.length])
            assert.deepEqual(samples.at(-1), [bytes.length, bytes.length])
        }
    }
})

test('a dropped upload stays successful when the SSH channel ends before the final shell reply', interop, async t => {
    const [local, remote] = await dirs(t)
    const name = '拖入的文件.bin'
    const bytes = randomBytes(190073)
    const source = path.join(local, name)
    await fs.writeFile(source, bytes)
    const exec = async (cmd, signal) => {
        const proc = await shellExec(cmd, signal)
        if (!cmd.includes('scp -t')) { return proc }
        const stdout = new PassThrough()
        // The SCP peer and its publication script really run. The SSH relay loses only the final stdout record.
        proc.stdout.on('data', part => {
            const marker = part.indexOf('SCP-PLUS-OK')
            stdout.write(marker < 0 ? part : part.subarray(0, marker))
        })
        proc.stdout.on('end', () => stdout.end())
        return { ...proc, stdout }
    }
    let resolve
    const finished = new Promise(done => { resolve = done })
    const queue = new TransferQueue(exec, noop, resolve)
    queue.add([{ name, source, destination: remote, direction: 'upload', policy: 'skip', preserve: true }])
    const job = await finished
    assert.equal(job.bytes, bytes.length)
    assert.deepEqual(await fs.readFile(path.join(remote, name)), bytes)
    assert.equal(job.state, 'done', job.error)
    assert.deepEqual(await fs.readdir(remote), [name])
})

test('losing the publication reply requires both a committed stage and the exact uploaded contents', interop, async t => {
    const [local, remote] = await dirs(t)
    const source = path.join(local, 'item'), target = path.join(remote, 'item')
    const signal = new AbortController().signal
    await fs.writeFile(source, 'good')
    for (const outcome of ['published', 'changed', 'never published']) {
        await fs.writeFile(target, 'good')
        const exec = async (cmd, abort) => {
            if (!cmd.includes('SCP-PLUS-OK') || cmd.includes('scp -t')) { return shellExec(cmd, abort) }
            if (outcome === 'never published') { return scripted([])() }
            const proc = await shellExec(cmd, abort)
            const stdout = Readable.from((async function* () {
                // This relay closes its input and discards stdout, even if the remote waits for our receipt.
                await proc.end()
                for await (const _ of proc.stdout) { /* Let the real publication finish. */ }
                if (outcome === 'changed') { await fs.writeFile(target, 'evil') }
            })())
            return { ...proc, stdout }
        }
        const transfer = uploadFile(exec, source, remote, noop, signal, { overwrite: true })
        if (outcome === 'published') { await transfer }
        else { await assert.rejects(transfer, /SHA-256|无法核实/) }
        assert.equal(await fs.readFile(target, 'utf8'), outcome === 'changed' ? 'evil' : 'good')
        assert.deepEqual(await fs.readdir(remote), ['item'])
    }
})

test('a missing final SCP ACK recovers only intact staged bytes and an explicit peer error stays fatal', interop, async t => {
    const [local, remote] = await dirs(t)
    const bytes = Buffer.from('payload'), source = path.join(local, 'item')
    await fs.writeFile(source, bytes)
    for (const fault of ['lost ack', 'corrupt', 'negative ack']) {
        const exec = async (cmd, signal) => {
            const proc = await shellExec(cmd, signal)
            if (!cmd.includes('scp -t')) { return proc }
            const stdout = new PassThrough()
            let finishing = false
            proc.stdout.on('data', part => {
                if (!finishing) { stdout.write(part); return }
                if (fault === 'negative ack') { stdout.write(Buffer.from('\x01disk full\n')) }
                stdout.end()
                void proc.end()
            })
            proc.stdout.on('end', () => stdout.end())
            return { ...proc, stdout, write: async data => {
                finishing = data.length === 1 && data[0] === 0
                await proc.write(fault === 'corrupt' && data.equals(bytes) ? Buffer.alloc(data.length) : data)
            } }
        }
        const name = fault
        const transfer = uploadFile(exec, source, remote, noop, new AbortController().signal, { name, preserve: true })
        if (fault === 'lost ack') {
            await transfer
            assert.deepEqual(await fs.readFile(path.join(remote, name)), bytes)
        } else { await assert.rejects(transfer, fault === 'corrupt' ? /SHA-256/ : /disk full/) }
        assert.deepEqual(await fs.readdir(remote), ['lost ack'])
    }
})

test('an acknowledged publication retries staging cleanup without failing the uploaded file', interop, async t => {
    const [local, remote] = await dirs(t)
    const source = path.join(local, 'cleanup')
    await fs.writeFile(source, 'kept')
    let interrupted = false
    const exec = (cmd, signal) => {
        if (cmd.includes('SCP-PLUS-CLEANUP')) {
            interrupted = true
            cmd = cmd.replace('rmdir "$stage"', 'false')
        }
        return shellExec(cmd, signal)
    }
    await uploadFile(exec, source, remote, noop, new AbortController().signal)
    assert.equal(interrupted, true)
    assert.equal(await fs.readFile(path.join(remote, 'cleanup'), 'utf8'), 'kept')
    assert.deepEqual(await fs.readdir(remote), ['cleanup'])
})

test('both directions preserve existing destinations, including a dangling link', interop, async t => {
    const [local, remote, downloads] = await dirs(t)
    const signal = new AbortController().signal
    await fs.writeFile(path.join(local, 'a'), 'new')
    await fs.symlink('missing', path.join(remote, 'a'))
    await assert.rejects(uploadFile(shellExec, path.join(local, 'a'), remote, noop, signal), /已存在/)
    assert.equal(await fs.readlink(path.join(remote, 'a')), 'missing')
    await fs.writeFile(path.join(remote, 'b'), 'new')
    await fs.writeFile(path.join(downloads, 'b'), 'old')
    await assert.rejects(downloadFile(shellExec, path.join(remote, 'b'), downloads, noop, signal), /已存在/)
    assert.equal(await fs.readFile(path.join(downloads, 'b'), 'utf8'), 'old')
})

test('listing works without SFTP and retains hidden names, spaces, quotes and newlines', interop, async t => {
    const [, remote] = await dirs(t)
    for (const name of ['.hidden', "a'b", 'two\nlines', '空 格']) { await fs.writeFile(path.join(remote, name), '') }
    await fs.mkdir(path.join(remote, '子目录'))
    await fs.symlink('.hidden', path.join(remote, 'link'))
    const result = await listRemote(shellExec, remote, new AbortController().signal)
    assert.deepEqual(result, await listLocal(remote))
    assert.ok(result.entries.some(x => x.name === 'two\nlines'))
    assert.equal(result.entries[0].kind, 'directory')
    await assert.rejects(listRemote(shellExec, path.join(remote, 'missing'), new AbortController().signal))
})

function scripted(parts) {
    return async () => ({
        stdout: Readable.from(parts.map(part => Buffer.from(part))),
        stderr: () => '', write: async () => {}, end: async () => {}, close: noop,
    })
}

test('SCP validates the requested name, peer acknowledgments, length and final command result before publishing', async t => {
    const [, , downloads] = await dirs(t)
    for (const parts of [
        ['C0600 2 ../other\nok\0SCP-PLUS-OK\n'],
        ['C0600 5 file\nxy'],
        ['C0600 2 file\nxy\x01read failed\n'],
        ['C0600 2 file\nxy\0'],
        ['D0755 0 file\n'],
    ]) {
        await assert.rejects(downloadFile(scripted(parts), '/file', downloads, noop, new AbortController().signal))
        assert.deepEqual(await fs.readdir(downloads), [])
    }
    const parts = ['C06', '00 3 fi', 'le\n\0', '\nx\0SCP-PLUS-', 'OK\n']
    await downloadFile(scripted(parts), '/file', downloads, noop, new AbortController().signal)
    assert.deepEqual(await fs.readFile(path.join(downloads, 'file')), Buffer.from([0, 10, 120]))
})

test('cancelling a running download removes the partial file', interop, async t => {
    const [, remote, downloads] = await dirs(t)
    await fs.writeFile(path.join(remote, 'large'), randomBytes(1024 * 1024))
    const controller = new AbortController()
    await assert.rejects(downloadFile(shellExec, path.join(remote, 'large'), downloads, n => {
        if (n > 0) { controller.abort() }
    }, controller.signal), /取消/)
    assert.deepEqual(await fs.readdir(downloads), [])
})

test('two uploads racing for a name publish exactly one complete copy', interop, async t => {
    const [local, remote, another] = await dirs(t)
    await fs.writeFile(path.join(local, 'same'), 'first')
    await fs.writeFile(path.join(another, 'same'), 'second')
    const results = await Promise.allSettled([local, another].map(dir => uploadFile(
        shellExec, path.join(dir, 'same'), remote, noop, new AbortController().signal,
    )))
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
    const winner = results[0].status === 'fulfilled' ? 'first' : 'second'
    assert.equal(await fs.readFile(path.join(remote, 'same'), 'utf8'), winner)
})

test('queue cancels a waiting file, keeps destinations fixed and continues after a failed transfer', interop, async t => {
    const [local, remote] = await dirs(t)
    const encode = name => ({ name, direction: 'upload', source: path.join(local, name), destination: remote })
    const requests = ['missing', 'skip', 'send'].map(encode)
    await fs.writeFile(requests[2].source, 'send this')
    const finished = new Promise(resolve => {
        const queue = new TransferQueue(shellExec, noop, job => {
            if (job.name === 'send') { resolve(queue) }
        })
        queue.add([...requests, requests[2]])
        queue.cancel(queue.jobs[1])
    })
    const queue = await finished
    assert.deepEqual(queue.jobs.map(job => job.state), ['failed', 'cancelled', 'done'])
    assert.deepEqual(await fs.readdir(remote), ['send'])
    assert.equal(queue.pending, 0)
    queue.clearFinished()
    assert.deepEqual(queue.jobs, [])
})

test('disconnecting the queue aborts the active upload and prevents queued uploads from starting', interop, async t => {
    const [local, remote] = await dirs(t)
    await fs.writeFile(path.join(local, 'large'), randomBytes(512 * 1024))
    let resolveFinished
    const finished = new Promise(resolve => { resolveFinished = resolve })
    const queue = new TransferQueue(shellExec, () => {
        const job = queue.jobs[0]
        if (job?.state === 'running' && job.total !== null && !job.controller.signal.aborted) {
            queue.stop('SSH 连接已断开')
        }
    }, resolveFinished)
    const requests = ['large', 'next'].map(name => ({ name, direction: 'upload', source: path.join(local, name), destination: remote }))
    queue.add(requests)
    await finished
    queue.add(requests)
    assert.deepEqual(queue.jobs.map(job => [job.state, job.error]), [
        ['failed', 'SSH 连接已断开'], ['failed', 'SSH 连接已断开'],
    ])
    // An interrupted remote scp exits and runs the shell cleanup trap asynchronously.
    for (let retries = 0; retries < 100 && (await fs.readdir(remote)).length; retries++) {
        await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.deepEqual(await fs.readdir(remote), [])
})

const { Endpoint } = require('../dist/operations')
const { transferItem } = require('../dist/transfer')
const { openText, saveText } = require('../dist/editor')
const { compareDirectories, syncRequests } = require('../dist/sync')

test('both panels manage named entries, links and permissions with literal paths', interop, async t => {
    const [local, remote] = await dirs(t)
    const signal = new AbortController().signal
    for (const [side, base] of [
        ['local', local],
        ['remote', remote],
    ]) {
        const endpoint = new Endpoint(side, shellExec)
        const folder = endpoint.child(base, "工作 '目录")
        await endpoint.mkdir(folder, signal)
        const file = endpoint.child(folder, '- notes $.txt'),
            moved = endpoint.child(folder, "new ' file")
        await endpoint.createFile(file, signal)
        await assert.rejects(endpoint.createFile(file, signal))
        await fs.writeFile(file, 'managed')
        await endpoint.permissions(file, 0o640, signal)
        assert.equal((await endpoint.stat(file, signal)).mode, 0o640)
        await endpoint.move(file, moved, signal)
        await endpoint.duplicate(moved, file, signal)
        assert.equal(await fs.readFile(file, 'utf8'), 'managed')
        await assert.rejects(endpoint.move(moved, file, signal))
        const link = endpoint.child(folder, 'link')
        await fs.symlink(base, link)
        await endpoint.remove(link, signal)
        await assert.rejects(endpoint.remove(endpoint.paths.parse(base).root, signal))
        assert.throws(() => endpoint.child(base, '../other'))
        await endpoint.remove(folder, signal)
        assert.deepEqual(await fs.readdir(base), [])
    }
})

test(
    'recursive transfer preserves hidden files, empty directories, times and selected conflict policy',
    interop,
    async t => {
        const [local, remote, downloads] = await dirs(t),
            signal = new AbortController().signal
        const source = path.join(local, 'tree')
        await fs.mkdir(path.join(source, 'empty'), { recursive: true })
        await fs.writeFile(path.join(source, '.test'), 'first')
        await fs.utimes(path.join(source, '.test'), 1000000000, 1000000000)
        await fs.symlink(local, path.join(source, 'loop'))
        const request = { name: 'tree', direction: 'upload', source, destination: remote, policy: 'skip' }
        const first = await transferItem(shellExec, request, noop, signal)
        assert.equal(first.files, 1)
        assert.equal(first.skipped, 1)
        assert.equal((await fs.stat(path.join(remote, 'tree', '.test'))).mtimeMs, 1000000000000)
        assert.equal((await fs.stat(path.join(remote, 'tree', 'empty'))).isDirectory(), true)
        await fs.writeFile(path.join(source, '.test'), 'second')
        await transferItem(shellExec, request, noop, signal)
        assert.equal(await fs.readFile(path.join(remote, 'tree', '.test'), 'utf8'), 'first')
        await transferItem(shellExec, { ...request, policy: 'replace' }, noop, signal)
        await transferItem(shellExec, { ...request, policy: 'keepBoth' }, noop, signal)
        assert.equal(await fs.readFile(path.join(remote, 'tree (1)', '.test'), 'utf8'), 'second')
        await transferItem(
            shellExec,
            { name: 'tree', direction: 'download', source: path.join(remote, 'tree'), destination: downloads },
            noop,
            signal,
        )
        assert.equal(await fs.readFile(path.join(downloads, 'tree', '.test'), 'utf8'), 'second')
        assert.ok((await fs.stat(path.join(downloads, 'tree', 'empty'))).isDirectory())
    },
)

test(
    'local and remote UTF-8 editor round trip preserves BOM, CRLF and mode; stale or binary edits are rejected',
    interop,
    async t => {
        const [local, remote] = await dirs(t),
            signal = new AbortController().signal
        for (const [side, base] of [
            ['local', local],
            ['remote', remote],
        ]) {
            const endpoint = new Endpoint(side, shellExec),
                p = path.join(base, "'config'.txt")
            await fs.writeFile(p, '\uFEFF甲\r\n乙\r\n', { mode: 0o640 })
            let doc = await openText(endpoint, p, signal)
            assert.equal(doc.text, '甲\n乙\n')
            doc = await saveText(endpoint, doc, '一\n二\n', signal)
            assert.equal(await fs.readFile(p, 'utf8'), '\uFEFF一\r\n二\r\n')
            assert.equal((await fs.stat(p)).mode & 0o777, 0o640)
            await fs.writeFile(p, 'external update')
            await assert.rejects(saveText(endpoint, doc, 'overwrite?', signal), /修改|变化/)
            assert.equal(await fs.readFile(p, 'utf8'), 'external update')
            await fs.writeFile(p, Buffer.from([0, 5, 13, 10]))
            await assert.rejects(openText(endpoint, p, signal), /二进制/)
        }
    },
)

test('sync previews first, applies selected differences, preserves unchecked rows and converges', interop, async t => {
    const [local, remote] = await dirs(t),
        signal = new AbortController().signal
    await fs.mkdir(path.join(local, 'nested'))
    await fs.writeFile(path.join(local, 'nested', '.dot'), 'abc')
    await fs.writeFile(path.join(local, 'skip'), 'leave')
    await fs.writeFile(path.join(local, 'diff'), 'new')
    await fs.writeFile(path.join(remote, 'diff'), 'old')
    await fs.writeFile(path.join(remote, 'extra'), 'keep')
    const compare = () => compareDirectories(shellExec, local, remote, 'upload', false, signal)
    const plan = await compare()
    assert.equal(await fs.readFile(path.join(remote, 'diff'), 'utf8'), 'old')
    assert.deepEqual(plan.rows.map(r => r.relative).sort(), ['diff', 'nested', 'nested/.dot', 'skip'])
    plan.rows.find(r => r.relative === 'skip').selected = false
    for (const job of syncRequests(shellExec, plan)) await job.execute(noop, signal)
    assert.deepEqual(
        (await compare()).rows.map(r => r.relative),
        ['skip'],
    )
    assert.equal(await fs.readFile(path.join(remote, 'extra'), 'utf8'), 'keep')
})

test('mirror refuses stale files and only deletes directories left empty by selected actions', interop, async t => {
    const [local, remote] = await dirs(t),
        signal = new AbortController().signal
    await fs.mkdir(path.join(remote, 'old'))
    await fs.writeFile(path.join(remote, 'old', 'keep'), 'data')
    await fs.writeFile(path.join(remote, 'x'), 'old')
    const plan = await compareDirectories(shellExec, local, remote, 'upload', true, signal)
    plan.rows.find(r => r.relative === 'old/keep').selected = false
    await fs.writeFile(path.join(remote, 'x'), 'new')
    const jobs = syncRequests(shellExec, plan)
    for (const job of jobs) await assert.rejects(job.execute(noop, signal))
    assert.equal(await fs.readFile(path.join(remote, 'old', 'keep'), 'utf8'), 'data')
    assert.equal(await fs.readFile(path.join(remote, 'x'), 'utf8'), 'new')
})

test(
    'two-way same-time differences need a direction; a replaced destination parent is never followed',
    interop,
    async t => {
        const [local, remote, outside] = await dirs(t),
            signal = new AbortController().signal
        for (const [base, content] of [
            [local, 'aaa'],
            [remote, 'bbb'],
        ]) {
            await fs.mkdir(path.join(base, 'dir'))
            const p = path.join(base, 'dir', 'config')
            await fs.writeFile(p, content)
            await fs.utimes(p, 1000000000, 1000000000)
        }
        const plan = await compareDirectories(shellExec, local, remote, 'both', false, signal)
        assert.equal(plan.rows[0].action, 'choose')
        assert.equal(syncRequests(shellExec, plan).length, 0)
        plan.rows[0].choice = 'upload'
        plan.rows[0].selected = true
        await fs.rename(path.join(remote, 'dir'), path.join(remote, 'backup'))
        await fs.symlink(outside, path.join(remote, 'dir'))
        await assert.rejects(syncRequests(shellExec, plan)[0].execute(noop, signal))
        assert.deepEqual(await fs.readdir(outside), [])
    },
)

test(
    'paused queue preserves order, supports prioritizing and retries failed jobs from the beginning',
    interop,
    async t => {
        const [local, remote] = await dirs(t)
        const calls = []
        const queue = new TransferQueue(shellExec, noop, job => calls.push(job.name))
        queue.togglePause()
        const request = name => ({ name, direction: 'upload', source: path.join(local, name), destination: remote })
        await fs.writeFile(path.join(local, 'b'), 'B')
        queue.add(['a', 'b'].map(request))
        queue.prioritize(queue.jobs[1])
        assert.deepEqual(
            queue.jobs.map(j => j.name),
            ['b', 'a'],
        )
        assert.equal(queue.jobs[0].state, 'waiting')
        queue.togglePause()
        async function idle() {
            while (queue.pending) await new Promise(r => setTimeout(r, 5))
        }
        await idle()
        await fs.writeFile(path.join(local, 'a'), 'A')
        queue.retry(queue.jobs[1])
        await idle()
        assert.deepEqual(calls, ['b', 'a', 'a'])
        assert.equal(await fs.readFile(path.join(remote, 'a'), 'utf8'), 'A')
    },
)

test('publication works on remote volumes without hard links and retains conflicting names', interop, async t => {
    const [local, remote] = await dirs(t)
    const signal = new AbortController().signal
    const bin = path.join(local, 'tools')
    await fs.mkdir(bin)
    await fs.writeFile(path.join(bin, 'ln'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
    const { shellQuote } = require('../dist/channel')
    const exec = (command, signal) => shellExec('export PATH=' + shellQuote(bin) + ':"$PATH"; ' + command, signal)
    const file = path.join(local, 'payload')
    await fs.writeFile(file, 'first')
    await uploadFile(exec, file, remote, noop, signal)
    await new Endpoint('remote', exec).createFile(path.join(remote, 'empty'), signal)
    await fs.writeFile(file, 'second')
    await assert.rejects(uploadFile(exec, file, remote, noop, signal))
    assert.equal(await fs.readFile(path.join(remote, 'payload'), 'utf8'), 'first')
    assert.deepEqual((await fs.readdir(remote)).sort(), ['empty', 'payload'])
})

test('a leaf deletion never recurses into a replacement directory on either panel', interop, async t => {
    const [local, remote] = await dirs(t)
    const signal = new AbortController().signal
    for (const [side, base] of [
        ['local', local],
        ['remote', remote],
    ]) {
        const directory = path.join(base, 'changed')
        await fs.mkdir(directory)
        await fs.writeFile(path.join(directory, 'preserve'), 'keep')
        await assert.rejects(new Endpoint(side, shellExec).remove(directory, signal, 'leaf'), /类型/)
        assert.equal(await fs.readFile(path.join(directory, 'preserve'), 'utf8'), 'keep')
    }
})

test('two-way synchronization uses the newer content and carries remote-only files back to local', interop, async t => {
    const [local, remote] = await dirs(t)
    const signal = new AbortController().signal
    const before = path.join(local, 'shared'),
        after = path.join(remote, 'shared')
    await fs.writeFile(before, 'old')
    await fs.writeFile(after, 'new')
    await fs.utimes(before, 1000000000, 1000000000)
    await fs.utimes(after, 1100000000, 1100000000)
    await fs.writeFile(path.join(remote, 'remote-only'), 'unique')
    const plan = await compareDirectories(shellExec, local, remote, 'both', false, signal)
    assert.deepEqual(
        plan.rows.map(r => r.action),
        ['download', 'download'],
    )
    for (const job of syncRequests(shellExec, plan)) {
        await job.execute(noop, signal)
    }
    assert.equal(await fs.readFile(before, 'utf8'), 'new')
    assert.equal(await fs.readFile(path.join(local, 'remote-only'), 'utf8'), 'unique')
    assert.equal((await compareDirectories(shellExec, local, remote, 'both', false, signal)).rows.length, 0)
})

test('an explicitly selected mirror removal processes nested directories after their contents', interop, async t => {
    const [local, remote] = await dirs(t)
    const signal = new AbortController().signal
    await fs.mkdir(path.join(remote, 'old', 'nested'), { recursive: true })
    await fs.writeFile(path.join(remote, 'old', 'nested', 'file'), 'remove')
    const plan = await compareDirectories(shellExec, local, remote, 'upload', true, signal)
    const jobs = syncRequests(shellExec, plan)
    assert.deepEqual(
        jobs.map(j => j.name),
        ['old/nested/file', 'old/nested', 'old'],
    )
    for (const job of jobs) {
        await job.execute(noop, signal)
    }
    assert.deepEqual(await fs.readdir(remote), [])
})
