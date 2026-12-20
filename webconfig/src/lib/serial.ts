// WebSerial client for the fanadapter firmware.
//
// Handles the byte stream → JSON-line conversion, request/response queueing,
// and async event fan-out. The page subscribes to events via on() and sends
// commands via send().

import type { Config, DeviceSlot, OutputsEvent, VersionInfo } from './types'

// Stable native CDC identity from firmware-stm32/src/firmware_info.h. Product/interface strings
// show "Fanadapter v<version>"; WebSerial filters by USB IDs, so older adapter labels still work.
const ADAPTER_FILTER = { usbVendorId: 0x1209, usbProductId: 0xfa00 }

function isAdapterPort(port: SerialPort): boolean {
  const info = port.getInfo()
  return (
    info.usbVendorId === ADAPTER_FILTER.usbVendorId &&
    info.usbProductId === ADAPTER_FILTER.usbProductId
  )
}

export type ProtocolEvent =
  | { type: 'log'; line: string }
  | {
      type: 'device_attached'
      slot: number
      vid: number
      pid: number
      manufacturer?: string
      product?: string
      axis_count: number
      button_count: number
      has_hat?: boolean
      has_keyboard?: boolean
    }
  | { type: 'device_detached'; slot: number }
  | {
      type: 'live'
      slot: number
      buttons: number
      axes: number[]
      hat?: number | null
      keys?: number[]
    }
  | { type: 'outputs'; outputs: OutputsEvent }

export type EventListener = (event: ProtocolEvent) => void

export class FirmwareCommandError extends Error {
  readonly code: string
  readonly command: Record<string, unknown>

  constructor(code: string, command: Record<string, unknown>) {
    super(`Firmware error: ${code}`)
    this.name = 'FirmwareCommandError'
    this.code = code
    this.command = command
  }
}

export class SerialConnectionError extends Error {
  readonly reason: 'open-failed' | 'permission-denied' | 'unsupported'
  readonly cause: unknown

  constructor(reason: SerialConnectionError['reason'], message: string, cause?: unknown) {
    super(message)
    this.name = 'SerialConnectionError'
    this.reason = reason
    this.cause = cause
  }
}

function classifyConnectionError(error: unknown, openingPort = false): unknown {
  if (error instanceof DOMException) {
    if (error.name === 'SecurityError' || error.name === 'NotAllowedError') {
      return new SerialConnectionError('permission-denied', error.message, error)
    }
    if (openingPort && error.name === 'NetworkError') {
      return new SerialConnectionError('open-failed', error.message, error)
    }
  }
  return error
}

interface PendingRequest {
  command: Record<string, unknown>
  resolve: (msg: Record<string, unknown>) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

// Line-splitting transform applied to the decoded text stream.
const lineSplitter = () => {
  let buf = ''
  return new TransformStream<string, string>({
    transform(chunk, controller) {
      buf += chunk
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        const trimmed = line.replace(/\r$/, '').trim()
        if (trimmed.length > 0) controller.enqueue(trimmed)
      }
    },
    flush(controller) {
      const trimmed = buf.replace(/\r$/, '').trim()
      if (trimmed.length > 0) controller.enqueue(trimmed)
    },
  })
}

export class SerialClient {
  private port: SerialPort | null = null
  private writer: WritableStreamDefaultWriter<string> | null = null
  private reader: ReadableStreamDefaultReader<string> | null = null
  private readableClosed: Promise<void> | null = null
  private writableClosed: Promise<void> | null = null
  private listeners = new Set<EventListener>()
  private pending: PendingRequest[] = []

  isSupported(): boolean {
    return typeof navigator !== 'undefined' && 'serial' in navigator
  }

  isOpen(): boolean {
    return !!this.port && !!this.writer
  }

  // Compare by reference within this page. Two adapters can share USB IDs.
  get portIdentity(): object | null {
    return this.port
  }

