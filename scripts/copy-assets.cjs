const fs = require('node:fs')
const path = require('node:path')

for (const file of ['workspace.html', 'workspace.css', 'dialogs.html', 'dialogs.css']) {
    fs.copyFileSync(path.join(__dirname, '../src', file), path.join(__dirname, '../dist', file))
}
