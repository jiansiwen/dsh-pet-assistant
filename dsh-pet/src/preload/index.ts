import { contextBridge, ipcRenderer } from 'electron'
import type { SessionCommand, SessionResult, SessionUpdate } from '../session-types.js'
import type { SettingsPage } from '../renderer/types.js'
import type { Box } from '../renderer/stage-layout.js'
import type { LifeAction, LifeActionResult, LifeAlert, LifeAlertActionId, LifeEvent } from '../shared/life-types.ts'
import type { VoiceApiInput, VoiceApiKind, VoiceApiResult } from '../voice-api-types.js'
import type { AssistantSettingsResult, AssistantSettingsSection } from '../assistant-settings-types.js'
import type { OwnerMemoriesResult } from '../main/assistant-settings.js'
import type { NoteSaveInput, NotesResult } from '../main/notes-management.js'
import type { AssistantMailAnalysesResult, AssistantMailInput, AssistantMailResult } from '../main/assistant-mail.js'
import type { MemberAction, MemberCommandInputs, MemberDraft, MemberResult, MemoryRecord } from '../member-types.js'
import type { RolePresetResult } from '../role-preset-types.js'
import type { FirstRunDownloadResult, FirstRunReportResult } from '../main/first-run-service.js'
import type { DownloadConfirmation } from '../main/model-resources.js'
import type { EvidenceIntakeOutcome } from '../evidence-types.js'
import type { MeetingTodoRequest, MeetingTodoResult } from '../main/meeting-todo.js'
import type {
  BridgeEventPayload,
  CharacterMenuTarget,
  CompanionState,
  DocQaState,
  DocReplyResult,
  DocRoots,
  DocState,
  MeetingConsentInput,
  MeetingChunkMeta,
  MeetingFlushReport,
  MeetingEditResult,
  MeetingMinutesEditResult,
  MeetingMinutesExportResult,
  MeetingMinutesFileResult,
  MeetingMinutesResult,
  MeetingRuntimeState,
  MeetingSpeakersResult,
  MeetingStartResult,
  MeetingStartedPayload,
  MinutesGenerateResult,
  MinutesItemPatch,
  PetSettingsPatch,
  PetState,
  RandomActionsPayload,
  SimpleOkResult,
  SkinOverrides,
  SpeechStatus,
  TeamSnapshot,
} from '../renderer/types.js'
import type { AudioGrantsPayload, BargeInMetrics } from '../renderer/barge-in.ts'
import type { PlaybackReceiptPayload } from '../renderer/playback.ts'
import type { ResidencyPatch, ResidencyResult, ResidencyState } from '../renderer/types.js'

/** 订阅主进程事件：先清空旧监听再注册，避免 React effect 重复注册导致回调堆积。 */
function subscribe(channel: string, callback: (...args: unknown[]) => void): void {
  ipcRenderer.removeAllListeners(channel)
  ipcRenderer.on(channel, (_event, ...args) => callback(...args))
}

