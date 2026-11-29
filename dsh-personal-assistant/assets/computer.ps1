# 只处理标准输入中的固定目标；读取与动作前后都复核前台窗口和控件，不主动抢焦点。
# 例外：x 开头的动作（xfind/xlook/xact/xcapture/xopen）只在本人于设置页打开「电脑操作与截图」免审批后由插件调用。
# 它们会把目标窗口切到前台、按控件身份执行，并且只核验"还是同一个应用窗口实例"（网页跳转会改标题，不再因此作废）。
# 两种模式共同的边界：密码框不读不写，不操作助理自己的窗口。
# 调用方式：默认从标准输入读一个请求、输出一行结果后退出；-Serve 时常驻，逐行读请求、逐行回结果（行首带 @@DSH@@），
# 省掉每一步都要重新启动 PowerShell 的两三秒。
param([switch]$Serve)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false

Add-Type -AssemblyName System.Windows.Forms, System.Drawing, UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class NativeInput {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct MONITORINFOEX {
    public int size; public RECT monitor, work; public uint flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string device;
  }
  public class Display {
    public string name; public int left, top, width, height; public bool primary;
  }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEINPUT mouse; [FieldOffset(0)] public KEYBDINPUT key; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION data; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT rect);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT point);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
  [DllImport("user32.dll", SetLastError=true)] static extern uint SendInput(uint count, INPUT[] input, int size);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern IntPtr GetThreadDpiAwarenessContext();
  [DllImport("user32.dll")] static extern int GetAwarenessFromDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  delegate bool MonitorCallback(IntPtr monitor, IntPtr dc, ref RECT rect, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonitorCallback callback, IntPtr data);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)] static extern bool GetMonitorInfoW(IntPtr monitor, ref MONITORINFOEX info);
  static bool dpiAccurate;
  public static void DpiAware() {
    try { dpiAccurate = SetProcessDpiAwarenessContext(new IntPtr(-4)) || GetAwarenessFromDpiAwarenessContext(GetThreadDpiAwarenessContext()) == 2; }
    catch { dpiAccurate = false; }
  }
  public static bool AccurateDpi() { return dpiAccurate; }
  public static Display[] Displays() {
    var displays = new List<Display>();
    MonitorCallback callback = delegate(IntPtr monitor, IntPtr dc, ref RECT rect, IntPtr data) {
      var info = new MONITORINFOEX(); info.size = Marshal.SizeOf(typeof(MONITORINFOEX));
      if (!GetMonitorInfoW(monitor, ref info)) return false;
      displays.Add(new Display { name = info.device, left = info.monitor.Left, top = info.monitor.Top,
        width = info.monitor.Right - info.monitor.Left, height = info.monitor.Bottom - info.monitor.Top, primary = (info.flags & 1) != 0 });
      return true;
    };
    bool ok = EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, callback, IntPtr.Zero);
    GC.KeepAlive(callback);
    if (!ok || displays.Count == 0 || displays.Count > 16) throw new InvalidOperationException("无法核验显示器布局");
    displays.Sort((a, b) => StringComparer.Ordinal.Compare(a.name, b.name));
    return displays.ToArray();
  }
  public static uint Pid(IntPtr h) { uint pid; GetWindowThreadProcessId(h, out pid); return pid; }
  public static string Title(IntPtr h) { var s = new StringBuilder(2048); GetWindowTextW(h, s, s.Capacity); return s.ToString(); }
  public static string ClassName(IntPtr h) { var s = new StringBuilder(256); GetClassNameW(h, s, s.Capacity); return s.ToString(); }
  public static IntPtr TopAt(int x, int y) { return GetAncestor(WindowFromPoint(new POINT { X=x, Y=y }), 2); }
  public static bool ModifierHeld() { foreach (int vk in new [] { 0x10, 0x11, 0x12, 0x5B, 0x5C }) if ((GetAsyncKeyState(vk) & 0x8000) != 0) return true; return false; }
  public static uint SendUnicode(char c) {
    var a = new INPUT[2];
    a[0].type = 1; a[0].data.key.scan = c; a[0].data.key.flags = 4;
    a[1].type = 1; a[1].data.key.scan = c; a[1].data.key.flags = 4 | 2;
    return SendInput(2, a, Marshal.SizeOf(typeof(INPUT)));
  }
  public static uint Click() {
    var a = new INPUT[2]; a[0].type = 0; a[0].data.mouse.flags = 2; a[1].type = 0; a[1].data.mouse.flags = 4;
    return SendInput(2, a, Marshal.SizeOf(typeof(INPUT)));
  }
  public static uint Wheel(int delta) {
    var a = new INPUT[1]; a[0].type = 0; a[0].data.mouse.flags = 0x0800; a[0].data.mouse.data = unchecked((uint)delta);
    return SendInput(1, a, Marshal.SizeOf(typeof(INPUT)));
  }
  public static uint RightClick() {
    var a = new INPUT[2]; a[0].type = 0; a[0].data.mouse.flags = 8; a[1].type = 0; a[1].data.mouse.flags = 16;
    return SendInput(2, a, Marshal.SizeOf(typeof(INPUT)));
  }
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size);
  delegate bool WindowCallback(IntPtr h, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback, IntPtr data);
  [DllImport("user32.dll")] static extern int GetWindowTextLengthW(IntPtr h);
  /*
    完全操作模式专用：把目标窗口切到前台。
    先走正常的 SetForegroundWindow；被系统前台锁挡住时依次借用前台线程的输入队列、模拟一次 Alt，
    都不行就如实返回 false，由调用方报错而不是在别的窗口上点击。
    只在窗口最小化时才还原，避免把最大化窗口还原成普通大小。
  */
  public static bool Focus(IntPtr h) {
    if (IsIconic(h)) ShowWindow(h, 9);
    if (GetForegroundWindow() == h) return true;
    SetForegroundWindow(h);
    if (GetForegroundWindow() == h) return true;
    uint ignored;
    IntPtr current = GetForegroundWindow();
    uint other = current == IntPtr.Zero ? 0 : GetWindowThreadProcessId(current, out ignored);
    uint self = GetCurrentThreadId();
    bool attached = other != 0 && other != self && AttachThreadInput(self, other, true);
    try { BringWindowToTop(h); SetForegroundWindow(h); }
    finally { if (attached) AttachThreadInput(self, other, false); }
    if (GetForegroundWindow() == h) return true;
    /*
      最后一招：借一次键盘输入解除前台锁。Alt 连按两次（菜单开了又关、互相抵消），
      而且是在切换**之前**按，按键落在原前台窗口上，不会把目标窗口的菜单栏激活。
    */
    for (int i = 0; i < 2; i++) { keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero); }
    SetForegroundWindow(h);
    return GetForegroundWindow() == h;
  }
  /* 窗口真正可见的边界：最大化窗口的 GetWindowRect 含几像素不可见边框，截图要去掉。 */
  public static RECT VisibleBounds(IntPtr h) {
    RECT r;
    if (DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(RECT))) == 0 && r.Right > r.Left && r.Bottom > r.Top) return r;
    GetWindowRect(h, out r);
    return r;
  }
  /* 按 Z 序（最上面的在前）列出可见且有标题的顶层窗口。 */
  public static IntPtr[] TopWindows() {
    var list = new List<IntPtr>();
    WindowCallback callback = delegate(IntPtr h, IntPtr data) {
      if (IsWindowVisible(h) && GetWindowTextLengthW(h) > 0) list.Add(h);
      return true;
    };
    EnumWindows(callback, IntPtr.Zero);
    GC.KeepAlive(callback);
    return list.ToArray();
  }
  // ── 通用操作（截图 + 坐标）：光标、显示器、鼠标键、横向滚动、组合键 ──
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(POINT p, uint flags);
  [DllImport("user32.dll")] static extern uint MapVirtualKeyW(uint code, uint type);
  public static int[] CursorPos() { POINT p; GetCursorPos(out p); return new int[] { p.X, p.Y }; }
  public static string MonitorNameAt(int x, int y) {
    IntPtr monitor = MonitorFromPoint(new POINT { X = x, Y = y }, 2);
    var info = new MONITORINFOEX(); info.size = Marshal.SizeOf(typeof(MONITORINFOEX));
    return GetMonitorInfoW(monitor, ref info) ? info.device : "";
  }
  public static uint MouseButton(uint flags) {
    var a = new INPUT[1]; a[0].type = 0; a[0].data.mouse.flags = flags;
    return SendInput(1, a, Marshal.SizeOf(typeof(INPUT)));
  }
  public static uint HWheel(int delta) {
    var a = new INPUT[1]; a[0].type = 0; a[0].data.mouse.flags = 0x1000; a[0].data.mouse.data = unchecked((uint)delta);
    return SendInput(1, a, Marshal.SizeOf(typeof(INPUT)));
  }
  static bool ExtendedKey(ushort vk) {
    return (vk >= 0x21 && vk <= 0x28) || vk == 0x2C || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C || vk == 0x5D || vk == 0x6F || vk == 0x90;
  }
  public static uint KeyEvent(ushort vk, bool up) {
    var a = new INPUT[1]; a[0].type = 1; a[0].data.key.vk = vk; a[0].data.key.scan = (ushort)MapVirtualKeyW(vk, 0);
    a[0].data.key.flags = (up ? 2u : 0u) | (ExtendedKey(vk) ? 1u : 0u);
    return SendInput(1, a, Marshal.SizeOf(typeof(INPUT)));
  }
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetUserObjectInformationW(IntPtr h, int index, StringBuilder name, int length, out int needed);
  /* 输入桌面是否是普通的 Default 桌面；锁屏、UAC 确认框等安全桌面上截图是黑的、输入也送不进去。 */
  public static bool InputDesktopIsDefault() {
    IntPtr desktop = OpenInputDesktop(0, false, 0x0001);
    if (desktop == IntPtr.Zero) return false;
    try {
      var name = new StringBuilder(256); int needed;
      if (!GetUserObjectInformationW(desktop, 2, name, name.Capacity * 2, out needed)) return false;
      return string.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
    } finally { CloseDesktop(desktop); }
  }
}
'@
[NativeInput]::DpiAware()
$req = $null
$action = ''
$mayHaveExecuted = $false
$AE = [System.Windows.Automation.AutomationElement]
$walker = [System.Windows.Automation.TreeWalker]::RawViewWalker

