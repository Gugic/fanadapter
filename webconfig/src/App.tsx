import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Plug,
  Unplug,
  Save,
  RotateCcw,
  Mic,
  Trash2,
  Play,
  AlertCircle,
  Loader2,
  CheckCircle2,
  Cable,
  Power,
  Wand2,
  Check,
  ChevronLeft,
  SkipForward,
  HardDriveDownload,
} from 'lucide-react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Slider } from '@/components/ui/slider'
import { Switch } from '@/components/ui/switch'
import { Badge } from '@/components/ui/badge'
import { Separator } from '@/components/ui/separator'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { ErrorDialog } from '@/components/ErrorDialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { FirmwareCommandError, SerialClient, type ProtocolEvent } from '@/lib/serial'
import { completeFirmwareUpdate } from '@/lib/firmwareUpdate'
import {
  DfuseFlasher,
  fetchFirmwareImage,
  fetchFirmwareManifest,
  isWebUsbSupported,
  looksLikeFirmware,
  requestDfuDevice,
  stripDfuSuffix,
  waitForDfuDevice,
  type FirmwareManifest,
  type FlashProgress,
} from '@/lib/dfu'
import {
  CHANNELS,
  GEAR_KEYS,
  HAT_DIRECTION_LABELS,
  MAX_BINDINGS_PER_CHANNEL,
  NONE_BINDING,
  firstEmptySlot,
  getBinding,
  getChannelBindings,
  keyName,
  type ChannelBindings,
  type ChannelKey,
  type Config,
  type DeviceSlot,
  type GearDac,
  type GearKey,
  type InputBinding,
  type LiveSlot,
  type OutputsEvent,
  type VersionInfo,
} from '@/lib/types'
import { scaleAxisJS } from '@/lib/scaleAxis'
import { createErrorReport } from '@/lib/errorReport'
import type { ErrorReport } from '@/lib/errorReport'

// ------------------ Helpers ------------------

function hex(n: number, w = 4) {
  return n.toString(16).toUpperCase().padStart(w, '0')
}

function vidPid(b: { vid: number; pid: number }) {
  return `${hex(b.vid)}:${hex(b.pid)}`
}

// Resolve a binding's VID/PID to a human-readable name using the currently
// connected devices. Returns undefined when no matching device is connected or
// the device reports no string descriptors (caller falls back to VID:PID hex).
function deviceNameForBinding(
  b: { vid: number; pid: number },
  devices: DeviceSlot[],
): string | undefined {
  const d = devices.find((dev) => dev.vid === b.vid && dev.pid === b.pid)
  if (!d) return undefined
  const name = [d.manufacturer, d.product]
    .map((s) => s?.trim())
    .filter(Boolean)
    .join(' ')
  return name || undefined
}

function bindingSummary(b: InputBinding, deviceName?: string): string {
  if (b.type === 'none' || !b.vid) return 'Unmapped'
  let kind: string
  switch (b.type) {
    case 'button':
      kind = `button ${b.index}`
      break
    case 'axis':
      kind = `axis ${b.index}`
      break
    case 'hat': {
      const label = HAT_DIRECTION_LABELS[b.index] ?? `?${b.index}`
      kind = `D-pad ${label}`
      break
    }
    case 'key':
      kind = `key ${keyName(b.index)}`
      break
    default:
      kind = `unknown ${b.index}`
  }
  return `${deviceName || vidPid(b)} · ${kind}`
}

function pct(value: number, max = 65535): string {
  return `${((value / max) * 100).toFixed(1)}%`
}

// Pick a bar-display max that auto-scales to the device's effective range.
// Below 512 raw we assume "not enough motion observed yet" and fall back to
// the 16-bit max so a tiny jitter doesn't look like 100 %.
function effectiveAxisMax(observed: number | undefined): number {
  if (!observed || observed < 512) return 65535
  return Math.ceil(observed * 1.05)
}

// ------------------ Live bar ------------------

function Bar({
  value,
  max = 65535,
  className = '',
}: {
  value: number
  max?: number
  className?: string
}) {
  const w = Math.max(0, Math.min(100, (value / max) * 100))
  return (
    <div className={'relative h-2.5 w-full overflow-hidden rounded-full bg-secondary ' + className}>
      <div
        className="absolute inset-y-0 left-0 bg-primary"
        style={{ width: `${w}%`, transition: 'width 80ms linear' }}
      />
    </div>
  )
}

// Tiny 3x3 D-pad / hat indicator. Active direction cell glows. Diagonals
// (1/3/5/7) light up the diagonal cell, NOT the two adjacent cardinals,
// matching the strict-direction semantics of the firmware's INPUT_HAT.
function HatIndicator({ value }: { value: number | null }) {
  // Cell index → hat direction it represents, in 3x3 grid row-major.
  // Cells: 0  1  2     (NW N  NE)
  //        3  4  5     (W  -- E )
  //        6  7  8     (SW S  SE)
  const cellToDirection: (number | null)[] = [7, 0, 1, 6, null, 2, 5, 4, 3]
  return (
    <div className="mt-1.5 grid w-fit grid-cols-3 gap-0.5">
      {cellToDirection.map((dir, i) => {
        const isCenter = dir === null
        const active = !isCenter && value !== null && dir === value
        return (
          <div
            key={i}
            className={
              'h-4 w-4 rounded-sm ' +
              (isCenter ? 'bg-transparent' : active ? 'bg-primary' : 'bg-secondary')
            }
          />
        )
      })}
    </div>
  )
}

// ------------------ Capture state ------------------
// Three-phase capture:
//   Phase 1 ("baseline"): 400 ms during which we sample each connected
//     slot's buttons + axes to learn the noise floor at rest. The user is
//     prompted to release / not touch inputs.
//   Phase 2 ("active"): wait for the first NEW button bit or for an axis
//     to deviate from its baseline midpoint by max(noise*5, 500 raw).
//     Buttons submit a binding immediately. Axis triggers latch the axis
//     identity and move to phase 3.
//   Phase 3 ("tracking"): keep accumulating the peak value on the latched
//     axis. Commit when the axis returns to within noise band of the
//     baseline midpoint, i.e. the user has let go. This way rawMax
//     reflects the full press, not the moment we first noticed motion.
// Auto-calibration: rawMin near the baseline minimum, rawMax at observed
// peak across phase 3, deadzoneLow at 3× scaled noise to absorb idle
// jitter (e.g. brake pedal at 1 %).

interface SlotBaseline {
  buttons: number
  axesMin: number[]
  axesMax: number[]
  // Hat value at start of capture. We trigger on the first transition from
  // baseline to any 0..7 direction. null means "released at baseline" or
  // "device has no hat" — both behave the same for trigger purposes.
  hat: number | null
  // Keyboard scancodes pressed at baseline. We trigger on the first key
  // that wasn't already in this set (so holding a key during the baseline
  // window doesn't accidentally bind that key).
  keys: Set<number>
}

interface TrackingState {
  deviceSlot: number // which device-pool slot
  axisIdx: number
  vid: number
  pid: number
  baselineMid: number
  noise: number
  // Track both directions so inverted axes (e.g. resting-high pedals) are
  // calibrated correctly. Whichever side has the larger deviation from
  // baselineMid at commit time wins; the binding is set up with the right
  // rawMin/rawMax (and invert flag for descending axes).
  peakHigh: number
  peakLow: number
  triggerThreshold: number
}

interface CaptureState {
  channel: ChannelKey
  bindingSlot: number // slot within the channel's bindings array
  phase: 'baseline' | 'active' | 'tracking'
  baselineEnd: number
  deadline: number
  // Only an acknowledged binding advances the shifter wizard.
  onCommitted?: () => void
}

// Baseline data lives in a ref so the per-tick accumulation doesn't trigger
// a render every time a live event arrives. Capture state in React is just
// the metadata that drives UI (phase, deadline).

// Guided shifter mapping. A wizard walks an ordered list of channels, running
// the normal capture for each into slot 0 and auto-advancing on commit. When
// `index === steps.length` the wizard is finished and waits to be closed.
interface WizardStep {
  channel: ChannelKey
  label: string
}
interface WizardState {
  title: string
  steps: WizardStep[]
  index: number
}

type CalibrationEdit = Partial<
  Pick<InputBinding, 'rawMin' | 'rawMax' | 'deadzoneLow' | 'deadzoneHigh' | 'threshold' | 'invert'>
>

// ------------------ App ------------------

