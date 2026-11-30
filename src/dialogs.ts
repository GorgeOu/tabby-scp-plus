import {
    ChangeDetectorRef,
    Component,
    type ElementRef,
    EventEmitter,
    Inject,
    NgZone,
    Output,
    ViewChild,
} from '@angular/core'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Backend } from './backend'
import { openText, saveText, type TextDocument } from './editor'
import type { Entry } from './files'
import { Endpoint } from './operations'
import { compareDirectories, type Comparison, type Difference, type SyncMode, syncRequests } from './sync'
import type { Request } from './transfer'

export type FileAction = 'create' | 'mkdir' | 'rename' | 'copy' | 'move' | 'remove' | 'properties' | 'edit'
const titles = {
    create: '新建文件',
    mkdir: '新建文件夹',
    rename: '重命名',
    copy: '复制到',
    move: '移动到',
    remove: '删除所选条目',
    properties: '属性',
    edit: '文本编辑器',
    sync: '比较与同步',
}

@Component({
    selector: 'scp-dialogs',
    template: readFileSync(join(__dirname, 'dialogs.html'), 'utf8'),
    styles: [readFileSync(join(__dirname, 'dialogs.css'), 'utf8')],
})
export class ManagerDialogs {
    @ViewChild('modal', { static: true }) private modal!: ElementRef<HTMLDialogElement>
    @Output() refreshed = new EventEmitter<void>()
    @Output() queued = new EventEmitter<Request[]>()
    readonly titles = titles
    action: FileAction | 'sync' = 'create'
    endpoint!: Endpoint
    directory = ''
    items: Entry[] = []
    field = ''
    permission = ''
    hash = ''
    doc?: TextDocument
    text = ''
    busy = false
    cancellable = false
    offline = false
    error = ''
    status = ''
    discard?: 'close' | 'reload'
    localRoot = ''
    remoteRoot = ''
    mode: SyncMode = 'upload'
    mirror = false
    allowDelete = false
    plan?: Comparison
    private work?: AbortController
    private alive = true
    private serial = 0

    constructor(
        @Inject(ChangeDetectorRef) private changes: ChangeDetectorRef,
        @Inject(NgZone) private zone: NgZone,
    ) {}

    get dirty(): boolean {
        return !!this.doc && this.text !== this.doc.text
    }
    get isOpen(): boolean { return !!this.modal?.nativeElement.open }
    get title(): string {
        return titles[this.action]
    }
    get first(): Entry | undefined {
        return this.items[0]
    }
    get needsName(): boolean {
        return ['create', 'mkdir', 'rename', 'copy', 'move'].includes(this.action)
    }
    get showMode(): boolean {
        return (
            this.action === 'properties' &&
            (this.first?.kind === 'file' || this.first?.kind === 'directory') &&
            (this.endpoint.side === 'remote' || process.platform !== 'win32')
        )
    }
    get selectedRows(): Difference[] {
        return (
            this.plan?.rows.filter(
                row => row.selected && row.action !== 'blocked' && (row.action !== 'choose' || row.choice),
            ) ?? []
        )
    }
    get hasDeletions(): boolean {
        return this.selectedRows.some(row => row.action.startsWith('remove'))
    }

    private draw(): void {
        if (this.alive) {
            this.zone.run(() => this.changes.detectChanges())
        }
    }

    private begin(action: FileAction | 'sync', endpoint: Endpoint, directory: string, items: Entry[]): void {
        this.serial++
        this.work?.abort()
        this.work = undefined
        this.busy = false
        this.action = action
        this.endpoint = endpoint
        this.directory = directory
        this.items = [...items]
        this.field = action === 'rename' ? items[0].name : ''
        this.permission = items[0]?.mode != null ? (items[0].mode & 0o777).toString(8).padStart(3, '0') : ''
        this.error = ''
        this.status = ''
        this.hash = ''
        this.text = ''
        this.doc = undefined
        this.plan = undefined
        this.allowDelete = false
        this.mirror = false
        this.offline = false
        this.discard = undefined
        this.draw()
        this.modal.nativeElement.showModal()
    }

