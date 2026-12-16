/**
 * 动作编排设置：按形象给"工作中/休息"两档指定循环动作。
 * 下拉只列该形象当前真实有素材的动作；存过但素材没了的指定标"缺失回退默认"。
 */
import { useState } from 'react'
import { availableLoopActions, resolveLoopOverride, type LoopActionsConfig } from './loop-actions.js'
import { usePetFrames, usePetSkinImages, usePetVideos } from './usePetImage.js'

const ACTION_LABEL: Record<string, string> = {
  idle: '站着发呆', walk: '来回走', jump: '跳一下', wave: '招手', sleep: '睡觉',
  happy: '开心', sit: '坐下', read: '看书', play: '玩耍', lie: '躺下', write: '敲电脑',
  swagger: '插兜走',
}

export default function LoopActionSettings({ config, skins, onSave }: {
  config: LoopActionsConfig
  skins: readonly string[]
  onSave(skin: string, patch: { working?: string | null; resting?: string | null }): Promise<boolean>
}) {
  const [skin, setSkin] = useState(skins[0] ?? 'panda')
  const current = skins.includes(skin) ? skin : (skins[0] ?? 'panda')
  const images = usePetSkinImages(current)
  const frames = usePetFrames(current)
  const videos = usePetVideos(current)
  const available = availableLoopActions(current, images, frames, videos)
  const resolved = resolveLoopOverride(config[current], available)
  const setting = config[current] ?? {}
  const save = (slot: 'working' | 'resting', value: string): void => {
    void onSave(current, { [slot]: value === '' ? null : value })
  }
  const select = (slot: 'working' | 'resting', missing: boolean) => (
    <label className="management-sleep">
      <span>{slot === 'working' ? '工作中循环（正在会话/讲解）' : '休息时循环（无互动入睡后）'}</span>
      <select
        value={typeof setting[slot] === 'string' ? setting[slot] as string : ''}
        onChange={event => save(slot, event.target.value)}
      >
        <option value="">跟随默认</option>
        {available.map(action => <option key={action} value={action}>{ACTION_LABEL[action] ?? action}</option>)}
        {typeof setting[slot] === 'string' && !available.includes(setting[slot] as string) && (
          <option value={setting[slot] as string}>{ACTION_LABEL[setting[slot] as string] ?? setting[slot]}（素材缺失）</option>
        )}
      </select>
      {missing && <em className="management-hint">该形象缺此动作素材，已回退默认行为。</em>}
    </label>
  )
  return (
    <>
      <label className="management-sleep">
        <span>形象</span>
        <select value={current} onChange={event => setSkin(event.target.value)}>
          {skins.map(item => <option key={item} value={item}>{item}</option>)}
        </select>
      </label>
      {select('working', resolved.missingWorking)}
      {select('resting', resolved.missingResting)}
      <p className="management-hint">指定后该形象在对应状态一直循环这个动作，直到状态切换；待批准招手、讲解与拖拽等交互仍优先。每个形象各自保存。</p>
    </>
  )
}