export default function App() {
  const [client] = useState(() => new SerialClient())
  const [connected, setConnected] = useState(false)
  const [supported] = useState(() => typeof navigator !== 'undefined' && 'serial' in navigator)
  const [version, setVersion] = useState<VersionInfo | null>(null)
  const firmwareRef = useRef<VersionInfo | null>(null)
  const [devices, setDevices] = useState<DeviceSlot[]>([])
  const [config, setConfig] = useState<Config | null>(null)
  const [resetState, setResetState] = useState<'idle' | 'pending' | 'retry' | 'reconnect'>('idle')
  const unreadResetPort = useRef<object | null>(null)
  const [pendingWrites, setPendingWrites] = useState(0)
  const [saving, setSaving] = useState(false)
  const bindingWrites = useRef(new Map<string, Promise<InputBinding>>())
  const dacWrites = useRef(new Map<GearKey, Promise<GearDac>>())
  const [outputs, setOutputs] = useState<OutputsEvent | null>(null)
  // Rolling buffer of firmware log lines (non-JSON output from Serial.println).
  // Ring-limited so a busy firmware can't OOM the tab.
  const [logs, setLogs] = useState<{ ts: number; line: string }[]>([])
  const [liveSlots, setLiveSlots] = useState<Map<number, LiveSlot>>(new Map())
  // observed peak raw value per `${slot}:${axisIdx}`. Auto-scales the bar
  // display so a 10-bit (0..1023) handbrake or 12-bit (0..4095) pedal
  // fills the bar instead of barely registering against the 16-bit max.
  const [axisMax, setAxisMax] = useState<Map<string, number>>(new Map())
  const [dirty, setDirty] = useState(false)
  const [capturing, setCapturing] = useState<CaptureState | null>(null)
  const [wizard, setWizard] = useState<WizardState | null>(null)
  const baselineRef = useRef<Map<number, SlotBaseline>>(new Map())
  const trackingRef = useRef<TrackingState | null>(null)
  const [error, setError] = useState<ErrorReport | null>(null)
  const [status, setStatus] = useState<string>('')
  const [tab, setTab] = useState<string>('devices')

  const reportError = useCallback(
    (failure: unknown) => {
      // Physical input must not commit another mapping behind the error dialog.
      trackingRef.current = null
      setCapturing(null)
      setError(
        createErrorReport(failure, {
          firmware: firmwareRef.current,
          tab,
          browser: navigator.userAgent,
          page: window.location.href,
        }),
      )
    },
    [tab],
  )

  // ------------------ Connection lifecycle ------------------

  // Shared post-open session bring-up: read firmware + devices + config, arm the event streams.
  const initSession = useCallback(async (): Promise<VersionInfo> => {
    setConnected(true)
    setStatus('Reading firmware…')
    const v = await client.version()
    firmwareRef.current = v
    setVersion(v)
    const devs = await client.listDevices()
    setDevices(devs)
    const cfg = await client.getConfig()
    await client.setLiveInputs(true)
    await client.setLiveOutputs(true)
    // Recover an acknowledged reset only on the port that still needed readback.
    setDirty(unreadResetPort.current !== null && unreadResetPort.current === client.portIdentity)
    unreadResetPort.current = null
    setConfig(cfg)
    setStatus('')
    return v
  }, [client])

  // Invoked directly from a Connect button so requestPort retains the user gesture.
  // Let the caller report errors: the flash dialog must preserve a completed flash.
  const handleConnectPicked = useCallback(async (): Promise<VersionInfo> => {
    try {
      firmwareRef.current = null
      setVersion(null)
      setError(null)
      setStatus('Opening port…')
      await client.connect()
      return await initSession()
    } catch (e) {
      setStatus('')
      try {
        await client.disconnect()
      } catch {
        /* ignore */
      }
      setConnected(false)
      throw e
    }
  }, [client, initSession])

  const handleConnect = useCallback(async () => {
    try {
      await handleConnectPicked()
    } catch (e) {
      // requestPort rejects with NotFoundError when the user dismisses its picker.
      if (e instanceof DOMException && e.name === 'NotFoundError') return
      reportError(e)
    }
  }, [handleConnectPicked, reportError])

  // Picker-free reconnect over a persisted port grant — the firmware-update flow's way back after
  // the flash reboot. Null = no granted port attached yet (the caller polls); throws only on a
  // real session failure after the port opened.
  const handleConnectGranted = useCallback(async (): Promise<VersionInfo | null> => {
    try {
      firmwareRef.current = null
      setVersion(null)
      if (!(await client.connectGranted())) return null
      return await initSession()
    } catch (e) {
      try {
        await client.disconnect()
      } catch {
        /* ignore */
      }
      setConnected(false)
      throw e
    }
  }, [client, initSession])

  const closeSession = useCallback(async () => {
    await client.disconnect()
    setConnected(false)
    setDevices([])
    setConfig(null)
    setResetState('idle')
    setLiveSlots(new Map())
    setAxisMax(new Map())
    setOutputs(null)
    setDirty(false)
    firmwareRef.current = null
    setVersion(null)
    setCapturing(null)
    setWizard(null)
    trackingRef.current = null
  }, [client])

  const handleDisconnect = useCallback(async () => {
    try {
      await client.setLiveInputs(false)
    } catch {
      /* ignore */
    }
    try {
      await client.setLiveOutputs(false)
    } catch {
      /* ignore */
    }
    await closeSession()
  }, [client, closeSession])

  // Event subscription
  useEffect(() => {
    return client.on((ev: ProtocolEvent) => {
      switch (ev.type) {
        case 'device_attached': {
          setDevices((prev) => {
            const next = [...prev]
            const idx = next.findIndex((d) => d.slot === ev.slot)
            const slot: DeviceSlot = {
              slot: ev.slot,
              connected: true,
              vid: ev.vid,
              pid: ev.pid,
              manufacturer: ev.manufacturer,
              product: ev.product,
              axis_count: ev.axis_count,
              button_count: ev.button_count,
              has_hat: ev.has_hat ?? false,
              has_keyboard: ev.has_keyboard ?? false,
            }
            if (idx >= 0) next[idx] = slot
            else next.push(slot)
            return next.sort((a, b) => a.slot - b.slot)
          })
          break
        }
        case 'device_detached': {
          setDevices((prev) =>
            prev.map((d) => (d.slot === ev.slot ? { ...d, connected: false } : d)),
          )
          setLiveSlots((prev) => {
            const next = new Map(prev)
            next.delete(ev.slot)
            return next
          })
          break
        }
        case 'live': {
          setLiveSlots((prev) => {
            const next = new Map(prev)
            next.set(ev.slot, {
              slot: ev.slot,
              buttons: ev.buttons,
              axes: ev.axes,
              hat: ev.hat,
              keys: ev.keys,
            })
            return next
          })
          // Grow observed counts so the UI knows how many to render.
          // `has_hat` and `has_keyboard` flip on the first live event that
          // carries the corresponding field — they signal "this device
          // reports a hat / a keyboard at all", independent of the value.
          setDevices((prev) =>
            prev.map((d) => {
              if (d.slot !== ev.slot) return d
              const ac = Math.max(d.axis_count, ev.axes.length)
              const highest = ev.buttons === 0 ? 0 : 32 - Math.clz32(ev.buttons)
              const bc = Math.max(d.button_count, highest)
              const hh = d.has_hat || ev.hat !== undefined
              const hk = d.has_keyboard || ev.keys !== undefined
              if (
                ac === d.axis_count &&
                bc === d.button_count &&
                hh === !!d.has_hat &&
                hk === !!d.has_keyboard
              )
                return d
              return {
                ...d,
                axis_count: ac,
                button_count: bc,
                has_hat: hh,
                has_keyboard: hk,
              }
            }),
          )
          // Track per-axis peak for bar auto-scale.
          setAxisMax((prev) => {
            let changed = false
            const next = new Map(prev)
            for (let i = 0; i < ev.axes.length; i++) {
              const val = ev.axes[i]
              if (val === undefined) continue
              const key = `${ev.slot}:${i}`
              const curr = next.get(key) ?? 0
              if (val > curr) {
                next.set(key, val)
                changed = true
              }
            }
            return changed ? next : prev
          })
          break
        }
        case 'outputs':
          setOutputs(ev.outputs)
          break
        case 'log':
          setLogs((prev) => {
            const next = [...prev, { ts: Date.now(), line: ev.line }]
            return next.length > 500 ? next.slice(next.length - 500) : next
          })
          break
      }
    })
  }, [client])

  // ------------------ Capture loop ------------------
  // Baseline accumulation mutates baselineRef directly — no render churn.
  // Phase / deadline transitions are driven by setTimeout, so they fire
  // even when the device sits idle and emits no live events.

  useEffect(() => {
    if (!capturing) return

    // Baseline → active timer
    const baselineMs = Math.max(0, capturing.baselineEnd - Date.now())
    const baselineTimer = setTimeout(() => {
      setCapturing((prev) => (prev?.phase === 'baseline' ? { ...prev, phase: 'active' } : prev))
    }, baselineMs)

    // Overall deadline timer — also commits whatever tracking captured
    // so a "press but never release" doesn't throw the calibration away.
    const deadlineMs = Math.max(0, capturing.deadline - Date.now())
    const deadlineTimer = setTimeout(() => {
      if (trackingRef.current) commitAxisCapture(capturing)
      else setCapturing(null)
    }, deadlineMs)

    return () => {
      clearTimeout(baselineTimer)
      clearTimeout(deadlineTimer)
    }
    // commitAxisCapture is stable enough — its dependencies (client, setters)
    // don't change meaningfully between renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [capturing])

  useEffect(() => {
    if (!capturing) return

    // Phase 1 — learn the noise floor at rest. Mutate ref, no setState.
    if (capturing.phase === 'baseline') {
      for (const [slot, live] of liveSlots) {
        const b = baselineRef.current.get(slot) ?? {
          buttons: live.buttons,
          axesMin: [...live.axes],
          axesMax: [...live.axes],
          hat: live.hat ?? null,
          keys: new Set<number>((live.keys ?? []).filter((k) => k > 0)),
        }
        b.buttons |= live.buttons
        for (let i = 0; i < live.axes.length; i++) {
          const liveAxisVal = live.axes[i]
          if (liveAxisVal === undefined) continue

          const minVal = b.axesMin[i]
          const maxVal = b.axesMax[i]

          if (minVal === undefined || liveAxisVal < minVal) {
            b.axesMin[i] = liveAxisVal
          }
          if (maxVal === undefined || liveAxisVal > maxVal) {
            b.axesMax[i] = liveAxisVal
          }
        }
        // Remember the most-recent hat value during baseline. If the user
        // is holding a direction at baseline (rare but possible), we'd
        // need them to release + press a different one to trigger.
        if (live.hat !== undefined) b.hat = live.hat
        // Any keys held during baseline get whitelisted so we don't latch
        // them when the user lifts and re-presses to confirm the bind.
        if (live.keys) {
          for (const k of live.keys) if (k > 0) b.keys.add(k)
        }
        baselineRef.current.set(slot, b)
      }
      return
    }

    // Phase 3 — accumulate the peaks on the latched axis and wait for the
    // user to release back to baseline before committing the calibration.
    if (capturing.phase === 'tracking') {
      const t = trackingRef.current
      if (!t) return
      const live = liveSlots.get(t.deviceSlot)
      if (!live) return
      const v = live.axes[t.axisIdx]
      if (v === undefined) return
      if (v > t.peakHigh) t.peakHigh = v // mutate ref — no render needed
      if (v < t.peakLow) t.peakLow = v
      const returnBand = Math.max(t.noise * 2, 200)
      const deviation = Math.abs(v - t.baselineMid)
      // Require some real travel in either direction before treating
      // "near baseline" as a release.
      const travel = Math.max(t.peakHigh - t.baselineMid, t.baselineMid - t.peakLow)
      const hasPressed = travel > t.triggerThreshold * 1.5
      if (hasPressed && deviation <= returnBand) {
        commitAxisCapture(capturing)
      }
      return
    }

    // Phase 2 — wait for an input that significantly exceeds the noise floor.
    for (const [slot, live] of liveSlots) {
      const dev = devices.find((d) => d.slot === slot)
      if (!dev?.connected) continue
      let b = baselineRef.current.get(slot)
      if (!b) {
        // Device stayed silent through the whole baseline window — keyboards
        // and jitter-free gamepads emit nothing until touched, so they never
        // got sampled and aren't in baselineRef. Seed an at-rest baseline
        // now (no buttons / keys, hat released, axes at their current
        // resting values) so this first input registers as new instead of
        // being skipped. Without this, the first Listen silently ignores the
        // device until it times out.
        b = {
          buttons: 0,
          axesMin: [...live.axes],
          axesMax: [...live.axes],
          hat: null,
          keys: new Set<number>(),
        }
        baselineRef.current.set(slot, b)
      }

      // New button bit (a bit that wasn't held during baseline)
      const newBits = (live.buttons | 0) & ~(b.buttons | 0)
      if (newBits !== 0) {
        let bit = 0
        while ((newBits & (1 << bit)) === 0) bit++
        void commitCapture(capturing, {
          ...NONE_BINDING,
          vid: dev.vid,
          pid: dev.pid,
          type: 'button',
          index: bit,
        })
        return
      }

      // Hat direction change — only fire on a transition INTO an active
      // direction (0..7). Returning to "released" doesn't count.
      if (
        live.hat !== undefined &&
        live.hat !== null &&
        live.hat !== b.hat &&
        live.hat >= 0 &&
        live.hat <= 7
      ) {
        void commitCapture(capturing, {
          ...NONE_BINDING,
          vid: dev.vid,
          pid: dev.pid,
          type: 'hat',
          index: live.hat,
        })
        return
      }

      // New keyboard scancode — first key that wasn't held during the
      // baseline window. Modifiers (0xE0..0xE7) are valid scancodes too,
      // so binding LShift / RAlt / etc just works.
      if (live.keys) {
        for (const code of live.keys) {
          if (!code) continue
          if (b.keys.has(code)) continue
          void commitCapture(capturing, {
            ...NONE_BINDING,
            vid: dev.vid,
            pid: dev.pid,
            type: 'key',
            index: code,
          })
          return
        }
      }

      // Axis movement well outside baseline range — latch the axis and
      // switch to tracking phase so we can capture the full press range.
      for (let i = 0; i < live.axes.length; i++) {
        const liveAxis = live.axes[i]
        if (liveAxis === undefined) continue
        const lo = b.axesMin[i] ?? liveAxis
        const hi = b.axesMax[i] ?? liveAxis
        const mid = (lo + hi) / 2
        const noise = hi - lo
        const threshold = Math.max(noise * 5, 500)
        const deviation = Math.abs(liveAxis - mid)
        if (deviation <= threshold) continue

        trackingRef.current = {
          deviceSlot: slot,
          axisIdx: i,
          vid: dev.vid,
          pid: dev.pid,
          baselineMid: mid,
          noise,
          peakHigh: liveAxis,
          peakLow: liveAxis,
          triggerThreshold: threshold,
        }
        setCapturing((prev) => (prev ? { ...prev, phase: 'tracking' } : prev))
        return
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveSlots, capturing, devices])

  // Wizard driver: when a wizard is active, on a real step, and nothing is
  // currently capturing, start the capture for that step. The capture's
  // onCommitted advances the index, which re-runs this effect for the next
  // step. Starting a capture flips `capturing` non-null, so this won't
  // double-fire mid-capture.
  useEffect(() => {
    if (!wizard || error || pendingWrites > 0) return
    if (wizard.index >= wizard.steps.length) return // finished — awaiting close
    if (capturing) return
    const step = wizard.steps[wizard.index]
    if (!step) return
    beginCapture(step.channel, 0, () => {
      // A late reply must not advance a different wizard after Cancel.
      setWizard((w) => (w === wizard ? { ...w, index: w.index + 1 } : w))
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wizard, capturing, error, pendingWrites])

  async function commitCapture(capture: CaptureState, binding: InputBinding) {
    // Stop processing live events and the deadline while the adapter decides.
    setCapturing(null)
    if (await applyBinding(capture.channel, capture.bindingSlot, binding)) {
      capture.onCommitted?.()
    }
  }

  // ------------------ Tracking commit ------------------
  // Build the binding from the data accumulated in trackingRef and push it.
  // Idempotent: clears trackingRef so a follow-up call is a no-op.

  function commitAxisCapture(capture: CaptureState) {
    const t = trackingRef.current
    if (!t) return
    trackingRef.current = null

    // Pick direction based on which side travelled further from baseline.
    // Ascending (rising on press): rawMin near baseline, rawMax at peak high.
    // Descending (falling on press): rawMin at peak low, rawMax near baseline,
    // and invert=true so the scaled output still ramps 0 → 65535 on press.
    const highDelta = t.peakHigh - t.baselineMid
    const lowDelta = t.baselineMid - t.peakLow
    const ascending = highDelta >= lowDelta
    let newRawMin: number
    let newRawMax: number
    let invert = false
    if (ascending) {
      newRawMin = Math.max(0, Math.floor(t.baselineMid - t.noise))
      newRawMax = Math.max(t.peakHigh, newRawMin + 256)
    } else {
      newRawMin = Math.max(0, Math.floor(t.peakLow))
      newRawMax = Math.max(Math.floor(t.baselineMid + t.noise), newRawMin + 256)
      invert = true
    }
    const range = newRawMax - newRawMin
    const scaledNoise = range > 0 ? Math.floor((t.noise * 65535) / range) : 0
    // 3× the scaled noise gives a comfortable dead-zone above the idle
    // jitter band without eating real motion.
    const deadzoneLow = Math.min(scaledNoise * 3, 5000)
    void commitCapture(capture, {
      ...NONE_BINDING,
      vid: t.vid,
      pid: t.pid,
      type: 'axis',
      index: t.axisIdx,
      rawMin: newRawMin,
      rawMax: newRawMax,
      deadzoneLow,
      invert,
    })
  }

  // ------------------ Mutation helpers ------------------

  function setConfigBinding(channel: ChannelKey, slot: number, b: InputBinding) {
    setConfig((prev) => {
      if (!prev) return prev
      const current = getChannelBindings(prev, channel)
      const next = current.slice()
      next[slot] = b
      if (channel.startsWith('gear_')) {
        return { ...prev, gear: { ...prev.gear, [channel]: next } }
      }
      return { ...prev, [channel]: next }
    })
  }

  // Config and the unsaved marker reflect acknowledged RAM writes only. Multiple
  // writes can be in flight, so a single boolean could re-enable Save too early.
  async function writeConfig(write: () => Promise<void>): Promise<boolean> {
    setPendingWrites((count) => count + 1)
    try {
      await write()
      setDirty(true)
      return true
    } catch (e) {
      reportError(e)
      return false
    } finally {
      setPendingWrites((count) => count - 1)
    }
  }

  // set_binding replaces the entire slot. A queued edit must build on the last
  // accepted binding, even if the preceding write failed or the tab changed.
  async function applyBinding(
    channel: ChannelKey,
    slot: number,
    edit: InputBinding | CalibrationEdit,
  ) {
    if (!config) return false
    const key = `${channel}:${slot}`
    const writes = bindingWrites.current
    const previous = writes.get(key)
    let confirmed = getBinding(config, channel, slot)
    const accepted = writeConfig(async () => {
      if (previous) confirmed = await previous
      const next = { ...confirmed, ...edit }
      await client.setBinding(channel, slot, next)
      confirmed = next
      setConfigBinding(channel, slot, next)
    })
    const tail = accepted.then(() => confirmed)
    writes.set(key, tail)
    await tail
    if (writes.get(key) === tail) writes.delete(key)
    return accepted
  }

  async function unbind(channel: ChannelKey, slot: number) {
    await applyBinding(channel, slot, NONE_BINDING)
  }

  async function updateCalibration(channel: ChannelKey, slot: number, edit: CalibrationEdit) {
    if (!config) return
    const current = getBinding(config, channel, slot)
    const fields = Object.keys(edit) as (keyof CalibrationEdit)[]
    if (pendingWrites === 0 && fields.every((field) => current[field] === edit[field])) return
    await applyBinding(channel, slot, edit)
  }

  async function pushGearDac(gear: GearKey, axis: keyof GearDac, value: number) {
    if (!config) return
    // A DAC write always sends both axes. A fast edit to Y must use the
    // result of the preceding X write, even if the user already changed tabs.
    const writes = dacWrites.current
    const previous = writes.get(gear) ?? Promise.resolve(config.gearOut[gear])
    const update = previous.then(async (confirmed) => {
      if (confirmed[axis] === value) return confirmed
      const next = { ...confirmed, [axis]: value }
      const accepted = await writeConfig(async () => {
        await client.setGearDac(gear, next.x, next.y)
        setConfig((prev) => (prev ? { ...prev, gearOut: { ...prev.gearOut, [gear]: next } } : prev))
      })
      return accepted ? next : confirmed
    })
    writes.set(gear, update)
    await update
    if (writes.get(gear) === update) writes.delete(gear)
  }

  async function pushPulseMs(v: number) {
    if (pendingWrites === 0 && config?.pulseMs === v) return
    await writeConfig(async () => {
      await client.setPulseMs(v)
      setConfig((prev) => (prev ? { ...prev, pulseMs: v } : prev))
    })
  }

  async function pushGearMode(mode: 'hold' | 'latch') {
    await writeConfig(async () => {
      await client.setGearMode(mode)
      setConfig((prev) => (prev ? { ...prev, gearMode: mode } : prev))
    })
  }

  function beginCapture(channel: ChannelKey, bindingSlot: number, onCommitted?: () => void) {
    if (pendingWrites > 0 || error) return
    // Seed the baseline from the current live snapshot so a fast first
    // sample is still useful even before phase 1's window has elapsed.
    const baseline = new Map<number, SlotBaseline>()
    for (const [slot, live] of liveSlots) {
      baseline.set(slot, {
        buttons: live.buttons,
        axesMin: [...live.axes],
        axesMax: [...live.axes],
        hat: live.hat ?? null,
        keys: new Set((live.keys ?? []).filter((k) => k > 0)),
      })
    }
    baselineRef.current = baseline
    trackingRef.current = null
    const now = Date.now()
    setCapturing({
      channel,
      bindingSlot,
      phase: 'baseline',
      baselineEnd: now + 400,
      // Allow plenty of time for the full press + release cycle.
      deadline: now + 12000,
      onCommitted,
    })
  }

  function cancelCapture() {
    trackingRef.current = null
    setCapturing(null)
  }

  // ------------------ Shifter wizard ------------------
  // The driver effect (below) starts the capture for the current step; these
  // just move the index. cancelCapture() first so the in-flight capture (if
  // any) is torn down without counting as a commit — the effect then re-arms
  // for whatever step we land on.
  function startWizard(title: string, steps: WizardStep[]) {
    cancelCapture()
    setWizard({ title, steps, index: 0 })
  }
  function wizardSkip() {
    cancelCapture()
    setWizard((w) => (w ? { ...w, index: w.index + 1 } : w))
  }
  function wizardBack() {
    cancelCapture()
    setWizard((w) => (w && w.index > 0 ? { ...w, index: w.index - 1 } : w))
  }
  function closeWizard() {
    cancelCapture()
    setWizard(null)
  }

  const canReset = config !== null && resetState === 'idle' && !saving && pendingWrites === 0
  const canSave = dirty && canReset

  async function handleSave() {
    if (!canSave) return
    setSaving(true)
    try {
      setStatus('Saving…')
      await client.saveConfig()
      setDirty(false)
      setStatus('Saved')
      setTimeout(() => setStatus(''), 1500)
    } catch (e) {
      reportError(e)
      setStatus('')
    } finally {
      setSaving(false)
    }
  }

  async function readResetConfig() {
    setResetState('pending')
    try {
      setConfig(await client.getConfig())
      unreadResetPort.current = null
      setResetState('idle')
    } catch (e) {
      // A late reply after a timeout can be assigned to the next request.
      setResetState(e instanceof FirmwareCommandError ? 'retry' : 'reconnect')
      reportError(e)
    }
  }

  async function handleReset() {
    if (!canReset) return
    closeWizard()
    setResetState('pending')
    try {
      await client.resetConfig()
    } catch (e) {
      // Only an explicit rejection confirms the previous settings are still valid.
      if (e instanceof FirmwareCommandError) {
        setResetState('idle')
      } else {
        setConfig(null)
        setResetState('reconnect')
      }
      reportError(e)
      return
    }
    // Reset has changed RAM even if the following read fails. Never offer Save
    // against the pre-reset snapshot, and never repeat the reset on retry.
    unreadResetPort.current = client.portIdentity
    setConfig(null)
    setDirty(true)
    await readResetConfig()
  }

  // A successful reset can take USB down before its reply reaches the browser.
  // An explicit rejection means the current session and edits are still valid.
  async function handleReboot() {
    setStatus('Rebooting adapter…')
    try {
      await client.reboot()
    } catch (e) {
      if (e instanceof FirmwareCommandError) {
        setStatus('')
        reportError(e)
        return
      }
    }
    await closeSession()
    setStatus('Adapter rebooted — click Connect when it re-enumerates')
    setTimeout(() => setStatus(''), 4000)
  }

  const [flashOpen, setFlashOpen] = useState(false)
  async function handleEnterBootloader() {
    setStatus('Rebooting to bootloader…')
    try {
      await client.dfu()
    } catch (e) {
      // Abort the flash dialog's update before it starts USB discovery.
      if (e instanceof FirmwareCommandError) throw e
    } finally {
      setStatus('')
    }
    await closeSession()
  }

  // ------------------ Render ------------------

  return (
    <div className="min-h-screen bg-background text-foreground">
      <Header
        connected={connected}
        version={version}
        dirty={dirty}
        canSave={canSave}
        canReset={canReset}
        status={status}
        onConnect={handleConnect}
        onDisconnect={handleDisconnect}
        onSave={handleSave}
        onReset={handleReset}
        onReboot={handleReboot}
        onFlash={() => setFlashOpen(true)}
        supported={supported}
      />

      <FirmwareDialog
        open={flashOpen}
        onClose={() => setFlashOpen(false)}
        connected={connected}
        version={version}
        onEnterBootloader={handleEnterBootloader}
        onReconnect={handleConnectGranted}
        onConnect={handleConnectPicked}
      />

      <main className="container mx-auto max-w-5xl px-4 py-6">
        {!connected ? (
          <ConnectGate supported={supported} onConnect={handleConnect} />
        ) : resetState === 'retry' || resetState === 'reconnect' ? (
          <Alert>
            <AlertCircle className="h-4 w-4" />
            <AlertTitle>Adapter settings unavailable</AlertTitle>
            <AlertDescription className="space-y-3">
              {resetState === 'retry' ? (
                <>
                  <p>
                    Reset changed the settings in RAM. Read them back before editing or saving.
                    Retrying only reads the settings.
                  </p>
                  <Button size="sm" onClick={readResetConfig}>
                    Retry readback
                  </Button>
                </>
              ) : (
                <p>
                  Disconnect and reconnect to read the current settings before editing or saving.
                </p>
              )}
            </AlertDescription>
          </Alert>
        ) : !config || resetState === 'pending' ? (
          <div className="flex items-center justify-center gap-2 py-12 text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading config…
          </div>
        ) : (
          <>
            {capturing && !wizard && (
              <CaptureBanner
                channel={capturing.channel}
                phase={capturing.phase}
                onCancel={cancelCapture}
                deadline={capturing.deadline}
              />
            )}

            {wizard && (
              <ShifterWizard
                wizard={wizard}
                pending={pendingWrites > 0}
                capturing={capturing}
                config={config}
                devices={devices}
                onSkip={wizardSkip}
                onBack={wizardBack}
                onClose={closeWizard}
              />
            )}

            <Tabs value={tab} onValueChange={setTab}>
              <TabsList>
                <TabsTrigger value="devices">
                  Devices ({devices.filter((d) => d.connected).length})
                </TabsTrigger>
                <TabsTrigger value="mappings">Mappings</TabsTrigger>
                <TabsTrigger value="outputs">Outputs</TabsTrigger>
                <TabsTrigger value="logs">
                  Logs{logs.length > 0 ? ` (${logs.length})` : ''}
                </TabsTrigger>
              </TabsList>
              <TabsContent value="devices">
                <DevicesView devices={devices} liveSlots={liveSlots} axisMax={axisMax} />
              </TabsContent>
              <TabsContent value="mappings">
                <MappingsView
                  config={config}
                  devices={devices}
                  liveSlots={liveSlots}
                  axisMax={axisMax}
                  capturing={capturing}
                  pending={pendingWrites > 0}
                  onCapture={beginCapture}
                  onUnbind={unbind}
                  onCalibrate={updateCalibration}
                  onSetGearMode={pushGearMode}
                  onStartWizard={startWizard}
                />
              </TabsContent>
              <TabsContent value="outputs">
                <OutputsView
                  config={config}
                  outputs={outputs}
                  onPushGearDac={pushGearDac}
                  onPushPulseMs={pushPulseMs}
                  onTestGear={(g) => client.testGear(g).catch(reportError)}
                  onTestPulse={(d) => client.testPulse(d).catch(reportError)}
                  onTestAxis={(c, v) => client.testAxis(c, v).catch(reportError)}
                  onResetPedals={() => client.resetPedals().catch(reportError)}
                  onSetGear={(g) => client.setGear(g).catch(reportError)}
                  onSetOutputs={(c, v) => {
                    const o: {
                      throttle?: number
                      brake?: number
                      clutch?: number
                      handbrake?: number
                    } = {}
                    o[c] = v
                    client.setOutputs(o).catch(reportError)
                  }}
                  onPulseShift={(d) => client.pulseShift(d).catch(reportError)}
                  onReleaseOutputs={() => client.releaseOutputs().catch(reportError)}
                />
              </TabsContent>
              <TabsContent value="logs">
                <LogsView logs={logs} onClear={() => setLogs([])} />
              </TabsContent>
            </Tabs>
          </>
        )}
      </main>
      <ErrorDialog report={error} onClose={() => setError(null)} />
    </div>
  )
}

// ------------------ Header ------------------

function Header({
  connected,
  version,
  dirty,
  canSave,
  canReset,
  status,
  supported,
  onConnect,
  onDisconnect,
  onSave,
  onReset,
  onReboot,
  onFlash,
}: {
  connected: boolean
  version: VersionInfo | null
  dirty: boolean
  canSave: boolean
  canReset: boolean
  status: string
  supported: boolean
  onConnect: () => void
  onDisconnect: () => void
  onSave: () => void
  onReset: () => void
  onReboot: () => void
  onFlash: () => void
}) {
  return (
    <header
      data-app-header
      className="sticky top-0 z-10 border-b bg-background/95 backdrop-blur-sm supports-[backdrop-filter]:bg-background/60"
    >
      <div className="container mx-auto flex max-w-5xl items-center gap-3 px-4 py-3">
        <div className="flex flex-col">
          <span className="text-lg font-semibold leading-none">fanadapter</span>
          <span className="text-xs text-muted-foreground leading-none mt-1">config</span>
        </div>
        <div className="ml-2 flex items-center gap-2">
          {connected ? (
            <Badge variant="success" className="gap-1">
              <CheckCircle2 className="h-3 w-3" />
              {version ? `fw ${version.ver}` : 'Connected'}
            </Badge>
          ) : (
            <Badge variant="secondary">Disconnected</Badge>
          )}
          {status && (
            <span className="text-xs text-muted-foreground flex items-center gap-1">
              {status === 'Saved' ? (
                <CheckCircle2 className="h-3 w-3" />
              ) : (
                <Loader2 className="h-3 w-3 animate-spin" />
              )}
              {status}
            </span>
          )}
        </div>

        <div className="ml-auto flex items-center gap-2">
          {connected ? (
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={onReset}
                disabled={!canReset}
                title="Reset bindings in RAM (does not touch flash until Save)"
              >
                <RotateCcw className="h-4 w-4" />
                Reset
              </Button>
              <Button size="sm" onClick={onSave} disabled={!canSave}>
                <Save className="h-4 w-4" />
                Save {dirty && <span className="ml-1 text-xs opacity-70">*</span>}
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={onReboot}
                title="Soft-reboot the adapter. Saved config is preserved; the live USB host pool is reset."
              >
                <Power className="h-4 w-4" />
                Reboot
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={onFlash}
                title="Update the adapter firmware over USB (STM32 only)"
              >
                <HardDriveDownload className="h-4 w-4" />
                Flash
              </Button>
              <Button variant="outline" size="sm" onClick={onDisconnect}>
                <Unplug className="h-4 w-4" />
                Disconnect
              </Button>
            </>
          ) : (
            <>
              {/* Also reachable while disconnected: a board sitting in the bootloader (e.g. a
                  flash that was interrupted after the reboot step) has no serial port to connect
                  to — the dialog's flash step is the only way back. */}
              <Button
                variant="outline"
                size="sm"
                onClick={onFlash}
                title="Flash adapter firmware over USB (works when the board is in bootloader mode)"
              >
                <HardDriveDownload className="h-4 w-4" />
                Flash
              </Button>
              <Button size="sm" onClick={onConnect} disabled={!supported}>
                <Plug className="h-4 w-4" />
                Connect
              </Button>
            </>
          )}
        </div>
      </div>
    </header>
  )
}

// ------------------ Firmware update dialog ------------------

// One-click update: fetch the deployed image → reboot the adapter into its ROM bootloader over
// serial → find the DFU device via the persisted WebUSB grant → erase/write/leave → reconnect
// over the persisted WebSerial grant → confirm the version. Initial installation starts in ROM
// DFU via BOOT0/RST and needs separate WebUSB and WebSerial grants. Each picker has its own
// button for a fresh user gesture; a completed flash remains successful while serial setup waits.
function FirmwareDialog({
  open,
  onClose,
  connected,
  version,
  onEnterBootloader,
  onReconnect,
  onConnect,
}: {
  open: boolean
  onClose: () => void
  connected: boolean
  version: VersionInfo | null
  onEnterBootloader: () => Promise<void>
  onReconnect: () => Promise<VersionInfo | null>
  onConnect: () => Promise<VersionInfo>
}) {
  type Stage = 'idle' | 'working' | 'needs-grant' | 'needs-serial' | 'done' | 'error'
  const [stage, setStage] = useState<Stage>('idle')
  const [phase, setPhase] = useState('')
  const [progress, setProgress] = useState<FlashProgress | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [flashed, setFlashed] = useState(false)
  const [connectionError, setConnectionError] = useState<string | null>(null)
  const [newVersion, setNewVersion] = useState<string | null>(null)
  const [manifest, setManifest] = useState<FirmwareManifest | null>(null)
  const [localImage, setLocalImage] = useState<{ name: string; data: Uint8Array } | null>(null)
  // Stashed across the needs-grant pause so "pick device" can resume the same update.
  const pendingImageRef = useRef<Uint8Array | null>(null)
  const connectedBeforeFlashRef = useRef(false)

  const isStm32 = version?.fw === 'fanadapter-stm32'
  const webusb = isWebUsbSupported()
  const busy = stage === 'working'

  // Clear the previous run's outcome as the dialog opens, so a failed flash
  // isn't still on screen next time. Done as a render-time adjustment against
  // the previous `open` rather than in an effect: an effect would paint the
  // stale error for one frame first. A picked local .bin deliberately survives,
  // so reopening doesn't lose the file the user just browsed for.
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) {
      setStage('idle')
      setFailure(null)
      setFlashed(false)
      setConnectionError(null)
      setProgress(null)
      setNewVersion(null)
    }
  }

  useEffect(() => {
    if (!open) return
    void fetchFirmwareManifest().then(setManifest)
  }, [open])

  async function pickFile(e: React.ChangeEvent<HTMLInputElement>) {
    setFailure(null)
    const f = e.target.files?.[0]
    if (!f) return
    const raw = stripDfuSuffix(new Uint8Array(await f.arrayBuffer()))
    if (!looksLikeFirmware(raw)) {
      setLocalImage(null)
      setFailure(
        `${f.name} does not look like adapter firmware (no Cortex-M vector table at the start).`,
      )
      return
    }
    setLocalImage({ name: f.name, data: raw })
  }

  function fail(msg: string) {
    setFailure(msg)
    setStage('error')
  }

  async function runUpdate() {
    connectedBeforeFlashRef.current = connected
    setFailure(null)
    setFlashed(false)
    setConnectionError(null)
    setProgress(null)
    setStage('working')
    try {
      // 1 · The image: a picked local file wins, else the deployed build.
      setPhase('Fetching firmware…')
      const image = localImage
        ? localImage.data
        : stripDfuSuffix(await fetchFirmwareImage(manifest))
      if (!looksLikeFirmware(image)) {
        fail('The deployed firmware image looks corrupt — flash a local .bin instead.')
        return
      }

      // 2 · Into the bootloader. Skipped when not connected: the board may already be sitting in
      // DFU (a previously interrupted update), which is exactly the recovery path.
      if (connected) {
        setPhase('Rebooting into the bootloader…')
        await onEnterBootloader()
      }

      // 3 · Find the bootloader through the persisted grant.
      setPhase('Waiting for the bootloader…')
      const device = await waitForDfuDevice(8000)
      if (!device) {
        pendingImageRef.current = image
        setStage('needs-grant')
        return
      }
      await flashAndReconnect(device, image)
    } catch (e) {
      fail(describeFlashError(e))
    }
  }

  // The first-update path: the grant didn't exist, the user picked the device from a fresh
  // gesture, and the stashed image continues from where runUpdate stopped.
  async function grantAndContinue() {
    const image = pendingImageRef.current
    if (!image) return
    setStage('working')
    try {
      const device = await requestDfuDevice()
      await flashAndReconnect(device, image)
    } catch (e) {
      fail(describeFlashError(e))
    }
  }

  async function flashAndReconnect(device: USBDevice, image: Uint8Array) {
    setPhase('Flashing…')
    const flasher = new DfuseFlasher(device)
    // The device can be enumerated but not yet claimable for a beat (Windows still binding the
    // driver right after attach) — retry the open briefly before giving up.
    let opened = false
    for (let attempt = 0; !opened; attempt++) {
      try {
        await flasher.open()
        opened = true
      } catch (e) {
        if (attempt >= 3) throw e
        await new Promise((r) => setTimeout(r, 1000))
      }
    }
    const result = await completeFirmwareUpdate({
      flash: async () => {
        try {
          await flasher.flash(image, setProgress)
        } finally {
          await flasher.close()
        }
      },
      onFlashed: () => {
        setFlashed(true)
        pendingImageRef.current = null
        setPhase('Firmware installed. Waiting for the adapter…')
        setProgress(null)
      },
      reconnect: onReconnect,
      // Existing connections have a known serial grant. A first install offers
      // the picker after a brief enumeration window instead of a long futile wait.
      timeoutMs: connectedBeforeFlashRef.current ? 15000 : 3000,
    })
    if (result.connected) {
      setNewVersion(result.version.ver)
      setStage('done')
    } else {
      setConnectionError(result.error)
      setStage('needs-serial')
    }
  }

  // WebSerial has a separate permission from the bootloader. This button only connects;
  // cancellation/failure leaves the successful flash intact and never downloads or writes again.
  async function connectAfterFlash() {
    setConnectionError(null)
    setPhase('Connecting to Fanadapter…')
    setStage('working')
    try {
      const v = await onConnect()
      setNewVersion(v.ver)
      setStage('done')
    } catch (e) {
      setConnectionError(
        e instanceof DOMException && e.name === 'NotFoundError'
          ? 'No port selected. You can connect now or later.'
          : e instanceof Error
            ? e.message
            : String(e),
      )
      setStage('needs-serial')
    }
  }

  function describeFlashError(e: unknown): string {
    if (e instanceof FirmwareCommandError) {
      return `The adapter rejected the bootloader request (${e.code}). No firmware was written. Your session is still open.`
    }
    const msg = e instanceof Error ? e.message : String(e)
    if (/NotFoundError|No device selected/i.test(msg)) {
      return (
        'No bootloader device picked. If none was listed: the adapter may not be in bootloader ' +
        'mode, or Windows has no WinUSB driver bound to "STM32 BOOTLOADER" — installing ' +
        'STM32CubeProgrammer (or running Zadig once) sets that up.'
      )
    }
    return (
      `Update failed: ${msg}. The bootloader keeps running after a failed write — ` +
      'fix the issue and update again.'
    )
  }

  const pct =
    progress && progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0
  const updateLabel = localImage
    ? `Flash ${localImage.name}`
    : manifest
      ? !connected || !version
        ? `Install ${manifest.version}`
        : manifest.version !== version.ver
          ? `Update to ${manifest.version}`
          : `Reinstall ${manifest.version}`
      : 'Update'
  const canUpdate = webusb && (localImage !== null || manifest !== null) && (!connected || isStm32)

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o && !busy) onClose()
      }}
    >
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Firmware update</DialogTitle>
          <DialogDescription>
            Updates the adapter over USB in one go. Saved mappings live in a separate flash bank and
            survive.
          </DialogDescription>
        </DialogHeader>

        {!webusb ? (
          <Alert variant="destructive">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>
              WebUSB is not available in this browser. Use Chrome, Edge, or Brave on desktop.
            </AlertDescription>
          </Alert>
        ) : connected && !isStm32 ? (
          <Alert>
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>
              The connected firmware does not support DFU updates.
            </AlertDescription>
          </Alert>
        ) : (
          <div className="space-y-4">
            <div className="rounded-md border bg-muted/30 px-3 py-2 text-sm">
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Installed</span>
                <span>{connected ? (version?.ver ?? '?') : 'not connected'}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Latest</span>
                <span>
                  {manifest
                    ? `${manifest.version} · ${manifest.commit.slice(0, 7)}`
                    : 'unavailable (dev build?)'}
                </span>
              </div>
              {!connected && !flashed && stage === 'idle' && (
                <p className="mt-1 text-xs text-muted-foreground">
                  Fresh board? Connect its USB-C to the PC, hold BOOT0, tap RST, then release BOOT0.
                  Choose Install below, then pick “STM32 BOOTLOADER” when prompted. On Windows, the
                  bootloader needs the WinUSB driver. You can also use this to recover an
                  interrupted update.
                </p>
              )}
            </div>

            {flashed && stage !== 'done' ? (
              <div className="space-y-2">
                <Alert>
                  <CheckCircle2 className="h-4 w-4" />
                  <AlertDescription>
                    Firmware installed. Connect to Fanadapter to finish setup and confirm its
                    version. The serial port uses a separate browser permission. If it isn't listed,
                    check the USB-C connection and try again.
                  </AlertDescription>
                </Alert>
                {connectionError && <p className="text-sm">Connection: {connectionError}</p>}
                <Button size="sm" disabled={busy} onClick={() => void connectAfterFlash()}>
                  {busy ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Plug className="h-4 w-4" />
                  )}
                  {busy ? phase : 'Connect to Fanadapter'}
                </Button>
              </div>
            ) : stage === 'needs-grant' ? (
              <div className="space-y-2">
                <p className="text-sm">
                  Chrome needs you to pick the bootloader device once. It remembers this bootloader
                  permission for later flashes.
                </p>
                <Button size="sm" onClick={() => void grantAndContinue()}>
                  <HardDriveDownload className="h-4 w-4" />
                  Pick “STM32 BOOTLOADER”…
                </Button>
              </div>
            ) : (
              <Button size="sm" disabled={!canUpdate || busy} onClick={() => void runUpdate()}>
                {busy ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <HardDriveDownload className="h-4 w-4" />
                )}
                {busy ? phase : updateLabel}
              </Button>
            )}

            {busy && progress && (
              <div className="space-y-1">
                <div className="h-2 w-full overflow-hidden rounded bg-muted">
                  <div className="h-full bg-primary transition-all" style={{ width: `${pct}%` }} />
                </div>
                <p className="text-xs text-muted-foreground">
                  {progress.phase === 'erase'
                    ? `Erasing sector ${progress.done + 1}…`
                    : progress.phase === 'write'
                      ? `Writing ${Math.round(progress.done / 1024)} / ${Math.round(progress.total / 1024)} KB`
                      : 'Booting the new firmware…'}
                </p>
              </div>
            )}

            {stage === 'done' && (
              <Alert>
                <CheckCircle2 className="h-4 w-4" />
                <AlertDescription>
                  Updated to {newVersion} and reconnected. All done.
                </AlertDescription>
              </Alert>
            )}
            {failure && (
              <Alert variant="destructive">
                <AlertCircle className="h-4 w-4" />
                <AlertDescription>{failure}</AlertDescription>
              </Alert>
            )}

            <details className="text-xs text-muted-foreground">
              <summary className="cursor-pointer select-none">Flash a local .bin instead</summary>
              <div className="mt-2 space-y-1">
                <Input type="file" accept=".bin" onChange={(e) => void pickFile(e)} />
                {localImage && (
                  <p>
                    {localImage.name} — {(localImage.data.length / 1024).toFixed(1)} KB (takes
                    priority over the deployed build)
                  </p>
                )}
              </div>
            </details>
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ------------------ Connect gate ------------------

function ConnectGate({ supported, onConnect }: { supported: boolean; onConnect: () => void }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Cable className="h-5 w-5" />
          Connect to a fanadapter
        </CardTitle>
        <CardDescription>
          Plug the adapter into this computer via USB. WebSerial works in Chrome, Edge, and Brave on
          desktop.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!supported && (
          <Alert variant="destructive">
            <AlertCircle className="h-4 w-4" />
            <AlertTitle>WebSerial not supported</AlertTitle>
            <AlertDescription>
              This browser doesn't expose <code>navigator.serial</code>. Try Chrome, Edge, or Brave
              on desktop.
            </AlertDescription>
          </Alert>
        )}
        <Button size="lg" onClick={onConnect} disabled={!supported}>
          <Plug className="mr-2 h-4 w-4" />
          Connect
        </Button>
      </CardContent>
    </Card>
  )
}

