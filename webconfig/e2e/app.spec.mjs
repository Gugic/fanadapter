import { expect, test } from '@playwright/test'
import { installAdapter } from './adapter.mjs'

test.beforeEach(async ({ page }) => {
  // Firmware downloads are outside this UI regression suite. Never flash a board.
  await page.route('**/firmware/fanadapter-stm32.json', (route) =>
    route.fulfill({ status: 404, body: 'No published firmware in this test' }),
  )
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('response', (response) => {
    if (response.status() >= 400 && !response.url().endsWith('/firmware/fanadapter-stm32.json')) {
      errors.push(`${response.status()} ${response.url()}`)
    }
  })
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().includes('404')) errors.push(message.text())
  })
  // Assertions in teardown also catch errors raised by a late React render.
  page.uiErrors = errors
})

test.afterEach(async ({ page }) => {
  expect(page.uiErrors).toEqual([])
})

async function connect(page) {
  await installAdapter(page)
  await page.goto('./')
  await page.getByRole('banner').getByRole('button', { name: 'Connect', exact: true }).click()
  await expect(page.getByRole('tab', { name: 'Devices (1)' })).toBeVisible()
  await expect(page.getByText('Test Regression pedals', { exact: true })).toBeVisible()
}

async function expectCommand(page, command) {
  await expect
    .poll(() => page.evaluate(() => window.adapterFixture.commands))
    .toContainEqual(command)
}

const badJson = { err: 'bad_json' }

// Omit the message to hold the reply until the test calls releaseReply().
async function replyToNext(page, cmd, message) {
  await page.evaluate(
    (next) => {
      window.adapterFixture.nextReply = next
    },
    { cmd, message },
  )
}

async function releaseReply(page, message) {
  await page.evaluate((response) => window.adapterFixture.reply(response), message)
}

async function commandsFor(page, cmd) {
  return page.evaluate((cmd) => window.adapterFixture.commands.filter((c) => c.cmd === cmd), cmd)
}

async function dismissRejection(page, cmd) {
  const dialog = page.getByRole('dialog', { name: /rejected/ })
  await expect(dialog).toBeVisible()
  await dialog.getByText('Diagnostic details').click()
  const details = JSON.parse(await dialog.getByLabel('Error report details').inputValue())
  expect(details).toMatchObject({ error: { code: 'bad_json' }, rejectedCommand: { cmd } })
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).not.toBeVisible()
}

async function connectWithUnsavedPulse(page) {
  await connect(page)
  await page.getByRole('tab', { name: 'Outputs', exact: true }).click()
  const pulse = page.locator('#pulse-ms')
  await pulse.fill('75')
  await pulse.blur()
  await expect(page.getByRole('button', { name: /^Save/ })).toBeEnabled()
}

test('production assets, theme and firmware dialog work under the Pages base path', async ({
  page,
}) => {
  await installAdapter(page)
  const failedAssets = []
  page.on('response', (response) => {
    if (response.url().includes('/assets/') && !response.ok()) failedAssets.push(response.url())
  })
  await page.goto('./')
  const flash = page.getByRole('button', { name: 'Flash', exact: true })
  await expect(flash).toHaveCSS('cursor', 'pointer')
  await expect(flash).toHaveCSS('border-radius', '6px')
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(255, 255, 255)')
  await expect(page.locator('main')).toHaveCSS('max-width', '1024px')
  await expect(flash.locator('svg')).toHaveCount(1)
  await flash.click()
  const dialog = page.getByRole('dialog', { name: 'Firmware update' })
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveCSS('border-radius', '8px')
  await expect(dialog.locator(':focus')).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(dialog).not.toBeVisible()
  await flash.click()
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).not.toBeVisible()
  await page.evaluate(() => document.documentElement.classList.add('dark'))
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(2, 8, 23)')
  expect(failedAssets).toEqual([])
})

