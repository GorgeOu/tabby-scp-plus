import { t } from './i18n'
import { Readable } from 'node:stream'
import type { Observable } from 'rxjs'

interface NativeChannel {
    data$: Observable<Uint8Array>
    extendedData$: Observable<[number, Uint8Array]>
    eof$: Observable<void>
    closed$: Observable<void>
    requestExec(command: string): Promise<void>
    write(data: Uint8Array): Promise<void>
    eof(): Promise<void>
    close(): Promise<void>
}

/** Tabby's authenticated russh client. A separate channel is opened for each operation. */
export interface SessionClient {
    openSessionChannel(): Promise<unknown>
    activateChannel?(channel: unknown): Promise<NativeChannel>
    disconnect$?: Observable<void>
}

export interface RemoteProcess {
    stdout: Readable
    stderr(): string
    write(data: Buffer): Promise<void>
    end(): Promise<void>
    close(): void
}

export type Exec = (command: string, signal: AbortSignal) => Promise<RemoteProcess>
export class IncompleteReply extends Error {}

export function checkAbort(signal: AbortSignal): void {
    if (signal.aborted) {
        throw new Error(t('Operation cancelled'))
    }
}

export async function untilAbort<T>(action: Promise<T>, signal: AbortSignal): Promise<T> {
    let abort!: () => void
    const cancelled = new Promise<never>((_, reject) => {
        abort = () => reject(new Error(t('Operation cancelled')))
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) { abort() }
    })
    try {
        return await Promise.race([action, cancelled])
    } finally {
        signal.removeEventListener('abort', abort)
    }
}

export function sessionExec(client: SessionClient): Exec {
    return async (command, signal) => {
        checkAbort(signal)
        const opening = client.openSessionChannel().then(async ch => {
            if (client.activateChannel) { return client.activateChannel(ch) }
            // Earlier russh versions return the active channel directly.
            const active = ch as NativeChannel
            if (typeof active?.requestExec === 'function') { return active }
            throw new Error(t('This Tabby SSH backend does not support command channels'))
        })
        const channel = await untilAbort(opening.then(ch => {
            if (signal.aborted) { void ch.close().catch(() => {}) }
            return ch
        }), signal)
        const stdout = new Readable({ read() {} })
        // The first response can arrive while requestExec is still resolving.
        stdout.on('error', () => {})
        const errors: Buffer[] = []
        let errorBytes = 0
        const fail = (err: Error) => { stdout.destroy(err) }
        let endPending: NodeJS.Immediate | undefined
        let outputEnded = false
        // russh delivers data and terminal notifications through different native callbacks.
        // Drain callbacks already queued in this turn before ending the Node stream.
        const end = () => {
            if (!outputEnded && !endPending) {
                endPending = setImmediate(() => {
                    endPending = undefined
                    outputEnded = true
                    if (!stdout.destroyed) { stdout.push(null) }
                })
            }
        }
        const subscriptions = [
            channel.data$.subscribe({ next: data => {
                // russh delivers push events without a pause API. Bound unread data on slow disks.
                if (stdout.readableLength + data.length > 64 * 1024 * 1024) {
                    fail(new Error(t('The receive buffer is full because the local disk cannot keep up')))
                } else if (!stdout.destroyed && !outputEnded) {
                    stdout.push(Buffer.from(data))
                }
            }, error: fail }),
            channel.extendedData$.subscribe({ next: ([kind, data]) => {
                if (kind === 1 && errorBytes < 8192) {
                    const part = Buffer.from(data.subarray(0, 8192 - errorBytes))
                    errors.push(part)
                    errorBytes += part.length
                }
            }, error: fail }),
            channel.eof$.subscribe({ next: end, error: fail }),
            channel.closed$.subscribe({ next: end, error: fail }),
        ]
        let closed = false
        const close = () => {
            if (closed) { return }
            closed = true
            if (endPending) { clearImmediate(endPending) }
            signal.removeEventListener('abort', abort)
            for (const subscription of subscriptions) { subscription.unsubscribe() }
            stdout.destroy()
            void channel.close().catch(() => {})
        }
        const abort = () => { fail(new Error(t('Operation cancelled'))); close() }
        signal.addEventListener('abort', abort, { once: true })
        try {
            checkAbort(signal)
            await untilAbort(channel.requestExec(command), signal)
            return {
                stdout, close,
                stderr: () => Buffer.concat(errors).toString('utf8').trim(),
                write: data => untilAbort(channel.write(data), signal),
                end: () => untilAbort(channel.eof(), signal),
            }
        } catch (error) {
            close()
            throw error
        }
    }
}

export async function withProcess<T>(
    exec: Exec, command: string, signal: AbortSignal, run: (proc: RemoteProcess) => Promise<T>,
): Promise<T> {
    const proc = await exec('sh -c ' + shellQuote(command), signal)
    try {
        return await run(proc)
    } catch (error) {
        checkAbort(signal)
        const details = proc.stderr()
        if (details) {
            const message = t('{message}: {details}', { message: error instanceof Error ? error.message : String(error), details })
            throw error instanceof IncompleteReply ? new IncompleteReply(message) : new Error(message)
        }
        throw error
    } finally {
        proc.close()
    }
}

export function shellQuote(value: string): string {
    if (value.includes('\0')) { throw new Error(t('The path contains an invalid character')) }
    return "'" + value.replace(/'/g, "'\\''") + "'"
}
