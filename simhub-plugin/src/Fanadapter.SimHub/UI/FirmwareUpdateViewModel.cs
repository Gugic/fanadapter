using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Threading;
using System.Threading.Tasks;
using Fanadapter.Core;
using Microsoft.Win32;

namespace Fanadapter.SimHub.UI
{
    /// <summary>
    /// One-click firmware update, the SimHub twin of webconfig's Firmware dialog — and one step
    /// more hands-free: native code has no WebUSB permission model, so there is no device picker
    /// even on the first run. The cycle: get the image (a picked local .bin, else the published
    /// build) → {"cmd":"dfu"} → release the COM port → open the ROM bootloader over WinUSB →
    /// erase/write/leave → wait for the COM port to re-enumerate → reconnect → confirm the version.
    /// Published images come from firmware-v GitHub Releases (or an explicit mirror override).
    /// Local .bin selection supports development and offline recovery.
    /// </summary>
    public class FirmwareUpdateViewModel : INotifyPropertyChanged
    {
        private readonly AdapterSession _session;
        private readonly FirmwareChannel _channel;
        private readonly Action<string> _log;
        private readonly Action<Action> _runOnUi;
        private readonly Func<string, Task> _reconnect;
        private readonly Func<IDfuConnection> _openBootloader;
        private readonly Func<List<SerialPortInfo>> _listPorts;

        public FirmwareUpdateViewModel(
            AdapterSession session,
            string baseUrlOverride,
            Action<string> log,
            Action<Action> runOnUi,
            Func<string, Task> reconnect)
            : this(session, new FirmwareChannel(baseUrlOverride), log, runOnUi, reconnect,
                  () => WinUsbDfuDevice.WaitAndOpen(10000, CancellationToken.None), PortLocator.List)
        {
        }

        internal FirmwareUpdateViewModel(AdapterSession session, FirmwareChannel channel,
            Action<string> log, Action<Action> runOnUi, Func<string, Task> reconnect,
            Func<IDfuConnection> openBootloader, Func<List<SerialPortInfo>> listPorts)
        {
            _session = session;
            _channel = channel;
            _openBootloader = openBootloader;
            _listPorts = listPorts;
            _log = log;
            _runOnUi = runOnUi;
            _reconnect = reconnect;
            UpdateCommand = new RelayCommand(() => _ = RunUpdateAsync(), () => CanUpdate);
            CheckCommand = new RelayCommand(() => _ = RefreshManifestAsync(), () => !IsRunning && !_checking);
            BrowseCommand = new RelayCommand(() =>
            {
                if (_localImage == null) Browse();
                else SelectImage(null, null);
            }, () => !IsRunning);
        }

        public RelayCommand UpdateCommand { get; }
        public RelayCommand CheckCommand { get; }

        /// <summary>Pick a local .bin or switch back to the published release.</summary>
        public RelayCommand BrowseCommand { get; }

        private FirmwareManifest _manifest;
        private bool _checking;
        private (string Port, string Version)? _pendingConfirmation;

        private byte[] _localImage;
        private string _localFileName;

        private bool _isRunning;
        public bool IsRunning
        {
            get => _isRunning;
            private set
            {
                _isRunning = value;
                OnPropertyChanged();
                _runOnUi(() =>
                {
                    OnPropertyChanged(nameof(CanUpdate));
                    CheckCommand.RaiseCanExecuteChanged();
                    UpdateCommand.RaiseCanExecuteChanged();
                    BrowseCommand.RaiseCanExecuteChanged();
                });
            }
        }

        private string _statusText = "";
        public string StatusText
        {
            get => _statusText;
            private set { _statusText = value; OnPropertyChanged(); }
        }

        private double _progressPercent;
        public double ProgressPercent
        {
            get => _progressPercent;
            private set { _progressPercent = value; OnPropertyChanged(); }
        }

        public string LatestText
        {
            get
            {
                if (_checking) return "Checking for firmware updates…";
                if (_manifest == null) return "Latest firmware unavailable. Check again when online.";
                var commit = _manifest.Commit;
                return "Latest firmware: " + _manifest.Version +
                    (string.IsNullOrEmpty(commit) ? "" : " · " + commit.Substring(0, Math.Min(7, commit.Length)));
            }
        }