test('serial session, keyboard tabs, blur commits, save and disconnect still work', async ({
  page,
}) => {
  await connect(page)
  await page.getByRole('tab', { name: 'Outputs', exact: true }).click()
  // Tailwind 4 space-y uses bottom margins; inline labels lost their old gaps.
  await expect(page.locator('#pulse-ms')).toHaveCSS('height', '40px')
  expect(
    await page.locator('#pulse-ms').evaluate((input) => {
      const label = input.previousElementSibling
      return input.getBoundingClientRect().top - label.getBoundingClientRect().bottom
    }),
  ).toBe(4)
  await page.locator('#pulse-ms').fill('75')
  await page.getByRole('tab', { name: 'Mappings', exact: true }).click()
  await expectCommand(page, { cmd: 'set_pulse_ms', value: 75 })
  await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('tab', { name: 'Outputs', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  )
  await expect(page.locator('#pulse-ms')).toHaveValue('75')
  await page.getByRole('button', { name: /^Save/ }).click()
  await expectCommand(page, { cmd: 'save_config' })
  await expect(page.getByRole('button', { name: /^Save/ })).toBeDisabled()
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click()
  await expect(page.getByText('Disconnected', { exact: true })).toBeVisible()
})

test('the Live outputs panel stays pinned only when controls fit', async ({ page }) => {
  await connect(page)
  await page.getByRole('tab', { name: 'Outputs', exact: true }).click()
  const live = page.getByRole('region', { name: 'Live outputs' })
  const pulse = page.locator('#pulse-ms')

  await page.setViewportSize({ width: 400, height: 240 })
  await expect(live).toHaveCSS('position', 'static')
  await pulse.evaluate((input) => input.scrollIntoView({ block: 'start' }))
  await expect(live).not.toBeInViewport()
  await expect(pulse).toBeInViewport({ ratio: 1 })
  await pulse.click()
  await expect(pulse).toBeFocused()

  // At the same width, neither the card nor the header changes size.
  await page.setViewportSize({ width: 400, height: 480 })
  await expect(live).toBeInViewport({ ratio: 1 })
  await page.setViewportSize({ width: 640, height: 360 })
  await expect(live).toHaveCSS('position', 'sticky')
  await pulse.evaluate((input) => input.scrollIntoView({ block: 'start' }))
  await expect(live).toBeInViewport({ ratio: 1 })
  await pulse.click({ trial: true })

  // Simulate wrapped status text or a taller panel without resizing the window.
  for (const section of [page.getByRole('banner'), live]) {
    await section.evaluate((element) => (element.style.minHeight = '16rem'))
    await expect(live).not.toBeInViewport()
    await section.evaluate((element) => (element.style.minHeight = ''))
    await expect(live).toBeInViewport({ ratio: 1 })
  }
  expect(
    await page.evaluate(() =>
      window.adapterFixture.commands.filter((c) => c.cmd === 'live_outputs'),
    ),
  ).toEqual([{ cmd: 'live_outputs', on: true }])
})

test('Radix switch and range slider commit mapping values through serial', async ({ page }) => {
  await connect(page)
  await page.getByRole('tab', { name: 'Mappings', exact: true }).click()
  const invert = page.getByRole('switch', { name: 'Invert' })
  await expect(page.getByText('rawMin', { exact: true })).toHaveCSS('line-height', '24px')
  await expect(invert).not.toBeChecked()
  const thumb = invert.locator('span')
  const uncheckedX = await thumb.evaluate((element) => element.getBoundingClientRect().x)
  await invert.click()
  await expect(invert).toBeChecked()
  await expect
    .poll(() => thumb.evaluate((element) => element.getBoundingClientRect().x))
    .toBeGreaterThan(uncheckedX + 15)
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.adapterFixture.commands.filter((c) => c.cmd === 'set_binding').at(-1),
      ),
    )
    .toMatchObject({ cmd: 'set_binding', channel: 'throttle', slot: 0, binding: { invert: true } })
  const low = page.getByRole('slider').first()
  await low.focus()
  await low.press('ArrowRight')
  await expect(low).toHaveAttribute('aria-valuenow', '64')
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.adapterFixture.commands.filter((c) => c.cmd === 'set_binding').at(-1),
      ),
    )
    .toMatchObject({
      cmd: 'set_binding',
      channel: 'throttle',
      slot: 0,
      binding: { deadzoneLow: 64, invert: true },
    })
  const high = page.getByRole('slider').nth(1)
  await high.focus()
  await high.press('ArrowLeft')
  await expect(high).toHaveAttribute('aria-valuenow', '65472')
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.adapterFixture.commands.filter((c) => c.cmd === 'set_binding').at(-1),
      ),
    )
    .toMatchObject({
      channel: 'throttle',
      binding: { deadzoneLow: 64, deadzoneHigh: 65472, invert: true },
    })
})

