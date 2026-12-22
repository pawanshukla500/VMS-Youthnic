// The slice of Windows Media Foundation the station uses: list cameras, read
// frames as NV12, write H.264 into a fragmented MP4. COM vtable order matters;
// unused slots are placeholders.
using System;
using System.Runtime.InteropServices;

namespace Pvms.Station.Media
{
    internal static class Mf
    {
        public const uint FirstVideoStream = 0xFFFFFFFC;
        public const uint FlagError = 0x1;
        public const uint FlagEndOfStream = 0x2;
        public const uint FlagMediaTypeChanged = 0x20;

        public static readonly Guid DevSourceType = new Guid("c60ac5fe-252a-478f-a0ef-bc8fa5f7cad3");
        public static readonly Guid DevSourceTypeVideo = new Guid("8ac3587a-4ae7-42d8-99e0-0a6013eef90f");
        public static readonly Guid DevSourceFriendlyName = new Guid("60d0e559-52f8-4fa2-bbce-acdb34a8ec01");
        public static readonly Guid ReaderAdvancedVideoProcessing = new Guid("0f81da2c-b537-4672-a8b2-a681b17307a3");
        public static readonly Guid EnableHardwareTransforms = new Guid("a634a91c-822b-41b9-a494-4de4643612b0");
        public static readonly Guid TranscodeContainerType = new Guid("150ff23f-4abc-478b-ac4f-e1916fba1cca");
        public static readonly Guid ContainerFragmentedMp4 = new Guid("9ba876f1-419f-4b77-a1e0-35959d9d4004");
        public static readonly Guid MajorType = new Guid("48eba18e-f8c9-4687-bf11-0a74c9f96a8f");
        public static readonly Guid Subtype = new Guid("f7e34c9a-42e8-4714-b74b-cb29d72c35e5");
        public static readonly Guid Video = new Guid("73646976-0000-0010-8000-00aa00389b71");
        public static readonly Guid H264 = new Guid("34363248-0000-0010-8000-00aa00389b71");
        public static readonly Guid Nv12 = new Guid("3231564e-0000-0010-8000-00aa00389b71");
        public static readonly Guid AvgBitrate = new Guid("20332624-fb0d-4d9e-bd0d-cbf6786c102e");
        public static readonly Guid InterlaceMode = new Guid("e2724bb8-e676-4806-b4b2-a8d6efb44ccd");
        public static readonly Guid FrameSize = new Guid("1652c33d-d6b2-4012-b834-72030849a37d");
        public static readonly Guid FrameRate = new Guid("c459a2e8-3d2c-4e44-b132-fee5156c7bb0");
        public static readonly Guid PixelAspect = new Guid("c6376a1e-8d0a-4027-be45-6d9a0ad39bb6");
        public static readonly Guid Mpeg2Profile = new Guid("ad76a80b-2d5c-4e0b-b375-64e520137036");
        public static readonly Guid DefaultStride = new Guid("644b4e48-1e02-4516-b0eb-c01ca9d49ac6");
        public static readonly Guid MaxKeyframeSpacing = new Guid("c16eb52b-73a1-476f-8d62-839d6a020652");
        public static readonly Guid IidMediaType = new Guid("44ae0fa8-ea31-4109-8d2e-4cae4997c555");
        public static readonly Guid IidMediaSource = new Guid("279a808d-aec7-40c8-9c6b-a6b492c78a66");

        [DllImport("mfplat.dll", PreserveSig = false)] public static extern void MFStartup(int version, int flags);
        [DllImport("mfplat.dll", PreserveSig = false)] public static extern void MFCreateAttributes(out IMFAttributes attributes, int initialSize);
        [DllImport("mfplat.dll", PreserveSig = false)] public static extern void MFCreateMediaType(out IMFAttributes mediaType);
        [DllImport("mfplat.dll", PreserveSig = false)] public static extern void MFCreateSample(out IMFSample sample);
        [DllImport("mfplat.dll", PreserveSig = false)] public static extern void MFCreateMemoryBuffer(int maxLength, out IMFMediaBuffer buffer);
        [DllImport("mf.dll", PreserveSig = false)] public static extern void MFEnumDeviceSources(IMFAttributes attributes, out IntPtr activates, out int count);
        [DllImport("mfreadwrite.dll", PreserveSig = false)]
        public static extern void MFCreateSourceReaderFromMediaSource(IntPtr source, IMFAttributes attributes, out IMFSourceReader reader);
        [DllImport("mfreadwrite.dll", PreserveSig = false, CharSet = CharSet.Unicode)]
        public static extern void MFCreateSinkWriterFromURL([MarshalAs(UnmanagedType.LPWStr)] string url, IntPtr byteStream, IMFAttributes attributes, out IMFSinkWriter writer);

        public static readonly Guid CategoryVideoEncoder = new Guid("f79eac7d-e545-4387-bdee-d647d7bde42a");
        public static readonly Guid HardwareUrl = new Guid("2fb866ac-b078-4942-ab6c-003d05cda674");

