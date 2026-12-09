// tauri-bridge.js — 把 window.lgw.* 映射到 Tauri IPC
//
// 为什么要有这一层：渲染层（core/dashboard/providers/... 共 4459 行）是按 Electron
// 的 preload 契约写的 —— `lgw.gwAction('start')` 返回 Promise、`lgw.onState(cb)`
// 订阅推送。Tauri 没有 preload，只有 `invoke()` 与 `listen()`。用这个垫片把两者
// 对齐，渲染层就一行都不用改。
//
// 三条必须守住的行为：
//   1. 每个方法都必须返回 **Promise**（渲染层大量 `await`，返回裸值会静默失效）
//   2. 出错不能抛到渲染层：Electron 版主进程把所有异常包成 `{ok:false,error}`
//      除 `app:state`/`gw:state` 返回 null 外。这里同样兜底，否则一个 IPC 失败
//      会让整个 `await` 链断掉、页面停在半渲染状态。
//   3. `onState`/`onLog` 必须返回取消函数（渲染层在切页时会调用它解绑）
(function () {
  'use strict';

  var hasTauri = !!(window.__TAURI__ && window.__TAURI__.core);
  var invoke = hasTauri ? window.__TAURI__.core.invoke : null;
  var listen = hasTauri ? window.__TAURI__.event.listen : null;

  function missing(cmd) {
    var msg = '本页面未在 Tauri 外壳中运行（' + cmd + ' 不可用）';
    return Promise.resolve({ ok: false, error: msg });
  }

  // 统一封装：命令名用下划线形式（Tauri 命令名不允许冒号）
  function call(cmd, args, plain) {
    if (!invoke) {
      return plain ? Promise.resolve(null) : missing(cmd);
    }
    return invoke(cmd, args || {}).catch(function (e) {
      var m = (e && (e.message || e.toString())) || '未知错误';
      if (plain) return null;
      return { ok: false, error: '内部错误（' + cmd + '）：' + m };
    });
  }

  function subscribe(event, cb) {
    if (typeof cb !== 'function') return function () {};
    if (!listen) return function () {};
    var un = null;
    var dead = false;
    listen(event, function (e) {
      try {
        cb(e.payload);
      } catch (err) {
        // 渲染层回调自己出错不能影响推送循环
        console.error('[bridge] ' + event + ' 回调异常：', err);
      }
    }).then(function (fn) {
      if (dead) fn();
      else un = fn;
    }).catch(function (e) {
      console.error('[bridge] 订阅 ' + event + ' 失败：', e);
    });
    return function () {
      dead = true;
      if (un) { try { un(); } catch (_) {} }
    };
  }

  var lgw = {
    // ── 状态 ──
    state: function () { return call('app_state', {}, true); },
    gwState: function () { return call('gw_state', {}, true); },
    onState: function (cb) { return subscribe('gw:state', cb); },
    onLog: function (cb) { return subscribe('gw:log', cb); },

    // ── 应用 ──
    saveSettings: function (patch) { return call('save_settings', { patch: patch || {} }); },
    copyText: function (text) { return call('copy_text', { text: text == null ? '' : String(text) }); },
    openPath: function (p) { return call('open_path', { path: p == null ? '' : String(p) }); },

    // ── 网关 ──
    gwAction: function (action) { return call('gw_action', { action: String(action) }); },
    gwSaveConfig: function (text) { return call('gw_save_config', { text: text == null ? '' : String(text) }); },
    gwValidate: function (text) { return call('gw_validate', { text: text == null ? '' : String(text) }); },
    gwHealth: function () { return call('gw_health'); },
    gwUsage: function (opts) { return call('gw_usage', { opts: opts || {} }); },
    gwTestProviders: function (ids) { return call('gw_test_providers', { ids: ids || null }); },
    gwFetchCatalog: function (provider) { return call('gw_fetch_catalog', { provider: provider || null }); },
    gwFetchModels: function (provider, options) {
      return call('gw_fetch_models', { provider: provider || null, options: options || {} });
    },
    gwMeasureModels: function (provider, models) {
      return call('gw_measure_models', { provider: provider || null, models: models || null });
    },

    // ── 一键写入 ──
    writeDetect: function () { return call('write_detect'); },
    writePreview: function (id, options) {
      return call('write_preview', { id: String(id), options: options || {} });
    },
    writeApply: function (id, options) {
      return call('write_apply', { id: String(id), options: options || {} });
    },
    writeRestore: function (id) { return call('write_restore', { id: String(id) }); },

    // ── 配置 ──
    cfgImport: function () { return call('cfg_import'); },
    cfgImportFile: function () { return call('cfg_import_file'); },
    cfgExport: function (suggested) {
      return call('cfg_export', { suggested: suggested == null ? '' : String(suggested) });
    },
    cfgGenerateKey: function () { return call('cfg_generate_key'); },

    // ── 扫码登录（WorkBuddy / CodeBuddy）──
    // 拆成四步是因为后端每条命令只发一个请求；轮询节奏由渲染层的 setInterval 控制。
    openUrl: function (url) { return call('open_url', { url: String(url || '') }); },
    wbLoginStart: function (provider, product) {
      return call('wb_login_start', {
        provider: String(provider || ''),
        product: product ? String(product) : null,
      });
    },
    wbLoginPoll: function (provider, state, product) {
      return call('wb_login_poll', {
        provider: String(provider || ''),
        state: String(state || ''),
        product: product ? String(product) : null,
      });
    },
    wbLoginAccount: function (provider, state, accessToken, domain, product) {
      return call('wb_login_account', {
        provider: String(provider || ''),
        state: String(state || ''),
        accessToken: String(accessToken || ''),
        domain: String(domain || ''),
        product: product ? String(product) : null,
      });
    },
    wbLoginFinish: function (provider, accountId, token, account) {
      return call('wb_login_finish', {
        provider: String(provider || ''),
        accountId: String(accountId || ''),
        token: token || {},
        account: account || {},
      });
    },
  };

  window.lgw = lgw;
  window.__lgwShell = hasTauri ? 'tauri' : 'none';
})();
