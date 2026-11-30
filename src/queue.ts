import type { Backend, Protocol } from './backend'
import { type Request, transferItem } from './transfer'
export type { Request, Direction } from './transfer'

export type State = 'waiting' | 'running' | 'done' | 'skipped' | 'failed' | 'cancelled'
export interface Transfer extends Request {
    backend: Backend
    protocol: Protocol
    state: State
    bytes: number
    total: number | null
    error: string
    current: string
    speed: number
    skipped: number
    controller: AbortController
}

export class TransferQueue {
    jobs: Transfer[] = []
    paused = false
    private draining = false
    private stopped = false

    constructor(private defaultBackend: Backend, private changed: () => void, private finished: (job: Transfer) => void) {}

    get pending(): number {
        return this.jobs.filter(job => job.state === 'waiting' || job.state === 'running').length
    }

    add(requests: Request[], backend = this.defaultBackend): void {
        if (this.stopped) { return }
        const protocol = typeof backend === 'function' ? 'SCP' : 'SFTP'
        for (const request of requests) {
            const duplicate = this.jobs.some(job => (job.state === 'waiting' || job.state === 'running') &&
                job.protocol === protocol && job.direction === request.direction && job.label === request.label &&
                job.source === request.source && job.destination === request.destination)
            if (!duplicate) {
                this.jobs.push({ ...request, backend, protocol, state: 'waiting', bytes: 0, total: null, error: '', current: '', speed: 0, skipped: 0, controller: new AbortController() })
            }
        }
        this.changed()
        if (!this.draining && !this.paused) { void this.drain() }
    }

    togglePause(): void {
        if (this.stopped) { return }
        this.paused = !this.paused
        this.changed()
        if (!this.paused && !this.draining) { void this.drain() }
    }

    retry(job: Transfer): void {
        if (this.stopped || (job.state !== 'failed' && job.state !== 'cancelled')) { return }
        const { name, direction, source, destination, policy, preserve, label, execute } = job
        this.add([{ name, direction, source, destination, policy, preserve, label, execute }], job.backend)
    }

    prioritize(job: Transfer): void {
        if (job.state !== 'waiting' || job.execute) { return }
        const index = this.jobs.indexOf(job)
        const first = this.jobs.findIndex(item => item.state === 'waiting')
        if (index > first && first >= 0) {
            this.jobs.splice(index, 1)
            this.jobs.splice(first, 0, job)
            this.changed()
        }
    }

    cancel(job: Transfer, reason = ''): void {
        if (job.state !== 'waiting' && job.state !== 'running') { return }
        job.error = reason
        if (job.state === 'waiting') { job.state = reason ? 'failed' : 'cancelled' }
        job.controller.abort()
        this.changed()
    }

    stop(reason = ''): void {
        this.stopped = true
        for (const job of this.jobs) { this.cancel(job, reason) }
    }

    clearFinished(): void {
        this.jobs = this.jobs.filter(job => job.state === 'waiting' || job.state === 'running')
        this.changed()
    }

    private async drain(): Promise<void> {
        this.draining = true
        try {
            while (!this.paused && !this.stopped) {
                const job = this.jobs.find(item => item.state === 'waiting')
                if (!job) { break }
                await this.run(job)
            }
        } finally {
            this.draining = false
        }
    }

    private async run(job: Transfer): Promise<void> {
        job.state = 'running'
        this.changed()
        let lastPaint = 0
        const start = Date.now()
        try {
            const execute = job.execute ?? ((progress, signal) => transferItem(job.backend, job, progress, signal))
            const result = await execute((bytes, total, current) => {
                job.bytes = bytes
                job.total = total
                job.current = current ?? ''
                job.speed = bytes * 1000 / Math.max(1, Date.now() - start)
                if (Date.now() - lastPaint >= 100 || bytes === total) {
                    lastPaint = Date.now()
                    this.changed()
                }
            }, job.controller.signal)
            job.skipped = result.skipped
            job.state = !result.files && !result.directories && result.skipped ? 'skipped' : 'done'
        } catch (error) {
            if (job.controller.signal.aborted && !job.error) {
                job.state = 'cancelled'
            } else {
                job.state = 'failed'
                job.error ||= error instanceof Error ? error.message : String(error)
            }
        }
        this.finished(job)
        this.changed()
    }
}