  on(listener: EventListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(event: ProtocolEvent) {
    for (const l of this.listeners) l(event)
  }

  async connect(): Promise<void> {
    if (!this.isSupported()) {
      throw new SerialConnectionError(
        'unsupported',
        'WebSerial is not supported in this browser. Use Chrome, Edge, or Brave on desktop.',
      )
    }
    let port: SerialPort
    try {
      port = await navigator.serial.requestPort({ filters: [ADAPTER_FILTER] })
    } catch (error) {
      throw classifyConnectionError(error)
    }
    if (!isAdapterPort(port)) throw new Error('The selected port is not a Fanadapter.')
    await this.openPort(port)
  }

  /**
   * Reconnect without the port picker, using a previously-granted port — WebSerial grants persist
   * per origin+device, so after the first Connect this can reopen the adapter silently. Used by
   * the firmware-update flow to come back up after the flash reboot. Only uses native CDC
   * (1209:FA00), including older firmware labels; returns false when no granted adapter is
   * currently attached (caller keeps polling — the board may still be re-enumerating).
   */
  async connectGranted(): Promise<boolean> {
    if (!this.isSupported()) return false
    let ports: SerialPort[]
    try {
      ports = await navigator.serial.getPorts()
    } catch (error) {
      throw classifyConnectionError(error)
    }
    const port = ports.find(isAdapterPort)
    if (!port) return false
    await this.openPort(port)
    return true
  }

  private async openPort(port: SerialPort): Promise<void> {
    // Retain the historical 8E1 console settings. The selected native USB CDC transport ignores
    // baud/parity; UART bridges are excluded by the connection filter above.
    try {
      await port.open({ baudRate: 115200, dataBits: 8, parity: 'even', stopBits: 1 })
    } catch (error) {
      throw classifyConnectionError(error, true)
    }
    this.port = port

    // Preserve the deasserted DTR/RTS and settling delay inherited from the UART-bridge client.
    // Only native CDC is selected now; firmware replies must not depend on DTR being asserted.
    try {
      await port.setSignals({ dataTerminalReady: false, requestToSend: false })
    } catch {
      /* setSignals unsupported on this port — ignore */
    }
    await new Promise((resolve) => setTimeout(resolve, 2000))

    // WebSerial spec: writable / readable are non-null once open() resolves,
    // but the types stay `WritableStream | null` / `ReadableStream | null`.
    // Capture once with an explicit guard so the rest of this method can use
    // them without non-null assertions.
    const writable = port.writable
    const readable = port.readable
    if (!writable || !readable) {
      throw new Error('serial port opened without readable/writable streams')
    }

    // Outgoing: encoder → port.writable
    const encoder = new TextEncoderStream()
    this.writableClosed = encoder.readable.pipeTo(writable).catch(() => {})
    this.writer = encoder.writable.getWriter()

    // Incoming: port.readable → decoder → line splitter → reader
    const decoder = new TextDecoderStream()
    this.readableClosed = readable.pipeTo(decoder.writable).catch(() => {})
    const lineStream = decoder.readable.pipeThrough(lineSplitter())
    this.reader = lineStream.getReader()

    this.readLoop().catch((err) => {
      console.error('read loop error', err)
    })
  }

  async disconnect(): Promise<void> {
    // Cancel reader → propagates to the line splitter and decoder.
    try {
      await this.reader?.cancel()
    } catch {
      /* ignore */
    }
    try {
      await this.writer?.close()
    } catch {
      /* ignore */
    }
    try {
      await this.readableClosed
    } catch {
      /* ignore */
    }
    try {
      await this.writableClosed
    } catch {
      /* ignore */
    }
    try {
      await this.port?.close()
    } catch {
      /* ignore */
    }
    this.reader = null
    this.writer = null
    this.port = null
    // Reject any pending requests
    for (const p of this.pending) {
      clearTimeout(p.timer)
      p.reject(new Error('disconnected'))
    }
    this.pending = []
  }

  private async readLoop(): Promise<void> {
    if (!this.reader) return
    // `for (;;)` avoids no-unnecessary-condition flagging the literal `true`.
    for (;;) {
      let chunk: ReadableStreamReadResult<string>
      try {
        chunk = await this.reader.read()
      } catch (err) {
        console.error('reader.read failed', err)
        break
      }
      if (chunk.done) break
      const line = chunk.value
      this.handleLine(line)
    }
  }

  private handleLine(line: string): void {
    if (!line.startsWith('{')) {
      this.emit({ type: 'log', line })
      return
    }
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(line) as Record<string, unknown>
    } catch {
      this.emit({ type: 'log', line })
      return
    }

    // Events have an `event` key. Otherwise, treat as a response to the
    // oldest pending request.
    if (typeof msg.event === 'string') {
      this.dispatchEvent(msg)
      return
    }

    const pend = this.pending.shift()
    if (pend) {
      clearTimeout(pend.timer)
      if (typeof msg.err === 'string') {
        pend.reject(new FirmwareCommandError(msg.err, pend.command))
      } else {
        pend.resolve(msg)
      }
    } else {
      // Unsolicited response (e.g. error from a malformed command we
      // didn't enqueue). Surface as a log.
      this.emit({ type: 'log', line })
    }
  }

