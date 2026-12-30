/**
 * Office 逐页阅读窗口的专用 preload。
 * 只暴露阅读与当前演讲问答所需动作；页面拿不到任何文件路径或通用 IPC。
 */
import { contextBridge, ipcRenderer } from 'electron'
import type { OfficeSession } from '../main/office-view-window.ts'
import type { FocusBox } from '../main/doc-focus.ts'
import type { PresentationQaCommand, PresentationQaInvoke } from '../shared/presentation-qa.ts'

export type OfficeViewCommand =
  | { readonly type: 'goto'; readonly page: number }
  | { readonly type: 'goto-section'; readonly sectionIndex: number; readonly pageNumber: number | null }
  | { readonly type: 'focus'; readonly target: { readonly page: number; readonly box: FocusBox } | null }
  | PresentationQaCommand
export type OfficeViewApi = {
  session(): Promise<OfficeSession | null>
  bytes(token: string, fingerprint: string): Promise<Uint8Array>
  image(token: string, fingerprint: string, index: number): Promise<Uint8Array>
  asset(token: string, fingerprint: string, source: string): Promise<Uint8Array | null>
  check(token: string, fingerprint: string): Promise<{ ok: true } | { ok: false; error: string }>
  close(): Promise<{ ok: boolean }>
  setFullscreen(on: boolean): Promise<{ ok: boolean }>
  qaAction: PresentationQaInvoke
  onSessionChanged(callback: () => void): void
  onFullscreen(callback: (on: boolean) => void): void
  onCommand(callback: (command: OfficeViewCommand) => void): void
}

contextBridge.exposeInMainWorld('officeView', {
  session: () => ipcRenderer.invoke('office-view-session') as Promise<OfficeSession | null>,
  bytes: (token: string, fingerprint: string) => ipcRenderer.invoke('office-view-bytes', token, fingerprint) as Promise<Uint8Array>,
  image: (token: string, fingerprint: string, index: number) =>
    ipcRenderer.invoke('office-view-image', token, fingerprint, index) as Promise<Uint8Array>,
  asset: (token: string, fingerprint: string, source: string) =>
    ipcRenderer.invoke('office-view-asset', token, fingerprint, source) as Promise<Uint8Array | null>,
  check: (token: string, fingerprint: string) =>
    ipcRenderer.invoke('office-view-check', token, fingerprint) as Promise<{ ok: true } | { ok: false; error: string }>,
  close: () => ipcRenderer.invoke('office-view-close') as Promise<{ ok: boolean }>,
  setFullscreen: (on: boolean) => ipcRenderer.invoke('office-view-fullscreen', on) as Promise<{ ok: boolean }>,
  qaAction: (token, action, sessionId, text) => ipcRenderer.invoke('office-view-qa-action', token, action, sessionId, text),
  onSessionChanged: (callback: () => void) => {
    ipcRenderer.removeAllListeners('office-view-session-changed')
    ipcRenderer.on('office-view-session-changed', () => callback())
  },
  onFullscreen: (callback: (on: boolean) => void) => {
    ipcRenderer.removeAllListeners('office-view-fullscreen-changed')
    ipcRenderer.on('office-view-fullscreen-changed', (_event, on: boolean) => callback(on === true))
  },
  onCommand: (callback: (command: OfficeViewCommand) => void) => {
    ipcRenderer.removeAllListeners('office-view-command')
    ipcRenderer.on('office-view-command', (_event, command: OfficeViewCommand) => callback(command))
  },
} satisfies OfficeViewApi)