function listen<T>(channel: string, callback: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T) => callback(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

contextBridge.exposeInMainWorld('petApi', {
  getState: (includeOperations = false) => ipcRenderer.invoke('get-state', includeOperations) as Promise<PetState>,
  lifeAction: (action: LifeAction) => ipcRenderer.invoke('life-action', action) as Promise<LifeActionResult>,
  lifeAlertRespond: (id: string, action: LifeAlertActionId, payload?: { amountMl?: number }) =>
    ipcRenderer.invoke('life-alert-respond', id, action, payload) as Promise<LifeActionResult<LifeAlert | null>>,
  onLifeEvent: (callback: (event: LifeEvent) => void) => listen('life-event', callback),
  getSession: (beforeSeq?: number, bindingId?: string) => ipcRenderer.invoke('session-get', beforeSeq, bindingId) as Promise<SessionResult>,
  sessionCommand: (command: SessionCommand) => ipcRenderer.invoke('session-command', command) as Promise<SessionResult>,
  startSession: () => ipcRenderer.invoke('session-start') as Promise<SessionResult & { outcome?: string }>,
  onVoiceTurnComplete: (callback: (event: import('../session-types.js').VoiceTurnCompletion) => void) => listen('voice-turn-complete', callback),
  onVoiceConversationStop: (callback: () => void) => listen('voice-conversation-stop', callback),
  onSessionUpdate: (callback: (update: SessionUpdate) => void) => listen('session-update', callback),
  onSessionConnection: (callback: (status: string) => void) => listen('bridge-status', callback),

  onSettingsOpen: (callback: (page: SettingsPage) => void) => listen('settings-open', callback),
  onSettingsClose: (callback: () => void) => listen('settings-close', callback),
  onMemberStepDown: (callback: (assistantId: string) => void) => listen('member-step-down', callback),
  onMemberStepUp: (callback: (assistantId: string) => void) => listen('member-step-up', callback),
  onOverlayDismiss: (callback: () => void) => listen('overlay-dismiss', callback),
  onOverlayError: (callback: (message: string) => void) => listen('overlay-error', callback),
  overlayState: (open: boolean, boxes: Box[], settingsOpen: boolean) => ipcRenderer.send('overlay-state', { open, boxes, settingsOpen }),
  saveSettings: (patch: PetSettingsPatch) => ipcRenderer.invoke('save-settings', patch) as Promise<{ ok: boolean }>,
  assistantSettingsState: () => ipcRenderer.invoke('assistant-settings-state') as Promise<AssistantSettingsResult>,
  approvalSwitchesState: () => ipcRenderer.invoke('assistant-approval-switches-state') as Promise<{ ok: boolean; switches?: Array<{ key: string; title: string; description: string; enabled: boolean }>; message?: string }>,
  approvalSwitchesSave: (switches: Record<string, boolean>) => ipcRenderer.invoke('assistant-approval-switches-save', switches) as Promise<{ ok: boolean; switches?: Array<{ key: string; title: string; description: string; enabled: boolean }>; message?: string }>,
  /* 讲解口令打断后的提问窗口超时：把被暂停的讲解接回去。 */
  docResume: (reason?: 'timeout' | 'continue') => ipcRenderer.invoke('doc-resume', reason) as Promise<{ ok: boolean; error?: string }>,
  /** 口令打断后的即时应答（预合成短句，讲解人音色）。 */
  docAck: (kind: 'stop') => ipcRenderer.send('doc-ack', kind),
  /** 讲解全局快捷键按下：interrupt 打断提问 / rest 休息 / resume 继续。 */
  onDocHotkey: (callback: (payload: { action: 'interrupt' | 'rest' | 'resume' }) => void) => listen('doc-hotkey', callback),
  /** 讲解快捷键注册状态（false = 被占用或非法），设置页据此提示改键。 */
  onDocHotkeyStatus: (callback: (status: { interrupt: boolean; rest: boolean; resume: boolean }) => void) => listen('doc-hotkey-status', callback),
  /* 邮件页：配置读取 / 保存 / 值守分析列表。授权码只写不读，回包只有 hasPassword。 */
  assistantMailState: () => ipcRenderer.invoke('assistant-mail-state') as Promise<AssistantMailResult>,
  assistantMailSave: (input: AssistantMailInput) => ipcRenderer.invoke('assistant-mail-save', input) as Promise<AssistantMailResult>,
  assistantMailAnalyses: (limit?: number) => ipcRenderer.invoke('assistant-mail-analyses', limit) as Promise<AssistantMailAnalysesResult>,
  /* 专属词库：列表 / 新增 / 删除。写操作会经主进程的发送方校验，页面拿不到桥接凭据。 */
  /* 技能证据：本人确认 / 撤回（作用于还没形成技能的样本）。 */
  skillsEvidence: (action: 'verify' | 'retract', assistantId: string, shape: string) =>
    ipcRenderer.invoke('assistant-skills-evidence', action, assistantId, shape) as Promise<{ ok: boolean; skills?: Array<{ id: string; assistantId: string; assistantName: string; name: string; body: string; version: number; status: string; createdAt: number }>; pending?: Array<{ assistantId: string; assistantName: string; shape: string; count: number }>; unverified?: Array<{ assistantId: string; assistantName: string; shape: string; count: number }>; verified?: number; removed?: number; message?: string }>,
  /* 工作时间线：缺省查今天；只含解释过的工作事项。 */
  timelineState: (from?: number, to?: number) => ipcRenderer.invoke('assistant-timeline-state', from, to) as Promise<{ ok: boolean; items?: Array<{ id: string; start: number; end: number; action: string; outcome: string; project: string | null; status: string }>; message?: string }>,
  /* 技能：列表 / 晋升 / 回滚 / 退役。只影响该助理自己的注入内容。 */
  skillsState: () => ipcRenderer.invoke('assistant-skills-state') as Promise<{ ok: boolean; skills?: Array<{ id: string; assistantId: string; assistantName: string; name: string; body: string; version: number; status: string; createdAt: number }>; pending?: Array<{ assistantId: string; assistantName: string; shape: string; count: number }>; unverified?: Array<{ assistantId: string; assistantName: string; shape: string; count: number }>; message?: string }>,
  /* 总助理记忆：列表 / 新增或修改 / 删除（只读写全局范围）。 */
  ownerMemoriesState: () => ipcRenderer.invoke('assistant-owner-memories-state') as Promise<OwnerMemoriesResult>,
  ownerMemoriesSave: (input: { id?: string; kind: string; topic: string; text: string; visibility?: 'private' }) =>
    ipcRenderer.invoke('assistant-owner-memories-save', input) as Promise<OwnerMemoriesResult>,
  ownerMemoriesDelete: (id: string, reason?: string) =>
    ipcRenderer.invoke('assistant-owner-memories-delete', id, reason) as Promise<OwnerMemoriesResult>,
  /* 随手记：用户自己的本机记事本（加密保存）；面板手写不经过任何模型。 */
  notesState: () => ipcRenderer.invoke('assistant-notes-state') as Promise<NotesResult>,
  notesSave: (input: NoteSaveInput) => ipcRenderer.invoke('assistant-notes-save', input) as Promise<NotesResult>,
  notesDelete: (id: string) => ipcRenderer.invoke('assistant-notes-delete', id) as Promise<NotesResult>,
  skillsUpdate: (action: 'promote' | 'rollback' | 'retire', id: string, version?: number) =>
    ipcRenderer.invoke('assistant-skills-update', action, id, version) as Promise<{ ok: boolean; skills?: Array<{ id: string; assistantId: string; assistantName: string; name: string; body: string; version: number; status: string; createdAt: number }>; message?: string }>,
  /* 统一产物列表（最近产出过的文件）；只读。 */
  artifactsState: () => ipcRenderer.invoke('assistant-artifacts-state') as Promise<{ ok: boolean; artifacts?: Array<{ path: string; label: string; kind: string; state: 'ok' | 'missing'; createdAt: number }>; message?: string }>,
  glossaryState: () => ipcRenderer.invoke('assistant-glossary-state') as Promise<{ ok: boolean; terms?: Array<{ term: string; expansion: string }>; message?: string }>,
  glossaryUpdate: (term: string, expansion?: string, remove?: boolean) =>
    ipcRenderer.invoke('assistant-glossary-update', term, expansion, remove) as Promise<{ ok: boolean; terms?: Array<{ term: string; expansion: string }>; message?: string }>,
  assistantSettingsSave: (section: AssistantSettingsSection, input: unknown) =>
    ipcRenderer.invoke('assistant-settings-save', section, input) as Promise<AssistantSettingsResult>,
  membersState: () => ipcRenderer.invoke('members-state') as Promise<MemberResult>,
  rolePresets: () => ipcRenderer.invoke('role-presets-list') as Promise<RolePresetResult>,
  saveRolePreset: (id: string, name: string) => ipcRenderer.invoke('role-preset-save', id, name) as Promise<RolePresetResult>,
  applyRolePreset: (id: string, presetId: string) => ipcRenderer.invoke('role-preset-apply', id, presetId) as Promise<RolePresetResult>,
  memberMemories: (id: string) => ipcRenderer.invoke('member-memories', id) as Promise<MemberResult<{ records: MemoryRecord[] }>>,
  memberCommand: <A extends MemberAction>(action: A, input: MemberCommandInputs[A]) =>
    ipcRenderer.invoke('member-command', action, input) as Promise<MemberResult>,
  memberAssist: (input: { request: string; current?: MemberDraft }) =>
    ipcRenderer.invoke('member-assist', input) as Promise<MemberResult>,
  openMemberEditor: (memberId: string | null = null) => ipcRenderer.invoke('member-editor-open', memberId) as Promise<{ ok: boolean }>,
  viewMemberSession: (memberId: string) => ipcRenderer.invoke('member-session-view', memberId) as Promise<{ ok: boolean; error?: string }>,
  onMembersChanged: (callback: () => void) => listen('members-changed', callback),
  openCompanionTasks: () => ipcRenderer.invoke('companion-tasks-open') as Promise<{ ok: boolean }>,
  voiceApiState: () => ipcRenderer.invoke('voice-api-state') as Promise<VoiceApiResult>,
  voiceApiSave: (input: VoiceApiInput) => ipcRenderer.invoke('voice-api-save', input) as Promise<VoiceApiResult>,
  voiceApiRemove: (id: string) => ipcRenderer.invoke('voice-api-remove', id) as Promise<VoiceApiResult>,
  /** 交接台词：总助交给某成员时四方各一句（按各自性格生成；只用于朗读，不进会话）。 */
  handoverLines: (input: { chiefName?: string; chiefPersona?: string; memberName?: string; memberPersona?: string; task: string }) =>
    ipcRenderer.invoke('handover-lines', input) as Promise<{ ok: true; lines: Record<string, string> } | { ok: false; error: string }>,
  /** 按性格生成音色描述（交给主助理模型；产出可手改）。 */
  voiceDesignAssist: (input: { name?: string; personality: string }) =>
    ipcRenderer.invoke('voice-design-assist', input) as Promise<{ ok: true; description: string; style: string } | { ok: false; error: string }>,
  /** 试听：用**已保存且已选中**的语音配置合成一句样例，返回 base64 音频。每次都会真实调用一次语音服务。 */
  agentVoiceState: () => ipcRenderer.invoke('agent-voice-state') as Promise<{ design: string; style: string; voiceId: string; sampleLength: number; mime: string; sample: string }>,
  voiceApiPreview: (id: string, voiceDesign?: string, voice?: string, sample?: { data: string; mime: string }, style?: string) =>
    ipcRenderer.invoke('voice-api-preview', id, voiceDesign, voice, sample, style) as Promise<{ ok: true; audio: string; mime: string } | { ok: false; error: string }>,
  voiceApiSelect: (kind: VoiceApiKind, id: string | null) =>
    ipcRenderer.invoke('voice-api-select', kind, id) as Promise<VoiceApiResult>,
  /** 快速应答（快嘴旁路）：配置、测试连接；短应答事件只用于宠物气泡显示。 */
  fastReplyState: () => ipcRenderer.invoke('fast-reply-state') as Promise<import('../main/fast-reply.js').FastReplySnapshot | null>,
  fastReplySave: (input: import('../main/fast-reply.js').FastReplyInput) =>
    ipcRenderer.invoke('fast-reply-save', input) as Promise<{ ok: boolean; state?: import('../main/fast-reply.js').FastReplySnapshot; error?: string }>,
  fastReplyTest: () => ipcRenderer.invoke('fast-reply-test') as Promise<{ ok: boolean; sample?: string; error?: string }>,
  onFastAck: (callback: (payload: { text: string }) => void) => listen('fast-ack', callback),
  /**
   * 首次使用检查（M5-06）：环境清单、模型下载计划、按确认执行下载、打开系统权限设置页。
   *
   * 下载必须带 userConfirmed 里那一条的三要素（modelId / url / destinationDir），
   * 主进程会重新出计划逐字比对 —— 界面不能自己拼一个确认出来。
   */
  firstRunReport: () => ipcRenderer.invoke('first-run-report') as Promise<FirstRunReportResult>,
  firstRunDownload: (confirmation: DownloadConfirmation) =>
    ipcRenderer.invoke('first-run-download', confirmation) as Promise<FirstRunDownloadResult>,
  firstRunOpenSettings: (target: 'microphone') =>
    ipcRenderer.invoke('first-run-open-settings', target) as Promise<{ ok: boolean; error?: string }>,
  mouseState: (interactive: boolean, dragging = false) => ipcRenderer.send('mouse-state', { interactive, dragging }),
  contextMenu: (target: CharacterMenuTarget) => ipcRenderer.send('context-menu', target),
  chat: (text: string, assistantId?: string, spoken?: boolean) =>
    ipcRenderer.invoke('chat-send', text, assistantId, spoken === true) as Promise<{
      ok: boolean
      reply?: string
      error?: string
    }>,
  /** 让角色闭嘴：掐掉当前这句并丢掉排队的那些。 */
  stopSpeech: (preserveAutoResume?: boolean, rest?: boolean) => ipcRenderer.send('speech-stop', preserveAutoResume === true, rest === true),
  /** 只在本机念一句（不进会话、不调模型）。用于"又只喊了一句名字"的本地应答。 */
  speakLocal: (text: string) => ipcRenderer.send('speech-local', text),
  getTeam: () => ipcRenderer.invoke('team-get') as Promise<TeamSnapshot | null>,
  /** 本人复核确认一个等待中的团队任务（等你点头/等复核/等你回话 → 已完成）。 */
  confirmTeamTask: (taskId: string) => ipcRenderer.invoke('team-confirm', taskId) as Promise<{ ok: boolean; message: string }>,
  // 舞台只能请求打开专用审批窗口，不能直接签发批准：决定要从那个窗口回来，
  // 回执还要过主进程的 checkSender。这条通道留在这里就等于把核验全绕过去了。
  openApproval: (proposalId: string) =>
    ipcRenderer.invoke('approval-open', proposalId) as Promise<{ ok: boolean; error?: string }>,
  /** 听写第一拍：申请麦克风并开流式会话。streaming=true 时走逐帧喂数。 */
  asrBegin: (options?: { bargeIn?: boolean; voiceprint?: boolean; documentSessionId?: string }) =>
    ipcRenderer.invoke('asr-begin', options) as Promise<{ ok: boolean; requestId?: string; streaming?: boolean; direct?: boolean; preservesDocCapture?: boolean; error?: string }>,
  /** 流式喂数：一帧 16kHz Int16 PCM（base64），返回当前累积的识别文本。 */
  asrStreamFeed: (requestId: string, chunkBase64: string) =>
    ipcRenderer.invoke('asr-stream-feed', requestId, chunkBase64) as Promise<{ text: string; stale?: boolean }>,
  /** 流式收尾：取最终全文并归还麦克风给唤醒监听。 */
  asrStreamStop: (requestId: string, keepCapture?: boolean) =>
    ipcRenderer.invoke('asr-stream-stop', requestId, keepCapture) as Promise<{ ok: boolean; text: string; stale?: boolean }>,
  /**
   * 听写第二拍：收渲染层已转好的 base64 wav 去转写；无论成败都顺带归还麦克风。
   * 参数必须是字符串——ArrayBuffer 跨 contextBridge 的参数拷贝本身就会抛
   * Illegal invocation，转换必须发生在渲染层调用侧（dictation.ts 的 arrayBufferToBase64）。
   */
  asrTranscribe: (requestId: string, wavBase64: string, keepCapture?: boolean) =>
    ipcRenderer.invoke('asr-transcribe', requestId, wavBase64, keepCapture) as Promise<{ ok: boolean; text?: string; error?: string; stale?: boolean }>,
  /** 听写回退：渲染层录不了时由主进程录音并转写（仲裁也在这条里完成）。 */
  asrRecordFallback: () =>
    ipcRenderer.invoke('asr-record-fallback') as Promise<{ ok: boolean; text?: string; error?: string }>,
  // ===== 共享采集 / 唤醒 / 插话（M1-02、M1-03、M1-05）=====
  /** 主进程仲裁器下发的采集授权全集：谁现在可以订阅共享采集。 */
  onAudioGrants: (callback: (grants: AudioGrantsPayload) => void) => listen('audio-grants', callback),
  /** 页面（重）载入后对一次账：取当前授权。 */
  audioSync: () => ipcRenderer.invoke('audio-sync') as Promise<AudioGrantsPayload>,
  /** KWS 唤醒：一块 16kHz Int16 PCM（base64）。单向，不等回包。 */
  kwsFeed: (chunkBase64: string) => ipcRenderer.send('kws-feed', chunkBase64),
  /** 某个由主进程拉起的采集消费者（KWS / 插话）意外没了：如实上报原因，主进程粘住不重试。 */
  audioConsumerLost: (kind: 'kws' | 'barge-in', reason: string) => ipcRenderer.send('audio-consumer-lost', kind, reason),
  /** 系统从休眠恢复：共享采集据此重开设备。 */
  onCaptureResume: (callback: () => void) => listen('capture-resume', callback),
  /** 渲染层播放（外放插话开关打开时）：主进程交来一句音频 / 要求停下。 */
  onTtsPlay: (callback: (payload: { id: string; b64: string }) => void) => listen('tts-play', callback),
  onTtsStop: (callback: (payload: { id: string }) => void) => listen('tts-stop', callback),
  /** 渲染层播放的实际开始 / 播完 / 停下回执。 */
  ttsPlaybackReceipt: (receipt: PlaybackReceiptPayload) => ipcRenderer.send('tts-playback-receipt', receipt),
  /** 插话检出：先把设备留给听写；命中停止口令后才由 speech-stop 停掉整段播报。 */
  bargeInDetected: (payload: { onsetAtMs: number; detectedAtMs: number; playing: boolean }) => ipcRenderer.send('barge-in-detected', payload),
  /** 插话埋点（两段延迟），只记时间不记音频。 */
  bargeInMetrics: (metrics: BargeInMetrics) => ipcRenderer.send('barge-in-metrics', metrics),
  /** 常驻 / 唤醒 / 开机自启 / 外放插话 的状态与设置。 */
  residencyState: () => ipcRenderer.invoke('residency-state') as Promise<ResidencyState>,
  residencySet: (patch: ResidencyPatch) => ipcRenderer.invoke('residency-set', patch) as Promise<ResidencyResult>,
  voiceprintStatus: () => ipcRenderer.invoke('voiceprint-status') as Promise<{ registered: boolean; count: number; createdAt: number | null; problem: string | null }>,
  /** 声纹环境自检：逐步返回原始报错，便于定位是模型/原生模块/密钥哪一层。 */
  voiceprintDiagnose: () => ipcRenderer.invoke('voiceprint-diagnose') as Promise<{ ok: boolean; steps: Array<{ name: string; ok: boolean; detail: string }> }>,
  voiceprintEnroll: (wavs: string[]) => ipcRenderer.invoke('voiceprint-enroll', wavs) as Promise<{ ok: boolean; count?: number; error?: string }>,
  voiceprintClear: () => ipcRenderer.invoke('voiceprint-clear') as Promise<{ ok: boolean; removed?: boolean; error?: string }>,
  openReportDir: () => ipcRenderer.invoke('open-report-dir') as Promise<{ ok: boolean }>,
  openReportWorkbench: () => ipcRenderer.invoke('report-workbench-open') as Promise<{ ok: boolean }>,
  startRuntime: (profile?: string) => ipcRenderer.invoke('runtime-start', profile) as Promise<{ ok: boolean }>,
  stopRuntime: () => ipcRenderer.invoke('runtime-stop') as Promise<{ ok: boolean }>,
  setStageVisible: (visible: boolean) => ipcRenderer.send('stage-set-visible', visible),
  setFocusMode: (on: boolean) => ipcRenderer.send('stage-set-focus', on),
  /** 演示隐私模式：只影响历史与预览的显示，不影响麦克风、窗口与专注模式。 */
  setPresentationMode: (on: boolean) => ipcRenderer.send('presentation-mode', on),
  onCharactersChanged: (callback: (characters: SkinOverrides) => void) => {
    subscribe('characters-changed', characters => callback((characters ?? {}) as SkinOverrides))
  },
  /** 右键"随机动作"打开常驻勾选面板：候选与当前勾选由主进程按当前形象算好送来。 */
  onOpenRandomActions: (callback: (payload: RandomActionsPayload) => void) => {
    subscribe('open-random-actions', payload => callback(payload as RandomActionsPayload))
  },
  setRandomActions: (assistantId: string, actions: string[]) =>
    ipcRenderer.invoke('random-actions-set', { assistantId, actions }) as Promise<{ ok: boolean; error?: string }>,
  customSkins: () => ipcRenderer.invoke('custom-skins-list') as Promise<string[]>,
  onCustomSkins: (callback: (ids: string[]) => void) => {
    subscribe('custom-skins-changed', ids => callback((ids ?? []) as string[]))
  },
  openAssetStudio: () => ipcRenderer.invoke('asset-studio-open') as Promise<{ ok: boolean }>,
  onExitRequested: (callback: () => void) => {
    subscribe('pet-exit-requested', () => callback())
  },
  /** 全局快捷键唤起输入模式。 */
  onSummon: (callback: () => void) => {
    subscribe('pet-summon', () => callback())
  },
  /**
   * 语音唤醒词命中（说"小潘同学"）。第二个参数是这次说了哪句应答；
   * 主进程已经用 TTS 念出来了，界面只需要把它显示在气泡里。
   */
  onWake: (callback: (greeting?: string) => void) => {
    subscribe('wake-triggered', (payload) => callback(typeof payload === 'string' ? payload : undefined))
  },
  /** 唤醒应答真正播放结束（播放器关闭）：界面收到后才开麦，不能按字数估算。 */
  onWakeGreetingFinished: (callback: () => void) => {
    subscribe('wake-greeting-finished', () => callback())
  },
  /** 桥接事件：成员、任务、提案的变化都从这里来，界面只是投影。 */
  onTeamEvent: (callback: (event: BridgeEventPayload) => void) => {
    subscribe('team-event', event => callback(event as BridgeEventPayload))
  },
  onMemberNotice: (callback: (notice: { kind: 'mail' | 'member'; text: string; memberId?: string }) => void) =>
    listen('member-notice', callback),
  /** 子助理自行汇报（self 模式）：主进程已按成员音色播报，这里只出角色气泡。 */
  onSubassistantReport: (callback: (report: { assistantId: string; displayName: string; skinId: string; text: string }) => void) =>
    listen('subassistant-report', callback),
  /** 成员会话实时进度（只读投影）：桌宠在成员头顶显示，不打开 DSH 会话、不占写句柄。 */
  onMemberProgress: (callback: (event: { assistantId: string; displayName: string; memberKind: 'text' | 'think' | 'status';
    text?: string; memberRole?: 'user' | 'assistant'; memberStatus?: 'running' | 'idle' }) => void) => listen('member/progress', callback),
  onCompanionState: (callback: (state: CompanionState) => void) => {
    subscribe('companion-state', state => callback(state as CompanionState))
  },
  onStageVisible: (callback: (visible: boolean) => void) => {
    subscribe('stage-visible', visible => callback(visible === true))
  },
  /** 主动提醒气泡（design.md §2.7）：文案由插件侧固定常量给出，这里只送到界面。 */
  onProactive: (callback: (payload: { message: string; suggestDisable: boolean }) => void) => {
    subscribe('proactive-remind', payload =>
      callback(payload as { message: string; suggestDisable: boolean }))
  },
  /** 回执主动提醒的用户选择：好 / 不用 / 关闭提醒 / 重新打开。 */
  respondProactive: (kind: 'accept' | 'decline' | 'disable' | 'enable') =>
    ipcRenderer.send('proactive-respond', kind),
  /** 讲解播放状态：是否在出声，以及合成不可用时的原因。 */
  onSpeechState: (callback: (status: SpeechStatus) => void) => {
    return listen('speech-state', status => callback(status as SpeechStatus))
  },
  /**
   * 会话流水（正文/思考/工具/输入）：按发生顺序显示，归属与出错以 chat 的返回值为准。
   *
   * 这里用 `listen` 而不是 `subscribe`：`subscribe` 会先 `removeAllListeners` 再挂，
   * 只要有两个订阅方（逐字尾，以及紧接着要接上来的九态状态机），后挂的就会把先挂的静掉；
   * 而且 React effect 重挂一次也会连带摘掉别人。返回退订函数，各自摘自己那一条。
   */
  onChatDelta: (callback: (delta: BridgeEventPayload) => void) => {
    return listen('chat-delta', payload => callback(payload as BridgeEventPayload))
  },
  /** 语音识别的流式增量：mimo 等服务边识别边出字，最终文本以 asrTranscribe 返回值为准。 */
  onAsrDelta: (callback: (delta: { requestId: string; text: string }) => void) => {
    return listen('asr-delta', payload => callback(payload as { requestId: string; text: string }))
  },
  openDoc: (path: string) => ipcRenderer.invoke('doc-open', path) as Promise<DocReplyResult>,
  openDocInDsh: () => ipcRenderer.invoke('doc-open-native') as Promise<DocReplyResult>,
  explainDoc: (path: string, from?: number, speak?: boolean, assistantId?: string) =>
    ipcRenderer.invoke('doc-explain', path, from ?? 0, speak !== false, assistantId) as Promise<DocReplyResult>,
  askDoc: (path: string, index: number, question: string, assistantId?: string) =>
    ipcRenderer.invoke('doc-ask', path, index, question, assistantId) as Promise<DocReplyResult>,
  prepareDocScripts: () => ipcRenderer.invoke('doc-script-prepare') as Promise<{ ok: boolean; error?: string }>,
  saveDocScript: (index: number, text: string) => ipcRenderer.invoke('doc-script-save', index, text) as Promise<{ ok: boolean; error?: string }>,
  officeOpen: (path: string) => ipcRenderer.invoke('office-open', path) as Promise<{ ok: boolean; error?: string }>,
  docRoots: () => ipcRenderer.invoke('doc-roots') as Promise<DocRoots>,
  addDocRoot: () => ipcRenderer.invoke('doc-add-root') as Promise<DocRoots>,
  removeDocRoot: (path: string) => ipcRenderer.invoke('doc-remove-root', path) as Promise<DocRoots>,
  forgetDocDir: (path: string) => ipcRenderer.invoke('doc-forget-dir', path) as Promise<DocRoots>,
  onDocState: (callback: (state: DocState) => void) => {
    subscribe('doc-state', state => callback(state as DocState))
  },
  onDocReply: (callback: (reply: { index: number; text: string }) => void) => {
    subscribe('doc-reply', reply => callback(reply as { index: number; text: string }))
  },
  onDocNotice: (callback: (message: string) => void) => {
    subscribe('doc-notice', message => callback(typeof message === 'string' ? message : ''))
  },
  onDocQa: (callback: (state: DocQaState) => void) => listen('doc-qa', callback),
  onDocNarration: (callback: (sentence: { sessionId: string; text: string }) => void) => listen('doc-narration', callback),
  onDocSpokenCue: (callback: (text: string) => void) => listen('doc-spoken-cue', callback),
  onDocFollowupListen: (callback: (event: { sessionId: string; maxWaitMs: number }) => void) => listen('doc-followup-listen', callback),
  docFollowupSpeech: (sessionId: string, requestId: string) => ipcRenderer.send('doc-followup-speech', sessionId, requestId),
  showDocQa: (documentSessionId: string) => ipcRenderer.send('doc-qa-show', documentSessionId),
  sendDocQuestion: (documentSessionId: string, question: string, spoken?: boolean) =>
    ipcRenderer.invoke('doc-qa-send', documentSessionId, question, spoken) as Promise<{ ok: boolean; error?: string }>,
  docEnd: (text: string) => ipcRenderer.invoke('doc-end', text) as Promise<{ ok: boolean; reply?: string; error?: string }>,
  dismissDocQa: () => ipcRenderer.send('doc-qa-dismiss'),
  // ===== 会议闭环（P6）=====
  // 音频采集在渲染层（getUserMedia），主进程只做加密落盘、仲裁与转写。
  // 停止是两段式：meeting-stop 让渲染层停流并冲刷最后一块，渲染层推完再调
  // meeting-flush-done 触发结算——顺序反了会丢会议最后几秒。
  meetingStart: (consent: MeetingConsentInput, requestId?: string) =>
    ipcRenderer.invoke('meeting-start', consent, requestId) as Promise<MeetingStartResult>,
  meetingStop: (meetingId?: string) =>
    ipcRenderer.invoke('meeting-stop', meetingId) as Promise<SimpleOkResult>,
  /** 桌面命令预填的会议启动参数；会议页挂载时取一次，收到即开录。 */
  meetingTakeCommand: () => ipcRenderer.invoke('meeting-take-command') as Promise<{ requestId: string; consent: MeetingConsentInput } | null>,
  onMeetingCommand: (callback: (command: { requestId: string; consent: MeetingConsentInput }) => void) =>
    listen('meeting-command', callback),
  /**
   * 渲染层推一块 base64 PCM（16kHz mono Int16），到主进程立即加密落盘。meta 是分轨时间轴
   * （音轨、轨内序号、起点、原始采样率、16k 帧数）：两路各自成轨，不交错拼接。
   */
  meetingChunk: (meetingId: string, chunkBase64: string, meta?: MeetingChunkMeta) =>
    ipcRenderer.invoke('meeting-chunk', meetingId, chunkBase64, meta) as Promise<SimpleOkResult>,
  /** 某条音轨拿不到（loopback 采集失败）时如实上报，主进程标缺失、不伪造静音。 */
  meetingTrackMissing: (meetingId: string, kind: 'mic' | 'loopback', reason?: string) =>
    ipcRenderer.invoke('meeting-track-missing', meetingId, kind, reason) as Promise<SimpleOkResult>,
  /**
   * 系统音频（会议"对方的声音"）现在能不能采。
   *
   * 麦克风权限与系统音频权限是两件事（macOS 上前者在"麦克风"页、后者在"屏幕与系统录音"页），
   * 所以这条只回答后者；麦克风由 getUserMedia 自己报。
   */
  meetingLoopbackCapability: () =>
    ipcRenderer.invoke('meeting-loopback-capability') as Promise<{ available: boolean; reason: string | null }>,
  /** 渲染层停流并推完最后一块后回报，触发结算与转写。 */
  meetingFlushDone: (meetingId: string, report?: MeetingFlushReport) =>
    ipcRenderer.invoke('meeting-flush-done', meetingId, report) as Promise<SimpleOkResult>,
  meetingState: () => ipcRenderer.invoke('meeting-state') as Promise<MeetingRuntimeState>,
  /** 删除整场会议（录音、转写与纪要）；主进程会先弹原生确认。 */
  meetingDelete: (meetingId: string) =>
    ipcRenderer.invoke('meeting-delete', meetingId) as Promise<SimpleOkResult>,
  meetingTranscribe: (meetingId: string) =>
    ipcRenderer.invoke('meeting-transcribe', meetingId) as Promise<SimpleOkResult>,
  /** 只重试转写失败的片段（缺口占位段），其余段与用户的修订不动。复用 meeting-transcribe 通道。 */
  meetingRetryFailed: (meetingId: string) =>
    ipcRenderer.invoke('meeting-transcribe', meetingId, 'failed-only') as Promise<SimpleOkResult>,
  meetingSpeakers: (meetingId: string) =>
    ipcRenderer.invoke('meeting-speakers', meetingId) as Promise<MeetingSpeakersResult>,
  meetingSpeakerRename: (meetingId: string, speaker: string, label: string) =>
    ipcRenderer.invoke('meeting-speaker-rename', meetingId, speaker, label) as Promise<MeetingEditResult>,
  meetingSpeakerMerge: (meetingId: string, fromSpeaker: string, intoSpeaker: string) =>
    ipcRenderer.invoke('meeting-speaker-merge', meetingId, fromSpeaker, intoSpeaker) as Promise<MeetingEditResult>,
  meetingSpeakerSplit: (meetingId: string, indexes: number[], label: string) =>
    ipcRenderer.invoke('meeting-speaker-split', meetingId, indexes, label) as Promise<MeetingEditResult>,
  meetingMinutes: (meetingId: string) =>
    ipcRenderer.invoke('meeting-minutes', meetingId) as Promise<MeetingMinutesResult>,
  // 以下五个复用 meeting-minutes 通道（第二个参数是动作），舞台侧 IPC 面不新增通道。
  meetingMinutesGenerate: (meetingId: string) =>
    ipcRenderer.invoke('meeting-minutes', meetingId, { action: 'generate' }) as Promise<MinutesGenerateResult>,
  meetingMinutesRevise: (meetingId: string, instruction: string) =>
    ipcRenderer.invoke('meeting-minutes', meetingId, { action: 'revise', instruction }) as Promise<MinutesGenerateResult>,
  meetingMinutesRevokeEgress: (meetingId: string) =>
    ipcRenderer.invoke('meeting-minutes', meetingId, { action: 'revoke-egress' }) as Promise<SimpleOkResult>,
  meetingMinutesEditItem: (meetingId: string, itemId: string, patch: MinutesItemPatch) =>
    ipcRenderer.invoke('meeting-minutes', meetingId, { action: 'edit', itemId, patch }) as Promise<MeetingMinutesEditResult>,
  meetingMinutesExport: (meetingId: string) =>
    ipcRenderer.invoke('meeting-minutes', meetingId, { action: 'export' }) as Promise<MeetingMinutesExportResult>,
  meetingMinutesSaveFile: (meetingId: string, digest: string, revision: number) =>
    ipcRenderer.invoke('meeting-minutes', meetingId, { action: 'save-file', digest, revision }) as Promise<MeetingMinutesFileResult>,
  meetingMinutesUseLocal: (meetingId: string) =>
    ipcRenderer.invoke('meeting-minutes', meetingId, { action: 'use-local' }) as Promise<SimpleOkResult>,
  meetingMinutesConfirm: (meetingId: string, digest?: string) =>
    ipcRenderer.invoke('meeting-minutes-confirm', meetingId, digest) as Promise<MeetingEditResult>,
  meetingTodoImport: (request: MeetingTodoRequest) =>
    ipcRenderer.invoke('meeting-todo-import', request) as Promise<MeetingTodoResult>,
  /**
   * 把已确认的会议纪要交给个人助理，成为日报可引用的证据。
   * 主进程会先弹原生对话框（显示正文预览与去向）；用户取消则一个请求都不发。
   */
  evidenceIntakeMinutes: (meetingId: string) =>
    ipcRenderer.invoke('evidence-intake-minutes', meetingId) as Promise<EvidenceIntakeOutcome>,
  /** 把当前窗口的文字记为工作证据（同样先弹原生确认框）。 */
  evidenceIntakeWindow: () =>
    ipcRenderer.invoke('evidence-intake-window') as Promise<EvidenceIntakeOutcome>,
  /** 会议开始：渲染层据此开 getUserMedia 采音。 */
  onMeetingStarted: (callback: (payload: MeetingStartedPayload) => void) => {
    subscribe('meeting-started', payload => callback(payload as MeetingStartedPayload))
  },
  /** 主进程请求停流：渲染层停 getUserMedia、冲刷最后一块后调 meetingFlushDone。 */
  onMeetingStopping: (callback: (payload: { meetingId: string }) => void) => {
    subscribe('meeting-stopping', payload => callback(payload as { meetingId: string }))
  },
  /** 会议运行时状态投影（录音/停止/转写进度/最近会议）。 */
  onMeetingState: (callback: (state: MeetingRuntimeState) => void) => {
    subscribe('meeting-state-changed', state => callback(state as MeetingRuntimeState))
  },
  exitDone: () => ipcRenderer.send('exit-done'),
})