function Identity([IntPtr]$h) {
  if ($h -eq [IntPtr]::Zero -or -not [NativeInput]::IsWindow($h) -or -not [NativeInput]::IsWindowVisible($h) -or
      [NativeInput]::IsIconic($h) -or -not [NativeInput]::IsWindowEnabled($h)) { throw '目标窗口不存在、不可见、最小化或被弹窗阻挡' }
  $procId = [NativeInput]::Pid($h)
  if ($procId -eq 0) { throw '无法确定窗口进程' }
  $proc = [Diagnostics.Process]::GetProcessById([int]$procId)
  try { $procPath = [string]$proc.MainModule.FileName; $started = [string]$proc.StartTime.ToUniversalTime().Ticks }
  finally { $proc.Dispose() }
  $title = [NativeInput]::Title($h); $className = [NativeInput]::ClassName($h)
  $bounds = New-Object NativeInput+RECT
  if (-not [NativeInput]::GetWindowRect($h, [ref]$bounds) -or [string]::IsNullOrWhiteSpace($procPath) -or
      [string]::IsNullOrWhiteSpace($started) -or [string]::IsNullOrWhiteSpace($title) -or [string]::IsNullOrWhiteSpace($className)) {
    throw '窗口身份或位置不完整，不能猜测'
  }
  return @{ windowId = [string]$h.ToInt64(); pid = [int]$procId; processPath = $procPath; processStartedAt = $started;
    className = $className; title = $title; left = $bounds.Left; top = $bounds.Top;
    width = $bounds.Right - $bounds.Left; height = $bounds.Bottom - $bounds.Top }
}

function Check-Target($expected) {
  if (-not $expected -or [string]::IsNullOrWhiteSpace([string]$expected.windowId)) { throw '缺少已批准的目标窗口' }
  $h = [IntPtr][long]$expected.windowId
  if ([NativeInput]::GetForegroundWindow() -ne $h) { throw '前台窗口已变化，请切回原目标；未抢焦点' }
  $actual = Identity $h
  if ($actual.windowId -ne [string]$expected.windowId -or $actual.pid -ne [int]$expected.pid -or
      -not [string]::Equals($actual.processPath, [string]$expected.processPath, [StringComparison]::OrdinalIgnoreCase) -or
      $actual.processStartedAt -ne [string]$expected.processStartedAt -or $actual.className -cne [string]$expected.className -or
      $actual.title -cne [string]$expected.title -or $actual.left -ne [int]$expected.left -or $actual.top -ne [int]$expected.top -or
      $actual.width -ne [int]$expected.width -or $actual.height -ne [int]$expected.height) { throw '窗口身份、内容标题或位置已变化' }
  if ([NativeInput]::GetForegroundWindow() -ne $h) { throw '核对期间前台窗口已变化' }
  return $actual
}

<#
  完全操作模式的窗口身份：允许最小化（查找阶段还没切前台），标题和位置照实返回。
#>
function Loose-Identity([IntPtr]$h) {
  if ($h -eq [IntPtr]::Zero -or -not [NativeInput]::IsWindow($h)) { throw '目标窗口已经关闭' }
  $procId = [NativeInput]::Pid($h)
  if ($procId -eq 0) { throw '无法确定窗口进程' }
  $proc = [Diagnostics.Process]::GetProcessById([int]$procId)
  try { $procPath = [string]$proc.MainModule.FileName; $started = [string]$proc.StartTime.ToUniversalTime().Ticks }
  finally { $proc.Dispose() }
  $title = [NativeInput]::Title($h); $className = [NativeInput]::ClassName($h)
  $bounds = New-Object NativeInput+RECT
  if (-not [NativeInput]::GetWindowRect($h, [ref]$bounds) -or [string]::IsNullOrWhiteSpace($procPath) -or
      [string]::IsNullOrWhiteSpace($started) -or [string]::IsNullOrWhiteSpace($title) -or [string]::IsNullOrWhiteSpace($className)) {
    throw '窗口身份或位置不完整，不能猜测'
  }
  return @{ windowId = [string]$h.ToInt64(); pid = [int]$procId; processPath = $procPath; processStartedAt = $started;
    className = $className; title = $title; left = $bounds.Left; top = $bounds.Top;
    width = [Math]::Max(1, $bounds.Right - $bounds.Left); height = [Math]::Max(1, $bounds.Bottom - $bounds.Top) }
}

function Is-OwnApp([string]$path) {
  return $path -match '(?i)\\deepseek harness\.exe$' -or $path -match '(?i)\\dsh-pet\\.*\\electron\.exe$'
}

<#
  完全操作模式的目标核验：必须还是同一个应用窗口实例（进程、启动时间、窗口类不变）；
  不在前台就由工具自己切过去 —— 成员在后台跑的时候没有人替它"切回目标窗口"。
#>
function Check-Window($expected) {
  if (-not $expected -or [string]::IsNullOrWhiteSpace([string]$expected.windowId)) { throw '缺少目标窗口，请先 look 或 open' }
  $h = [IntPtr][long]$expected.windowId
  if (-not [NativeInput]::IsWindow($h)) { throw '目标窗口已经关闭，请重新 look 或 open' }
  $before = Loose-Identity $h
  if ($before.pid -ne [int]$expected.pid -or
      -not [string]::Equals($before.processPath, [string]$expected.processPath, [StringComparison]::OrdinalIgnoreCase) -or
      $before.processStartedAt -ne [string]$expected.processStartedAt -or $before.className -cne [string]$expected.className) {
    throw '窗口编号已被别的程序复用，不是原来的应用窗口；请重新 look'
  }
  if (Is-OwnApp $before.processPath) { throw '不能操作助理自己的窗口' }
  if ([NativeInput]::IsIconic($h) -or [NativeInput]::GetForegroundWindow() -ne $h) {
    [void][NativeInput]::Focus($h)
    Start-Sleep -Milliseconds 180
  }
  if ([NativeInput]::GetForegroundWindow() -ne $h) { throw '没能把目标窗口切到前台（系统前台锁拦截）；请手动点一下目标窗口后再试' }
  if (-not [NativeInput]::IsWindowEnabled($h)) { throw '目标窗口被弹窗挡住（不可用），请先处理弹窗' }
  Exit-MenuMode $h
  return (Loose-Identity $h)
}

<# 按进程名（firefox）或标题关键字找顶层窗口：前台优先，其次按 Z 序最上面的；助理自己的窗口不算。 #>
function Find-TopWindow([string]$match, $excluded) {
  $needle = ($match.Trim().ToLowerInvariant()) -replace '\.exe$', ''
  if (-not $needle) { return [IntPtr]::Zero }
  $fg = [NativeInput]::GetForegroundWindow()
  $hits = New-Object 'System.Collections.Generic.List[IntPtr]'
  foreach ($h in [NativeInput]::TopWindows()) {
    try {
      $procId = [int][NativeInput]::Pid($h)
      if (@($excluded) -contains $procId) { continue }
      $proc = [Diagnostics.Process]::GetProcessById($procId)
      try { $name = $proc.ProcessName.ToLowerInvariant(); $path = [string]$proc.MainModule.FileName } finally { $proc.Dispose() }
      if (Is-OwnApp $path) { continue }
      $title = ([NativeInput]::Title($h)).ToLowerInvariant()
      if ($name -eq $needle -or $title.Contains($needle)) { $hits.Add($h) }
    } catch { }
  }
  if ($hits.Count -eq 0) { return [IntPtr]::Zero }
  if ($hits.Contains($fg)) { return $fg }
  return $hits[0]
}

<# 只认三种常见浏览器；default 交给系统默认浏览器。 #>
function Find-Browser([string]$name) {
  $key = if ($name) { $name.Trim().ToLowerInvariant() } else { 'default' }
  if ($key -eq 'default') { return $null }
  $exeName = @{ firefox = 'firefox.exe'; chrome = 'chrome.exe'; edge = 'msedge.exe'; msedge = 'msedge.exe' }[$key]
  if (-not $exeName) { throw '只支持 firefox、chrome、edge 或 default' }
  foreach ($hive in @('HKCU:', 'HKLM:')) {
    try {
      $value = [string](Get-ItemProperty -Path "$hive\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\$exeName" -ErrorAction Stop).'(default)'
      $value = $value.Trim('"')
      if ($value -and (Test-Path -LiteralPath $value)) { return $value }
    } catch { }
  }
  $fallback = @{
    'firefox.exe' = @("$env:ProgramFiles\Mozilla Firefox\firefox.exe", "${env:ProgramFiles(x86)}\Mozilla Firefox\firefox.exe")
    'chrome.exe' = @("$env:ProgramFiles\Google\Chrome\Application\chrome.exe", "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe")
    'msedge.exe' = @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe")
  }[$exeName]
  foreach ($path in $fallback) { if ($path -and (Test-Path -LiteralPath $path)) { return $path } }
  throw "这台电脑上没找到 $name 浏览器"
}

function Get-ScreenLayout {
  if (-not [NativeInput]::AccurateDpi()) { throw '系统未能提供准确的屏幕像素坐标，未截屏' }
  $displays = @([NativeInput]::Displays() | ForEach-Object {
    @{ name = $_.name; left = $_.left; top = $_.top; width = $_.width; height = $_.height; primary = $_.primary }
  })
  return @{ left = [NativeInput]::GetSystemMetrics(76); top = [NativeInput]::GetSystemMetrics(77);
    width = [NativeInput]::GetSystemMetrics(78); height = [NativeInput]::GetSystemMetrics(79); displays = $displays }
}

function Check-Screen($expected) {
  if (-not $expected -or @($expected.displays).Count -lt 1) { throw '缺少已批准的显示器范围' }
  $actual = Get-ScreenLayout
  if ($actual.left -ne [int]$expected.left -or $actual.top -ne [int]$expected.top -or
      $actual.width -ne [int]$expected.width -or $actual.height -ne [int]$expected.height -or
      @($actual.displays).Count -ne @($expected.displays).Count) { throw '显示器范围已变化，未继续' }
  for ($i = 0; $i -lt @($actual.displays).Count; $i++) {
    $a = $actual.displays[$i]; $b = $expected.displays[$i]
    if ($a.name -cne [string]$b.name -or $a.left -ne [int]$b.left -or $a.top -ne [int]$b.top -or
        $a.width -ne [int]$b.width -or $a.height -ne [int]$b.height -or $a.primary -ne [bool]$b.primary) {
      throw '显示器身份或布局已变化，未继续'
    }
  }
  return $actual
}

