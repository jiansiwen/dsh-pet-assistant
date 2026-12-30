/**
 * 生活功能 AI 工具：喝水提醒 / 下班倒计时 / 日程 / 备忘录。
 *
 * 只交接桌面命令 'life.invoke'；数据、校验细则与审批闸门都在桌宠端（origin 由桌宠判定为 ai）。
 * 四个高内聚工具各带 action 子命令，避免模型工具表膨胀。入参用 zod 严格校验，
 * 业务细则（如固定时间点须在提醒窗口内）由桌宠存储层把关，错误经回执原样透传。
 * 桌宠离线或未连接时返回结构化友好降级，不抛异常、不重试。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'

const OFFLINE_RESULT = { ok: false, offline: true, error: '桌面宠物未连接，数据保存在本机桌宠端；请先打开或召唤桌宠后再试' } as const

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, '时间须为 HH:mm 格式')
const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期须为 YYYY-MM-DD 格式')
const itemId = z.string().min(1).max(200)
const epoch = z.number().int()
const revision = z.number().int().min(1)

/** 与桌宠 normalizeWaterConfig 的范围一致；未知键直接拒绝。 */
const waterPatch = z.object({
  enabled: z.boolean().optional(),
  previewOnly: z.boolean().optional(),
  dailyGoalMl: z.number().int().min(500).max(8000).optional(),
  intervalMinutes: z.number().int().min(15).max(360).optional(),
  scheduleMode: z.enum(['interval', 'fixed', 'smart']).optional(),
  fixedTimes: z.array(time).max(48).optional(),
  workStart: time.optional(),
  workEnd: time.optional(),
  dndRanges: z.array(z.object({ start: time, end: time }).strict()).max(12).optional(),
  quickAmounts: z.array(z.number().int().min(100).max(2000)).min(1).max(12).optional(),
  defaultDrinkMl: z.number().int().min(100).max(2000).optional(),
  snoozeMinutes: z.number().int().min(1).max(120).optional(),
  soundEnabled: z.boolean().optional(),
  petActionEnabled: z.boolean().optional(),
}).strict()

/** 与桌宠 normalizeOffWorkConfig 的范围一致。 */
const offworkPatch = z.object({
  workdayMode: z.enum(['statutory', 'mon-fri', 'big-small', 'custom']).optional(),
  bigWeekAnchorDate: dateKey.optional(),
  customWorkdays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
  workStart: time.optional(),
  workEnd: time.optional(),
  lunchEnabled: z.boolean().optional(),
  lunchStart: time.optional(),
  lunchEnd: time.optional(),
  payDay: z.number().int().min(1).max(31).optional(),
  incomeType: z.enum(['daily', 'monthly', 'hourly']).optional(),
  incomeAmount: z.number().min(0).max(1_000_000_000).optional(),
  themeIndex: z.number().int().min(0).max(4).optional(),
  offworkRemindEnabled: z.boolean().optional(),
}).strict()

const waterArgs = z.object({
  action: z.enum(['status', 'log', 'undo', 'delete', 'update_config', 'snooze', 'pause', 'resume']),
  amountMl: z.number().int().min(100).max(2000).optional(),
  id: itemId.optional(),
  minutes: z.number().int().min(1).max(120).optional(),
  patch: waterPatch.optional(),
}).strict()

const offworkArgs = z.object({
  action: z.enum(['overview', 'update_config', 'sync_holidays']),
  patch: offworkPatch.optional(),
  year: z.number().int().min(1).max(9999).optional(),
}).strict()

const scheduleArgs = z.object({
  action: z.enum(['list', 'create', 'update', 'delete', 'complete']),
  includeCompleted: z.boolean().optional(),
  id: itemId.optional(),
  revision: revision.optional(),
  title: z.string().min(1).max(200).optional(),
  notes: z.string().max(5000).optional(),
  allDay: z.boolean().optional(),
  startAt: epoch.optional(),
  endAt: epoch.nullable().optional(),
  repeat: z.enum(['none', 'daily', 'workdays', 'weekly', 'monthly']).optional(),
  remindBeforeMin: z.number().int().min(0).max(525600).nullable().optional(),
  done: z.boolean().optional(),
}).strict()