    openAction(action: FileAction, endpoint: Endpoint, directory: string, items: Entry[]): void {
        if (this.modal.nativeElement.open) {
            return
        }
        this.begin(action, endpoint, directory, items)
        if (action === 'edit') {
            void this.loadEditor()
        }
    }

    openSync(backend: Backend, localRoot: string, remoteRoot: string): void {
        if (this.modal.nativeElement.open) {
            return
        }
        this.localRoot = localRoot
        this.remoteRoot = remoteRoot
        this.mode = 'upload'
        this.begin('sync', new Endpoint('remote', backend), remoteRoot, [])
    }

    private async perform(work: (signal: AbortSignal) => Promise<void>, cancellable = false): Promise<void> {
        if (this.busy || this.offline || !this.modal.nativeElement.open) {
            return
        }
        this.busy = true
        this.error = ''
        this.status = ''
        this.cancellable = cancellable
        const controller = new AbortController(),
            token = this.serial
        this.work = controller
        this.draw()
        try {
            await work(controller.signal)
        } catch (e) {
            if (this.serial === token && !this.offline) {
                this.error = e instanceof Error ? e.message : String(e)
            }
        } finally {
            if (this.serial === token) {
                this.work = undefined
                this.busy = false
                this.draw()
            }
        }
    }

    private pathOf(item: Entry): string {
        return this.endpoint.child(this.directory, item.name)
    }

    async submitAction(): Promise<void> {
        await this.perform(async signal => {
            const fs = this.endpoint,
                base = this.directory
            if (this.needsName && !this.field) {
                throw new Error('请输入名称或目标路径')
            }
            if (this.action === 'mkdir' || this.action === 'create') {
                const target = fs.child(base, this.field)
                if (this.action === 'mkdir') {
                    await fs.mkdir(target, signal)
                } else {
                    await fs.createFile(target, signal)
                }
            } else if (this.action === 'rename') {
                await fs.move(this.pathOf(this.items[0]), fs.child(base, this.field), signal)
            } else if (this.action === 'properties') {
                if (!/^[0-7]{3}$/u.test(this.permission)) {
                    throw new Error('权限需要三个八进制数字，例如 644')
                }
                await fs.permissions(this.pathOf(this.items[0]), parseInt(this.permission, 8), signal)
            } else {
                let target = ''
                let isDir = false
                if (this.action !== 'remove') {
                    target = fs.resolve(base, this.field)
                    isDir = (await fs.stat(target, signal))?.kind === 'directory'
                    if (this.items.length > 1 && !isDir) {
                        throw new Error('多选操作的目标必须是已有目录')
                    }
                }
                const initialCount = this.items.length
                try {
                    for (const item of [...this.items]) {
                        const from = this.pathOf(item)
                        const now = await fs.stat(from, signal)
                        if (
                            !now ||
                            now.kind !== item.kind ||
                            (item.kind === 'file' && (item.size !== now.size || item.mtime !== now.mtime))
                        ) {
                            throw new Error('所选条目已变化，请刷新后重试：' + item.name)
                        }
                        if (this.action === 'remove') {
                            await fs.remove(from, signal, item.kind === 'directory' ? 'tree' : 'leaf')
                        } else {
                            const dest = isDir ? fs.child(target, item.name) : target
                            if (this.action === 'copy') {
                                await fs.duplicate(from, dest, signal)
                            } else {
                                await fs.move(from, dest, signal)
                            }
                        }
                        this.items = this.items.filter(x => x !== item)
                    }
                } catch (error) {
                    if (this.items.length < initialCount) {
                        this.refreshed.emit()
                    }
                    throw error
                }
            }
            this.refreshed.emit()
            this.modal.nativeElement.close()
        })
    }