function Capture-Screen($expectedTarget, $expectedScreen, [int]$maxBytes) {
  $identity = Check-Target $expectedTarget
  $screen = Check-Screen $expectedScreen
  $width = [int]$screen.width; $height = [int]$screen.height
  if ($width -lt 1 -or $height -lt 1 -or $width -gt 8192 -or $height -gt 8192 -or
      ([long]$width * [long]$height) -gt 24000000 -or $maxBytes -lt 1 -or $maxBytes -gt 8000000) { throw '截图范围或大小限制无效' }
  $bitmap = $null; $graphics = $null; $memory = $null; $bytes = $null
  try {
    # 屏幕没有透明通道；使用 RGB 避免 GDI 拷贝后的透明度让画面变成全透明。
    $bitmap = [System.Drawing.Bitmap]::new($width, $height, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.CopyFromScreen([int]$screen.left, [int]$screen.top, 0, 0, [System.Drawing.Size]::new($width, $height), [System.Drawing.CopyPixelOperation]::SourceCopy)
    $memory = [System.IO.MemoryStream]::new()
    $bitmap.Save($memory, [System.Drawing.Imaging.ImageFormat]::Png)
    if ($memory.Length -gt $maxBytes) { throw '截图超过附件大小上限，未保存或发送' }
    $bytes = $memory.ToArray()
    # 前台或显示器在截取期间变化时，不输出图片。
    $identity = Check-Target $expectedTarget
    $screen = Check-Screen $expectedScreen
    return @{ ok = $true; action = 'look'; target = $identity; screen = $screen; pngBase64 = [Convert]::ToBase64String($bytes) }
  } finally {
    if ($bytes) { [Array]::Clear($bytes, 0, $bytes.Length) }
    if ($memory) { $memory.Dispose() }
    if ($graphics) { $graphics.Dispose() }
    if ($bitmap) { $bitmap.Dispose() }
  }
}

function Element-InWindow($element, [IntPtr]$h) {
  $root = $AE::FromHandle($h)
  if (-not $root -or -not $element) { return $false }
  $rootId = ($root.GetRuntimeId() -join ',')
  if ([string]::IsNullOrWhiteSpace($rootId)) { return $false }
  $node = $element
  for ($i = 0; $i -lt 100 -and $node; $i++) {
    if (($node.GetRuntimeId() -join ',') -ceq $rootId) { return $true }
    $node = $walker.GetParent($node)
  }
  return $false
}

function Probe($identity, [string]$kind) {
  $h = [IntPtr][long]$identity.windowId
  if ($kind -eq 'click' -or $kind -eq 'scroll') {
    $x = [int]$req.x; $y = [int]$req.y
    if ($x -lt $identity.left -or $y -lt $identity.top -or $x -ge ($identity.left + $identity.width) -or $y -ge ($identity.top + $identity.height)) { throw '坐标不在目标窗口内' }
    if ([NativeInput]::TopAt($x, $y) -ne $h) { throw '坐标位置被其他窗口遮挡，未操作' }
    $point = New-Object System.Windows.Point -ArgumentList $x, $y
    $element = $AE::FromPoint($point)
  } elseif ($kind -eq 'type' -or $kind -eq 'key') { $element = $AE::FocusedElement }
  else { throw '不支持的控件探测类型' }
  if (-not (Element-InWindow $element $h)) { throw '焦点或坐标不属于目标窗口' }
  $c = $element.Current
  if ($c.IsOffscreen -or -not $c.IsEnabled) { throw '目标控件不可见或不可用' }
  $ids = @($element.GetRuntimeId())
  $r = $c.BoundingRectangle
  if ($ids.Count -eq 0 -or $r.IsEmpty -or $r.Width -le 0 -or $r.Height -le 0) { throw '控件身份或位置不完整' }
  $name = [string]$c.Name
  if ($name.Length -gt 500) { $name = $name.Substring(0, 500) }
  return @{ runtimeId = @($ids); name = $name; type = [string]$c.ControlType.ProgrammaticName; className = [string]$c.ClassName;
    left = [int]$r.X; top = [int]$r.Y; width = [int]$r.Width; height = [int]$r.Height; isPassword = [bool]$c.IsPassword }
}

function Check-Control($expected, $actual) {
  if (-not $expected -or -not $actual -or (($expected.runtimeId -join ',') -cne ($actual.runtimeId -join ',')) -or
      [string]$expected.name -cne $actual.name -or [string]$expected.type -cne $actual.type -or
      [string]$expected.className -cne $actual.className -or [bool]$expected.isPassword -ne $actual.isPassword -or
      [int]$expected.left -ne $actual.left -or [int]$expected.top -ne $actual.top -or
      [int]$expected.width -ne $actual.width -or [int]$expected.height -ne $actual.height) { throw '目标控件已变化，未继续操作' }
}

<#
 按 runtimeId 在目标窗口里找回控件。

 为什么不用坐标：坐标会随滚动/布局变化，而且点坐标必然要抢鼠标。
 runtimeId 是 UIA 给出的稳定身份，同一个控件在多次调用之间不变。
 代价是要走一遍控件树（有节点上限），但几百个节点通常在几十毫秒量级。
#>
function Find-Control($identity, $expected) {
  $h = [IntPtr][long]$identity.windowId
  $root = $AE::FromHandle($h)
  if (-not $root) { throw '目标窗口不支持读取控件' }
  $want = (@($expected.runtimeId) -join ',')
  if (-not $want) { throw '缺少控件身份，请先 look 取得编号' }
  $seen = 0
  $stack = New-Object 'System.Collections.Generic.Stack[object]'
  $stack.Push($root)
  while ($stack.Count -gt 0 -and $seen -lt 6000) {
    $node = $stack.Pop()
    $seen = $seen + 1
    try { $ids = @($node.GetRuntimeId()) } catch { continue }
    if (($ids -join ',') -ceq $want) {
      if (-not (Element-InWindow $node $h)) { throw '控件不在目标窗口内，未操作' }
      $c = $node.Current
      if ($c.IsOffscreen -or -not $c.IsEnabled) { throw '目标控件不可见或不可用' }
      return $node
    }
    try {
      $child = $walker.GetFirstChild($node)
      while ($null -ne $child) { $stack.Push($child); $child = $walker.GetNextSibling($child) }
    } catch { }
  }
  throw '找不到这个控件：界面可能已经变了，请重新 look'
}

<#
  浏览器里当前标签页的网页文档：每个标签页都有一个 Document，后台标签页的是 offscreen。
  以前用 FindFirst 取"第一个 Document"，经常拿到后台标签页，读出来是空的。
  这里按层找、不钻进文档内部，取可见且面积最大的那个。
#>
function Find-WebDocument($root) {
  $queue = New-Object 'System.Collections.Generic.Queue[object]'
  $queue.Enqueue(@($root, 0))
  $best = $null; $bestArea = 0.0; $seen = 0
  while ($queue.Count -gt 0 -and $seen -lt 1500) {
    $item = $queue.Dequeue(); $node = $item[0]; $level = [int]$item[1]; $seen = $seen + 1
    try {
      $c = $node.Current
      if ($level -gt 0 -and $c.ControlType -eq [System.Windows.Automation.ControlType]::Document) {
        $r = $c.BoundingRectangle
        if (-not $c.IsOffscreen -and -not $r.IsEmpty -and $r.Width -gt 0 -and $r.Height -gt 0 -and ($r.Width * $r.Height) -gt $bestArea) {
          $best = $node; $bestArea = $r.Width * $r.Height
        }
        continue
      }
      if ($level -ge 10) { continue }
      $child = $walker.GetFirstChild($node)
      while ($null -ne $child) { $queue.Enqueue(@($child, ($level + 1))); $child = $walker.GetNextSibling($child) }
    } catch { }
  }
  return $best
}

<#
  完全操作模式：按 runtimeId 找回控件，不比对位置（滚动、重排都会变）。
  先在记录位置上直接取（多数情况一次命中，几十毫秒），取不到再按层广度搜索：
  浅层的浏览器外框（标签栏、地址栏）先被找到，后台标签页的网页文档整棵跳过 ——
  以前深度优先会先钻进十几个标签页的网页内容，九千个节点还没走到标签栏就放弃了。
#>
function Find-Element([IntPtr]$h, $expected, [bool]$web) {
  $want = (@($expected.runtimeId) -join ',')
  if (-not $want) { throw '缺少控件身份，请先 look 取得编号' }
  try {
    $cx = [double]$expected.left + [double]$expected.width / 2; $cy = [double]$expected.top + [double]$expected.height / 2
    if ([NativeInput]::TopAt([int]$cx, [int]$cy) -eq $h) {
      $node = $AE::FromPoint((New-Object System.Windows.Point -ArgumentList $cx, $cy))
      for ($i = 0; $i -lt 8 -and $node; $i++) {
        if ((@($node.GetRuntimeId()) -join ',') -ceq $want) { return $node }
        $node = $walker.GetParent($node)
      }
    }
  } catch { }
  $root = $AE::FromHandle($h)
  if (-not $root) { throw '目标窗口不支持读取控件' }
  if ($web) { $doc = Find-WebDocument $root; if ($doc) { $root = $doc } }
  $seen = 0
  $queue = New-Object 'System.Collections.Generic.Queue[object]'
  $queue.Enqueue($root)
  while ($queue.Count -gt 0 -and $seen -lt 6000) {
    $node = $queue.Dequeue()
    $seen = $seen + 1
    try { $ids = @($node.GetRuntimeId()) } catch { continue }
    if (($ids -join ',') -ceq $want) { return $node }
    try {
      $c = $node.Current
      if ($seen -gt 1 -and $c.ControlType -eq [System.Windows.Automation.ControlType]::Document -and $c.IsOffscreen) { continue }
      $child = $walker.GetFirstChild($node)
      while ($null -ne $child) { $queue.Enqueue($child); $child = $walker.GetNextSibling($child) }
    } catch { }
  }
  throw '找不到这个编号对应的控件：页面可能已经跳转或刷新，请重新 look'
}

<# 控件上一个没被别的窗口挡住的点：中心优先，其次左右、上下；不在视口里先尝试滚进来。 #>
function Click-Point($element, [IntPtr]$h) {
  $c = $element.Current
  if ($c.IsOffscreen) {
    try { $element.GetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern).ScrollIntoView(); Start-Sleep -Milliseconds 250; $c = $element.Current } catch { }
  }
  $r = $c.BoundingRectangle
  if ($r.IsEmpty -or $r.Width -le 0 -or $r.Height -le 0) { throw '这个控件现在没有可点击的位置（可能被折叠或滚出页面）' }
  $cx = [int]($r.X + $r.Width / 2); $cy = [int]($r.Y + $r.Height / 2)
  $candidates = @(@($cx, $cy), @([int]($r.X + $r.Width * 0.25), $cy), @([int]($r.X + $r.Width * 0.75), $cy),
    @($cx, [int]($r.Y + $r.Height * 0.3)), @($cx, [int]($r.Y + $r.Height * 0.7)))
  foreach ($p in $candidates) {
    if ([NativeInput]::TopAt($p[0], $p[1]) -eq $h) { return @{ x = $p[0]; y = $p[1] } }
  }
  throw '这个控件被别的窗口挡住了（可能是桌宠或弹窗），未点击'
}

function Check-Point([IntPtr]$h, [int]$x, [int]$y) {
  $b = [NativeInput]::VisibleBounds($h)
  if ($x -lt $b.Left -or $y -lt $b.Top -or $x -ge $b.Right -or $y -ge $b.Bottom) { throw '坐标不在目标窗口内' }
  if ([NativeInput]::TopAt($x, $y) -ne $h) { throw '这个位置被别的窗口挡住了（可能是桌宠或弹窗），未操作' }
  return @{ x = $x; y = $y }
}

<#
  ───── 通用操作（截图 + 坐标），像人一样用整块屏幕 ─────
  坐标都是物理屏幕像素；截图坐标到屏幕坐标的换算在插件侧做，这里只认屏幕坐标。
#>
function Process-PathOf([IntPtr]$h) {
  if ($h -eq [IntPtr]::Zero) { return '' }
  try {
    $p = [Diagnostics.Process]::GetProcessById([int][NativeInput]::Pid($h))
    try { return [string]$p.MainModule.FileName } finally { $p.Dispose() }
  } catch { return '' }
}

