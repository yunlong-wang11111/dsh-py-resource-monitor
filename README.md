# dsh-py-resource-monitor

[DSH](https://github.com/deepseek-ai/deepseek-harness) Web 插件：在右侧面板或浮窗中实时查看 Python 进程的 CPU、GPU、内存和运行时间。

## 功能

- 自动采集当前 DSH 会话工作区内的 Python 相关进程
- 通过 Windows PEB 读取进程真实工作目录（cwd），按工作区分组显示
- CPU 使用率：基于进程 Kernel/User 时间差采样
- GPU 信息：
  - `nvidia-smi` 获取 GPU 总占用和总显存
  - Windows GPU 性能计数器获取每个进程的显存占用
- 内存占用：进程工作集 + 系统总内存百分比
- 运行时间：从进程 StartTime 计算
- 集成 dsh-better-sidebar：
  - 有 better-sidebar 时注册为右侧栏 Tab
  - 没有 better-sidebar 时自动回退为右下角浮窗
- 跟随当前 DSH 会话工作区刷新，带短 TTL 缓存避免频繁采集

## 安装

### 从 GitHub / npm 安装（发布后）

```powershell
dsh plugin --profile web add dsh-py-resource-monitor
```

### 本地开发安装

```powershell
dsh plugin --profile web add link:C:\path\to\dsh-py-resource-monitor
```

## 使用

安装并重启 DSH Web 后：

- 如果你安装了 `dsh-better-sidebar`，在右侧栏“+”菜单中找到 **Python 资源**。
- 如果没有 better-sidebar，右下角会出现 Python 监控浮窗。
- 面板会显示当前会话工作区内的 Python 进程，按真实 cwd 分组。

## API

```text
GET /api/python-manager/data
GET /api/python-manager/data?ws=<workspace>
```

返回 JSON：

```json
{
  "tasks": [
    {
      "pid": 1234,
      "name": "train.py",
      "exeName": "python.exe",
      "cmd": "python train.py --epochs 100",
      "cpu": 12.3,
      "gpuMemMb": 2048,
      "gpuMemPercent": 12.5,
      "memMb": 512.3,
      "memPercent": 3.2,
      "cwd": "C:\\project",
      "startTime": "2026-08-24T08:07:06.658Z",
      "runSeconds": 4304
    }
  ],
  "totalCpu": 12.3,
  "gpu": {
    "available": true,
    "util": 11,
    "memoryUsed": 8841,
    "memoryTotal": 16303
  },
  "totalMemMb": 32650,
  "currentWs": "C:\\project"
}
```

## 目录结构

```text
python-manager/
├── package.json
├── cordis.patch.yml
├── lib/index.js       # DSH host 侧：数据采集 API
├── client.js          # DSH client 侧：better-sidebar Tab / 浮窗
├── README.md
└── LICENSE
```

## License

MIT
