import { delay, isAxClick, ocrTarget, toPoint, tween, visibleOnly } from '../src/actions.mjs'
import { untilAbort } from '../src/planning-turn.mjs'
import { verifyOcrClick } from './ocr.mjs'
import { viewport } from '../src/viewport.mjs'
import {
  JitterFilter,
  findDisplayById,
  isSyntheticMove,
  pointDistance,
  resolveDisplay,
  sameDisplayMetrics,
  sameRect,
} from './virtual-pointer.mjs'
import { openX11 } from './x11.mjs'
import { openMac } from './macos.mjs'
import { openWindows } from './windows.mjs'

function contains(rect, p) {
  return p.x >= rect.x && p.x < rect.x + rect.width && p.y >= rect.y && p.y < rect.y + rect.height
}

const CLICK_ACTIONS = new Set(['click', 'doubleClick', 'rightClick'])

export class Control {
  constructor(platform, panel, callbacks, adapter, os = process.platform) {
    this.panel = panel
    this.events = callbacks
    this.os = os
    this.screen = platform.screen
    const resolved = resolveDisplay(platform.screen, callbacks.displayId ?? callbacks.region?.displayId ?? null)
    this.display = {
      ...resolved,
      bounds: { ...resolved.bounds },
      ...(resolved.workArea ? { workArea: { ...resolved.workArea } } : {}),
      ...(resolved.size ? { size: { ...resolved.size } } : {}),
    }
    this.area = viewport(this.display.bounds, callbacks.region)
    this.jitter = new JitterFilter()
    this.userInputSeq = 0
    this.nonJitterMoveSeq = 0
    this.activePointerInput = false
    this.activeBorrow = null
    this.lastBorrowMetrics = null
    const open = adapter ?? { darwin: openMac, linux: openX11, win32: openWindows }[os]
    if (!open) throw Error('此系统暂不支持控制桌面')
    this.driver = open(platform, this.display)
    try {
      this.sample = this.driver.sample()
      this.target = this.driver.foreground()
    } catch (e) {
      this.driver.close()
      throw e
    }
    this.timer = setInterval(() => {
      try {
        this.observe()
      } catch {
        callbacks.fault('无法监测本机输入，已停止控制')
      }
    }, 16)
  }

  isDisplayValid() {
    if (this.closed) return false
    const current = findDisplayById(this.screen, this.display.id)
    return sameDisplayMetrics(current, this.display)
  }

  moveSynthetic(pos, dragging = false) {
    const now = performance.now()
    this.synthetic = [...(this.synthetic ?? []).slice(-6), { x: pos.x, y: pos.y, time: now }]
    this.jitter.reset(pos, now)
    this.driver.move(pos, dragging)
  }

  observe() {
    if (this.closed) return
    const current = this.driver.sample()
    const prior = this.sample
    this.sample = current
    if (current.esc && !prior.esc) {
      this.userInputSeq++
      this.events.escape()
      return
    }
    if (current.esc) return
    const onPanel = contains(this.panel.getBounds(), current)
    if (!this.panel.isFocused()) {
      const id = this.driver.foreground()
      if (id) this.target = id
      this.events.focus?.(id)
    }
    const now = performance.now()
    const moved = pointDistance(current, prior)
    const matchedSynthetic = isSyntheticMove(this.synthetic, current, now)
    if (matchedSynthetic) this.jitter.reset(current, now)
    const unexpected = moved > 1 && !matchedSynthetic
    const jitterInfo = unexpected ? this.jitter.classify(prior, current, now) : { step: moved, drift: 0, jitter: true }
    if (unexpected && !jitterInfo.jitter) this.nonJitterMoveSeq++
    const newButtons = current.buttons & ~prior.buttons
    // On macOS, synthetic clicks use a private CGEventSource while api.held() reads
    // physical HID state, so physical left/right presses must never be masked.
    const heldMask = this.os === 'darwin' ? 0 : this.held ? (this.held.button === 'right' ? 6 : 1) : 0
    const down = Boolean(newButtons & ~heldMask)
    const typing = current.typing && !this.panel.isFocused()
    if (unexpected || (down && !onPanel) || typing) {
      this.userInputSeq++
      this.events.user({
        onPanel,
        changedFocus: (down && !onPanel) || typing,
        moved,
        drift: jitterInfo.drift,
        jitter: jitterInfo.jitter,
        duringInput: this.activePointerInput,
      })
    }
  }

  assertDisplay() {
    if (!this.isDisplayValid()) {
      throw Error('显示器已变化，请重新打开电脑控制')
    }
  }