function Describe-Window([IntPtr]$h) {
  if ($h -eq [IntPtr]::Zero) { return @{ windowId = ''; title = ''; process = ''; own = $false } }
  $path = Process-PathOf $h
  $id = $null
  try { $id = Loose-Identity $h } catch { }
  return @{ windowId = [string]$h.ToInt64(); title = [NativeInput]::Title($h); process = [IO.Path]::GetFileNameWithoutExtension($path)
    own = (Is-OwnApp $path); pid = $(if ($id) { $id.pid } else { 0 }); processStartedAt = $(if ($id) { $id.processStartedAt } else { '' }) }
}

function Get-DisplayList {
  $sorted = @([NativeInput]::Displays() | Sort-Object @{ Expression = { if ($_.primary) { 0 } else { 1 } } }, @{ Expression = { $_.left } }, @{ Expression = { $_.top } })
  $list = New-Object 'System.Collections.Generic.List[object]'
  for ($i = 0; $i -lt $sorted.Count; $i++) {
    $d = $sorted[$i]
    $list.Add(@{ index = $i + 1; name = $d.name; left = $d.left; top = $d.top; width = $d.width; height = $d.height; primary = $d.primary })
  }
  return $list.ToArray()
}

function Display-At-Point([int]$x, [int]$y, $displays) {
  $name = [NativeInput]::MonitorNameAt($x, $y)
  $hit = @($displays | Where-Object { $_.name -eq $name }) | Select-Object -First 1
  if (-not $hit) { $hit = @($displays | Where-Object { $_.primary }) | Select-Object -First 1 }
  return $hit
}

function Display-Of-Window([IntPtr]$h, $displays) {
  if ($h -eq [IntPtr]::Zero -or [NativeInput]::IsIconic($h)) { return (@($displays | Where-Object { $_.primary }) | Select-Object -First 1) }
  $b = [NativeInput]::VisibleBounds($h)
  return (Display-At-Point ([int](($b.Left + $b.Right) / 2)) ([int](($b.Top + $b.Bottom) / 2)) $displays)
}

<# 焦点若停在窗口菜单栏（菜单模式），按一次 Esc 退出，否则后面的输入会落进菜单。 #>
function Exit-MenuMode([IntPtr]$h) {
  try {
    $f = $AE::FocusedElement
    if ($f -and $f.Current.ControlType -eq [System.Windows.Automation.ControlType]::MenuItem -and (Element-InWindow $f $h)) {
      $parent = $walker.GetParent($f)
      if ($parent -and $parent.Current.ControlType -eq [System.Windows.Automation.ControlType]::MenuBar) {
        [System.Windows.Forms.SendKeys]::SendWait('{ESC}'); Start-Sleep -Milliseconds 120
      }
    }
  } catch { }
}

<#
  助理自己的窗口（DSH 会话、桌宠）抢到前台时，把上一次干活的窗口切回来。
  只在"前台是助理自己"时才动，用户自己切到别的程序不打扰；窗口编号被复用时不切。
#>
function Restore-WorkWindow($work) {
  if (-not $work -or -not $work.windowId) { return }
  $fg = [NativeInput]::GetForegroundWindow()
  if ($fg -ne [IntPtr]::Zero -and -not (Is-OwnApp (Process-PathOf $fg))) { return }
  $h = [IntPtr][long]$work.windowId
  if (-not [NativeInput]::IsWindow($h)) { return }
  try { $id = Loose-Identity $h } catch { return }
  if ($id.pid -ne [int]$work.pid -or $id.processStartedAt -ne [string]$work.processStartedAt) { return }
  [void][NativeInput]::Focus($h)
  Start-Sleep -Milliseconds 220
  Exit-MenuMode $h
}

<# 落点必须在屏幕上，且不能是助理自己的窗口（DSH 会话、桌宠）。 #>
function Check-ScreenPoint([int]$x, [int]$y) {
  $vl = [NativeInput]::GetSystemMetrics(76); $vt = [NativeInput]::GetSystemMetrics(77)
  if ($x -lt $vl -or $y -lt $vt -or $x -ge $vl + [NativeInput]::GetSystemMetrics(78) -or $y -ge $vt + [NativeInput]::GetSystemMetrics(79)) { throw '坐标不在屏幕范围内' }
  $top = [NativeInput]::TopAt($x, $y)
  if (Is-OwnApp (Process-PathOf $top)) {
    throw '这个位置是助理自己的窗口（DSH 会话或桌宠），没有点；请先用 activate 把要操作的窗口切到前面，或换个位置'
  }
}

function Press-Mouse([uint32]$down, [uint32]$up) {
  if ([NativeInput]::MouseButton($down) -ne 1) { throw '系统未接收鼠标按下' }
  Start-Sleep -Milliseconds 30
  if ([NativeInput]::MouseButton($up) -ne 1) { throw '系统未接收鼠标抬起' }
}

<# 锁屏或安全桌面（UAC 确认框）时截图全黑、输入也送不进去：直接说清楚，不在黑屏上瞎点。 #>
function Assert-Unlocked {
  $locked = -not [NativeInput]::InputDesktopIsDefault()
  if (-not $locked) {
    $path = Process-PathOf ([NativeInput]::GetForegroundWindow())
    $locked = $path -match '(?i)\\LockApp\.exe$'
  }
  if ($locked) { throw '电脑现在是锁屏状态（或停在 UAC 确认框这类安全桌面），截图是黑的、键鼠也送不进去；请先解锁电脑再继续' }
}

$script:keyCodes = @{
  'ctrl' = 0x11; 'control' = 0x11; 'alt' = 0x12; 'shift' = 0x10; 'win' = 0x5B; 'windows' = 0x5B; 'meta' = 0x5B; 'super' = 0x5B; 'cmd' = 0x5B
  'enter' = 0x0D; 'return' = 0x0D; 'tab' = 0x09; 'esc' = 0x1B; 'escape' = 0x1B; 'backspace' = 0x08; 'delete' = 0x2E; 'del' = 0x2E
  'insert' = 0x2D; 'ins' = 0x2D; 'home' = 0x24; 'end' = 0x23; 'pageup' = 0x21; 'pgup' = 0x21; 'pagedown' = 0x22; 'pgdn' = 0x22
  'up' = 0x26; 'down' = 0x28; 'left' = 0x25; 'right' = 0x27; 'space' = 0x20; 'capslock' = 0x14; 'printscreen' = 0x2C; 'prtsc' = 0x2C
  'menu' = 0x5D; 'apps' = 0x5D
  ';' = 0xBA; '=' = 0xBB; ',' = 0xBC; '-' = 0xBD; '.' = 0xBE; '/' = 0xBF; '`' = 0xC0; '[' = 0xDB; '\' = 0xDC; ']' = 0xDD; "'" = 0xDE
}
$script:modifierCodes = @(0x11, 0x12, 0x10, 0x5B)

<# "ctrl+shift+t"、"enter"、"win+r" → 虚拟键序列（修饰键在前）。 #>
function Parse-Combo([string]$text) {
  $parts = @(($text.Trim().ToLowerInvariant() -split '\s*\+\s*') | Where-Object { $_ -ne '' })
  if ($parts.Count -lt 1 -or $parts.Count -gt 4) { throw '按键写法无效，例如 enter、ctrl+a、alt+tab、win+r' }
  $codes = New-Object 'System.Collections.Generic.List[int]'
  foreach ($part in $parts) {
    if ($script:keyCodes.ContainsKey($part)) { $codes.Add([int]$script:keyCodes[$part]) }
    elseif ($part -match '^f([1-9]|1[0-9]|2[0-4])$') { $codes.Add(0x6F + [int]$matches[1]) }
    elseif ($part -match '^[a-z0-9]$') { $codes.Add([int][char]$part.ToUpperInvariant()) }
    else { throw ('不认识的按键：' + $part) }
  }
  for ($i = 0; $i -lt $codes.Count - 1; $i++) {
    if ($script:modifierCodes -notcontains $codes[$i]) { throw '组合键里只有最后一个可以是普通键，例如 ctrl+shift+t' }
  }
  return $codes.ToArray()
}

function Send-Combo([int[]]$codes) {
  $down = New-Object 'System.Collections.Generic.List[int]'
  try {
    foreach ($vk in $codes) {
      if ([NativeInput]::KeyEvent([uint16]$vk, $false) -ne 1) { throw '系统未接收按键' }
      $down.Add($vk)
      Start-Sleep -Milliseconds 15
    }
  } finally {
    for ($i = $down.Count - 1; $i -ge 0; $i--) { [void][NativeInput]::KeyEvent([uint16]$down[$i], $true); Start-Sleep -Milliseconds 10 }
  }
}

function Focused-IsPassword {
  try { $f = $AE::FocusedElement; return [bool]($f -and $f.Current.IsPassword) } catch { return $false }
}

<#
  截取一块屏幕矩形并按模型能看的尺寸缩放；zoomSide>0 时把小区域放大（看清小字、验证码）。
  返回区域（屏幕像素）与图片尺寸，插件侧据此把"图上坐标"换算回屏幕坐标。