test('rejected calibration fields show the last confirmed binding', async ({ page }) => {
  await connect(page)
  await page.getByRole('tab', { name: 'Mappings', exact: true }).click()
  const rawMin = page.getByRole('spinbutton').first()
  const low = page.getByRole('slider').first()
  await replyToNext(page, 'set_binding', badJson)
  await rawMin.fill('30')
  await rawMin.blur()
  await dismissRejection(page, 'set_binding')
  await replyToNext(page, 'set_binding', badJson)
  await low.press('ArrowRight')
  await dismissRejection(page, 'set_binding')
  await expect(page.getByRole('button', { name: /^Save/ })).toBeDisabled()
  await expect.soft(rawMin).toHaveValue('0')
  await expect.soft(low).toHaveAttribute('aria-valuenow', '0')
})

function throttleRange(rawMin, rawMax) {
  return { channel: 'throttle', slot: 0, binding: { rawMin, rawMax } }
}

for (const outcome of ['accepted', 'rejected']) {
  test(`overlapping calibration edits use the confirmed minimum after the first write is ${outcome}`, async ({
    page,
  }) => {
    await connect(page)
    await page.getByRole('tab', { name: 'Mappings', exact: true }).click()
    const rawMin = page.getByRole('spinbutton').nth(0)
    const rawMax = page.getByRole('spinbutton').nth(1)
    await replyToNext(page, 'set_binding')
    await rawMin.fill('30')
    await rawMax.focus()
    const first = throttleRange(30, 65535)
    await expect.poll(() => commandsFor(page, 'set_binding')).toMatchObject([first])

    await rawMax.fill('60000')
    await rawMax.blur()
    await releaseReply(page, outcome === 'accepted' ? { ok: true } : badJson)
    if (outcome === 'rejected') await dismissRejection(page, 'set_binding')

    const confirmedMin = outcome === 'accepted' ? 30 : 0
    await expect
      .poll(() => commandsFor(page, 'set_binding'))
      .toMatchObject([first, throttleRange(confirmedMin, 60000)])
    await expect(page.getByRole('button', { name: /^Save/ })).toBeEnabled()
    await expect(rawMin).toHaveValue(String(confirmedMin))
    await expect(rawMax).toHaveValue('60000')
  })
}

test('live calibration commits the sampled minimum and maximum in one binding', async ({
  page,
}) => {
  await page.clock.install()
  await connect(page)
  await page.getByRole('tab', { name: 'Mappings', exact: true }).click()
  const sample = async (value) => {
    await page.evaluate((value) => {
      window.adapterFixture.emit({ event: 'live', slot: 0, buttons: 0, axes: [value] })
    }, value)
    await expect(page.getByText(`${value}/65535`, { exact: true })).toBeVisible()
  }
  // The sampler seeds both endpoints from the current reading.
  await sample(500)
  await page.getByRole('button', { name: /Recalibrate from live/ }).click()
  await sample(59000)
  await page.clock.fastForward(4000)
  await expect(page.getByRole('button', { name: /^Save/ })).toBeEnabled()
  expect(await commandsFor(page, 'set_binding')).toMatchObject([throttleRange(500, 59000)])
  await expect(page.getByRole('spinbutton').nth(0)).toHaveValue('500')
  await expect(page.getByRole('spinbutton').nth(1)).toHaveValue('59000')
})

test('a rejected reset preserves the existing unsaved edits', async ({ page }) => {
  await connectWithUnsavedPulse(page)
  await replyToNext(page, 'reset_config', badJson)
  await page.getByRole('button', { name: 'Reset', exact: true }).click()
  await dismissRejection(page, 'reset_config')
  await expect(page.locator('#pulse-ms')).toHaveValue('75')
  await expect(page.getByRole('button', { name: /^Save/ })).toBeEnabled()
  expect(await commandsFor(page, 'get_config')).toHaveLength(1)
  expect(await commandsFor(page, 'save_config')).toHaveLength(0)
})

