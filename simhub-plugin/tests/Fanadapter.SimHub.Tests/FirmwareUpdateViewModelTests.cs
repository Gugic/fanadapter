using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Net;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
using Fanadapter.Core;
using Fanadapter.SimHub.UI;
using Xunit;
using static Fanadapter.SimHub.Tests.SimHubTestEnvironment;

namespace Fanadapter.SimHub.Tests
{
    public class FirmwareUpdateViewModelTests
    {
        [Fact]
        public async Task CheckCommandRefreshesTheReleaseAndPreventsOverlappingOperations()
        {
            using (var rig = new Rig())
            {
                var pane = rig.Pane;
                await pane.RefreshManifestAsync();
                Assert.Contains("0.6.4", pane.LatestText);
                var refreshed = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                pane.CheckCommand.CanExecuteChanged += (_, __) =>
                {
                    if (pane.CheckCommand.CanExecute(null)) refreshed.TrySetResult(true);
                };
                rig.Source.Version = "0.6.5";
                rig.Source.Wait = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                pane.CheckCommand.Execute(null);
                Assert.Contains("Checking", pane.LatestText);
                Assert.False(pane.CheckCommand.CanExecute(null));
                Assert.False(pane.CanUpdate);
                await pane.RefreshManifestAsync();
                await pane.RunUpdateAsync();
                Assert.Equal(2, rig.Source.Checks);
                Assert.Equal(0, rig.Device.Writes);
                rig.Source.Wait.SetResult(true);
                Assert.Same(refreshed.Task, await Task.WhenAny(refreshed.Task, Task.Delay(3000)));
                Assert.Contains("0.6.5", pane.LatestText);
                Assert.True(pane.CanUpdate);
                Assert.True(rig.Source.Revalidated);

                rig.Source.Offline = true;
                await pane.RefreshManifestAsync();
                Assert.Contains("unavailable", pane.LatestText);
                Assert.False(pane.CanUpdate);
                Assert.True(pane.CheckCommand.CanExecute(null));
            }
        }

        [Theory]
        [InlineData("0.6.5", "Update complete")]
        [InlineData("0.6.4", "Expected firmware 0.6.5")]
        public async Task FinalDisconnectChecksActualVersionBeforeReportingSuccess(string version, string expected)
        {
            using (var rig = new Rig())
            {
                rig.Connected("COM10", "0.6.4");
                rig.Source.Version = "0.6.5";
                rig.ReturnVersion = version;
                await rig.Pane.RefreshManifestAsync();
                await rig.Pane.RunUpdateAsync();
                Assert.Equal(1, rig.Reconnects);
                Assert.Equal("COM10", rig.ReconnectedPort);
                Assert.Equal(1, rig.Device.Writes);
                Assert.Contains(expected, rig.Pane.StatusText);
                Assert.Contains(version, rig.Pane.StatusText);
                Assert.False(rig.Pane.IsRunning);
                Assert.True(rig.Pane.CheckCommand.CanExecute(null));
            }
        }

        [Fact]
        public async Task RejectedDfuKeepsSessionAndDoesNotFlash()
        {
            using (var rig = new Rig())
            {
                rig.Connected("COM10", "0.6.4", reject: true);
                await rig.Pane.RefreshManifestAsync();
                await rig.Pane.RunUpdateAsync();
                Assert.Contains("bad_json", rig.Pane.StatusText);
                Assert.True(rig.Session.IsConnected);
                Assert.Equal(0, rig.Device.Writes);
                Assert.Equal(0, rig.Reconnects);
            }
        }

        [Fact]
        public async Task CheckKeepsLocalSelectionUntilUseRelease()
        {
            using (var rig = new Rig())
            {
                Set(rig.Pane, "_localImage", new byte[8]);
                Set(rig.Pane, "_localFileName", "test.bin");
                await rig.Pane.RefreshManifestAsync();
                Assert.Contains("0.6.4", rig.Pane.LatestText);
                Assert.Equal("Flash test.bin", rig.Pane.UpdateButtonText);
                Assert.Equal("Use release", rig.Pane.BrowseButtonText);
                rig.Pane.BrowseCommand.Execute(null);
                Assert.Equal("Update firmware", rig.Pane.UpdateButtonText);
                Assert.True(rig.Pane.CanUpdate);
            }
        }