// ------------------ Capture banner ------------------

function CaptureBanner({
  channel,
  phase,
  deadline,
  onCancel,
}: {
  channel: ChannelKey
  phase: 'baseline' | 'active' | 'tracking'
  deadline: number
  onCancel: () => void
}) {
  const [secs, setSecs] = useState(() => Math.max(0, Math.ceil((deadline - Date.now()) / 1000)))
  useEffect(() => {
    const id = setInterval(() => {
      setSecs(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)))
    }, 250)
    return () => clearInterval(id)
  }, [deadline])

  const ch = CHANNELS.find((c) => c.key === channel)
  const title =
    phase === 'baseline'
      ? 'Measuring noise floor — hold still…'
      : phase === 'tracking'
        ? 'Recording full range — press fully, then release…'
        : `Listening for input… ${secs}s`
  const body =
    phase === 'baseline' ? (
      <span>
        Sampling each axis at rest so we can ignore jitter. Don't touch anything for a moment.
      </span>
    ) : phase === 'tracking' ? (
      <span>
        Push <strong>{ch?.label ?? channel}</strong> through its full travel, then let it return to
        neutral. Calibration commits the moment you release.
      </span>
    ) : (
      <span>
        Press a button or move an axis on the device you want bound to{' '}
        <strong>{ch?.label ?? channel}</strong>.
      </span>
    )
  return (
    <Alert className="mb-4 border-primary/50">
      <Mic className="h-4 w-4" />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription className="flex items-center justify-between gap-2">
        {body}
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </AlertDescription>
    </Alert>
  )
}