test('an accepted reset blocks edits and Save until readback succeeds', async ({ page }) => {
  await connectWithUnsavedPulse(page)
  const save = page.getByRole('button', { name: /^Save/ })
  const reset = page.getByRole('button', { name: 'Reset', exact: true })
  const retry = page.getByRole('button', { name: 'Retry readback' })
  await replyToNext(page, 'get_config', badJson)
  await reset.click()
  await dismissRejection(page, 'get_config')
  await expect(save).toBeDisabled()
  await expect(reset).toBeDisabled()
  await expect(page.locator('#pulse-ms')).toHaveCount(0)
  await expect(page.getByRole('tab', { name: 'Mappings' })).toHaveCount(0)
  await expect(retry).toBeVisible()

  // A retry reads adapter RAM without resetting it again.
  await replyToNext(page, 'get_config')
  await retry.click()
  await expect.poll(() => commandsFor(page, 'get_config')).toHaveLength(3)
  await expect(save).toBeDisabled()
  await releaseReply(page, badJson)
  await dismissRejection(page, 'get_config')
  await expect(save).toBeDisabled()
  await retry.click()
  await expect(page.locator('#pulse-ms')).toHaveValue('50')
  await page.getByRole('tab', { name: 'Mappings', exact: true }).click()
  await expect(page.getByRole('button', { name: /Recalibrate from live/ })).toHaveCount(0)
  await expect(save).toBeEnabled()
  expect(await commandsFor(page, 'get_config')).toHaveLength(4)
  expect(await commandsFor(page, 'reset_config')).toHaveLength(1)
  expect(await commandsFor(page, 'save_config')).toHaveLength(0)
  await save.click()
  await expectCommand(page, { cmd: 'save_config' })
  await expect(save).toBeDisabled()
})

test('Reset on a clean session leaves the defaults unsaved', async ({ page }) => {
  await connect(page)
  const save = page.getByRole('button', { name: /^Save/ })
  await expect(save).toBeDisabled()
  await page.getByRole('button', { name: 'Reset', exact: true }).click()
  await expect(save).toBeEnabled()
  expect(await commandsFor(page, 'get_config')).toHaveLength(2)
  expect(await commandsFor(page, 'save_config')).toHaveLength(0)
})

test('a timed-out reset readback requires reconnect before editing', async ({ page }) => {
  await page.clock.install()
  await connectWithUnsavedPulse(page)
  await replyToNext(page, 'get_config')
  await page.getByRole('button', { name: 'Reset', exact: true }).click()
  await expect.poll(() => commandsFor(page, 'get_config')).toHaveLength(2)
  await page.clock.fastForward(6100)
  const dialog = page.getByRole('dialog', { name: /timed out/ })
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByRole('alert')).toContainText('Disconnect and reconnect')
  await expect(page.getByRole('button', { name: /^Save/ })).toBeDisabled()
  await expect(page.locator('#pulse-ms')).toHaveCount(0)
  await releaseReply(page, badJson)
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click()
  await page.getByRole('banner').getByRole('button', { name: 'Connect', exact: true }).click()
  await expect(page.locator('#pulse-ms')).toHaveValue('50')
  expect(await commandsFor(page, 'reset_config')).toHaveLength(1)
  expect(await commandsFor(page, 'save_config')).toHaveLength(0)
  await page.getByRole('button', { name: /^Save/ }).click()
  await expectCommand(page, { cmd: 'save_config' })
})

test('an unread reset does not enable Save on another adapter with the same USB IDs', async ({
  page,
}) => {
  await connect(page)
  await replyToNext(page, 'get_config', badJson)
  await page.getByRole('button', { name: 'Reset', exact: true }).click()
  await dismissRejection(page, 'get_config')
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click()
  await page.evaluate(() => {
    const requestPort = navigator.serial.requestPort
    navigator.serial.requestPort = async () => ({ ...(await requestPort()) })
  })
  await page.getByRole('banner').getByRole('button', { name: 'Connect', exact: true }).click()
  await expect(page.getByRole('tab', { name: 'Devices (1)' })).toBeVisible()
  await expect(page.getByRole('button', { name: /^Save/ })).toBeDisabled()
})

