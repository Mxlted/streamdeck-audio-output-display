/**
 * Long-running PowerShell payload that registers an IMMNotificationClient
 * with the Windows Core Audio MMDeviceEnumerator and writes one line to
 * stdout per change event. The Node parent reads those lines and triggers
 * a refresh — no polling required.
 *
 * Output protocol (tab-delimited, one line per event):
 *   READY                                    after registration succeeds
 *   DEFAULT<TAB>flow<TAB>role<TAB>deviceId   default endpoint changed
 *   ADDED<TAB>deviceId                       device added
 *   REMOVED<TAB>deviceId                     device removed
 *   STATE<TAB>deviceId<TAB>newState          device state changed
 *   NAME<TAB>deviceId                        endpoint friendly name changed
 *   RESULT<TAB>id<TAB>OK|ERR<TAB>base64      command response
 *   ERR<TAB>reason                           fatal startup error
 *
 * The script accepts GET_DEFAULT_RENDER<TAB>id and STOP on stdin. Closing
 * stdin also shuts it down cleanly and unregisters the callback.
 */

import { CORE_AUDIO_CSHARP } from "./core-audio.js";

export const POWERSHELL_WATCHER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
try {
    Add-Type -Language CSharp -TypeDefinition @'
${CORE_AUDIO_CSHARP}
namespace DefaultAudioPlugin {
    using System.Text;

    public class NotificationClient : IMMNotificationClient {
        // System.Console.Out is shared and not guaranteed thread-safe under
        // arbitrary concurrent COM callbacks, so serialize.
        private static readonly object _lock = new object();

        public static void Emit(string line) {
            lock (_lock) {
                Console.Out.WriteLine(line);
                Console.Out.Flush();
            }
        }

        public int OnDeviceStateChanged(string deviceId, uint newState) {
            try { Emit("STATE\t" + (deviceId ?? "") + "\t" + newState); } catch { }
            return 0;
        }
        public int OnDeviceAdded(string deviceId) {
            try { Emit("ADDED\t" + (deviceId ?? "")); } catch { }
            return 0;
        }
        public int OnDeviceRemoved(string deviceId) {
            try { Emit("REMOVED\t" + (deviceId ?? "")); } catch { }
            return 0;
        }
        public int OnDefaultDeviceChanged(int flow, int role, string defaultDeviceId) {
            try { Emit("DEFAULT\t" + flow + "\t" + role + "\t" + (defaultDeviceId ?? "")); } catch { }
            return 0;
        }
        public int OnPropertyValueChanged(string deviceId, PROPERTYKEY key) {
            if (key.pid == CoreAudio.FriendlyNameKey.pid && key.fmtid == CoreAudio.FriendlyNameKey.fmtid) {
                try { Emit("NAME\t" + (deviceId ?? "")); } catch { }
            }
            return 0;
        }
    }

    public static class Watcher {
        static string Encode(string value) {
            return Convert.ToBase64String(Encoding.UTF8.GetBytes(value ?? ""));
        }

        public static void Run() {
            IMMDeviceEnumerator e = CoreAudio.OpenEnumerator();
            NotificationClient client = new NotificationClient();

            int hr = e.RegisterEndpointNotificationCallback(client);
            if (hr != 0) {
                try { Marshal.ReleaseComObject(e); } catch { }
                throw new Exception("RegisterEndpointNotificationCallback hr=0x" + hr.ToString("X8"));
            }

            try {
                NotificationClient.Emit("READY");

                // Handle parent commands until stdin closes or STOP is sent.
                string line;
                while ((line = Console.In.ReadLine()) != null) {
                    if (line == "STOP") break;
                    string[] parts = line.Split(new char[] { '\t' }, 3);
                    if (parts.Length >= 2 && parts[0] == "GET_DEFAULT_RENDER") {
                        string requestId = parts[1];
                        try {
                            string name = CoreAudio.DefaultRenderName(e);
                            NotificationClient.Emit(
                                "RESULT\t" + requestId + "\tOK\t" + Encode(name));
                        } catch (Exception ex) {
                            NotificationClient.Emit(
                                "RESULT\t" + requestId + "\tERR\t" + Encode(ex.Message));
                        }
                    }
                }
            } finally {
                try { e.UnregisterEndpointNotificationCallback(client); } catch { }
                try { Marshal.ReleaseComObject(e); } catch { }
            }
        }
    }
}
'@ -ReferencedAssemblies 'System.Core'

    [DefaultAudioPlugin.Watcher]::Run()
} catch {
    $TAB = [char]9
    Write-Output ("ERR" + $TAB + $_.Exception.Message)
}
`;
