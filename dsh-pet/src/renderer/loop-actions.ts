/**
 * 状态档循环动作编排：工作/休息两档可按形象指定循环动作，指定后压过默认生活态。
 * 清单只列该形象当前真实有素材的动作；存过的动作素材没了就回退默认并标注。
 */
import { customActionsFor } from './custom-skin-registry.ts'
import type { SkinFrames, SkinImages, SkinVideos } from './usePetImage.js'

/** 内置生活态候选（与行为引擎 PetAction 的生活态子集一致）。 */
export const LIFE_LOOP_ACTIONS = ['idle', 'walk', 'jump', 'wave', 'sleep', 'happy', 'sit', 'read', 'play', 'lie', 'write'] as const

export interface LoopActionSetting {
  working?: string | null
  resting?: string | null
}
export type LoopActionsConfig = Readonly<Record<string, LoopActionSetting | undefined>>

export interface ResolvedLoopOverride {
  working: string | null
  resting: string | null
  missingWorking: boolean
  missingResting: boolean
}

/** 该形象当前已有素材的动作：内置生活态里有图/帧/视频的 + 它登记的自定义动作。 */
export function availableLoopActions(skin: string, images: SkinImages, frames: SkinFrames, videos: SkinVideos): string[] {
  const has = (action: string): boolean => Boolean(videos[action] || frames[action]?.length || (images as Record<string, string | undefined>)[action])
  const life = LIFE_LOOP_ACTIONS.filter(has)
  const custom = customActionsFor(skin).filter(action => !life.includes(action as (typeof LIFE_LOOP_ACTIONS)[number]))
  return [...life, ...custom]
}

/** 存储值 → 生效覆盖：不在当前素材清单里的指定回退 null（默认行为），并标缺失供设置页提示。 */
export function resolveLoopOverride(setting: LoopActionSetting | undefined, available: readonly string[]): ResolvedLoopOverride {
  const pick = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)
  const working = pick(setting?.working)
  const resting = pick(setting?.resting)
  const has = (value: string | null): boolean => value !== null && available.includes(value)
  return {
    working: has(working) ? working : null,
    resting: has(resting) ? resting : null,
    missingWorking: working !== null && !has(working),
    missingResting: resting !== null && !has(resting),
  }
}