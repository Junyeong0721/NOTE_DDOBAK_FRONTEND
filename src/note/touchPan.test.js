import { describe, it, expect } from 'vitest'
import { PALM_GUARD_MS, createTouchPan } from './touchPan'

function setup() {
  let t = 10_000
  const scroll = { left: 0, top: 500 }
  const pinches = []
  const pan = createTouchPan({
    getScroll: () => ({ ...scroll }),
    setScroll: (s) => Object.assign(scroll, s),
    onPinch: (p) => pinches.push(p.phase),
    now: () => t,
  })
  return { pan, scroll, pinches, tick: (ms) => { t += ms } }
}

describe('touchPan', () => {
  it('scrolls with one finger', () => {
    const { pan, scroll } = setup()
    pan.down(1, 100, 300)
    pan.move(1, 100, 250)
    pan.move(1, 90, 200)
    expect(scroll).toEqual({ left: 10, top: 600 })
    pan.up(1)
    expect(pan.touchCount).toBe(0)
  })

  it('a palm that slid before the pen touched is undone', () => {
    const { pan, scroll, tick } = setup()
    pan.down(1, 400, 700) // 손바닥을 먼저 얹음
    pan.move(1, 405, 640) // 미끄러지며 화면이 밀림
    expect(scroll.top).toBe(560)
    tick(800)
    pan.penDown() // 펜이 닿음 → 손바닥으로 판단
    expect(scroll).toEqual({ left: 0, top: 500 })
    pan.move(1, 410, 560) // 손바닥이 계속 움직여도
    expect(scroll).toEqual({ left: 0, top: 500 })
    pan.up(1)
  })

  it('a long-resting palm is undone too', () => {
    const { pan, scroll, tick } = setup()
    pan.down(1, 400, 700)
    tick(5000)
    pan.move(1, 400, 600)
    pan.penDown()
    expect(scroll.top).toBe(500)
  })

  it('ignores new touches while writing and right after', () => {
    const { pan, scroll, tick } = setup()
    pan.penDown()
    tick(300)
    expect(pan.down(2, 300, 300)).toBe(false)
    pan.move(2, 300, 100)
    expect(scroll.top).toBe(500)
    for (let i = 0; i < 5; i++) {
      tick(1000)
      pan.penActive() // 펜을 계속 쓰는 중
      expect(pan.down(3 + i, 300, 300)).toBe(false)
    }
    tick(PALM_GUARD_MS + 1)
    expect(pan.down(9, 300, 300)).toBe(true) // 펜을 놓고 잠시 뒤엔 다시 이동
    pan.move(9, 300, 250)
    expect(scroll.top).toBe(550)
  })

  it('a finger lifted before writing keeps its scroll', () => {
    const { pan, scroll, tick } = setup()
    pan.down(1, 100, 300)
    pan.move(1, 100, 100)
    pan.up(1)
    tick(100)
    pan.penDown()
    expect(scroll.top).toBe(700)
  })

  it('pinches with two fingers and cancels the pinch when the pen lands', () => {
    const { pan, pinches } = setup()
    pan.down(1, 100, 100)
    pan.down(2, 200, 100)
    pan.move(2, 300, 100)
    pan.up(2)
    expect(pinches).toEqual(['start', 'move', 'end'])
    pan.up(1)
    pan.down(1, 100, 100)
    pan.down(2, 200, 100)
    pan.penDown()
    expect(pinches.at(-1)).toBe('cancel')
    expect(pan.touchCount).toBe(0)
  })
})