  private dispatchEvent(msg: Record<string, unknown>): void {
    const ev = msg.event
    switch (ev) {
      case 'device_attached':
        this.emit({
          type: 'device_attached',
          slot: msg.slot as number,
          vid: msg.vid as number,
          pid: msg.pid as number,
          manufacturer: msg.manufacturer as string | undefined,
          product: msg.product as string | undefined,
          axis_count: msg.axis_count as number,
          button_count: msg.button_count as number,
          has_hat: msg.has_hat as boolean | undefined,
          has_keyboard: msg.has_keyboard as boolean | undefined,
        })
        break
      case 'device_detached':
        this.emit({ type: 'device_detached', slot: msg.slot as number })
        break
      case 'live': {
        // Wire shape (firmware ≥ 0.4.0): hat field omitted for devices
        // with no hat; -1 = released; 0..7 = direction.
        const rawHat = msg.hat
        let hat: number | null | undefined
        if (typeof rawHat !== 'number') {
          hat = undefined
        } else if (rawHat >= 0 && rawHat <= 7) {
          hat = rawHat
        } else {
          hat = null
        }
        // Wire shape (firmware ≥ 0.5.0): keys is a zero-padded array of
        // HID scancodes; field omitted for non-keyboard devices.
        const rawKeys = msg.keys
        const keys = Array.isArray(rawKeys) ? (rawKeys as number[]) : undefined
        this.emit({
          type: 'live',
          slot: msg.slot as number,
          buttons: msg.buttons as number,
          axes: Array.isArray(msg.axes) ? (msg.axes as number[]) : [],
          hat,
          keys,
        })
        break
      }
      case 'outputs':
        this.emit({ type: 'outputs', outputs: msg as unknown as OutputsEvent })
        break
      default:
        // unknown event — surface as log
        this.emit({ type: 'log', line: JSON.stringify(msg) })
    }
  }

  // Generic send. Returns the firmware's response.
  send<T extends Record<string, unknown> = Record<string, unknown>>(
    cmd: Record<string, unknown>,
    timeoutMs = 3000,
  ): Promise<T> {
    const writer = this.writer
    if (!writer) return Promise.reject(new Error('not connected'))
    return new Promise<T>((resolve, reject) => {
      // Keep the JSON wire representation, independently of later caller mutations.
      const serialized = JSON.stringify(cmd)
      const command = JSON.parse(serialized) as Record<string, unknown>
      const timer = setTimeout(() => {
        const idx = this.pending.findIndex((p) => p.timer === timer)
        if (idx >= 0) this.pending.splice(idx, 1)
        reject(new Error(`command timeout: ${String(cmd.cmd)}`))
      }, timeoutMs)
      this.pending.push({
        command,
        resolve: (msg) => resolve(msg as T),
        reject,
        timer,
      })
      writer.write(serialized + '\n').catch((err: unknown) => {
        clearTimeout(timer)
        const idx = this.pending.findIndex((p) => p.timer === timer)
        if (idx >= 0) this.pending.splice(idx, 1)
        reject(err instanceof Error ? err : new Error(String(err)))
      })
    })
  }

