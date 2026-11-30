import { t } from './i18n'
import { randomUUID } from 'node:crypto'
import { checkAbort, type Exec, IncompleteReply, withProcess } from './channel'

/** Only safe for queries. A lost reply to a mutation must be reconciled separately. */
export async function readOnly<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
    try { return await read() } catch (error) {
        checkAbort(signal)
        if (!(error instanceof IncompleteReply)) { throw error }
        return read()
    }
}

/** Read the command's own response before releasing the remote shell. SSH EOF and data
 * arrive through separate russh callbacks, so channel teardown is not a response delimiter. */
export function shellOutput(exec: Exec, script: string, signal: AbortSignal, limit = 16384): Promise<Buffer> {
    const tag = 'TABBY-CTL-' + randomUUID()
    const start = Buffer.from(tag + '-BEGIN;'), end = Buffer.from(tag + '-END:')
    const wrapped = `printf '%s' '${start}'
(
${script}
)
tabby_status=$?
printf '%s%d;' '${end}' "$tabby_status"
# BusyBox ash and bash have timed read. On dash, use timeout when available.
IFS= read -r -t 3 tabby_ack 2>/dev/null
if [ "$?" -eq 2 ]; then
    if command -v timeout >/dev/null 2>&1; then timeout 3 sh -c 'IFS= read -r tabby_ack' 2>/dev/null
    else sleep 1 2>/dev/null || :; fi
fi`
    return withProcess(exec, wrapped, signal, async proc => {
        const parts: Buffer[] = []
        let bytes = 0, skipped = 0, started = false
        let carry = Buffer.alloc(0)
        const append = (data: Buffer) => {
            if (!data.length) { return }
            bytes += data.length
            if (bytes > limit) { throw new Error(t('The remote response is too large. Open a subfolder directly.')) }
            parts.push(data)
        }
        for await (const chunk of proc.stdout) {
            checkAbort(signal)
            let data: Buffer = carry.length ? Buffer.concat([carry, chunk]) : chunk
            if (!started) {
                const at = data.indexOf(start)
                if (at < 0) {
                    const keep = Math.min(start.length - 1, data.length)
                    skipped += data.length - keep
                    if (skipped > 65536) { throw new IncompleteReply(t('Missing SSH command start marker')) }
                    carry = data.subarray(data.length - keep)
                    continue
                }
                if (skipped + at > 65536) { throw new IncompleteReply(t('Too much output before the SSH command start marker')) }
                started = true
                data = data.subarray(at + start.length)
            }
            const at = data.indexOf(end)
            if (at < 0) {
                const split = Math.max(0, data.length - end.length + 1)
                append(data.subarray(0, split))
                carry = data.subarray(split)
                continue
            }
            append(data.subarray(0, at))
            const status = data.subarray(at + end.length)
            const stop = status.indexOf(59) // ';' terminates the numeric exit status.
            if (stop < 0 && status.length <= 3) { carry = data.subarray(at); continue }
            if (stop < 1 || stop > 3 || !/^\d+$/u.test(status.subarray(0, stop).toString('latin1'))) {
                throw new IncompleteReply(t('Incomplete SSH command status'))
            }
            const code = Number(status.subarray(0, stop).toString('latin1'))
            // withProcess closes the channel after this receipt. An already closed peer
            // may never answer a separate EOF request.
            if (code) { throw new Error(t('Remote command failed (exit code {code})', { code })) }
            return Buffer.concat(parts, bytes)
        }
        throw new IncompleteReply(t('The SSH channel closed before the complete command response arrived'))
    })
}