test('rejected reboot preserves the serial session and unsaved edits', async ({ page }) => {
  await connectWithUnsavedPulse(page)
  await replyToNext(page, 'reboot', badJson)
  await page.getByRole('button', { name: 'Reboot' }).click()
  await dismissRejection(page, 'reboot')
  await expect(page.getByRole('banner')).not.toContainText(/Adapter rebooted|Rebooting/)
  await expect(page.locator('#pulse-ms')).toHaveValue('75')
  await page.getByRole('button', { name: /^Save/ }).click()
  await expectCommand(page, { cmd: 'save_config' })
})

test('rejected dfu stops in the firmware dialog before USB discovery', async ({ page }) => {
  await connectWithUnsavedPulse(page)
  await replyToNext(page, 'dfu', badJson)
  await page.getByRole('button', { name: 'Flash', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Firmware update' })
  await dialog.getByText('Flash a local .bin instead').click()
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'test.bin',
    mimeType: 'application/octet-stream',
    // Only a plausible Cortex-M stack pointer and reset vector.
    buffer: Buffer.from([0, 0, 1, 0x24, 1, 1, 0, 8]),
  })
  await dialog.getByRole('button', { name: 'Flash test.bin' }).click()
  await expectCommand(page, { cmd: 'dfu' })
  await expect(dialog.getByRole('alert')).toContainText('bad_json')
  expect(await page.evaluate(() => window.adapterFixture.usbLookups)).toBe(0)
  await page.keyboard.press('Escape')
  await expect(page.locator('#pulse-ms')).toHaveValue('75')
  await expect(page.getByRole('button', { name: /^Save/ })).toBeEnabled()
})

test('Save waits for a pulse edit and rejection restores the confirmed value', async ({ page }) => {
  await connect(page)
  // The wizard step list depends on confirmed gear mode. Leave that change
  // dirty so Save will be available after the subsequent pulse rejection.
  await page.getByRole('tab', { name: 'Mappings', exact: true }).click()
  await replyToNext(page, 'set_gear_mode')
  await page.getByRole('button', { name: 'latch' }).click()
  await expectCommand(page, { cmd: 'set_gear_mode', value: 'latch' })
  await expect(page.getByRole('button', { name: 'Setup wizard' }).first()).toBeDisabled()
  await releaseReply(page, { ok: true })
  await expect(page.getByText('Neutral', { exact: true })).toBeVisible()
  const save = page.getByRole('button', { name: /^Save/ })
  await expect(save).toBeEnabled()
  await page.getByRole('tab', { name: 'Outputs', exact: true }).click()
  const pulse = page.locator('#pulse-ms')
  await replyToNext(page, 'set_pulse_ms')
  await pulse.fill('75')
  await pulse.blur()
  await expectCommand(page, { cmd: 'set_pulse_ms', value: 75 })
  await expect(save).toBeDisabled()
  await releaseReply(page, badJson)
  await dismissRejection(page, 'set_pulse_ms')
  await expect(pulse).toHaveValue('50')
  await save.click()
  await expectCommand(page, { cmd: 'save_config' })
  await expect(save).toBeDisabled()
  await expect(pulse).toHaveValue('50')
})

test('a late pulse rejection preserves a newer draft', async ({ page }) => {
  await connect(page)
  await page.getByRole('tab', { name: 'Outputs', exact: true }).click()
  const pulse = page.locator('#pulse-ms')
  await replyToNext(page, 'set_pulse_ms')
  await pulse.fill('75')
  await pulse.blur()
  await expectCommand(page, { cmd: 'set_pulse_ms', value: 75 })
  await pulse.fill('90')
  await releaseReply(page, badJson)
  await dismissRejection(page, 'set_pulse_ms')
  await expect(pulse).toHaveValue('90')
  // The error dialog taking focus must not submit the newer draft on the user's behalf.
  expect(await commandsFor(page, 'set_pulse_ms')).toEqual([{ cmd: 'set_pulse_ms', value: 75 }])
  await pulse.focus()
  await pulse.blur()
  await expectCommand(page, { cmd: 'set_pulse_ms', value: 90 })
  await expect(page.getByRole('button', { name: /^Save/ })).toBeEnabled()
})