        /// <summary>Show which source the next update will use.</summary>
        public string UpdateButtonText =>
            _localFileName != null ? "Flash " + _localFileName : "Update firmware";
        public string BrowseButtonText => _localImage == null ? "Browse .bin…" : "Use release";

        /// <summary>
        /// A source is available (a picked file, or a published build) and the target can take it:
        /// connected to an STM32 adapter, or — deliberately — disconnected, since a board stranded
        /// in the bootloader by an interrupted update has no serial port and re-running the update
        /// is exactly how it recovers.
        /// </summary>
        public bool CanUpdate =>
            !IsRunning && _session.State != ConnectionState.Connecting &&
            (_localImage != null || (!_checking && _manifest != null)) &&
            (!_session.IsConnected || (_session.Version?.SupportsDfu ?? false));

        private void Browse()
        {
            var dlg = new OpenFileDialog
            {
                Title = "Select adapter firmware",
                Filter = "Firmware image (*.bin)|*.bin|All files (*.*)|*.*",
            };
            if (dlg.ShowDialog() != true) return;
            try
            {
                var raw = DfuseFlasher.StripDfuSuffix(File.ReadAllBytes(dlg.FileName));
                if (!DfuseFlasher.LooksLikeFirmware(raw))
                {
                    _log(Path.GetFileName(dlg.FileName) +
                         " does not look like adapter firmware (no Cortex-M vector table).");
                    return;
                }
                SelectImage(raw, Path.GetFileName(dlg.FileName));
            }
            catch (Exception ex)
            {
                _log("could not read " + dlg.FileName + ": " + ex.Message);
            }
        }

        private void SelectImage(byte[] image, string name)
        {
            _localImage = image;
            _localFileName = name;
            _runOnUi(() =>
            {
                OnPropertyChanged(nameof(CanUpdate));
                OnPropertyChanged(nameof(UpdateButtonText));
                OnPropertyChanged(nameof(BrowseButtonText));
                UpdateCommand.RaiseCanExecuteChanged();
            });
        }

        /// <summary>Refresh the release at pane creation or on demand, independently of the COM port.</summary>
        public async Task RefreshManifestAsync()
        {
            if (_checking || IsRunning) return;
            _checking = true;
            NotifyReleaseChanged();
            FirmwareManifest manifest = null;
            try
            {
                manifest = await _channel.TryGetManifestAsync(CancellationToken.None);
            }
            catch (Exception ex)
            {
                _log("Firmware check failed: " + ex.Message);
            }
            _manifest = manifest;
            _checking = false;
            NotifyReleaseChanged();
        }

        private void NotifyReleaseChanged() => _runOnUi(() =>
        {
            OnPropertyChanged(nameof(LatestText));
            OnPropertyChanged(nameof(CanUpdate));
            CheckCommand.RaiseCanExecuteChanged();
            UpdateCommand.RaiseCanExecuteChanged();
        });

        internal async Task RunUpdateAsync()
        {
            if (!CanUpdate) return;
            _pendingConfirmation = null;
            IsRunning = true;
            ProgressPercent = 0;
            var release = _localImage == null ? _manifest : null;
            try
            {
                byte[] image;
                if (_localImage != null)
                {
                    image = _localImage; // already stripped + validated at pick time
                }
                else
                {
                    Status("Downloading firmware…");
                    image = await _channel.GetImageAsync(CancellationToken.None, release);
                }

                var portName = _session.IsConnected ? _session.PortName : null;
                if (_session.IsConnected)
                {
                    Status("Rebooting into the bootloader…");
                    try
                    {
                        await _session.Protocol.DfuAsync();
                    }
                    catch (Exception ex) when (!(ex is FirmwareErrorException))
                    {
                        // A reboot can drop the port before its reply arrives.
                        _log("dfu command reply lost (" + ex.Message + ") — continuing");
                    }
                    _session.Disconnect(); // release the COM port; it is about to vanish anyway
                }

                Status("Waiting for the bootloader…");
                var dfu = await Task.Run(_openBootloader);
                if (dfu == null)
                {
                    Fail("Bootloader not detected. No firmware was written. Check the USB connection " +
                         "and WinUSB driver, or use BOOT0 and RST to enter DFU.");
                    return;
                }

                Status("Flashing…");
                using (dfu)
                {
                    await Task.Run(() => new DfuseFlasher(dfu).Flash(image, OnFlashProgress));
                }

                _pendingConfirmation = (portName, release?.Version);
                await ReconnectAsync(portName);
            }
            catch (Exception ex)
            {
                if (_pendingConfirmation.HasValue)
                    Fail("Firmware written. Click Connect to verify the version. " + ex.Message);
                else
                    Fail("Update failed: " + ex.Message);
            }
            finally
            {
                IsRunning = false;
            }
        }

