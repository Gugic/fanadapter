# fanadapter webconfig

The browser-based configuration interface for the [fanadapter firmware](../firmware-stm32/README.md). Built with Vite, React 19, TypeScript, Tailwind, and shadcn/ui.

The webapp communicates with the STM32 adapter over WebSerial using a line-based JSON protocol. No native helper application or local daemon is required.

---

## Live Deployment

Pushes to `main` affecting `webconfig/**` or `.github/workflows/pages.yml` build and publish GitHub Pages. A successful firmware workflow on `main` also triggers deployment; the workflow can be dispatched manually:

- **Canonical URL:** [gugic.github.io/fanadapter](https://gugic.github.io/fanadapter/)

For a fork, enable Pages in **Settings → Pages → Build and deployment → Source: GitHub Actions**.
Publish the firmware release first with `.github/workflows/firmware-stm32.yml`, then
run `.github/workflows/pages.yml`. App changes deploy Pages; a successful firmware
release also redeploys it. Pages copies the immutable release manifest and binary
without compiling firmware. Plugin changes trigger neither Pages nor firmware builds.

> [!NOTE]
> **Browser Compatibility:** Use a current desktop Chromium browser (Google Chrome, Microsoft Edge, Brave, Opera). Tailwind 4 and Vite 8 require Chromium 111 or newer. WebSerial is unavailable on mobile browsers and desktop Firefox/Safari.

---

## Live outputs

In **Outputs**, the **Live outputs** panel stays below the app header as you scroll to
Sequential and Test axes. If the window is too short to leave room for controls, the panel
scrolls with the page. Resizing the window restores the pinned panel when it fits again.
Scrolling and resizing keep the same telemetry stream and send no commands to the adapter.

---

## Local Development & Commands

### Docker workflow

Install Docker Desktop (or Docker Engine with Compose) and `make`. From the repository root:

```sh
make -C webconfig check    # npm ci, format, lint, types, unit tests, build, audit
make -C webconfig dev      # http://localhost:5173/fanadapter/ with live reload
make -C webconfig preview  # production build at http://localhost:4173/fanadapter/
make -C webconfig stop     # stop this project's containers
```

Docker uses the Node version in `.node-version`, installs the committed lockfile with `npm ci`,
and runs the same `npm run check` command as GitHub Actions. CI uses native Ubuntu Node;
Docker supplies a Debian Linux environment locally, so this reproduces the toolchain and checks,
not the entire Actions runner. The separate browser suite below runs natively and in CI.

Open the URL in your **host** browser. The browser owns WebSerial/WebUSB permissions and accesses
the adapter directly; Docker needs no USB forwarding or privileged access. Ports bind only to
loopback. Source edits appear in the container, and production builds write `dist/` to the host.
Each service has its own dependency volume, so a check can run alongside the dev server without
replacing its packages. The services share an npm download cache.

`make -C webconfig reset` removes this Compose project's containers and dependency/cache volumes;
it leaves source, host `node_modules/`, and `dist/` in place. Use a distinct project and port for
another checkout, for example:

```sh
make -C webconfig dev COMPOSE_PROJECT_NAME=fanadapter-experiment DEV_PORT=15173
```

### Native Node workflow and browser checks

Use **Node 26.15.1**, pinned in `.node-version`, and its bundled **npm 11.21.3**. Execute these
commands from `webconfig/`:

```sh
npm ci
npm run check            # the complete CI gate except browser tests
npm run dev              # Vite development server
npm run build            # type checking + static production bundle in dist/

npx playwright install chromium  # one-time browser download; Linux may need --with-deps
npm run test:browser             # build, then test the production bundle in Chromium
```

`npm test` covers axis scaling, serial filtering, firmware image handling and update reconnection.
The browser suite exercises the actual bundled React app, Radix controls, Tailwind styles, tab
switching and serial command encoding through a simulated adapter. It cannot validate physical
USB permissions, firmware flashing or wheelbase behavior. Browser traces and screenshots are
saved under `test-results/` on failure. Port 4173 must be free for browser tests.

Individual commands remain available: `npm run format:check`, `npm run lint`, `npm run typecheck`,
`npm test`, `npm run audit`, and `npm run test:watch`.

Webconfig uses TypeScript 6 for typed ESLint rules. Dependabot skips routine major updates
for the compiler while the stable `typescript-eslint` peer range excludes TypeScript 7.
When the range includes 7, remove the compiler rule in `.github/dependabot.yml` and test
the compiler and linter together with `npm ci` and `npm run check`.

The audit fails on high and critical advisories with no exceptions. Tailwind 4 removed the old
`braces` dependency and its scoped allowlist. `npm audit` shows the complete report, including
moderate advisories. The November 2026 upgrade's dependency review, compatibility decisions and
manual validation record are in [PR #65](https://github.com/Gugic/fanadapter/pull/65).

When running `npm run dev`, Vite will serve the application at `http://localhost:5173/fanadapter/`. Open this URL in Chrome, Edge, or Brave, click **Connect**, and choose the adapter's USB serial (CDC) device from the browser permission pop-up.

Connect and saved-grant reconnection accept only USB identity `1209:FA00`.
Firmware 0.6.1+ advertises **Fanadapter vX.Y.Z**, using its actual version.
Older native firmware works too; unrelated COM devices and USB-UART bridges are hidden.

### Reporting an error

Failed operations open a dialog immediately, including when the affected mapping is below the
top of the page. Expand **Diagnostic details** to review the error, firmware and protocol versions,
browser, active tab, deployment URL and relevant fields from the rejected command. Binding errors
include the channel, device VID/PID, input index and calibration values.
The setup wizard waits for the adapter to accept each binding before advancing. If the adapter
rejects a binding, release the control and dismiss the error to retry the same step.

**Save** stays disabled while edits are pending. If the adapter rejects a pulse width, DAC value,
gear mode or axis calibration, the control returns to its confirmed value. Other accepted edits
stay unsaved until you save them. Manual calibration edits to the same input use the last
accepted binding. Live recalibration sends both measured endpoints together.

If the adapter rejects **Reset**, your existing edits remain available. Once it accepts the
reset, the defaults are in RAM. If reading them back fails, editing and **Save** stay disabled.
Use **Retry readback** to fetch the settings without resetting again. After a timeout, disconnect
and reconnect to check the settings. Reconnecting to the same port in this tab recovers the
unsaved reset after a failed readback. Only **Save** writes the defaults to flash.

If the adapter rejects **Reboot** or a bootloader request, the session and unsaved edits remain
available. **Flash** shows the rejection before searching for a bootloader or writing firmware.

**Copy details** copies that report; if clipboard access fails, the dialog exposes selectable text.
Recognized serial-port opening, permission and browser-support failures show connection recovery
steps instead of **Report issue**. These failures do not establish whether the cause is another
application, device availability, access restrictions or webconfig; details remain available for
troubleshooting. See [connection troubleshooting](#configurator-refuses-to-connect).

For rejected firmware commands and unexpected errors, **Report issue** opens an editable issue
draft in `Gugic/fanadapter` with those details prefilled.
Add reproduction steps and review the report before submitting it on GitHub. Opening the dialog
does not send a report. Diagnostics exclude full configurations, logs, USB serial numbers and URL
credentials, query parameters and fragments. An oversized report must be copied into the draft
manually, as explained in the draft.

### Custom Subfolder Deployment

By default, the Vite config maps assets to the base path `/fanadapter/`. If you are hosting the configurator elsewhere, override this base path during building:

```sh
VITE_BASE=/custom-path/ npm run build
```

---

## Project Structure

```
webconfig/
  src/
    App.tsx               # Entry point, top-level state, connection lifecycle, and tab routing
    components/
      ErrorDialog.tsx     # Immediate error dialog, copy and editable GitHub issue draft
      ui/                 # UI primitives (buttons, cards, sliders, inputs) via shadcn/ui
    lib/
      serial.ts           # WebSerial client containing the FIFO request/response queue
      errorReport.ts      # Bounded diagnostic snapshot and prefilled issue URL
      types.ts            # TypeScript mirror of the firmware's Config schema
      scaleAxis.ts        # Client-side replica of the firmware's scaleAxis() math
      crc32.ts            # Client-side CRC-32/ISO-HDLC encoder (matches firmware)
      dfu.ts              # Release-image verification + WebUSB DfuSe flasher
      firmwareUpdate.ts   # Flash success and bounded serial reconnection outcomes
      utils.ts            # Tailwind CSS class merging helper
  tailwind.config.js      # Styling design tokens and theme settings
  vite.config.ts          # Vite build config
```

---

## Technical Design & Internal Invariants

The following contracts and connection rules keep the configurator aligned with the firmware:

### 1. In-App Capture Flow State Machine

`webconfig/src/App.tsx` coordinates a three-phase "Listen" process for capture-mapping button, axis, hat (D-pad direction), or key (keyboard) inputs:

1. **`baseline` (Duration: ~400 ms):**  
   Samples active button bits and axis ranges to establish the sensor noise floor.  
   _Implementation detail:_ To avoid trigger-heavy React component re-renders on input events arriving up to ~30 Hz, this baseline data accumulates in a React `useRef` rather than state. A device that stays completely silent through this window (a keyboard, or a jitter-free gamepad) is lazily seeded with an at-rest baseline, so the very first Listen recognises it instead of ignoring it until timeout.
2. **`active`:**  
   Waits for input activity that crosses the noise floor.
   - Buttons, hats, and keys: Submit a binding immediately when a new button bit, hat direction, or pressed key appears.
   - Axes: Latch and advance to Phase 3 when an axis value deviates from its baseline midpoint by more than `max(noise × 5, 500)`.
3. **`tracking`:**  
   Tracks high/low peaks on the latched axis. The app submits the calibration when the user releases the axis and it returns to within `max(noise × 2, 200)` of the baseline. The axis direction (rising vs falling) is determined by which peak traveled further; descending axes automatically check the `invert: true` configuration flag.

---

### 2. FIFO Serial Request/Response Queue

Because multiple UI modules can request details from the adapter simultaneously, `SerialClient` (`webconfig/src/lib/serial.ts`) implements a FIFO queue over WebSerial:

- Writes enter the serial stream in order; multiple requests can be outstanding at once. Each non-event JSON reply is matched with the oldest pending promise.
- Firmware error replies such as `{"err":"bad_json"}` reject that request with a `FirmwareCommandError` containing the error code and a snapshot of the command as serialized onto the wire. The error dialog presents the failure and reviewable diagnostics. A rejected binding is not accepted into the local configuration or marked as an unsaved change; a failed Save leaves existing changes unsaved.
- `streamAxes` is the no-reply exception: it writes without adding a pending request. Replies from acknowledged commands must never be ignored.
- **Known limitation:** a browser request timeout removes its pending entry. A late reply can then be assigned to the next request; disconnect/reconnect resets the session. The C# client's abandoned-reply absorption and resync probe are not implemented in this client.
- Event packages (`{"event":"..."}`) are intercepted, bypassed, and fanned out to active UI subscribers.
- Non-JSON text lines are transformed into virtual log events (`{type: "log"}`) and rendered inside the configurator's **Logs** console.

---

### Firmware updates (STM32 adapters)

The header's **Flash** button opens a one-click updater: firmware is published separately in
**firmware-v** [GitHub Releases](https://github.com/Gugic/fanadapter/releases).
Pages mirrors that release as `firmware/fanadapter-stm32.{json,bin}` beside the app
(release download URLs don't support browser CORS). Size and SHA-256 are verified before flashing, so the dialog shows
"Installed vs Latest" from a same-origin fetch and a single **Update** press then runs the whole
cycle — `{"cmd":"dfu"}` reboots the adapter into its ROM bootloader, the DFU device (0483:df11) is
found through the **persisted WebUSB grant**, `src/lib/dfu.ts` erases/writes/boots it over the
DfuSe protocol, and the app reconnects through the **persisted WebSerial grant** and confirms the
new version. For a fresh board, connect USB-C, hold BOOT0, tap RST, then release BOOT0.
Open **Flash** without connecting over serial, choose **Install**, and use **Pick STM32 BOOTLOADER**
when prompted. After programming, the dialog reports **Firmware installed** and offers
**Connect to Fanadapter** to grant the separate serial permission and confirm the version.
Cancelling or retrying this connection never reflashes the board or turns a successful write
into a failed update. Each picker has its own button because Chromium requires a fresh user
gesture. Later updates can reuse grants for the same browser profile, origin and device; cleared or revoked permissions require the relevant picker again. Saved mappings live in flash bank 2 and survive the bank-1 write, unless the new firmware rejects an older configuration schema.

The expandable local `.bin` picker accepts a development build directly; it checks the vector table and size, but has no release manifest against which to verify a checksum. To test the published-download flow locally, put **both** `fanadapter-stm32.json` and its matching `fanadapter-stm32.bin` in `webconfig/public/firmware/` (gitignored). Download the pair from the same firmware release; a lone binary does not enable the published-image button.

On Windows the bootloader must have **WinUSB** bound. Use STM32CubeProgrammer's driver installer or Zadig, then verify the binding; dfu-util working with another backend does not establish WebUSB compatibility.

---

### Cross-File Code Invariants

The web app shares four strict boundaries with the STM32 C code in `firmware-stm32/src/`. If a change is made to one, its firmware and SimHub counterparts must be updated in the same commit:

| Webconfig Component    | Firmware Code                  | Matching Requirement                                               |
| ---------------------- | ------------------------------ | ------------------------------------------------------------------ |
| `src/lib/types.ts`     | `src/mapping.h`                | Must mirror exact property naming, field types, and channel lists. |
| `src/lib/scaleAxis.ts` | `src/mapping.c` (`scale_axis`) | Must replicate identical threshold, deadzone, and math operations. |
| `src/lib/crc32.ts`     | `src/mapping.c` (CRC-32)       | Same ISO-HDLC CRC polynomial.                                      |
| `src/lib/serial.ts`    | `src/protocol.c`               | JSON commands, channel keys, and async events must match.          |

> [!IMPORTANT]
> **Backward Compatibility:** `types.ts` is designed defensively to handle both the v2 schema (channels mapped as array slots) and the legacy v1 schema (single bindings) so the interface continues rendering when connected to older firmware versions. Keep this fallback structure intact.

---

## Front-End Troubleshooting

### Configurator refuses to connect

For **Could not open the adapter** / `Failed to open serial port`:

1. Disconnect the adapter in other webconfig tabs and close serial monitors or SimHub sessions
   that use it. Only one application can own the port at a time.
2. Check the USB connection and select the Fanadapter device. A board in ROM DFU exposes a
   bootloader rather than the normal serial interface; leave DFU before using Connect.
3. Reconnect USB, wait for the adapter to appear, then retry Connect.

For **Access to the adapter was denied**, check this site's serial-port permission and any
operating-system or managed-browser restrictions. Use the Connect button to request access
again. Permission belongs to the browser profile and site; upstream Pages and localhost have
separate grants.

For **This browser cannot connect to the adapter**, use a current desktop Chrome, Edge or Brave
on HTTPS or a local development address. Safari and Firefox do not provide the required
WebSerial API. Browser permission and stream-lifecycle behavior are described in
[Chrome's Web Serial guide](https://developer.chrome.com/docs/capabilities/serial).

A fresh board's stock firmware is not a selectable Fanadapter port. Use **Flash** and the
[BOOT0/RST first-install procedure](../firmware-stm32/README.md#entering-dfu).
After repeated command timeouts, disconnect/reconnect before retrying edits; this resets the
browser's reply queue. Check readback before repeating an operation whose result is uncertain.
If connection checks do not resolve the problem, include **Copy details** and the steps already
tried when asking for help; an opening failure alone does not prove user error or a firmware bug.

### The preview bars move in the UI, but the wheelbase does not react

- Check the live output values and the pedal handshake state. Mapping edits apply immediately in adapter RAM; **Save to adapter** stores them in flash so they survive a restart. See the [calibration reference](../firmware-stm32/PROTOCOL.md#calibration).
- Verify that your hardware cables match the pinouts described in the [Hardware & Schematics Reference](../schematics/README.md).