test('rejected DAC and gear mode edits leave the confirmed settings clean', async ({ page }) => {
  await connect(page)
  const save = page.getByRole('button', { name: /^Save/ })
  await page.getByRole('tab', { name: 'Outputs', exact: true }).click()
  const reverseX = page.locator('input[max="4095"]').first()
  await replyToNext(page, 'set_gear_dac', badJson)
  await reverseX.fill('2300')
  await reverseX.blur()
  await expectCommand(page, { cmd: 'set_gear_dac', channel: 'gear_R', x: 2300, y: 2048 })
  await dismissRejection(page, 'set_gear_dac')
  await expect(reverseX).toHaveValue('2048')
  await reverseX.fill('2200')
  await reverseX.fill('2048')
  await reverseX.blur()
  await expect(save).toBeDisabled()
  expect(await commandsFor(page, 'set_gear_dac')).toHaveLength(1)

  await page.getByRole('tab', { name: 'Mappings', exact: true }).click()
  await replyToNext(page, 'set_gear_mode', badJson)
  await page.getByRole('button', { name: 'latch' }).click()
  await dismissRejection(page, 'set_gear_mode')
  const neutral = page.getByText('Neutral', { exact: true })
  await expect(neutral).not.toBeVisible()
  await expect(save).toBeDisabled()
  await page.getByRole('button', { name: 'latch' }).click()
  await expect(neutral).toBeVisible()
  await expect(save).toBeEnabled()
})

test('overlapping DAC edits keep the acknowledged X when committing Y', async ({ page }) => {
  await connect(page)
  await page.getByRole('tab', { name: 'Outputs', exact: true }).click()
  const dac = page.locator('input[max="4095"]')
  const reverseX = dac.nth(0)
  const reverseY = dac.nth(1)
  await replyToNext(page, 'set_gear_dac')
  await reverseX.fill('2300')
  await reverseY.focus()
  const first = { cmd: 'set_gear_dac', channel: 'gear_R', x: 2300, y: 2048 }
  await expectCommand(page, first)
  await reverseY.fill('2400')
  await reverseY.blur()
  await releaseReply(page, { ok: true })
  await expect.poll(() => commandsFor(page, 'set_gear_dac')).toEqual([first, { ...first, y: 2400 }])
  await expect(page.getByRole('button', { name: /^Save/ })).toBeEnabled()
  await expect(reverseX).toHaveValue('2300')
  await expect(reverseY).toHaveValue('2400')
})

test('shifter wizard retries Reverse after rejection and advances only on success', async ({
  page,
}) => {
  await connect(page)
  await page.getByRole('tab', { name: 'Mappings', exact: true }).click()
  await replyToNext(page, 'set_binding')
  await page.getByRole('button', { name: 'Setup wizard' }).first().click()
  const wizard = page.getByRole('dialog', { name: /H-Pattern Shifter/ })
  const ready = wizard.getByText('Engage this position now and hold it.')
  const setButtons = (buttons) =>
    page.evaluate((buttons) => {
      window.adapterFixture.emit({ event: 'live', slot: 0, buttons, axes: [0] })
    }, buttons)
  await expect(ready).toBeVisible()
  await setButtons(1)
  const reverse = { cmd: 'set_binding', channel: 'gear_R', slot: 0 }
  await expectCommand(page, expect.objectContaining(reverse))
  await expect(wizard.getByText('Waiting for the adapter…')).toBeVisible()
  await expect(wizard.getByRole('button', { name: 'Skip' })).toBeDisabled()
  await expect(wizard.getByText('Step 1 of 8')).toBeVisible()
  await setButtons(0)
  await releaseReply(page, badJson)
  await dismissRejection(page, 'set_binding')
  await expect(wizard.getByText('Step 1 of 8')).toBeVisible()
  await expect(ready).toBeVisible()
  await replyToNext(page, 'set_binding')
  await setButtons(1)
  await expect.poll(() => commandsFor(page, 'set_binding')).toMatchObject([reverse, reverse])
  await expect(wizard.getByText('Step 1 of 8')).toBeVisible()
  await releaseReply(page, { ok: true })
  await expect(wizard.getByText('Step 2 of 8')).toBeVisible()
})

test('unsupported browsers keep connection disabled', async ({ page }) => {
  await page.addInitScript(() => {
    delete Navigator.prototype.serial
  })
  await page.goto('./')
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toHaveCount(2)
  for (const connectButton of await page
    .getByRole('button', { name: 'Connect', exact: true })
    .all()) {
    await expect(connectButton).toBeDisabled()
  }
})
