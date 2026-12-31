// Optional Windows UI adapter for the generated, hash-pinned catalog payload.
// No profile writes, clipboard, process termination, remote debugger, or shell execution.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Automation;

public static class RuntimeConsoleBridge {
    static int targetPid;
    static long targetStarted;
    static int uiNodes, tabItems, editInputs, consoleLabels;
    static int promptValueLength=-1;
    static bool promptReadOnly;
    static string promptValueShape="unread";
    static int writtenValueLength=-1;
    static bool resumedOwnPayload;
    static string catalogDialogState="NotRequested";
    static int filenameCandidates,openCandidates;
    static string focusStage="NotChecked";
    static bool foregroundIsDevTools,promptHasFocus;
    static bool activationRequested;
    static string foregroundKind="NotObserved";
    static int observedForegroundPid;
    static int promptProcessId,focusedProcessId;
    static bool focusedNameIsPrompt;
    static int pickerForegroundPid,pickerOwnerPid,pickerZeroForegroundSamples;
    static string pickerWindowClass="NotObserved",pickerForegroundKind="NotObserved";
    static int pickerIdentityBits;
    static int pickerVisibilityWaits;
    static bool scriptSubmitted;
    static IntPtr watchWindow;
    static IntPtr submittedTools;
    static string watchKind;
    static Uri watchDocument;
    static string devToolsOpenMethod="NotRequested";
    static Process lifetimeParent;
    static long lifetimeParentStarted;
    static string lifetimeParentExe,lifetimeRegistry,lifetimeRegistryHash;
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION data; }
    [StructLayout(LayoutKind.Explicit)] struct INPUTUNION {
        [FieldOffset(0)] public KEYBDINPUT keyboard;
        [FieldOffset(0)] public MOUSEINPUT mouse;
    }
    [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort vk, scan; public uint flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int x,y; public uint data,flags,time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct PROCESSENTRY32 {
        public uint size,usage,pid; public UIntPtr heap; public uint module,threads,parentPid; public int priority; public uint flags;
        [MarshalAs(UnmanagedType.ByValTStr,SizeConst=260)] public string exe;
    }
    delegate bool EnumWindow(IntPtr handle, IntPtr param);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindow callback, IntPtr param);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr handle);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr handle);
    [DllImport("user32.dll")] static extern bool IsChild(IntPtr parent,IntPtr child);
    [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr dialog,int id);
    [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr control);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr handle, StringBuilder text, int count);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr handle, StringBuilder text, int count);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr handle,uint command);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern bool SetProp(IntPtr handle,string name,IntPtr value);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr GetProp(IntPtr handle,string name);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr handle, out uint process);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr handle);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr handle);
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint attach, uint attachTo, bool doAttach);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern uint SendInput(uint count, INPUT[] input, int size);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr handle, uint message, IntPtr w, IntPtr l);
    [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags,uint pid);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,EntryPoint="Process32FirstW")] static extern bool Process32First(IntPtr snapshot,ref PROCESSENTRY32 process);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,EntryPoint="Process32NextW")] static extern bool Process32Next(IntPtr snapshot,ref PROCESSENTRY32 process);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref int size);
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length, out int returnLength);

    static readonly string[] PromptNames = { "Console prompt", "控制台提示符", "控制台提示", "主控台提示", "主控台提示符" };
    static uint Pid(IntPtr handle) { uint pid; GetWindowThreadProcessId(handle, out pid); return pid; }
    static string Title(IntPtr handle) { var text=new StringBuilder(2048); GetWindowText(handle,text,text.Capacity); return text.ToString(); }
    static string ClassName(IntPtr handle) { var text=new StringBuilder(256); GetClassName(handle,text,text.Capacity); return text.ToString(); }
    public static long[] WindowHandles(int pid) {
        var result=new List<long>();
        EnumWindows(delegate(IntPtr h,IntPtr unused) {
            if(Pid(h)==pid && IsWindowVisible(h) && ClassName(h)=="Chrome_WidgetWin_1" &&
                !Regex.IsMatch(Title(h),@"^(?:DevTools|Developer Tools) - ",RegexOptions.IgnoreCase)) result.Add(h.ToInt64());
            return true;
        },IntPtr.Zero);
        return result.ToArray();
    }
    // 进程路径与权限探测：.NET Process.Path / WMI ExecutablePath 对高完整性级别
    // 的同用户进程返回空，必须直接调用 QueryFullProcessImageName。
    public static string ProcessImagePath(int pid) {
        if(pid<=0)return null;
        IntPtr process=OpenProcess(0x1000,false,pid);
        if(process==IntPtr.Zero)return null;
        try { var name=new StringBuilder(1024); int length=name.Capacity; return QueryFullProcessImageName(process,0,name,ref length)?name.ToString():null; }
        finally { CloseHandle(process); }
    }
    // 1 = 提权令牌，0 = 普通令牌，-1 = 无法读取。
    public static int ProcessElevated(int pid) {
        if(pid<=0)return -1;
        IntPtr process=OpenProcess(0x1000,false,pid);
        if(process==IntPtr.Zero)return -1;
        try {
            IntPtr token;
            if(!OpenProcessToken(process,8,out token))return -1;
            try {
                int length=0; GetTokenInformation(token,20,IntPtr.Zero,0,out length);
                if(length<=0)return -1;
                IntPtr buffer=Marshal.AllocHGlobal(length);
                try {
                    if(!GetTokenInformation(token,20,buffer,length,out length))return -1;
                    return Marshal.ReadInt32(buffer)!=0?1:0;
                } finally { Marshal.FreeHGlobal(buffer); }
            } finally { CloseHandle(token); }
        } finally { CloseHandle(process); }
    }
    public static long VisibleWindowHandle(int pid) {
        long found=0;
        EnumWindows(delegate(IntPtr h,IntPtr unused) {
            if(found==0 && (int)Pid(h)==pid && IsWindowVisible(h) && ClassName(h)=="Chrome_WidgetWin_1" && GetWindow(h,4)==IntPtr.Zero &&
                !Regex.IsMatch(Title(h),@"^(?:DevTools|Developer Tools) - ",RegexOptions.IgnoreCase)) found=h.ToInt64();
            return true;
        },IntPtr.Zero);
        return found;
    }
    static bool SetupRoute(Uri uri) { return uri.AbsolutePath.TrimEnd('/')=="/setup-desktop-3p"; }
    static string RendererKind(Uri uri,bool setupControls,bool mainCandidate) {
        if(uri!=null && SetupRoute(uri))return "setup";
        if(setupControls)return uri==null || uri.AbsolutePath=="/"?"setup":null;
        return uri!=null && mainCandidate?"main":null;
    }
    static Uri DocumentUri(IntPtr h,int pid) {
        var root=AutomationElement.FromHandle(h);
        Uri found=null;
        foreach(AutomationElement doc in root.FindAll(TreeScope.Descendants,new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Document))) {
            object pattern;
            if(!doc.TryGetCurrentPattern(ValuePattern.Pattern,out pattern))continue;
            string url=((ValuePattern)pattern).Current.Value;
            if(!FrontendDocument(url,doc.Current.ProcessId,pid,doc.Current.IsEnabled,!doc.Current.IsOffscreen))continue;
            if(found!=null)return null;
            found=new Uri(url);
        }
        return found;
    }
    public static string WindowKind(long hwnd,int pid,long main) {
        var h=new IntPtr(hwnd);
        if(Pid(h)!=pid || !IsWindowVisible(h) || !IsWindowEnabled(h))return null;
        try {
            var uri=DocumentUri(h,pid);
            if(uri!=null && SetupRoute(uri))return "setup";
            var root=AutomationElement.FromHandle(h);
            // Electron's top-level UIA name may be identical in both windows.
            var search=new OrCondition(new PropertyCondition(AutomationElement.NameProperty,"Search settings"),
                new PropertyCondition(AutomationElement.NameProperty,"搜索设置"),new PropertyCondition(AutomationElement.NameProperty,"搜尋設定"));
            bool setupControls=root.FindFirst(TreeScope.Descendants,new AndCondition(search,new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Edit)))!=null &&
                root.FindFirst(TreeScope.Descendants,new OrCondition(new PropertyCondition(AutomationElement.NameProperty,"Configure third-party inference"),
                    new PropertyCondition(AutomationElement.NameProperty,"配置第三方推理"),new PropertyCondition(AutomationElement.NameProperty,"設定第三方推論")))!=null;
            return RendererKind(uri,setupControls,hwnd==main || Title(h)=="Claude");
        } catch(ElementNotAvailableException) { return null; }
        catch(InvalidOperationException) { return null; }
    }
    static bool MatchingTools(string title,int pid,int expected) {
        if(!DevToolsTarget(title,pid,expected))return false;
        if(watchWindow==IntPtr.Zero)return true;
        Uri url;
        if(!Uri.TryCreate(title.Substring(title.IndexOf(" - ")+3),UriKind.Absolute,out url) ||
            !FrontendDocument(url.AbsoluteUri,pid,expected,true,true))return false;
        if(watchKind=="setup")return SetupRoute(url);
        return watchDocument!=null && !SetupRoute(url) && url.AbsolutePath==watchDocument.AbsolutePath;
    }
    public static bool MaySchedule(long hwnd,int pid,string kind,bool activate) {
        var foreground=GetForegroundWindow();
        if(foreground.ToInt64()==hwnd)return true;
        if(Pid(foreground)!=pid)return activate && kind=="main";
        string title=Title(foreground);
        if(!DevToolsTarget(title,pid,pid))return false;
        Uri url;
        if(!Uri.TryCreate(title.Substring(title.IndexOf(" - ")+3),UriKind.Absolute,out url))return false;
        return SetupRoute(url)==(kind=="setup");
    }
    public static bool DevToolsTarget(string title, int actualPid, int expectedPid) {
        return actualPid==expectedPid
            && Regex.IsMatch(title,@"^(?:DevTools|Developer Tools) - app://localhost(?:/|$)",RegexOptions.IgnoreCase);
    }
    public static bool ConsolePrompt(string name) { return Array.IndexOf(PromptNames,name)>=0; }
    public static bool ConsolePanel(string name) { return name=="Console" || name=="控制台" || name=="主控台"; }
    public static int ConsoleTabIndex(IList<string> ids) {
        if(ids.Count==1)return 0;
        // Chromium can show its Console tab in both the main panel and the drawer.
        // Only disambiguate that known pair. Unknown duplicate controls fail closed.
        if(ids.Count==2) {
            if(ids[0]=="tab-console" && ids[1]=="tab-console-view")return 0;
            if(ids[1]=="tab-console" && ids[0]=="tab-console-view")return 1;
        }
        return -1;
    }
    public static bool EmptyPrompt(string value) { return value=="" || value=="\n" || value=="\r" || value=="\r\n"; }
    public static string PromptShape(string value) {
        if(value=="")return "empty";
        if(EmptyPrompt(value))return "single-line-break";
        return String.IsNullOrWhiteSpace(value)?"whitespace":"content";
    }
    static string EditorText(string value) { return value.Replace("\r\n","\n").Replace('\r','\n'); }
    public static bool EditorMatches(string actual,string expected) {
        actual=EditorText(actual); expected=EditorText(expected);
        return actual==expected || actual==expected+"\n" || actual+"\n"==expected;
    }
    public static bool OwnPendingPayload(string actual,string template,string marker) {
        if(template==null || marker==null || !Regex.IsMatch(marker,@"^CLAUDE_ZH_APPLIED_[a-f0-9]{32}$"))return false;
        string literal="\""+marker+"\"";
        int slot=template.IndexOf(literal,StringComparison.Ordinal);
        if(slot<0 || slot!=template.LastIndexOf(literal,StringComparison.Ordinal))return false;
        template=EditorText(template); actual=EditorText(actual);
        slot=template.IndexOf(literal,StringComparison.Ordinal);
        string prefix=template.Substring(0,slot),suffix=template.Substring(slot+literal.Length);
        for(int trailing=-1;trailing<=1;trailing++) {
            string candidate=actual;
            if(trailing==-1)candidate=actual+"\n";
            if(trailing==1) { if(!actual.EndsWith("\n",StringComparison.Ordinal))continue; candidate=actual.Substring(0,actual.Length-1); }
            if(candidate.Length<prefix.Length+suffix.Length || !candidate.StartsWith(prefix,StringComparison.Ordinal) || !candidate.EndsWith(suffix,StringComparison.Ordinal))continue;
            string replacement=candidate.Substring(prefix.Length,candidate.Length-prefix.Length-suffix.Length);
            if(replacement.Length>128)continue;
            var parts=Regex.Match(replacement,@"^\(""([A-Z_a-f0-9]+)""\+""([A-Z_a-f0-9]+)""\)$");
            if(parts.Success && Regex.IsMatch(parts.Groups[1].Value+parts.Groups[2].Value,"^"+Regex.Escape(marker)+@"_[a-f0-9]{32}$"))return true;
        }
        return false;
    }
    public static bool MayWrite(bool sameProcess, bool sameFocus, bool editable, string name, string existing,string template=null,string marker=null) {
        return sameProcess && sameFocus && editable && ConsolePrompt(name) && (EmptyPrompt(existing) || OwnPendingPayload(existing,template,marker));
    }
    static List<IntPtr> Tools(int pid) {
        var windows=new List<IntPtr>();
        EnumWindows(delegate(IntPtr h,IntPtr unused) {
            if(IsWindowVisible(h) && MatchingTools(Title(h),(int)Pid(h),pid)) {
                var owner=GetWindow(h,4); // GW_OWNER. Detached Electron tools may be unowned.
                if(watchWindow==IntPtr.Zero || owner==IntPtr.Zero || owner==watchWindow) windows.Add(h);
            }
            return true;
        },IntPtr.Zero);
        return windows;
    }
    public static bool FileNameField(string name,string id,string parentId) {
        return id=="1148" || parentId=="1148" || name=="File name:" || name=="文件名(N):" || name=="文件名:" || name=="檔案名稱(N):" || name=="檔案名稱:";
    }
    public static bool OpenFileButton(string name,string id) {
        name=(name??"").Replace("&","").Replace(" ","");
        return id=="1" || name=="Open" || name=="Open(O)" || name=="打开(O)" || name=="打开" || name=="開啟(O)" || name=="開啟";
    }
    public static bool NativeOpenIdentity(bool child,bool visible,bool enabled,bool sameProcess,int id,string windowClass) {
        return child && visible && enabled && sameProcess && id==1 && windowClass=="Button";
    }
    static bool NativeOpenButton(IntPtr dialog,IntPtr button,int pid) {
        return button!=IntPtr.Zero && NativeOpenIdentity(IsChild(dialog,button),IsWindowVisible(button),IsWindowEnabled(button),(int)Pid(button)==pid,GetDlgCtrlID(button),ClassName(button));
    }
    public static bool MayActivate(int matches,int dialogs,int tools) { return matches==1 && dialogs==0 && tools>=0 && tools<=1; }
    static int ParentId(int pid) {
        IntPtr snapshot=CreateToolhelp32Snapshot(2,0);
        if(snapshot==new IntPtr(-1))return 0;
        try {
            var entry=new PROCESSENTRY32(); entry.size=(uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
            if(Process32First(snapshot,ref entry))do { if(entry.pid==pid)return (int)entry.parentPid; } while(Process32Next(snapshot,ref entry));
            return 0;
        } finally { CloseHandle(snapshot); }
    }
    public static bool MayUseDialog(bool standard,bool browserOwner,bool sameExe,bool sameGeneration,bool rootOrDirectChild) {
        return standard && browserOwner && sameExe && sameGeneration && rootOrDirectChild;
    }
    const int DialogIdentityWithoutVisibility=126;
    const int DialogVisibilityWaitMs=3000;
    public static bool MayWaitForDialogVisibility(int bits,bool sameForeground,bool alreadyOpen,long elapsed) {
        return bits==DialogIdentityWithoutVisibility && sameForeground && !alreadyOpen && elapsed<DialogVisibilityWaitMs;
    }
    static bool DialogIdentity(IntPtr handle,Process browser,string exe,long started,int expectedPid=0,long expectedStart=0) {
        int bits;
        long dialogStart;
        return DialogIdentity(handle,browser,exe,started,out bits,out dialogStart,expectedPid,expectedStart);
    }
    static bool DialogIdentity(IntPtr handle,Process browser,string exe,long started,out int bits,out long dialogStart,int expectedPid=0,long expectedStart=0) {
        bits=0; dialogStart=0;
        try {
            bool browserAlive=Identity(browser,exe,started);
            bits=browserAlive?64:0;
            if(!browserAlive)return false;
            int pid=(int)Pid(handle);
            var dialog=Process.GetProcessById(pid);
            dialogStart=dialog.StartTime.ToUniversalTime().Ticks;
            if((expectedPid!=0 && pid!=expectedPid) || (expectedStart!=0 && dialogStart!=expectedStart))return false;
            IntPtr ownerWindow=GetWindow(handle,4);
            bool visible=IsWindowVisible(handle),standard=ClassName(handle)=="#32770",owner=Pid(ownerWindow)==browser.Id;
            if(watchWindow!=IntPtr.Zero && submittedTools!=IntPtr.Zero)
                owner=owner && (ownerWindow==watchWindow || ownerWindow==submittedTools);
            bool sameExe=Identity(dialog,exe,dialogStart),generation=dialogStart>=started,family=pid==browser.Id || ParentId(pid)==browser.Id;
            bits=(visible?1:0)|(standard?2:0)|(owner?4:0)|(sameExe?8:0)|(generation?16:0)|(family?32:0)|64;
            return MayUseDialog(visible && standard,owner,sameExe,generation,family);
        } catch { return false; }
        finally { if(handle==GetForegroundWindow())pickerIdentityBits=bits; }
    }
    static List<IntPtr> FileDialogs(Process browser,string exe,long started) {
        var windows=new List<IntPtr>();
        EnumWindows(delegate(IntPtr h,IntPtr unused) {
            if(IsWindowVisible(h) && ClassName(h)=="#32770" && (int)Pid(GetWindow(h,4))==browser.Id && DialogIdentity(h,browser,exe,started))windows.Add(h);
            return true;
        },IntPtr.Zero);
        return windows;
    }
    static bool OwnedStandardDialog(string windowClass,int ownerPid,int claudePid) {
        return windowClass=="#32770" && ownerPid==claudePid;
    }
    struct DialogKey {
        public IntPtr Handle;
        public long Started;
        public DialogKey(IntPtr handle,long started) { Handle=handle; Started=started; }
        public override bool Equals(object obj) { return obj is DialogKey && ((DialogKey)obj).Handle==Handle && ((DialogKey)obj).Started==Started; }
        public override int GetHashCode() { return Handle.GetHashCode() ^ Started.GetHashCode(); }
    }
    static HashSet<DialogKey> PriorFileDialogs(int claudePid) {
        var windows=new HashSet<DialogKey>();
        // Take the exclusion snapshot even for hidden or not yet queryable
        // helpers. Only live, fully verified, visible dialogs may receive input.
        if(!EnumWindows(delegate(IntPtr h,IntPtr unused) {
            if(OwnedStandardDialog(ClassName(h),(int)Pid(GetWindow(h,4)),claudePid)) {
                long started=0; try { started=Process.GetProcessById((int)Pid(h)).StartTime.ToUniversalTime().Ticks; } catch { }
                windows.Add(new DialogKey(h,started));
            }
            return true;
        },IntPtr.Zero))throw new InvalidOperationException("DialogSnapshotFailed");
        return windows;
    }
    static DialogKey KeyOf(IntPtr handle) {
        long started=0; try { started=Process.GetProcessById((int)Pid(handle)).StartTime.ToUniversalTime().Ticks; } catch { }
        return new DialogKey(handle,started);
    }
    static bool NewCatalogDialog(IntPtr handle,HashSet<DialogKey> prior) {
        if(handle==IntPtr.Zero)return false;
        return !prior.Contains(KeyOf(handle));
    }
    static bool CatalogForeground(Process process,string exe,long started,IntPtr handle,int dialogPid,long dialogStart,string stage) {
        focusStage=stage;
        var clock=Stopwatch.StartNew();
        do {
            if(!DialogIdentity(handle,process,exe,started,dialogPid,dialogStart))return false;
            IntPtr current=GetForegroundWindow();
            pickerForegroundPid=(int)Pid(current); pickerOwnerPid=(int)Pid(GetWindow(current,4));
            pickerWindowClass=ClassName(current);
            if(!Regex.IsMatch(pickerWindowClass,@"^[a-zA-Z0-9_#.-]{1,80}$"))pickerWindowClass="OtherClass";
            pickerForegroundKind=current==handle?"OriginalClaudeChild":pickerForegroundPid==process.Id?"OriginalClaude":pickerForegroundPid==0?"NoWindow":"OtherApplication";
            if(current==handle)return true;
            if(pickerForegroundPid!=0 && pickerForegroundPid!=process.Id)return false;
            if(pickerForegroundPid==process.Id) {
                var dialogs=FileDialogs(process,exe,started);
                if(dialogs.Count!=1 || dialogs[0]!=handle)return false;
                SetForegroundWindow(handle);
            }
            Thread.Sleep(50);
        } while(clock.ElapsedMilliseconds<1000);
        return false;
    }
    static void RequestCatalogForeground(IntPtr handle) {
        if(handle==IntPtr.Zero || GetForegroundWindow()==handle)return;
        try {
            IntPtr foreground=GetForegroundWindow();
            uint ignoredPid; uint foregroundThread=foreground==IntPtr.Zero?0:GetWindowThreadProcessId(foreground,out ignoredPid);
            uint selfThread=GetCurrentThreadId();
            bool attached=false;
            if(foregroundThread!=0 && foregroundThread!=selfThread) attached=AttachThreadInput(selfThread,foregroundThread,true);
            try { SetForegroundWindow(handle); BringWindowToTop(handle); }
            finally { if(attached)AttachThreadInput(selfThread,foregroundThread,false); }
        } catch { }
    }
    // 启动风暴里其他应用可能抢到前台。只要确认是本次新产生、属于 Claude 的
    // 唯一 #32770 文件框，就可以在非前台状态下用 ValuePattern 填路径并点打开。
    public static bool MayUseCatalogBackground(bool identityOk,bool visible,bool enabled,int candidates) {
        return identityOk && visible && enabled && candidates==1;
    }
    static string SelectCatalog(Process process,string exe,long started,string catalog,HashSet<DialogKey> prior) {
        catalogDialogState="Waiting";
        var clock=Stopwatch.StartNew();
        while(clock.ElapsedMilliseconds<25000) {
            if(!Identity(process,exe,started))return "ApplicationExited";
            IntPtr foreground=GetForegroundWindow();
            pickerForegroundPid=(int)Pid(foreground); pickerOwnerPid=(int)Pid(GetWindow(foreground,4));
            pickerWindowClass=ClassName(foreground);
            if(!Regex.IsMatch(pickerWindowClass,@"^[a-zA-Z0-9_#.-]{1,80}$"))pickerWindowClass="OtherClass";
            pickerForegroundKind=pickerForegroundPid==0?"NoWindow":pickerForegroundPid==process.Id?"OriginalClaude":"OtherApplication";
            if(pickerForegroundPid==0) { pickerZeroForegroundSamples++; Thread.Sleep(100); continue; }
            if(!NewCatalogDialog(foreground,prior))return "ExistingFileDialog";
            int observedBits;
            long observedStart;
            bool observedVerified=false;
            if(DialogIdentity(foreground,process,exe,started,out observedBits,out observedStart,pickerForegroundPid)) {
                pickerForegroundKind=pickerForegroundPid==process.Id?"OriginalClaude":"OriginalClaudeChild";
                observedVerified=true;
            } else if(MayWaitForDialogVisibility(observedBits,GetForegroundWindow()==foreground,prior.Contains(KeyOf(foreground)),0)) {
                // A cold-start picker can own the foreground before its window
                // is reported visible. Wait on this exact HWND, PID and start
                // time. Keep the full identity test before touching controls.
                catalogDialogState="WaitingForVisibility";
                var visibilityClock=Stopwatch.StartNew();
                bool visibilityAborted=false;
                while(MayWaitForDialogVisibility(observedBits,GetForegroundWindow()==foreground,false,visibilityClock.ElapsedMilliseconds)
                      && clock.ElapsedMilliseconds<15000) {
                    pickerVisibilityWaits++;
                    Thread.Sleep(100);
                    if(GetForegroundWindow()!=foreground) { visibilityAborted=true; break; }
                    if(visibilityClock.ElapsedMilliseconds>=DialogVisibilityWaitMs || clock.ElapsedMilliseconds>=15000)
                        return "CatalogDialogNotVisible";
                    long sampledStart;
                    if(DialogIdentity(foreground,process,exe,started,out observedBits,out sampledStart,pickerForegroundPid,observedStart)) {
                        catalogDialogState="WaitingForControls";
                        pickerForegroundKind=pickerForegroundPid==process.Id?"OriginalClaude":"OriginalClaudeChild";
                        observedVerified=true; observedStart=sampledStart;
                        break;
                    }
                }
                if(visibilityAborted) { Thread.Sleep(100); continue; }
                if(GetForegroundWindow()!=foreground) { Thread.Sleep(100); continue; }
                if(observedBits==DialogIdentityWithoutVisibility)return "CatalogDialogNotVisible";
                if(catalogDialogState!="WaitingForControls")return "CatalogDialogIdentityChanged";
            } else if(pickerForegroundPid!=process.Id) {
                // The helper process/module list and modal window can become
                // queryable just after foreground activation. No input is sent
                // during this bounded wait; every identity condition must pass.
                if(pickerOwnerPid==process.Id && pickerWindowClass=="#32770" && clock.ElapsedMilliseconds<2000) { Thread.Sleep(100); continue; }
                // 启动阶段其他应用可能抢到前台；不再直接判失败，继续按窗口归属查找新文件框。
                try {
                    var active=Process.GetProcessById(pickerForegroundPid);
                    string activePath=Path.GetFullPath(active.MainModule.FileName);
                    string windows=Environment.GetFolderPath(Environment.SpecialFolder.Windows);
                    if(String.Equals(activePath,Path.Combine(windows,"explorer.exe"),StringComparison.OrdinalIgnoreCase))pickerForegroundKind="WindowsExplorer";
                    if(String.Equals(activePath,Path.Combine(windows,"System32","ApplicationFrameHost.exe"),StringComparison.OrdinalIgnoreCase))pickerForegroundKind="WindowsApplicationFrameHost";
                } catch { pickerForegroundKind="UnreadableApplication"; }
            }
            var dialogs=FileDialogs(process,exe,started).FindAll(h=>NewCatalogDialog(h,prior));
            if(dialogs.Count>1)return "AmbiguousCatalogDialog";
            if(dialogs.Count==0) { Thread.Sleep(100); continue; }
            IntPtr handle=dialogs[0];
            int dialogPid=(int)Pid(handle);
            long dialogStart;
            try { dialogStart=Process.GetProcessById(dialogPid).StartTime.ToUniversalTime().Ticks; }
            catch { Thread.Sleep(100); continue; }
            if(foreground==handle && observedVerified && (dialogPid!=pickerForegroundPid || dialogStart!=observedStart))return "CatalogDialogIdentityChanged";
            try {
            var root=AutomationElement.FromHandle(handle);
            if(root==null) { catalogDialogState="WaitingForControls"; Thread.Sleep(100); continue; }
            AutomationElement filename=null,open=null;
            IntPtr nativeOpen=GetDlgItem(handle,1);
            if(!NativeOpenButton(handle,nativeOpen,dialogPid))nativeOpen=IntPtr.Zero;
            filenameCandidates=0; openCandidates=0;
            foreach(AutomationElement edit in root.FindAll(TreeScope.Descendants,new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Edit))) {
                var parent=TreeWalker.ControlViewWalker.GetParent(edit);
                if(FileNameField(edit.Current.Name,edit.Current.AutomationId,parent==null?"":parent.Current.AutomationId)) { filenameCandidates++; filename=edit; }
            }
            if(nativeOpen!=IntPtr.Zero)openCandidates=1;
            else {
                var openLocator=new OrCondition(new PropertyCondition(AutomationElement.AutomationIdProperty,"1"),new PropertyCondition(AutomationElement.NameProperty,"打开(O)"),new PropertyCondition(AutomationElement.NameProperty,"Open"),new PropertyCondition(AutomationElement.NameProperty,"開啟(O)"));
                foreach(AutomationElement button in root.FindAll(TreeScope.Descendants,openLocator))
                    if(OpenFileButton(button.Current.Name,button.Current.AutomationId)) { openCandidates++; open=button; }
            }
            if(filenameCandidates>1 || openCandidates>1)return "AmbiguousCatalogControls";
            if(filename==null || (open==null && nativeOpen==IntPtr.Zero)) { catalogDialogState=filename==null?"FileNameNotFound":"OpenButtonNotFound"; Thread.Sleep(150); continue; }
            object valueObject,invokeObject=null;
            if(!filename.TryGetCurrentPattern(ValuePattern.Pattern,out valueObject) || ((ValuePattern)valueObject).Current.IsReadOnly)return "CatalogFileNameNotEditable";
            if(nativeOpen==IntPtr.Zero && !open.TryGetCurrentPattern(InvokePattern.Pattern,out invokeObject))return "CatalogOpenNotInvokable";
            var value=(ValuePattern)valueObject;
            bool foregroundMode=CatalogForeground(process,exe,started,handle,dialogPid,dialogStart,"PickerBeforeFill");
            if(!foregroundMode && GetForegroundWindow()!=handle) {
                RequestCatalogForeground(handle);
                var activateClock=Stopwatch.StartNew();
                while(GetForegroundWindow()!=handle && activateClock.ElapsedMilliseconds<500) Thread.Sleep(50);
                foregroundMode=CatalogForeground(process,exe,started,handle,dialogPid,dialogStart,"PickerBeforeFill");
            }
            if(foregroundMode) {
                filename.SetFocus();
                if(!CatalogForeground(process,exe,started,handle,dialogPid,dialogStart,"PickerFileNameFocus") || !Same(filename,AutomationElement.FocusedElement)) foregroundMode=false;
            }
            if(foregroundMode) {
                value.SetValue(catalog);
                if(value.Current.Value!=catalog)return "CatalogFileNameNotVerified";
                if(!CatalogForeground(process,exe,started,handle,dialogPid,dialogStart,"PickerBeforeOpen") || !Same(filename,AutomationElement.FocusedElement)) foregroundMode=false;
            }
            if(!foregroundMode) {
                // 其他应用占着前台时，不依赖焦点：确认仍是本次唯一新文件框，
                // 用 ValuePattern 写入路径，再向已验证的“打开”按钮投递点击。
                int backgroundCandidates=FileDialogs(process,exe,started).FindAll(h=>NewCatalogDialog(h,prior)).Count;
                bool backgroundIdentity=DialogIdentity(handle,process,exe,started,dialogPid,dialogStart);
                if(!backgroundIdentity)return "CatalogDialogIdentityChanged";
                if(!MayUseCatalogBackground(backgroundIdentity,IsWindowVisible(handle),IsWindowEnabled(handle),backgroundCandidates)) { Thread.Sleep(100); continue; }
                catalogDialogState="BackgroundFill";
                try {
                    if(value.Current.IsReadOnly)return "CatalogFileNameNotEditable";
                    value.SetValue(catalog);
                    if(value.Current.Value!=catalog)return "CatalogFileNameNotVerified";
                } catch(ElementNotAvailableException) { throw; }
                if(!DialogIdentity(handle,process,exe,started,dialogPid,dialogStart))return "CatalogDialogIdentityChanged";
            }
            catalogDialogState="OpenRequested";
            if(nativeOpen!=IntPtr.Zero) {
                if(!NativeOpenButton(handle,nativeOpen,dialogPid))return "CatalogOpenIdentityChanged";
                if(!PostMessage(nativeOpen,0x00F5,IntPtr.Zero,IntPtr.Zero))return "CatalogOpenNotDelivered";
                catalogDialogState=foregroundMode?"SelectedNative":"SelectedNativeBackground";
                return null;
            }
            // Invoking Open can destroy its own UIA element before Invoke
            // returns. The fresh console acknowledgement decides success;
            // never repeat the file selection after an uncertain outcome.
            try { ((InvokePattern)invokeObject).Invoke(); catalogDialogState=foregroundMode?"Selected":"SelectedBackground"; }
            catch(ElementNotAvailableException) { catalogDialogState="OpenOutcomePending"; }
            return null;
            } catch(ElementNotAvailableException) {
                // 冷启动时 #32770 已出现，但 UIA 提供者可能尚未就绪或正在重建。
                // 打开动作尚未提交前都可以安全重试，避免把首启误判为元素异常。
                catalogDialogState="WaitingForControls";
                Thread.Sleep(100);
                continue;
            }
        }
        return catalogDialogState=="Waiting"?"CatalogDialogNotAvailable":catalogDialogState;
    }
    static bool Same(AutomationElement a, AutomationElement b) {
        if(a==null || b==null) return false;
        var x=a.GetRuntimeId(); var y=b.GetRuntimeId();
        if(x.Length!=y.Length)return false;
        for(int i=0;i<x.Length;i++)if(x[i]!=y[i])return false;
        return true;
    }
    public static bool FrontendDocument(string value,int actualPid,int expectedPid,bool enabled,bool visible) {
        Uri uri;
        return actualPid==expectedPid && enabled && visible && Uri.TryCreate(value,UriKind.Absolute,out uri)
            && uri.Scheme=="app" && uri.Host=="localhost" && uri.IsDefaultPort && uri.UserInfo.Length==0;
    }
    static bool FocusInside(AutomationElement document,AutomationElement focused,int pid) {
        for(int depth=0;focused!=null && depth<64;depth++) {
            if(focused.Current.ProcessId!=pid)return false;
            if(Same(document,focused))return true;
            focused=TreeWalker.ControlViewWalker.GetParent(focused);
        }
        return false;
    }
    static string FocusFrontend(Process process,string exe,long started,IntPtr handle,int timeout) {
        var clock=Stopwatch.StartNew();
        while(clock.ElapsedMilliseconds<timeout) {
            if(!Identity(process,exe,started))return "ApplicationExited";
            if(GetForegroundWindow()!=handle)return "FocusChanged";
            focusStage="FrontendReady";
            var documents=new List<AutomationElement>();
            try {
                var root=AutomationElement.FromHandle(handle);
                foreach(AutomationElement document in root.FindAll(TreeScope.Descendants,new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Document))) {
                    object value;
                    if(document.TryGetCurrentPattern(ValuePattern.Pattern,out value)
                        && FrontendDocument(((ValuePattern)value).Current.Value,document.Current.ProcessId,process.Id,document.Current.IsEnabled,!document.Current.IsOffscreen))documents.Add(document);
                }
                if(documents.Count>1)return "AmbiguousFrontend";
                if(documents.Count==0 && watchKind=="setup" && handle==watchWindow &&
                    WindowKind(handle.ToInt64(),process.Id,0)=="setup")return null;
                if(documents.Count==1) {
                    if(!Identity(process,exe,started) || GetForegroundWindow()!=handle)return "FocusChanged";
                    focusStage="FrontendFocus";
                    documents[0].SetFocus();
                    if(FocusInside(documents[0],AutomationElement.FocusedElement,process.Id))return null;
                }
            } catch(ElementNotAvailableException) { /* The initial renderer can be replaced while loading. */ }
            Thread.Sleep(100);
        }
        return "FrontendFocusNotVerified";
    }
    public static bool DevToolsMenuName(int stage,string name) {
        if(stage==0)return name=="Menu" || name=="菜单" || name=="選單";
        if(stage==1)return name=="Developer" || name=="开发者" || name=="開發者";
        return stage==2 && (name=="Show Dev Tools" || name=="显示开发者工具" || name=="显示开发工具" || name=="顯示開發者工具" || name=="顯示開發人員工具");
    }
    static string OpenDevToolsMenuStage(Process process,string exe,long started,IntPtr handle,int stage) {
        var clock=Stopwatch.StartNew();
        while(clock.ElapsedMilliseconds<5000) {
            if(!Identity(process,exe,started))return "ApplicationExited";
            if(Tools(process.Id).Count>0)return null;
            if(GetForegroundWindow()!=handle)return "FocusChanged";
            var matches=new List<AutomationElement>();
            try {
                var root=AutomationElement.FromHandle(handle);
                var type=stage==0?ControlType.Button:ControlType.MenuItem;
                foreach(AutomationElement item in root.FindAll(TreeScope.Descendants,new PropertyCondition(AutomationElement.ControlTypeProperty,type)))
                    if(item.Current.ProcessId==process.Id && item.Current.IsEnabled && !item.Current.IsOffscreen && DevToolsMenuName(stage,item.Current.Name))matches.Add(item);
                if(matches.Count>1)return "AmbiguousDevToolsMenu";
                if(matches.Count==1) {
                    if(!Identity(process,exe,started) || GetForegroundWindow()!=handle)return "FocusChanged";
                    if(Tools(process.Id).Count>0)return null;
                    object pattern;
                    focusStage="DevToolsMenu"+stage;
                    if(stage==1 && matches[0].TryGetCurrentPattern(ExpandCollapsePattern.Pattern,out pattern)) {
                        ((ExpandCollapsePattern)pattern).Expand(); return null;
                    }
                    if(matches[0].TryGetCurrentPattern(ExpandCollapsePattern.Pattern,out pattern)) {
                        ((ExpandCollapsePattern)pattern).Expand(); return null;
                    }
                    if(!matches[0].TryGetCurrentPattern(InvokePattern.Pattern,out pattern))return "DevToolsMenuNotInvokable";
                    ((InvokePattern)pattern).Invoke(); return null;
                }
            } catch(ElementNotAvailableException) { /* Native menus are created asynchronously. */ }
            Thread.Sleep(100);
        }
        return "DevToolsMenuNotAvailable";
    }
    static bool ProcessIdentity(Process process,string exe,long started) {
        try { process.Refresh(); return !process.HasExited && process.StartTime.ToUniversalTime().Ticks==started
            && String.Equals(Path.GetFullPath(process.MainModule.FileName),exe,StringComparison.OrdinalIgnoreCase); }
        catch { return false; }
    }
    static bool LifetimeAlive() {
        if(lifetimeParent==null && lifetimeRegistry==null)return true;
        try {
            if(lifetimeParent==null || lifetimeRegistry==null || !ProcessIdentity(lifetimeParent,lifetimeParentExe,lifetimeParentStarted))return false;
            using(var sha=SHA256.Create())using(var stream=File.OpenRead(lifetimeRegistry))
                return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-","").ToLowerInvariant()==lifetimeRegistryHash;
        } catch { return false; }
    }
    static bool Identity(Process process,string exe,long started) { return LifetimeAlive() && ProcessIdentity(process,exe,started); }
    static void Keys(ushort[] keys) {
        foreach(int key in new[]{0x10,0x11,0x12}) if((GetAsyncKeyState(key)&0x8000)!=0) throw new InvalidOperationException("ModifierKeyHeld");
        var input=new INPUT[keys.Length*2];
        for(int i=0;i<keys.Length;i++)input[i]=new INPUT {type=1,data=new INPUTUNION {keyboard=new KEYBDINPUT {vk=keys[i]}}};
        for(int i=0;i<keys.Length;i++)input[keys.Length+i]=new INPUT {type=1,data=new INPUTUNION {keyboard=new KEYBDINPUT {vk=keys[keys.Length-1-i],flags=2}}};
        // Individual key events are intentionally checked; never retry a partial chord.
        if(SendInput((uint)input.Length,input,Marshal.SizeOf(typeof(INPUT)))!=input.Length) {
            var release=new INPUT[keys.Length];
            for(int i=0;i<keys.Length;i++)release[i]=new INPUT {type=1,data=new INPUTUNION {keyboard=new KEYBDINPUT {vk=keys[keys.Length-1-i],flags=2}}};
            SendInput((uint)release.Length,release,Marshal.SizeOf(typeof(INPUT)));
            throw new InvalidOperationException("InputNotDelivered");
        }
    }
    static bool Acknowledged(AutomationElement root,string marker) {
        var texts=root.FindAll(TreeScope.Descendants,new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Text));
        foreach(AutomationElement text in texts)if(text.Current.Name==marker)return true;
        return false;
    }
    static bool MatchesWatchTarget(int expectedPid,long expectedStart,int pid,long started) {
        return expectedPid==0 || (expectedPid==pid && expectedStart==started);
    }
    static string Apply(string exe,string payload,string hash,string marker,int timeout,string catalog,string catalogHash,bool activateClaude,int watchPid,long watchStart) {
        if(!LifetimeAlive())return "OwnerChanged";
        exe=Path.GetFullPath(exe);
        if(!File.Exists(exe) || !String.Equals(Path.GetFileName(exe),"Claude.exe",StringComparison.OrdinalIgnoreCase))return "InvalidApplication";
        if(catalog!=null) {
            catalog=Path.GetFullPath(catalog);
            var data=new FileInfo(catalog);
            if(!Regex.IsMatch(catalogHash,@"^[a-f0-9]{64}$") || !data.Exists || data.Length<1 || data.Length>8*1024*1024)return "InvalidCatalog";
            using(var sha=SHA256.Create())using(var stream=File.OpenRead(catalog))
                if(BitConverter.ToString(sha.ComputeHash(stream)).Replace("-","").ToLowerInvariant()!=catalogHash)return "CatalogHashMismatch";
        }
        if(!Regex.IsMatch(hash,@"^[a-f0-9]{64}$") || !Regex.IsMatch(marker,@"^CLAUDE_ZH_APPLIED_[a-f0-9]{32}$"))return "InvalidManifest";
        var info=new FileInfo(payload);
        if(!info.Exists || info.Length<1 || info.Length>8*1024*1024)return "InvalidPayload";
        byte[] bytes=File.ReadAllBytes(payload);
        using(var sha=SHA256.Create())if(BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-","").ToLowerInvariant()!=hash)return "PayloadHashMismatch";
        string script=new UTF8Encoding(false,true).GetString(bytes);
        string template=script,manifestMarker=marker;
        string literal="\""+marker+"\"";
        if(script.IndexOf(literal,StringComparison.Ordinal)<0 || script.IndexOf(literal,StringComparison.Ordinal)!=script.LastIndexOf(literal,StringComparison.Ordinal))return "MissingAcknowledgement";
        // Fresh per attempt; the full acknowledgement never appears in the echoed source.
        marker=marker+"_"+Guid.NewGuid().ToString("N");
        int split=marker.Length/2;
        script=script.Replace(literal,"(\""+marker.Substring(0,split)+"\"+\""+marker.Substring(split)+"\")");
        activationRequested=activateClaude;
        // Explicit activation selects a unique visible process by its full
        // executable path. It neither launches Claude nor changes the default
        // foreground-only mode used by an ordinary watcher.
        if(watchWindow!=IntPtr.Zero) {
            Process target;
            try { target=Process.GetProcessById(watchPid); }
            catch(ArgumentException) { return "ApplicationExited"; }
            if(!Identity(target,exe,watchStart) || Pid(watchWindow)!=watchPid)return "ApplicationExited";
            if(WindowKind(watchWindow.ToInt64(),watchPid,target.MainWindowHandle.ToInt64())!=watchKind)return "WindowNotReady";
            watchDocument=DocumentUri(watchWindow,watchPid);
            if(watchDocument==null && watchKind!="setup")return "WindowNotReady";
            var fg=GetForegroundWindow();
            var existingTools=Tools(watchPid);
            if(existingTools.Count>1)return "AmbiguousDevTools";
            if(fg!=watchWindow && !existingTools.Contains(fg)) {
                if(!activateClaude || watchKind=="setup" || Pid(fg)==watchPid)return "DeferredNoForegroundClaude";
                if(FileDialogs(target,exe,watchStart).Count>0)return "ExistingFileDialog";
                SetForegroundWindow(watchWindow);
                var wait=Stopwatch.StartNew();
                while(GetForegroundWindow()!=watchWindow && wait.ElapsedMilliseconds<500)Thread.Sleep(50);
                if(GetForegroundWindow()!=watchWindow)return "ForegroundActivationDenied";
            }
        } else if(activateClaude) {
            var matches=new List<Process>();
            foreach(var candidate in Process.GetProcessesByName("Claude")) {
                try {
                    if(candidate.MainWindowHandle!=IntPtr.Zero && String.Equals(Path.GetFullPath(candidate.MainModule.FileName),exe,StringComparison.OrdinalIgnoreCase))matches.Add(candidate);
                } catch { return "OriginalIdentityUnreadable"; }
            }
            if(matches.Count!=1)return matches.Count==0?"OriginalWindowNotFound":"AmbiguousOriginalWindows";
            var selected=matches[0];
            long selectedStart=selected.StartTime.ToUniversalTime().Ticks;
            if(!MatchesWatchTarget(watchPid,watchStart,selected.Id,selectedStart))return "ApplicationExited";
            var selectedTools=Tools(selected.Id);
            var dialogs=FileDialogs(selected,exe,selectedStart);
            if(!MayActivate(matches.Count,dialogs.Count,selectedTools.Count))return dialogs.Count>0?"ExistingFileDialog":"AmbiguousDevTools";
            IntPtr selectedWindow=selectedTools.Count==1?selectedTools[0]:selected.MainWindowHandle;
            if(!Identity(selected,exe,selectedStart) || (int)Pid(selectedWindow)!=selected.Id || !IsWindowVisible(selectedWindow))return "ApplicationIdentityChanged";
            targetPid=selected.Id; targetStarted=selectedStart;
            SetForegroundWindow(selectedWindow);
            var activationClock=Stopwatch.StartNew();
            while(GetForegroundWindow()!=selectedWindow && activationClock.ElapsedMilliseconds<500)Thread.Sleep(50);
            if(GetForegroundWindow()!=selectedWindow)return "ForegroundActivationDenied";
        }
        IntPtr foreground=GetForegroundWindow();
        observedForegroundPid=(int)Pid(foreground);
        foregroundKind=observedForegroundPid==0?"NoWindow":"OtherApplication";
        Process process;
        try { process=Process.GetProcessById((int)Pid(foreground)); }
        catch { return "DeferredNoForegroundClaude"; }
        long started;
        try { started=process.StartTime.ToUniversalTime().Ticks; }
        catch { return "ApplicationIdentityUnreadable"; }
        if(!Identity(process,exe,started)) {
            if(String.Equals(process.ProcessName,"Claude",StringComparison.OrdinalIgnoreCase))foregroundKind="OtherClaudeOrUnreadable";
            return "DeferredNoForegroundClaude";
        }
        if(!MatchesWatchTarget(watchPid,watchStart,process.Id,started))return "DeferredNoForegroundClaude";
        foregroundKind="OriginalClaude";
        int pid=process.Id;
        targetPid=pid; targetStarted=started;
        var existing=Tools(pid);
        if(existing.Count>1)return "AmbiguousDevTools";
        if(watchWindow!=IntPtr.Zero && foreground!=watchWindow && !existing.Contains(foreground))return "FocusChanged";
        bool opened=existing.Count==0;
        devToolsOpenMethod=opened?"Shortcut":"ExistingWindow";
        if(opened) {
            if(Regex.IsMatch(Title(foreground),@"^(?:DevTools|Developer Tools) - ",RegexOptions.IgnoreCase))return "WrongDevToolsOrigin";
            if(GetForegroundWindow()!=foreground || !Identity(process,exe,started))return "FocusChanged";
            string focusFailure=FocusFrontend(process,exe,started,foreground,timeout);
            if(focusFailure!=null)return focusFailure;
            if(GetForegroundWindow()!=foreground || !Identity(process,exe,started))return "FocusChanged";
            Keys(new ushort[]{0x11,0x12,0x49});
        }
        var clock=Stopwatch.StartNew();
        List<IntPtr> tools=existing;
        bool menuAttempted=false;
        while(tools.Count==0 && clock.ElapsedMilliseconds<timeout) {
            Thread.Sleep(150); if(!Identity(process,exe,started))return "ApplicationExited";
            if(Pid(GetForegroundWindow())!=pid)return "FocusChanged";
            tools=Tools(pid);
            if(tools.Count==0 && !menuAttempted && clock.ElapsedMilliseconds>=3000) {
                menuAttempted=true; devToolsOpenMethod="Menu";
                for(int stage=0;stage<3;stage++) {
                    string failure=OpenDevToolsMenuStage(process,exe,started,foreground,stage);
                    if(failure!=null)return failure;
                }
                tools=Tools(pid);
            }
        }
        if(tools.Count!=1)return tools.Count==0?"DevToolsNotAvailable":"AmbiguousDevTools";
        IntPtr handle=tools[0];
        // Ownership follows the lifetime of this native window, including a focus retry.
        string property="ClaudeZhTools."+manifestMarker;
        if(opened && watchWindow!=IntPtr.Zero)SetProp(handle,property,watchWindow);
        bool ownsTools=opened || (watchWindow!=IntPtr.Zero && GetProp(handle,property)==watchWindow);
        // An existing undocked DevTools window can be behind Claude. UIA SetFocus
        // alone does not activate its top-level window. Switch only within the
        // already-foreground verified Claude process, never from another app.
        if(Pid(GetForegroundWindow())!=pid || !Identity(process,exe,started))return "FocusChanged";
        if(watchWindow!=IntPtr.Zero && GetForegroundWindow()!=watchWindow && GetForegroundWindow()!=handle)return "FocusChanged";
        if(GetForegroundWindow()!=handle) {
            SetForegroundWindow(handle);
            var focusClock=Stopwatch.StartNew();
            while(GetForegroundWindow()!=handle && focusClock.ElapsedMilliseconds<500) {
                if(Pid(GetForegroundWindow())!=pid)return "FocusChanged";
                Thread.Sleep(50);
            }
            if(GetForegroundWindow()!=handle)return "DevToolsNotForeground";
        }
        var root=AutomationElement.FromHandle(handle);
        AutomationElement console=null;
        // Chromium may publish the renderer accessibility tree asynchronously on
        // first UIA access. Wait for controls instead of treating an empty tree
        // immediately after opening DevTools as a missing Console tab.
        while(console==null && clock.ElapsedMilliseconds<timeout) {
            if(!Identity(process,exe,started))return "ApplicationExited";
            if(GetForegroundWindow()!=handle)return "FocusChanged";
            root=AutomationElement.FromHandle(handle);
            var consoleNames=new OrCondition(new PropertyCondition(AutomationElement.NameProperty,"Console"),new PropertyCondition(AutomationElement.NameProperty,"控制台"),new PropertyCondition(AutomationElement.NameProperty,"主控台"));
            var consoleTypes=new OrCondition(new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.TabItem),new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Button));
            // Let the provider filter controls. Reading every log node's Name
            // caused thousands of cross-process UIA calls on a busy Console.
            var nodes=root.FindAll(TreeScope.Descendants,new AndCondition(consoleNames,consoleTypes));
            uiNodes=nodes.Count; tabItems=0; editInputs=0; consoleLabels=0;
            var matches=new List<AutomationElement>();
            var tabIds=new List<string>();
            foreach(AutomationElement node in nodes) {
                var type=node.Current.ControlType;
                if(type==ControlType.TabItem)tabItems++;
                if(!ConsolePanel(node.Current.Name))continue;
                consoleLabels++;
                if(node.Current.ProcessId!=pid || !node.Current.IsEnabled || node.Current.IsOffscreen)continue;
                matches.Add(node);
                tabIds.Add(type==ControlType.TabItem?node.Current.AutomationId:"");
            }
            int chosen=ConsoleTabIndex(tabIds);
            if(chosen>=0)console=matches[chosen];
            else if(matches.Count>1)return "AmbiguousConsole";
            if(console==null)Thread.Sleep(200);
        }
        if(console==null)return "ConsoleTabNotFound";
        if(GetForegroundWindow()!=handle || !Identity(process,exe,started))return "FocusChanged";
        object select;
        if(console.TryGetCurrentPattern(SelectionItemPattern.Pattern,out select))((SelectionItemPattern)select).Select();
        else if(console.Current.ControlType==ControlType.Button && console.TryGetCurrentPattern(InvokePattern.Pattern,out select))((InvokePattern)select).Invoke();
        else return "ConsoleTabNotSelectable";
        AutomationElement prompt=null;
        while(prompt==null && clock.ElapsedMilliseconds<timeout) {
            var edits=root.FindAll(TreeScope.Descendants,new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Edit));
            foreach(AutomationElement edit in edits)if(ConsolePrompt(edit.Current.Name)) { if(prompt!=null)return "AmbiguousConsolePrompt"; prompt=edit; }
            if(prompt==null)Thread.Sleep(150);
        }
        if(prompt==null)return "ConsolePromptNotFound";
        object valueObject;
        if(!prompt.TryGetCurrentPattern(ValuePattern.Pattern,out valueObject))return "ConsoleValuePatternUnavailable";
        var value=(ValuePattern)valueObject;
        string initialValue=value.Current.Value;
        promptReadOnly=value.Current.IsReadOnly; promptValueLength=initialValue.Length; promptValueShape=PromptShape(initialValue);
        if(promptReadOnly)return "ConsolePromptReadOnly";
        resumedOwnPayload=OwnPendingPayload(initialValue,template,manifestMarker);
        if(!EmptyPrompt(initialValue) && !resumedOwnPayload)return "ConsolePromptNotEmpty";
        if(GetForegroundWindow()!=handle || !Identity(process,exe,started))return "FocusChanged";
        prompt.SetFocus();
        var promptFocusClock=Stopwatch.StartNew();
        bool focusVerified=false;
        while(promptFocusClock.ElapsedMilliseconds<2000) {
            if(Pid(GetForegroundWindow())!=pid || !Identity(process,exe,started))return "FocusChanged";
            var focused=AutomationElement.FocusedElement;
            focusStage="PromptFocus"; foregroundIsDevTools=GetForegroundWindow()==handle;
            promptHasFocus=Same(prompt,focused); promptProcessId=prompt.Current.ProcessId;
            focusedProcessId=focused==null?0:focused.Current.ProcessId;
            focusedNameIsPrompt=focused!=null && ConsolePrompt(focused.Current.Name);
            if(MayWrite(promptProcessId==pid && foregroundIsDevTools,promptHasFocus,
                !value.Current.IsReadOnly,prompt.Current.Name,value.Current.Value,template,manifestMarker)) { focusVerified=true; break; }
            Thread.Sleep(100);
        }
        if(!focusVerified)return promptProcessId!=pid?"ConsolePromptProcessMismatch":"ConsoleFocusNotVerified";
        if(!MatchingTools(Title(handle),(int)Pid(handle),pid) || GetForegroundWindow()!=handle)return "FocusChangedBeforeExecute";
        value.SetValue(script);
        var valueClock=Stopwatch.StartNew();
        bool verified=false;
        while(valueClock.ElapsedMilliseconds<5000) {
            focusStage="ValueReadback"; foregroundIsDevTools=GetForegroundWindow()==handle;
            if(!Identity(process,exe,started) || !foregroundIsDevTools)return "FocusChangedBeforeExecute";
            // Chromium can replace its editor accessibility node after SetValue.
            // Resolve the unique current prompt without writing or moving focus;
            // require both exact payload readback and focus on that current node.
            try {
                AutomationElement current=null;
                foreach(AutomationElement edit in root.FindAll(TreeScope.Descendants,new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Edit))) {
                    if(!ConsolePrompt(edit.Current.Name))continue;
                    if(current!=null)return "AmbiguousConsolePrompt";
                    current=edit;
                }
                object currentValue;
                if(current!=null && current.Current.ProcessId==pid && current.Current.IsEnabled && !current.Current.IsOffscreen
                    && current.TryGetCurrentPattern(ValuePattern.Pattern,out currentValue)) {
                    var observed=(ValuePattern)currentValue;
                    string written=observed.Current.Value; writtenValueLength=written.Length;
                    promptHasFocus=Same(current,AutomationElement.FocusedElement);
                    if(!observed.Current.IsReadOnly && EditorMatches(written,script) && promptHasFocus) {
                        prompt=current; value=observed; verified=true; break;
                    }
                }
            } catch(ElementNotAvailableException) { /* Wait for the replacement node. */ }
            Thread.Sleep(100);
        }
        if(!verified)return "ConsoleValueNotVerified";
        // Address Enter only to the verified DevTools HWND, never the foreground chat.
        if(!MatchingTools(Title(handle),(int)Pid(handle),pid) || (watchWindow!=IntPtr.Zero &&
            WindowKind(watchWindow.ToInt64(),pid,process.MainWindowHandle.ToInt64())!=watchKind))return "DevToolsIdentityChanged";
        var priorDialogs=PriorFileDialogs(pid);
        foreach(var prior in priorDialogs)if(IsWindowVisible(prior.Handle))return "ExistingFileDialog";
        // Mark the attempt before sending Enter in case the watcher has to
        // terminate this process before it can read the final JSON result.
        Console.Error.WriteLine("CLAUDE_ZH_SUBMITTING");
        Console.Error.Flush();
        focusStage="BeforeExecute"; foregroundIsDevTools=GetForegroundWindow()==handle;
        promptHasFocus=false;
        for(int focusRetry=0;focusRetry<10;focusRetry++){
            try{ promptHasFocus=Same(prompt,AutomationElement.FocusedElement); }
            catch(ElementNotAvailableException){ Thread.Sleep(100); continue; }
            if(promptHasFocus)break;
            Thread.Sleep(100);
        }
        if(!foregroundIsDevTools || !promptHasFocus)return "FocusChangedBeforeExecute";
        scriptSubmitted=true;
        submittedTools=handle;
        if(!PostMessage(handle,0x100,new IntPtr(0x0D),IntPtr.Zero))return "ExecuteNotDelivered";
        PostMessage(handle,0x101,new IntPtr(0x0D),IntPtr.Zero);
        if(catalog!=null) {
            string failure=SelectCatalog(process,exe,started,catalog,priorDialogs);
            if(failure!=null)return failure;
        }
        clock.Restart();
        focusStage="ReadingAcknowledgement";
        while(clock.ElapsedMilliseconds<timeout) {
            if(!Identity(process,exe,started))return "ApplicationExited";
            bool acknowledged=false;
            if(!IsWindowVisible(handle) || !MatchingTools(Title(handle),(int)Pid(handle),pid))return "DevToolsClosedBeforeAcknowledgement";
            try {
                // The localized main window exposes the same per-attempt receipt as
                // the console. Read it from the original window without moving focus.
                var receiptWindow=watchWindow!=IntPtr.Zero?watchWindow:foreground;
                if(IsWindowVisible(receiptWindow) && Pid(receiptWindow)==pid) {
                    var mainRoot=AutomationElement.FromHandle(receiptWindow);
                    acknowledged=mainRoot.FindFirst(TreeScope.Descendants,
                        new PropertyCondition(AutomationElement.AutomationIdProperty,marker))!=null;
                    if(acknowledged)focusStage=watchKind=="setup"?"SetupWindowAcknowledged":"MainWindowAcknowledged";
                }
                if(!acknowledged && (catalog==null || !opened || GetForegroundWindow()==handle)) {
                    root=AutomationElement.FromHandle(handle);
                    acknowledged=Acknowledged(root,marker);
                }
            }
            catch(ElementNotAvailableException) { Thread.Sleep(200); continue; }
            if(acknowledged) {
                // Close only the exact DevTools window opened by this invocation.
                // Foreground may have moved to another window after the catalog
                // picker closed, so do not require it to still be Claude; the
                // ownership marker and matching title/pid are sufficient.
                if(ownsTools && IsWindowVisible(handle) && MatchingTools(Title(handle),(int)Pid(handle),pid))
                    PostMessage(handle,0x10,IntPtr.Zero,IntPtr.Zero);
                return "Applied";
            }
            Thread.Sleep(200);
        }
        return "ApplicationNotAcknowledged";
    }
    sealed class WatchCandidate {
        public int pid;
        public long ticks;
        public long main;
        public bool elevated;
        public bool fresh;
        public long[] windows;
    }
    sealed class AdapterOutcome {
        public string rawJson;
        public string state = "AdapterError";
        public string errorKind = "";
        public bool scriptSubmitted;
        public int applicationPid;
        public string applicationStartTicks = "0";
    }
    // 常驻看守：用 1 秒轮询替代 PowerShell 脚本循环，减少常驻内存与 CPU。
    // 注入仍由同一 exe 的子进程执行，继承现有的超时、隔离与身份校验。
    sealed class Watcher {
        string sourceExe, payload, payloadSha, marker, catalog, catalogSha;
        int manifestVersion;
        bool activateClaude;
        string buildDir, stopFile, stateFile, reportFile, selfExe;
        int hostPid;
        long hostStartTicks;
        long skipTicks;
        int pollMs = 1000;
        bool selfElevated;
        bool finished;
        bool suspended;
        bool elevationReported;
        string lastState;
        bool lastScriptSubmitted;
        int lastPid;
        string lastTicks = "0";
        DateTime startedAt = DateTime.UtcNow;
        readonly HashSet<string> seen = new HashSet<string>();
        readonly HashSet<string> timedOut = new HashSet<string>();
        readonly Dictionary<string, DateTime> appliedAt = new Dictionary<string, DateTime>();
        readonly Dictionary<string, DateTime> unknownAt = new Dictionary<string, DateTime>();
        readonly Dictionary<string, int> failedAt = new Dictionary<string, int>();
        string observedProcess;
        static readonly HashSet<string> FailureStates = new HashSet<string> {
            "DeferredNoForegroundClaude","FocusChanged","FocusChangedBeforeExecute","ForegroundActivationDenied",
            "DevToolsNotForeground","ApplicationExited","WindowNotReady","FrontendFocusNotVerified",
            "ConsoleFocusNotVerified","ConsoleValueNotVerified","ConsolePromptNotEmpty","ApplicationIdentityChanged",
            "ExistingFileDialog","CatalogDialogNotAvailable","ApplicationNotAcknowledged"
        };

        static string Arg(string[] args, string name) {
            for(int i=0;i<args.Length-1;i++) if(args[i]==name) return args[i+1];
            return null;
        }
        static bool HasArg(string[] args, string name) {
            for(int i=0;i<args.Length;i++) if(args[i]==name) return true;
            return false;
        }
        static string QuoteArg(string value) {
            if(value==null) value="";
            if(value.Length==0) return "\"\"";
            if(!Regex.IsMatch(value,"[\\s\"]")) return value;
            string escaped=Regex.Replace(value,"(\\\\*)\"","$1$1\\\"");
            escaped=Regex.Replace(escaped,"(\\\\+)$","$1$1");
            return "\""+escaped+"\"";
        }
        static string EscapeJson(string value) {
            if(value==null) return "";
            return value.Replace("\\","\\\\").Replace("\"","\\\"").Replace("\r","\\r").Replace("\n","\\n");
        }
        static string UnescapeJson(string value) {
            var sb=new StringBuilder();
            for(int i=0;i<value.Length;i++) {
                char c=value[i];
                if(c!='\\' || i+1>=value.Length) { sb.Append(c); continue; }
                char n=value[++i];
                if(n=='"'||n=='\\'||n=='/') sb.Append(n);
                else if(n=='n') sb.Append('\n');
                else if(n=='r') sb.Append('\r');
                else if(n=='t') sb.Append('\t');
                else if(n=='u' && i+4<value.Length) {
                    try { sb.Append((char)Convert.ToInt32(value.Substring(i+1,4),16)); i+=4; } catch { sb.Append(n); }
                } else sb.Append(n);
            }
            return sb.ToString();
        }
        static string JsonField(string json,string name) {
            var m=Regex.Match(json,"\""+Regex.Escape(name)+"\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"");
            return m.Success?UnescapeJson(m.Groups[1].Value):null;
        }
        static long ReadProcessStartTicks(int pid) {
            if(pid<=0) return 0;
            IntPtr process=OpenProcess(0x1000,false,pid);
            if(process==IntPtr.Zero) return 0;
            try {
                long creation,exit,kernel,user;
                if(!GetProcessTimes(process,out creation,out exit,out kernel,out user)) return 0;
                return DateTime.FromFileTimeUtc(creation).Ticks;
            } finally { CloseHandle(process); }
        }
        static List<int> ClaudeProcessIds() {
            var ids=new List<int>();
            IntPtr snapshot=CreateToolhelp32Snapshot(2,0);
            if(snapshot==new IntPtr(-1)) return ids;
            try {
                var entry=new PROCESSENTRY32(); entry.size=(uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
                if(Process32First(snapshot,ref entry)) do {
                    if(String.Equals(entry.exe,"Claude.exe",StringComparison.OrdinalIgnoreCase)) ids.Add((int)entry.pid);
                } while(Process32Next(snapshot,ref entry));
            } finally { CloseHandle(snapshot); }
            return ids;
        }
        static string FileSha256(string file) {
            using(var sha=SHA256.Create()) using(var stream=File.OpenRead(file))
                return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-","").ToLowerInvariant();
        }
        public Watcher(string[] args) {
            string manifestFile=Arg(args,"-Manifest");
            if(string.IsNullOrEmpty(manifestFile)) throw new Exception("Missing manifest.");
            string manifestText=File.ReadAllText(Path.GetFullPath(manifestFile),Encoding.UTF8);
            var versionMatch=Regex.Match(manifestText,"\"version\"\\s*:\\s*(\\d+)");
            manifestVersion=versionMatch.Success?Int32.Parse(versionMatch.Groups[1].Value):0;
            if(manifestVersion!=1 && manifestVersion!=2) throw new Exception("Unsupported runtime bundle.");
            sourceExe=JsonField(manifestText,"sourceExecutable");
            payload=JsonField(manifestText,"payload");
            payloadSha=JsonField(manifestText,"payloadSha256");
            marker=JsonField(manifestText,"successMarker");
            catalog=JsonField(manifestText,"catalogFile");
            catalogSha=JsonField(manifestText,"catalogSha256");
            if(string.IsNullOrEmpty(sourceExe) || string.IsNullOrEmpty(payload) || string.IsNullOrEmpty(payloadSha) || !Regex.IsMatch(payloadSha,"^[a-f0-9]{64}$") ||
                string.IsNullOrEmpty(marker) || !Regex.IsMatch(marker,"^CLAUDE_ZH_APPLIED_[a-f0-9]{32}$")) throw new Exception("Unsupported runtime bundle.");
            if(!File.Exists(payload) || FileSha256(payload)!=payloadSha) throw new Exception("Runtime payload hash mismatch.");
            if(manifestVersion==2 && (string.IsNullOrEmpty(catalog) || string.IsNullOrEmpty(catalogSha) || !Regex.IsMatch(catalogSha,"^[a-f0-9]{64}$") || !File.Exists(catalog) || FileSha256(catalog)!=catalogSha))
                throw new Exception("Runtime catalog hash mismatch.");
            buildDir=Arg(args,"-BuildDirectory");
            if(string.IsNullOrEmpty(buildDir)) throw new Exception("Missing build directory.");
            buildDir=Path.GetFullPath(buildDir);
            Directory.CreateDirectory(buildDir);
            reportFile=Path.Combine(buildDir,"result.json");
            stopFile=Arg(args,"-StopFile");
            stateFile=Arg(args,"-StateFile");
            string host=Arg(args,"-HostProcessId");
            if(!string.IsNullOrEmpty(host)) Int32.TryParse(host,out hostPid);
            if(hostPid>0) {
                hostStartTicks=ReadProcessStartTicks(hostPid);
                if(hostStartTicks==0) throw new Exception("Host process not found.");
            }
            string skip=Arg(args,"-SkipClaudeStartedThrough");
            if(!string.IsNullOrEmpty(skip)) Int64.TryParse(skip,out skipTicks);
            string poll=Arg(args,"-PollMs");
            if(!string.IsNullOrEmpty(poll)) { int parsed; if(Int32.TryParse(poll,out parsed) && parsed>=50 && parsed<=60000) pollMs=parsed; }
            activateClaude=HasArg(args,"-ActivateClaude");
            selfExe=System.Reflection.Assembly.GetExecutingAssembly().Location;
            selfElevated=(ProcessElevated(Process.GetCurrentProcess().Id)==1);
        }
        bool OwnerAlive() {
            if(hostPid<=0) return true;
            return ReadProcessStartTicks(hostPid)==hostStartTicks;
        }
        bool StopRequested() { return !string.IsNullOrEmpty(stopFile) && File.Exists(stopFile); }
        bool TargetAlive(int pid,long ticks) { return ReadProcessStartTicks(pid)==ticks; }
        void WriteReport() {
            try {
                var sb=new StringBuilder();
                sb.Append("{\"mode\":\"Watch\",\"startedAt\":\"").Append(startedAt.ToString("o")).Append("\"");
                sb.Append(",\"finishedAt\":");
                if(finished) sb.Append("\"").Append(DateTime.UtcNow.ToString("o")).Append("\""); else sb.Append("null");
                sb.Append(",\"state\":");
                if(lastState==null) sb.Append("null"); else sb.Append("\"").Append(EscapeJson(lastState)).Append("\"");
                sb.Append(",\"scriptSubmitted\":").Append(lastScriptSubmitted?"true":"false");
                sb.Append(",\"applicationPid\":").Append(lastPid);
                sb.Append(",\"applicationStartTicks\":\"").Append(EscapeJson(lastTicks ?? "0")).Append("\"");
                sb.Append(",\"skipClaudeStartedThrough\":\"").Append(skipTicks.ToString()).Append("\"");
                sb.Append("}");
                string tmp=reportFile+"."+Process.GetCurrentProcess().Id+".tmp";
                File.WriteAllText(tmp,sb.ToString(),new UTF8Encoding(false));
                if(File.Exists(reportFile)) File.Delete(reportFile);
                File.Move(tmp,reportFile);
            } catch { }
        }
        void EmitSimple(string state,int pid,string extra) {
            lastState=state; lastScriptSubmitted=false;
            if(pid>0) lastPid=pid;
            string json="{\"state\":\""+EscapeJson(state)+"\",\"applicationPid\":"+pid+(string.IsNullOrEmpty(extra)?"":","+extra)+"}";
            Console.WriteLine(json); Console.Out.Flush();
            if(!string.IsNullOrEmpty(stateFile)) { try { File.AppendAllText(stateFile,json+"\n",new UTF8Encoding(false)); } catch { } }
            WriteReport();
        }
        void EmitOutcome(AdapterOutcome outcome) {
            lastState=outcome.state; lastScriptSubmitted=outcome.scriptSubmitted;
            if(outcome.applicationPid>0) lastPid=outcome.applicationPid;
            if(!string.IsNullOrEmpty(outcome.applicationStartTicks)) lastTicks=outcome.applicationStartTicks;
            if(string.IsNullOrEmpty(outcome.rawJson)) outcome.rawJson=BuildSynthetic(outcome);
            Console.WriteLine(outcome.rawJson); Console.Out.Flush();
            if(!string.IsNullOrEmpty(stateFile)) { try { File.AppendAllText(stateFile,outcome.rawJson+"\n",new UTF8Encoding(false)); } catch { } }
            WriteReport();
        }
        static string BuildSynthetic(AdapterOutcome o) {
            return "{\"devToolsOpenMethod\":\"NotRequested\",\"state\":\""+EscapeJson(o.state)+"\",\"errorKind\":\""+EscapeJson(o.errorKind)+"\",\"scriptSubmitted\":"+(o.scriptSubmitted?"true":"false")+",\"applicationPid\":"+o.applicationPid+",\"applicationStartTicks\":\""+EscapeJson(o.applicationStartTicks ?? "0")+"\"}";
        }
        Dictionary<int,List<long>> VisibleWindowsByPid() {
            var map=new Dictionary<int,List<long>>();
            EnumWindows(delegate(IntPtr h,IntPtr unused) {
                if(!IsWindowVisible(h)) return true;
                if(ClassName(h)!="Chrome_WidgetWin_1") return true;
                if(Regex.IsMatch(Title(h),@"^(?:DevTools|Developer Tools) - ",RegexOptions.IgnoreCase)) return true;
                uint pid; GetWindowThreadProcessId(h,out pid);
                int key=(int)pid; List<long> list;
                if(!map.TryGetValue(key,out list)) { list=new List<long>(); map[key]=list; }
                list.Add(h.ToInt64());
                return true;
            },IntPtr.Zero);
            return map;
        }
        List<WatchCandidate> ScanCandidates(Dictionary<int,List<long>> windowsByPid) {
            var list=new List<WatchCandidate>();
            foreach(int pid in ClaudeProcessIds()) {
                try {
                    List<long> windows;
                    if(!windowsByPid.TryGetValue(pid,out windows) || windows.Count==0) continue;
                    string image=ProcessImagePath(pid);
                    if(string.IsNullOrEmpty(image) || !String.Equals(image,sourceExe,StringComparison.OrdinalIgnoreCase)) continue;
                    long ticks=ReadProcessStartTicks(pid);
                    if(ticks==0) continue;
                    long main=0;
                    foreach(long w in windows) { if(GetWindow(new IntPtr(w),4)==IntPtr.Zero) { main=w; break; } }
                    if(main==0) main=windows[0];
                    var c=new WatchCandidate();
                    c.pid=pid; c.ticks=ticks; c.main=main;
                    c.elevated=(ProcessElevated(pid)==1);
                    c.fresh=(ticks>=0 && ticks>(skipTicks+10000000L));
                    c.windows=windows.ToArray();
                    list.Add(c);
                } catch { }
            }
            return list;
        }
        string ClassifyWindow(WatchCandidate c,long window) {
            try {
                string args="--classify-window "+QuoteArg(sourceExe)+" "+c.pid+" "+c.ticks+" "+window+" "+c.main;
                var psi=new ProcessStartInfo(selfExe,args);
                psi.UseShellExecute=false; psi.CreateNoWindow=true; psi.RedirectStandardOutput=true; psi.RedirectStandardError=true;
                using(var child=Process.Start(psi)) {
                    string output="", error="";
                    var tOut=new Thread(delegate() { try { output=child.StandardOutput.ReadToEnd(); } catch { } });
                    var tErr=new Thread(delegate() { try { error=child.StandardError.ReadToEnd(); } catch { } });
                    tOut.IsBackground=true; tErr.IsBackground=true; tOut.Start(); tErr.Start();
                    if(!child.WaitForExit(2000)) { try { child.Kill(); } catch { } return null; }
                    try { child.WaitForExit(); } catch { }
                    try { tOut.Join(1000); tErr.Join(1000); } catch { }
                    if(child.ExitCode!=0) return null;
                    var m=Regex.Match(output,"\"kind\"\\s*:\\s*\"([^\"]+)\"");
                    return m.Success?m.Groups[1].Value:null;
                }
            } catch { return null; }
        }
        AdapterOutcome RunAdapter(WatchCandidate c,long window,string kind) {
            var args=new StringBuilder();
            args.Append(QuoteArg(sourceExe)).Append(' ').Append(QuoteArg(payload)).Append(' ').Append(payloadSha).Append(' ').Append(marker).Append(" 15000");
            if(manifestVersion==2) args.Append(' ').Append(QuoteArg(catalog)).Append(' ').Append(catalogSha);
            args.Append(" --watch-target ").Append(c.pid).Append(' ').Append(c.ticks);
            args.Append(" --watch-window ").Append(window).Append(' ').Append(kind);
            if(activateClaude) args.Append(" --activate-claude");
            var psi=new ProcessStartInfo(selfExe,args.ToString());
            psi.UseShellExecute=false; psi.CreateNoWindow=true; psi.RedirectStandardOutput=true; psi.RedirectStandardError=true;
            Process child=Process.Start(psi);
            string stdout="", stderr="";
            var tOut=new Thread(delegate() { try { stdout=child.StandardOutput.ReadToEnd(); } catch { } });
            var tErr=new Thread(delegate() { try { stderr=child.StandardError.ReadToEnd(); } catch { } });
            tOut.IsBackground=true; tErr.IsBackground=true; tOut.Start(); tErr.Start();
            var clock=Stopwatch.StartNew();
            string cancelled=null;
            try {
                while(!child.WaitForExit(250)) {
                    if(StopRequested() || !OwnerAlive()) { cancelled="OwnerChanged"; break; }
                    if(!TargetAlive(c.pid,c.ticks)) { cancelled="ApplicationExited"; break; }
                    if(clock.ElapsedMilliseconds>=90000) { cancelled="AdapterTimeout"; break; }
                }
                if(cancelled!=null) { try { child.Kill(); } catch { } try { child.WaitForExit(5000); } catch { } }
                else { try { child.WaitForExit(); } catch { } }
            } finally { try { child.Dispose(); } catch { } }
            try { tOut.Join(2000); tErr.Join(2000); } catch { }
            bool submitted=stderr.IndexOf("CLAUDE_ZH_SUBMITTING",StringComparison.Ordinal)>=0;
            if(cancelled!=null) {
                var o=new AdapterOutcome();
                o.state=cancelled; o.errorKind=cancelled; o.scriptSubmitted=submitted; o.applicationPid=c.pid; o.applicationStartTicks=c.ticks.ToString();
                return o;
            }
            string raw=null;
            string[] lines=stdout.Split('\n');
            for(int i=lines.Length-1;i>=0;i--) { string line=lines[i].Trim(); if(line.StartsWith("{") && line.EndsWith("}")) { raw=line; break; } }
            if(string.IsNullOrEmpty(raw)) {
                var o=new AdapterOutcome(); o.state="AdapterError"; o.errorKind=String.IsNullOrWhiteSpace(stdout)?"EmptyAdapterOutput":"InvalidAdapterOutput"; o.scriptSubmitted=submitted; o.applicationPid=c.pid; o.applicationStartTicks=c.ticks.ToString(); return o;
            }
            string state=JsonField(raw,"state");
            if(string.IsNullOrEmpty(state)) {
                var o=new AdapterOutcome(); o.state="AdapterError"; o.errorKind="InvalidAdapterOutput"; o.scriptSubmitted=submitted; o.applicationPid=c.pid; o.applicationStartTicks=c.ticks.ToString(); return o;
            }
            var outcome=new AdapterOutcome();
            outcome.rawJson=raw; outcome.state=state;
            outcome.scriptSubmitted=submitted || Regex.IsMatch(raw,"\"scriptSubmitted\"\\s*:\\s*true");
            outcome.applicationPid=c.pid; outcome.applicationStartTicks=c.ticks.ToString();
            foreach(Match m in Regex.Matches(raw,"\"applicationPid\"\\s*:\\s*(\\d+)")) { int parsed; if(Int32.TryParse(m.Groups[1].Value,out parsed)) outcome.applicationPid=parsed; }
            var ticksMatch=Regex.Match(raw,"\"applicationStartTicks\"\\s*:\\s*\"([^\"]*)\"");
            if(ticksMatch.Success) outcome.applicationStartTicks=ticksMatch.Groups[1].Value;
            return outcome;
        }
        int Loop() {
            while(!StopRequested() && OwnerAlive()) {
                var candidates=ScanCandidates(VisibleWindowsByPid());
                if(candidates.Count==1) {
                    var c=candidates[0];
                    string processKey=c.pid+":"+c.ticks;
                    bool baseline=!c.fresh && observedProcess!=processKey;
                    observedProcess=processKey;
                    var present=new HashSet<string>();
                    bool elevationPending=false;
                    foreach(long window in c.windows) {
                        string key=c.pid+":"+c.ticks+":"+window;
                        present.Add(key);
                        if(baseline) { seen.Add(key); continue; }
                        if(seen.Contains(key)) continue;
                        DateTime at;
                        if(appliedAt.TryGetValue(key,out at) && (DateTime.UtcNow-at).TotalMilliseconds<60000) continue;
                        int fails;
                        if(failedAt.TryGetValue(processKey,out fails) && fails>=3) {
                            if(!suspended) {
                                suspended=true;
                                EmitSimple("InjectionSuspended",c.pid,"\"reason\":\"repeated failures\",\"attempt\":"+fails);
                            }
                            break;
                        }
                        if(!TargetAlive(c.pid,c.ticks)) break;
                        if(c.elevated && !selfElevated) { elevationPending=true; break; }
                        DateTime unknownSince;
                        if(unknownAt.TryGetValue(key,out unknownSince) && (DateTime.UtcNow-unknownSince).TotalMilliseconds<3000) continue;
                        string kind=ClassifyWindow(c,window);
                        if(kind==null) { unknownAt[key]=DateTime.UtcNow; continue; }
                        unknownAt.Remove(key);
                        if(!c.fresh && kind=="main") { seen.Add(key); continue; }
                        if(!MaySchedule(window,c.pid,kind,activateClaude)) continue;
                        if(StopRequested() || !OwnerAlive()) break;
                        EmitSimple("LoadingLanguage",c.pid,"\"windowKind\":\""+EscapeJson(kind)+"\"");
                        var outcome=RunAdapter(c,window,kind);
                        if(outcome.state=="AdapterTimeout" && !outcome.scriptSubmitted && timedOut.Add(key)) { EmitOutcome(outcome); continue; }
                        if(!FailureStates.Contains(outcome.state) || outcome.scriptSubmitted) {
                            seen.Add(key);
                            if(outcome.state=="Applied") { appliedAt[key]=DateTime.UtcNow; failedAt.Remove(processKey); }
                            EmitOutcome(outcome);
                        } else {
                            int count=fails+1;
                            failedAt[processKey]=count;
                            EmitSimple("WaitingForClaude",c.pid,"\"attempt\":"+count);
                        }
                    }
                    if(elevationPending) {
                        if(!elevationReported) {
                            elevationReported=true;
                            EmitSimple("ElevationRequired",c.pid,"\"applicationStartTicks\":\""+c.ticks+"\"");
                        }
                        break;
                    }
                    seen.IntersectWith(present); timedOut.IntersectWith(present);
                    DateTime now=DateTime.UtcNow;
                    foreach(var k in new List<string>(appliedAt.Keys)) {
                        if(!present.Contains(k) || (now-appliedAt[k]).TotalMilliseconds>=60000) appliedAt.Remove(k);
                    }
                    foreach(var k in new List<string>(unknownAt.Keys)) {
                        if(!present.Contains(k) || (now-unknownAt[k]).TotalMilliseconds>=3000) unknownAt.Remove(k);
                    }
                    foreach(var k in new List<string>(failedAt.Keys)) {
                        if(k!=processKey) failedAt.Remove(k);
                    }
                }
                if(suspended) break;
                Thread.Sleep(pollMs);
            }
            finished=true; WriteReport();
            return 0;
        }
        public int Run() {
            string sid="unknown";
            try { using(var identity=WindowsIdentity.GetCurrent()) { if(identity.User!=null) sid=identity.User.Value; } } catch { }
            string hashInput=sid+"|"+sourceExe.ToLowerInvariant();
            string hex;
            using(var sha=SHA256.Create()) hex=BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(hashInput))).Replace("-","");
            Mutex mutex=null; bool owned=false;
            try {
                mutex=new Mutex(false,@"Local\Claude3pZhRuntime-"+hex);
                var deadline=DateTime.UtcNow.AddSeconds(6);
                do {
                    try { owned=mutex.WaitOne(100); } catch(AbandonedMutexException) { owned=true; }
                } while(!owned && hostPid>0 && OwnerAlive() && DateTime.UtcNow<deadline);
                if(!owned) { Console.Error.WriteLine("A runtime localization watcher already owns this application."); return 1; }
                return Loop();
            } finally {
                if(owned) { try { mutex.ReleaseMutex(); } catch { } }
                if(mutex!=null) mutex.Dispose();
            }
        }
    }
    static int checks;
    static void Require(bool condition) { checks++; if(!condition)throw new Exception("SelfTestFailed"); }
    static void SelfTest(int expectedParent=0) {
        Require(DevToolsMenuName(0,"Menu"));
        Require(DevToolsMenuName(0,"菜单"));
        Require(DevToolsMenuName(1,"Developer"));
        Require(DevToolsMenuName(1,"开发者"));
        Require(DevToolsMenuName(2,"Show Dev Tools"));
        Require(!DevToolsMenuName(2,"Show All Dev Tools"));
        Require(!DevToolsMenuName(2,"Enable Main Process Debugger"));
        Require(!DevToolsMenuName(2,"Show Dev Tools for another app"));
        Require(!DevToolsMenuName(0,"New"));
        Require(!DevToolsMenuName(1,"Help"));
        Require(FrontendDocument("app://localhost/epitaxy?coldLaunch=1",5,5,true,true));
        Require(!FrontendDocument("app://localhost.evil/epitaxy",5,5,true,true));
        Require(!FrontendDocument("https://localhost/epitaxy",5,5,true,true));
        Require(!FrontendDocument("app://user@localhost/epitaxy",5,5,true,true));
        Require(!FrontendDocument("app://localhost:1234/epitaxy",5,5,true,true));
        Require(!FrontendDocument("app://localhost/epitaxy",6,5,true,true));
        Require(!FrontendDocument("app://localhost/epitaxy",5,5,false,true));
        Require(!FrontendDocument("app://localhost/epitaxy",5,5,true,false));
        Require(DevToolsTarget("DevTools - app://localhost/new",5,5));
        watchWindow=new IntPtr(10); watchKind="setup";
        Require(RendererKind(null,true,false)=="setup");
        Require(RendererKind(new Uri("app://localhost/"),true,true)=="setup");
        Require(RendererKind(new Uri("app://localhost/setup-desktop-3p"),false,true)=="setup");
        Require(RendererKind(new Uri("app://localhost/new"),false,true)=="main");
        Require(RendererKind(new Uri("app://localhost/new"),true,false)==null);
        Require(RendererKind(null,false,true)==null);
        Require(MatchingTools("DevTools - app://localhost/setup-desktop-3p?opened=1",5,5));
        Require(!MatchingTools("DevTools - app://localhost/setup-desktop-3p-decoy",5,5));
        Require(!MatchingTools("DevTools - app://localhost/new",5,5));
        Require(!MatchingTools("DevTools - app://localhost/setup-desktop-3p",6,5));
        watchKind="main"; watchDocument=new Uri("app://localhost/new");
        Require(MatchingTools("Developer Tools - app://localhost/new",5,5));
        Require(!MatchingTools("DevTools - app://localhost/setup-desktop-3p",5,5));
        watchWindow=IntPtr.Zero; watchKind=null; watchDocument=null;
        Require(!DevToolsTarget("Claude",5,5));
        Require(!DevToolsTarget("DevTools - app://localhost.evil/new",5,5));
        Require(!DevToolsTarget("DevTools - https://example.test/",5,5));
        Require(!DevToolsTarget("DevTools - app://localhost/new",6,5));
        Require(DevToolsTarget("Developer Tools - app://localhost/epitaxy",5,5));
        Require(!DevToolsTarget("Developer Tools - app://localhost.evil/epitaxy",5,5));
        Require(!DevToolsTarget("Developer Tools - https://example.test/",5,5));
        Require(!DevToolsTarget("Developer Tools - app://localhost/epitaxy",6,5));
        Require(!DevToolsTarget("Claude - Developer Tools - app://localhost/epitaxy",5,5));
        Require(MayUseCatalogBackground(true,true,true,1));
        Require(!MayUseCatalogBackground(false,true,true,1));
        Require(!MayUseCatalogBackground(true,false,true,1));
        Require(!MayUseCatalogBackground(true,true,false,1));
        Require(!MayUseCatalogBackground(true,true,true,0));
        Require(!MayUseCatalogBackground(true,true,true,2));
        Require(MayWrite(true,true,true,"Console prompt",""));
        Require(MayWrite(true,true,true,"控制台提示符",""));
        Require(!MayWrite(true,false,true,"Console prompt",""));
        Require(!MayWrite(false,true,true,"Console prompt",""));
        Require(!MayWrite(true,true,true,"Message Claude",""));
        Require(!MayWrite(true,true,true,"Console prompt","unfinished command"));
        Require(!MayWrite(true,true,false,"Console prompt",""));
        Require(ConsolePanel("Console"));
        Require(ConsolePanel("控制台"));
        Require(!ConsolePanel("Console output"));
        Require(!ConsolePanel("Message Claude"));
        Require(ConsoleTabIndex(new[]{"tab-console","tab-console-view"})==0);
        Require(ConsoleTabIndex(new[]{"tab-console-view","tab-console"})==1);
        Require(ConsoleTabIndex(new[]{""})==0);
        Require(ConsoleTabIndex(new[]{"tab-console","tab-console"})==-1);
        Require(ConsoleTabIndex(new[]{"tab-console","unknown"})==-1);
        Require(MayWrite(true,true,true,"Console prompt","\n"));
        Require(MayWrite(true,true,true,"Console prompt","\r\n"));
        Require(!MayWrite(true,true,true,"Console prompt"," "));
        Require(!MayWrite(true,true,true,"Console prompt","\n\n"));
        Require(!MayWrite(true,true,true,"Console prompt","\nunfinished command"));
        Require(!MayWrite(true,true,false,"Console prompt","\n"));
        Require(PromptShape("\r\n")=="single-line-break");
        Require(PromptShape("secret draft")=="content");
        Require(EditorMatches("a\r\nb\r\n","a\nb\n"));
        Require(EditorMatches("a\n\n","a\n"));
        Require(!EditorMatches("a\n\n\n","a\n"));
        Require(!EditorMatches("a ","a"));
        Require(!EditorMatches("different","expected"));
        string fixedMarker="CLAUDE_ZH_APPLIED_"+new string('a',32);
        string template="prefix\nconsole.info(\""+fixedMarker+"\");\nsuffix\n";
        string ack=fixedMarker+"_"+new string('b',32);
        string pending=template.Replace("\""+fixedMarker+"\"","(\""+ack.Substring(0,ack.Length/2)+"\"+\""+ack.Substring(ack.Length/2)+"\")");
        Require(OwnPendingPayload(pending,template,fixedMarker));
        Require(OwnPendingPayload(pending.Replace("\n","\r\n")+"\r\n",template,fixedMarker));
        Require(!OwnPendingPayload(pending+"extra()",template,fixedMarker));
        Require(!OwnPendingPayload(pending.Replace("prefix","changed"),template,fixedMarker));
        Require(!OwnPendingPayload(pending,template,fixedMarker.Replace('a','c')));
        Require(!OwnPendingPayload(template,template,fixedMarker));
        Require(MayWrite(true,true,true,"Console prompt",pending,template,fixedMarker));
        Require(!MayWrite(true,false,true,"Console prompt",pending,template,fixedMarker));
        Require(FileNameField("File name:","1001","1148"));
        Require(FileNameField("文件名(N):","1001",""));
        Require(!FileNameField("Search","1001","search"));
        Require(!FileNameField("Message Claude","", ""));
        Require(OpenFileButton("Open","1"));
        Require(OpenFileButton("打开(&O)",""));
        Require(OpenFileButton("開啟 (&O)",""));
        Require(OpenFileButton("Open (&O)",""));
        Require(!OpenFileButton("Open folder","folder"));
        Require(!OpenFileButton("Send","send"));
        Require(NativeOpenIdentity(true,true,true,true,1,"Button"));
        Require(!NativeOpenIdentity(false,true,true,true,1,"Button"));
        Require(!NativeOpenIdentity(true,true,true,false,1,"Button"));
        Require(!NativeOpenIdentity(true,true,true,true,2,"Button"));
        Require(!NativeOpenIdentity(true,true,true,true,1,"Edit"));
        Require(!NativeOpenIdentity(true,true,false,true,1,"Button"));
        Require(EditorMatches("code;","code;\n"));
        Require(OwnPendingPayload(pending.TrimEnd('\n'),template,fixedMarker));
        Require(MayActivate(1,0,0));
        Require(MayActivate(1,0,1));
        Require(!MayActivate(2,0,1));
        Require(!MayActivate(1,1,1));
        Require(!MayActivate(1,0,2));
        Require(MayUseDialog(true,true,true,true,true));
        Require(!MayUseDialog(false,true,true,true,true));
        Require(!MayUseDialog(true,false,true,true,true));
        Require(!MayUseDialog(true,true,false,true,true));
        Require(!MayUseDialog(true,true,true,false,true));
        Require(!MayUseDialog(true,true,true,true,false));
        Require(MayWaitForDialogVisibility(126,true,false,2999));
        Require(!MayWaitForDialogVisibility(126,true,false,3000));
        Require(!MayWaitForDialogVisibility(126,true,false,5000));
        Require(!MayWaitForDialogVisibility(126,false,false,0));
        Require(!MayWaitForDialogVisibility(126,true,true,0));
        Require(!MayWaitForDialogVisibility(127,true,false,0));
        foreach(int identityBit in new[]{2,4,8,16,32,64})
            Require(!MayWaitForDialogVisibility(126^identityBit,true,false,0));
        Require(OwnedStandardDialog("#32770",10,10));
        Require(!OwnedStandardDialog("#32770",11,10));
        Require(!OwnedStandardDialog("Chrome_WidgetWin_1",10,10));
        var oldDialog=new IntPtr(10);
        var beforeSubmit=new HashSet<DialogKey>{new DialogKey(oldDialog,0)};
        // The old handle remains excluded after it becomes visible.
        Require(!NewCatalogDialog(oldDialog,beforeSubmit));
        Require(NewCatalogDialog(new IntPtr(20),beforeSubmit));
        Require(!NewCatalogDialog(IntPtr.Zero,beforeSubmit));
        Require(MatchesWatchTarget(10,100,10,100));
        Require(!MatchesWatchTarget(10,100,10,101));
        Require(!MatchesWatchTarget(10,100,11,100));
        Require(MatchesWatchTarget(0,0,11,100));
        var self=Process.GetCurrentProcess();
        Require(ProcessImagePath(self.Id)!=null && ProcessImagePath(self.Id).EndsWith("RuntimeConsoleBridge.exe",StringComparison.OrdinalIgnoreCase));
        Require(ProcessElevated(self.Id)==0 || ProcessElevated(self.Id)==1);
        Require(ProcessElevated(0)==-1);
        Require(VisibleWindowHandle(0)==0);
        Require(expectedParent==0?ParentId(Process.GetCurrentProcess().Id)>0:ParentId(Process.GetCurrentProcess().Id)==expectedParent);
    }
    static void Emit(string state,string errorKind) {
            Console.WriteLine("{\"devToolsOpenMethod\":\""+devToolsOpenMethod+"\",\"state\":\""+state+"\",\"errorKind\":\""+errorKind+"\",\"scriptSubmitted\":"+scriptSubmitted.ToString().ToLowerInvariant()+",\"pickerIdentityBits\":"+pickerIdentityBits+",\"pickerVisibilityWaits\":"+pickerVisibilityWaits+",\"pickerForegroundPid\":"+pickerForegroundPid+",\"pickerOwnerPid\":"+pickerOwnerPid+",\"pickerZeroForegroundSamples\":"+pickerZeroForegroundSamples+",\"pickerWindowClass\":\""+pickerWindowClass+"\",\"pickerForegroundKind\":\""+pickerForegroundKind+"\",\"promptProcessId\":"+promptProcessId+",\"focusedProcessId\":"+focusedProcessId+",\"focusedNameIsPrompt\":"+focusedNameIsPrompt.ToString().ToLowerInvariant()+",\"activationRequested\":"+activationRequested.ToString().ToLowerInvariant()+",\"foregroundKind\":\""+foregroundKind+"\",\"observedForegroundPid\":"+observedForegroundPid+",\"applicationPid\":"+targetPid+",\"applicationStartTicks\":\""+targetStarted+"\",\"uiNodes\":"+uiNodes+",\"tabItems\":"+tabItems+",\"editInputs\":"+editInputs+",\"consoleLabels\":"+consoleLabels+",\"promptReadOnly\":"+promptReadOnly.ToString().ToLowerInvariant()+",\"promptValueLength\":"+promptValueLength+",\"promptValueShape\":\""+promptValueShape+"\",\"writtenValueLength\":"+writtenValueLength+",\"resumedOwnPayload\":"+resumedOwnPayload.ToString().ToLowerInvariant()+",\"catalogDialogState\":\""+catalogDialogState+"\",\"filenameCandidates\":"+filenameCandidates+",\"openCandidates\":"+openCandidates+",\"focusStage\":\""+focusStage+"\",\"foregroundIsDevTools\":"+foregroundIsDevTools.ToString().ToLowerInvariant()+",\"promptHasFocus\":"+promptHasFocus.ToString().ToLowerInvariant()+"}");
    }
    [STAThread] public static int Main(string[] args) {
        try {
            if(args.Length>0 && args[0]=="-Watch") {
                try { return new Watcher(args).Run(); }
                catch(Exception error) { Console.Error.WriteLine(error.Message); return 1; }
            }
            if((args.Length==1 || args.Length==2) && args[0]=="--self-test") { SelfTest(args.Length==2?Int32.Parse(args[1]):0); Console.WriteLine("{\"state\":\"SelfTestPassed\",\"cases\":"+checks+",\"uiActions\":0}"); return 0; }
            if(args.Length==6 && args[0]=="--classify-window") {
                using(var target=Process.GetProcessById(Int32.Parse(args[2]))) {
                    string kind=ProcessIdentity(target,Path.GetFullPath(args[1]),Int64.Parse(args[3]))
                        ?WindowKind(Int64.Parse(args[4]),target.Id,Int64.Parse(args[5])):null;
                    Console.WriteLine("{\"state\":\"WindowClassified\",\"kind\":"+(kind==null?"null":"\""+kind+"\"")+"}");
                }
                return 0;
            }
            bool activateClaude=args.Length>0 && args[args.Length-1]=="--activate-claude";
            if(activateClaude)Array.Resize(ref args,args.Length-1);
            int watchPid=0; long watchStart=0;
            if(args.Length>=3 && args[args.Length-3]=="--watch-window") {
                watchWindow=new IntPtr(Int64.Parse(args[args.Length-2])); watchKind=args[args.Length-1];
                if(watchWindow==IntPtr.Zero || (watchKind!="main" && watchKind!="setup"))throw new ArgumentException("Invalid watch window");
                Array.Resize(ref args,args.Length-3);
            }
            if(args.Length>=3 && args[args.Length-3]=="--watch-target") {
                watchPid=Int32.Parse(args[args.Length-2]); watchStart=Int64.Parse(args[args.Length-1]);
                if(watchPid<=0 || watchStart<=0)throw new ArgumentException("Invalid watch target");
                Array.Resize(ref args,args.Length-3);
            }
            if(args.Length>=3 && args[args.Length-3]=="--registry") {
                lifetimeRegistry=Path.GetFullPath(args[args.Length-2]); lifetimeRegistryHash=args[args.Length-1];
                if(!Regex.IsMatch(lifetimeRegistryHash,@"^[a-f0-9]{64}$"))throw new ArgumentException("Invalid registry hash");
                Array.Resize(ref args,args.Length-3);
            }
            if(args.Length>=4 && args[args.Length-4]=="--parent") {
                lifetimeParent=Process.GetProcessById(Int32.Parse(args[args.Length-3]));
                lifetimeParentStarted=Int64.Parse(args[args.Length-2]); lifetimeParentExe=Path.GetFullPath(args[args.Length-1]);
                Array.Resize(ref args,args.Length-4);
            }
            if(args.Length!=5 && args.Length!=7) { Console.WriteLine("{\"state\":\"InvalidArguments\"}"); return 2; }
            string state=Apply(args[0],args[1],args[2],args[3],15000,args.Length==7?args[5]:null,args.Length==7?args[6]:null,activateClaude,watchPid,watchStart);
            Emit(state,"");
            return state=="Applied"?0:3;
        } catch(Exception error) {
            Emit("AdapterError",error.GetType().Name); return 4;
        }
    }
}
