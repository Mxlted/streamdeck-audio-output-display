/** Shared Core Audio declarations compiled into each PowerShell helper. */
export const CORE_AUDIO_CSHARP = String.raw`
using System;
using System.Runtime.InteropServices;

namespace DefaultAudioPlugin {
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    public class MMDeviceEnumeratorComObject { }

    [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"),
     InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IMMDeviceEnumerator {
        [PreserveSig] int EnumAudioEndpoints(int flow, int stateMask, out IMMDeviceCollection devices);
        [PreserveSig] int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice device);
        [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice device);
        [PreserveSig] int RegisterEndpointNotificationCallback(IMMNotificationClient client);
        [PreserveSig] int UnregisterEndpointNotificationCallback(IMMNotificationClient client);
    }

    [Guid("7991EEC9-7E89-4D85-8390-6C703CEC60C0"),
     InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IMMNotificationClient {
        [PreserveSig] int OnDeviceStateChanged([MarshalAs(UnmanagedType.LPWStr)] string id, uint state);
        [PreserveSig] int OnDeviceAdded([MarshalAs(UnmanagedType.LPWStr)] string id);
        [PreserveSig] int OnDeviceRemoved([MarshalAs(UnmanagedType.LPWStr)] string id);
        [PreserveSig] int OnDefaultDeviceChanged(int flow, int role, [MarshalAs(UnmanagedType.LPWStr)] string id);
        [PreserveSig] int OnPropertyValueChanged([MarshalAs(UnmanagedType.LPWStr)] string id, PROPERTYKEY key);
    }

    [Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"),
     InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IMMDeviceCollection {
        [PreserveSig] int GetCount(out uint count);
        [PreserveSig] int Item(uint index, out IMMDevice device);
    }

    [Guid("D666063F-1587-4E43-81F1-B948E807363F"),
     InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IMMDevice {
        [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr parameters, out IntPtr result);
        [PreserveSig] int OpenPropertyStore(int access, out IPropertyStore properties);
        [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
        [PreserveSig] int GetState(out int state);
    }

    [Guid("1BE09788-6894-4089-8586-9A2A6C265AC5"),
     InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IMMEndpoint {
        [PreserveSig] int GetDataFlow(out int flow);
    }

    [Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"),
     InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IPropertyStore {
        [PreserveSig] int GetCount(out uint count);
        [PreserveSig] int GetAt(uint index, out PROPERTYKEY key);
        [PreserveSig] int GetValue(ref PROPERTYKEY key, out PROPVARIANT value);
    }

    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    public struct PROPERTYKEY {
        public Guid fmtid;
        public int pid;
    }

    // Reserve the full native union, including its largest 64-bit member.
    [StructLayout(LayoutKind.Explicit, Size = 24)]
    public struct PROPVARIANT {
        [FieldOffset(0)] public ushort vt;
        [FieldOffset(8)] public IntPtr pwszVal;
    }

    public static class CoreAudio {
        public static readonly PROPERTYKEY FriendlyNameKey = new PROPERTYKEY {
            fmtid = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), pid = 14
        };

        [DllImport("ole32.dll")]
        static extern int PropVariantClear(ref PROPVARIANT value);

        public static IMMDeviceEnumerator OpenEnumerator() {
            return (IMMDeviceEnumerator)(object)new MMDeviceEnumeratorComObject();
        }

        public static string FriendlyName(IMMDevice device) {
            IPropertyStore store = null;
            PROPVARIANT value = new PROPVARIANT();
            try {
                Marshal.ThrowExceptionForHR(device.OpenPropertyStore(0, out store));
                PROPERTYKEY key = FriendlyNameKey;
                Marshal.ThrowExceptionForHR(store.GetValue(ref key, out value));
                string name = value.vt == 31 ? Marshal.PtrToStringUni(value.pwszVal) : null;
                if (String.IsNullOrWhiteSpace(name)) throw new InvalidOperationException("Empty device name");
                return name;
            } finally {
                PropVariantClear(ref value);
                if (store != null) Marshal.ReleaseComObject(store);
            }
        }

        static string DefaultRenderName(IMMDeviceEnumerator enumerator, int role) {
            IMMDevice device = null;
            try {
                Marshal.ThrowExceptionForHR(enumerator.GetDefaultAudioEndpoint(0, role, out device));
                return FriendlyName(device);
            } finally {
                if (device != null) Marshal.ReleaseComObject(device);
            }
        }

        public static string DefaultRenderName(IMMDeviceEnumerator enumerator) {
            try { return DefaultRenderName(enumerator, 0); }
            catch { return DefaultRenderName(enumerator, 1); }
        }

        public static string DefaultRenderName() {
            IMMDeviceEnumerator enumerator = OpenEnumerator();
            try { return DefaultRenderName(enumerator); }
            finally { Marshal.ReleaseComObject(enumerator); }
        }
    }
}
`;
