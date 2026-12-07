import { CORE_AUDIO_CSHARP } from "./core-audio.js";

export const POWERSHELL_SET_DEFAULT_SCRIPT = String.raw`
param(
    [ValidateSet('List', 'Set')]
    [string]$Mode = 'Set',

    [Parameter(Mandatory=$true)]
    [ValidateSet('render', 'capture')]
    [string]$Flow,

    [string]$TargetName = '',
    [string]$FallbackId = '',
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

        public static Endpoint SetDefault(string flowName, string targetName, string savedId, string scope) {
            int flow = flowName == "capture" ? 1 : 0;
            IMMDeviceEnumerator enumerator = CoreAudio.OpenEnumerator();
            IPolicyConfig policy = null;
            try {
                Endpoint endpoint = FindById(enumerator, flow, savedId);
                if (endpoint == null) {
                    endpoint = ResolveEndpoint(EnumerateActiveEndpoints(enumerator, flow), targetName, savedId);
                }
                ApplyRoles(endpoint.Id, scope, role => DefaultId(enumerator, flow, role), (id, role) => {
                    if (policy == null) policy = (IPolicyConfig)(object)new PolicyConfigClient();
                    Marshal.ThrowExceptionForHR(policy.SetDefaultEndpoint(id, role));
                });
                return endpoint;
            } finally {
                if (policy != null) Marshal.ReleaseComObject(policy);
                Marshal.ReleaseComObject(enumerator);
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

        internal static void ApplyRoles(string id, string scope, Func<int, string> get, Action<string, int> set) {
            int[] roles = scope == "communications" ? new int[] { 2 } :
                          scope == "standard" ? new int[] { 0, 1 } : new int[] { 0, 1, 2 };
            string[] previous = new string[3];
            foreach (int role in roles) previous[role] = get(role);
            List<int> changed = new List<int>();
            try {
                foreach (int role in roles) {
                    if (SameId(previous[role], id)) continue;
                    set(id, role);
                    changed.Add(role);
                }
            } catch (Exception failure) {
                List<int> unrestored = new List<int>();
                changed.Reverse();
                foreach (int role in changed) {
                    try {
                        if (!SameId(get(role), id)) continue;
                        if (previous[role] == null) unrestored.Add(role);
                        else set(previous[role], role);
                    } catch { unrestored.Add(role); }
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
        $payload = @([DefaultAudioPlugin.Setter]::ListDevices($Flow) |
            ForEach-Object { [pscustomobject]@{ id = $_.Id; name = $_.Name; defaultRoles = $_.DefaultRoles.ToArray() } })
    } else {
        $result = [DefaultAudioPlugin.Setter]::SetDefault($Flow, $TargetName, $FallbackId, $RoleScope)
        $payload = @{ deviceId = $result.Id; name = $result.Name; matchedBy = $result.MatchedBy }
    }
    Write-Output ("OK" + $TAB + (ConvertTo-Json -Compress -Depth 3 -InputObject $payload))
} catch {
    Write-Output ("ERR" + [char]9 + $_.Exception.Message)
}
`;