    async calculateHash(): Promise<void> {
        await this.perform(async signal => {
            this.hash = await this.endpoint.digest(this.pathOf(this.items[0]), signal)
        }, true)
    }

    async loadEditor(): Promise<void> {
        this.discard = undefined
        await this.perform(async signal => {
            const doc = await openText(this.endpoint, this.pathOf(this.items[0]), signal)
            if (signal.aborted) {
                return
            }
            this.doc = doc
            this.text = doc.text
        }, true)
    }

    async save(): Promise<void> {
        if (!this.doc || !this.dirty) {
            return
        }
        const doc = this.doc
        await this.perform(async signal => {
            this.doc = await saveText(this.endpoint, doc, this.text, signal)
            this.status = '已保存'
            this.refreshed.emit()
        })
    }

    reload(): void {
        if (this.dirty) {
            this.discard = 'reload'
        } else {
            void this.loadEditor()
        }
    }

    syncOptions(mode: SyncMode, mirror: boolean): void {
        this.mode = mode
        this.mirror = mode !== 'both' && mirror
        this.plan = undefined
        this.allowDelete = false
    }

    async compare(): Promise<void> {
        this.plan = undefined
        this.allowDelete = false
        await this.perform(async signal => {
            this.status = '正在扫描目录…'
            this.draw()
            let last = 0
            const plan = await compareDirectories(
                this.endpoint.backend,
                this.localRoot,
                this.remoteRoot,
                this.mode,
                this.mirror,
                signal,
                relative => {
                    if (Date.now() - last > 180) {
                        last = Date.now()
                        this.status = '正在比较 ' + relative
                        this.draw()
                    }
                },
            )
            if (!signal.aborted) {
                this.plan = plan
                this.status = ''
            }
        }, true)
    }

    actionLabel(row: Difference): string {
        if (row.action === 'blocked') {
            return '手动处理'
        }
        if (row.action === 'choose') {
            return '选择方向'
        }
        if (row.action === 'removeLocal') {
            return '删除本地'
        }
        if (row.action === 'removeRemote') {
            return '删除远程'
        }
        const directory = (row.local ?? row.remote)?.kind === 'directory'
        return row.action === 'upload' ? (directory ? '新建远程目录' : '上传') : directory ? '新建本地目录' : '下载'
    }

    choose(row: Difference, choice: string): void {
        row.choice = choice === 'upload' || choice === 'download' ? choice : undefined
        row.selected = !!row.choice
    }

    applySync(): void {
        if (!this.plan || this.busy || this.offline || (this.hasDeletions && !this.allowDelete)) {
            return
        }
        const requests = syncRequests(this.endpoint.backend, this.plan)
        if (!requests.length) {
            return
        }
        this.queued.emit(requests)
        this.modal.nativeElement.close()
    }

    disconnect(): void {
        if (!this.modal.nativeElement.open || (this.endpoint.side === 'local' && this.action !== 'sync')) {
            return
        }
        this.offline = true
        this.work?.abort()
        this.error = 'SSH 连接已断开'
        this.draw()
    }

    onCancel(event: Event): void {
        if (this.busy || this.dirty) {
            event.preventDefault()
            this.dismiss()
        }
    }
    dismiss(): void {
        if (this.busy && !this.cancellable) {
            return
        }
        if (this.busy) {
            this.work?.abort()
        }
        if (this.dirty) {
            this.discard = 'close'
            this.draw()
        } else {
            this.modal.nativeElement.close()
        }
    }
    abandon(): void {
        if (this.discard === 'reload') {
            void this.loadEditor()
        } else {
            this.modal.nativeElement.close()
        }
    }
    closed(): void {
        if (this.alive && this.modal.nativeElement.open) {
            return
        }
        this.serial++
        this.work?.abort()
        this.work = undefined
        this.busy = false
        this.doc = undefined
        this.text = ''
    }
    ngOnDestroy(): void {
        this.alive = false
        this.closed()
    }
}
