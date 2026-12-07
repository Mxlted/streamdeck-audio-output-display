import { CORE_AUDIO_CSHARP } from "./core-audio.js";

export const POWERSHELL_SET_DEFAULT_SCRIPT = String.raw`
param(
    [ValidateSet('List', 'Set')]
    [string]$Mode = 'Set',

    [Parameter(Mandatory=$true)]
    [ValidateSet('render', 'capture', 'both')]
    [string]$Flow,

    [string]$TargetName = '',
    [string]$FallbackId = '',
    [string]$InputName = '',
    [string]$InputId = '',
    [string]$OtherOutputName = '',
    [string]$OtherOutputId = '',
    [string]$OtherInputName = '',
    [string]$OtherInputId = '',
    [ValidateSet('all', 'standard', 'communications')]
    [string]$RoleScope = 'all'
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
try {
    Add-Type -Language CSharp -TypeDefinition @'
${CORE_AUDIO_CSHARP}
namespace DefaultAudioPlugin {
    using System.Collections.Generic;
    using System.Text.RegularExpressions;

    [ComImport, Guid("870AF99C-171D-4F9E-AF0D-E63DF40C2BC9")]
    public class PolicyConfigClient { }

    [Guid("F8679F50-850A-41CF-9C72-430F290290C8"),
     InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IPolicyConfig {
        int GetMixFormat([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, IntPtr ppFormat);
        int GetDeviceFormat([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int bDefault, IntPtr ppFormat);
        int ResetDeviceFormat([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName);
        int SetDeviceFormat([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, IntPtr pEndpointFormat, IntPtr pMixFormat);
        int GetProcessingPeriod([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int bDefault, IntPtr pmftDefaultPeriod, IntPtr pmftMinimumPeriod);
        int SetProcessingPeriod([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, IntPtr pmftPeriod);
        int GetShareMode([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, IntPtr pMode);
        int SetShareMode([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, IntPtr mode);
        int GetPropertyValue([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, ref PROPERTYKEY key, out PROPVARIANT pv);
        int SetPropertyValue([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, ref PROPERTYKEY key, ref PROPVARIANT pv);
        [PreserveSig] int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int role);
        int SetEndpointVisibility([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int bVisible);
    }

    public class Endpoint {
        public string Id;
        public string Name;
        public string MatchedBy;
        public List<int> DefaultRoles = new List<int>();
    }

    public static class Setter {
        const int DEVICE_STATE_ACTIVE = 1;
        const int E_NOTFOUND = unchecked((int)0x80070490);

        public static Endpoint[] SetDefaults(string group, string targetName, string savedId,
                                             string inputName, string inputId, string scope,
                                             string otherOutputName, string otherOutputId,
                                             string otherInputName, string otherInputId) {
            IMMDeviceEnumerator enumerator = CoreAudio.OpenEnumerator();
            IPolicyConfig policy = null;
            try {
                // Resolve every requested endpoint before writing any Windows defaults.
                Endpoint[] targets = new Endpoint[2];
                Endpoint[] other = new Endpoint[2];
                int firstFlow = group == "capture" ? 1 : 0;
                targets[firstFlow] = FindTarget(enumerator, firstFlow, targetName, savedId);
                if (group == "both") {
                    targets[1] = FindTarget(enumerator, 1, inputName, inputId);
                    if (scope != "all") {
                        if (!String.IsNullOrWhiteSpace(otherOutputName) || !String.IsNullOrWhiteSpace(otherOutputId))
                            other[0] = FindTarget(enumerator, 0, otherOutputName, otherOutputId);
                        if (!String.IsNullOrWhiteSpace(otherInputName) || !String.IsNullOrWhiteSpace(otherInputId))
                            other[1] = FindTarget(enumerator, 1, otherInputName, otherInputId);
                    }
                }
                Func<int, int, string> get = (flow, role) => DefaultId(enumerator, flow, role);
                ApplyRoles(targets, scope, get, (flow, role, id) => {
                    if (policy == null) policy = (IPolicyConfig)(object)new PolicyConfigClient();
                    Marshal.ThrowExceptionForHR(policy.SetDefaultEndpoint(id, role));
                }, other);
                var resolved = new List<Endpoint>(targets);
                foreach (Endpoint endpoint in other) {
                    if (endpoint != null) resolved.Add(endpoint);
                }
                return resolved.ToArray();
            } finally {
                if (policy != null) Marshal.ReleaseComObject(policy);
                Marshal.ReleaseComObject(enumerator);
            }
        }

        static Endpoint FindTarget(IMMDeviceEnumerator enumerator, int flow, string name, string id) {
            try {
                return FindById(enumerator, flow, id) ??
                    ResolveEndpoint(EnumerateActiveEndpoints(enumerator, flow), name, id);
            } catch (Exception e) {
                throw new Exception((flow == 0 ? "Output: " : "Input: ") + e.Message, e);
            }
        }

        static Endpoint FindById(IMMDeviceEnumerator enumerator, int flow, string id) {
            if (String.IsNullOrWhiteSpace(id)) return null;
            IMMDevice device = null;
            try {
                if (enumerator.GetDevice(id, out device) < 0 || device == null) return null;
                int state, deviceFlow;
                if (device.GetState(out state) < 0 || state != DEVICE_STATE_ACTIVE ||
                    ((IMMEndpoint)device).GetDataFlow(out deviceFlow) < 0 || deviceFlow != flow) return null;
                return new Endpoint { Id = id, Name = CoreAudio.FriendlyName(device), MatchedBy = "endpoint-id" };
            } finally {
                if (device != null) Marshal.ReleaseComObject(device);
            }
        }

        public static Endpoint[] ListDevices(string flowName) {
            int flow = flowName == "capture" ? 1 : 0;
            IMMDeviceEnumerator enumerator = CoreAudio.OpenEnumerator();
            try {
                List<Endpoint> endpoints = EnumerateActiveEndpoints(enumerator, flow);
                for (int role = 0; role < 3; role++) {
                    string id;
                    try { id = DefaultId(enumerator, flow, role); }
                    catch (COMException) { continue; }
                    foreach (Endpoint endpoint in endpoints) {
                        if (SameId(id, endpoint.Id)) endpoint.DefaultRoles.Add(role);
                    }
                }
                return endpoints.ToArray();
            } finally {
                Marshal.ReleaseComObject(enumerator);
            }
        }

        static string DefaultId(IMMDeviceEnumerator enumerator, int flow, int role) {
            IMMDevice device = null;
            try {
                int hr = enumerator.GetDefaultAudioEndpoint(flow, role, out device);
                if (hr == E_NOTFOUND) return null;
                Marshal.ThrowExceptionForHR(hr);
                string id;
                Marshal.ThrowExceptionForHR(device.GetId(out id));
                return id;
            } finally {
                if (device != null) Marshal.ReleaseComObject(device);
            }
        }

        static List<Endpoint> EnumerateActiveEndpoints(IMMDeviceEnumerator enumerator, int flow) {
            IMMDeviceCollection collection = null;
            List<Endpoint> endpoints = new List<Endpoint>();
            try {
                int hr = enumerator.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE, out collection);
                if (hr != 0) throw new Exception("EnumAudioEndpoints hr=0x" + hr.ToString("X8"));

                uint count;
                hr = collection.GetCount(out count);
                if (hr != 0) throw new Exception("GetCount hr=0x" + hr.ToString("X8"));

                for (uint i = 0; i < count; i++) {
                    IMMDevice device = null;
                    try {
                        hr = collection.Item(i, out device);
                        if (hr != 0 || device == null) continue;

                        string id;
                        hr = device.GetId(out id);
                        if (hr != 0 || String.IsNullOrWhiteSpace(id)) continue;

                        endpoints.Add(new Endpoint { Id = id, Name = CoreAudio.FriendlyName(device) });
                    } catch (COMException) {
                        // Devices can unplug while the collection is being read.
                    } catch (InvalidOperationException) {
                        // Skip endpoints without a usable friendly name.
                    } finally {
                        if (device != null) Marshal.ReleaseComObject(device);
                    }
                }
            } finally {
                if (collection != null) Marshal.ReleaseComObject(collection);
            }
            return endpoints;
        }

        static Endpoint ResolveEndpoint(List<Endpoint> endpoints, string targetName, string fallbackId) {
            targetName = (targetName ?? "").Trim();
            fallbackId = (fallbackId ?? "").Trim();

            if (endpoints.Count == 0) throw new Exception("No active devices found");
            // Recheck the ID in case the endpoint reappeared during enumeration.
            foreach (Endpoint endpoint in endpoints) {
                if (SameId(endpoint.Id, fallbackId)) {
                    endpoint.MatchedBy = "endpoint-id";
                    return endpoint;
                }
            }

            Endpoint best = null;
            int bestScore = 0;
            int bestCount = 0;
            if (!String.IsNullOrWhiteSpace(targetName)) {
                foreach (Endpoint endpoint in endpoints) {
                    int score = MatchScore(endpoint.Name, targetName);
                    if (score <= 0) continue;

                    if (score > bestScore) {
                        best = endpoint;
                        bestScore = score;
                        bestCount = 1;
                    } else if (score == bestScore) {
                        bestCount++;
                    }
                }
            }

            if (best != null) {
                if (bestCount > 1) {
                    throw new Exception(
                        "More than one active endpoint matches \"" + targetName +
                        "\". Open the property inspector and select the device again."
                    );
                }
                best.MatchedBy = MatchLabel(bestScore);
                return best;
            }

            string needle = String.IsNullOrWhiteSpace(targetName) ? fallbackId : targetName;
            throw new Exception("No active endpoint matched \"" + needle + "\". Active endpoints: " + JoinEndpointNames(endpoints));
        }

        static int MatchScore(string candidate, string target) {
            if (String.Equals(candidate, target, StringComparison.OrdinalIgnoreCase)) return 100;

            string normalizedCandidate = NormalizeName(candidate);
            string normalizedTarget = NormalizeName(target);
            if (String.IsNullOrWhiteSpace(normalizedCandidate) || String.IsNullOrWhiteSpace(normalizedTarget)) return 0;
            if (String.Equals(normalizedCandidate, normalizedTarget, StringComparison.OrdinalIgnoreCase)) return 90;
            return 0;
        }

        static string MatchLabel(int score) {
            if (score >= 100) return "exact-name";
            return "normalized-name";
        }

        static string NormalizeName(string value) {
            if (String.IsNullOrWhiteSpace(value)) return "";
            string normalized = value.Trim().ToLowerInvariant();
            normalized = Regex.Replace(normalized, @"^\d+\-\s*", "");
            normalized = normalized.Replace("(r)", "");
            normalized = normalized.Replace("(tm)", "");
            normalized = normalized.Replace("\u00AE", "");
            normalized = normalized.Replace("\u2122", "");
            normalized = Regex.Replace(normalized, @"\s+", " ");
            return normalized.Trim();
        }

        static string JoinEndpointNames(List<Endpoint> endpoints) {
            List<string> names = new List<string>();
            foreach (Endpoint endpoint in endpoints) {
                names.Add(endpoint.Name);
                if (names.Count >= 8) break;
            }
            return String.Join(", ", names.ToArray());
        }

        static bool SameId(string a, string b) {
            return String.Equals(a, b, StringComparison.OrdinalIgnoreCase);
        }

        class RoleChange {
            public int Flow, Role;
            public string Previous, Target;
        }

        internal static void ApplyRoles(Endpoint[] targets, string scope,
                                        Func<int, int, string> get, Action<int, int, string> set,
                                        Endpoint[] other = null) {
            List<RoleChange> changes = new List<RoleChange>();
            for (int flow = 0; flow < targets.Length; flow++) {
                for (int role = 0; role < 3; role++) {
                    bool primary = scope == "all" || scope == (role == 2 ? "communications" : "standard");
                    Endpoint endpoint = primary ? targets[flow] : (other == null ? null : other[flow]);
                    if (endpoint == null) continue;
                    string previous = get(flow, role);
                    if (!SameId(previous, endpoint.Id)) changes.Add(new RoleChange {
                        Flow = flow, Role = role, Previous = previous, Target = endpoint.Id
                    });
                }
            }
            int applied = 0;
            try {
                for (; applied < changes.Count; applied++) {
                    RoleChange change = changes[applied];
                    set(change.Flow, change.Role, change.Target);
                }
            } catch (Exception failure) {
                List<string> unrestored = new List<string>();
                for (int i = applied - 1; i >= 0; i--) {
                    RoleChange change = changes[i];
                    try {
                        if (!SameId(get(change.Flow, change.Role), change.Target)) continue;
                        if (change.Previous != null) {
                            set(change.Flow, change.Role, change.Previous);
                            continue;
                        }
                    } catch { /* Report roles that could not be restored below. */ }
                    unrestored.Add((change.Flow == 0 ? "output " : "input ") + change.Role);
                }
                if (unrestored.Count > 0) throw new Exception(failure.Message +
                    " (could not restore roles " + String.Join(", ", unrestored) + ")", failure);
                throw;
            }
        }
    }
}
'@ -ReferencedAssemblies 'System.Core'

    $TAB = [char]9
    if ($Mode -eq 'List') {
        $directions = if ($Flow -eq 'both') { 'render', 'capture' } else { $Flow }
        $payload = @(foreach ($direction in $directions) {
            foreach ($device in [DefaultAudioPlugin.Setter]::ListDevices($direction)) {
                @{ flow = $direction; id = $device.Id; name = $device.Name; defaultRoles = $device.DefaultRoles.ToArray() }
            }
        })
    } else {
        function SwitchResult($device) {
            @{ deviceId = $device.Id; name = $device.Name; matchedBy = $device.MatchedBy }
        }
        $targets = [DefaultAudioPlugin.Setter]::SetDefaults(
            $Flow, $TargetName, $FallbackId, $InputName, $InputId, $RoleScope,
            $OtherOutputName, $OtherOutputId, $OtherInputName, $OtherInputId)
        if ($Flow -eq 'both') {
            $payload = @(foreach ($device in $targets) { SwitchResult $device })
        } elseif ($Flow -eq 'capture') {
            $payload = SwitchResult $targets[1]
        } else {
            $payload = SwitchResult $targets[0]
        }
    }
    Write-Output ("OK" + $TAB + (ConvertTo-Json -Compress -Depth 3 -InputObject $payload))
} catch {
    Write-Output ("ERR" + [char]9 + $_.Exception.Message)
}
`;
