import { useEffect, useRef, useState } from 'react'
import { registerPanelHitbox } from './stage-layout.js'
import type { RandomActionsPayload } from './types.js'

const HITBOX_KEY = '__random_actions__'

/** 右键"随机动作"的常驻勾选面板：原生菜单点一下就收，这里勾多少下都不关，固定位置不闪。 */
export default function RandomActionsPanel() {
  const [payload, setPayload] = useState<RandomActionsPayload | null>(null)
  const [checked, setChecked] = useState<string[]>([])
  const [error, setError] = useState('')
  const ref = useRef<HTMLDivElement | null>(null)
  const checkedRef = useRef(checked)
  checkedRef.current = checked

  useEffect(() => window.petApi.onOpenRandomActions(p => {
    setPayload(p)
    setChecked(p.checked)
    setError('')
  }), [])

  // 整层窗口平时鼠标穿透；注册命中盒后主进程才让这块区域收得到点击。
  useEffect(() => {
    const el = ref.current
    if (!el || !payload) return
    const place = () => {
      const rect = el.getBoundingClientRect()
      registerPanelHitbox({ x1: rect.left, y1: rect.top, x2: rect.right, y2: rect.bottom }, HITBOX_KEY)
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(el)
    window.addEventListener('resize', place)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', place)
      registerPanelHitbox(null, HITBOX_KEY)
    }
  }, [payload])

  useEffect(() => {
    if (!payload) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setPayload(null) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [payload])

  if (!payload) return null
  const toggle = async (id: string, on: boolean) => {
    const prev = checkedRef.current
    const next = on ? [...new Set([...prev, id])] : prev.filter(a => a !== id)
    setChecked(next)
    setError('')
    try {
      const result = await window.petApi.setRandomActions(payload.assistantId, next)
      if (!result.ok) {
        setError(result.error ?? '保存失败')
        setChecked(prev)
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
      setChecked(prev)
    }
  }
  return (
    <div className="random-actions-panel" ref={ref}>
      {payload.candidates.map(c => (
        <label key={c.id} className="random-actions-item">
          <input className="random-actions-input" type="checkbox" checked={checked.includes(c.id)} onChange={e => void toggle(c.id, e.target.checked)} />
          <span>{c.label}</span>
        </label>
      ))}
      <div className="random-actions-sep" />
      <button className="random-actions-item random-actions-close" onClick={() => setPayload(null)}>关闭</button>
      {error && <div className="random-actions-error">{error}</div>}
    </div>
  )
}