const memoArgs = z.object({
  action: z.enum(['list', 'search', 'create', 'update', 'delete', 'toggle_pin', 'toggle_done', 'toggle_archive']),
  includeArchived: z.boolean().optional(),
  query: z.string().min(1).max(200).optional(),
  id: itemId.optional(),
  revision: revision.optional(),
  title: z.string().max(200).optional(),
  content: z.string().max(20000).optional(),
  pinned: z.boolean().optional(),
  remindAt: epoch.nullable().optional(),
  done: z.boolean().optional(),
  archived: z.boolean().optional(),
}).strict()

/** 工具表里的 patch 规格：与 zod strict 一致，未知键不开放。 */
const waterPatchParam = {
  type: 'object' as const, additionalProperties: false,
  description: 'update_config 的配置补丁，只传要改的键',
  properties: {
    enabled: { type: 'boolean' as const, description: '提醒总开关' },
    previewOnly: { type: 'boolean' as const, description: '仅预览不弹气泡' },
    dailyGoalMl: { type: 'integer' as const, description: '每日目标 500–8000ml' },
    intervalMinutes: { type: 'integer' as const, description: '间隔 15–360 分钟' },
    scheduleMode: { type: 'string' as const, enum: ['interval', 'fixed', 'smart'] as const, description: '提醒模式' },
    fixedTimes: { type: 'array' as const, items: { type: 'string' as const }, description: '固定时间点 HH:mm，最多 48 个' },
    workStart: { type: 'string' as const, description: '提醒开始 HH:mm' },
    workEnd: { type: 'string' as const, description: '提醒结束 HH:mm' },
    dndRanges: { type: 'array' as const, items: { type: 'object' as const, additionalProperties: false, properties: { start: { type: 'string' as const }, end: { type: 'string' as const } } }, description: '免打扰时段，最多 12 个' },
    quickAmounts: { type: 'array' as const, items: { type: 'integer' as const }, description: '快捷杯量 100–2000ml，1–12 个' },
    defaultDrinkMl: { type: 'integer' as const, description: '默认杯量 100–2000ml' },
    snoozeMinutes: { type: 'integer' as const, description: '稍后提醒 1–120 分钟' },
    soundEnabled: { type: 'boolean' as const, description: '提示音/朗读' },
    petActionEnabled: { type: 'boolean' as const, description: '宠物动作联动' },
  },
}
const offworkPatchParam = {
  type: 'object' as const, additionalProperties: false,
  description: 'update_config 的配置补丁，只传要改的键',
  properties: {
    workdayMode: { type: 'string' as const, enum: ['statutory', 'mon-fri', 'big-small', 'custom'] as const, description: '工作日模式' },
    bigWeekAnchorDate: { type: 'string' as const, description: '大小周大周基准日 YYYY-MM-DD' },
    customWorkdays: { type: 'array' as const, items: { type: 'integer' as const }, description: '自定义工作日 0=周日..6=周六' },
    workStart: { type: 'string' as const, description: '上班 HH:mm' },
    workEnd: { type: 'string' as const, description: '下班 HH:mm' },
    lunchEnabled: { type: 'boolean' as const, description: '是否扣除午休' },
    lunchStart: { type: 'string' as const, description: '午休开始 HH:mm' },
    lunchEnd: { type: 'string' as const, description: '午休结束 HH:mm' },
    payDay: { type: 'integer' as const, description: '每月发薪日 1–31' },
    incomeType: { type: 'string' as const, enum: ['daily', 'monthly', 'hourly'] as const, description: '收入模式' },
    incomeAmount: { type: 'number' as const, description: '收入金额 0–10 亿' },
    themeIndex: { type: 'integer' as const, description: '外观样式 0–4' },
    offworkRemindEnabled: { type: 'boolean' as const, description: '下班到点气泡提醒' },
  },
}

