import { t } from './i18n'
import { collator, type Directory, type Entry, type Side } from './files'

type SortKey = 'name' | 'size' | 'mtime'
export class Pane {
    path = ''
    draft = ''
    query = ''
    entries: Entry[] = []
    visible: Entry[] = []
    selected = new Set<string>()
    loading = false
    error = ''
    read?: AbortController
    sort: SortKey = 'name'
    ascending = true
    history: string[] = []
    index = -1
    bookmarks: string[] = []
    private bookmarkKey = ''
    constructor(readonly side: Side) {}
    get label(): string { return t(this.side === 'local' ? 'Local files' : 'Remote files') }

    initBookmarks(key: string): void {
        this.bookmarkKey = 'tabby-scp-plus.bookmarks.' + key
        try {
            const values: unknown = JSON.parse(localStorage.getItem(this.bookmarkKey) ?? '[]')
            if (Array.isArray(values)) {
                this.bookmarks = values.filter((v): v is string => typeof v === 'string')
            }
        } catch {
            this.bookmarks = []
        }
    }

    toggleBookmark(): void {
        if (!this.path) {
            return
        }
        this.bookmarks = this.bookmarks.includes(this.path)
            ? this.bookmarks.filter(p => p !== this.path)
            : [...this.bookmarks, this.path]
        try {
            localStorage.setItem(this.bookmarkKey, JSON.stringify(this.bookmarks))
        } catch {
            this.error = t('Bookmarks will only be kept in this window')
        }
    }

    accept(dir: Directory, showHidden: boolean, historyIndex?: number): void {
        if (this.path !== dir.path) {
            this.selected.clear()
            this.query = ''
        }
        this.path = this.draft = dir.path
        this.entries = dir.entries
        if (historyIndex !== undefined) {
            this.index = historyIndex
        } else if (this.history[this.index] !== dir.path) {
            this.history.splice(this.index + 1, Infinity, dir.path)
            if (this.history.length > 100) {
                this.history.shift()
            }
            this.index = this.history.length - 1
        }
        this.filter(showHidden)
    }

    order(key: SortKey, showHidden: boolean): void {
        this.ascending = this.sort === key ? !this.ascending : key === 'name'
        this.sort = key
        this.filter(showHidden)
    }

    filter(showHidden: boolean): void {
        const query = this.query.toLocaleLowerCase()
        this.visible = this.entries.filter(
            e => (showHidden || !e.name.startsWith('.')) && e.name.toLocaleLowerCase().includes(query),
        )
        this.visible.sort((a, b) => {
            const folders = Number(b.kind === 'directory') - Number(a.kind === 'directory')
            const byName = collator.compare(a.name, b.name)
            const order = this.sort === 'name' ? byName : (a[this.sort] ?? -1) - (b[this.sort] ?? -1) || byName
            return folders || (this.ascending ? order : -order)
        })
        const names = new Set(this.visible.map(e => e.name))
        for (const name of this.selected) {
            if (!names.has(name)) {
                this.selected.delete(name)
            }
        }
    }

    all(checked: boolean): void {
        this.selected = new Set(checked ? this.visible.map(e => e.name) : [])
    }
    get selection(): Entry[] {
        return this.visible.filter(entry => this.selected.has(entry.name))
    }
}
