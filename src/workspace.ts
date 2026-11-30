import { t, uiLanguage, type MessageKey } from './i18n'
import { ChangeDetectorRef, Component, Inject, Injector, NgZone, type OnInit, ViewChild } from '@angular/core'
import { readFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { BaseTabComponent, LocaleService, PlatformService } from 'tabby-core'
import type { SSHTabComponent } from 'tabby-ssh/typings/components/sshTab.component'
import { type Exec, sessionExec } from './channel'
import type { Backend, Protocol } from './backend'
import { SftpFiles } from './sftp'
import { type FileAction, ManagerDialogs } from './dialogs'
import type { Entry } from './files'
import { Endpoint } from './operations'
import { Pane } from './pane'
import { type State, type Transfer, TransferQueue } from './queue'
import type { Policy, Request } from './transfer'

export type Connection = NonNullable<SSHTabComponent['sshSession']>
export function profileKey(profile: Connection['profile'], authUsername?: string | null): string {
    const { host, port, user } = profile.options
    return JSON.stringify([profile.id, host, port ?? 22, authUsername || user])
}
export function savedProtocol(key: string): Protocol {
    try { if (localStorage.getItem('tabby-scp-plus.protocol.' + key) === 'SFTP') { return 'SFTP' } } catch {}
    return 'SCP'
}

@Component({
    selector: 'scp-workspace',
    template: readFileSync(path.join(__dirname, 'workspace.html'), 'utf8'),
    styles: [readFileSync(path.join(__dirname, 'workspace.css'), 'utf8')],
})
export class ScpWorkspace extends BaseTabComponent implements OnInit {
    @ViewChild(ManagerDialogs, { static: true }) dialogs!: ManagerDialogs
    connection!: Connection
    startPath = '~'
    initialProtocol?: Protocol
    protocol: Protocol = 'SCP'
    readonly t = t
    readonly uiLanguage = uiLanguage
    readonly protocolGroup = 'tabby-transfer-' + randomUUID()
    readonly local = new Pane('local')
    remote = new Pane('remote')
    readonly panes = [this.local, this.remote]
    active = this.local
    readonly states: Record<State, MessageKey> = {
        waiting: 'Waiting', running: 'Transferring', done: 'Completed', skipped: 'Skipped', failed: 'Failed', cancelled: 'Cancelled',
    }
    readonly actions: { key: FileAction; name: MessageKey; icon: string; hotkey?: string }[] = [
        { key: 'create', name: 'New file', icon: 'fa-file-medical' }, { key: 'mkdir', name: 'New folder', icon: 'fa-folder-plus', hotkey: 'F7' },
        { key: 'edit', name: 'Edit', icon: 'fa-pen', hotkey: 'F4' }, { key: 'rename', name: 'Rename', icon: 'fa-i-cursor', hotkey: 'F2' },
        { key: 'copy', name: 'Copy to', icon: 'fa-copy' }, { key: 'move', name: 'Move to', icon: 'fa-share', hotkey: 'F6' },
        { key: 'properties', name: 'Properties', icon: 'fa-info-circle' }, { key: 'remove', name: 'Delete', icon: 'fa-trash-alt', hotkey: 'F8' },
    ]
    readonly entryKey = (_: number, entry: Entry) => entry.name
    queue!: TransferQueue
    connected = true
    sftpClosed: Promise<void> = Promise.resolve()
    endpoint = ''
    showHidden = false
    policy: Policy = 'skip'
    preserve = true
    announcement = ''
    dropPane?: Pane
    private drag?: { pane: Pane; requests: Request[] }
    private scp!: Exec
    private sftp!: SftpFiles
    private profileKey = ''
    private readonly lastPaths = new Map<Protocol, string>()
    private readonly platform: PlatformService
    private readonly zone: NgZone
    private disposed = false
    private readonly refreshTimers = new Map<Pane, ReturnType<typeof setTimeout>>()

    constructor(@Inject(Injector) injector: Injector, @Inject(ChangeDetectorRef) private changes: ChangeDetectorRef) {
        super(injector)
        this.platform = injector.get(PlatformService)
        this.zone = injector.get(NgZone)
        this.subscribeUntilDestroyed(injector.get(LocaleService).localeChanged$, () => this.changes.markForCheck())
    }

    ngOnInit(): void {
        const { host, port, user } = this.connection.profile.options
        const account = this.connection.authUsername || user
        this.endpoint = (account ? account + '@' : '') + host + (port && port !== 22 ? ':' + port : '')
        this.icon = 'fas fa-exchange-alt'
        const client = this.connection.ssh
        this.scp = sessionExec(client)
        this.sftp = new SftpFiles(async () => {
            if (typeof client?.activateSFTP !== 'function') { throw new Error(t('This SSH backend does not support SFTP channels')) }
            return client.activateSFTP(await client.openSessionChannel())
        })
        this.queue = new TransferQueue(this.scp, () => this.redraw(), job => this.onFinished(job))
        this.profileKey = profileKey(this.connection.profile, account)
        this.protocol = this.initialProtocol ?? savedProtocol(this.profileKey)
        this.local.initBookmarks('local')
        this.openRemote()
        this.subscribeUntilDestroyed(this.connection.willDestroy$, () => {
            this.connected = false; this.remote.read?.abort()
            this.dialogs?.disconnect(); this.queue.stop(t('SSH disconnected')); this.redraw()
        })
        void this.navigate(this.local, homedir())
    }

    private get backend(): Backend { return this.protocol === 'SFTP' ? this.sftp : this.scp }

    private openRemote(): void {
        this.setTitle(this.protocol + ' · ' + (this.connection.profile.name || this.connection.profile.options.host))
        this.remote.initBookmarks((this.protocol === 'SFTP' ? 'sftp.' : '') + this.profileKey)
        void this.navigate(this.remote, this.lastPaths.get(this.protocol) ?? (this.protocol === 'SFTP' ? '~' : this.startPath))
    }

    chooseProtocol(protocol: Protocol): void {
        if (protocol === this.protocol || !this.connected || this.dialogs?.isOpen) { return }
        this.dragEnd()
        this.remote.read?.abort()
        clearTimeout(this.refreshTimers.get(this.remote))
        this.refreshTimers.delete(this.remote)
        if (this.remote.path) { this.lastPaths.set(this.protocol, this.remote.path) }
        const wasActive = this.active === this.remote
        this.protocol = protocol
        this.remote = new Pane('remote')
        this.panes[1] = this.remote
        if (wasActive) { this.active = this.remote }
        this.openRemote()
    }

    private redraw(): void { if (!this.disposed) { this.zone.run(() => this.changes.detectChanges()) } }
    private fs(pane: Pane): Endpoint { return new Endpoint(pane.side, this.backend) }

    async navigate(pane: Pane, target: string, historyIndex?: number): Promise<void> {
        if (!target || (pane === this.remote && !this.connected)) { return }
        pane.read?.abort()
        const read = new AbortController()
        pane.read = read; pane.loading = true; pane.error = ''
        try {
            const fs = this.fs(pane)
            const dest = pane === this.local ? await realpath(target === '~' || target.startsWith('~/')
                ? path.join(homedir(), target.slice(2)) : path.resolve(pane.path || homedir(), target))
                : fs.resolve(pane.path || '/', target)
            const dir = await fs.list(dest, read.signal)
            if (!read.signal.aborted) {
                pane.accept(dir, this.showHidden, historyIndex)
                if (pane === this.remote) {
                    try { localStorage.setItem('tabby-scp-plus.protocol.' + this.profileKey, this.protocol) } catch {}
                }
            }
        } catch (e) {
            if (!read.signal.aborted) { pane.error = t('Could not open “{path}”: {error}', { path: target, error: e instanceof Error ? e.message : String(e) }); pane.draft = pane.path || target }
        } finally {
            if (pane.read === read) { pane.loading = false; this.redraw() }
        }
    }

    history(pane: Pane, offset: number): void {
        const index = pane.index + offset
        if (pane.history[index]) { void this.navigate(pane, pane.history[index], index) }
    }
    openDirectory(pane: Pane, name: string): void { void this.navigate(pane, this.fs(pane).resolve(pane.path, name === '..' ? '..' : './' + name)) }
    async pickLocal(): Promise<void> {
        const dir = await this.platform.pickDirectory()
        if (dir && !this.disposed) { await this.navigate(this.local, dir) }
    }
    toggleHidden(): void {
        this.showHidden = !this.showHidden
        for (const pane of this.panes) { pane.filter(this.showHidden) }
    }
    select(pane: Pane, name: string, checked: boolean): void {
        if (checked) { pane.selected.add(name) } else { pane.selected.delete(name) }
    }

    available(key: FileAction, pane = this.active): boolean {
        if (!pane.path || pane.loading || (pane === this.remote && !this.connected)) { return false }
        if (key === 'mkdir' || key === 'create') { return true }
        if (key === 'remove' || key === 'move' || key === 'copy') { return pane.selected.size > 0 }
        return pane.selected.size === 1 && (key !== 'edit' || pane.selection[0]?.kind === 'file')
    }
    act(key: FileAction, pane = this.active): void {
        if (this.available(key, pane)) { this.dialogs.openAction(key, this.fs(pane), pane.path, pane.selection) }
    }
    editEntry(pane: Pane, entry: Entry): void {
        if (entry.kind === 'directory') { this.openDirectory(pane, entry.name); return }
        pane.selected = new Set([entry.name])
        this.act(entry.kind === 'file' ? 'edit' : 'properties', pane)
    }
    sync(): void {
        if (this.connected && this.local.path && this.remote.path) { this.dialogs.openSync(this.backend, this.local.path, this.remote.path) }
    }
    canTransfer(pane: Pane): boolean {
        return this.connected && !!this.local.path && !!this.remote.path && !this.local.loading && !this.remote.loading &&
            pane.selected.size > 0 && pane.selection.every(e => e.kind === 'directory' || e.kind === 'file')
    }
    private requests(pane: Pane, entries: Entry[]): Request[] {
        return entries.map(({ name }) => ({ name, source: this.fs(pane).child(pane.path, name),
            destination: pane === this.local ? this.remote.path : this.local.path, direction: pane === this.local ? 'upload' : 'download',
            policy: this.policy, preserve: this.preserve }))
    }
    enqueue(requests: Request[]): void { this.zone.runOutsideAngular(() => this.queue.add(requests, this.backend)) }
    transfer(pane: Pane): void {
        if (!this.canTransfer(pane)) { return }
        const requests = this.requests(pane, pane.selection)
        pane.selected.clear(); this.enqueue(requests)
    }
    dragStart(event: DragEvent, pane: Pane, entry: Entry): void {
        if (!this.connected || !event.dataTransfer) { event.preventDefault(); return }
        const rows = pane.selected.has(entry.name) ? pane.selection : [entry]
        if (!rows.every(e => e.kind === 'file' || e.kind === 'directory')) { event.preventDefault(); return }
        this.drag = { pane, requests: this.requests(pane, rows) }
        event.dataTransfer.setData('application/x-tabby-scp', 'selection')
        event.dataTransfer.effectAllowed = 'copy'
    }
    dragOver(event: DragEvent, pane: Pane): void {
        if (this.connected && pane.path && (this.drag ? this.drag.pane !== pane : pane === this.remote && event.dataTransfer?.types.includes('Files'))) {
            event.preventDefault(); this.dropPane = pane
        }
    }
    dragEnd(): void { this.drag = undefined; this.dropPane = undefined }
    drop(event: DragEvent, pane: Pane): void {
        event.preventDefault()
        try {
            if (!this.connected || !pane.path || pane.loading) { return }
            if (this.drag && this.drag.pane !== pane) {
                this.enqueue(this.drag.requests.map(r => ({ ...r, destination: pane.path })))
            } else if (!this.drag && pane === this.remote && event.dataTransfer?.files.length) {
                const utils = require('electron').webUtils
                const requests: Request[] = []
                for (const file of Array.from(event.dataTransfer.files)) {
                    const src: string = utils?.getPathForFile?.(file) || (file as File & { path?: string }).path || ''
                    if (!path.isAbsolute(src)) { throw new Error(t('Could not get the local path of the dropped file')) }
                    requests.push({ name: path.basename(src), source: src, destination: pane.path, direction: 'upload',
                        policy: this.policy, preserve: this.preserve })
                }
                this.enqueue(requests)
            }
        } catch (e) { pane.error = e instanceof Error ? e.message : String(e) } finally { this.dragEnd() }
    }
    context(event: MouseEvent, pane: Pane, entry: Entry): void {
        event.preventDefault(); this.active = pane
        if (!pane.selected.has(entry.name)) { pane.selected = new Set([entry.name]) }
        void this.platform.popupContextMenu([
            { label: pane === this.local ? t('Upload selected') : t('Download selected'), enabled: this.canTransfer(pane), click: () => this.transfer(pane) },
            ...this.actions.map(a => ({ label: t(a.name), enabled: this.available(a.key, pane), click: () => this.act(a.key, pane) })),
        ], event)
    }
    key(event: KeyboardEvent): void {
        const el = event.target as HTMLElement
        if (!el.closest('.file-list') || el.closest('dialog,textarea,select,input:not([type=checkbox])') || event.altKey) { return }
        const pane = this.active
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') { pane.all(true) }
        else if (event.ctrlKey || event.metaKey) { return }
        else if (event.key === 'F5') { this.transfer(pane) }
        else if (event.key === 'Backspace' && pane.path) { this.openDirectory(pane, '..') }
        else {
            const action = event.key === 'Delete' ? 'remove' : this.actions.find(a => a.hotkey === event.key)?.key
            if (!action) { return }
            this.act(action, pane)
        }
        event.preventDefault(); event.stopPropagation()
    }

    refresh(pane?: Pane): void {
        for (const p of pane ? [pane] : this.panes) {
            if (p.path && !p.loading && p.draft === p.path) { void this.navigate(p, p.path) }
        }
    }
    private onFinished(job: Transfer): void {
        if (this.disposed) { return }
        this.announcement = t('{name}, {state}', { name: job.name, state: t(this.states[job.state]) })
        if (job.direction === 'upload' && job.protocol !== this.protocol) { return }
        const pane = job.direction === 'upload' ? this.remote : this.local
        clearTimeout(this.refreshTimers.get(pane))
        this.refreshTimers.set(pane, setTimeout(() => this.refresh(pane), 160))
    }
    formatBytes(size: number): string {
        const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
        let n = size, unit = 0
        while (n >= 1024 && unit < units.length - 1) { n /= 1024; unit++ }
        return n.toLocaleString(uiLanguage(), { maximumFractionDigits: unit ? 1 : 0 }) + ' ' + units[unit]
    }
    async canClose(): Promise<boolean> {
        if (!this.queue?.pending && !this.dialogs?.dirty && !this.dialogs?.busy) { return true }
        const result = await this.platform.showMessageBox({ type: 'warning', message: t('Close the file manager?'),
            detail: t('Unsaved edits will be lost and unfinished operations will be cancelled.'), buttons: [t('Go back'), t('Close')], defaultId: 0, cancelId: 0 })
        return result.response === 1
    }
    destroy(skipDestroyedEvent = false): void {
        if (this.disposed) { return }
        this.disposed = true
        for (const pane of this.panes) { pane.read?.abort() }
        for (const timer of this.refreshTimers.values()) { clearTimeout(timer) }
        this.queue?.stop()
        this.sftpClosed = this.sftp?.close() ?? Promise.resolve()
        super.destroy(skipDestroyedEvent)
    }
}
