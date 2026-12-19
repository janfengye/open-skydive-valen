import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assertScreenUnlocked,
  sameWindowUrl,
  shortcutCandidates,
  shouldMinimizeOnClose,
} from '../desktop/window-policy.mjs'

test('sameWindowUrl matches Windows file URLs regardless of drive letter or path casing', () => {
  const expected = 'file:///c:/Users/dev/open-skydive/ui/index.html'
  assert.equal(sameWindowUrl('file:///C:/Users/dev/open-skydive/ui/index.html', expected, 'win32'), true)
  assert.equal(sameWindowUrl('file:///c:/users/dev/open-skydive/ui/index.html', expected, 'win32'), true)
  assert.equal(sameWindowUrl('file:///C:/Users/dev/open-skydive/ui/index.html?x=1', expected, 'win32'), false)
  assert.equal(sameWindowUrl('file:///C:/Users/dev/open-skydive/ui/index.html#hash', expected, 'win32'), false)
  assert.equal(sameWindowUrl('file://evil/c:/Users/dev/open-skydive/ui/index.html', expected, 'win32'), false)
  assert.equal(sameWindowUrl('https://example.com/ui/index.html', expected, 'win32'), false)
  assert.equal(sameWindowUrl('not a url', expected, 'win32'), false)
  assert.equal(sameWindowUrl(null, expected, 'win32'), false)
})

test('sameWindowUrl enforces exact matching on POSIX platforms', () => {
  const expected = 'file:///Users/dev/open-skydive/ui/index.html'
  assert.equal(sameWindowUrl(expected, expected, 'darwin'), true)
  assert.equal(sameWindowUrl(expected, expected, 'linux'), true)
  assert.equal(sameWindowUrl('file:///Users/dev/open-skydive/ui/Index.html', expected, 'darwin'), false)
  assert.equal(sameWindowUrl('file:///Users/dev/open-skydive/ui/Index.html', expected, 'linux'), false)
})

test('shortcutCandidates avoids Windows IME and system-menu shortcuts while preserving macOS/Linux defaults', () => {
  const win = shortcutCandidates('win32')
  assert.equal(win.toggle.includes('Control+Space'), false)
  assert.equal(win.voice.includes('Alt+Space'), false)
  assert.deepEqual(win.toggle, ['Control+Shift+Space', 'Control+Alt+Space'])
  assert.deepEqual(win.voice, ['Alt+Shift+Space', 'Control+Alt+V'])

  for (const os of ['darwin', 'linux']) {
    const posix = shortcutCandidates(os)
    assert.deepEqual(posix.toggle, ['Control+Space', 'Control+Shift+Space'])
    assert.deepEqual(posix.voice, ['Alt+Space', 'Alt+Shift+Space'])
  }
})

test('shouldMinimizeOnClose only minimizes on non-macOS when no global shortcut is registered', () => {
  assert.equal(shouldMinimizeOnClose('win32', '', ''), true)
  assert.equal(shouldMinimizeOnClose('linux', '', ''), true)
  assert.equal(shouldMinimizeOnClose('win32', 'Control+Shift+Space', ''), false)
  assert.equal(shouldMinimizeOnClose('win32', '', 'Alt+Shift+Space'), false)
  assert.equal(shouldMinimizeOnClose('darwin', '', ''), false)
})

test('screen lock checks honor either source and fail closed on probe errors', () => {
  const monitor = {
    state: 'idle',
    getSystemIdleState(threshold) {
      assert.equal(threshold, 1)
      return this.state
    },
  }
  const unavailable = () => { throw Error('unavailable') }
  assert.doesNotThrow(() => assertScreenUnlocked(monitor, () => false))
  assert.throws(() => assertScreenUnlocked(monitor, () => true), /屏幕已锁定/)
  assert.throws(() => assertScreenUnlocked(monitor, unavailable), /无法确认屏幕状态/)
  monitor.state = 'locked'
  assert.throws(() => assertScreenUnlocked(monitor, unavailable), /屏幕已锁定/)
  assert.throws(() => assertScreenUnlocked({ getSystemIdleState: unavailable }), /无法确认屏幕状态/)
  // A platform without a lock sensor can still report an unsupported idle state.
  monitor.state = 'unknown'
  assert.doesNotThrow(() => assertScreenUnlocked(monitor))
})