#>
function Capture-Rect([int]$left, [int]$top, [int]$width, [int]$height, [double]$zoomSide) {
  $vl = [NativeInput]::GetSystemMetrics(76); $vt = [NativeInput]::GetSystemMetrics(77)
  $vr = $vl + [NativeInput]::GetSystemMetrics(78); $vb = $vt + [NativeInput]::GetSystemMetrics(79)
  $x1 = [Math]::Max($left, $vl); $y1 = [Math]::Max($top, $vt)
  $x2 = [Math]::Min($left + $width, $vr); $y2 = [Math]::Min($top + $height, $vb)
  if (($x2 - $x1) -lt 2 -or ($y2 - $y1) -lt 2) { throw '截图区域不在屏幕上' }
  $left = $x1; $top = $y1; $width = $x2 - $x1; $height = $y2 - $y1
  $maxW = [int]$req.maxWidth; if ($maxW -lt 64) { $maxW = 1600 }
  $maxH = [int]$req.maxHeight; if ($maxH -lt 64) { $maxH = 1600 }
  $maxP = [double]$req.maxPixels; if ($maxP -lt 4096) { $maxP = 2400000 }
  $scale = 1.0
  if ($zoomSide -gt 0) { $scale = [Math]::Min(4.0, [Math]::Max(1.0, $zoomSide / [Math]::Min($width, $height))) }
  $scale = [Math]::Min([double]$scale, [Math]::Min([double]$maxW / $width, [double]$maxH / $height))
  $scale = [Math]::Min([double]$scale, [Math]::Sqrt($maxP / ([double]$width * $height)))
  $pw = [Math]::Max(1, [int][Math]::Round($width * $scale)); $ph = [Math]::Max(1, [int][Math]::Round($height * $scale))
  $shot = $null; $sized = $null; $g = $null; $memory = $null; $bytes = $null
  try {
    $shot = [System.Drawing.Bitmap]::new($width, $height, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $g = [System.Drawing.Graphics]::FromImage($shot)
    $g.CopyFromScreen($left, $top, 0, 0, [System.Drawing.Size]::new($width, $height), [System.Drawing.CopyPixelOperation]::SourceCopy)
    $g.Dispose(); $g = $null
    $out = $shot
    if ($pw -ne $width -or $ph -ne $height) {
      $sized = [System.Drawing.Bitmap]::new($pw, $ph, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
      $g = [System.Drawing.Graphics]::FromImage($sized)
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
      $g.DrawImage($shot, 0, 0, $pw, $ph)
      $out = $sized
    }
    $memory = [System.IO.MemoryStream]::new()
    $out.Save($memory, [System.Drawing.Imaging.ImageFormat]::Png)
    $bytes = $memory.ToArray()
    return @{ region = @{ left = $left; top = $top; width = $width; height = $height }; pixelWidth = $pw; pixelHeight = $ph
      pngBase64 = [Convert]::ToBase64String($bytes) }
  } finally {
    if ($bytes) { [Array]::Clear($bytes, 0, $bytes.Length) }
    if ($memory) { $memory.Dispose() }
    if ($g) { $g.Dispose() }
    if ($sized) { $sized.Dispose() }
    if ($shot) { $shot.Dispose() }
  }
}

$script:tree = New-Object 'System.Collections.Generic.List[string]'
# 与 tree 逐行对齐的控件身份，供"不动鼠标"的元素级操作按编号引用。
$script:elements = New-Object 'System.Collections.Generic.List[object]'
$script:truncated = $false
$script:visited = 0
# 精简模式（完全操作模式的网页读取用）：没名字的布局容器不占行、不占层级，只留能看能点的东西。
$script:compact = $false
$script:containerTypes = @('ControlType.Group', 'ControlType.Pane', 'ControlType.Custom', 'ControlType.DataItem', 'ControlType.Table',
  'ControlType.List', 'ControlType.Tree', 'ControlType.DataGrid', 'ControlType.Document', 'ControlType.Header', 'ControlType.Separator',
  'ControlType.Window', 'ControlType.TitleBar', 'ControlType.StatusBar')
function Walk($element, [int]$depth, [int]$maxDepth, [int]$limit, [int]$physical = 0) {
  if ($depth -gt $maxDepth -or $physical -gt 60) {
    try { if ($walker.GetFirstChild($element)) { $script:truncated = $true } } catch { $script:truncated = $true }
    return
  }
  try { $child = $walker.GetFirstChild($element) } catch { $script:truncated = $true; return }
  while ($null -ne $child) {
    if ($script:tree.Count -ge $limit -or $script:visited -ge 6000) { $script:truncated = $true; return }
    $script:visited = $script:visited + 1
    try {
      $c = $child.Current
      $r = $c.BoundingRectangle
      $sized = -not $r.IsEmpty -and $r.Width -gt 0 -and $r.Height -gt 0
      <#
        只跳过"有真实位置却在屏幕外"的节点（后台标签页、滚出视口的元素）。
        Firefox 把零尺寸的布局容器也报成 offscreen：OA 登录框整个包在这样一个空壳里，
        以前一见 offscreen 就整棵剪掉，结果只剩"两个无名 Group"，账号框、验证码框、登录按钮全丢了。
      #>
      if (-not ($c.IsOffscreen -and $sized)) {
        $plain = ([string]$c.Name).Trim()
        $type = [string]$c.ControlType.ProgrammaticName
        <#
          零尺寸的节点（以及精简模式下没名字的布局容器）不占一行，但**继续往下找**。
          网页登录框常包在浮动布局的零高度容器里：以前遇到它就整棵剪掉，
          结果 OA 登录页只读出"两个无名 Group"，账号框、验证码框和登录按钮全丢了。
        #>
        $silent = -not $sized -or ($script:compact -and $plain -eq '' -and $script:containerTypes -contains $type)
        if ($silent) {
          if (-not $c.IsPassword) {
            $deeper = if ($script:compact) { $depth } else { $depth + 1 }
            Walk $child $deeper $maxDepth $limit ($physical + 1)
          }
        } else {
          $name = if ($c.IsPassword) { '受保护输入' } else { $plain }
          if ($name.Length -gt 120) { $name = $name.Substring(0, 120) + '…'; $script:truncated = $true }
          <#
            编号只在**真的进了身份表**时分配。

            曾经的写法是先取 `$script:elements.Count` 当编号、再判断要不要入表，
            于是密码控件（不入表）也占掉一个编号 —— 之后按编号操作会落到**另一个控件**上。
            这种错位不会报错，只会点错东西，所以没拿到身份时统一标 `[-]`。
          #>
          $ids = @($child.GetRuntimeId())
          $label = '[-]'
          if ($ids.Count -gt 0 -and -not $c.IsPassword) {
            $shortName = $plain
            if ($shortName.Length -gt 200) { $shortName = $shortName.Substring(0, 200) }
            $label = '[' + $script:elements.Count + ']'
            # 带上位置与密码标记：与 probe 返回的控件身份同形，执行前的 Check-Control 才能逐字段比对。
            $script:elements.Add(@{ runtimeId = @($ids); name = $shortName
              type = $type; className = [string]$c.ClassName
              left = [int]$r.X; top = [int]$r.Y; width = [int]$r.Width; height = [int]$r.Height
              isPassword = [bool]$c.IsPassword })
          }
          # 行尾线索：输入框当前内容、密码框说明、键盘焦点、无名控件的 id（如验证码图片）。
          $extra = ''
          if (-not $c.IsPassword -and ($type -eq 'ControlType.Edit' -or $type -eq 'ControlType.ComboBox')) {
            try {
              $value = [string]$child.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value
              $value = $value -replace '[\r\n]+', ' '
              if ($value.Length -gt 80) { $value = $value.Substring(0, 80) + '…' }
              $extra += ' value="' + $value + '"'
            } catch { }
          }
          if ($c.IsPassword) { $extra += ' (密码框：交给浏览器已保存的凭据，助理不读不写)' }
          if ($c.HasKeyboardFocus) { $extra += ' *焦点*' }
          if ($script:compact -and $plain -eq '') {
            $hint = ([string]$c.AutomationId).Trim()
            if (-not $hint) { $hint = ([string]$c.ClassName).Trim() }
            if ($hint) { if ($hint.Length -gt 40) { $hint = $hint.Substring(0, 40) }; $extra += ' id=' + $hint }
          }
          $script:tree.Add(('{0}{1} {2} "{3}" @({4},{5},{6}x{7}){8}' -f ('  ' * $depth), $label, $type, $name, [int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height, $extra))
          if (-not $c.IsPassword) { Walk $child ($depth + 1) $maxDepth $limit ($physical + 1) }
        }
      }
      $next = $walker.GetNextSibling($child)
    } catch { $script:truncated = $true; return }
    $child = $next
  }
}

<#
  处理一个请求，返回一行 JSON。

  单次模式与常驻模式共用：每个请求开始时重置读取状态；switch 各分支里的局部变量（$h、$identity…）
  只活在本次调用里，嵌套函数照旧通过动态作用域读到本次的 $req。
#>
function Handle-Request($request) {
  $req = $request
  $action = [string]$req.action
  $mayHaveExecuted = $false
  $result = $null
  $script:tree.Clear(); $script:elements.Clear(); $script:truncated = $false; $script:visited = 0
  $script:compact = $req.compact -eq $true
try {
  if ($action -in @('xlook', 'xact', 'xcapture', 'xopen', 'xshot', 'xdo')) { Assert-Unlocked }
  switch ($action) {
    'snapshot' {
      $h = [NativeInput]::GetForegroundWindow()
      $identity = Identity $h
      if (@($req.excludedPids) -contains $identity.pid -or [NativeInput]::GetForegroundWindow() -ne $h) { throw '前台是助理自身或窗口正在变化' }
      $result = @{ ok = $true; action = $action; target = $identity }
      if ($req.screenshot -eq $true) {
        $result.screen = Get-ScreenLayout
        if ([NativeInput]::GetForegroundWindow() -ne $h) { throw '核对显示器期间前台窗口已变化' }
      }
    }
    'look' {
      if ($req.screenshot -eq $true) {
        $result = Capture-Screen $req.target $req.screen ([int]$req.maxBytes)
        break
      }
      $identity = Check-Target $req.target
      $root = $AE::FromHandle([IntPtr][long]$identity.windowId)
      if (-not $root) { throw '目标窗口不支持读取控件' }
      <#
        网页页面模式：直接把根定位到网页文档（Document），跳过浏览器自己的工具栏、标签栏、地址栏。

        作用不止"少几行"：页面内容的控件是网页元素（按钮/输入框/链接），
        模型按名字就能认出"提交按钮"，不必再根据坐标猜。

        仍然走 UIA，而不是 CDP —— Chrome/Edge 只有在**带 --remote-debugging-port 启动**时才有调试端口，
        对着一个已经在跑的浏览器我们接不上；而 UIA 对正在跑的页面本来就能读到结构。
      #>
      if ($req.webOnly -eq $true) {
        $doc = Find-WebDocument $root
        if (-not $doc) { throw '这个窗口里没有可见的网页文档区域：可能不是浏览器、页面还没加载完，或该应用的网页内容没有暴露无障碍结构（部分 Chromium/Electron 窗口就是这样）' }
        $root = $doc
      }
      if (-not $root) { throw '目标窗口不支持读取控件' }
      $depth = [int]$req.maxDepth; $limit = [int]$req.limit
      if ($depth -lt 1 -or $depth -gt 8 -or $limit -lt 1 -or $limit -gt 150) { throw '读取范围无效' }
      Walk $root 0 $depth $limit
      $identity = Check-Target $req.target
      $result = @{ ok = $true; action = $action; target = $identity; tree = @($script:tree.ToArray())
        elements = @($script:elements.ToArray()); truncated = $script:truncated }
    }
    'probe' {
      $identity = Check-Target $req.target
      $control = Probe $identity ([string]$req.kind)
      $identity = Check-Target $req.target
      $result = @{ ok = $true; action = $action; target = $identity; control = $control }
    }
    { $_ -in @('click', 'scroll', 'type', 'key') } {
      $identity = Check-Target $req.target
      $before = Probe $identity $action
      Check-Control $req.control $before
      if ($before.isPassword -and ($action -eq 'type' -or $action -eq 'key')) { throw '受保护的密码控件不能输入' }
      if ([NativeInput]::ModifierHeld()) { throw '用户正按着修饰键，未操作' }
      $h = [IntPtr][long]$identity.windowId
      switch ($action) {
        'type' {
          $text = [string]$req.text
          if (-not $text -or $text.Length -gt 4000 -or $text -match '[\x00-\x1f\x7f-\x9f]') { throw '普通输入内容无效' }
          foreach ($char in $text.ToCharArray()) {
            [void](Check-Target $req.target)
            $current = Probe $identity 'type'
            if (($current.runtimeId -join ',') -cne ($before.runtimeId -join ',') -or $current.isPassword) { throw '输入期间键盘焦点已变化' }
            if ([NativeInput]::ModifierHeld()) { throw '输入期间用户按下了修饰键，已停止' }
            $mayHaveExecuted = $true
            if ([NativeInput]::SendUnicode($char) -ne 2) { throw '系统未完整接收文字输入' }
          }
        }
        'key' {
          $keys = [string]$req.keys
          if ($keys -notmatch '^(\^|%|\+){0,3}([a-z0-9]|\{(ENTER|ESC|TAB|BACKSPACE|DELETE|UP|DOWN|LEFT|RIGHT|HOME|END|PGUP|PGDN|F([1-9]|1[0-2]))\})$') { throw '不支持的按键序列' }
          [void](Check-Target $req.target)
          Check-Control $req.control (Probe $identity 'key')
          if ([NativeInput]::ModifierHeld()) { throw '用户正按着修饰键，未发送按键' }
          $mayHaveExecuted = $true
          [System.Windows.Forms.SendKeys]::SendWait($keys)
        }
        { $_ -in @('click', 'scroll') } {
          $x = [int]$req.x; $y = [int]$req.y
          if ($action -eq 'scroll' -and ([int]$req.amount -eq 0 -or [Math]::Abs([int]$req.amount) -gt 10)) { throw '滚动格数无效' }
          $mayHaveExecuted = $true
          if (-not [NativeInput]::SetCursorPos($x, $y)) { throw '系统未能移动指针' }
          [void](Check-Target $req.target)
          Check-Control $req.control (Probe $identity $action)
          if ([NativeInput]::ModifierHeld()) { throw '用户正按着修饰键，未继续操作' }
          if ($action -eq 'click') {
            if ([NativeInput]::Click() -ne 2) { throw '系统未完整接收点击' }
          } else {
            $amount = [int]$req.amount
            if ([NativeInput]::Wheel(-$amount * 120) -ne 1) { throw '系统未接收滚动' }
          }
        }
      }
      $identity = Check-Target $req.target
      $after = $null
      try { $after = Probe $identity $action } catch { }
      $result = @{ ok = $true; action = $action; target = $identity; before = $before; after = $after; verified = $false }
    }
    { $_ -in @('invoke', 'setvalue') } {
      <#
        元素级操作：**不移动鼠标、不抢键盘焦点**。

        这是"操作电脑"里质量最高的一层：UIA 直接让控件执行它自己的动作，
        失败会抛异常（不像点坐标那样"点了没反应也不知道"）。
        代价是只有支持对应 Pattern 的控件才行 —— 不支持就如实拒绝，
        并告诉调用方改用 click，而不是偷偷降级成点坐标。
      #>
      $identity = Check-Target $req.target
      $element = Find-Control $identity $req.control
      if ([NativeInput]::ModifierHeld()) { throw '用户正按着修饰键，未操作' }
      $c = $element.Current
      $pattern = ''
      if ($action -eq 'invoke') {
        $mayHaveExecuted = $true
        try { $element.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); $pattern = 'InvokePattern' }
        catch {
          try { $element.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern).Toggle(); $pattern = 'TogglePattern' }
          catch {
            try { $element.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select(); $pattern = 'SelectionItemPattern' }
            catch { throw '这个控件不支持无鼠标操作（没有 Invoke/Toggle/Select 模式），请改用 click 按坐标点击' }
          }
        }
      } else {
        if ($c.IsPassword) { throw '受保护的密码控件不能写入' }
        if ($c.IsReadOnly) { throw '这个控件是只读的，不能写入' }
        $text = [string]$req.text
        if ($text.Length -gt 4000 -or $text -match '[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]') { throw '写入内容无效' }
        $mayHaveExecuted = $true
        $element.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($text)
        $pattern = 'ValuePattern'
      }
      $identity = Check-Target $req.target
      # 明确指出鼠标没动：调用方与用户都能据此判断"没抢你的桌面"。
      $result = @{ ok = $true; action = $action; target = $identity; pattern = $pattern
        mouseMoved = $false; control = @{ runtimeId = @($req.control.runtimeId); name = [string]$c.Name
          type = [string]$c.ControlType.ProgrammaticName }; verified = $false }
    }
    <#
      ───── 完全操作模式（设置页「电脑操作与截图」免审批打开后才会被插件调用）─────
    #>
    'xfind' {
      $match = [string]$req.match
      if (-not $match -or $match.Length -gt 100 -or $match -match '[\x00-\x1f\x7f]') { throw '窗口关键字无效' }
      $found = Find-TopWindow $match @($req.excludedPids)
      if ($found -eq [IntPtr]::Zero) { throw ('没找到匹配「' + $match + '」的窗口；可以先用 open 打开网址或程序') }
      $result = @{ ok = $true; action = $action; target = (Loose-Identity $found) }
    }
    'xlook' {
      $identity = Check-Window $req.target
      $h = [IntPtr][long]$identity.windowId
      $root = $AE::FromHandle($h)
      if (-not $root) { throw '目标窗口不支持读取控件' }
      $docName = $null
      if ($req.webOnly -eq $true) {
        $doc = Find-WebDocument $root
        if (-not $doc) { Start-Sleep -Milliseconds 800; $doc = Find-WebDocument $root }
        if (-not $doc) { throw '这个窗口里还没有可见的网页：页面可能还在加载，稍等一两秒再 look；不是浏览器时去掉 webOnly' }
        $root = $doc
        $docName = [string]$doc.Current.Name
      }
      $depth = [int]$req.maxDepth; $limit = [int]$req.limit
      if ($depth -lt 1 -or $depth -gt 12 -or $limit -lt 1 -or $limit -gt 400) { throw '读取范围无效' }
      Walk $root 0 $depth $limit 0
      if ($req.webOnly -eq $true -and $script:tree.Count -eq 0) {
        # 刚切到前台或刚跳转时 Firefox 的无障碍树可能还没刷新，稍等再读一次。
        Start-Sleep -Milliseconds 900
        $script:tree.Clear(); $script:elements.Clear(); $script:truncated = $false; $script:visited = 0
        $doc = Find-WebDocument ($AE::FromHandle($h))
        if ($doc) { $root = $doc; Walk $root 0 $depth $limit 0 }
      }
      $focus = $null
      try {
        $f = $AE::FocusedElement
        if ($f -and (Element-InWindow $f $h)) {
          $fc = $f.Current
          $focus = ('{0} "{1}"' -f $fc.ControlType.ProgrammaticName, $(if ($fc.IsPassword) { '密码框' } else { ([string]$fc.Name).Trim() }))
        }
      } catch { }
      $result = @{ ok = $true; action = $action; target = (Loose-Identity $h); tree = @($script:tree.ToArray())
        elements = @($script:elements.ToArray()); truncated = $script:truncated; focused = $focus; document = $docName }
    }
    'xact' {
      $identity = Check-Window $req.target
      $h = [IntPtr][long]$identity.windowId
      $kind = [string]$req.kind
      $element = $null
      if ($req.control) { $element = Find-Element $h $req.control ($req.webOnly -eq $true) }
      if ([NativeInput]::ModifierHeld()) { throw '用户正按着修饰键，未操作' }
      $point = $null; $method = $kind
      switch ($kind) {
        { $_ -in @('click', 'double', 'right') } {
          $point = if ($element) { Click-Point $element $h } else { Check-Point $h ([int]$req.x) ([int]$req.y) }
          $mayHaveExecuted = $true
          if (-not [NativeInput]::SetCursorPos($point.x, $point.y)) { throw '系统未能移动指针' }
          Start-Sleep -Milliseconds 40
          if ($kind -eq 'right') {
            if ([NativeInput]::RightClick() -ne 2) { throw '系统未完整接收点击' }
          } else {
            if ([NativeInput]::Click() -ne 2) { throw '系统未完整接收点击' }
            if ($kind -eq 'double') { Start-Sleep -Milliseconds 60; if ([NativeInput]::Click() -ne 2) { throw '系统未完整接收双击' } }
          }
        }
        'scroll' {
          $amount = [int]$req.amount
          if ($amount -eq 0 -or [Math]::Abs($amount) -gt 15) { throw '滚动格数无效' }
          $point = if ($element) { Click-Point $element $h } elseif ($null -ne $req.x) { Check-Point $h ([int]$req.x) ([int]$req.y) } else {
            $b = [NativeInput]::VisibleBounds($h); Check-Point $h ([int](($b.Left + $b.Right) / 2)) ([int](($b.Top + $b.Bottom) / 2)) }
          $mayHaveExecuted = $true
          if (-not [NativeInput]::SetCursorPos($point.x, $point.y)) { throw '系统未能移动指针' }
          if ([NativeInput]::Wheel(-$amount * 120) -ne 1) { throw '系统未接收滚动' }
        }
        { $_ -in @('type', 'setvalue') } {
          $text = [string]$req.text
          if ($text.Length -gt 4000 -or $text -match '[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]') { throw '输入内容无效' }
          if ($element -and $element.Current.IsPassword) { throw '密码框交给浏览器已保存的凭据填充，助理不代输密码' }
          <#
            setvalue 先走无鼠标的 ValuePattern：直接给控件设值，不移动指针也不敲键盘。
            老式网页控件不支持 ValuePattern 时再回退成"聚焦 + 键盘输入"，并如实标注 method。
          #>
          if ($kind -eq 'setvalue' -and $element) {
            try {
              $pattern = $element.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
              if ($pattern.Current.IsReadOnly) { throw '这个控件是只读的' }
              $pattern.SetValue($text)
              $method = 'ValuePattern'
              $mayHaveExecuted = $true
            } catch { $method = 'keyboard-fallback' }
          }
          if ($method -ne 'ValuePattern') {
            if ($element) {
              $focusedOk = $false
              try { $element.SetFocus(); $focusedOk = $true } catch { }
              Start-Sleep -Milliseconds 120
              $now = $AE::FocusedElement
              $same = $false
              try { $same = $now -and ((@($now.GetRuntimeId()) -join ',') -ceq (@($element.GetRuntimeId()) -join ',')) } catch { }
              if (-not $focusedOk -or -not $same) {
                $point = Click-Point $element $h
                $mayHaveExecuted = $true
                [void][NativeInput]::SetCursorPos($point.x, $point.y); Start-Sleep -Milliseconds 40
                [void][NativeInput]::Click(); Start-Sleep -Milliseconds 150
              }
            }
            $now = $AE::FocusedElement
            if (-not $now -or -not (Element-InWindow $now $h)) { throw '键盘焦点不在目标窗口里，未输入' }
            if ($now.Current.IsPassword) { throw '焦点在密码框上：密码交给浏览器已保存的凭据，助理不代输' }
            if ($req.clear -eq $true -or $kind -eq 'setvalue') {
              $mayHaveExecuted = $true
              [System.Windows.Forms.SendKeys]::SendWait('^a'); Start-Sleep -Milliseconds 40
              [System.Windows.Forms.SendKeys]::SendWait('{DELETE}'); Start-Sleep -Milliseconds 40
            }
            $index = 0
            foreach ($char in $text.ToCharArray()) {
              if (($index % 12) -eq 0 -and [NativeInput]::GetForegroundWindow() -ne $h) { throw '输入途中目标窗口失去前台，已停止；前面的字可能已经输入' }
              if ([NativeInput]::ModifierHeld()) { throw '输入途中用户按下了修饰键，已停止' }
              $mayHaveExecuted = $true
              if ([NativeInput]::SendUnicode($char) -ne 2) { throw '系统未完整接收文字输入' }
              Start-Sleep -Milliseconds 6
              $index = $index + 1
            }
            $method = 'keyboard'
          }
        }
        'key' {
          $keys = [string]$req.keys
          if ($keys -notmatch '^(\^|%|\+){0,3}([a-z0-9]|\{(ENTER|ESC|TAB|BACKSPACE|DELETE|UP|DOWN|LEFT|RIGHT|HOME|END|PGUP|PGDN|F([1-9]|1[0-2]))\})$') { throw '不支持的按键序列' }
          if ($element) { try { $element.SetFocus() } catch { }; Start-Sleep -Milliseconds 100 }
          $now = $AE::FocusedElement
          if ($now -and $now.Current.IsPassword -and $keys -notmatch '^\{(ENTER|TAB)\}$') { throw '焦点在密码框上，只允许回车或 Tab' }
          $mayHaveExecuted = $true
          [System.Windows.Forms.SendKeys]::SendWait($keys)
        }
        <#
          以下都是"不移动指针、不抢键盘"的元素级动作：直接调用控件自己支持的无障碍模式。
          把这类动作做成默认路径，才算真正像 agent-desktop 那样后台操作任何程序。
        #>
        'invoke' {
          if (-not $element) { throw 'invoke 需要 look 里的控件编号' }
          $method = ''
          $mayHaveExecuted = $true
          try { $element.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); $method = 'InvokePattern' } catch {
            try { $element.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern).Toggle(); $method = 'TogglePattern' } catch {
              try { $element.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select(); $method = 'SelectionItemPattern' } catch { }
            }
          }
          if (-not $method) { throw '这个控件不支持无鼠标操作（没有 Invoke/Toggle/Select 模式）：需要时改用 click 按坐标点，或在网页里用浏览器通道' }
        }
        'focus' {
          if (-not $element) { throw 'focus 需要 look 里的控件编号' }
          $element.SetFocus(); $method = 'SetFocus'
        }
        'select' {
          if (-not $element) { throw 'select 需要 look 里的控件编号' }
          try { $element.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select(); $method = 'SelectionItemPattern' }
          catch { throw '这个控件不支持直接选中（没有 SelectionItem 模式）' }
        }
        'toggle' {
          if (-not $element) { throw 'toggle 需要 look 里的控件编号' }
          try { $element.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern).Toggle(); $method = 'TogglePattern' }
          catch { throw '这个控件不支持切换（没有 Toggle 模式）' }
        }
        { $_ -in @('check', 'uncheck') } {
          if (-not $element) { throw ($kind + ' 需要 look 里的控件编号') }
          try {
            $pattern = $element.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
            $want = if ($kind -eq 'check') { [System.Windows.Automation.ToggleState]::On } else { [System.Windows.Automation.ToggleState]::Off }
            if ($pattern.Current.ToggleState -eq $want) { $method = 'already-' + $want.ToString() }
            else { $pattern.Toggle(); $method = 'TogglePattern' }
          } catch { throw '这个控件不支持勾选/取消（没有 Toggle 模式）' }
        }
        { $_ -in @('expand', 'collapse') } {
          if (-not $element) { throw ($kind + ' 需要 look 里的控件编号') }
          try {
            $pattern = $element.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
            if ($kind -eq 'expand') { $pattern.Expand() } else { $pattern.Collapse() }
            $method = 'ExpandCollapsePattern'
          } catch { throw '这个控件不支持展开/折叠（没有 ExpandCollapse 模式）' }
        }
        'scrollto' {
          if (-not $element) { throw 'scrollto 需要 look 里的控件编号' }
          try { $element.GetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern).ScrollIntoView(); $method = 'ScrollItemPattern' }
          catch { throw '这个控件不支持滚动到可见（没有 ScrollItem 模式）' }
        }
        'press' {
          $keys = [string]$req.keys
          if ($keys -notmatch '^(\^|%|\+){0,3}([a-z0-9]|\{(ENTER|ESC|TAB|BACKSPACE|DELETE|UP|DOWN|LEFT|RIGHT|HOME|END|PGUP|PGDN|F([1-9]|1[0-2]))\})$') { throw '不支持的按键序列' }
          if ($element) { try { $element.SetFocus() } catch { }; Start-Sleep -Milliseconds 100 }
          $now = $AE::FocusedElement
          if ($now -and $now.Current.IsPassword -and $keys -notmatch '^\{(ENTER|TAB)\}$') { throw '焦点在密码框上，只允许回车或 Tab' }
          $mayHaveExecuted = $true
          [System.Windows.Forms.SendKeys]::SendWait($keys)
        }
        default { throw '不支持的动作' }
      }
      Start-Sleep -Milliseconds 200
      # 纯无障碍模式动作没有移动指针、没有敲键盘：调用方据此判断"这次占用键鼠了吗"。
      $headless = $method -in @('InvokePattern', 'TogglePattern', 'SelectionItemPattern', 'ExpandCollapsePattern', 'ScrollItemPattern',
        'SetFocus', 'ValuePattern', 'already-On', 'already-Off')
      $result = @{ ok = $true; action = $action; kind = $kind; target = (Loose-Identity $h); point = $point; method = $method
        headless = $headless; verified = $false }
    }
    'xcapture' {
      $identity = Check-Window $req.target
      $h = [IntPtr][long]$identity.windowId
      Start-Sleep -Milliseconds 250
      $zoom = $false
      if ($req.control) {
        $element = Find-Element $h $req.control ($req.webOnly -eq $true)
        $c = $element.Current
        if ($c.IsOffscreen) {
          try { $element.GetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern).ScrollIntoView(); Start-Sleep -Milliseconds 250; $c = $element.Current } catch { }
        }
        $r = $c.BoundingRectangle
        if ($r.IsEmpty -or $r.Width -le 0 -or $r.Height -le 0) { throw '这个控件现在没有可截取的区域' }
        $left = [int][Math]::Floor($r.X) - 4; $top = [int][Math]::Floor($r.Y) - 4
        $width = [int][Math]::Ceiling($r.Width) + 8; $height = [int][Math]::Ceiling($r.Height) + 8
        $zoom = $true
      } else {
        $b = [NativeInput]::VisibleBounds($h)
        $left = $b.Left; $top = $b.Top; $width = $b.Right - $b.Left; $height = $b.Bottom - $b.Top
      }
      $vl = [NativeInput]::GetSystemMetrics(76); $vt = [NativeInput]::GetSystemMetrics(77)
      $vr = $vl + [NativeInput]::GetSystemMetrics(78); $vb = $vt + [NativeInput]::GetSystemMetrics(79)
      $x1 = [Math]::Max($left, $vl); $y1 = [Math]::Max($top, $vt)
      $x2 = [Math]::Min($left + $width, $vr); $y2 = [Math]::Min($top + $height, $vb)
      if (($x2 - $x1) -lt 2 -or ($y2 - $y1) -lt 2) { throw '截图区域不在屏幕上' }
      $left = $x1; $top = $y1; $width = $x2 - $x1; $height = $y2 - $y1
      $maxW = [int]$req.maxWidth; if ($maxW -lt 64) { $maxW = 1600 }
      $maxH = [int]$req.maxHeight; if ($maxH -lt 64) { $maxH = 1600 }
      $maxP = [double]$req.maxPixels; if ($maxP -lt 4096) { $maxP = 2400000 }
      $scale = if ($zoom) { [Math]::Min(6.0, [Math]::Max(1.0, 360.0 / $width)) } else { 1.0 }
      $scale = [Math]::Min([double]$scale, [Math]::Min([double]$maxW / $width, [double]$maxH / $height))
      $scale = [Math]::Min([double]$scale, [Math]::Sqrt($maxP / ([double]$width * $height)))
      $pw = [Math]::Max(1, [int][Math]::Round($width * $scale)); $ph = [Math]::Max(1, [int][Math]::Round($height * $scale))
      $shot = $null; $sized = $null; $g = $null; $memory = $null; $bytes = $null
      try {
        $shot = [System.Drawing.Bitmap]::new($width, $height, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
        $g = [System.Drawing.Graphics]::FromImage($shot)
        $g.CopyFromScreen($left, $top, 0, 0, [System.Drawing.Size]::new($width, $height), [System.Drawing.CopyPixelOperation]::SourceCopy)
        $g.Dispose(); $g = $null
        $out = $shot
        if ($pw -ne $width -or $ph -ne $height) {
          $sized = [System.Drawing.Bitmap]::new($pw, $ph, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
          $g = [System.Drawing.Graphics]::FromImage($sized)
          $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
          $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
          $g.DrawImage($shot, 0, 0, $pw, $ph)
          $out = $sized
        }
        $memory = [System.IO.MemoryStream]::new()
        $out.Save($memory, [System.Drawing.Imaging.ImageFormat]::Png)
        $bytes = $memory.ToArray()
        $result = @{ ok = $true; action = $action; target = (Loose-Identity $h); region = @{ left = $left; top = $top; width = $width; height = $height }
          pixelWidth = $pw; pixelHeight = $ph; zoomed = $zoom; pngBase64 = [Convert]::ToBase64String($bytes) }
      } finally {
        if ($bytes) { [Array]::Clear($bytes, 0, $bytes.Length) }
        if ($memory) { $memory.Dispose() }
        if ($g) { $g.Dispose() }
        if ($sized) { $sized.Dispose() }
        if ($shot) { $shot.Dispose() }
      }
    }
    'xopen' {
      $url = [string]$req.url
      if ($url.Length -gt 2000 -or $url -notmatch '^https?://[^\s"<>]+$') { throw '只能打开 http 或 https 网址' }
      $exe = Find-Browser ([string]$req.browser)
      $wanted = if ($exe) { [IO.Path]::GetFileNameWithoutExtension($exe).ToLowerInvariant() } else { '' }
      $browsers = @('firefox', 'chrome', 'msedge', 'iexplore', 'opera', 'brave', '360se', '360chrome', 'qqbrowser', 'sogouexplorer')
      $mayHaveExecuted = $true
      if ($exe) { [void](Start-Process -FilePath $exe -ArgumentList @($url) -PassThru) } else { [void](Start-Process -FilePath $url -PassThru) }
      $found = [IntPtr]::Zero
      $deadline = [DateTime]::UtcNow.AddSeconds(12)
      while ([DateTime]::UtcNow -lt $deadline) {
        Start-Sleep -Milliseconds 400
        $fg = [NativeInput]::GetForegroundWindow()
        if ($fg -eq [IntPtr]::Zero) { continue }
        try {
          $proc = [Diagnostics.Process]::GetProcessById([int][NativeInput]::Pid($fg))
          try { $procName = $proc.ProcessName.ToLowerInvariant() } finally { $proc.Dispose() }
          if (($wanted -and $procName -eq $wanted) -or (-not $wanted -and $browsers -contains $procName)) { $found = $fg; break }
        } catch { }
      }
      if ($found -eq [IntPtr]::Zero -and $wanted) {
        $found = Find-TopWindow $wanted @()
        if ($found -ne [IntPtr]::Zero) { [void][NativeInput]::Focus($found); Start-Sleep -Milliseconds 200 }
      }
      if ($found -eq [IntPtr]::Zero) { throw '已经让浏览器打开网址，但没等到浏览器窗口；稍后用 look 并带 window 参数查看' }
      $result = @{ ok = $true; action = $action; target = (Loose-Identity $found); browser = [string]$exe }
    }
    'xshot' {
      if (-not [NativeInput]::AccurateDpi()) { throw '系统没有提供准确的屏幕像素坐标（DPI 感知失败），不能截图定位' }
      Restore-WorkWindow $req.work
      $displays = @(Get-DisplayList)
      $fg = [NativeInput]::GetForegroundWindow()
      $picked = $null
      if ($req.rect) {
        $shot = Capture-Rect ([int]$req.rect.left) ([int]$req.rect.top) ([int]$req.rect.width) ([int]$req.rect.height) 360
      } else {
        if ($null -ne $req.display) {
          $picked = @($displays | Where-Object { $_.index -eq [int]$req.display }) | Select-Object -First 1
          if (-not $picked) { throw ('没有第 ' + [int]$req.display + ' 个显示器，共 ' + $displays.Count + ' 个') }
        } else { $picked = Display-Of-Window $fg $displays }
        $shot = Capture-Rect $picked.left $picked.top $picked.width $picked.height 0
      }
      $result = @{ ok = $true; action = $action; region = $shot.region; pixelWidth = $shot.pixelWidth; pixelHeight = $shot.pixelHeight
        pngBase64 = $shot.pngBase64; displays = $displays; display = $(if ($picked) { $picked.index } else { $null })
        foreground = (Describe-Window $fg); cursor = [NativeInput]::CursorPos() }
    }
    'xdo' {
      if (-not [NativeInput]::AccurateDpi()) { throw '系统没有提供准确的屏幕像素坐标（DPI 感知失败），不能按坐标操作' }
      $kind = [string]$req.kind
      if ($kind -ne 'activate') { Restore-WorkWindow $req.work }
      if ([NativeInput]::ModifierHeld()) { throw '用户正按着修饰键，未操作' }
      $point = $null; $method = $kind; $settle = 450
      switch ($kind) {
        { $_ -in @('click', 'double', 'right', 'middle', 'move') } {
          $x = [int]$req.x; $y = [int]$req.y
          Check-ScreenPoint $x $y
          $mayHaveExecuted = $true
          if (-not [NativeInput]::SetCursorPos($x, $y)) { throw '系统未能移动指针' }
          Start-Sleep -Milliseconds 60
          # 指针停上去之后再看一次：桌宠这类窗口会在悬停时才接管鼠标。
          if ($kind -ne 'move') { Check-ScreenPoint $x $y }
          switch ($kind) {
            'click' { Press-Mouse 2 4 }
            'double' { Press-Mouse 2 4; Start-Sleep -Milliseconds 70; Press-Mouse 2 4 }
            'right' { Press-Mouse 8 16 }
            'middle' { Press-Mouse 0x20 0x40 }
          }
          $point = @{ x = $x; y = $y }
          if ($kind -eq 'move') { $settle = 150 }
        }
        'drag' {
          $x = [int]$req.x; $y = [int]$req.y; $tx = [int]$req.toX; $ty = [int]$req.toY
          Check-ScreenPoint $x $y
          $mayHaveExecuted = $true
          [void][NativeInput]::SetCursorPos($x, $y); Start-Sleep -Milliseconds 80
          Check-ScreenPoint $x $y
          if ([NativeInput]::MouseButton(2) -ne 1) { throw '系统未接收鼠标按下' }
          try {
            Start-Sleep -Milliseconds 90
            for ($i = 1; $i -le 15; $i++) {
              [void][NativeInput]::SetCursorPos([int]($x + ($tx - $x) * $i / 15), [int]($y + ($ty - $y) * $i / 15))
              Start-Sleep -Milliseconds 18
            }
            Start-Sleep -Milliseconds 80
          } finally { [void][NativeInput]::MouseButton(4) }
          $point = @{ x = $x; y = $y; toX = $tx; toY = $ty }
        }
        'scroll' {
          $amount = [int]$req.amount
          if ($amount -lt 1 -or $amount -gt 25) { throw '滚动格数要在 1–25 之间' }
          if ($null -ne $req.x) {
            $x = [int]$req.x; $y = [int]$req.y
            Check-ScreenPoint $x $y
            [void][NativeInput]::SetCursorPos($x, $y); Start-Sleep -Milliseconds 50
            $point = @{ x = $x; y = $y }
          }
          $mayHaveExecuted = $true
          $received = switch ([string]$req.direction) {
            'up' { [NativeInput]::Wheel($amount * 120) }
            'left' { [NativeInput]::HWheel(-$amount * 120) }
            'right' { [NativeInput]::HWheel($amount * 120) }
            default { [NativeInput]::Wheel(-$amount * 120) }
          }
          if ($received -ne 1) { throw '系统未接收滚动' }
        }
        'type' {
          $text = ([string]$req.text) -replace "`r`n", "`n"
          if (-not $text -or $text.Length -gt 4000 -or $text -match '[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]') { throw '输入内容无效' }
          $fg = [NativeInput]::GetForegroundWindow()
          if ((Describe-Window $fg).own) { throw '键盘焦点在助理自己的窗口上，没有输入；先点一下要输入的地方，或用 activate 切到目标窗口' }
          if (Focused-IsPassword) { throw '焦点在密码框上：密码交给浏览器或系统已保存的凭据，助理不代输' }
          if ($req.clear -eq $true) {
            $mayHaveExecuted = $true
            Send-Combo @(0x11, 0x41); Start-Sleep -Milliseconds 40
            Send-Combo @(0x2E); Start-Sleep -Milliseconds 40
          }
          $index = 0
          foreach ($char in $text.ToCharArray()) {
            if (($index % 12) -eq 0 -and [NativeInput]::GetForegroundWindow() -ne $fg) { throw '输入途中前台窗口变了，已停止；前面的字可能已经输入' }
            if ([NativeInput]::ModifierHeld()) { throw '输入途中用户按下了修饰键，已停止' }
            $mayHaveExecuted = $true
            if ($char -eq "`n") { Send-Combo @(0x0D) }
            elseif ($char -eq "`t") { Send-Combo @(0x09) }
            elseif ([NativeInput]::SendUnicode($char) -ne 2) { throw '系统未完整接收文字输入' }
            Start-Sleep -Milliseconds 6
            $index = $index + 1
          }
        }
        'key' {
          $codes = @(Parse-Combo ([string]$req.keys))
          $systemWide = ($codes -contains 0x12) -or ($codes -contains 0x5B)
          $fg = [NativeInput]::GetForegroundWindow()
          if (-not $systemWide -and (Describe-Window $fg).own) { throw '前台是助理自己的窗口，没有按键；先点一下目标窗口，或用 activate 切过去' }
          $last = $codes[$codes.Count - 1]
          $plainChar = (($last -ge 0x30 -and $last -le 0x5A) -or ($last -ge 0xBA -and $last -le 0xDE) -or $last -eq 0x20) -and
            -not (($codes -contains 0x11) -or ($codes -contains 0x12) -or ($codes -contains 0x5B))
          $paste = ($codes -contains 0x11) -and $last -eq 0x56
          if (($plainChar -or $paste) -and (Focused-IsPassword)) { throw '焦点在密码框上，不能往里输入字符或粘贴' }
          $mayHaveExecuted = $true
          Send-Combo $codes
        }
        'wait' {
          $seconds = [double]$req.seconds
          if ($seconds -lt 0.1 -or $seconds -gt 15) { throw '等待时间要在 0.1–15 秒之间' }
          Start-Sleep -Milliseconds ([int]($seconds * 1000))
          $settle = 0
        }
        'activate' {
          $match = [string]$req.match
          if (-not $match -or $match.Length -gt 100 -or $match -match '[\x00-\x1f\x7f]') { throw '窗口关键字无效' }
          $found = Find-TopWindow $match @()
          if ($found -eq [IntPtr]::Zero) { throw ('没找到匹配「' + $match + '」的窗口；可以先打开它（open 网址，或按 win 键搜索程序）') }
          $mayHaveExecuted = $true
          [void][NativeInput]::Focus($found)
          Start-Sleep -Milliseconds 250
          if ([NativeInput]::GetForegroundWindow() -ne $found) { throw '没能把这个窗口切到前台（系统前台锁拦截）；请手动点一下它' }
          Exit-MenuMode $found
          $method = [NativeInput]::Title($found)
        }
        default { throw '不支持的动作' }
      }
      if ($settle -gt 0) { Start-Sleep -Milliseconds $settle }
      $fg = [NativeInput]::GetForegroundWindow()
      $result = @{ ok = $true; action = $action; kind = $kind; point = $point; method = $method; foreground = (Describe-Window $fg)
        cursor = [NativeInput]::CursorPos(); verified = $false }
      if ($req.after -eq $true) {
        $displays = @(Get-DisplayList)
        $picked = if ($point) { Display-At-Point $point.x $point.y $displays } else { Display-Of-Window $fg $displays }
        $shot = Capture-Rect $picked.left $picked.top $picked.width $picked.height 0
        $result.shot = @{ region = $shot.region; pixelWidth = $shot.pixelWidth; pixelHeight = $shot.pixelHeight; pngBase64 = $shot.pngBase64; display = $picked.index }
        $result.displays = $displays
      }
    }
    default { throw '不支持的电脑操作' }
  }
} catch {
  $result = @{ ok = $false; action = $action; error = $_.Exception.Message; mayHaveExecuted = $mayHaveExecuted }
}
  return ($result | ConvertTo-Json -Depth 20 -Compress)
}

if ($Serve) {
  # 常驻：逐行读请求、逐行回结果；只认带标记的行，避免任何杂散输出被当成结果。
  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    if ($line.Trim() -eq '') { continue }
    $json = $null
    try {
      $json = [string](@(Handle-Request ($line | ConvertFrom-Json)) | Select-Object -Last 1)
    } catch {
      $json = (@{ ok = $false; error = ('请求处理失败：' + $_.Exception.Message); mayHaveExecuted = $false } | ConvertTo-Json -Compress)
    }
    [Console]::Out.WriteLine('@@DSH@@' + $json)
    [Console]::Out.Flush()
  }
} else {
  Handle-Request ([Console]::In.ReadToEnd() | ConvertFrom-Json)
}