// ------------------ Devices view ------------------

function DevicesView({
  devices,
  liveSlots,
  axisMax,
}: {
  devices: DeviceSlot[]
  liveSlots: Map<number, LiveSlot>
  axisMax: Map<string, number>
}) {
  if (devices.length === 0) {
    return (
      <Card>
        <CardContent className="pt-6 text-center text-muted-foreground">
          No HID devices detected yet. Plug something in.
        </CardContent>
      </Card>
    )
  }
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {devices.map((d) => (
        <DeviceCard key={d.slot} dev={d} live={liveSlots.get(d.slot)} axisMax={axisMax} />
      ))}
    </div>
  )
}

function DeviceCard({
  dev,
  live,
  axisMax,
}: {
  dev: DeviceSlot
  live: LiveSlot | undefined
  axisMax: Map<string, number>
}) {
  const buttonCount = Math.max(dev.button_count, 0)
  const axisCount = Math.max(dev.axis_count, 0)
  const deviceName = [dev.manufacturer, dev.product]
    .map((s) => s?.trim())
    .filter(Boolean)
    .join(' ')

  return (
    <Card className={dev.connected ? '' : 'opacity-50'}>
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center justify-between gap-2 text-base">
          <span className="min-w-0 truncate">{deviceName || `Slot ${dev.slot}`}</span>
          {dev.connected ? (
            <Badge variant="success">connected</Badge>
          ) : (
            <Badge variant="secondary">offline</Badge>
          )}
        </CardTitle>
        <CardDescription className="font-mono text-xs">
          {deviceName ? `Slot ${dev.slot} · ` : ''}VID {hex(dev.vid)} · PID {hex(dev.pid)}
          {buttonCount > 0 && ` · ${buttonCount} btn`}
          {axisCount > 0 && ` · ${axisCount} ax`}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {buttonCount === 0 && axisCount === 0 && !dev.has_hat ? (
          <p className="text-xs text-muted-foreground">
            No input seen yet — press a button or move an axis to populate.
          </p>
        ) : null}

        {buttonCount > 0 && (
          <div>
            <Label className="text-xs text-muted-foreground">buttons</Label>
            <div className="mt-1.5 flex flex-wrap gap-1">
              {Array.from({ length: buttonCount }, (_, i) => {
                const on = !!(live && live.buttons & (1 << i))
                return (
                  <div
                    key={i}
                    className={
                      'flex h-6 min-w-[1.5rem] items-center justify-center rounded text-[10px] font-mono ' +
                      (on
                        ? 'bg-primary text-primary-foreground'
                        : 'bg-secondary text-secondary-foreground')
                    }
                  >
                    {i}
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {dev.has_hat && (
          <div>
            <Label className="text-xs text-muted-foreground">
              D-pad
              {live?.hat != null && (
                <span className="ml-2 font-mono text-foreground">
                  {HAT_DIRECTION_LABELS[live.hat] ?? '?'}
                </span>
              )}
            </Label>
            <HatIndicator value={live?.hat ?? null} />
          </div>
        )}

        {dev.has_keyboard && (
          <div>
            <Label className="text-xs text-muted-foreground">keyboard</Label>
            <div className="mt-1.5 flex flex-wrap gap-1 min-h-[1.5rem]">
              {(() => {
                const pressed = (live?.keys ?? []).filter((k) => k > 0)
                if (pressed.length === 0) {
                  return (
                    <span className="text-[10px] text-muted-foreground italic">
                      (no key pressed)
                    </span>
                  )
                }
                return pressed.map((code) => (
                  <span
                    key={code}
                    className="rounded bg-primary px-1.5 py-0.5 text-[10px] font-mono text-primary-foreground"
                  >
                    {keyName(code)}
                  </span>
                ))
              })()}
            </div>
          </div>
        )}

        {axisCount > 0 && (
          <div className="space-y-2">
            <Label className="block text-xs leading-6 text-muted-foreground">axes</Label>
            {Array.from({ length: axisCount }, (_, i) => {
              const v = live?.axes[i] ?? 0
              const seen = axisMax.get(`${dev.slot}:${i}`)
              const max = effectiveAxisMax(seen)
              return (
                <div key={i} className="flex items-center gap-2">
                  <span className="w-10 font-mono text-xs text-muted-foreground">ax {i}</span>
                  <Bar value={v} max={max} />
                  <span className="w-20 text-right font-mono text-xs tabular-nums">
                    {v}
                    {seen && seen >= 512 && <span className="text-muted-foreground">/{seen}</span>}
                  </span>
                </div>
              )
            })}
          </div>
        )}
      </CardContent>
    </Card>
  )
}

// ------------------ Mappings view ------------------

function MappingsView({
  config,
  devices,
  liveSlots,
  axisMax,
  capturing,
  pending,
  onCapture,
  onUnbind,
  onCalibrate,
  onSetGearMode,
  onStartWizard,
}: {
  config: Config
  devices: DeviceSlot[]
  liveSlots: Map<number, LiveSlot>
  axisMax: Map<string, number>
  capturing: CaptureState | null
  pending: boolean
  onCapture: (c: ChannelKey, slot: number) => void
  onUnbind: (c: ChannelKey, slot: number) => void
  onCalibrate: (c: ChannelKey, slot: number, edit: CalibrationEdit) => Promise<void>
  onSetGearMode: (mode: 'hold' | 'latch') => void
  onStartWizard: (title: string, steps: WizardStep[]) => void
}) {
  const gearMode = config.gearMode ?? 'hold'
  // Show the Neutral editor/wizard step only in latch mode. Hold mode normally returns to
  // neutral when no gear is held, but a saved gear_N binding still forces panic-neutral.
  const hpatternKeys: ChannelKey[] = [
    'gear_R',
    'gear_1',
    'gear_2',
    'gear_3',
    'gear_4',
    'gear_5',
    'gear_6',
    'gear_7',
    ...(gearMode === 'latch' ? (['gear_N'] as ChannelKey[]) : []),
  ]

  const groups: { title: string; keys: ChannelKey[]; description?: string; wizard?: boolean }[] = [
    {
      title: 'H-Pattern Shifter',
      description:
        'Bind one or several inputs per gear (they OR together). In Hold mode the gear is active only while the input is held; in Latch mode the gear stays engaged until another gear / Neutral fires.',
      keys: hpatternKeys,
      wizard: true,
    },
    {
      title: 'Sequential Shifter',
      description: "Rising edges trigger a pulse to the wheelbase's Shifter 2 port.",
      keys: ['shift_up', 'shift_down'],
      wizard: true,
    },
    {
      title: 'Handbrake',
      keys: ['handbrake'],
    },
    {
      title: 'Pedals',
      keys: ['throttle', 'brake', 'clutch'],
    },
  ]

  return (
    <div className="space-y-4">
      {groups.map((g) => (
        <Card key={g.title}>
          <CardHeader>
            <CardTitle className="flex items-center justify-between gap-3">
              <span>{g.title}</span>
              <div className="flex shrink-0 items-center gap-2">
                {g.title === 'H-Pattern Shifter' && (
                  <GearModeToggle value={config.gearMode ?? 'hold'} onChange={onSetGearMode} />
                )}
                {g.wizard && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() =>
                      onStartWizard(
                        g.title,
                        g.keys.map((k) => ({
                          channel: k,
                          // Fallback to the raw channel key if CHANNELS is
                          // missing an entry (shouldn't happen given the
                          // ChannelKey union, but avoids a runtime crash
                          // and a non-null assertion).
                          label: CHANNELS.find((c) => c.key === k)?.label ?? k,
                        })),
                      )
                    }
                  >
                    <Wand2 className="h-3.5 w-3.5" />
                    Setup wizard
                  </Button>
                )}
              </div>
            </CardTitle>
            {g.description && <CardDescription>{g.description}</CardDescription>}
          </CardHeader>
          <CardContent className="space-y-3">
            {g.keys.map((key, i) => (
              <div key={key}>
                {i > 0 && <Separator className="my-3" />}
                <ChannelEditor
                  channel={key}
                  bindings={getChannelBindings(config, key)}
                  devices={devices}
                  liveSlots={liveSlots}
                  axisMax={axisMax}
                  capturing={capturing}
                  pending={pending}
                  onCapture={(slot) => onCapture(key, slot)}
                  onUnbind={(slot) => onUnbind(key, slot)}
                  onCalibrate={(slot, edit) => onCalibrate(key, slot, edit)}
                />
              </div>
            ))}
          </CardContent>
        </Card>
      ))}
    </div>
  )
}

// Guided, sequential mapping for shifter-type channels. Walks each step,
// auto-capturing into slot 0 and advancing on commit (driven by the wizard
// effect in App). Per-step bindings are committed immediately, so closing
// early keeps whatever was already mapped.
function ShifterWizard({
  wizard,
  pending,
  capturing,
  config,
  devices,
  onSkip,
  onBack,
  onClose,
}: {
  wizard: WizardState
  pending: boolean
  capturing: CaptureState | null
  config: Config
  devices: DeviceSlot[]
  onSkip: () => void
  onBack: () => void
  onClose: () => void
}) {
  const { steps, index, title } = wizard
  const done = index >= steps.length
  const current = done ? null : steps[index]
  const capturingThis = !!current && capturing?.channel === current.channel
  const phase = capturingThis ? capturing.phase : null

  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onClose()
      }}
    >
      <DialogContent showClose={false} className="max-w-md">
        <DialogHeader>
          <DialogTitle>{title} — setup</DialogTitle>
          <DialogDescription>
            {done
              ? 'All steps done. Review below, then finish.'
              : "Engage each position when prompted. Skip any your shifter doesn't have."}
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-64 space-y-0.5 overflow-y-auto rounded-md border bg-muted/30 p-2">
          {steps.map((s, i) => {
            const b = getBinding(config, s.channel, 0)
            const bound = b.type !== 'none'
            const isCurrent = i === index && !done
            return (
              <div
                key={s.channel}
                className={
                  'flex items-center justify-between gap-2 rounded px-2 py-1 text-sm ' +
                  (isCurrent ? 'bg-primary/15' : '')
                }
              >
                <span className="flex items-center gap-2">
                  {isCurrent ? (
                    <Mic className="h-3.5 w-3.5 animate-pulse text-primary" />
                  ) : i < index ? (
                    bound ? (
                      <Check className="h-3.5 w-3.5 text-emerald-500" />
                    ) : (
                      <span className="w-3.5 text-center text-[9px] text-muted-foreground">—</span>
                    )
                  ) : (
                    <span className="h-3.5 w-3.5" />
                  )}
                  <span className={isCurrent ? 'font-medium' : ''}>{s.label}</span>
                </span>
                <span className="truncate font-mono text-[11px] text-muted-foreground">
                  {bound ? bindingSummary(b, deviceNameForBinding(b, devices)) : ''}
                </span>
              </div>
            )
          })}
        </div>

        {!done && current && (
          <div className="rounded-md border bg-card/40 p-3 text-center">
            <div className="text-xs uppercase tracking-wide text-muted-foreground">
              Step {index + 1} of {steps.length}
            </div>
            <div className="mt-1 text-lg font-semibold">{current.label}</div>
            <div className="mt-1 text-sm text-muted-foreground">
              {pending
                ? 'Waiting for the adapter…'
                : phase === 'baseline'
                  ? 'Get ready — hold still…'
                  : 'Engage this position now and hold it.'}
            </div>
          </div>
        )}

        <DialogFooter className="sm:justify-between">
          <Button variant="ghost" size="sm" onClick={onBack} disabled={pending || index === 0}>
            <ChevronLeft className="h-4 w-4" />
            Back
          </Button>
          <div className="flex gap-2">
            {!done && (
              <Button variant="outline" size="sm" onClick={onSkip} disabled={pending}>
                <SkipForward className="h-4 w-4" />
                Skip
              </Button>
            )}
            <Button size="sm" onClick={onClose}>
              {done ? 'Finish' : 'Cancel'}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function GearModeToggle({
  value,
  onChange,
}: {
  value: 'hold' | 'latch'
  onChange: (v: 'hold' | 'latch') => void
}) {
  // Tiny two-position toggle. Compact enough to live in the card title row.
  return (
    <div className="flex shrink-0 items-center gap-1 rounded-md border bg-muted/40 p-0.5 text-xs">
      {(['hold', 'latch'] as const).map((m) => (
        <button
          key={m}
          type="button"
          onClick={() => onChange(m)}
          className={
            'rounded px-2 py-0.5 font-mono transition-colors ' +
            (value === m
              ? 'bg-primary text-primary-foreground'
              : 'text-muted-foreground hover:text-foreground')
          }
          title={
            m === 'hold'
              ? 'Gear active only while binding is held (real H-shifter behaviour)'
              : 'Rising-edge switches gear, stays until another gear / Neutral fires (keyboard / gamepad friendly)'
          }
        >
          {m}
        </button>
      ))}
    </div>
  )
}

function ChannelEditor({
  channel,
  bindings,
  devices,
  liveSlots,
  axisMax,
  capturing,
  pending,
  onCapture,
  onUnbind,
  onCalibrate,
}: {
  channel: ChannelKey
  bindings: ChannelBindings
  devices: DeviceSlot[]
  liveSlots: Map<number, LiveSlot>
  axisMax: Map<string, number>
  capturing: CaptureState | null
  pending: boolean
  onCapture: (slot: number) => void
  onUnbind: (slot: number) => void
  onCalibrate: (slot: number, edit: CalibrationEdit) => Promise<void>
}) {
  // ch should always be found (ChannelKey is the exhaustive union over
  // CHANNELS.key), but guard with `?.` so a missing entry can't crash the UI.
  const ch = CHANNELS.find((c) => c.key === channel)
  const isAxisChannel = ch?.preferred === 'axis'

  // Which slots are occupied vs. empty. We show all populated slots plus
  // (when below the cap) a single "+ Add another input" button targeting
  // the first empty slot. Capturing into an empty slot uses that slot.
  const populated: number[] = []
  for (let i = 0; i < bindings.length; i++) {
    if (bindings[i]?.type !== 'none') populated.push(i)
  }
  // Always render at least slot 0 so the user has a Listen entry point.
  const visible = populated.length > 0 ? populated : [0]
  const emptySlot = firstEmptySlot(bindings)
  const canAdd =
    emptySlot >= 0 && populated.length > 0 && populated.length < MAX_BINDINGS_PER_CHANNEL

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <span className="font-medium">{ch?.label ?? channel}</span>
        <span className="font-mono text-xs text-muted-foreground">{channel}</span>
        {populated.length > 1 && (
          <Badge variant="secondary" className="text-[10px]">
            {populated.length} inputs
          </Badge>
        )}
      </div>

      {visible.map((slot) => (
        <BindingSlotRow
          key={slot}
          channel={channel}
          slot={slot}
          binding={bindings[slot] ?? NONE_BINDING}
          devices={devices}
          liveSlots={liveSlots}
          axisMax={axisMax}
          isAxisChannel={isAxisChannel}
          capturingThis={capturing?.channel === channel && capturing.bindingSlot === slot}
          pending={pending}
          showRemove={populated.length > 1 || (bindings[slot]?.type ?? 'none') !== 'none'}
          onCapture={() => onCapture(slot)}
          onUnbind={() => onUnbind(slot)}
          onCalibrate={(edit) => onCalibrate(slot, edit)}
        />
      ))}

      {canAdd && (
        <Button
          size="sm"
          variant="ghost"
          className="text-xs text-muted-foreground"
          disabled={pending}
          onClick={() => onCapture(emptySlot)}
        >
          <Mic className="h-3.5 w-3.5" />
          Add another input
        </Button>
      )}
    </div>
  )
}

function BindingSlotRow({
  binding,
  devices,
  liveSlots,
  axisMax,
  isAxisChannel,
  capturingThis,
  pending,
  showRemove,
  onCapture,
  onUnbind,
  onCalibrate,
}: {
  channel: ChannelKey
  slot: number
  binding: InputBinding
  devices: DeviceSlot[]
  liveSlots: Map<number, LiveSlot>
  axisMax: Map<string, number>
  isAxisChannel: boolean
  capturingThis: boolean
  pending: boolean
  showRemove: boolean
  onCapture: () => void
  onUnbind: () => void
  onCalibrate: (edit: CalibrationEdit) => Promise<void>
}) {
  return (
    <div className="space-y-3 rounded-md border bg-card/40 p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="mt-0.5 text-sm text-muted-foreground font-mono">
          {bindingSummary(binding, deviceNameForBinding(binding, devices))}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="sm"
            variant={capturingThis ? 'default' : 'outline'}
            onClick={onCapture}
            disabled={capturingThis || pending}
          >
            <Mic className="h-3.5 w-3.5" />
            {capturingThis ? 'Listening…' : binding.type === 'none' ? 'Listen' : 'Remap'}
          </Button>
          {showRemove && binding.type !== 'none' && (
            <Button size="sm" variant="ghost" onClick={onUnbind} title="Remove this input">
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
      </div>

      {binding.type === 'axis' && (
        <AxisCalibration
          binding={binding}
          devices={devices}
          liveSlots={liveSlots}
          axisMax={axisMax}
          isAxisChannel={isAxisChannel}
          onCalibrate={onCalibrate}
        />
      )}
    </div>
  )
}

// ------------------ Axis calibration ------------------

/** Length of the "recalibrate from live" sampling window. */
const CAPTURE_SECONDS = 4

function AxisCalibration({
  binding,
  devices,
  liveSlots,
  axisMax,
  isAxisChannel,
  onCalibrate,
}: {
  binding: InputBinding
  devices: DeviceSlot[]
  liveSlots: Map<number, LiveSlot>
  axisMax: Map<string, number>
  isAxisChannel: boolean
  onCalibrate: (edit: CalibrationEdit) => Promise<void>
}) {
  // MAX raw across all slots whose VID/PID matches this binding (mirrors
  // the firmware's same-VID/PID aggregation).
  const liveRaw = useMemo(() => {
    let max = 0
    let found = false
    for (const dev of devices) {
      if (!dev.connected) continue
      if (dev.vid !== binding.vid || dev.pid !== binding.pid) continue
      const ls = liveSlots.get(dev.slot)
      const v = ls?.axes[binding.index]
      if (v === undefined) continue
      if (!found || v > max) {
        max = v
        found = true
      }
    }
    return found ? max : 0
  }, [liveSlots, devices, binding.vid, binding.pid, binding.index])

  // Observed peak across same-VID/PID slots — used for the raw-bar scale.
  const observedPeak = useMemo(() => {
    let peak = 0
    for (const dev of devices) {
      if (dev.vid !== binding.vid || dev.pid !== binding.pid) continue
      const v = axisMax.get(`${dev.slot}:${binding.index}`) ?? 0
      if (v > peak) peak = v
    }
    return peak
  }, [axisMax, devices, binding.vid, binding.pid, binding.index])

  // The raw-bar scales to a sensible upper bound: the configured rawMax
  // if the user set one, otherwise the observed peak with headroom,
  // otherwise the 16-bit max as a last resort.
  const rawBarMax = binding.rawMax > 0 ? binding.rawMax : effectiveAxisMax(observedPeak)

  const processed = scaleAxisJS(liveRaw, binding)

  // Recalibration sampler. The travel extremes accumulate in a REF, not state:
  // they are only read once, when the window closes, so re-rendering on every
  // one of the ~30/s live samples would be pure waste. Only the deadline is
  // state (it drives the button's disabled/label state and the timer effect),
  // plus a ticked countdown so the label doesn't have to read the clock during
  // render — `react-hooks/purity` rightly flags that as unstable output.
  const sampleRef = useRef<{ min: number; max: number } | null>(null)
  const [sampleUntil, setSampleUntil] = useState<number | null>(null)
  const [secondsLeft, setSecondsLeft] = useState(0)
  const sampling = sampleUntil !== null

  useEffect(() => {
    const acc = sampleRef.current
    if (!acc) return
    if (liveRaw < acc.min) acc.min = liveRaw
    if (liveRaw > acc.max) acc.max = liveRaw
  }, [liveRaw])

  useEffect(() => {
    if (sampleUntil === null) return
    const id = setInterval(() => {
      const left = Math.ceil((sampleUntil - Date.now()) / 1000)
      if (left > 0) {
        setSecondsLeft(left)
        return
      }
      const acc = sampleRef.current
      sampleRef.current = null
      setSampleUntil(null)
      if (acc) void onCalibrate({ rawMin: acc.min, rawMax: acc.max })
    }, 200)
    return () => clearInterval(id)
  }, [sampleUntil, onCalibrate])

  function startCaptureMinMax() {
    sampleRef.current = { min: liveRaw, max: liveRaw }
    setSecondsLeft(CAPTURE_SECONDS)
    setSampleUntil(Date.now() + CAPTURE_SECONDS * 1000)
  }

  const invertId = `invert-${binding.vid}-${binding.pid}-${binding.index}`

  return (
    <div className="rounded-md border bg-muted/30 p-3 space-y-3">
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <Label className="w-16 text-xs text-muted-foreground">raw</Label>
          <Bar value={liveRaw} max={rawBarMax} />
          <span className="w-24 text-right font-mono text-xs tabular-nums">
            {liveRaw}
            <span className="text-muted-foreground">/{rawBarMax}</span>
          </span>
        </div>
        <div className="flex items-center gap-2">
          <Label className="w-16 text-xs text-muted-foreground">
            {isAxisChannel ? 'output' : 'as button'}
          </Label>
          {isAxisChannel ? (
            <>
              <Bar value={processed} />
              <span className="w-24 text-right font-mono text-xs tabular-nums">
                {pct(processed)}
              </span>
            </>
          ) : (
            <Badge variant={processed >= binding.threshold ? 'success' : 'secondary'}>
              {processed >= binding.threshold ? 'pressed' : 'released'}
            </Badge>
          )}
        </div>
      </div>

      <Separator />

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <Label className="text-xs uppercase tracking-wide text-muted-foreground">
            Range — manual
          </Label>
          <span className="text-[10px] text-muted-foreground">
            type values directly to override
          </span>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <NumberField
            label="rawMin"
            value={binding.rawMin}
            onChange={(v) => onCalibrate({ rawMin: v })}
          />
          <NumberField
            label="rawMax"
            value={binding.rawMax}
            onChange={(v) => onCalibrate({ rawMax: v })}
          />
        </div>
      </div>

      <div className="space-y-2">
        <Label className="block text-xs leading-6 uppercase tracking-wide text-muted-foreground">
          Range — auto
        </Label>
        <Button
          size="sm"
          variant="outline"
          onClick={startCaptureMinMax}
          disabled={sampling}
          className="w-full"
        >
          {sampling
            ? `Sampling for ${CAPTURE_SECONDS} s… ${secondsLeft}s`
            : `Recalibrate from live (${CAPTURE_SECONDS} s)`}
        </Button>
        <p className="text-[10px] text-muted-foreground">
          Move the axis through its full range while sampling. The observed min and max replace the
          manual values above.
        </p>
      </div>

      <Separator />

      <div className="space-y-3">
        <RangeSliderField
          label="Deadzone"
          low={binding.deadzoneLow}
          high={binding.deadzoneHigh}
          min={0}
          max={65535}
          step={64}
          format={(v) => pct(v, 65535)}
          onCommitLow={(v) => onCalibrate({ deadzoneLow: v })}
          onCommitHigh={(v) => onCalibrate({ deadzoneHigh: v })}
        />
        {!isAxisChannel && (
          <SliderField
            label="Threshold (button trigger)"
            value={binding.threshold}
            onChange={(v) => onCalibrate({ threshold: v })}
          />
        )}
      </div>

      <div className="flex items-center justify-between">
        <Label htmlFor={invertId} className="text-sm">
          Invert
        </Label>
        <Switch
          id={invertId}
          checked={binding.invert}
          onCheckedChange={(v) => onCalibrate({ invert: v })}
        />
      </div>
    </div>
  )
}

function NumberField({
  label,
  value,
  onChange,
  min = 0,
  max = 65535,
}: {
  label: string
  value: number
  onChange: (v: number) => void
  min?: number
  max?: number
}) {
  return (
    <div className="space-y-1">
      <Label className="block text-xs leading-6 text-muted-foreground">{label}</Label>
      <ConfigNumberInput value={value} min={min} max={max} onCommit={onChange} />
    </div>
  )
}

// Only unsubmitted text lives in the field. After blur the confirmed prop
// is authoritative. A late reply cannot clear text typed since that blur.
function ConfigNumberInput({
  value,
  min,
  max,
  onCommit,
  ...props
}: {
  id?: string
  className?: string
  value: number
  min: number
  max: number
  onCommit: (value: number) => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  return (
    <Input
      {...props}
      type="number"
      min={min}
      max={max}
      value={draft ?? String(value)}
      onChange={(e) => setDraft(e.currentTarget.value)}
      onBlur={(event) => {
        // An error dialog taking focus is not a request to submit a newer edit.
        if (draft === null || event.relatedTarget?.closest('[role="dialog"]')) return
        const next = Math.max(min, Math.min(max, Number(draft) | 0))
        setDraft(null)
        onCommit(next)
      }}
    />
  )
}

function SliderField({
  label,
  value,
  onChange,
  max = 65535,
}: {
  label: string
  value: number
  onChange: (v: number) => void | Promise<void>
  max?: number
}) {
  // Local state lets the bar / percentage update at drag rate while we
  // postpone the firmware roundtrip until the user releases the thumb.
  // A 64-step slider over a 65535 range would otherwise emit ~1000 set_binding
  // commands per full sweep.
  const [draft, setDraft] = useDraft<number>(value)
  const local = draft ?? value
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <Label className="text-xs text-muted-foreground">{label}</Label>
        <span className="font-mono text-xs tabular-nums">{pct(local, max)}</span>
      </div>
      <Slider
        value={[local]}
        min={0}
        max={max}
        step={64}
        onValueChange={(v) => {
          const val = v[0]
          if (val !== undefined) setDraft(val)
        }}
        onValueCommit={async (v) => {
          const val = v[0]
          if (val === undefined || val === value) return
          // Direct output follows telemetry. A calibration write settles on
          // acknowledgement or rejection, then the confirmed prop takes over.
          const write = onChange(val)
          if (write) {
            await write
            setDraft((current) => (current === val ? null : current))
          }
        }}
      />
    </div>
  )
}

// Two-thumb slider for a [low, high] pair. Same local-state / commit-on-release
// approach as SliderField. Only commit the thumb that moved so a pending
// edit to the other endpoint can finish independently.
function RangeSliderField({
  label,
  low,
  high,
  min = 0,
  max = 65535,
  step = 64,
  format,
  onCommitLow,
  onCommitHigh,
}: {
  label: string
  low: number
  high: number
  min?: number
  max?: number
  step?: number
  format: (v: number) => string
  onCommitLow: (v: number) => Promise<void>
  onCommitHigh: (v: number) => Promise<void>
}) {
  const [draft, setDraft] = useDraft<[number, number]>(`${low}:${high}`)
  const local: [number, number] = draft ?? [low, high]
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <Label className="text-xs text-muted-foreground">{label}</Label>
        <span className="font-mono text-xs tabular-nums">
          {format(local[0])} – {format(local[1])}
        </span>
      </div>
      <Slider
        value={local}
        min={min}
        max={max}
        step={step}
        onValueChange={(v) => {
          const [v0, v1] = v
          if (v0 !== undefined && v1 !== undefined) setDraft([v0, v1])
        }}
        onValueCommit={async (v) => {
          const [v0, v1] = v
          if (v0 === undefined || v1 === undefined) return
          if (v0 !== low) await onCommitLow(v0)
          if (v1 !== high) await onCommitHigh(v1)
          // Dismiss a rejected draft even when the confirmed values never changed.
          setDraft((current) => (current?.[0] === v0 && current[1] === v1 ? null : current))
        }}
      />
    </div>
  )
}

// ------------------ Outputs view ------------------

// ------------------ Logs view ------------------
//
// Surfaces every non-JSON line the firmware emits over USB CDC Serial
// (anything sent through the firmware console). Useful for
// watching the CSL Elite UART handshake state, gear transitions, and
// flash config load/save messages without disconnecting WebSerial to attach a
// separate terminal.

function LogsView({
  logs,
  onClear,
}: {
  logs: { ts: number; line: string }[]
  onClear: () => void
}) {
  const endRef = useRef<HTMLDivElement | null>(null)
  // Auto-scroll to bottom when new lines arrive.
  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' })
  }, [logs.length])

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center justify-between text-base">
          <span>Firmware log</span>
          <div className="flex items-center gap-2">
            <span className="text-xs font-normal text-muted-foreground">
              {logs.length} / 500 lines
            </span>
            <Button size="sm" variant="ghost" onClick={onClear} disabled={logs.length === 0}>
              <Trash2 className="h-3.5 w-3.5" />
              Clear
            </Button>
          </div>
        </CardTitle>
        <CardDescription>
          Plain-text output from the firmware's USB Serial. JSON command responses and live-data
          events are filtered out — this is just the diagnostic prints.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {logs.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            No log lines yet. The firmware emits status messages on device attach/ detach,
            gear/shift transitions, flash config load/save, and CSL Elite handshake.
          </p>
        ) : (
          <div className="max-h-[60vh] overflow-y-auto rounded-md border bg-muted/30 p-2 font-mono text-xs leading-relaxed">
            {logs.map((entry, i) => (
              <div key={i} className="whitespace-pre-wrap break-all">
                <span className="text-muted-foreground">
                  {new Date(entry.ts).toLocaleTimeString([], { hour12: false })}
                </span>
                {'  '}
                {entry.line}
              </div>
            ))}
            <div ref={endRef} />
          </div>
        )}
      </CardContent>
    </Card>
  )
}