        [StructLayout(LayoutKind.Sequential)]
        public struct TypeInfo
        {
            public Guid Major;
            public Guid Subtype;
        }

        [DllImport("mfplat.dll")]
        private static extern int MFTEnumEx(Guid category, uint flags, IntPtr inputType, ref TypeInfo outputType, out IntPtr activates, out int count);

        private static bool? hardwareEncoder;

        /// <summary>True when this PC has a hardware H.264 encoder.</summary>
        public static bool HasHardwareH264()
        {
            lock (StartGate)
            {
                if (hardwareEncoder.HasValue) return hardwareEncoder.Value;
                hardwareEncoder = false;
                try
                {
                    var output = new TypeInfo { Major = Video, Subtype = H264 };
                    IntPtr array;
                    int count;
                    // Hardware only, best first.
                    if (MFTEnumEx(CategoryVideoEncoder, 0x04 | 0x40, IntPtr.Zero, ref output, out array, out count) == 0)
                    {
                        for (int i = 0; i < count; i++) Marshal.Release(Marshal.ReadIntPtr(array, i * IntPtr.Size));
                        if (array != IntPtr.Zero) Marshal.FreeCoTaskMem(array);
                        hardwareEncoder = count > 0;
                    }
                }
                catch (DllNotFoundException) { }
                catch (EntryPointNotFoundException) { }
                return hardwareEncoder.Value;
            }
        }

        /// <summary>Whether the sink writer really put a hardware encoder on the stream.</summary>
        public static bool UsesHardware(IMFSinkWriter writer, int stream)
        {
            var extended = writer as IMFSinkWriterEx;
            if (extended == null) return false;
            for (int index = 0; index < 8; index++)
            {
                Guid category;
                IntPtr pointer;
                if (extended.GetTransformForStream(stream, index, out category, out pointer) != 0) return false;
                if (pointer == IntPtr.Zero) continue;
                var transform = (IMFTransform)Marshal.GetObjectForIUnknown(pointer);
                Marshal.Release(pointer);
                try
                {
                    IMFAttributes attributes;
                    if (category != CategoryVideoEncoder || transform.GetAttributes(out attributes) != 0) continue;
                    Guid key = HardwareUrl;
                    string url;
                    int length;
                    bool hardware = attributes.GetAllocatedString(ref key, out url, out length) == 0;
                    Release(attributes);
                    return hardware;
                }
                finally { Release(transform); }
            }
            return false;
        }

        private static readonly object StartGate = new object();
        private static bool started;

        public static void Startup()
        {
            lock (StartGate)
            {
                if (started) return;
                MFStartup(0x00020070, 0);
                started = true;
            }
        }

        /// <summary>The IMFMediaType pointer of a type created here (release after use).</summary>
        public static IntPtr AsMediaType(IMFAttributes attributes)
        {
            IntPtr unknown = Marshal.GetIUnknownForObject(attributes);
            try
            {
                Guid iid = IidMediaType;
                IntPtr result;
                Marshal.ThrowExceptionForHR(Marshal.QueryInterface(unknown, ref iid, out result));
                return result;
            }
            finally { Marshal.Release(unknown); }
        }

        public static void Set(IMFAttributes attributes, Guid key, Guid value) { attributes.SetGUID(ref key, ref value); }
        public static void Set(IMFAttributes attributes, Guid key, int value) { attributes.SetUINT32(ref key, value); }
        public static void SetPair(IMFAttributes attributes, Guid key, int high, int low)
        {
            attributes.SetUINT64(ref key, ((long)high << 32) | (uint)low);
        }

        public static void Release(object comObject)
        {
            if (comObject != null && Marshal.IsComObject(comObject)) Marshal.ReleaseComObject(comObject);
        }
    }

