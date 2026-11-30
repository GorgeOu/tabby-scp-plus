# Tabby SCP Plus

English · [简体中文](README.md)

Open a two-pane file manager from a Tabby SSH tab. Browse local files on the left and remote files on the right. Use SCP or SFTP to transfer files, edit text, verify checksums and synchronize folders over your authenticated SSH connection.

[Version history](CHANGELOG.md) · [Report an issue](https://github.com/GorgeOu/tabby-scp-plus/issues/new/choose) · [Contributing](CONTRIBUTING.md) · [MIT license](LICENSE)

## Install or upgrade

In Tabby, open **Settings → Plugins** and search for `tabby-scp-plus`. Install the entry named **scp-plus**, or choose the upgrade action for an installed copy. Restart Tabby, connect to SSH, and click the double-arrow **SCP / SFTP file transfer** button in the toolbar.

To install or upgrade manually, follow these steps.

1. Download the [v0.4.0 package](https://raw.githubusercontent.com/GorgeOu/tabby-scp-plus/main/downloads/tabby-scp-plus-0.4.0.tgz). You can verify the archive against its entry in the [SHA-256 checksum list](https://github.com/GorgeOu/tabby-scp-plus/blob/main/downloads/SHA256SUMS).
2. In Tabby, go to **Settings → Plugins → Open Plugins Directory**, then quit Tabby completely.
3. Extract the archive and place its `package` directory under `node_modules` in the plugins directory. Rename it to `tabby-scp-plus`, replacing the existing directory when upgrading. Check that `node_modules/tabby-scp-plus/package.json` and the adjacent `dist` directory are present.
4. Restart Tabby and connect to SSH. Open the file manager from the toolbar or right-click an SSH tab and choose **Open SCP file transfer** or **Open SFTP file transfer**. In a split tab, the file manager uses the focused SSH pane.

![The English file manager in Tabby, showing a selected remote file, its size and modification time, and a completed SFTP upload.](docs/workspace-en.png)

## Interface language

The plugin follows Tabby’s interface language. Select English in Tabby’s settings for an English interface. Chinese locales use Simplified Chinese, and other locales use English. Filenames, paths, editor contents and messages received from the server keep their original text.

## Choose a protocol

Choose **SCP** or **SFTP** under **Transfer protocol**. The toolbar opens SCP on first use. After opening a remote folder successfully, the plugin remembers the protocol for that SSH profile and account.

- **SFTP** uses the server’s SFTP subsystem. An active SSH session supplies the authentication. The starting path `~` represents the SFTP login directory. You can also enter an absolute path the server allows. For an SFTP-only account, open SFTP directly from the SSH tab’s context menu. If the terminal session has closed, Tabby can authenticate a file-transfer session with the same profile.
- **SCP** works with servers that provide a shell and traditional `scp`, including OpenWrt systems without an SFTP subsystem.

Switching protocols reloads the remote pane. Remote bookmarks are separate for each protocol. Queued transfers and retries retain the protocol selected when they were added.

## Manage files

Click a pane to activate its toolbar. Use checkboxes to select multiple entries, or right-click an entry to open its context menu.

| Task | How to do it |
| --- | --- |
| Browse and find files | Click a folder or enter a path and press Enter. Use Back, Forward, Parent folder, the name filter and **Show hidden files** to navigate. Click a column heading to sort by name, size or modification time. Use the star to bookmark a folder. Remote bookmarks belong to the SSH profile and account. |
| Create, rename, copy or move | Use the active pane’s toolbar. When copying or moving one item, enter an existing destination folder or a full new path. For multiple items, choose an existing folder. Same-side copy and move check the destination name. |
| Delete or inspect | **Delete** lists the selected items for confirmation. Deleting a folder includes its contents. **Properties** shows size and modification time, calculates SHA-256 for regular files and lets you change POSIX permissions using three octal digits. |
| Upload or download | Open the destination in the opposite pane, select files or folders, then choose **Upload selected** or **Download selected**. You can also drag between panes or drop files from your system file manager onto the remote pane. |
| Handle name conflicts | The default is **Skip existing files**. Choose **Overwrite regular files** to replace a file, or **Keep both** to generate a numbered name. Existing folders are merged with the skip and overwrite policies. |

Recursive transfers include hidden files and empty directories. Symbolic links and special files count as skipped. SCP can preserve modification times and permissions for regular files. SFTP can preserve file permissions in both directions and timestamps on downloads. The server assigns the modification time after an SFTP upload. SFTP same-side copy supports regular files and directories and identifies any link or special entry it encounters. Directory transfers commit one file at a time, so files already transferred remain available after cancellation or disconnection.

## Edit text

Select a file and choose **Edit**, or double-click its name. The editor handles UTF-8 text files up to 2 MiB and preserves the byte-order mark (BOM) and LF or CRLF line endings. Saving a remote file preserves its ordinary permission bits and checks the original contents before replacing it. If another program has modified the file, your edits remain in the editor and you can reload the current version. Closing an editor with unsaved changes lets you keep editing or discard the changes.

## Transfer queue

Each job records its source and destination when you queue it. You can continue browsing while it runs. The queue shows the current file, bytes transferred, speed, skipped items and errors. You can cancel jobs, prioritize waiting transfers, retry failed jobs and clear finished entries.

After an SCP upload sends all bytes, a separate SSH channel commits the remote file. If the acknowledgement is lost, the plugin checks the staging state, reads the file back in chunks over SCP and compares SHA-256 locally before reporting the result.

**Pause queue** lets the active transfer finish and holds waiting jobs until you resume. Retrying starts the file from the beginning. Transfers continue when you switch Tabby tabs. Closing the file manager prompts you if work is still in progress.

## Compare and synchronize folders

1. Open the local and remote root folders and click **Compare and sync**.
2. Select **Local → remote**, **Remote → local** or **Two-way**, then click **Compare folders**. The plugin scans both trees recursively and compares file contents with SHA-256.
3. Review the relative path, reason and direction for each difference. Select the rows you want to apply. In two-way mode, a differing file with a newer timestamp supplies the new contents. If the times match or are unknown, you can choose the direction. Type conflicts and links are marked for manual resolution.
4. Click **Add to queue** to apply your selection. Required parent directories are included automatically. Each action checks the state recorded in the preview and stops if the relevant entry has changed.

One-way sync preserves destination-only items by default. Enable **Mirror: delete extra items at the destination** to include deletions, then confirm the selected items in the preview. Deletions run deepest first and directories are removed only when empty. Two-way sync copies items found on only one side to the other side.

## Keyboard shortcuts

With a file list focused, use `Ctrl/Cmd+A` to select all visible entries, `Backspace` for the parent folder, `F2` to rename and `F4` to edit. Use `F5` to transfer between panes, `F6` to move on the same side, `F7` to create a folder and `F8` or `Delete` to open the deletion confirmation.

## Requirements and development

- The target host is Tabby desktop 1.0.238 with its built-in russh backend. Desktop verification was performed on Linux x64.
- **SFTP** requires the SSH server’s SFTP subsystem. Checksums are calculated locally by reading chunks over SFTP. Uploading and replacing files uses a temporary directory in the target folder and requires permission to create, change permissions, rename and remove entries there. If the connection drops during replacement, the original file may remain at `.tabby-sftp-*/previous` in the target folder.
- **SCP** requires a POSIX `sh`, remote command execution and a traditional SCP-compatible `scp` executable. On OpenWrt without `stat`, the plugin uses `ls -ldn --full-time` to read sizes, times and permissions, with `date -r` as a fallback for regular file times. File operations use utilities such as `mkdir`, `mktemp`, `ln`, `mv`, `cp`, `chmod` and `rm`. Remote moves and same-side copies use GNU/BusyBox `mv -nT`. Property checksums and content-based sync require `sha256sum`, `shasum` or `openssl`. Rename files containing newlines or other control characters before transferring them over SCP.

Use Node.js 18.19 or later and npm. Run these commands from the project directory.

```sh
npm ci
npm run typecheck
npm test
npm pack
```

The tests cover file operations for both protocols. SCP interoperability tests use OpenSSH `scp` on a POSIX development machine. SFTP desktop verification uses Tabby’s russh backend and OpenSSH `sftp-server`. To load a development build, run `TABBY_PLUGINS="$PWD" tabby` from the project directory.

## License and acknowledgements

This project is distributed under the MIT license. Include the copyright and license notice when redistributing the source or plugin. [MIT license](LICENSE)

The SCP handling, file manager, editor and synchronization features are independently implemented. The two-pane workflow draws on WinSCP’s Commander interface and Tabby SFTP Plus. [WinSCP Commander interface](https://winscp.net/eng/docs/ui_commander) · [WinSCP directory synchronization](https://winscp.net/eng/docs/task_synchronize_full) · [Tabby SFTP Plus](https://github.com/10D24D/Tabby-SFTP-Plus) · [Tabby plugin API](https://github.com/Eugeny/tabby/blob/v1.0.238/HACKING.md#plugins)
