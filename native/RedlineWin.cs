// Redline trusted-side Windows primitives. Compiled on demand with the .NET Framework C# compiler that ships with Windows
// (C# 5 syntax only). Every command prints exactly one JSON object on stdout and exits 0 only when "ok" is true.
//
//   inspect <root> <rel> <maxBytes> [<contentOut>]
//   replace <root> <rel> <expectSha256|-> <expectFileId|-> <newContentFile> <preImageOut|-> [fault]
//   ac-create <name>              ac-delete <name>            ac-sid <name>
//   ac-run <name> <cwd> <stdoutFile> <stderrFile> <timeoutMs> <memoryMb> <maxProcesses> <envFile> <exe> [args...]
//
// File operations are handle based: every directory below the root is opened without following reparse points, held open
// without delete sharing for the whole operation, and checked against its final path, so it cannot be swapped underneath the
// operation. The target file must be a regular single-link file with no alternate data stream.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

namespace Redline
{
    sealed class Fail : Exception
    {
        public readonly string Code;
        public Fail(string code, string message) : base(message) { Code = code; }
    }

    [StructLayout(LayoutKind.Sequential)]
    struct BY_HANDLE_FILE_INFORMATION
    {
        public uint dwFileAttributes;
        public uint ctLo, ctHi, atLo, atHi, wtLo, wtHi;
        public uint dwVolumeSerialNumber;
        public uint nFileSizeHigh, nFileSizeLow;
        public uint nNumberOfLinks;
        public uint nFileIndexHigh, nFileIndexLow;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct SECURITY_CAPABILITIES { public IntPtr AppContainerSid; public IntPtr Capabilities; public uint CapabilityCount; public uint Reserved; }

    [StructLayout(LayoutKind.Sequential)]
    struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2;
        public IntPtr hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public uint dwProcessId, dwThreadId; }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_UI_RESTRICTIONS { public uint UIRestrictionsClass; }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
    {
        public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
    }

    static class K
    {
        public const uint FILE_LIST_DIRECTORY = 0x1, FILE_READ_ATTRIBUTES = 0x80, GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000;
        public const uint SHARE_READ = 1, SHARE_WRITE = 2, SHARE_DELETE = 4;
        public const uint CREATE_NEW = 1, CREATE_ALWAYS = 2, OPEN_EXISTING = 3;
        public const uint BACKUP_SEMANTICS = 0x02000000, OPEN_REPARSE_POINT = 0x00200000;
        public const uint ATTR_DIRECTORY = 0x10, ATTR_REPARSE = 0x400, ATTR_OFFLINE = 0x1000, ATTR_ENCRYPTED = 0x4000, ATTR_SPARSE = 0x200;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetFileInformationByHandle(SafeFileHandle h, out BY_HANDLE_FILE_INFORMATION info);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetFileInformationByHandleEx(SafeFileHandle h, int cls, IntPtr buf, uint size);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern uint GetFinalPathNameByHandleW(SafeFileHandle h, StringBuilder path, uint len, uint flags);

