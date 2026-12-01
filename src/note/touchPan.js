// 편집 화면의 손가락 처리: 한 손가락 = 화면 이동, 두 손가락 = 확대·축소.
// 손바닥 막기:
//  - 펜을 쓰는 중·쓴 직후(PALM_GUARD_MS)에 새로 닿는 손은 무시한다
//  - 펜이 닿는 순간 아직 화면에 있는 손은 손바닥으로 보고, 그 손이 밀어 놓은 화면을 처음 자리로 되돌린다
//    (글씨를 쓰려고 손을 먼저 얹고 미끄러지는 경우)
import { pinchDistance } from './zoom'

export const PALM_GUARD_MS = 1500

const center = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })

/**
 * getScroll(): { left, top }, setScroll({ left, top }),
 * onPinch({ phase: 'start'|'move'|'end'|'cancel', ratio?, clientX?, clientY? })
 */
export function createTouchPan({ getScroll, setScroll, onPinch = () => {}, now = Date.now }) {
  const touches = new Map() // pointerId → { x, y }
  let pinch = null // { startDist }
  let startScroll = null // 손이 처음 닿았을 때 화면 위치
  let lastPen = -Infinity

  return {
    /** 손가락이 닿음. 받아들였으면 true */
    down(id, x, y) {
      if (now() - lastPen < PALM_GUARD_MS) return false
      if (touches.size === 0) startScroll = getScroll()
      touches.set(id, { x, y })
      if (touches.size === 2) {
        const [a, b] = [...touches.values()]
        pinch = { startDist: pinchDistance(a, b) }
        const c = center(a, b)
        onPinch({ phase: 'start', ratio: 1, clientX: c.x, clientY: c.y })
      }
      return true
    },

    move(id, x, y) {
      const prev = touches.get(id)
      if (!prev) return
      if (now() - lastPen < PALM_GUARD_MS) return // 펜을 쓰는 동안엔 움직이지 않음
      const next = { x, y }
      touches.set(id, next)
      if (touches.size >= 2 && pinch) {
        const [a, b] = [...touches.values()]
        const c = center(a, b)
        onPinch({ phase: 'move', ratio: pinchDistance(a, b) / pinch.startDist, clientX: c.x, clientY: c.y })
      } else if (touches.size === 1) {
        const s = getScroll()
        setScroll({ left: s.left - (next.x - prev.x), top: s.top - (next.y - prev.y) })
      }
    },

    up(id) {
      if (!touches.delete(id)) return
      if (pinch && touches.size < 2) {
        pinch = null
        onPinch({ phase: 'end' })
      }
      if (touches.size === 0) startScroll = null
    },

    /** 펜(펜슬)이 화면에 닿음: 남아 있는 손은 손바닥 → 되돌리고 잊는다 */
    penDown() {
      lastPen = now()
      if (touches.size === 0) return
      if (pinch) {
        pinch = null
        onPinch({ phase: 'cancel' })
      }
      if (startScroll) setScroll(startScroll)
      touches.clear()
      startScroll = null
    },

    /** 펜을 움직이거나 떼거나 가까이 댐 (손바닥 막기 시간 연장) */
    penActive() {
      lastPen = now()
    },

    get touchCount() {
      return touches.size
    },
  }
}