    [ComImport, Guid("2cd2d921-c447-44a7-a13c-4adabfc247e3"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMFAttributes
    {
        void GetItem(); void GetItemType(); void CompareItem(); void Compare();
        [PreserveSig] int GetUINT32(ref Guid key, out int value);
        [PreserveSig] int GetUINT64(ref Guid key, out long value);
        void GetDouble();
        [PreserveSig] int GetGUID(ref Guid key, out Guid value);
        void GetStringLength(); void GetString();
        [PreserveSig] int GetAllocatedString(ref Guid key, [MarshalAs(UnmanagedType.LPWStr)] out string value, out int length);
        void GetBlobSize(); void GetBlob(); void GetAllocatedBlob(); void GetUnknown(); void SetItem(); void DeleteItem(); void DeleteAllItems();
        void SetUINT32(ref Guid key, int value);
        void SetUINT64(ref Guid key, long value);
        void SetDouble();
        void SetGUID(ref Guid key, ref Guid value);
        void SetString(); void SetBlob(); void SetUnknown(); void LockStore(); void UnlockStore(); void GetCount(); void GetItemByIndex(); void CopyAllItems();
    }

    [ComImport, Guid("7FEE9E9A-4A89-47a6-899C-B6A53A70FB67"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMFActivate
    {
        void GetItem(); void GetItemType(); void CompareItem(); void Compare(); void GetUINT32(); void GetUINT64(); void GetDouble(); void GetGUID();
        void GetStringLength(); void GetString();
        [PreserveSig] int GetAllocatedString(ref Guid key, [MarshalAs(UnmanagedType.LPWStr)] out string value, out int length);
        void GetBlobSize(); void GetBlob(); void GetAllocatedBlob(); void GetUnknown(); void SetItem(); void DeleteItem(); void DeleteAllItems();
        void SetUINT32(); void SetUINT64(); void SetDouble(); void SetGUID(); void SetString(); void SetBlob(); void SetUnknown();
        void LockStore(); void UnlockStore(); void GetCount(); void GetItemByIndex(); void CopyAllItems();
        [PreserveSig] int ActivateObject(ref Guid iid, out IntPtr result);
        [PreserveSig] int ShutdownObject();
        void DetachObject();
    }

    [ComImport, Guid("c40a00f2-b93a-4d80-ae8c-5a1c634f58e4"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMFSample
    {
        void GetItem(); void GetItemType(); void CompareItem(); void Compare(); void GetUINT32(); void GetUINT64(); void GetDouble(); void GetGUID();
        void GetStringLength(); void GetString(); void GetAllocatedString(); void GetBlobSize(); void GetBlob(); void GetAllocatedBlob();
        void GetUnknown(); void SetItem(); void DeleteItem(); void DeleteAllItems(); void SetUINT32(); void SetUINT64(); void SetDouble();
        void SetGUID(); void SetString(); void SetBlob(); void SetUnknown(); void LockStore(); void UnlockStore(); void GetCount();
        void GetItemByIndex(); void CopyAllItems();
        void GetSampleFlags(); void SetSampleFlags();
        void GetSampleTime(out long time);
        void SetSampleTime(long time);
        void GetSampleDuration(out long duration);
        void SetSampleDuration(long duration);
        void GetBufferCount(); void GetBufferByIndex();
        void ConvertToContiguousBuffer(out IMFMediaBuffer buffer);
        void AddBuffer(IMFMediaBuffer buffer);
        void RemoveBufferByIndex(); void RemoveAllBuffers(); void GetTotalLength(); void CopyToBuffer();
    }

    [ComImport, Guid("045FA593-8799-42b8-BC8D-8968C6453507"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMFMediaBuffer
    {
        void Lock(out IntPtr buffer, out int maxLength, out int currentLength);
        void Unlock();
        void GetCurrentLength(out int length);
        void SetCurrentLength(int length);
        void GetMaxLength(out int length);
    }

    [ComImport, Guid("70ae66f2-c809-4e4f-8915-bdcb406b7993"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMFSourceReader
    {
        void GetStreamSelection(); void SetStreamSelection();
        [PreserveSig] int GetNativeMediaType(uint stream, int typeIndex, out IMFAttributes mediaType);
        [PreserveSig] int GetCurrentMediaType(uint stream, out IMFAttributes mediaType);
        [PreserveSig] int SetCurrentMediaType(uint stream, IntPtr reserved, IntPtr mediaType);
        void SetCurrentPosition();
        [PreserveSig] int ReadSample(uint stream, int controlFlags, out uint actualStream, out uint flags, out long timestamp, out IMFSample sample);
        [PreserveSig] int Flush(uint stream);
        void GetServiceForStream(); void GetPresentationAttribute();
    }

    [ComImport, Guid("3137f1cd-fe5e-4805-a5d8-fb477448cb3d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMFSinkWriter
    {
        void AddStream(IntPtr mediaType, out int streamIndex);
        void SetInputMediaType(int streamIndex, IntPtr mediaType, IMFAttributes encodingParameters);
        void BeginWriting();
        void WriteSample(int streamIndex, IMFSample sample);
        void SendStreamTick(); void PlaceMarker(); void NotifyEndOfSegment(); void Flush();
        void DoFinalize();
        void GetServiceForStream(); void GetStatistics();
    }

    // IMFSinkWriter's methods come first in the table, then the one used here.
    [ComImport, Guid("588d72ab-5bc1-496a-8714-b70617141b25"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMFSinkWriterEx
    {
        void AddStream(); void SetInputMediaType(); void BeginWriting(); void WriteSample(); void SendStreamTick(); void PlaceMarker();
        void NotifyEndOfSegment(); void Flush(); void DoFinalize(); void GetServiceForStream(); void GetStatistics();
        [PreserveSig] int GetTransformForStream(int stream, int transformIndex, out Guid category, out IntPtr transform);
    }

    [ComImport, Guid("bf94c121-5b05-4e6f-8000-ba598961414d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMFTransform
    {
        void GetStreamLimits(); void GetStreamCount(); void GetStreamIDs(); void GetInputStreamInfo(); void GetOutputStreamInfo();
        [PreserveSig] int GetAttributes(out IMFAttributes attributes);
    }
}