        [Theory]
        [InlineData(false)]
        [InlineData(true)]
        public async Task ManualConnectConfirmsOnlyTheExpectedPortAndReleaseWithoutReflashing(bool throws)
        {
            using (var rig = new Rig())
            {
                rig.ThrowOnReconnect = throws;
                await rig.Pane.RefreshManifestAsync();
                await rig.Pane.RunUpdateAsync();
                Assert.Contains("Click Connect", rig.Pane.StatusText);
                Assert.DoesNotContain("Update failed", rig.Pane.StatusText);
                rig.Source.Version = "0.6.5";
                await rig.Pane.RefreshManifestAsync();
                rig.Connected("COM9", "0.6.4");
                Assert.Contains("Click Connect", rig.Pane.StatusText);
                rig.Connected("COM10", "0.6.4");
                Assert.Contains("Update complete", rig.Pane.StatusText);
                Assert.Contains("0.6.4", rig.Pane.StatusText);
                Assert.Equal(1, rig.Device.Writes);
                Assert.Equal(1, rig.Reconnects);
            }
        }

        [Fact]
        public async Task FailedWriteDoesNotReconnectOrTurnIntoSuccessOnManualConnect()
        {
            using (var rig = new Rig())
            {
                rig.Device.FailWrite = true;
                await rig.Pane.RefreshManifestAsync();
                await rig.Pane.RunUpdateAsync();
                Assert.Equal(0, rig.Reconnects);
                rig.Connected("COM10", "0.6.4");
                Assert.Contains("Update failed", rig.Pane.StatusText);
            }
        }

        private sealed class Rig : IDisposable
        {
            public readonly FirmwareUpdateViewModel Pane;
            public readonly ReleaseSource Source = new ReleaseSource();
            public readonly Device Device = new Device();
            public string ReturnVersion;
            public bool ThrowOnReconnect;
            public int Reconnects;
            public string ReconnectedPort;
            public readonly AdapterSession Session = new AdapterSession();
            private readonly HttpClient _http;

            public Rig()
            {
                _http = new HttpClient(Source);
                Pane = new FirmwareUpdateViewModel(Session, new FirmwareChannel("https://mirror.test/", _http),
                    _ => { }, action => action(), port =>
                    {
                        Reconnects++;
                        ReconnectedPort = port;
                        if (ThrowOnReconnect) throw new InvalidOperationException("COM port busy");
                        if (ReturnVersion != null) Connected(port, ReturnVersion);
                        return Task.CompletedTask;
                    },
                    () => Device, () => new List<SerialPortInfo> { new SerialPortInfo { PortName = "COM10" } });
            }

            public void Connected(string port, string version, bool reject = false)
            {
                Session.Disconnect();
                var client = new SerialClient(new SerialReply(reject));
                Set(Session, "_client", client);
                Set(Session, "_protocol", new Protocol(client));
                Set(Session, "<PortName>k__BackingField", port);
                Set(Session, "<Version>k__BackingField", new VersionInfo { Firmware = "fanadapter-stm32", Version = version });
                Set(Session, "<State>k__BackingField", ConnectionState.Connected);
                Pane.OnSessionChanged();
            }

            public void Dispose() { _http.Dispose(); Session.Dispose(); }
        }

        private sealed class SerialReply : ISerialTransport
        {
            private readonly bool _reject;
            public SerialReply(bool reject) => _reject = reject;
            public bool IsOpen => true;
            public event Action<string> DataReceived;
            public event Action<Exception> ErrorOccurred { add { } remove { } }
            public void Open() { }
            public void Close() { }
            public void Dispose() { }
            public void Write(string text) =>
                DataReceived?.Invoke(_reject ? "{\"err\":\"bad_json\"}\n" : "{\"ok\":true}\n");
        }

        private sealed class Device : IDfuConnection
        {
            public string InterfaceName => null;
            public int Writes;
            public bool FailWrite;
            private byte _state = 2;
            public void ControlOut(byte request, ushort value, byte[] data)
            {
                if (value == 2 && data.Length > 0) Writes++;
                _state = (byte)(data.Length == 0 ? 7 : 5);
            }
            public byte[] ControlIn(byte request, ushort value, int length)
            {
                if (_state == 7 || (FailWrite && Writes > 0)) throw new Win32Exception(31);
                return new byte[] { 0, 0, 0, 0, _state, 0 };
            }
            public void Dispose() { }
        }

        private sealed class ReleaseSource : HttpMessageHandler
        {
            public string Version = "0.6.4";
            public bool Offline;
            public bool Revalidated = true;
            public int Checks;
            public TaskCompletionSource<bool> Wait;
            protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
            {
                if (request.RequestUri.AbsolutePath.EndsWith(".bin"))
                    return new HttpResponseMessage { Content = new ByteArrayContent(new byte[] { 0, 0, 8, 36, 1, 0, 0, 8 }) };
                Checks++;
                Revalidated &= request.Headers.CacheControl?.NoCache == true;
                if (Wait != null) await Wait.Task;
                if (Offline) return new HttpResponseMessage(HttpStatusCode.ServiceUnavailable);
                return new HttpResponseMessage { Content = new StringContent("{\"version\":\"" + Version + "\",\"size\":8}") };
            }
        }
    }
}