  // ---------- Typed convenience wrappers ----------

  async version(): Promise<VersionInfo> {
    return this.send<VersionInfo & Record<string, unknown>>({ cmd: 'version' })
  }

  async listDevices(): Promise<DeviceSlot[]> {
    // `devices` is typed as optional because some firmware error paths return
    // an empty object — keep the `?? []` defensive fallback meaningful.
    const r = await this.send<{ devices?: DeviceSlot[] }>({ cmd: 'list_devices' })
    return r.devices ?? []
  }

  async getConfig(): Promise<Config> {
    return this.send<Config & Record<string, unknown>>({ cmd: 'get_config' }, 6000)
  }

  async setBinding(channel: string, slot: number, binding: Record<string, unknown>): Promise<void> {
    await this.send({ cmd: 'set_binding', channel, slot, binding })
  }

  async setGearDac(channel: string, x: number, y: number): Promise<void> {
    await this.send({ cmd: 'set_gear_dac', channel, x, y })
  }

  async setPulseMs(value: number): Promise<void> {
    await this.send({ cmd: 'set_pulse_ms', value })
  }

  async setGearMode(value: 'hold' | 'latch'): Promise<void> {
    await this.send({ cmd: 'set_gear_mode', value })
  }

  async saveConfig(): Promise<void> {
    await this.send({ cmd: 'save_config' }, 5000)
  }

  async resetConfig(): Promise<void> {
    await this.send({ cmd: 'reset_config' })
  }

  async setLiveInputs(on: boolean): Promise<void> {
    await this.send({ cmd: 'live_inputs', on })
  }

  async setLiveOutputs(on: boolean): Promise<void> {
    await this.send({ cmd: 'live_outputs', on })
  }

  async testAxis(channel: string, value: number): Promise<void> {
    await this.send({ cmd: 'test_axis', channel, value })
  }

  async testPulse(direction: 'up' | 'down'): Promise<void> {
    await this.send({ cmd: 'test_pulse', direction })
  }

  async testGear(channel: string): Promise<void> {
    await this.send({ cmd: 'test_gear', channel })
  }

  // ---------- Direct output control (PC/SimHub drive) ----------
  // These command the adapter's outputs directly and override the USB-device mapping for the channels
  // they touch (sticky until releaseOutputs). set_outputs is the streaming pedal/handbrake path.

  async setGear(gear: string): Promise<void> {
    await this.send({ cmd: 'set_gear', gear })
  }

  async setOutputs(outputs: {
    throttle?: number
    brake?: number
    clutch?: number
    handbrake?: number
  }): Promise<void> {
    await this.send({ cmd: 'set_outputs', ...outputs })
  }

  async pulseShift(direction: 'up' | 'down'): Promise<void> {
    await this.send({ cmd: 'pulse_shift', direction })
  }

  async releaseOutputs(): Promise<void> {
    await this.send({ cmd: 'release_outputs' })
  }

  // Triggers a soft-reset of the adapter. The firmware sends `ok` and then
  // immediately drops USB, so the port disappears within ~100ms — callers
  // should disconnect() right after this resolves.
  async reboot(): Promise<void> {
    await this.send({ cmd: 'reboot' }, 1500)
  }

