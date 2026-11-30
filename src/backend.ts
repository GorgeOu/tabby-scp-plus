import type { Exec } from './channel'
import type { Directory, Entry } from './files'
import { downloadFile as scpDownload, uploadFile as scpUpload, type CopyOptions, type Progress } from './scp'

export type Protocol = 'SCP' | 'SFTP'
export type Removal = 'tree' | 'empty' | 'leaf'
type CopyFile = (
    source: string,
    directory: string,
    progress: Progress,
    signal: AbortSignal,
    options?: CopyOptions,
) => Promise<void>

/** The SCP backend is a command channel. An SFTP backend has no command execution capability. */
export type Backend = Exec | SftpBackend
export interface SftpBackend {
    list(path: string, signal: AbortSignal): Promise<Directory>
    stat(path: string, signal: AbortSignal): Promise<Entry | null>
    mkdir(path: string, signal: AbortSignal): Promise<void>
    createFile(path: string, signal: AbortSignal): Promise<void>
    remove(path: string, signal: AbortSignal, removal: Removal): Promise<void>
    move(from: string, to: string, signal: AbortSignal): Promise<void>
    duplicate(from: string, to: string, signal: AbortSignal): Promise<void>
    permissions(path: string, mode: number, signal: AbortSignal): Promise<void>
    digest(path: string, signal: AbortSignal): Promise<string>
    upload: CopyFile
    download: CopyFile
}

export function uploadFile(backend: Backend, ...args: Parameters<CopyFile>): Promise<void> {
    return typeof backend === 'function' ? scpUpload(backend, ...args) : backend.upload(...args)
}

export function downloadFile(backend: Backend, ...args: Parameters<CopyFile>): Promise<void> {
    return typeof backend === 'function' ? scpDownload(backend, ...args) : backend.download(...args)
}