  async restore(signal) {
    if (!this.panel.isFocused()) return
    const target = this.target
    if (!target) throw Error('请先切换到需要操作的窗口')
    if (this.os === 'win32') {
      // Activate while the panel still holds Win32 foreground rights; calling
      // blur() first triggers the foreground lock and rejects SetForegroundWindow.
      this.driver.activate(target)
      if (this.panel.isFocused()) this.panel.blur()
    } else {
      this.panel.blur()
      this.driver.activate(target)
    }
    for (let i = 0; i < 20; i++) {
      await delay(25, signal)
      if (!this.panel.isFocused() && this.driver.foreground() === target) return
    }
    throw Error('无法确认目标窗口，已取消输入')
  }

  release() {
    const { held } = this
    if (held) {
      this.held = null
      this.driver.button(held.button, false, this.sample, held.count)
    }
  }

  returnBorrowedCursor(borrow, { observed = false } = {}) {
    if (!borrow?.moved || this.closed) return false
    if (this.userInputSeq !== borrow.borrowSeq) return false
    if (!this.isDisplayValid()) return false
    let current
    if (observed) {
      current = this.sample
    } else {
      try {
        current = this.driver.sample()
      } catch {
        return false
      }
    }
    if (!current || current.esc || current.typing || current.buttons) return false
    if (pointDistance(borrow.end, current) > 3) return false
    try {
      this.moveSynthetic(borrow.origin, false)
      this.sample = { ...current, x: borrow.origin.x, y: borrow.origin.y }
      this.jitter.reset(this.sample, performance.now())
      return true
    } catch {
      return false
    }
  }