  // Reboot into the ROM bootloader for a firmware flash. Acks first, then the CDC port disappears
  // and a DFU device (0483:df11) takes its place. Disconnect after this resolves, then use lib/dfu.ts.
  async dfu(): Promise<void> {
    await this.send({ cmd: 'dfu' }, 1500)
  }

  // Re-arm the CSL Elite pedals UART handshake (back to Step 0 / 250000 baud).
  async resetPedals(): Promise<void> {
    await this.send({ cmd: 'reset_pedals' })
  }

  async pedalsStatus(): Promise<PedalsStatus> {
    return this.send<PedalsStatus & Record<string, unknown>>({ cmd: 'pedals_status' })
  }

  // USB-host pipe diagnostics (STM32 only) for the "device goes silent while still enumerated"
  // freeze. usbStatus snapshots each claimed slot's report pipe; usbKick aborts + re-arms every
  // pipe as a one-shot recovery probe — if inputs resume, the wedge was host-side. Surfaced in the
  // SimHub plugin's Devices tab; kept here so the protocol clients stay in lockstep.
  async usbStatus(): Promise<UsbStatus> {
    return this.send<UsbStatus & Record<string, unknown>>({ cmd: 'usb_status' })
  }

  async usbKick(): Promise<number> {
    const reply = await this.send<{ aborted_mask?: number } & Record<string, unknown>>({
      cmd: 'usb_kick',
    })
    return reply.aborted_mask ?? 0
  }

  // Freeze reproducer (STM32 only): the firmware skips its USB-host servicing for `ms`
  // milliseconds while everything else keeps running. Diagnostic only.
  async usbStall(ms: number): Promise<void> {
    await this.send({ cmd: 'usb_stall', ms })
  }

  // Fire-and-forget pedal streaming (STM32, protocol >= 6). stream_axes never replies, so
  // nothing is queued — the FIFO reply matching never sees it, which is what makes it safe to
  // send at 100 Hz interleaved with acked commands. SimHub's DriveController is the production
  // consumer; the wrapper lives here so the protocol clients stay in lockstep.
  async streamAxes(values: {
    throttle?: number
    brake?: number
    clutch?: number
    handbrake?: number
  }): Promise<void> {
    const writer = this.writer
    if (!writer) throw new Error('not connected')
    await writer.write(JSON.stringify({ cmd: 'stream_axes', ...values }) + '\n')
  }
}

export interface UsbSlotDiag {
  slot: number
  vid: number
  pid: number
  mounted: boolean
  busy: boolean
  reports: number
  age_ms: number
  idle_rearms: number
}

export interface UsbStatus {
  uptime_ms: number
  slots: UsbSlotDiag[]
}

export interface PedalsStatus {
  state: string
  throttle: number
  brake: number
  clutch: number
  handbrake: number
}

// ---------- WebSerial type stubs ----------
// Browsers that don't ship WebSerial types are handled at runtime via
// isSupported(); but TypeScript still needs a minimal declaration.
declare global {
  interface SerialPort {
    open(options: {
      baudRate: number
      dataBits?: number
      parity?: 'none' | 'even' | 'odd'
      stopBits?: number
      flowControl?: 'none' | 'hardware'
    }): Promise<void>
    setSignals(signals: { dataTerminalReady?: boolean; requestToSend?: boolean }): Promise<void>
    getInfo(): { usbVendorId?: number; usbProductId?: number }
    close(): Promise<void>
    // WebSerial byte streams use ordinary ArrayBuffers, as required by the
    // TextDecoderStream/BufferSource DOM types (not SharedArrayBuffers).
    readable: ReadableStream<Uint8Array<ArrayBuffer>> | null
    writable: WritableStream<Uint8Array<ArrayBuffer>> | null
  }
  interface Serial {
    requestPort(options?: {
      filters?: { usbVendorId?: number; usbProductId?: number }[]
    }): Promise<SerialPort>
    getPorts(): Promise<SerialPort[]>
  }
  interface Navigator {
    serial: Serial
  }
}