function OutputsView({
  config,
  outputs,
  onPushGearDac,
  onPushPulseMs,
  onTestGear,
  onTestPulse,
  onTestAxis,
  onResetPedals,
  onSetGear,
  onSetOutputs,
  onPulseShift,
  onReleaseOutputs,
}: {
  config: Config
  outputs: OutputsEvent | null
  onPushGearDac: (g: GearKey, axis: keyof GearDac, value: number) => void | Promise<void>
  onPushPulseMs: (v: number) => void | Promise<void>
  onTestGear: (g: GearKey) => void
  onTestPulse: (d: 'up' | 'down') => void
  onTestAxis: (channel: string, value: number) => void
  onResetPedals: () => void
  onSetGear: (gear: GearKey) => void
  onSetOutputs: (channel: 'throttle' | 'brake' | 'clutch' | 'handbrake', value: number) => void
  onPulseShift: (d: 'up' | 'down') => void
  onReleaseOutputs: () => void
}) {
  const viewRef = useRef<HTMLDivElement>(null)
  const liveRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const view = viewRef.current
    const live = liveRef.current
    const header = document.querySelector('[data-app-header]')
    if (!view || !live || !header) return
    // Reserve 6rem for a label, its control and scroll margins. A height-only
    // window resize can change the fit without resizing either observed element.
    const updateSizes = () => {
      const root = document.documentElement
      const headerHeight = header.getBoundingClientRect().height
      const liveHeight = live.getBoundingClientRect().height
      const controlSpace = 6 * parseFloat(getComputedStyle(root).fontSize)
      const sticky = root.clientHeight >= headerHeight + liveHeight + controlSpace
      live.toggleAttribute('data-sticky', sticky)
      view.style.setProperty('--outputs-header-height', `${headerHeight}px`)
      view.style.setProperty('--live-outputs-height', `${sticky ? liveHeight : 0}px`)
    }
    updateSizes()
    const observer = new ResizeObserver(updateSizes)
    observer.observe(header, { box: 'border-box' })
    observer.observe(live, { box: 'border-box' })
    window.addEventListener('resize', updateSizes)
    return () => {
      window.removeEventListener('resize', updateSizes)
      observer.disconnect()
    }
  }, [])

  return (
    <div ref={viewRef} className="outputs-view space-y-4">
      <Card
        ref={liveRef}
        className="live-outputs"
        role="region"
        aria-labelledby="live-outputs-title"
      >
        <CardHeader className="p-3 pb-2">
          <CardTitle id="live-outputs-title" className="text-base">
            Live outputs
          </CardTitle>
          <CardDescription className="text-xs">
            What the firmware is currently driving to the wheelbase.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid grid-cols-3 gap-2 p-3 pt-0 sm:grid-cols-6">
          <Field label="Gear" value={outputs?.gear ?? '—'} />
          <Field
            label="Sequential"
            value={outputs?.shift_up ? '↑ up' : outputs?.shift_down ? '↓ down' : 'idle'}
          />
          <Field label="Handbrake" value={outputs ? pct(outputs.handbrake) : '—'} />
          <Field label="Throttle" value={outputs ? pct(outputs.throttle) : '—'} />
          <Field label="Brake" value={outputs ? pct(outputs.brake) : '—'} />
          <Field label="Clutch" value={outputs ? pct(outputs.clutch) : '—'} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Direct output control</CardTitle>
          <CardDescription>
            Drive the outputs from here (the same commands SimHub or a PC app would stream over
            serial). These override the USB-device mapping for the channels they touch and stay
            until you release them back to the mapping.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1">
            <Label className="block text-xs leading-6 text-muted-foreground">Gear</Label>
            <div className="flex flex-wrap gap-1">
              {GEAR_KEYS.map((g) => (
                <Button
                  key={g}
                  variant={outputs?.gear === g ? 'default' : 'outline'}
                  size="sm"
                  onClick={() => onSetGear(g)}
                >
                  {g.replace('gear_', '')}
                </Button>
              ))}
            </div>
          </div>
          <div className="space-y-1">
            <Label className="block text-xs leading-6 text-muted-foreground">Sequential</Label>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" onClick={() => onPulseShift('up')}>
                <Play className="h-4 w-4" /> Shift up
              </Button>
              <Button variant="outline" size="sm" onClick={() => onPulseShift('down')}>
                <Play className="h-4 w-4" /> Shift down
              </Button>
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            {(['throttle', 'brake', 'clutch', 'handbrake'] as const).map((c) => (
              <SliderField
                key={c}
                label={c}
                value={outputs?.[c] ?? 0}
                onChange={(v) => onSetOutputs(c, v)}
              />
            ))}
          </div>
          <Button variant="outline" size="sm" onClick={onReleaseOutputs}>
            <RotateCcw className="h-4 w-4" /> Release to USB mapping
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Wheelbase pedal link</CardTitle>
          <CardDescription>
            CSL Elite UART handshake state lives on the adapter's pedal-port UART. After a soft
            reboot the wheelbase may stay in its prior streaming state and skip the next handshake —
            re-arming forces a fresh Step 0 / 250000 baud attempt without unplugging USB. Check the
            Logs tab for handshake progress.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button variant="outline" size="sm" onClick={onResetPedals}>
            <RotateCcw className="h-4 w-4" />
            Re-arm pedals handshake
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>H-pattern DAC voltages</CardTitle>
          <CardDescription>
            12-bit DAC values per gear (0..4095 → 0..3.30 V after the RC filter). Tweak if the
            wheelbase's calibration drifts.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-[auto_1fr_1fr_auto] items-center gap-3 text-sm">
            <div className="font-medium text-muted-foreground">Gear</div>
            <div className="font-medium text-muted-foreground">X</div>
            <div className="font-medium text-muted-foreground">Y</div>
            <div></div>
            {GEAR_KEYS.map((g) => (
              <GearDacRow
                key={g}
                gear={g}
                dac={config.gearOut[g]}
                onUpdate={(axis, value) => onPushGearDac(g, axis, value)}
                onTest={() => onTestGear(g)}
              />
            ))}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Sequential</CardTitle>
        </CardHeader>
        <CardContent className="flex items-end gap-3">
          <div className="space-y-1">
            <Label className="block text-xs leading-6 text-muted-foreground">
              Pulse width (ms)
            </Label>
            <ConfigNumberInput
              id="pulse-ms"
              className="w-32"
              min={10}
              max={500}
              value={config.pulseMs}
              onCommit={onPushPulseMs}
            />
          </div>
          <Button variant="outline" onClick={() => onTestPulse('up')}>
            <Play className="h-4 w-4" /> Test up
          </Button>
          <Button variant="outline" onClick={() => onTestPulse('down')}>
            <Play className="h-4 w-4" /> Test down
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Test axes</CardTitle>
          <CardDescription>
            Drive an output for 500 ms without an HID input — useful when verifying the wheelbase
            side.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {(['handbrake', 'throttle', 'brake', 'clutch'] as const).map((c) => (
            <div key={c} className="flex items-center gap-2">
              <span className="w-24 text-sm">{c}</span>
              <Button variant="outline" size="sm" onClick={() => onTestAxis(c, 0)}>
                0%
              </Button>
              <Button variant="outline" size="sm" onClick={() => onTestAxis(c, 32768)}>
                50%
              </Button>
              <Button variant="outline" size="sm" onClick={() => onTestAxis(c, 65535)}>
                100%
              </Button>
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  )
}

// A slider borrows its confirmed value until the user moves it. Discard the
// draft during render when telemetry or a config reload changes that value.
// Use a primitive key so a range slider can compare both endpoints together.
function useDraft<D>(source: number | string) {
  const [draft, setDraft] = useState<D | null>(null)
  const [prevSource, setPrevSource] = useState(source)
  if (source !== prevSource) {
    setPrevSource(source)
    setDraft(null)
  }
  return [draft, setDraft] as const
}

function GearDacRow({
  gear,
  dac,
  onUpdate,
  onTest,
}: {
  gear: GearKey
  dac: { x: number; y: number }
  onUpdate: (axis: keyof GearDac, value: number) => void
  onTest: () => void
}) {
  return (
    <>
      <div className="font-mono">{gear.replace('gear_', '')}</div>
      <ConfigNumberInput value={dac.x} min={0} max={4095} onCommit={(v) => onUpdate('x', v)} />
      <ConfigNumberInput value={dac.y} min={0} max={4095} onCommit={(v) => onUpdate('y', v)} />
      <Button variant="outline" size="sm" onClick={onTest}>
        <Play className="h-3.5 w-3.5" />
      </Button>
    </>
  )
}

function Field({ label, value }: { label: string; value: string | number | undefined }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-md border bg-muted/30 px-2 py-1.5">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="font-mono text-sm tabular-nums">{value ?? '—'}</span>
    </div>
  )
}