        [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
        public static extern int CreateAppContainerProfile(string name, string display, string desc, IntPtr caps, uint capCount, out IntPtr sid);
        [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
        public static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
        [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
        public static extern int DeleteAppContainerProfile(string name);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool ConvertSidToStringSidW(IntPtr sid, out IntPtr str);
        [DllImport("advapi32.dll")]
        public static extern IntPtr FreeSid(IntPtr sid);
        [DllImport("kernel32.dll")]
        public static extern IntPtr LocalFree(IntPtr p);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attr, IntPtr value, IntPtr size, IntPtr prev, IntPtr ret);
        [DllImport("kernel32.dll")]
        public static extern void DeleteProcThreadAttributeList(IntPtr list);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateJobObjectW(IntPtr attrs, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetInformationJobObject(IntPtr job, int cls, IntPtr info, int size);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool QueryInformationJobObject(IntPtr job, int cls, IntPtr info, int size, IntPtr ret);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool TerminateJobObject(IntPtr job, uint code);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint ResumeThread(IntPtr thread);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForSingleObject(IntPtr h, uint ms);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetExitCodeProcess(IntPtr h, out uint code);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool TerminateProcess(IntPtr h, uint code);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr h);
    }

    sealed class Opened : IDisposable
    {
        public readonly List<SafeFileHandle> Held = new List<SafeFileHandle>();
        public SafeFileHandle File;
        public string FinalPath;
        public BY_HANDLE_FILE_INFORMATION Info;
        public string FileId;
        public List<string> Streams;

        public void Dispose()
        {
            if (File != null) File.Dispose();
            for (int i = Held.Count - 1; i >= 0; i--) Held[i].Dispose();
        }
    }

    static class Program
    {
        static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

        static int Main(string[] args)
        {
            Dictionary<string, object> result;
            try
            {
                if (args.Length == 0) throw new Fail("usage", "no command");
                result = Dispatch(args);
            }
            catch (Fail f)
            {
                result = new Dictionary<string, object>();
                result["ok"] = false; result["code"] = f.Code; result["message"] = f.Message;
            }
            catch (Exception e)
            {
                result = new Dictionary<string, object>();
                result["ok"] = false; result["code"] = "internal_error"; result["message"] = e.GetType().Name + ": " + e.Message;
            }
            Console.Out.Write(Json.Serialize(result));
            Console.Out.Flush();
            return result.ContainsKey("ok") && result["ok"] is bool && (bool)result["ok"] ? 0 : 1;
        }

        static Dictionary<string, object> Dispatch(string[] a)
        {
            switch (a[0])
            {
                case "inspect": return Inspect(a);
                case "replace": return Replace(a);
                case "ac-create": return AcCreate(a);
                case "ac-delete": return AcDelete(a);
                case "ac-sid": return AcSid(a);
                case "ac-run": return AcRun(a);
                case "pipe-serve": return PipeServe(a);
                case "worker-init": return WorkerInit(a);
                case "acl-protect": return AclProtect(a);
                case "acl-grant": return AclGrant(a);
                case "acl-dump": return AclDump(a);
                case "info": return Info();
                default: throw new Fail("usage", "unknown command " + a[0]);
            }
        }

        static Dictionary<string, object> Ok()
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["ok"] = true;
            return d;
        }

        static Dictionary<string, object> Info()
        {
            Dictionary<string, object> d = Ok();
            d["version"] = 1;
            d["os"] = Environment.OSVersion.VersionString;
            d["is64"] = Environment.Is64BitProcess;
            d["userSid"] = WindowsIdentity.GetCurrent().User.Value;
            return d;
        }

        // ---------------------------------------------------------------- ACLs

        static FileSystemSecurity SecurityOf(string path)
        {
            if (Directory.Exists(path)) return new DirectoryInfo(path).GetAccessControl();
            if (File.Exists(path)) return new FileInfo(path).GetAccessControl();
            throw new Fail("not_found", path + " does not exist");
        }

        static void ApplySecurity(string path, FileSystemSecurity security)
        {
            if (Directory.Exists(path)) new DirectoryInfo(path).SetAccessControl((DirectorySecurity)security);
            else new FileInfo(path).SetAccessControl((FileSecurity)security);
        }

        static void AddRule(FileSystemSecurity security, SecurityIdentifier sid, FileSystemRights rights, bool container)
        {
            InheritanceFlags inherit = container ? (InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit) : InheritanceFlags.None;
            security.AddAccessRule(new FileSystemAccessRule(sid, rights, inherit, PropagationFlags.None, AccessControlType.Allow));
        }

        // Replaces the DACL with exactly: the supervisor's user, SYSTEM and Administrators. Inheritance is cut, so no principal
        // (including an AppContainer package or "ALL APPLICATION PACKAGES") keeps access it would have inherited.
        static Dictionary<string, object> AclProtect(string[] a)
        {
            string path = a[1];
            bool container = Directory.Exists(path);
            FileSystemSecurity sec = SecurityOf(path);
            sec.SetAccessRuleProtection(true, false);
            foreach (FileSystemAccessRule r in sec.GetAccessRules(true, false, typeof(SecurityIdentifier))) sec.RemoveAccessRuleSpecific(r);
            AddRule(sec, new SecurityIdentifier(a[2]), FileSystemRights.FullControl, container);
            AddRule(sec, new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), FileSystemRights.FullControl, container);
            AddRule(sec, new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null), FileSystemRights.FullControl, container);
            ApplySecurity(path, sec);
            return AclDump(new string[] { "acl-dump", path });
        }

        static Dictionary<string, object> AclGrant(string[] a)
        {
            string path = a[1];
            FileSystemRights rights;
            if (a[3] == "read") rights = FileSystemRights.ReadAndExecute;
            else if (a[3] == "modify") rights = FileSystemRights.Modify;
            else throw new Fail("usage", "rights must be read or modify");
            FileSystemSecurity sec = SecurityOf(path);
            AddRule(sec, new SecurityIdentifier(a[2]), rights, Directory.Exists(path));
            ApplySecurity(path, sec);
            return AclDump(new string[] { "acl-dump", path });
        }

        static Dictionary<string, object> AclDump(string[] a)
        {
            FileSystemSecurity sec = SecurityOf(a[1]);
            List<object> rules = new List<object>();
            foreach (FileSystemAccessRule r in sec.GetAccessRules(true, true, typeof(SecurityIdentifier)))
            {
                Dictionary<string, object> item = new Dictionary<string, object>();
                item["sid"] = r.IdentityReference.Value;
                item["type"] = r.AccessControlType == AccessControlType.Allow ? "allow" : "deny";
                item["rights"] = (long)(int)r.FileSystemRights;
                item["inherited"] = r.IsInherited;
                rules.Add(item);
            }
            Dictionary<string, object> d = Ok();
            d["protected"] = sec.AreAccessRulesProtected;
            d["owner"] = sec.GetOwner(typeof(SecurityIdentifier)).Value;
            d["rules"] = rules.ToArray();
            return d;
        }

        // ---------------------------------------------------------------- file operations

        static Fail MapError(int error, string what)
        {
            if (error == 2 || error == 3) return new Fail("not_found", what + " does not exist");
            if (error == 5) return new Fail("access_denied", "access to " + what + " was denied");
            if (error == 32 || error == 33) return new Fail("sharing_violation", what + " is in use");
            return new Fail("io_error", what + ": " + new Win32Exception(error).Message + " (" + error + ")");
        }