        private async Task ReconnectAsync(string portName)
        {
            Status("Firmware written. Waiting for the adapter…");
            var elapsed = Stopwatch.StartNew();
            while (elapsed.Elapsed < TimeSpan.FromSeconds(15))
            {
                var adapters = await Task.Run(_listPorts);
                // A recovery started in DFU can only auto-select a sole verified adapter.
                if (portName == null && adapters.Count == 1)
                    portName = adapters[0].PortName;
                if (portName != null && adapters.Any(p => SamePort(p.PortName, portName)))
                {
                    _pendingConfirmation = (portName, _pendingConfirmation.Value.Version);
                    Status("Reconnecting…");
                    await _reconnect(portName);
                    break;
                }
                await Task.Delay(1000);
            }
            _runOnUi(() =>
            {
                if (_pendingConfirmation.HasValue && !ConfirmVersion())
                    Fail("Firmware written. Click Connect to verify the running version.");
            });
        }

        private static bool SamePort(string a, string b) =>
            string.Equals(a, b, StringComparison.OrdinalIgnoreCase);

        // A manual Connect can finish verification without downloading or writing again.
        private bool ConfirmVersion()
        {
            var pending = _pendingConfirmation;
            var version = _session.Version;
            if (!pending.HasValue || !_session.IsConnected || version?.SupportsDfu != true ||
                string.IsNullOrEmpty(version.Version) ||
                (pending.Value.Port != null && !SamePort(pending.Value.Port, _session.PortName)))
                return false;

            _pendingConfirmation = null;
            var expected = pending.Value.Version;
            var message = expected != null && expected != version.Version
                ? $"Expected firmware {expected}, but the adapter reports {version.Version}. Check the selected device."
                : $"Update complete. Adapter running firmware {version.Version}.";
            Status(message);
            _log(message);
            return true;
        }

        private void OnFlashProgress(FlashProgress p)
        {
            _runOnUi(() =>
            {
                // One bar for both phases: erase is the first fifth, writing the rest — sector
                // erases dominate wall-clock far less than their count suggests.
                double frac = p.Total > 0 ? (double)p.Done / p.Total : 0;
                ProgressPercent = p.Phase == FlashPhase.Erase ? frac * 20
                    : p.Phase == FlashPhase.Write ? 20 + frac * 75
                    : 95 + frac * 5;
                StatusText = p.Phase == FlashPhase.Erase ? "Erasing…"
                    : p.Phase == FlashPhase.Write
                        ? string.Format("Writing {0} / {1} KB", p.Done / 1024, p.Total / 1024)
                        : "Booting the new firmware…";
            });
        }

        private void Status(string text)
        {
            _runOnUi(() => StatusText = text);
        }

        private void Fail(string text)
        {
            _log(text);
            Status(text);
        }

        /// <summary>Owner calls this when the session state changes (installed fw / gates).</summary>
        public void OnSessionChanged()
        {
            _runOnUi(() =>
            {
                if (!IsRunning) ConfirmVersion();
                OnPropertyChanged(nameof(CanUpdate));
                UpdateCommand.RaiseCanExecuteChanged();
            });
        }

        public event PropertyChangedEventHandler PropertyChanged;

        private void OnPropertyChanged([CallerMemberName] string name = null) =>
            _runOnUi(() => PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(name)));
    }
}
