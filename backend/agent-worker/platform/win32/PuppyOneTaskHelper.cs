// PuppyOne Windows Elevated Task Helper Service (strict C# 5.0 for built-in .NET Framework 4.x csc.exe).
//
// Responsibilities (D4):
//   - Runs as a Windows Service under LocalSystem (or --console when elevated) listening on an
//     Admin+SYSTEM-only Named Pipe (\\.\pipe\puppyone-task-helper).
//   - Creates and deletes per-task low-privilege local Windows accounts (po_t_<uid>) and the
//     unprivileged workspace file account (po_ws_file) with CSPRNG passwords held only in memory.
//   - Enforces protected NTFS DACLs on control state / machine secrets (SYSTEM + Administrators only),
//     per-task homes (SYSTEM + Administrators + that single task account only), workspace repo
//     (SYSTEM + Administrators + PuppyOneTasks), and .git\HEAD (read-only for non-admin accounts).
//   - Spawns task processes via LogonUserW(LOGON32_LOGON_BATCH) + CreateProcessAsUserW into named
//     Windows Job Objects (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) with stdio bridged over dedicated
//     Admin+SYSTEM-only Named Pipes.
//   - Implements SIGKILL (TerminateJobObject), SIGSTOP (NtSuspendProcess), SIGCONT (NtResumeProcess)
//     across every process in a task's Job Object, plus safe home/reparse-point deletion and account removal.

using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

namespace PuppyOne.TaskHelper
{
    internal static class Native
    {
        public const int LOGON32_LOGON_BATCH = 4;
        public const int LOGON32_LOGON_INTERACTIVE = 2;
        public const int LOGON32_PROVIDER_DEFAULT = 0;

        public const uint CREATE_SUSPENDED = 0x00000004;
        public const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
        public const uint CREATE_NO_WINDOW = 0x08000000;
        public const uint CREATE_BREAKAWAY_FROM_JOB = 0x01000000;
        public const uint STARTF_USESTDHANDLES = 0x00000100;
        public const uint HANDLE_FLAG_INHERIT = 0x00000001;

        public const uint LOGON_WITH_PROFILE = 0x00000001;
        public const uint LOGON_NETCREDENTIALS_ONLY = 0x00000002;

        public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        public const int JobObjectBasicProcessIdList = 3;
        public const int JobObjectExtendedLimitInformation = 9;

        public const uint PROCESS_SUSPEND_RESUME = 0x0800;
        public const uint PROCESS_TERMINATE = 0x0001;
        public const uint PROCESS_QUERY_INFORMATION = 0x0400;

        public const uint UF_SCRIPT = 0x0001;
        public const uint UF_PASSWD_CANT_CHANGE = 0x0040;
        public const uint UF_NORMAL_ACCOUNT = 0x0200;
        public const uint UF_DONT_EXPIRE_PASSWD = 0x10000;
        public const uint USER_PRIV_USER = 1;

        public const uint NERR_Success = 0;
        public const uint NERR_UserExists = 2224;
        public const uint NERR_UserNotFound = 2221;
        public const uint NERR_GroupExists = 2223;
        public const uint ERROR_ALIAS_EXISTS = 1379;
        public const uint ERROR_MEMBER_IN_ALIAS = 1378;
        public const uint ERROR_PRIVILEGE_NOT_HELD = 1314;
        public const uint ERROR_ALREADY_EXISTS = 183;
        public const uint INFINITE = 0xFFFFFFFF;

        public const uint POLICY_CREATE_ACCOUNT = 0x00000010;
        public const uint POLICY_LOOKUP_NAMES = 0x00000800;

        public const int SE_WINDOW_OBJECT = 7;
        public const uint DACL_SECURITY_INFORMATION = 0x00000004;
        public const uint WINSTA_ALL_ACCESS = 0x37F;
        public const uint GENERIC_ALL = 0x10000000;
        public const uint DESKTOP_ALL = 0x01FF;
        public const uint READ_CONTROL = 0x00020000;
        public const uint WRITE_DAC = 0x00040000;

