const { test } = require('node:test')
const assert = require('node:assert/strict')
const { setLocale, t, uiLanguage } = require('../dist/i18n')
const { Pane } = require('../dist/pane')
const { childPath } = require('../dist/files')
const { hashScript } = require('../dist/operations')
const { SftpFiles } = require('../dist/sftp')

test('existing panes and generated SSH messages follow the Tabby locale', () => {
    const pane = new Pane('remote')
    for (const locale of ['zh-CN', 'en-GB', 'zh_TW', 'fr-FR', 'en-US']) {
        setLocale(locale)
        if (locale.startsWith('zh')) {
            assert.equal(uiLanguage(), 'zh-Hans')
            assert.equal(pane.label, '远程文件')
            assert.match(hashScript(), /远端需要 sha256sum/)
            assert.throws(() => childPath('remote', '/', '..'), /请输入单个文件名/)
        } else {
            assert.equal(uiLanguage(), 'en')
            assert.equal(pane.label, 'Remote files')
            assert.match(hashScript(), /The remote server needs sha256sum/)
            assert.throws(() => childPath('remote', '/', '..'), /Enter a single file or folder name/)
        }
    }
})

test('interpolation preserves literal filenames and original server diagnostics', async () => {
    const path = '/文档/{error}/$&.txt'
    const error = 'Permission denied: 远程文件 {path} $&'
    for (const locale of ['en-US', 'zh-CN']) {
        setLocale(locale)
        assert.equal(t('Could not open “{path}”: {error}', { path, error }),
            locale === 'zh-CN' ? '无法打开「' + path + '」：' + error : 'Could not open “' + path + '”: ' + error)
        const backend = new SftpFiles(async () => { throw new Error(error) })
        await assert.rejects(backend.list('~', new AbortController().signal), {
            message: (locale === 'zh-CN' ? '无法打开 SFTP 子系统：' : 'Could not open the SFTP subsystem: ') + error,
        })
    }
})
