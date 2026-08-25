import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const name = 'python-manager';
const inject = ['webServer'];
const API_PATH = '/api/python-manager/data';

// pid -> { cpuTicks, ts } for delta-based CPU sampling
const previous = new Map();

// 简单 TTL 缓存：同一工作区的短时间重复请求直接返回缓存，避免每次都重跑 PowerShell 采集
let apiCache = { key: '', data: null, ts: 0 };
const CACHE_TTL = 1500;

async function run(cmd, args, timeout = 10000) {
  try {
    const { stdout } = await execFileAsync(cmd, args, {
      windowsHide: true,
      timeout,
      maxBuffer: 8 * 1024 * 1024,
    });
    return stdout;
  } catch {
    return '';
  }
}

function parseJsonList(raw) {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

/**
 * 采集 Python 进程。关键：通过 P/Invoke 读进程 PEB 拿真实工作目录（cwd），
 * 否则相对路径的命令行（python exp_displacement\x.py）无法判断属于哪个目录。
 */
async function collectPythonProcesses() {
  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
if (-not ('DshProcCwd' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class DshProcCwd {
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern IntPtr OpenProcess(uint a, bool b, int pid);
  [DllImport("kernel32.dll")]
  static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out IntPtr read);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr h);
  [StructLayout(LayoutKind.Sequential)]
  struct PBI { public IntPtr ExitStatus; public IntPtr PebBaseAddress; public IntPtr AffinityMask; public IntPtr BasePriority; public IntPtr UniqueProcessId; public IntPtr InheritedFromUniqueProcessId; }
  [DllImport("ntdll.dll")]
  static extern int NtQueryInformationProcess(IntPtr h, int cls, out PBI pbi, int len, out int ret);
  static IntPtr ReadPtr(IntPtr h, IntPtr b, long o) {
    byte[] x = new byte[IntPtr.Size]; IntPtr r;
    if (!ReadProcessMemory(h, new IntPtr(b.ToInt64()+o), x, x.Length, out r)) return IntPtr.Zero;
    return IntPtr.Size==8 ? new IntPtr(BitConverter.ToInt64(x,0)) : new IntPtr(BitConverter.ToInt32(x,0));
  }
  public static string GetCwd(int pid) {
    IntPtr h = OpenProcess(0x0410, false, pid); // QUERY_INFORMATION | VM_READ
    if (h == IntPtr.Zero) return null;
    try {
      PBI pbi; int ret;
      if (NtQueryInformationProcess(h, 0, out pbi, Marshal.SizeOf(typeof(PBI)), out ret) != 0) return null;
      IntPtr pp = ReadPtr(h, pbi.PebBaseAddress, 0x20);
      if (pp == IntPtr.Zero) return null;
      byte[] lb = new byte[2]; IntPtr r;
      if (!ReadProcessMemory(h, new IntPtr(pp.ToInt64()+0x38), lb, 2, out r)) return null;
      int l = BitConverter.ToInt16(lb,0);
      if (l <= 0 || l > 4096) return null;
      IntPtr buf = ReadPtr(h, pp, 0x40);
      if (buf == IntPtr.Zero) return null;
      byte[] data = new byte[l];
      if (!ReadProcessMemory(h, buf, data, l, out r)) return null;
      return Encoding.Unicode.GetString(data);
    } catch { return null; } finally { CloseHandle(h); }
  }
}
'@
}
$os = Get-CimInstance Win32_OperatingSystem
$totalMemMb = [math]::Round($os.TotalVisibleMemorySize / 1KB, 0)
$procs = Get-CimInstance Win32_Process |
  Where-Object {
    $_.ProcessId -ne $PID -and
    $_.Name -notmatch '^(powershell|pwsh|cmd|node|dsh)' -and (
      $_.Name -match '^python' -or
      $_.Name -match '^pyw' -or
      $_.Name -match '^py\.exe$' -or
      $_.CommandLine -match '\\.py\\b'
    )
  } |
  ForEach-Object {
    $pidv = [int]$_.ProcessId
    $start = $null
    try {
      $proc = Get-Process -Id $pidv -ErrorAction SilentlyContinue
      if ($proc) { $start = $proc.StartTime.ToUniversalTime().ToString('o') }
    } catch {}
    [PSCustomObject]@{
      pid       = $pidv
      name      = $_.Name
      cmd       = $_.CommandLine
      ticks     = [int64]($_.KernelModeTime + $_.UserModeTime)
      memMb     = [math]::Round(($_.WorkingSetSize / 1MB), 1)
      cwd       = [DshProcCwd]::GetCwd($pidv)
      parentPid = $_.ParentProcessId
      startTime = $start
    }
  }
$procs = @($procs)
[PSCustomObject]@{ totalMemMb = $totalMemMb; procs = @($procs) } | ConvertTo-Json -Compress
`;
  const out = await run('powershell.exe', ['-NoProfile', '-Command', psScript]);
  let procs = [];
  let totalMemMb = null;
  try {
    const parsed = JSON.parse(out);
    procs = Array.isArray(parsed.procs) ? parsed.procs : [];
    totalMemMb = Number(parsed.totalMemMb) || null;
  } catch {
    procs = parseJsonList(out);
  }
  return { procs, totalMemMb };
}

async function collectTotalMemMb() {
  const out = await run('powershell.exe', [
    '-NoProfile',
    '-Command',
    "[math]::Round((Get-CimInstance Win32_OperatingSystem).TotalVisibleMemorySize / 1KB, 0)",
  ], 5000);
  const n = Number(String(out).trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * 每进程 GPU 显存：用 Windows 性能计数器 Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory。
 * nvidia-smi 的 --query-compute-apps 在非管理员下返回 [N/A]，读不到每进程显存。
 */
async function collectGpuProcessMem() {
  const ps = `
$ErrorActionPreference = 'SilentlyContinue'
$data = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory
$rows = @()
foreach ($d in $data) {
  $m = [regex]::Match([string]$d.Name, 'pid_(\\d+)')
  if ($m.Success) {
    $mb = 0
    try { $mb = [math]::Round($d.DedicatedUsage / 1MB, 1) } catch {}
    $rows += [PSCustomObject]@{ pid = [int]$m.Groups[1].Value; mb = $mb }
  }
}
$rows | ConvertTo-Json -Compress
`;
  const out = await run('powershell.exe', ['-NoProfile', '-Command', ps], 8000);
  const arr = parseJsonList(out);
  const processes = {};
  for (const r of arr) {
    if (Number.isFinite(r.pid)) processes[r.pid] = r.mb;
  }
  return processes;
}

async function collectGpu() {
  const result = {
    available: false,
    util: null,
    memoryUsed: null,
    memoryTotal: null,
    processes: {},
  };

  // 并行：GPU 总信息（nvidia-smi）+ 每进程显存（性能计数器）
  const [gpuOut, processMem] = await Promise.all([
    run('nvidia-smi', [
      '--query-gpu=utilization.gpu,memory.used,memory.total',
      '--format=csv,noheader,nounits',
    ], 6000),
    collectGpuProcessMem(),
  ]);
  if (gpuOut.trim()) {
    result.available = true;
    const parts = gpuOut.trim().split(',').map((s) => Number(s.trim()));
    if (parts.length >= 3 && parts.every((n) => Number.isFinite(n))) {
      result.util = parts[0];
      result.memoryUsed = parts[1];
      result.memoryTotal = parts[2];
    }
  }
  result.processes = processMem;

  return result;
}

function parseStartTime(value) {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

/** 从命令行提取脚本文件名（如 gen_friction_field_data.py / main.py），失败回退进程名。 */
function extractScriptName(cmd, fallback) {
  if (!cmd) return fallback;
  const pyFiles = cmd.match(/\b[\w.\-]+\.py\b/g);
  if (pyFiles && pyFiles.length) return pyFiles[pyFiles.length - 1];
  const mod = cmd.match(/(?:^|[\s"'])-m\s+([\w.]+)/);
  if (mod) return mod[1];
  if (/\s-c\s/.test(cmd) || /-c\s*["']/.test(cmd)) return 'python -c';
  return fallback;
}

/** cwd 前缀匹配：进程 cwd == root 或 在其子目录下。 */
function inWorkspace(cwd, roots) {
  if (!cwd) return null; // cwd 获取失败，交给调用方 fallback
  const c = String(cwd).toLowerCase().replace(/\\/g, '/').replace(/\/$/, '');
  return roots.some((r) => c === r || c.startsWith(r + '/'));
}

function buildTasks(procs, gpu, now, totalMemMb) {
  const tasks = [];
  for (const p of procs) {
    const pid = Number(p.pid);
    if (!Number.isFinite(pid)) continue;

    const ticks = Number(p.ticks) || 0;
    const prev = previous.get(pid);
    let cpu = 0;
    if (prev) {
      const dtSec = (now - prev.ts) / 1000;
      const dTicks = ticks - prev.cpuTicks;
      if (dtSec > 0.2 && dTicks >= 0) {
        cpu = (dTicks / 1e7 / dtSec) * 100;
      }
    }
    previous.set(pid, { cpuTicks: ticks, ts: now });

    const startTime = parseStartTime(p.startTime);
    const cmd = String(p.cmd || '');
    const shortCmd = cmd.length > 300 ? `${cmd.slice(0, 300)}…` : cmd;

    const gpuMemMb = gpu.processes[pid] ?? null;
    const memMb = Number.isFinite(Number(p.memMb)) ? Number(p.memMb) : null;

    tasks.push({
      pid,
      name: extractScriptName(cmd, p.name || 'python'),
      exeName: p.name || 'python',
      cmd: shortCmd,
      cpu: Math.round(cpu * 10) / 10,
      gpuMemMb,
      gpuMemPercent:
        gpuMemMb != null && gpu.memoryTotal
          ? Math.round((gpuMemMb / gpu.memoryTotal) * 1000) / 10
          : null,
      memMb,
      memPercent:
        memMb != null && totalMemMb
          ? Math.round((memMb / totalMemMb) * 1000) / 10
          : null,
      cwd: p.cwd || null,
      startTime: startTime ? new Date(startTime).toISOString() : null,
      runSeconds: startTime ? Math.max(0, Math.floor((now - startTime) / 1000)) : null,
    });
  }

  tasks.sort((a, b) => (b.cpu || 0) - (a.cpu || 0));
  return tasks;
}

function apply(ctx, config = {}) {
  // 默认以 DSH 启动目录为工作区根；可用 config.workspaceRoots 覆盖（数组，绝对路径）。
  const workspaceRoots = (Array.isArray(config.workspaceRoots) && config.workspaceRoots.length)
    ? config.workspaceRoots.map(String)
    : [process.cwd()];
  const normRoots = workspaceRoots.map((r) =>
    String(r).toLowerCase().replace(/\\/g, '/').replace(/\/$/, '')
  );

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: API_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'method not allowed' }));
        return;
      }
      try {
        // 解析 ws 参数（提前，用于缓存 key 和过滤）
        let wsParam = null;
        try {
          const u = new URL(req.url, 'http://localhost');
          wsParam = u.searchParams.get('ws');
        } catch {}

        // TTL 缓存：同一工作区的短时间重复请求直接返回缓存，避免每次重跑 PowerShell
        const cacheKey = wsParam || '';
        const now = Date.now();
        if (apiCache.key === cacheKey && now - apiCache.ts < CACHE_TTL && apiCache.data) {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end(JSON.stringify(apiCache.data));
          return;
        }

        const [{ procs, totalMemMb }, gpu] = await Promise.all([
          collectPythonProcesses(),
          collectGpu(),
        ]);

        // 工作区过滤：优先用 client 传来的 ?ws=（跟随 DSH 当前会话的工作区）；
        // 缺省用 workspaceRoots。cwd 精确匹配优先，拿不到 cwd 时按 cmd 绝对路径兜底。
        let filtered = procs;
        if (wsParam) {
          const root = String(wsParam).toLowerCase().replace(/\\/g, '/').replace(/\/$/, '');
          filtered = procs.filter((p) => {
            const hit = inWorkspace(p.cwd, [root]);
            if (hit !== null) return hit;
            const cmd = String(p.cmd || '').toLowerCase().replace(/\\/g, '/');
            return cmd.includes(root);
          });
        } else if (normRoots.length) {
          filtered = procs.filter((p) => {
            const hit = inWorkspace(p.cwd, normRoots);
            if (hit !== null) return hit;
            const cmd = String(p.cmd || '').toLowerCase().replace(/\\/g, '/');
            return normRoots.some((r) => cmd.includes(r));
          });
        }

        const tasks = buildTasks(filtered, gpu, now, totalMemMb);

        // Cleanup entries for processes that disappeared.
        for (const key of previous.keys()) {
          if (!tasks.some((t) => t.pid === key)) previous.delete(key);
        }

        const payload = {
          tasks,
          totalCpu: Math.round(tasks.reduce((s, t) => s + (Number(t.cpu) || 0), 0) * 10) / 10,
          gpu: {
            available: gpu.available,
            util: gpu.util,
            memoryUsed: gpu.memoryUsed,
            memoryTotal: gpu.memoryTotal,
          },
          workspaceRoots,
          currentWs: wsParam,
          totalMemMb,
          ts: now,
        };

        apiCache = { key: cacheKey, data: payload, ts: Date.now() };
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(JSON.stringify(payload));
      } catch (err) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: String((err && err.message) || err) }));
      }
    },
  }), 'python-manager: api');
}

export { apply, inject, name };
