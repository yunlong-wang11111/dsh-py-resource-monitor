(function () {
  'use strict';
  if (typeof window === 'undefined' || !window.__ModuleLoader__ || !window.__ModuleLoader__.load) return;

  const PACKAGE_ID = 'dsh-py-resource-monitor';
  const API_URL = '/api/python-manager/data';
  const TAB_ID = 'python-manager';
  const FLOAT_ID = 'python-manager-floating';
  const STYLE_ID = 'python-manager-style';

  window.__ModuleLoader__.load({
    id: PACKAGE_ID,
    factory: function (require) {
      const module = { exports: {} };
      const React = require('react');
      const ReactDOMClient = require('react-dom/client');
      const { useState, useEffect, useRef, useCallback } = React;

      function ensureStyle() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
#${FLOAT_ID} { position: fixed; right: 16px; bottom: 16px; z-index: 2147483000; width: 400px; max-width: calc(100vw - 32px); }
#${FLOAT_ID} .pym-float-panel { background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); border: 1px solid var(--dsw-alias-hairline); border-radius: 12px; box-shadow: 0 8px 30px rgba(0,0,0,.45); overflow: hidden; }
#${FLOAT_ID} .pym-float-head { display: flex; align-items: center; gap: 8px; padding: 8px 12px; background: var(--dsw-alias-interactive-bg-active); }
#${FLOAT_ID} .pym-float-head b { flex: 1; }
#${FLOAT_ID} .pym-float-close { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); border: none; border-radius: 6px; padding: 2px 8px; cursor: pointer; }
.pym-root { font: 12px/1.5 system-ui, "Segoe UI", sans-serif; user-select: none; }
.pym-root * { box-sizing: border-box; }
.pym-summary { display: flex; flex-wrap: wrap; gap: 6px 14px; padding: 8px 12px; background: var(--dsw-alias-interactive-bg-active); border-bottom: 1px solid var(--dsw-alias-hairline); }
.pym-empty { padding: 12px; color: var(--dsw-alias-label-tertiary); }
.pym-error { color: var(--dsw-alias-state-error-primary); }
.pym-list { max-height: 60vh; overflow: auto; padding: 4px 8px 8px; }
.pym-task { padding: 6px; border-bottom: 1px solid var(--dsw-alias-hairline); }
.pym-task:last-child { border-bottom: none; }
.pym-task:hover { background: var(--dsw-alias-interactive-bg-hover); }
.pym-task-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.pym-pid { color: var(--dsw-alias-label-tertiary); font-weight: 600; }
.pym-name { color: var(--dsw-alias-label-primary); font-weight: 600; }
.pym-cpu { color: var(--dsw-alias-label-secondary); margin-left: auto; }
.pym-meta { color: var(--dsw-alias-label-secondary); font-size: 11px; margin-top: 2px; }
.pym-cmd { color: var(--dsw-alias-label-tertiary); font-size: 10px; margin-top: 2px; word-break: break-all; white-space: pre-wrap; }
.pym-group { margin-bottom: 6px; }
.pym-group-title { padding: 4px 8px; font-size: 11px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-interactive-bg-active); border-radius: 6px; margin: 4px 0 2px; word-break: break-all; }
.pym-loading { display: flex; justify-content: center; align-items: center; padding: 24px; }
.pym-spinner { width: 20px; height: 20px; border: 2px solid var(--dsw-alias-hairline); border-top-color: var(--dsw-alias-accent); border-radius: 50%; animation: pym-spin .7s linear infinite; }
@keyframes pym-spin { to { transform: rotate(360deg); } }
`;
        document.head.appendChild(style);
      }

      function humanDuration(sec) {
        if (sec == null || !Number.isFinite(sec)) return '—';
        if (sec < 60) return `${Math.floor(sec)}s`;
        const m = Math.floor(sec / 60);
        if (m < 60) return `${m}m ${Math.floor(sec % 60)}s`;
        const h = Math.floor(m / 60);
        return `${h}h ${m % 60}m`;
      }

      function gpuText(gpu) {
        if (!gpu || !gpu.available) return 'GPU: 未检测到 nvidia-smi';
        let text = `GPU ${gpu.util != null ? `${gpu.util}%` : '?'}`;
        if (gpu.memoryUsed != null) {
          const pct = gpu.memoryTotal
            ? ` (${Math.round((gpu.memoryUsed / gpu.memoryTotal) * 100)}%)`
            : '';
          text += ` · 显存 ${gpu.memoryUsed}MB${pct}`;
          if (gpu.memoryTotal != null) text += ` / ${gpu.memoryTotal}MB`;
        }
        return text;
      }

      function taskRow(t) {
        return React.createElement('div', { className: 'pym-task', key: t.pid },
          React.createElement('div', { className: 'pym-task-head' },
            React.createElement('span', { className: 'pym-pid' }, `PID ${t.pid}`),
            React.createElement('span', { className: 'pym-name' }, t.name || t.exeName || 'python'),
            React.createElement('span', { className: 'pym-cpu' }, `CPU ${t.cpu != null ? t.cpu : 0}%`)
          ),
          React.createElement('div', { className: 'pym-meta' },
            `显存 ${t.gpuMemMb != null ? `${t.gpuMemMb}MB${t.gpuMemPercent != null ? ` (${t.gpuMemPercent}%)` : ''}` : '—'} · ` +
            `内存 ${t.memMb != null ? `${t.memMb}MB${t.memPercent != null ? ` (${t.memPercent}%)` : ''}` : '—'} · ` +
            `运行 ${humanDuration(t.runSeconds)}`
          ),
          React.createElement('div', { className: 'pym-cmd' }, t.cmd || '')
        );
      }

      let sessionsService = null;

      function PythonMonitorView(props) {
        const [data, setData] = useState(null);
        const [error, setError] = useState('');
        const [loading, setLoading] = useState(true);
        const alive = useRef(true);
        const lastWsRef = useRef('');

        const refresh = useCallback(async () => {
          try {
            // 跟随 DSH 当前会话的工作区（sessions 服务：list.current → byId → cwd）
            let ws = '';
            try {
              const snap = sessionsService && sessionsService.list && sessionsService.list.getSnapshot
                ? sessionsService.list.getSnapshot()
                : null;
              const curId = snap && snap.current;
              const cur = curId && snap.byId ? snap.byId[curId] : null;
              if (cur && cur.cwd) ws = encodeURIComponent(cur.cwd);
            } catch {}
            // 工作区切换：立即清空旧数据并转圈，避免显示上一个工作区的内容
            if (ws !== lastWsRef.current) {
              lastWsRef.current = ws;
              if (alive.current) { setData(null); setLoading(true); }
            }
            const res = await fetch(`${API_URL}${ws ? `?ws=${ws}` : ''}`, { cache: 'no-store' });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const json = await res.json();
            if (alive.current) {
              setData(json);
              setError('');
            }
          } catch (err) {
            if (alive.current) setError(String(err && err.message ? err.message : err));
          } finally {
            if (alive.current) setLoading(false);
          }
        }, []);

        useEffect(() => {
          alive.current = true;
          refresh();
          const timer = setInterval(refresh, 2000);
          return () => {
            alive.current = false;
            clearInterval(timer);
          };
        }, [refresh]);

        if (loading) {
          return React.createElement('div', { className: 'pym-root pym-loading' },
            React.createElement('div', { className: 'pym-spinner' })
          );
        }

        if (error && !data) {
          return React.createElement('div', { className: 'pym-root' },
            React.createElement('div', { className: 'pym-empty pym-error' }, `加载失败: ${error}`)
          );
        }

        const tasks = (data && data.tasks) || [];
        const gpu = (data && data.gpu) || {};
        const totalCpu = data && data.totalCpu;

        // 按工作区（进程真实 cwd）分组显示
        const groups = {};
        for (const t of tasks) {
          const key = t.cwd || '未知目录';
          if (!groups[key]) groups[key] = [];
          groups[key].push(t);
        }
        const groupKeys = Object.keys(groups);

        const header = props.floating
          ? React.createElement('div', { className: 'pym-float-head' },
              React.createElement('b', null, '🐍 Python 资源监控'),
              React.createElement('button', {
                className: 'pym-float-close',
                onClick: props.onClose,
              }, '×')
            )
          : null;

        return React.createElement('div', { className: 'pym-root' },
          header,
          React.createElement('div', { className: 'pym-summary' },
            React.createElement('span', null, `Python 进程: ${tasks.length}`),
            React.createElement('span', null, `CPU 合计: ${totalCpu != null ? `${totalCpu.toFixed(1)}%` : '—'}`),
            React.createElement('span', null, gpuText(gpu))
          ),
          groupKeys.length === 0
            ? React.createElement('div', { className: 'pym-empty' }, '没有匹配的 Python 进程')
            : React.createElement('div', { className: 'pym-list' },
                groupKeys.map((cwd) =>
                  React.createElement('div', { className: 'pym-group', key: cwd },
                    React.createElement('div', { className: 'pym-group-title' }, cwd),
                    groups[cwd].map(taskRow)
                  )
                )
              )
        );
      }

      function installFloatingPanel() {
        ensureStyle();
        if (document.getElementById(FLOAT_ID)) return () => {};

        const host = document.createElement('div');
        host.id = FLOAT_ID;
        document.body.appendChild(host);

        const panel = document.createElement('div');
        panel.className = 'pym-float-panel';
        host.appendChild(panel);

        const root = ReactDOMClient.createRoot(panel);
        root.render(React.createElement(PythonMonitorView, {
          floating: true,
          onClose: () => {
            try {
              root.unmount();
              host.remove();
            } catch {}
          },
        }));

        return () => {
          try {
            root.unmount();
          } catch {}
          try {
            host.remove();
          } catch {}
        };
      }

      const name = 'python-manager';
      const inject = ['sessions'];

      function apply(ctx) {
        sessionsService = ctx.sessions;
        ensureStyle();

        let tabDisposer = null;
        let floatingDisposer = null;

        function registerWithService(service) {
          if (tabDisposer || !service || typeof service.registerTab !== 'function') return;
          try {
            const off = service.registerTab({
              id: TAB_ID,
              title: () => 'Python 资源',
              icon: '🐍',
              order: 80,
              single: true,
              component: (props) => React.createElement(PythonMonitorView, {
                visible: props.visible,
              }),
            });
            tabDisposer = typeof off === 'function' ? off : null;
          } catch (err) {
            console.error('[python-manager] registerTab failed:', err);
            return;
          }
          if (floatingDisposer) {
            try { floatingDisposer(); } catch {}
            floatingDisposer = null;
          }
        }

        // 动态注入 betterSidebar（可选服务）：可用则注册侧边栏 tab，否则保持浮窗
        floatingDisposer = installFloatingPanel();
        ctx.inject(['betterSidebar'], (scope) => {
          registerWithService(scope.betterSidebar);
          return () => {
            if (tabDisposer) {
              try { tabDisposer(); } catch {}
              tabDisposer = null;
            }
          };
        });

        ctx.effect(() => () => {
          if (tabDisposer) {
            try { tabDisposer(); } catch {}
            tabDisposer = null;
          }
          if (floatingDisposer) {
            try { floatingDisposer(); } catch {}
            floatingDisposer = null;
          }
        }, 'python-manager: cleanup');
      }

      module.exports = { name, inject, apply };
      return module.exports;
    },
  });
})();