        public const uint TOKEN_ALL_ACCESS = 0x000F01FF;
        public const int TokenSessionId = 12;
        public const int SecurityImpersonation = 2;
        public const int TokenPrimary = 1;
        public const int WTSActive = 0;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct WTS_SESSION_INFO
        {
            public uint SessionId;
            public string pWinStationName;
            public int State;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct SECURITY_ATTRIBUTES
        {
            public int nLength;
            public IntPtr lpSecurityDescriptor;
            [MarshalAs(UnmanagedType.Bool)]
            public bool bInheritHandle;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public uint dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public uint dwProcessId;
            public uint dwThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct USER_INFO_1
        {
            public string usri1_name;
            public string usri1_password;
            public uint usri1_password_age;
            public uint usri1_priv;
            public string usri1_home_dir;
            public string usri1_comment;
            public uint usri1_flags;
            public string usri1_script_path;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct USER_INFO_1003
        {
            public string usri1003_password;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct LOCALGROUP_INFO_1
        {
            public string lgrpi1_name;
            public string lgrpi1_comment;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct LOCALGROUP_MEMBERS_INFO_3
        {
            public string lgrmi3_domainandname;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct LSA_OBJECT_ATTRIBUTES
        {
            public int Length;
            public IntPtr RootDirectory;
            public IntPtr ObjectName;
            public uint Attributes;
            public IntPtr SecurityDescriptor;
            public IntPtr SecurityQualityOfService;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct LSA_UNICODE_STRING
        {
            public ushort Length;
            public ushort MaximumLength;
            public IntPtr Buffer;
        }

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool LogonUserW(
            string lpszUsername,
            string lpszDomain,
            string lpszPassword,
            int dwLogonType,
            int dwLogonProvider,
            out IntPtr phToken);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CreateProcessAsUserW(
            IntPtr hToken,
            string lpApplicationName,
            StringBuilder lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            [MarshalAs(UnmanagedType.Bool)] bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFO lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CreateProcessWithLogonW(
            string lpUsername,
            string lpDomain,
            string lpPassword,
            uint dwLogonFlags,
            string lpApplicationName,
            StringBuilder lpCommandLine,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFO lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CreatePipe(
            out IntPtr hReadPipe,
            out IntPtr hWritePipe,
            ref SECURITY_ATTRIBUTES lpPipeAttributes,
            uint nSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint ResumeThread(IntPtr hThread);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetInformationJobObject(
            IntPtr hJob,
            int infoType,
            IntPtr lpJobObjectInfo,
            uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool QueryInformationJobObject(
            IntPtr hJob,
            int infoType,
            IntPtr lpJobObjectInfo,
            uint cbJobObjectInfoLength,
            out uint lpReturnLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint dwDesiredAccess, [MarshalAs(UnmanagedType.Bool)] bool bInheritHandle, uint dwProcessId);

        [DllImport("ntdll.dll")]
        public static extern int NtSuspendProcess(IntPtr processHandle);

        [DllImport("ntdll.dll")]
        public static extern int NtResumeProcess(IntPtr processHandle);

        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        public static extern uint NetUserAdd(string servername, uint level, ref USER_INFO_1 buf, out uint parm_err);

        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        public static extern uint NetUserSetInfo(string servername, string username, uint level, ref USER_INFO_1003 buf, out uint parm_err);

        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        public static extern uint NetUserDel(string servername, string username);

        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        public static extern uint NetLocalGroupAdd(string servername, uint level, ref LOCALGROUP_INFO_1 buf, out uint parm_err);

        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        public static extern uint NetLocalGroupAddMembers(string servername, string groupname, uint level, ref LOCALGROUP_MEMBERS_INFO_3 buf, uint totalentries);

        [DllImport("advapi32.dll")]
        public static extern uint LsaOpenPolicy(
            IntPtr SystemName,
            ref LSA_OBJECT_ATTRIBUTES ObjectAttributes,
            uint DesiredAccess,
            out IntPtr PolicyHandle);

        [DllImport("advapi32.dll")]
        public static extern uint LsaAddAccountRights(
            IntPtr PolicyHandle,
            byte[] AccountSid,
            LSA_UNICODE_STRING[] UserRights,
            uint CountOfRights);

        [DllImport("advapi32.dll")]
        public static extern uint LsaRemoveAccountRights(
            IntPtr PolicyHandle,
            byte[] AccountSid,
            [MarshalAs(UnmanagedType.Bool)] bool AllRights,
            LSA_UNICODE_STRING[] UserRights,
            uint CountOfRights);

        [DllImport("advapi32.dll")]
        public static extern uint LsaClose(IntPtr ObjectHandle);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr GetProcessWindowStation();

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr GetThreadDesktop(uint dwThreadId);

        [DllImport("kernel32.dll")]
        public static extern uint GetCurrentThreadId();

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern uint GetSecurityInfo(
            IntPtr handle,
            int objectType,
            uint securityInfo,
            out IntPtr ppsidOwner,
            out IntPtr ppsidGroup,
            out IntPtr ppDacl,
            out IntPtr ppSacl,
            out IntPtr ppSecurityDescriptor);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern uint SetSecurityInfo(
            IntPtr handle,
            int objectType,
            uint securityInfo,
            IntPtr psidOwner,
            IntPtr psidGroup,
            IntPtr pDacl,
            IntPtr pSacl);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr LocalFree(IntPtr hMem);

        [DllImport("kernel32.dll")]
        public static extern ulong GetTickCount64();

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern int GetLengthSid(IntPtr pSid);

        [DllImport("kernel32.dll")]
        public static extern uint WTSGetActiveConsoleSessionId();

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool ProcessIdToSessionId(uint dwProcessId, out uint pSessionId);

        [DllImport("wtsapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool WTSEnumerateSessionsW(
            IntPtr hServer,
            int Reserved,
            int Version,
            out IntPtr ppSessionInfo,
            out int pCount);

        [DllImport("wtsapi32.dll")]
        public static extern void WTSFreeMemory(IntPtr pMemory);

        [DllImport("advapi32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

        [DllImport("advapi32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool DuplicateTokenEx(
            IntPtr hExistingToken,
            uint dwDesiredAccess,
            IntPtr lpTokenAttributes,
            int ImpersonationLevel,
            int TokenType,
            out IntPtr phNewToken);

        [DllImport("advapi32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetTokenInformation(
            IntPtr TokenHandle,
            int TokenInformationClass,
            ref uint TokenInformation,
            uint TokenInformationLength);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr OpenWindowStationW(string lpszWinSta, [MarshalAs(UnmanagedType.Bool)] bool fInherit, uint dwDesiredAccess);

        [DllImport("user32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetProcessWindowStation(IntPtr hWinSta);

        [DllImport("user32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CloseWindowStation(IntPtr hWinSta);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr OpenDesktopW(string lpszDesktop, uint dwFlags, [MarshalAs(UnmanagedType.Bool)] bool fInherit, uint dwDesiredAccess);

        [DllImport("user32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CloseDesktop(IntPtr hDesktop);
    }

    internal sealed class TaskRecord
    {
        public string TaskKey;
        public string Username;
        public string Password;
        public string HomeDir;
        public IntPtr JobHandle;
        public readonly object Sync = new object();
    }

    internal sealed class HelperEngine
    {
        public const string TaskGroupName = "PuppyOneTasks";
        private readonly string _pipeName;
        private readonly ConcurrentDictionary<string, TaskRecord> _tasks = new ConcurrentDictionary<string, TaskRecord>(StringComparer.OrdinalIgnoreCase);
        private readonly ConcurrentDictionary<string, string> _passwords = new ConcurrentDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
        private readonly CancellationTokenSource _cts = new CancellationTokenSource();
        private readonly string _bootId;
        private readonly List<Thread> _acceptThreads = new List<Thread>();
        private readonly object _desktopGrantLock = new object();
        private uint _grantedInteractiveSession = 0;

        public HelperEngine(string pipeName)
        {
            _pipeName = NormalizePipeName(pipeName);
            _bootId = ComputeBootId();
        }

        private static string NormalizePipeName(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return "puppyone-task-helper";
            string prefix = @"\\.\pipe\";
            if (raw.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            {
                return raw.Substring(prefix.Length);
            }
            return raw;
        }

        private static string ComputeBootId()
        {
            // Derive a deterministic per-boot GUID from a volatile registry key or boot time epoch.
            try
            {
                using (RegistryKey key = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Control\Session Manager\Memory Management", false))
                {
                    if (key != null)
                    {
                        // Combine boot timestamp (rounded to 10s to absorb tick jitter) with machine GUID.
                    }
                }
            }
            catch { }
            try
            {
                string machineGuid = "";
                using (RegistryKey crypto = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Cryptography", false))
                {
                    if (crypto != null)
                    {
                        object v = crypto.GetValue("MachineGuid");
                        if (v != null) machineGuid = v.ToString();
                    }
                }
                long bootSec = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalSeconds - (long)(Native.GetTickCount64() / 1000UL);
                // Round to nearest 10s bucket so repeated computations in the same boot agree.
                long bucket = (bootSec / 10) * 10;
                using (SHA256 sha = SHA256.Create())
                {
                    byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(machineGuid + ":" + bucket.ToString()));
                    byte[] g = new byte[16];
                    Array.Copy(hash, 0, g, 0, 16);
                    g[6] = (byte)((g[6] & 0x0F) | 0x40);
                    g[8] = (byte)((g[8] & 0x3F) | 0x80);
                    return new Guid(g).ToString();
                }
            }
            catch
            {
                return Guid.NewGuid().ToString();
            }
        }

        private static PipeSecurity BuildAdminPipeSecurity()
        {
            PipeSecurity ps = new PipeSecurity();
            ps.SetAccessRuleProtection(true, false);
            ps.AddAccessRule(new PipeAccessRule(
                new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                PipeAccessRights.FullControl,
                AccessControlType.Allow));
            ps.AddAccessRule(new PipeAccessRule(
                new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null),
                PipeAccessRights.FullControl,
                AccessControlType.Allow));
            return ps;
        }

        public void Start()
        {
            EnsureLocalGroup(TaskGroupName, "PuppyOne isolated low-privilege task accounts");
            TryGrantWindowStationAccess(TaskGroupName);
            for (int i = 0; i < 6; i++)
            {
                Thread t = new Thread(AcceptLoop) { IsBackground = true, Name = "PipeAcceptLoop-" + i };
                _acceptThreads.Add(t);
                t.Start();
            }
        }

        public void Stop()
        {
            _cts.Cancel();
            foreach (KeyValuePair<string, TaskRecord> kv in _tasks)
            {
                TerminateJob(kv.Value);
            }
            try
            {
                using (NamedPipeClientStream wake = new NamedPipeClientStream(".", _pipeName, PipeDirection.InOut))
                {
                    wake.Connect(200);
                }
            }
            catch { }
        }

        private void AcceptLoop()
        {
            while (!_cts.IsCancellationRequested)
            {
                NamedPipeServerStream server = null;
                try
                {
                    server = new NamedPipeServerStream(
                        _pipeName,
                        PipeDirection.InOut,
                        NamedPipeServerStream.MaxAllowedServerInstances,
                        PipeTransmissionMode.Byte,
                        PipeOptions.Asynchronous,
                        65536,
                        65536,
                        BuildAdminPipeSecurity());

                    IAsyncResult ar = server.BeginWaitForConnection(null, null);
                    int idx = WaitHandle.WaitAny(new WaitHandle[] { ar.AsyncWaitHandle, _cts.Token.WaitHandle });
                    if (idx == 1)
                    {
                        server.Dispose();
                        break;
                    }
                    server.EndWaitForConnection(ar);
                    NamedPipeServerStream client = server;
                    server = null;
                    ThreadPool.QueueUserWorkItem(delegate
                    {
                        try { HandleClient(client); }
                        catch { }
                    });
                }
                catch
                {
                    if (server != null)
                    {
                        try { server.Dispose(); } catch { }
                    }
                    if (!_cts.IsCancellationRequested) Thread.Sleep(50);
                }
            }
        }

        private void HandleClient(NamedPipeServerStream pipe)
        {
            StreamReader reader = null;
            StreamWriter writer = null;
            try
            {
                reader = new StreamReader(pipe, new UTF8Encoding(false), false, 65536, true);
                writer = new StreamWriter(pipe, new UTF8Encoding(false), 65536, true);
                writer.AutoFlush = true;
                string line = reader.ReadLine();
                if (string.IsNullOrEmpty(line)) return;
                Dictionary<string, object> req = _json.Deserialize<Dictionary<string, object>>(line);
                if (req == null)
                {
                    WriteJson(writer, ErrorObj("Invalid JSON request"));
                    return;
                }
                string op = GetStr(req, "op");
                if (op == "spawn")
                {
                    HandleSpawn(req, writer);
                    return;
                }
                Dictionary<string, object> resp = Dispatch(op, req);
                WriteJson(writer, resp);
            }
            catch (Exception ex)
            {
                if (writer != null)
                {
                    try { WriteJson(writer, ErrorObj(ex.Message)); } catch { }
                }
            }
            finally
            {
                // Dispose streams defensively: if the client closed the pipe right after reading
                // our response, StreamWriter.Dispose() calls PipeStream.Flush() which throws
                // IOException on a broken pipe; letting that escape a ThreadPool thread crashes the service.
                if (writer != null) { try { writer.Dispose(); } catch { } }
                if (reader != null) { try { reader.Dispose(); } catch { } }
                if (pipe != null) { try { pipe.Dispose(); } catch { } }
            }
        }

        private void WriteJson(StreamWriter writer, Dictionary<string, object> payload)
        {
            lock (writer)
            {
                writer.Write(_json.Serialize(payload));
                writer.Write("\n");
                writer.Flush();
            }
        }

        private static Dictionary<string, object> OkObj()
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["ok"] = true;
            return d;
        }

        private static Dictionary<string, object> ErrorObj(string message)
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["ok"] = false;
            d["error"] = message ?? "Unknown error";
            return d;
        }

        private static string GetStr(Dictionary<string, object> d, string key)
        {
            object v;
            if (d.TryGetValue(key, out v) && v != null) return v.ToString();
            return null;
        }

        private static bool GetBool(Dictionary<string, object> d, string key)
        {
            object v;
            if (d.TryGetValue(key, out v) && v is bool) return (bool)v;
            return false;
        }

        private Dictionary<string, object> Dispatch(string op, Dictionary<string, object> req)
        {
            switch (op)
            {
                case "ping":
                    {
                        WindowsIdentity id = WindowsIdentity.GetCurrent();
                        Dictionary<string, object> r = OkObj();
                        r["isSystem"] = id != null && id.IsSystem;
                        r["user"] = id != null ? id.Name : "";
                        r["pid"] = Process.GetCurrentProcess().Id;
                        r["bootId"] = _bootId;
                        return r;
                    }
                case "get_boot_id":
                    {
                        Dictionary<string, object> r = OkObj();
                        r["bootId"] = _bootId;
                        return r;
                    }
                case "ensure_dirs":
                    return HandleEnsureDirs(req);
                case "create_account":
                    return HandleCreateAccount(req);
                case "signal":
                    return HandleSignal(req);
                case "delete_account":
                    return HandleDeleteAccount(req);
                case "lock_head":
                    return HandleLockHead(req);
                case "set_admin_only":
                    return HandleSetAdminOnly(req);
                case "set_readonly_dir":
                    return HandleSetReadOnlyDir(req);
                default:
                    return ErrorObj("Unsupported helper op: " + (op ?? ""));
            }
        }

        private Dictionary<string, object> HandleEnsureDirs(Dictionary<string, object> req)
        {
            string controlRoot = GetStr(req, "controlRoot");
            string stateDir = GetStr(req, "stateDir");
            string homesDir = GetStr(req, "homesDir");
            string repoRoot = GetStr(req, "repoRoot");

            EnsureLocalGroup(TaskGroupName, "PuppyOne isolated low-privilege task accounts");

            if (!string.IsNullOrEmpty(controlRoot))
            {
                EnsureNotReparsePoint(controlRoot);
                Directory.CreateDirectory(controlRoot);
                SetTraverseDirAcl(controlRoot, TaskGroupName);
            }
            if (!string.IsNullOrEmpty(stateDir))
            {
                EnsureNotReparsePoint(stateDir);
                Directory.CreateDirectory(stateDir);
                SetAdminOnlyAcl(stateDir, true);
            }
            if (!string.IsNullOrEmpty(homesDir))
            {
                EnsureNotReparsePoint(homesDir);
                Directory.CreateDirectory(homesDir);
                SetTraverseDirAcl(homesDir, TaskGroupName);
            }
            if (!string.IsNullOrEmpty(repoRoot))
            {
                EnsureNotReparsePoint(repoRoot);
                Directory.CreateDirectory(repoRoot);
                SetRepoAcl(repoRoot, TaskGroupName);
            }
            return OkObj();
        }

        private Dictionary<string, object> HandleCreateAccount(Dictionary<string, object> req)
        {
            string taskKey = GetStr(req, "taskKey");
            string username = GetStr(req, "username");
            string homeDir = GetStr(req, "homeDir");
            bool sharedHome = GetBool(req, "sharedHome");

            if (string.IsNullOrEmpty(taskKey) || string.IsNullOrEmpty(username))
                return ErrorObj("taskKey and username are required");
            ValidateUsername(username);

            string password = EnsureLocalUser(username);
            EnsureGroupMember(TaskGroupName, username);
            // Keep in Builtin Users so standard Windows binaries (Program Files / System32) remain readable,
            // while protected explicit DACLs on every task home and control state isolate tasks from each other and secrets.
            EnsureGroupMemberBySid(WellKnownSidType.BuiltinUsersSid, username);
            GrantBatchLogonRight(username);

            if (!string.IsNullOrEmpty(homeDir))
            {
                EnsureNotReparsePoint(homeDir);
                Directory.CreateDirectory(homeDir);
                if (sharedHome)
                {
                    SetRepoAcl(homeDir, TaskGroupName);
                }
                else
                {
                    SetSingleUserHomeAcl(homeDir, username);
                }
                Directory.CreateDirectory(Path.Combine(homeDir, "tmp"));
                Directory.CreateDirectory(Path.Combine(homeDir, "AppData", "Roaming"));
                Directory.CreateDirectory(Path.Combine(homeDir, "AppData", "Local"));
            }

            TaskRecord rec = _tasks.GetOrAdd(taskKey, delegate(string k)
            {
                return new TaskRecord { TaskKey = k };
            });
            lock (rec.Sync)
            {
                rec.Username = username;
                rec.Password = password;
                rec.HomeDir = homeDir;
            }

            Dictionary<string, object> resp = OkObj();
            resp["username"] = username;
            resp["homeDir"] = homeDir;
            return resp;
        }

        private void HandleSpawn(Dictionary<string, object> req, StreamWriter writer)
        {
            string taskKey = GetStr(req, "taskKey");
            string username = GetStr(req, "username");
            string executable = GetStr(req, "executable");
            string cwd = GetStr(req, "cwd");
            IList rawArgs = req.ContainsKey("args") ? req["args"] as IList : null;
            Dictionary<string, object> envObj = req.ContainsKey("env") ? req["env"] as Dictionary<string, object> : null;

            if (string.IsNullOrEmpty(taskKey) || string.IsNullOrEmpty(username) || string.IsNullOrEmpty(executable))
            {
                WriteJson(writer, ErrorObj("taskKey, username, executable are required"));
                return;
            }

            string password;
            if (!_passwords.TryGetValue(username, out password))
            {
                WriteJson(writer, ErrorObj("Unknown task account: " + username));
                return;
            }

            TaskRecord rec = _tasks.GetOrAdd(taskKey, delegate(string k)
            {
                return new TaskRecord { TaskKey = k, Username = username, Password = password };
            });

            IntPtr jobHandle = EnsureJobObject(rec);
            string id = Guid.NewGuid().ToString("N");
            string stdinPipeShort = "puppyone-io-" + id + "-in";
            string stdoutPipeShort = "puppyone-io-" + id + "-out";
            string stderrPipeShort = "puppyone-io-" + id + "-err";

            IntPtr childStdinRead = IntPtr.Zero, childStdinWrite = IntPtr.Zero;
            IntPtr childStdoutRead = IntPtr.Zero, childStdoutWrite = IntPtr.Zero;
            IntPtr childStderrRead = IntPtr.Zero, childStderrWrite = IntPtr.Zero;
            IntPtr hToken = IntPtr.Zero;
            IntPtr envBlock = IntPtr.Zero;
            Native.PROCESS_INFORMATION pi = new Native.PROCESS_INFORMATION();

            NamedPipeServerStream stdinServer = null;
            NamedPipeServerStream stdoutServer = null;
            NamedPipeServerStream stderrServer = null;
            bool ioThreadsStarted = false;

            try
            {
                Native.SECURITY_ATTRIBUTES sa = new Native.SECURITY_ATTRIBUTES
                {
                    nLength = Marshal.SizeOf(typeof(Native.SECURITY_ATTRIBUTES)),
                    lpSecurityDescriptor = IntPtr.Zero,
                    bInheritHandle = true
                };

                if (!Native.CreatePipe(out childStdinRead, out childStdinWrite, ref sa, 0))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe stdin failed");
                Native.SetHandleInformation(childStdinWrite, Native.HANDLE_FLAG_INHERIT, 0);

                if (!Native.CreatePipe(out childStdoutRead, out childStdoutWrite, ref sa, 0))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe stdout failed");
                Native.SetHandleInformation(childStdoutRead, Native.HANDLE_FLAG_INHERIT, 0);

                if (!Native.CreatePipe(out childStderrRead, out childStderrWrite, ref sa, 0))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe stderr failed");
                Native.SetHandleInformation(childStderrRead, Native.HANDLE_FLAG_INHERIT, 0);

                PipeSecurity ioSec = BuildAdminPipeSecurity();
                stdinServer = new NamedPipeServerStream(stdinPipeShort, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 65536, 65536, ioSec);
                stdoutServer = new NamedPipeServerStream(stdoutPipeShort, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 65536, 65536, ioSec);
                stderrServer = new NamedPipeServerStream(stderrPipeShort, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 65536, 65536, ioSec);

                StringBuilder cmdLine = new StringBuilder(BuildCommandLine(executable, rawArgs));
                envBlock = BuildEnvironmentBlock(envObj);

                IntPtr hDupToken = IntPtr.Zero;
                bool wantDesktopSession = GetBool(req, "desktopSession") ||
                    (envObj != null && GetStr(envObj, "PUPPYONE_DESKTOP") == "1");
                uint targetInteractiveSession = 0;
                if (wantDesktopSession)
                {
                    targetInteractiveSession = FindActiveInteractiveSession();
                }

                Native.STARTUPINFO si = new Native.STARTUPINFO
                {
                    cb = Marshal.SizeOf(typeof(Native.STARTUPINFO)),
                    dwFlags = Native.STARTF_USESTDHANDLES,
                    hStdInput = childStdinRead,
                    hStdOutput = childStdoutWrite,
                    hStdError = childStderrWrite
                };

                uint flags = Native.CREATE_SUSPENDED | Native.CREATE_NO_WINDOW | Native.CREATE_UNICODE_ENVIRONMENT;
                bool created = false;
                int lastErr = 0;

                if (Native.LogonUserW(username, ".", password, Native.LOGON32_LOGON_BATCH, Native.LOGON32_PROVIDER_DEFAULT, out hToken))
                {
                    IntPtr launchToken = hToken;
                    if (wantDesktopSession && targetInteractiveSession > 0)
                    {
                        uint mySession = 0;
                        Native.ProcessIdToSessionId((uint)Process.GetCurrentProcess().Id, out mySession);
                        if (mySession != targetInteractiveSession)
                        {
                            EnsureInteractiveDesktopDacl(targetInteractiveSession);
                            if (Native.DuplicateTokenEx(hToken, Native.TOKEN_ALL_ACCESS, IntPtr.Zero, Native.SecurityImpersonation, Native.TokenPrimary, out hDupToken))
                            {
                                uint sess = targetInteractiveSession;
                                if (Native.SetTokenInformation(hDupToken, Native.TokenSessionId, ref sess, 4))
                                {
                                    launchToken = hDupToken;
                                    si.lpDesktop = @"winsta0\default";
                                }
                            }
                        }
                        else
                        {
                            TryGrantInteractiveWinSta0(TaskGroupName);
                            si.lpDesktop = @"winsta0\default";
                        }
                    }

                    created = Native.CreateProcessAsUserW(
                        launchToken,
                        null,
                        cmdLine,
                        IntPtr.Zero,
                        IntPtr.Zero,
                        true,
                        flags,
                        envBlock,
                        cwd,
                        ref si,
                        out pi);
                    if (!created) lastErr = Marshal.GetLastWin32Error();
                    SafeClose(ref hDupToken);
                }
                else
                {
                    lastErr = Marshal.GetLastWin32Error();
                }

                // Fallback when running elevated as interactive Administrator (non-SYSTEM) without SeAssignPrimaryTokenPrivilege.
                if (!created && (lastErr == (int)Native.ERROR_PRIVILEGE_NOT_HELD || hToken == IntPtr.Zero))
                {
                    cmdLine = new StringBuilder(BuildCommandLine(executable, rawArgs));
                    created = Native.CreateProcessWithLogonW(
                        username,
                        ".",
                        password,
                        0,
                        null,
                        cmdLine,
                        flags,
                        envBlock,
                        cwd,
                        ref si,
                        out pi);
                    if (!created) lastErr = Marshal.GetLastWin32Error();
                }

                if (!created)
                {
                    throw new Win32Exception(lastErr, "Failed to launch process as " + username + " (err=" + lastErr + ")");
                }

                // Close child-side pipe ends in parent immediately so EOF propagates properly.
                SafeClose(ref childStdinRead);
                SafeClose(ref childStdoutWrite);
                SafeClose(ref childStderrWrite);

                if (jobHandle != IntPtr.Zero)
                {
                    if (!Native.AssignProcessToJobObject(jobHandle, pi.hProcess))
                    {
                        int jobErr = Marshal.GetLastWin32Error();
                        // Terminate child if job assignment fails so no unmonitored process escapes.
                        try { Process.GetProcessById((int)pi.dwProcessId).Kill(); } catch { }
                        throw new Win32Exception(jobErr, "AssignProcessToJobObject failed");
                    }
                }

                // Start stdio bridge threads before resuming child so output buffers never stall.
                FileStream childIn = new FileStream(new SafeFileHandle(childStdinWrite, true), FileAccess.Write, 65536, false);
                childStdinWrite = IntPtr.Zero;
                FileStream childOut = new FileStream(new SafeFileHandle(childStdoutRead, true), FileAccess.Read, 65536, false);
                childStdoutRead = IntPtr.Zero;
                FileStream childErr = new FileStream(new SafeFileHandle(childStderrRead, true), FileAccess.Read, 65536, false);
                childStderrRead = IntPtr.Zero;

                ManualResetEventSlim outDone = new ManualResetEventSlim(false);
                ManualResetEventSlim errDone = new ManualResetEventSlim(false);

                Thread inThread = new Thread(new ThreadStart(delegate
                {
                    try
                    {
                        stdinServer.WaitForConnection();
                        byte[] buf = new byte[16384];
                        int n;
                        while ((n = stdinServer.Read(buf, 0, buf.Length)) > 0)
                        {
                            childIn.Write(buf, 0, n);
                            childIn.Flush();
                        }
                    }
                    catch { }
                    finally
                    {
                        try { childIn.Dispose(); } catch { }
                        try { stdinServer.Dispose(); } catch { }
                    }
                })) { IsBackground = true };

                Thread outThread = new Thread(new ThreadStart(delegate
                {
                    try
                    {
                        stdoutServer.WaitForConnection();
                        byte[] buf = new byte[16384];
                        int n;
                        while ((n = childOut.Read(buf, 0, buf.Length)) > 0)
                        {
                            stdoutServer.Write(buf, 0, n);
                            stdoutServer.Flush();
                        }
                    }
                    catch { }
                    finally
                    {
                        try { childOut.Dispose(); } catch { }
                        try { stdoutServer.Dispose(); } catch { }
                        outDone.Set();
                    }
                })) { IsBackground = true };

                Thread errThread = new Thread(new ThreadStart(delegate
                {
                    try
                    {
                        stderrServer.WaitForConnection();
                        byte[] buf = new byte[16384];
                        int n;
                        while ((n = childErr.Read(buf, 0, buf.Length)) > 0)
                        {
                            stderrServer.Write(buf, 0, n);
                            stderrServer.Flush();
                        }
                    }
                    catch { }
                    finally
                    {
                        try { childErr.Dispose(); } catch { }
                        try { stderrServer.Dispose(); } catch { }
                        errDone.Set();
                    }
                })) { IsBackground = true };

                inThread.Start();
                outThread.Start();
                errThread.Start();
                ioThreadsStarted = true;

                Native.ResumeThread(pi.hThread);
                SafeClose(ref pi.hThread);

                Dictionary<string, object> spawned = OkObj();
                spawned["event"] = "spawned";
                spawned["pid"] = (int)pi.dwProcessId;
                spawned["stdinPipe"] = @"\\.\pipe\" + stdinPipeShort;
                spawned["stdoutPipe"] = @"\\.\pipe\" + stdoutPipeShort;
                spawned["stderrPipe"] = @"\\.\pipe\" + stderrPipeShort;
                WriteJson(writer, spawned);

                Native.WaitForSingleObject(pi.hProcess, Native.INFINITE);
                uint exitCode = 1;
                Native.GetExitCodeProcess(pi.hProcess, out exitCode);
                SafeClose(ref pi.hProcess);

                // Allow stdout/stderr drain briefly before notifying exit.
                outDone.Wait(5000);
                errDone.Wait(5000);
                try { if (stdinServer != null) stdinServer.Dispose(); } catch { }

                Dictionary<string, object> exited = OkObj();
                exited["event"] = "exit";
                exited["pid"] = (int)pi.dwProcessId;
                exited["exitCode"] = unchecked((int)exitCode);
                WriteJson(writer, exited);
            }
            finally
            {
                if (!ioThreadsStarted)
                {
                    try { if (stdinServer != null) stdinServer.Dispose(); } catch { }
                    try { if (stdoutServer != null) stdoutServer.Dispose(); } catch { }
                    try { if (stderrServer != null) stderrServer.Dispose(); } catch { }
                }
                SafeClose(ref childStdinRead);
                SafeClose(ref childStdinWrite);
                SafeClose(ref childStdoutRead);
                SafeClose(ref childStdoutWrite);
                SafeClose(ref childStderrRead);
                SafeClose(ref childStderrWrite);
                SafeClose(ref hToken);
                SafeClose(ref pi.hThread);
                SafeClose(ref pi.hProcess);
                if (envBlock != IntPtr.Zero) Marshal.FreeHGlobal(envBlock);
            }
        }

        private Dictionary<string, object> HandleSignal(Dictionary<string, object> req)
        {
            string taskKey = GetStr(req, "taskKey");
            string sig = GetStr(req, "signal");
            if (string.IsNullOrEmpty(taskKey) || string.IsNullOrEmpty(sig))
                return ErrorObj("taskKey and signal are required");

            TaskRecord rec;
            if (!_tasks.TryGetValue(taskKey, out rec))
            {
                return OkObj();
            }

            if (sig == "SIGKILL")
            {
                TerminateJob(rec);
                return OkObj();
            }
            if (sig == "SIGSTOP" || sig == "SIGCONT")
            {
                SuspendOrResumeJob(rec, sig == "SIGSTOP");
                return OkObj();
            }
            return ErrorObj("Unsupported signal: " + sig);
        }

        private Dictionary<string, object> HandleDeleteAccount(Dictionary<string, object> req)
        {
            string taskKey = GetStr(req, "taskKey");
            string username = GetStr(req, "username");
            string homeDir = GetStr(req, "homeDir");

            TaskRecord rec;
            if (!string.IsNullOrEmpty(taskKey) && _tasks.TryRemove(taskKey, out rec))
            {
                TerminateJob(rec);
                if (string.IsNullOrEmpty(username)) username = rec.Username;
                if (string.IsNullOrEmpty(homeDir)) homeDir = rec.HomeDir;
            }

            if (!string.IsNullOrEmpty(homeDir) && Directory.Exists(homeDir))
            {
                SafeDeleteDirectory(homeDir);
            }

            if (!string.IsNullOrEmpty(username))
            {
                ValidateUsername(username);
                string ignored;
                _passwords.TryRemove(username, out ignored);
                try { RevokeBatchLogonRight(username); } catch { }
                uint status = Native.NetUserDel(null, username);
                if (status != Native.NERR_Success && status != Native.NERR_UserNotFound)
                {
                    return ErrorObj("NetUserDel failed with code " + status);
                }
            }
            return OkObj();
        }

        private Dictionary<string, object> HandleLockHead(Dictionary<string, object> req)
        {
            string headPath = GetStr(req, "headPath");
            if (string.IsNullOrEmpty(headPath) || !File.Exists(headPath))
                return ErrorObj("HEAD file not found");
            EnsureNotReparsePoint(headPath);

            FileSecurity fs = new FileSecurity();
            fs.SetAccessRuleProtection(true, false);
            fs.AddAccessRule(new FileSystemAccessRule(
                new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                FileSystemRights.FullControl, AccessControlType.Allow));
            fs.AddAccessRule(new FileSystemAccessRule(
                new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null),
                FileSystemRights.FullControl, AccessControlType.Allow));
            fs.AddAccessRule(new FileSystemAccessRule(
                new NTAccount(TaskGroupName),
                FileSystemRights.Read, AccessControlType.Allow));
            fs.AddAccessRule(new FileSystemAccessRule(
                new SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, null),
                FileSystemRights.Read, AccessControlType.Allow));
            File.SetAccessControl(headPath, fs);
            File.SetAttributes(headPath, FileAttributes.ReadOnly);
            return OkObj();
        }

        private Dictionary<string, object> HandleSetAdminOnly(Dictionary<string, object> req)
        {
            string target = GetStr(req, "path");
            if (string.IsNullOrEmpty(target)) return ErrorObj("path is required");
            bool isDir = Directory.Exists(target);
            SetAdminOnlyAcl(target, isDir);
            return OkObj();
        }

        private Dictionary<string, object> HandleSetReadOnlyDir(Dictionary<string, object> req)
        {
            string target = GetStr(req, "path");
            if (string.IsNullOrEmpty(target) || !Directory.Exists(target))
                return ErrorObj("directory not found");
            DirectorySecurity ds = new DirectorySecurity();
            ds.SetAccessRuleProtection(true, false);
            InheritanceFlags inh = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
            ds.AddAccessRule(new FileSystemAccessRule(
                new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                FileSystemRights.FullControl, inh, PropagationFlags.None, AccessControlType.Allow));
            ds.AddAccessRule(new FileSystemAccessRule(
                new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null),
                FileSystemRights.FullControl, inh, PropagationFlags.None, AccessControlType.Allow));
            ds.AddAccessRule(new FileSystemAccessRule(
                new NTAccount(TaskGroupName),
                FileSystemRights.ReadAndExecute, inh, PropagationFlags.None, AccessControlType.Allow));
            ds.AddAccessRule(new FileSystemAccessRule(
                new SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, null),
                FileSystemRights.ReadAndExecute, inh, PropagationFlags.None, AccessControlType.Allow));
            Directory.SetAccessControl(target, ds);
            return OkObj();
        }

        private static IntPtr EnsureJobObject(TaskRecord rec)
        {
            lock (rec.Sync)
            {
                if (rec.JobHandle != IntPtr.Zero) return rec.JobHandle;
                IntPtr hJob = Native.CreateJobObjectW(IntPtr.Zero, null);
                if (hJob == IntPtr.Zero)
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObjectW failed");

                Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                info.BasicLimitInformation.LimitFlags = Native.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                int size = Marshal.SizeOf(typeof(Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                IntPtr ptr = Marshal.AllocHGlobal(size);
                try
                {
                    Marshal.StructureToPtr(info, ptr, false);
                    if (!Native.SetInformationJobObject(hJob, Native.JobObjectExtendedLimitInformation, ptr, (uint)size))
                    {
                        int err = Marshal.GetLastWin32Error();
                        Native.CloseHandle(hJob);
                        throw new Win32Exception(err, "SetInformationJobObject failed");
                    }
                }
                finally
                {
                    Marshal.FreeHGlobal(ptr);
                }
                rec.JobHandle = hJob;
                return hJob;
            }
        }

        private static void TerminateJob(TaskRecord rec)
        {
            IntPtr hJob;
            lock (rec.Sync)
            {
                hJob = rec.JobHandle;
                rec.JobHandle = IntPtr.Zero;
            }
            if (hJob == IntPtr.Zero) return;
            try
            {
                Native.TerminateJobObject(hJob, 137);
                // Wait briefly until all processes in the Job Object have fully exited.
                for (int i = 0; i < 40; i++)
                {
                    uint[] pids = GetJobProcessIds(hJob);
                    if (pids.Length == 0) break;
                    Thread.Sleep(50);
                }
            }
            finally
            {
                Native.CloseHandle(hJob);
            }
        }

        private static void SuspendOrResumeJob(TaskRecord rec, bool suspend)
        {
            IntPtr hJob;
            lock (rec.Sync) { hJob = rec.JobHandle; }
            if (hJob == IntPtr.Zero) return;
            uint[] pids = GetJobProcessIds(hJob);
            foreach (uint pid in pids)
            {
                IntPtr hProc = Native.OpenProcess(Native.PROCESS_SUSPEND_RESUME, false, pid);
                if (hProc == IntPtr.Zero) continue;
                try
                {
                    if (suspend) Native.NtSuspendProcess(hProc);
                    else Native.NtResumeProcess(hProc);
                }
                finally
                {
                    Native.CloseHandle(hProc);
                }
            }
        }

        private static uint[] GetJobProcessIds(IntPtr hJob)
        {
            int cap = 256;
            int headerSize = 8; // NumberOfAssignedProcesses (DWORD) + NumberOfProcessIdsInList (DWORD)
            int size = headerSize + cap * IntPtr.Size;
            IntPtr buf = Marshal.AllocHGlobal(size);
            try
            {
                uint retLen;
                if (!Native.QueryInformationJobObject(hJob, Native.JobObjectBasicProcessIdList, buf, (uint)size, out retLen))
                    return new uint[0];
                int count = Marshal.ReadInt32(buf, 4);
                if (count <= 0) return new uint[0];
                if (count > cap) count = cap;
                uint[] result = new uint[count];
                for (int i = 0; i < count; i++)
                {
                    IntPtr pidPtr = Marshal.ReadIntPtr(buf, headerSize + i * IntPtr.Size);
                    result[i] = (uint)pidPtr.ToInt64();
                }
                return result;
            }
            finally
            {
                Marshal.FreeHGlobal(buf);
            }
        }

        private static void ValidateUsername(string username)
        {
            if (username.Length < 3 || username.Length > 20 || !username.StartsWith("po_", StringComparison.Ordinal))
                throw new InvalidOperationException("Refusing non-PuppyOne account name: " + username);
            foreach (char c in username)
            {
                if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-'))
                    throw new InvalidOperationException("Invalid characters in account name: " + username);
            }
        }

        private static string GeneratePassword()
        {
            const string upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
            const string lower = "abcdefghijkmnopqrstuvwxyz";
            const string digits = "23456789";
            const string symbols = "!@#%^&*-_+=";
            const string all = upper + lower + digits + symbols;
            byte[] bytes = new byte[32];
            using (RNGCryptoServiceProvider rng = new RNGCryptoServiceProvider())
            {
                rng.GetBytes(bytes);
            }
            char[] pwd = new char[24];
            pwd[0] = upper[bytes[0] % upper.Length];
            pwd[1] = lower[bytes[1] % lower.Length];
            pwd[2] = digits[bytes[2] % digits.Length];
            pwd[3] = symbols[bytes[3] % symbols.Length];
            for (int i = 4; i < pwd.Length; i++)
            {
                pwd[i] = all[bytes[i] % all.Length];
            }
            return new string(pwd);
        }

        private string EnsureLocalUser(string username)
        {
            string existing;
            if (_passwords.TryGetValue(username, out existing)) return existing;

            string password = GeneratePassword();
            Native.USER_INFO_1 ui = new Native.USER_INFO_1
            {
                usri1_name = username,
                usri1_password = password,
                usri1_priv = Native.USER_PRIV_USER,
                usri1_home_dir = null,
                usri1_comment = "PuppyOne ephemeral low-privilege task account",
                usri1_flags = Native.UF_SCRIPT | Native.UF_NORMAL_ACCOUNT | Native.UF_DONT_EXPIRE_PASSWD | Native.UF_PASSWD_CANT_CHANGE,
                usri1_script_path = null
            };
            uint parmErr;
            uint status = Native.NetUserAdd(null, 1, ref ui, out parmErr);
            if (status == Native.NERR_UserExists)
            {
                Native.USER_INFO_1003 pwdInfo = new Native.USER_INFO_1003 { usri1003_password = password };
                status = Native.NetUserSetInfo(null, username, 1003, ref pwdInfo, out parmErr);
            }
            if (status != Native.NERR_Success)
            {
                throw new InvalidOperationException("NetUserAdd/SetInfo failed for " + username + " (code=" + status + ")");
            }
            _passwords[username] = password;
            return password;
        }

        private static void EnsureLocalGroup(string groupName, string comment)
        {
            Native.LOCALGROUP_INFO_1 info = new Native.LOCALGROUP_INFO_1
            {
                lgrpi1_name = groupName,
                lgrpi1_comment = comment
            };
            uint parmErr;
            uint status = Native.NetLocalGroupAdd(null, 1, ref info, out parmErr);
            if (status != Native.NERR_Success && status != Native.NERR_GroupExists && status != Native.ERROR_ALIAS_EXISTS)
            {
                throw new InvalidOperationException("NetLocalGroupAdd failed for " + groupName + " (code=" + status + ")");
            }
        }

        private static void EnsureGroupMember(string groupName, string username)
        {
            Native.LOCALGROUP_MEMBERS_INFO_3 m = new Native.LOCALGROUP_MEMBERS_INFO_3 { lgrmi3_domainandname = username };
            uint status = Native.NetLocalGroupAddMembers(null, groupName, 3, ref m, 1);
            if (status != Native.NERR_Success && status != Native.ERROR_MEMBER_IN_ALIAS)
            {
                throw new InvalidOperationException("NetLocalGroupAddMembers(" + groupName + ", " + username + ") failed: " + status);
            }
        }

        private static void EnsureGroupMemberBySid(WellKnownSidType sidType, string username)
        {
            SecurityIdentifier sid = new SecurityIdentifier(sidType, null);
            NTAccount acct = (NTAccount)sid.Translate(typeof(NTAccount));
            string name = acct.Value;
            int slash = name.LastIndexOf('\\');
            if (slash >= 0) name = name.Substring(slash + 1);
            EnsureGroupMember(name, username);
        }

        private static byte[] AccountSidBytes(string accountName)
        {
            NTAccount nt = new NTAccount(accountName);
            SecurityIdentifier sid = (SecurityIdentifier)nt.Translate(typeof(SecurityIdentifier));
            byte[] bytes = new byte[sid.BinaryLength];
            sid.GetBinaryForm(bytes, 0);
            return bytes;
        }

        private static void GrantBatchLogonRight(string username)
        {
            ModifyAccountRight(username, "SeBatchLogonRight", true);
        }

        private static void RevokeBatchLogonRight(string username)
        {
            ModifyAccountRight(username, "SeBatchLogonRight", false);
        }

        private static void ModifyAccountRight(string username, string rightName, bool add)
        {
            byte[] sidBytes = AccountSidBytes(username);
            Native.LSA_OBJECT_ATTRIBUTES attrs = new Native.LSA_OBJECT_ATTRIBUTES();
            attrs.Length = Marshal.SizeOf(typeof(Native.LSA_OBJECT_ATTRIBUTES));
            IntPtr policy;
            uint status = Native.LsaOpenPolicy(IntPtr.Zero, ref attrs, Native.POLICY_CREATE_ACCOUNT | Native.POLICY_LOOKUP_NAMES, out policy);
            if (status != 0) throw new InvalidOperationException("LsaOpenPolicy failed: " + status);
            IntPtr strPtr = Marshal.StringToHGlobalUni(rightName);
            try
            {
                Native.LSA_UNICODE_STRING[] rights = new Native.LSA_UNICODE_STRING[1];
                rights[0].Buffer = strPtr;
                rights[0].Length = (ushort)(rightName.Length * 2);
                rights[0].MaximumLength = (ushort)((rightName.Length + 1) * 2);
                if (add)
                {
                    status = Native.LsaAddAccountRights(policy, sidBytes, rights, 1);
                }
                else
                {
                    status = Native.LsaRemoveAccountRights(policy, sidBytes, false, rights, 1);
                }
                if (status != 0 && add) throw new InvalidOperationException("LsaAddAccountRights failed: " + status);
            }
            finally
            {
                Marshal.FreeHGlobal(strPtr);
                Native.LsaClose(policy);
            }
        }

        private static void TryGrantWindowStationAccess(string groupName)
        {
            // When running as LocalSystem service, grant PuppyOneTasks access to the service's
            // WindowStation & Desktop so CreateProcessAsUserW children don't fail with 0xC0000142.
            try
            {
                NTAccount nt = new NTAccount(groupName);
                SecurityIdentifier sid = (SecurityIdentifier)nt.Translate(typeof(SecurityIdentifier));
                GrantKernelObjectDacl(Native.GetProcessWindowStation(), sid, (int)(Native.WINSTA_ALL_ACCESS | Native.GENERIC_ALL));
                GrantKernelObjectDacl(Native.GetThreadDesktop(Native.GetCurrentThreadId()), sid, (int)(Native.DESKTOP_ALL | Native.GENERIC_ALL));
            }
            catch { }
        }

        public static void TryGrantInteractiveWinSta0(string groupName)
        {
            IntPtr origWinSta = Native.GetProcessWindowStation();
            IntPtr hWinSta = IntPtr.Zero;
            IntPtr hDesktop = IntPtr.Zero;
            bool switched = false;
            try
            {
                NTAccount nt = new NTAccount(groupName);
                SecurityIdentifier sid = (SecurityIdentifier)nt.Translate(typeof(SecurityIdentifier));
                hWinSta = Native.OpenWindowStationW("WinSta0", false, Native.WINSTA_ALL_ACCESS | Native.READ_CONTROL | Native.WRITE_DAC);
                if (hWinSta != IntPtr.Zero)
                {
                    GrantKernelObjectDacl(hWinSta, sid, (int)(Native.WINSTA_ALL_ACCESS | Native.GENERIC_ALL));
                    if (Native.SetProcessWindowStation(hWinSta))
                    {
                        switched = true;
                        hDesktop = Native.OpenDesktopW("Default", 0, false, Native.DESKTOP_ALL | Native.READ_CONTROL | Native.WRITE_DAC);
                        if (hDesktop != IntPtr.Zero)
                        {
                            GrantKernelObjectDacl(hDesktop, sid, (int)(Native.DESKTOP_ALL | Native.GENERIC_ALL));
                        }
                    }
                }
                else
                {
                    TryGrantWindowStationAccess(groupName);
                }
            }
            catch { }
            finally
            {
                if (hDesktop != IntPtr.Zero) Native.CloseDesktop(hDesktop);
                if (switched && origWinSta != IntPtr.Zero) Native.SetProcessWindowStation(origWinSta);
                if (hWinSta != IntPtr.Zero) Native.CloseWindowStation(hWinSta);
            }
        }

        private static uint FindActiveInteractiveSession()
        {
            try
            {
                IntPtr pInfo;
                int count;
                if (Native.WTSEnumerateSessionsW(IntPtr.Zero, 0, 1, out pInfo, out count) && pInfo != IntPtr.Zero)
                {
                    try
                    {
                        int elemSize = Marshal.SizeOf(typeof(Native.WTS_SESSION_INFO));
                        uint activeConsole = Native.WTSGetActiveConsoleSessionId();
                        uint fallbackActive = 0;
                        for (int i = 0; i < count; i++)
                        {
                            IntPtr cur = new IntPtr(pInfo.ToInt64() + (long)i * elemSize);
                            Native.WTS_SESSION_INFO info = (Native.WTS_SESSION_INFO)Marshal.PtrToStructure(cur, typeof(Native.WTS_SESSION_INFO));
                            if (info.SessionId > 0 && info.State == Native.WTSActive)
                            {
                                if (info.SessionId == activeConsole) return info.SessionId;
                                if (fallbackActive == 0) fallbackActive = info.SessionId;
                            }
                        }
                        if (fallbackActive > 0) return fallbackActive;
                    }
                    finally
                    {
                        Native.WTSFreeMemory(pInfo);
                    }
                }
            }
            catch { }
            uint consoleId = Native.WTSGetActiveConsoleSessionId();
            if (consoleId != 0xFFFFFFFF && consoleId > 0) return consoleId;
            return 0;
        }

        private void EnsureInteractiveDesktopDacl(uint targetSession)
        {
            if (targetSession == 0) return;
            lock (_desktopGrantLock)
            {
                if (_grantedInteractiveSession == targetSession) return;
                IntPtr selfToken = IntPtr.Zero;
                IntPtr dupToken = IntPtr.Zero;
                Native.PROCESS_INFORMATION pi = new Native.PROCESS_INFORMATION();
                try
                {
                    string selfExe = Process.GetCurrentProcess().MainModule.FileName;
                    if (!Native.OpenProcessToken(Process.GetCurrentProcess().Handle, Native.TOKEN_ALL_ACCESS, out selfToken))
                        return;
                    if (!Native.DuplicateTokenEx(selfToken, Native.TOKEN_ALL_ACCESS, IntPtr.Zero, Native.SecurityImpersonation, Native.TokenPrimary, out dupToken))
                        return;
                    uint sess = targetSession;
                    if (!Native.SetTokenInformation(dupToken, Native.TokenSessionId, ref sess, 4))
                        return;

                    Native.STARTUPINFO si = new Native.STARTUPINFO
                    {
                        cb = Marshal.SizeOf(typeof(Native.STARTUPINFO)),
                        lpDesktop = @"winsta0\default"
                    };
                    StringBuilder cmd = new StringBuilder(BuildCommandLine(selfExe, new string[] { "--grant-winsta-only" }));
                    if (Native.CreateProcessAsUserW(
                        dupToken,
                        null,
                        cmd,
                        IntPtr.Zero,
                        IntPtr.Zero,
                        false,
                        Native.CREATE_NO_WINDOW,
                        IntPtr.Zero,
                        null,
                        ref si,
                        out pi))
                    {
                        Native.WaitForSingleObject(pi.hProcess, 5000);
                        _grantedInteractiveSession = targetSession;
                    }
                }
                catch { }
                finally
                {
                    SafeClose(ref pi.hThread);
                    SafeClose(ref pi.hProcess);
                    SafeClose(ref dupToken);
                    SafeClose(ref selfToken);
                }
            }
        }

        private static void GrantKernelObjectDacl(IntPtr handle, SecurityIdentifier sid, int accessMask)
        {
            if (handle == IntPtr.Zero) return;
            IntPtr owner, group, dacl, sacl, sdPtr;
            uint res = Native.GetSecurityInfo(handle, Native.SE_WINDOW_OBJECT, Native.DACL_SECURITY_INFORMATION,
                out owner, out group, out dacl, out sacl, out sdPtr);
            if (res != 0 || sdPtr == IntPtr.Zero) return;
            try
            {
                // Best-effort: copy current DACL into managed RawSecurityDescriptor and add Allow ACE.
                // Determine length via SDDL or direct RawAcl isn't required if we parse from unmanaged SD.
                // GetSecurityDescriptorLength is in advapi32, use safe fixed helper.
                uint sdLen = GetSecurityDescriptorLength(sdPtr);
                if (sdLen == 0) return;
                byte[] binary = new byte[sdLen];
                Marshal.Copy(sdPtr, binary, 0, (int)sdLen);
                RawSecurityDescriptor rsd = new RawSecurityDescriptor(binary, 0);
                if (rsd.DiscretionaryAcl == null) return;
                DiscretionaryAcl managedDacl = new DiscretionaryAcl(false, false, rsd.DiscretionaryAcl);
                managedDacl.AddAccess(AccessControlType.Allow, sid, accessMask, InheritanceFlags.None, PropagationFlags.None);
                byte[] newDacl = new byte[managedDacl.BinaryLength];
                managedDacl.GetBinaryForm(newDacl, 0);
                IntPtr newDaclPtr = Marshal.AllocHGlobal(newDacl.Length);
                try
                {
                    Marshal.Copy(newDacl, 0, newDaclPtr, newDacl.Length);
                    Native.SetSecurityInfo(handle, Native.SE_WINDOW_OBJECT, Native.DACL_SECURITY_INFORMATION,
                        IntPtr.Zero, IntPtr.Zero, newDaclPtr, IntPtr.Zero);
                }
                finally
                {
                    Marshal.FreeHGlobal(newDaclPtr);
                }
            }
            finally
            {
                Native.LocalFree(sdPtr);
            }
        }

        [DllImport("advapi32.dll")]
        private static extern uint GetSecurityDescriptorLength(IntPtr pSecurityDescriptor);

        private static void EnsureNotReparsePoint(string target)
        {
            if (!Directory.Exists(target) && !File.Exists(target)) return;
            FileAttributes attrs = File.GetAttributes(target);
            if ((attrs & FileAttributes.ReparsePoint) != 0)
            {
                throw new InvalidOperationException("Refusing reparse point at protected path: " + target);
            }
        }

        private static void SetAdminOnlyAcl(string target, bool isDir)
        {
            SecurityIdentifier sysSid = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
            SecurityIdentifier admSid = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
            if (isDir)
            {
                DirectorySecurity ds = new DirectorySecurity();
                ds.SetAccessRuleProtection(true, false);
                InheritanceFlags inh = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
                ds.AddAccessRule(new FileSystemAccessRule(sysSid, FileSystemRights.FullControl, inh, PropagationFlags.None, AccessControlType.Allow));
                ds.AddAccessRule(new FileSystemAccessRule(admSid, FileSystemRights.FullControl, inh, PropagationFlags.None, AccessControlType.Allow));
                Directory.SetAccessControl(target, ds);
            }
            else
            {
                FileSecurity fs = new FileSecurity();
                fs.SetAccessRuleProtection(true, false);
                fs.AddAccessRule(new FileSystemAccessRule(sysSid, FileSystemRights.FullControl, AccessControlType.Allow));
                fs.AddAccessRule(new FileSystemAccessRule(admSid, FileSystemRights.FullControl, AccessControlType.Allow));
                File.SetAccessControl(target, fs);
            }
        }

        private static void SetTraverseDirAcl(string target, string groupName)
        {
            DirectorySecurity ds = new DirectorySecurity();
            ds.SetAccessRuleProtection(true, false);
            InheritanceFlags inh = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
            ds.AddAccessRule(new FileSystemAccessRule(
                new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                FileSystemRights.FullControl, inh, PropagationFlags.None, AccessControlType.Allow));
            ds.AddAccessRule(new FileSystemAccessRule(
                new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null),
                FileSystemRights.FullControl, inh, PropagationFlags.None, AccessControlType.Allow));
            // Traverse-only on this folder itself (no inheritance onto child control/home dirs).
            ds.AddAccessRule(new FileSystemAccessRule(
                new NTAccount(groupName),
                FileSystemRights.Traverse | FileSystemRights.ReadAttributes,
                InheritanceFlags.None, PropagationFlags.None, AccessControlType.Allow));
            Directory.SetAccessControl(target, ds);
        }

        private static void SetRepoAcl(string target, string groupName)
        {
            DirectorySecurity ds = new DirectorySecurity();
            ds.SetAccessRuleProtection(true, false);
            InheritanceFlags inh = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
            ds.AddAccessRule(new FileSystemAccessRule(
                new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                FileSystemRights.FullControl, inh, PropagationFlags.None, AccessControlType.Allow));
            ds.AddAccessRule(new FileSystemAccessRule(
                new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null),
                FileSystemRights.FullControl, inh, PropagationFlags.None, AccessControlType.Allow));
            ds.AddAccessRule(new FileSystemAccessRule(
                new NTAccount(groupName),
                FileSystemRights.Modify | FileSystemRights.Synchronize, inh, PropagationFlags.None, AccessControlType.Allow));
            Directory.SetAccessControl(target, ds);
        }

        private static void SetSingleUserHomeAcl(string target, string username)
        {
            DirectorySecurity ds = new DirectorySecurity();
            ds.SetAccessRuleProtection(true, false);
            InheritanceFlags inh = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
            ds.AddAccessRule(new FileSystemAccessRule(
                new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                FileSystemRights.FullControl, inh, PropagationFlags.None, AccessControlType.Allow));
            ds.AddAccessRule(new FileSystemAccessRule(
                new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null),
                FileSystemRights.FullControl, inh, PropagationFlags.None, AccessControlType.Allow));
            ds.AddAccessRule(new FileSystemAccessRule(
                new NTAccount(username),
                FileSystemRights.FullControl, inh, PropagationFlags.None, AccessControlType.Allow));
            Directory.SetAccessControl(target, ds);
        }

        private static void SafeDeleteDirectory(string path)
        {
            // Never traverse reparse points/symlinks when cleaning an unprivileged task home.
            FileAttributes rootAttrs = File.GetAttributes(path);
            if ((rootAttrs & FileAttributes.ReparsePoint) != 0)
            {
                Directory.Delete(path, false);
                return;
            }
            if ((rootAttrs & FileAttributes.ReadOnly) != 0)
            {
                File.SetAttributes(path, rootAttrs & ~FileAttributes.ReadOnly);
            }
            foreach (string file in Directory.GetFiles(path))
            {
                FileAttributes a = File.GetAttributes(file);
                if ((a & FileAttributes.ReadOnly) != 0) File.SetAttributes(file, a & ~FileAttributes.ReadOnly);
                File.Delete(file);
            }
            foreach (string dir in Directory.GetDirectories(path))
            {
                SafeDeleteDirectory(dir);
            }
            Directory.Delete(path, false);
        }

        private static string BuildCommandLine(string executable, IList args)
        {
            StringBuilder sb = new StringBuilder();
            AppendQuotedArg(sb, executable);
            if (args != null)
            {
                for (int i = 0; i < args.Count; i++)
                {
                    sb.Append(' ');
                    AppendQuotedArg(sb, args[i] != null ? args[i].ToString() : "");
                }
            }
            return sb.ToString();
        }

        private static void AppendQuotedArg(StringBuilder sb, string arg)
        {
            if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\t', '\n', '\v', '"' }) < 0)
            {
                sb.Append(arg);
                return;
            }
            sb.Append('"');
            int backslashes = 0;
            for (int i = 0; i < arg.Length; i++)
            {
                char c = arg[i];
                if (c == '\\')
                {
                    backslashes++;
                }
                else if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0)
                    {
                        sb.Append('\\', backslashes);
                        backslashes = 0;
                    }
                    sb.Append(c);
                }
            }
            if (backslashes > 0) sb.Append('\\', backslashes * 2);
            sb.Append('"');
        }

        private static IntPtr BuildEnvironmentBlock(Dictionary<string, object> envObj)
        {
            if (envObj == null || envObj.Count == 0) return IntPtr.Zero;
            SortedDictionary<string, string> sorted = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (KeyValuePair<string, object> kv in envObj)
            {
                if (string.IsNullOrEmpty(kv.Key) || kv.Value == null) continue;
                sorted[kv.Key] = kv.Value.ToString();
            }
            StringBuilder sb = new StringBuilder();
            foreach (KeyValuePair<string, string> kv in sorted)
            {
                sb.Append(kv.Key).Append('=').Append(kv.Value).Append('\0');
            }
            sb.Append('\0');
            byte[] bytes = Encoding.Unicode.GetBytes(sb.ToString());
            IntPtr ptr = Marshal.AllocHGlobal(bytes.Length);
            Marshal.Copy(bytes, 0, ptr, bytes.Length);
            return ptr;
        }

        private static void SafeClose(ref IntPtr handle)
        {
            if (handle != IntPtr.Zero)
            {
                Native.CloseHandle(handle);
                handle = IntPtr.Zero;
            }
        }
    }

    internal sealed class PuppyOneHelperService : ServiceBase
    {
        private readonly HelperEngine _engine;

        public PuppyOneHelperService(string pipeName)
        {
            ServiceName = "PuppyOneTaskHelper";
            _engine = new HelperEngine(pipeName);
        }

        protected override void OnStart(string[] args)
        {
            _engine.Start();
        }

        protected override void OnStop()
        {
            _engine.Stop();
        }
    }

    internal static class Program
    {
        public static int Main(string[] args)
        {
            bool consoleMode = false;
            bool grantWinStaOnly = false;
            string pipeName = "puppyone-task-helper";
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--console") consoleMode = true;
                else if (args[i] == "--grant-winsta-only") grantWinStaOnly = true;
                else if (args[i] == "--pipe" && i + 1 < args.Length) pipeName = args[++i];
            }

            if (grantWinStaOnly)
            {
                HelperEngine.TryGrantInteractiveWinSta0(HelperEngine.TaskGroupName);
                return 0;
            }

            if (consoleMode || Environment.UserInteractive)
            {
                HelperEngine engine = new HelperEngine(pipeName);
                engine.Start();
                Console.WriteLine("READY " + pipeName);
                Console.Out.Flush();
                ManualResetEventSlim stop = new ManualResetEventSlim(false);
                Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e)
                {
                    e.Cancel = true;
                    stop.Set();
                };
                stop.Wait();
                engine.Stop();
                return 0;
            }

            ServiceBase.Run(new PuppyOneHelperService(pipeName));
            return 0;
        }
    }
}
