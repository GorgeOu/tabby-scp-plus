import { setLocale, t } from './i18n'
import type { Subscription } from 'rxjs'
import { CommonModule } from '@angular/common'
import { Inject, Injectable, Injector, NgModule, NgZone } from '@angular/core'
import { AppService, type BaseTabComponent, type MenuItemOptions, LocaleService, NotificationsService, SplitTabComponent,
    TabContextMenuItemProvider, type ToolbarButton, ToolbarButtonProvider } from 'tabby-core'
import type { SSHTabComponent } from 'tabby-ssh/typings/components/sshTab.component'
import { type Connection, profileKey, savedProtocol, ScpWorkspace } from './workspace'
import { ManagerDialogs } from './dialogs'
import type { Protocol } from './backend'

function sshTab(tab: BaseTabComponent | null): SSHTabComponent | null {
    const pane = tab instanceof SplitTabComponent ? tab.getFocusedTab() : tab
    // tabby-ssh is supplied by the host. Avoid a second plugin instance in a development checkout.
    return pane && 'sshSession' in pane && (pane as SSHTabComponent).profile?.type === 'ssh'
        ? pane as SSHTabComponent : null
}

function liveConnection(source: SSHTabComponent): Connection | null {
    const connection = source.sshSession
    if (!connection?.open) { return null }
    // Tabby 1.0.238 leaves SSHSession.open set after destruction. A completed lifecycle stream
    // distinguishes that stale terminal reference from an authenticated session without a shell.
    let ended = false
    connection.willDestroy$.subscribe({ complete: () => { ended = true } }).unsubscribe()
    return ended ? null : connection
}

@Injectable()
class WorkspaceLauncher {
    private openTabs = new WeakMap<Connection, ScpWorkspace>()
    private fileSessions = new WeakMap<SSHTabComponent, Promise<Connection>>()

    constructor(
        @Inject(AppService) readonly app: AppService,
        @Inject(Injector) private injector: Injector,
        @Inject(NotificationsService) private notices: NotificationsService,
        @Inject(NgZone) private zone: NgZone,
    ) {}

    private fileSession(source: SSHTabComponent): Promise<Connection> {
        const existing = this.fileSessions.get(source)
        if (existing) { return existing }
        // The host performs its normal authentication and host-key checks without requesting a shell.
        const opening = source.setupOneSession(this.injector, source.profile)
        this.fileSessions.set(source, opening)
        const clear = () => { if (this.fileSessions.get(source) === opening) { this.fileSessions.delete(source) } }
        void opening.then(session => session.willDestroy$.subscribe(clear), clear)
        return opening
    }

    async open(tab: BaseTabComponent | null, protocol?: Protocol): Promise<void> {
        const source = sshTab(tab)
        if (!source) {
            this.notices.info(t('Select an SSH tab before opening file transfer.'))
            return
        }
        const mode = protocol ?? savedProtocol(profileKey(source.profile, source.sshSession?.authUsername))
        const live = liveConnection(source)
        const standalone = mode === 'SFTP' && !live
        try {
            const connection = standalone ? await this.fileSession(source) : live
            if (!connection?.open) {
                this.notices.info(t('Connect to SSH, or right-click the tab and choose “Open SFTP file transfer”.'))
                return
            }
            if (typeof connection.ssh?.openSessionChannel !== 'function') {
                throw new Error(t('This SSH backend cannot open file transfer channels. Use Tabby desktop with the russh backend.'))
            }
            const cwd = await source.session?.getWorkingDirectory().catch(() => null)
            this.zone.run(() => {
                const existing = this.openTabs.get(connection)
                if (existing) {
                    this.app.selectTab(existing.topmostParent ?? existing)
                    if (existing.parent instanceof SplitTabComponent) { existing.parent.focus(existing) }
                    if (protocol) { existing.chooseProtocol(protocol) }
                    return
                }
                const holdSession = standalone || (mode === 'SFTP' && !source.session?.open)
                let held = holdSession
                if (held) { connection.ref() }
                const closing = held ? connection.willDestroy$.subscribe(() => { held = false }) : undefined
                const release = () => {
                    closing?.unsubscribe()
                    if (held) { held = false; connection.unref() }
                }
                try {
                    const workspace = this.app.openNewTab({
                        type: ScpWorkspace,
                        inputs: { connection, startPath: cwd?.startsWith('/') ? cwd : '~', initialProtocol: mode },
                    })
                    this.openTabs.set(connection, workspace)
                    workspace.destroyed$.subscribe(() => {
                        this.openTabs.delete(connection)
                        void workspace.sftpClosed.then(release, release)
                    })
                } catch (error) {
                    release()
                    throw error
                }
            })
        } catch (error) {
            this.notices.error(t('Could not open file transfer'), error instanceof Error ? error.message : String(error))
        }
    }
}

@Injectable()
class ScpToolbar extends ToolbarButtonProvider {
    constructor(@Inject(WorkspaceLauncher) private launcher: WorkspaceLauncher) { super() }
    provide(): ToolbarButton[] {
        return [{
            get title() { return t('SCP / SFTP file transfer') }, weight: 15,
            icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7h17m-5-5 5 5-5 5M21 17H4m5-5-5 5 5 5"/></svg>',
            click: () => { void this.launcher.open(this.launcher.app.activeTab) },
        }]
    }
}

@Injectable()
class ScpContextMenu extends TabContextMenuItemProvider {
    constructor(@Inject(WorkspaceLauncher) private launcher: WorkspaceLauncher) { super() }
    async getItems(tab: BaseTabComponent): Promise<MenuItemOptions[]> {
        const source = sshTab(tab)
        return source ? (['SCP', 'SFTP'] as const).map(protocol => ({
            label: t('Open {protocol} file transfer', { protocol }), enabled: protocol === 'SFTP' || !!liveConnection(source),
            click: () => { void this.launcher.open(source, protocol) },
        })) : []
    }
}

@NgModule({
    imports: [CommonModule],
    declarations: [ScpWorkspace, ManagerDialogs],
    providers: [
        WorkspaceLauncher,
        { provide: ToolbarButtonProvider, useClass: ScpToolbar, multi: true },
        { provide: TabContextMenuItemProvider, useClass: ScpContextMenu, multi: true },
    ],
})
export default class ScpPluginModule {
    private readonly localeSubscription: Subscription

    constructor(@Inject(LocaleService) locale: LocaleService) {
        setLocale(locale.getLocale())
        this.localeSubscription = locale.localeChanged$.subscribe(setLocale)
    }
    ngOnDestroy(): void { this.localeSubscription.unsubscribe() }
}