  async perform(a, cfg, signal, assertFocus, beforePress, verifyAx) {
    signal.throwIfAborted()
    this.assertDisplay()
    if (visibleOnly.has(a.name)) {
      this.events.overlay(a)
      return
    }
    if (cfg.guide) throw Error('仅标注模式不能控制鼠标和键盘')
    if (a.name === 'key' || a.name === 'type') {
      await this.restore(signal)
      signal.throwIfAborted()
      if (this.panel.isFocused() || !this.driver.foreground()) throw Error('无法确认输入焦点')
      assertFocus?.()
      if (a.name === 'key') this.driver.key(a.key)
      else await this.driver.type(a.text, signal, assertFocus)
      return
    }

    const axClick = isAxClick(a)
    const axArea = axClick && (verifyAx?.scope?.area ?? { ...this.area })
    const axPanel = axClick && (verifyAx?.scope?.panels?.at(-1) ?? { ...this.panel.getBounds() })
    const guard = (p) => {
      const panel = this.panel.getBounds()
      // A moved panel can cover the control without covering the pointer.
      if (axClick && (!sameRect(this.area, axArea) || !sameRect(panel, axPanel)))
        throw Error('工作区或控制条位置已变化，已取消点击')
      if (contains(panel, p)) throw Error('操作位置被控制条遮挡，请拖动控制条后重试')
      if (!contains(this.area, p)) throw Error('请将鼠标移回工作区')
    }

    const targetPoint = a.x != null ? toPoint(a, this.area) : null
    const ownerAtTarget =
      this.os === 'darwin' && targetPoint ? (this.driver.windowOwnerAt?.(targetPoint) ?? null) : null
    if (this.os === 'darwin' && a.messageReview && ownerAtTarget && this.target && ownerAtTarget !== this.target) {
      throw Error('无法确认目标窗口，已取消输入')
    }

    const fastSingle =
      this.os === 'linux' && cfg.speed === 'fast' && a.name === 'click' && !a[ocrTarget] && !axClick

    // Click actions (click, doubleClick, rightClick) use the virtual blue pointer
    // for aiming and borrow the OS cursor only for the verified press/release window.
    if (CLICK_ACTIONS.has(a.name)) {
      const actionStart = performance.now()
      const end = targetPoint
      guard(end)

      this.observe()
      signal.throwIfAborted()
      const preCheckPos = { x: this.sample.x, y: this.sample.y }
      const preCheckMoveSeq = this.nonJitterMoveSeq
      const assertCursorStill = () => {
        if (this.nonJitterMoveSeq !== preCheckMoveSeq || pointDistance(preCheckPos, this.sample) > 3) {
          throw Error('检测到鼠标移动，已取消点击')
        }
      }

      const emitPointer = (payload) => this.events.overlay?.({ name: 'pointer', preview: true, ...payload })
      emitPointer({ state: 'aim', x: a.x, y: a.y })

      try {
        if (
          this.os === 'darwin' &&
          this.panel.isFocused() &&
          this.target &&
          (!ownerAtTarget || ownerAtTarget === this.target)
        ) {
          await this.restore(signal)
          signal.throwIfAborted()
          await delay(25, signal)
          this.observe()
          signal.throwIfAborted()
          assertCursorStill()
        }

        if (a.name === 'click' && beforePress) {
          emitPointer({ state: 'clear' })
          await beforePress()
          signal.throwIfAborted()
          this.observe()
          signal.throwIfAborted()
          this.assertDisplay()
          guard(end)
          assertCursorStill()
        }

        if (axClick) verifyAx?.assertBinding?.()
        if (a[ocrTarget]) {
          emitPointer({ state: 'clear' })
          await verifyOcrClick(a, this.events.locate, signal)
          this.observe()
          signal.throwIfAborted()
          this.assertDisplay()
          guard(end)
          assertCursorStill()
        }

        // Pre-borrow readiness check: yield immediately if the user is pressing a button, dragging, or actively moving.
        this.observe()
        signal.throwIfAborted()
        this.assertDisplay()
        guard(end)
        assertCursorStill()
        if (verifyAx?.checkProtected?.(end)) throw Error('落点位于受保护区域，已取消点击')
        if (this.sample.buttons) throw Error('请先松开鼠标按键')

        let activatedOwner = null
        if (
          this.os === 'darwin' &&
          !axClick &&
          !a.messageReview &&
          ownerAtTarget &&
          (this.panel.isFocused() || this.driver.foreground() !== ownerAtTarget)
        ) {
          assertFocus?.()
          if (this.panel.isFocused()) this.panel.blur()
          try {
            this.driver.activate(ownerAtTarget)
            for (let i = 0; i < 16; i++) {
              await delay(25, signal)
              if (!this.panel.isFocused() && this.driver.foreground() === ownerAtTarget) {
                activatedOwner = ownerAtTarget
                break
              }
            }
          } catch {
            signal.throwIfAborted()
          }
          if (activatedOwner) await delay(30, signal)
          signal.throwIfAborted()
          this.observe()
          signal.throwIfAborted()
          this.assertDisplay()
          guard(end)
          assertCursorStill()
          if (verifyAx?.checkProtected?.(end)) throw Error('落点位于受保护区域，已取消点击')
          if (this.sample.buttons) throw Error('请先松开鼠标按键')
          if (activatedOwner && this.driver.foreground() !== activatedOwner) {
            throw Error('无法确认目标窗口，已取消输入')
          }
        }

        const origin = { x: this.sample.x, y: this.sample.y }
        const borrowSeq = this.userInputSeq
        const borrowStart = performance.now()
        const borrow = { origin, end, borrowSeq, moved: false }
        const button = a.name === 'rightClick' ? 'right' : 'left'
        const clicks = a.name === 'doubleClick' ? 2 : 1
        let returned = false

        let settledAfterMove = false
        this.activeBorrow = borrow
        this.activePointerInput = true
        try {
          if (pointDistance(origin, end) > 0) {
            this.moveSynthetic(end, false)
            borrow.moved = true
            this.observe()
            const tol = axClick ? 0 : 3
            for (let attempt = 0; attempt < 3 && pointDistance(end, this.sample) > tol; attempt++) {
              signal.throwIfAborted()
              if (this.userInputSeq !== borrowSeq) throw Error('检测到手动输入，已取消点击')
              settledAfterMove = true
              await delay(fastSingle ? 4 : 6, signal)
              this.observe()
            }
          }

          const checkPointer = (count) => {
            this.observe()
            signal.throwIfAborted()
            this.assertDisplay()
            guard(this.sample)
            if (axClick) verifyAx?.assertBinding?.()
            if (
              (count > 1 || settledAfterMove || this.sample.x !== end.x || this.sample.y !== end.y) &&
              verifyAx?.checkProtected?.(this.sample)
            ) {
              throw Error('落点位于受保护区域，已取消点击')
            }
            if (this.sample.buttons) throw Error('请先松开鼠标按键')
            if (this.userInputSeq !== borrowSeq) throw Error('检测到手动输入，已取消点击')
            if (axClick ? this.sample.x !== end.x || this.sample.y !== end.y : pointDistance(end, this.sample) > 3) {
              throw Error('指针偏离目标，已停止')
            }
            if (activatedOwner) {
              if (this.driver.foreground() !== activatedOwner) throw Error('无法确认目标窗口，已取消输入')
            } else {
              assertFocus?.()
            }
          }

          // Hover can replace the approved control without moving the pointer.
          // Check the settled point, then sample input again immediately before pressing.
          for (let count = 1; count <= clicks; count++) {
            if (count > 1) await delay(55, signal)
            else if (borrow.moved && (axClick || a[ocrTarget])) await delay(18, signal)
            checkPointer(count)
            if (axClick) {
              const hitTest = verifyAx?.hitTest ??
                (this.events.hitTest && verifyAx?.binding
                  ? (req, sig) => this.events.hitTest({ binding: verifyAx.binding, ...req }, sig)
                  : null)
              if (!hitTest) throw Error('缺少无障碍命中复检能力，已取消点击')
              const point = { x: this.sample.x, y: this.sample.y }
              const hit = await untilAbort(
                hitTest({ point, area: { ...this.area }, panels: [this.panel.getBounds()] }, signal),
                signal,
              )
              checkPointer(count)
              if (hit?.ok !== true || hit.matched !== true)
                throw Error('目标实时复检未通过 (' + (hit?.reason || 'rejected') + ')')
            } else if (a[ocrTarget] && (borrow.moved || activatedOwner || count > 1)) {
              await verifyOcrClick(a, this.events.locate, signal)
              checkPointer(count)
            }

            this.held = { button, count }
            try {
              this.driver.button(button, true, this.sample, count)
              await delay(fastSingle ? 12 : 16, signal)
            } finally {
              this.release()
            }
          }
        } finally {
          this.release()
          let observedAfterRelease = false
          if (!this.closed) {
            try {
              this.observe()
              observedAfterRelease = true
            } catch {
              // Fail closed if sampling throws during teardown.
            }
          }
          returned = observedAfterRelease ? this.returnBorrowedCursor(borrow, { observed: true }) : false
          this.lastBorrowMetrics = {
            action: a.name,
            borrowMs: Math.round((performance.now() - borrowStart) * 100) / 100,
            totalMs: Math.round((performance.now() - actionStart) * 100) / 100,
            returned,
          }
          this.events.timing?.('pointerBorrow', borrowStart)
          this.activeBorrow = null
          this.activePointerInput = false
        }

        signal.throwIfAborted()
        emitPointer({ state: 'click', x: a.x, y: a.y, button, count: clicks })
        return
      } catch (err) {
        emitPointer({ state: 'clear' })
        throw err
      }
    }

    // Native driver path for hover (move), scroll, and drag.
    this.events.overlay?.({ name: 'pointer', state: 'clear', preview: true })
    if (
      this.os === 'darwin' &&
      this.panel.isFocused() &&
      this.target &&
      (!ownerAtTarget || ownerAtTarget === this.target)
    ) {
      await this.restore(signal)
      signal.throwIfAborted()
      await delay(25, signal)
    }

    const move = async (dest, dragging) => {
      const end = toPoint(dest, this.area)
      guard(end)
      const emit = (p) => {
        this.observe()
        signal.throwIfAborted()
        if (dragging) {
          guard(p)
          if (verifyAx?.checkProtected?.(p)) throw Error('落点位于受保护区域，已取消点击')
        }
        this.moveSynthetic(p, dragging)
      }
      const direct = cfg.speed === 'fast' && a.name !== 'drag'
      if (direct) emit(end)
      else await tween(this.sample, end, cfg.speed, signal, emit)
      await delay(direct ? 18 : 36, signal)
      this.observe()
      signal.throwIfAborted()
      if (pointDistance(end, this.sample) > 3) throw Error('指针偏离目标，已停止')
    }

    this.activePointerInput = true
    try {
      if (a.x != null) await move(a, false)
      if (a.name === 'move') return
      if (a.name === 'scroll') {
        signal.throwIfAborted()
        this.assertDisplay()
        guard(this.sample)
        assertFocus?.()
        return a.dx ? this.driver.wheel(a.dy ?? 0, a.dx) : this.driver.wheel(a.dy)
      }
      // drag
      signal.throwIfAborted()
      this.assertDisplay()
      guard(this.sample)
      if (verifyAx?.checkProtected?.(this.sample)) throw Error('落点位于受保护区域，已取消点击')
      if (a.name === 'drag' && verifyAx?.checkProtectedDrag?.(this.sample, toPoint({ x: a.x2, y: a.y2 }, this.area))) {
        throw Error('落点位于受保护区域，已取消点击')
      }
      if (this.sample.buttons) throw Error('请先松开鼠标按键')
      assertFocus?.()
      this.held = { button: 'left', count: 1 }
      try {
        this.driver.button('left', true, this.sample, 1)
        await move({ x: a.x2, y: a.y2 }, true)
      } finally {
        this.release()
      }
    } finally {
      this.activePointerInput = false
    }
  }

  close() {
    if (this.closed) return
    const borrow = this.activeBorrow
    this.activeBorrow = null
    this.activePointerInput = false
    clearInterval(this.timer)
    try {
      this.release()
      if (borrow) this.returnBorrowedCursor(borrow)
    } finally {
      this.closed = true
      this.driver.close()
    }
  }
}