export function registerLifeTools(host: { tools: { register(definition: unknown): () => void } }, desktop: {
  request(command: string, payload: Record<string, unknown>, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<unknown>
  binding?(agent: unknown): string | null
  log?(message: string): void
}): () => void {
  const disposers: Array<() => void> = []
  const output = { schema: { type: 'string' } as const, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] }
  const only = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every(key => keys.includes(key))
  const invalid = (error: string) => JSON.stringify({ ok: false, error })
  const parseFail = (error: z.ZodError) => invalid(`参数无效：${error.issues.map(issue => `${issue.path.join('.') || '入参'} ${issue.message}`).join('；')}`)

  /** 统一转发：绑定闸门 → life.invoke → 会话复核；超时/通道停止按离线降级。 */
  const run = async (action: string, payload: Record<string, unknown>, exec: { agent?: unknown; signal?: AbortSignal }): Promise<string> => {
    const bindingId = desktop.binding?.(exec?.agent)
    if (desktop.binding && !bindingId) return JSON.stringify(OFFLINE_RESULT)
    if (!(exec?.signal instanceof AbortSignal) || exec.signal.aborted) return invalid('只接受当前本人桌面会话中的明确请求')
    try {
      const result = await desktop.request('life.invoke', { action, payload }, { signal: exec.signal, timeoutMs: 8_000 })
      exec.signal.throwIfAborted()
      if (desktop.binding && desktop.binding(exec.agent) !== bindingId) return invalid('会话已变化，操作结果请在桌面核查，不会自动重试')
      return JSON.stringify({ ok: true, result })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('桌面操作超时') || message.includes('桌面命令通道已停止')) return JSON.stringify(OFFLINE_RESULT)
      desktop.log?.(`[life-tools] ${action} 失败：${message}`)
      return invalid(message)
    }
  }

  try {
    disposers.push(host.tools.register(defineTool({
      name: 'personal_assistant_water',
      description: '管理桌宠的喝水提醒：status 查询今日进度与下次提醒；log 记录一杯饮水（默认 250ml）；undo 撤销最近一杯；delete 删除指定记录；update_config 修改目标/间隔/模式等配置；snooze 稍后提醒；pause/resume 暂停或恢复提醒。数据保存在本机桌宠端，桌宠未连接时会返回离线提示。',
      parameters: {
        action: { type: 'string', required: true, enum: ['status', 'log', 'undo', 'delete', 'update_config', 'snooze', 'pause', 'resume'], description: '喝水操作' },
        amountMl: { type: 'number', description: 'log 时的饮水量（100–2000ml），省略为 250' },
        id: { type: 'string', description: 'delete 时的饮水记录编号' },
        minutes: { type: 'number', description: 'snooze 的稍后分钟数（1–120），省略用桌面设置' },
        patch: waterPatchParam,
      }, output,
      async execute(raw: unknown, exec) {
        const parsed = waterArgs.safeParse(raw)
        if (!parsed.success) return parseFail(parsed.error)
        const args = parsed.data
        if (args.action === 'log') {
          if (!only(args, ['action', 'amountMl'])) return invalid('记录饮水参数无效')
          return run('water.log', { amountMl: args.amountMl ?? 250 }, exec)
        }
        if (args.action === 'delete') {
          if (!only(args, ['action', 'id']) || args.id === undefined) return invalid('删除饮水记录需要记录编号')
          return run('water.delete', { id: args.id }, exec)
        }
        if (args.action === 'update_config') {
          if (!only(args, ['action', 'patch']) || args.patch === undefined || Object.keys(args.patch).length === 0) return invalid('修改配置需要至少一项配置补丁')
          return run('water.updateConfig', { patch: args.patch }, exec)
        }
        if (args.action === 'snooze') {
          if (!only(args, ['action', 'minutes'])) return invalid('稍后提醒参数无效')
          return run('water.snooze', args.minutes === undefined ? {} : { minutes: args.minutes }, exec)
        }
        if (args.action === 'pause' || args.action === 'resume') {
          if (!only(args, ['action'])) return invalid('暂停/恢复参数无效')
          return run('water.pause', { paused: args.action === 'pause' }, exec)
        }
        if (!only(args, ['action'])) return invalid('查询/撤销参数无效')
        return run(args.action === 'status' ? 'water.status' : 'water.undo', {}, exec)
      },
    })))
    disposers.push(host.tools.register(defineTool({
      name: 'personal_assistant_offwork',
      description: '管理桌宠的下班倒计时：overview 查询当前上下班状态、剩余时间与发薪日；update_config 修改工作日模式/上下班时间/午休/发薪日/收入/主题/到点提醒；sync_holidays 同步指定年份的法定节假日与调休。桌宠未连接时返回离线提示。',
      parameters: {
        action: { type: 'string', required: true, enum: ['overview', 'update_config', 'sync_holidays'], description: '下班倒计时操作' },
        patch: offworkPatchParam,
        year: { type: 'number', description: 'sync_holidays 的年份，省略为当前年' },
      }, output,
      async execute(raw: unknown, exec) {
        const parsed = offworkArgs.safeParse(raw)
        if (!parsed.success) return parseFail(parsed.error)
        const args = parsed.data
        if (args.action === 'update_config') {
          if (!only(args, ['action', 'patch']) || args.patch === undefined || Object.keys(args.patch).length === 0) return invalid('修改配置需要至少一项配置补丁')
          return run('offwork.updateConfig', { patch: args.patch }, exec)
        }
        if (args.action === 'sync_holidays') {
          if (!only(args, ['action', 'year'])) return invalid('同步节假日参数无效')
          return run('offwork.syncHolidays', args.year === undefined ? {} : { year: args.year }, exec)
        }
        if (!only(args, ['action'])) return invalid('查询下班状态参数无效')
        return run('offwork.overview', {}, exec)
      },
    })))
    disposers.push(host.tools.register(defineTool({
      name: 'personal_assistant_schedule',
      description: '管理桌宠日程：list 列出日程（可含已完成）；create 新建日程（标题与开始时间必填，支持重复与提前提醒）；update 修改日程（须带编号与当前版本号，标题与开始时间必填）；delete 删除；complete 标记完成。时间用毫秒时间戳。桌宠未连接时返回离线提示。',
      parameters: {
        action: { type: 'string', required: true, enum: ['list', 'create', 'update', 'delete', 'complete'], description: '日程操作' },
        includeCompleted: { type: 'boolean', description: 'list 时是否包含已完成日程' },
        id: { type: 'string', description: 'update/delete/complete 的日程编号' },
        revision: { type: 'number', description: 'update 时的当前版本号（先 list 取得）' },
        title: { type: 'string', description: '日程标题（≤200 字），create/update 必填' },
        notes: { type: 'string', description: '备注（≤5000 字）' },
        allDay: { type: 'boolean', description: '是否全天日程' },
        startAt: { type: 'number', description: '开始时间毫秒时间戳，create/update 必填' },
        endAt: { type: 'number', description: '结束时间毫秒时间戳，可为 null' },
        repeat: { type: 'string', enum: ['none', 'daily', 'workdays', 'weekly', 'monthly'], description: '重复方式' },
        remindBeforeMin: { type: 'number', description: '提前提醒分钟数（0=准点，null=不提醒）' },
        done: { type: 'boolean', description: 'complete 时是否完成，默认 true' },
      }, output,
      async execute(raw: unknown, exec) {
        const parsed = scheduleArgs.safeParse(raw)
        if (!parsed.success) return parseFail(parsed.error)
        const args = parsed.data
        const inputKeys = ['title', 'notes', 'allDay', 'startAt', 'endAt', 'repeat', 'remindBeforeMin'] as const
        const pickInput = () => Object.fromEntries(inputKeys.filter(key => args[key] !== undefined).map(key => [key, args[key]]))
        if (args.action === 'create') {
          if (!only(args, ['action', ...inputKeys]) || args.title === undefined || args.startAt === undefined) return invalid('新建日程需要标题与开始时间')
          return run('schedule.upsert', { input: pickInput() }, exec)
        }
        if (args.action === 'update') {
          if (!only(args, ['action', 'id', 'revision', ...inputKeys]) || args.id === undefined || args.revision === undefined
            || args.title === undefined || args.startAt === undefined) return invalid('修改日程需要编号、版本号、标题与开始时间')
          return run('schedule.upsert', { input: { id: args.id, revision: args.revision, ...pickInput() } }, exec)
        }
        if (args.action === 'delete' || args.action === 'complete') {
          if (!only(args, args.action === 'delete' ? ['action', 'id'] : ['action', 'id', 'done']) || args.id === undefined) return invalid('删除/完成日程需要日程编号')
          return args.action === 'delete'
            ? run('schedule.delete', { id: args.id }, exec)
            : run('schedule.toggleDone', { id: args.id, done: args.done ?? true }, exec)
        }
        if (!only(args, ['action', 'includeCompleted'])) return invalid('列出日程参数无效')
        return run('schedule.list', args.includeCompleted === undefined ? {} : { includeCompleted: args.includeCompleted }, exec)
      },
    })))
    disposers.push(host.tools.register(defineTool({
      name: 'personal_assistant_memo',
      description: '管理桌宠备忘录：list 列出备忘（可含归档）；search 按关键词搜索；create 新建（正文必填，可设标题/置顶/提醒时间）；update 修改（须带编号与当前版本号，正文必填）；delete 删除；toggle_pin/toggle_done/toggle_archive 切换置顶/完成/归档。时间用毫秒时间戳。桌宠未连接时返回离线提示。',
      parameters: {
        action: { type: 'string', required: true, enum: ['list', 'search', 'create', 'update', 'delete', 'toggle_pin', 'toggle_done', 'toggle_archive'], description: '备忘录操作' },
        includeArchived: { type: 'boolean', description: 'list 时是否包含已归档备忘' },
        query: { type: 'string', description: 'search 的关键词（≤200 字）' },
        id: { type: 'string', description: 'update/delete/切换操作的备忘编号' },
        revision: { type: 'number', description: 'update 时的当前版本号（先 list 取得）' },
        title: { type: 'string', description: '标题（≤200 字），省略取正文首行' },
        content: { type: 'string', description: '正文（≤20000 字），create/update 必填' },
        pinned: { type: 'boolean', description: '是否置顶（create/update/toggle_pin）' },
        remindAt: { type: 'number', description: '提醒时间毫秒时间戳，可为 null' },
        done: { type: 'boolean', description: 'toggle_done 是否完成，省略为切换' },
        archived: { type: 'boolean', description: 'toggle_archive 是否归档，省略为切换' },
      }, output,
      async execute(raw: unknown, exec) {
        const parsed = memoArgs.safeParse(raw)
        if (!parsed.success) return parseFail(parsed.error)
        const args = parsed.data
        if (args.action === 'create' || args.action === 'update') {
          const allowed = args.action === 'create' ? ['action', 'title', 'content', 'pinned', 'remindAt'] : ['action', 'id', 'revision', 'title', 'content', 'pinned', 'remindAt']
          if (!only(args, allowed) || args.content === undefined
            || (args.action === 'update' && (args.id === undefined || args.revision === undefined))) {
            return invalid(args.action === 'create' ? '新建备忘需要正文' : '修改备忘需要编号、版本号与正文')
          }
          const input = {
            ...(args.id === undefined ? {} : { id: args.id }),
            ...(args.revision === undefined ? {} : { revision: args.revision }),
            content: args.content,
            ...(args.title === undefined ? {} : { title: args.title }),
            ...(args.pinned === undefined ? {} : { pinned: args.pinned }),
            ...(args.remindAt === undefined ? {} : { remindAt: args.remindAt }),
          }
          return run('memo.upsert', { input }, exec)
        }
        if (args.action === 'search') {
          if (!only(args, ['action', 'query']) || args.query === undefined) return invalid('搜索备忘需要关键词')
          return run('memo.list', { query: args.query }, exec)
        }
        if (args.action === 'delete' || args.action === 'toggle_pin' || args.action === 'toggle_done' || args.action === 'toggle_archive') {
          const flag = args.action === 'toggle_pin' ? 'pinned' : args.action === 'toggle_done' ? 'done' : 'archived'
          if (!only(args, ['action', 'id', flag]) || args.id === undefined) return invalid('删除/切换备忘需要备忘编号')
          if (args.action === 'delete') return run('memo.delete', { id: args.id }, exec)
          const value = args[flag as 'pinned' | 'done' | 'archived']
          const payload = value === undefined ? { id: args.id } : { id: args.id, [flag]: value }
          const action = args.action === 'toggle_pin' ? 'memo.togglePin' : args.action === 'toggle_done' ? 'memo.toggleDone' : 'memo.toggleArchive'
          return run(action, payload, exec)
        }
        if (!only(args, ['action', 'includeArchived'])) return invalid('列出备忘参数无效')
        return run('memo.list', args.includeArchived === undefined ? {} : { includeArchived: args.includeArchived }, exec)
      },
    })))
  } catch (error) {
    while (disposers.length) disposers.pop()!()
    throw error
  }
  return () => { while (disposers.length) disposers.pop()!() }
}