        static SafeFileHandle OpenNoFollow(string path, uint access, uint share, uint disposition, bool directory)
        {
            uint flags = K.OPEN_REPARSE_POINT | (directory ? K.BACKUP_SEMANTICS : 0u);
            SafeFileHandle h = K.CreateFileW(@"\\?\" + path, access, share, IntPtr.Zero, disposition, flags, IntPtr.Zero);
            if (h.IsInvalid) throw MapError(Marshal.GetLastWin32Error(), path);
            return h;
        }

        static string FinalPathOf(SafeFileHandle h)
        {
            StringBuilder sb = new StringBuilder(2048);
            uint n = K.GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0);
            if (n == 0 || n >= sb.Capacity) throw new Fail("final_path_unavailable", "cannot resolve the final path of an open handle");
            string p = sb.ToString();
            if (p.StartsWith(@"\\?\UNC\", StringComparison.Ordinal)) return @"\\" + p.Substring(8);
            if (p.StartsWith(@"\\?\", StringComparison.Ordinal)) return p.Substring(4);
            return p;
        }

        static BY_HANDLE_FILE_INFORMATION InfoOf(SafeFileHandle h, string what)
        {
            BY_HANDLE_FILE_INFORMATION info;
            if (!K.GetFileInformationByHandle(h, out info)) throw MapError(Marshal.GetLastWin32Error(), what);
            return info;
        }

        static string FileIdOf(SafeFileHandle h)
        {
            IntPtr buf = Marshal.AllocHGlobal(24);
            try
            {
                if (!K.GetFileInformationByHandleEx(h, 18, buf, 24)) throw MapError(Marshal.GetLastWin32Error(), "file id");
                byte[] raw = new byte[24];
                Marshal.Copy(buf, raw, 0, 24);
                return Hex(raw);
            }
            finally { Marshal.FreeHGlobal(buf); }
        }

        static List<string> StreamsOf(SafeFileHandle h)
        {
            List<string> names = new List<string>();
            int size = 64 * 1024;
            IntPtr buf = Marshal.AllocHGlobal(size);
            try
            {
                if (!K.GetFileInformationByHandleEx(h, 7, buf, (uint)size))
                {
                    int e = Marshal.GetLastWin32Error();
                    if (e == 38) return names;
                    if (e == 234) throw new Fail("alternate_streams", "too many alternate data streams to enumerate");
                    throw MapError(e, "stream list");
                }
                int offset = 0;
                while (true)
                {
                    int next = Marshal.ReadInt32(buf, offset);
                    int nameBytes = Marshal.ReadInt32(buf, offset + 4);
                    names.Add(Marshal.PtrToStringUni(new IntPtr(buf.ToInt64() + offset + 24), nameBytes / 2));
                    if (next == 0) break;
                    offset += next;
                }
                return names;
            }
            finally { Marshal.FreeHGlobal(buf); }
        }

        static void CheckSegment(string seg)
        {
            if (seg.Length == 0 || seg == "." || seg == ".." || seg.Length > 200) throw new Fail("unsafe_path", "invalid path segment");
            if (seg.EndsWith(".", StringComparison.Ordinal) || seg.EndsWith(" ", StringComparison.Ordinal)) throw new Fail("unsafe_path", "segment ends with a dot or space");
            foreach (char c in seg)
                if (c < 32 || c == '\\' || c == '/' || c == ':' || c == '*' || c == '?' || c == '"' || c == '<' || c == '>' || c == '|')
                    throw new Fail("unsafe_path", "segment contains a reserved character");
        }

        // Opens root, every directory below it, and the target, without following any reparse point. All handles stay open
        // (no delete sharing) until Dispose, so the verified chain cannot be redirected during the operation.
        static Opened OpenChain(string root, string rel, uint fileAccess, uint fileShare)
        {
            Opened o = new Opened();
            try
            {
                if (root.StartsWith(@"\\", StringComparison.Ordinal)) throw new Fail("unsafe_root", "UNC and device roots are not accepted");
                if (!Path.IsPathRooted(root)) throw new Fail("unsafe_root", "the root must be absolute");
                string full = Path.GetFullPath(root).TrimEnd('\\');
                SafeFileHandle rh = OpenNoFollow(full, K.FILE_READ_ATTRIBUTES | K.FILE_LIST_DIRECTORY, K.SHARE_READ | K.SHARE_WRITE, K.OPEN_EXISTING, true);
                o.Held.Add(rh);
                BY_HANDLE_FILE_INFORMATION ri = InfoOf(rh, "root");
                if ((ri.dwFileAttributes & K.ATTR_DIRECTORY) == 0) throw new Fail("unsafe_root", "the root is not a directory");
                if ((ri.dwFileAttributes & K.ATTR_REPARSE) != 0) throw new Fail("reparse_point", "the root is a reparse point");
                string expected = FinalPathOf(rh);
                if (!string.Equals(expected, full, StringComparison.OrdinalIgnoreCase)) throw new Fail("root_mismatch", "the root resolves to " + expected);

                string[] segs = rel.Split('/');
                for (int i = 0; i < segs.Length; i++)
                {
                    CheckSegment(segs[i]);
                    bool last = i == segs.Length - 1;
                    expected = expected + "\\" + segs[i];
                    SafeFileHandle h = last
                        ? OpenNoFollow(expected, fileAccess, fileShare, K.OPEN_EXISTING, false)
                        : OpenNoFollow(expected, K.FILE_READ_ATTRIBUTES | K.FILE_LIST_DIRECTORY, K.SHARE_READ | K.SHARE_WRITE, K.OPEN_EXISTING, true);
                    if (last) o.File = h; else o.Held.Add(h);
                    BY_HANDLE_FILE_INFORMATION info = InfoOf(h, segs[i]);
                    if ((info.dwFileAttributes & K.ATTR_REPARSE) != 0) throw new Fail("reparse_point", segs[i] + " is a reparse point");
                    string final = FinalPathOf(h);
                    if (!string.Equals(final, expected, StringComparison.Ordinal)) throw new Fail("path_mismatch", segs[i] + " resolves to " + final + " (alias, case or redirection)");
                    bool isDir = (info.dwFileAttributes & K.ATTR_DIRECTORY) != 0;
                    if (last)
                    {
                        if (isDir) throw new Fail("not_a_file", "the target is a directory");
                        o.Info = info;
                        o.FinalPath = final;
                    }
                    else if (!isDir) throw new Fail("not_a_directory", segs[i] + " is not a directory");
                }
                if (o.Info.nNumberOfLinks != 1) throw new Fail("hard_links", "the target has " + o.Info.nNumberOfLinks + " hard links");
                uint bad = o.Info.dwFileAttributes & (K.ATTR_OFFLINE | K.ATTR_ENCRYPTED | K.ATTR_SPARSE);
                if (bad != 0) throw new Fail("unsafe_attributes", "the target is offline, encrypted or sparse");
                o.FileId = FileIdOf(o.File);
                o.Streams = StreamsOf(o.File);
                foreach (string s in o.Streams)
                    if (!string.Equals(s, "::$DATA", StringComparison.Ordinal)) throw new Fail("alternate_streams", "the target has a stream other than its default data: " + s);
                return o;
            }
            catch
            {
                o.Dispose();
                throw;
            }
        }

        static long SizeOf(BY_HANDLE_FILE_INFORMATION i) { return ((long)i.nFileSizeHigh << 32) | i.nFileSizeLow; }

        static byte[] ReadAll(SafeFileHandle h, long size, long max)
        {
            if (size > max) throw new Fail("too_large", "the file is " + size + " bytes, over the " + max + " byte limit");
            using (FileStream fs = new FileStream(new SafeFileHandle(h.DangerousGetHandle(), false), FileAccess.Read, 4096, false))
            {
                fs.Position = 0;
                byte[] data = new byte[size];
                int total = 0;
                while (total < size)
                {
                    int n = fs.Read(data, total, (int)(size - total));
                    if (n <= 0) throw new Fail("io_error", "short read");
                    total += n;
                }
                return data;
            }
        }

        static string Hex(byte[] b)
        {
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < b.Length; i++) sb.Append(b[i].ToString("x2"));
            return sb.ToString();
        }

        static string Sha(byte[] data)
        {
            using (SHA256 sha = SHA256.Create()) return Hex(sha.ComputeHash(data));
        }

        static Dictionary<string, object> Inspect(string[] a)
        {
            if (a.Length < 4) throw new Fail("usage", "inspect <root> <rel> <maxBytes> [contentOut]");
            long max = long.Parse(a[3]);
            using (Opened o = OpenChain(a[1], a[2], K.GENERIC_READ, K.SHARE_READ | K.SHARE_WRITE))
            {
                long size = SizeOf(o.Info);
                byte[] data = ReadAll(o.File, size, max);
                if (a.Length > 4)
                {
                    using (FileStream outFile = new FileStream(a[4], FileMode.CreateNew, FileAccess.Write, FileShare.None))
                    {
                        outFile.Write(data, 0, data.Length);
                        outFile.Flush(true);
                    }
                }
                Dictionary<string, object> d = Ok();
                d["sha256"] = Sha(data); d["size"] = size; d["fileId"] = o.FileId; d["links"] = (int)o.Info.nNumberOfLinks;
                d["finalPath"] = o.FinalPath; d["streams"] = o.Streams.ToArray();
                return d;
            }
        }

        static void Fault(string[] a, int index, string point)
        {
            if (a.Length > index && a[index] == point) Process.GetCurrentProcess().Kill();
        }

        // Rewrites the target in place under an exclusive write handle after verifying its identity and baseline through that
        // same handle. The pre-image is saved first so an interrupted write can be rolled back deterministically. The replacement
        // bytes are read once, and when a hash is supplied they must match it, so the bytes checked are the bytes written.
        static Dictionary<string, object> Replace(string[] a)
        {
            if (a.Length < 8) throw new Fail("usage", "replace <root> <rel> <expectSha|-> <expectFileId|-> <newContentFile> <preImageOut|-> <expectNewSha|-> [fault]");
            string expectSha = a[3], expectId = a[4], expectNew = a[7];
            if (expectSha == "-" && expectId == "-") throw new Fail("usage", "a baseline hash or a file id is required");
            byte[] replacement = File.ReadAllBytes(a[5]);
            if (expectNew != "-" && !string.Equals(expectNew, Sha(replacement), StringComparison.Ordinal)) throw new Fail("content_mismatch", "the replacement bytes do not match their authorized hash");
            using (Opened o = OpenChain(a[1], a[2], K.GENERIC_READ | K.GENERIC_WRITE, K.SHARE_READ))
            {
                long size = SizeOf(o.Info);
                byte[] before = ReadAll(o.File, size, 64L * 1024 * 1024);
                string beforeSha = Sha(before);
                if (expectSha != "-" && !string.Equals(expectSha, beforeSha, StringComparison.Ordinal)) throw new Fail("stale_baseline", "the file no longer matches its baseline hash");
                if (expectId != "-" && !string.Equals(expectId, o.FileId, StringComparison.Ordinal)) throw new Fail("identity_mismatch", "the file identity changed");
                if (a[6] != "-")
                {
                    using (FileStream pre = new FileStream(a[6], FileMode.CreateNew, FileAccess.Write, FileShare.None))
                    {
                        pre.Write(before, 0, before.Length);
                        pre.Flush(true);
                    }
                }
                Fault(a, 8, "after_verify");
                using (FileStream fs = new FileStream(new SafeFileHandle(o.File.DangerousGetHandle(), false), FileAccess.ReadWrite, 4096, false))
                {
                    fs.Position = 0;
                    int half = replacement.Length / 2;
                    fs.Write(replacement, 0, half);
                    fs.Flush(true);
                    Fault(a, 8, "mid_write");
                    fs.Write(replacement, half, replacement.Length - half);
                    fs.SetLength(replacement.Length);
                    fs.Flush(true);
                }
                Fault(a, 8, "after_write");
                byte[] after = ReadAll(o.File, replacement.Length, 64L * 1024 * 1024);
                Dictionary<string, object> d = Ok();
                d["baselineSha256"] = beforeSha; d["newSha256"] = Sha(after); d["fileId"] = o.FileId; d["size"] = after.Length;
                return d;
            }
        }

        // ---------------------------------------------------------------- pipe bridge and in-container relay

        static void Pump(Stream from, Stream to)
        {
            byte[] buffer = new byte[16 * 1024];
            try
            {
                int n;
                while ((n = from.Read(buffer, 0, buffer.Length)) > 0)
                {
                    to.Write(buffer, 0, n);
                    to.Flush();
                }
            }
            catch (Exception) { }
        }

        // Copies both directions until either side ends, then closes both so the other thread unblocks.
        static void Bridge(Stream left, Stream right)
        {
            Thread other = new Thread(delegate () { Pump(right, left); try { left.Dispose(); } catch (Exception) { } });
            other.IsBackground = true;
            other.Start();
            Pump(left, right);
            try { right.Dispose(); } catch (Exception) { }
            try { left.Dispose(); } catch (Exception) { }
        }

        static void CheckPipeName(string name)
        {
            if (name.Length < 16 || name.Length > 100) throw new Fail("usage", "pipe name length");
            foreach (char c in name) if (!(char.IsLetterOrDigit(c) || c == '.' || c == '-' || c == '_')) throw new Fail("usage", "pipe name characters");
        }

        // Supervisor side. Creates a named pipe whose DACL grants ONLY the supervisor's user (full control) and the worker's
        // AppContainer package (read/write data, but NOT the right to create further pipe instances), plus a low mandatory
        // label so a low-integrity container may write to it. Each accepted pipe connection is bridged to the gateway's
        // loopback TCP port. It prints one JSON line when ready and exits when its stdin closes (the supervisor died).
        static Dictionary<string, object> PipeServe(string[] a)
        {
            if (a.Length < 4) throw new Fail("usage", "pipe-serve <pipeName> <containerSid> <tcpPort> [maxConnections]");
            CheckPipeName(a[1]);
            string name = a[1];
            SecurityIdentifier container = new SecurityIdentifier(a[2]);
            int port = int.Parse(a[3]);
            int max = a.Length > 4 ? int.Parse(a[4]) : 8;
            if (port < 1 || port > 65535 || max < 1 || max > 64) throw new Fail("usage", "port or connection limit out of range");

            PipeSecurity security = new PipeSecurity();
            security.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User, PipeAccessRights.FullControl, AccessControlType.Allow));
            security.AddAccessRule(new PipeAccessRule(container, PipeAccessRights.ReadWrite | PipeAccessRights.Synchronize, AccessControlType.Allow));

            NamedPipeServerStream first = new NamedPipeServerStream(name, PipeDirection.InOut, max, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 16 * 1024, 16 * 1024, security);
            Console.Out.WriteLine(Json.Serialize(new Dictionary<string, object> { { "ok", true }, { "ready", true }, { "pipe", name }, { "sddl", security.GetSecurityDescriptorSddlForm(AccessControlSections.Access | AccessControlSections.Audit) } }));
            Console.Out.Flush();

            Thread watcher = new Thread(delegate ()
            {
                try { Console.In.ReadToEnd(); } catch (Exception) { }
                Environment.Exit(0);
            });
            watcher.IsBackground = true;
            watcher.Start();

            int active = 0;
            NamedPipeServerStream server = first;
            while (true)
            {
                server.WaitForConnection();
                NamedPipeServerStream connected = server;
                if (Interlocked.Increment(ref active) > max - 1)
                {
                    Interlocked.Decrement(ref active);
                    try { connected.Dispose(); } catch (Exception) { }
                }
                else
                {
                    Thread worker = new Thread(delegate ()
                    {
                        try
                        {
                            TcpClient tcp = new TcpClient();
                            tcp.Connect(IPAddress.Loopback, port);
                            Bridge(connected, tcp.GetStream());
                        }
                        catch (Exception) { try { connected.Dispose(); } catch (Exception) { } }
                        finally { Interlocked.Decrement(ref active); }
                    });
                    worker.IsBackground = true;
                    worker.Start();
                }
                server = new NamedPipeServerStream(name, PipeDirection.InOut, max, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 16 * 1024, 16 * 1024, security);
            }
        }

        // Runs INSIDE the container as its main process. Starts a loopback listener that relays each connection to the
        // supervisor's pipe, then runs the real worker with HTTPS_PROXY pointing at it. The relay is in the worker's trust
        // domain (it holds the same token); it exists only because a container with no network capability cannot dial out.
        static Dictionary<string, object> WorkerInit(string[] a)
        {
            if (a.Length < 3) throw new Fail("usage", "worker-init <pipeName> <exe> [args...]");
            CheckPipeName(a[1]);
            string pipe = a[1];
            TcpListener listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            int port = ((IPEndPoint)listener.LocalEndpoint).Port;
            Thread accept = new Thread(delegate ()
            {
                while (true)
                {
                    TcpClient client;
                    try { client = listener.AcceptTcpClient(); } catch (Exception) { return; }
                    Thread handler = new Thread(delegate ()
                    {
                        try
                        {
                            NamedPipeClientStream stream = new NamedPipeClientStream(".", pipe, PipeDirection.InOut, PipeOptions.Asynchronous);
                            stream.Connect(5000);
                            Bridge(client.GetStream(), stream);
                        }
                        catch (Exception) { try { client.Close(); } catch (Exception) { } }
                    });
                    handler.IsBackground = true;
                    handler.Start();
                }
            });
            accept.IsBackground = true;
            accept.Start();

            StringBuilder arguments = new StringBuilder();
            for (int i = 3; i < a.Length; i++) { if (arguments.Length > 0) arguments.Append(' '); arguments.Append(Quote(a[i])); }
            ProcessStartInfo start = new ProcessStartInfo(a[2], arguments.ToString());
            start.UseShellExecute = false;
            start.RedirectStandardOutput = true;
            start.RedirectStandardError = true;
            start.CreateNoWindow = true;
            string proxy = "http://127.0.0.1:" + port;
            foreach (string key in new string[] { "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy" }) start.EnvironmentVariables[key] = proxy;
            foreach (string key in new string[] { "NO_PROXY", "no_proxy" }) start.EnvironmentVariables[key] = "";
            using (Process child = Process.Start(start))
            {
                // The worker's output goes to this process's own stdout/stderr, which the supervisor pointed at its files.
                Thread outPump = new Thread(delegate () { Pump(child.StandardOutput.BaseStream, Console.OpenStandardOutput()); });
                Thread errPump = new Thread(delegate () { Pump(child.StandardError.BaseStream, Console.OpenStandardError()); });
                outPump.Start();
                errPump.Start();
                child.WaitForExit();
                outPump.Join(5000);
                errPump.Join(5000);
                Environment.Exit(child.ExitCode);
            }
            return Ok();
        }

        // ---------------------------------------------------------------- AppContainer and job object

        static string SidString(IntPtr sid)
        {
            IntPtr str;
            if (!K.ConvertSidToStringSidW(sid, out str)) throw new Fail("sid_failed", "cannot convert the AppContainer SID");
            try { return Marshal.PtrToStringUni(str); }
            finally { K.LocalFree(str); }
        }

        static IntPtr ContainerSid(string name, bool create, out bool created)
        {
            created = false;
            IntPtr sid;
            if (create)
            {
                int hr = K.CreateAppContainerProfile(name, name, "Redline repair worker", IntPtr.Zero, 0, out sid);
                if (hr == 0) { created = true; return sid; }
                if (hr != unchecked((int)0x800700B7)) throw new Fail("ac_create_failed", "CreateAppContainerProfile failed: 0x" + hr.ToString("x"));
            }
            int hr2 = K.DeriveAppContainerSidFromAppContainerName(name, out sid);
            if (hr2 != 0) throw new Fail("ac_sid_failed", "DeriveAppContainerSid failed: 0x" + hr2.ToString("x"));
            return sid;
        }

        static void CheckName(string name)
        {
            if (name.Length < 4 || name.Length > 60) throw new Fail("usage", "container name length");
            foreach (char c in name) if (!(char.IsLetterOrDigit(c) || c == '.' || c == '-' || c == '_')) throw new Fail("usage", "container name characters");
        }

        static Dictionary<string, object> AcCreate(string[] a)
        {
            CheckName(a[1]);
            bool created;
            IntPtr sid = ContainerSid(a[1], true, out created);
            Dictionary<string, object> d = Ok();
            d["sid"] = SidString(sid); d["created"] = created;
            K.FreeSid(sid);
            return d;
        }

        static Dictionary<string, object> AcSid(string[] a)
        {
            CheckName(a[1]);
            bool created;
            IntPtr sid = ContainerSid(a[1], false, out created);
            Dictionary<string, object> d = Ok();
            d["sid"] = SidString(sid);
            K.FreeSid(sid);
            return d;
        }

        static Dictionary<string, object> AcDelete(string[] a)
        {
            CheckName(a[1]);
            int hr = K.DeleteAppContainerProfile(a[1]);
            Dictionary<string, object> d = Ok();
            d["hresult"] = hr;
            return d;
        }

        static string Quote(string arg)
        {
            if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\t', '\n', '"' }) < 0) return arg;
            StringBuilder sb = new StringBuilder("\"");
            int slashes = 0;
            foreach (char c in arg)
            {
                if (c == '\\') { slashes++; continue; }
                if (c == '"') { sb.Append('\\', slashes * 2 + 1); sb.Append('"'); }
                else { sb.Append('\\', slashes); sb.Append(c); }
                slashes = 0;
            }
            sb.Append('\\', slashes * 2);
            sb.Append('"');
            return sb.ToString();
        }

        static IntPtr OpenInheritable(string path, uint access, uint disposition, IntPtr sa)
        {
            SafeFileHandle h = K.CreateFileW(path, access, K.SHARE_READ, sa, disposition, 0x80, IntPtr.Zero);
            if (h.IsInvalid) throw MapError(Marshal.GetLastWin32Error(), path);
            IntPtr raw = h.DangerousGetHandle();
            h.SetHandleAsInvalid();
            return raw;
        }

        static Dictionary<string, object> AcRun(string[] a)
        {
            if (a.Length < 10) throw new Fail("usage", "ac-run <name> <cwd> <stdout> <stderr> <timeoutMs> <memoryMb> <maxProcesses> <envFile> <exe> [args]");
            CheckName(a[1]);
            string cwd = a[2], stdoutPath = a[3], stderrPath = a[4], envFile = a[8], exe = a[9];
            uint timeoutMs = uint.Parse(a[5]);
            ulong memoryMb = ulong.Parse(a[6]);
            uint maxProcesses = uint.Parse(a[7]);
            StringBuilder cmd = new StringBuilder(Quote(exe));
            for (int i = 10; i < a.Length; i++) cmd.Append(' ').Append(Quote(a[i]));

            string[] envLines = File.ReadAllLines(envFile, Encoding.UTF8);
            StringBuilder env = new StringBuilder();
            foreach (string line in envLines) if (line.Length > 0) env.Append(line).Append('\0');
            env.Append('\0');

            bool created;
            IntPtr sid = ContainerSid(a[1], false, out created);
            IntPtr job = IntPtr.Zero, attrList = IntPtr.Zero, envPtr = IntPtr.Zero, capPtr = IntPtr.Zero, handleList = IntPtr.Zero, saPtr = IntPtr.Zero;
            IntPtr hIn = IntPtr.Zero, hOut = IntPtr.Zero, hErr = IntPtr.Zero;
            PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
            try
            {
                job = K.CreateJobObjectW(IntPtr.Zero, null);
                if (job == IntPtr.Zero) throw new Fail("job_failed", "CreateJobObject failed");
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION lim = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                // KILL_ON_JOB_CLOSE | ACTIVE_PROCESS | JOB_MEMORY. No breakaway flag is set, so no descendant can leave the job.
                lim.LimitFlags = 0x2000 | 0x8 | 0x200;
                lim.ActiveProcessLimit = maxProcesses;
                lim.JobMemoryLimit = new UIntPtr(memoryMb * 1024UL * 1024UL);
                int limSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                IntPtr limPtr = Marshal.AllocHGlobal(limSize);
                Marshal.StructureToPtr(lim, limPtr, false);
                bool okLim = K.SetInformationJobObject(job, 9, limPtr, limSize);
                Marshal.FreeHGlobal(limPtr);
                if (!okLim) throw new Fail("job_failed", "SetInformationJobObject(limits) failed: " + Marshal.GetLastWin32Error());
                JOBOBJECT_BASIC_UI_RESTRICTIONS ui = new JOBOBJECT_BASIC_UI_RESTRICTIONS();
                ui.UIRestrictionsClass = 0xFF;
                IntPtr uiPtr = Marshal.AllocHGlobal(4);
                Marshal.StructureToPtr(ui, uiPtr, false);
                bool okUi = K.SetInformationJobObject(job, 4, uiPtr, 4);
                Marshal.FreeHGlobal(uiPtr);
                if (!okUi) throw new Fail("job_failed", "SetInformationJobObject(ui) failed: " + Marshal.GetLastWin32Error());

                SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
                sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)); sa.bInheritHandle = 1;
                saPtr = Marshal.AllocHGlobal(sa.nLength);
                Marshal.StructureToPtr(sa, saPtr, false);
                hIn = OpenInheritable("NUL", K.GENERIC_READ, K.OPEN_EXISTING, saPtr);
                hOut = OpenInheritable(stdoutPath, K.GENERIC_WRITE, K.CREATE_NEW, saPtr);
                hErr = OpenInheritable(stderrPath, K.GENERIC_WRITE, K.CREATE_NEW, saPtr);

                SECURITY_CAPABILITIES caps = new SECURITY_CAPABILITIES();
                caps.AppContainerSid = sid; caps.Capabilities = IntPtr.Zero; caps.CapabilityCount = 0;
                capPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)));
                Marshal.StructureToPtr(caps, capPtr, false);
                handleList = Marshal.AllocHGlobal(3 * IntPtr.Size);
                Marshal.WriteIntPtr(handleList, 0, hIn);
                Marshal.WriteIntPtr(handleList, IntPtr.Size, hOut);
                Marshal.WriteIntPtr(handleList, 2 * IntPtr.Size, hErr);

                IntPtr size = IntPtr.Zero;
                K.InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
                attrList = Marshal.AllocHGlobal(size);
                if (!K.InitializeProcThreadAttributeList(attrList, 2, 0, ref size)) throw new Fail("spawn_failed", "InitializeProcThreadAttributeList failed");
                // No capabilities are granted: no network, nothing beyond what an ACL grants the package SID.
                if (!K.UpdateProcThreadAttribute(attrList, 0, new IntPtr(0x20009), capPtr, new IntPtr(Marshal.SizeOf(typeof(SECURITY_CAPABILITIES))), IntPtr.Zero, IntPtr.Zero))
                    throw new Fail("spawn_failed", "security capabilities attribute failed: " + Marshal.GetLastWin32Error());
                if (!K.UpdateProcThreadAttribute(attrList, 0, new IntPtr(0x20002), handleList, new IntPtr(3 * IntPtr.Size), IntPtr.Zero, IntPtr.Zero))
                    throw new Fail("spawn_failed", "handle list attribute failed: " + Marshal.GetLastWin32Error());

                STARTUPINFOEX si = new STARTUPINFOEX();
                si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
                si.StartupInfo.dwFlags = 0x100;
                si.StartupInfo.hStdInput = hIn; si.StartupInfo.hStdOutput = hOut; si.StartupInfo.hStdError = hErr;
                si.lpAttributeList = attrList;
                envPtr = Marshal.StringToHGlobalUni(env.ToString());
                // EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW
                uint flags = 0x80000 | 0x4 | 0x400 | 0x08000000;
                if (!K.CreateProcessW(exe, cmd, IntPtr.Zero, IntPtr.Zero, true, flags, envPtr, cwd, ref si, out pi))
                    throw new Fail("spawn_failed", "CreateProcess failed: " + new Win32Exception(Marshal.GetLastWin32Error()).Message);
                if (!K.AssignProcessToJobObject(job, pi.hProcess))
                {
                    int err = Marshal.GetLastWin32Error();
                    K.TerminateProcess(pi.hProcess, 1);
                    throw new Fail("job_failed", "the worker could not be assigned to its job: " + err);
                }
                K.ResumeThread(pi.hThread);

                uint wait = K.WaitForSingleObject(pi.hProcess, timeoutMs);
                bool timedOut = wait == 0x102;
                uint exitCode = 0;
                if (timedOut) K.TerminateJobObject(job, 143);
                else K.GetExitCodeProcess(pi.hProcess, out exitCode);

                int accSize = Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
                IntPtr acc = Marshal.AllocHGlobal(accSize);
                uint active = 0, total = 0;
                if (K.QueryInformationJobObject(job, 1, acc, accSize, IntPtr.Zero))
                {
                    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info = (JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)Marshal.PtrToStructure(acc, typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
                    active = info.ActiveProcesses; total = info.TotalProcesses;
                }
                Marshal.FreeHGlobal(acc);
                // Anything still alive in the job when the main process has finished is an orphan; it is terminated here, not left running.
                if (active > 0) K.TerminateJobObject(job, 144);

                Dictionary<string, object> d = Ok();
                d["pid"] = (int)pi.dwProcessId; d["exitCode"] = (long)exitCode; d["timedOut"] = timedOut;
                d["orphansTerminated"] = (int)active; d["totalProcesses"] = (int)total; d["containerSid"] = SidString(sid);
                return d;
            }
            finally
            {
                if (pi.hThread != IntPtr.Zero) K.CloseHandle(pi.hThread);
                if (pi.hProcess != IntPtr.Zero) K.CloseHandle(pi.hProcess);
                if (job != IntPtr.Zero) { K.TerminateJobObject(job, 145); K.CloseHandle(job); }
                if (attrList != IntPtr.Zero) { K.DeleteProcThreadAttributeList(attrList); Marshal.FreeHGlobal(attrList); }
                if (envPtr != IntPtr.Zero) Marshal.FreeHGlobal(envPtr);
                if (capPtr != IntPtr.Zero) Marshal.FreeHGlobal(capPtr);
                if (handleList != IntPtr.Zero) Marshal.FreeHGlobal(handleList);
                if (saPtr != IntPtr.Zero) Marshal.FreeHGlobal(saPtr);
                if (hIn != IntPtr.Zero) K.CloseHandle(hIn);
                if (hOut != IntPtr.Zero) K.CloseHandle(hOut);
                if (hErr != IntPtr.Zero) K.CloseHandle(hErr);
                K.FreeSid(sid);
            }
        }
    }
}
