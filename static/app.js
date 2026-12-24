/* DVM 核心网管理台 —— 前端逻辑（原生 JS，无第三方依赖） */
(() => {
  'use strict';

  const KMF_ONLY = !!window.DVM_KMF_ONLY;

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  function esc(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function toast(msg, type) {
    const box = $('#toasts');
    const el = document.createElement('div');
    el.className = 'toast ' + (type || 'info');
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .25s'; setTimeout(() => el.remove(), 260); }, 4200);
  }

  // -------------------------------------------------------------------------
  //  API
  // -------------------------------------------------------------------------
  let authed = false;

  async function api(path, opts) {
    opts = opts || {};
    const init = { method: opts.method || 'GET', credentials: 'same-origin', headers: {} };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    let res;
    try {
      res = await fetch(path, init);
    } catch (e) {
      throw new Error('网络错误：无法连接管理服务');
    }
    let data = null;
    try { data = await res.json(); } catch (e) { /* ignore */ }
    if (res.status === 401 && path !== '/api/login') {
      showLogin();
      throw new Error('未登录或会话已过期');
    }
    if (!res.ok || (data && data.ok === false)) {
      throw new Error((data && data.error) || ('请求失败 (HTTP ' + res.status + ')'));
    }
    return data || {};
  }

  // -------------------------------------------------------------------------
  //  会话 / 登录
  // -------------------------------------------------------------------------
  function showLogin() {
    authed = false;
    closeLogStream();
    $('#app').classList.add('hidden');
    $('#login-overlay').classList.remove('hidden');
    setTimeout(() => { const p = $('#login-pass'); if (p) p.focus(); }, 30);
  }

  function hideLogin() {
    authed = true;
    $('#login-overlay').classList.add('hidden');
    $('#setup-overlay').classList.add('hidden');
    $('#app').classList.remove('hidden');
  }

  function showSetup() {
    authed = false;
    closeLogStream();
    $('#app').classList.add('hidden');
    $('#login-overlay').classList.add('hidden');
    $('#setup-overlay').classList.remove('hidden');
    setTimeout(() => { const el = $('#setup-user'); if (el) el.focus(); }, 30);
  }

  async function initAuth() {
    try {
      const me = await api('/api/me');
      if (me.setupRequired) { showSetup(); return; }
      if (me.authenticated) { hideLogin(); startApp(); } else { showLogin(); }
    } catch (e) {
      showLogin();
    }
  }

  $('#setup-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = $('#setup-btn');
    const err = $('#setup-error');
    err.textContent = '';
    const username = $('#setup-user').value.trim();
    const password = $('#setup-pass').value;
    if (password !== $('#setup-pass2').value) {
      err.textContent = '两次输入的密码不一致';
      return;
    }
    btn.disabled = true;
    try {
      await api('/api/setup', { method: 'POST', body: { username, password } });
      $('#setup-pass').value = '';
      $('#setup-pass2').value = '';
      hideLogin();
      startApp();
    } catch (e) {
      err.textContent = e.message;
    } finally {
      btn.disabled = false;
    }
  });

  $('#login-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = $('#login-btn');
    const err = $('#login-error');
    err.textContent = '';
    btn.disabled = true;
    try {
      await api('/api/login', { method: 'POST', body: { username: $('#login-user').value.trim(), password: $('#login-pass').value } });
      $('#login-pass').value = '';
      hideLogin();
      startApp();
    } catch (e) {
      err.textContent = e.message;
    } finally {
      btn.disabled = false;
    }
  });

  $('#logout-btn').addEventListener('click', async () => {
    try { await api('/api/logout', { method: 'POST', body: {} }); } catch (e) { /* ignore */ }
    location.reload();
  });

  // -------------------------------------------------------------------------
  //  状态
  // -------------------------------------------------------------------------
  const state = {
    page: '',
    overview: null,
    tgs: [],
    tgSearch: '',
    tgBusy: false,
    editing: null,
    editingPeer: null,
    editingRemark: null,
    peers: null,
    units: null,
    acl: null,
    editingAclRid: null,
    config: null,
    cfgBusy: false,
    cfgSection: '',
    kmf: null,
    kmfBusy: false,
    kmfKeyEditing: null,
    kmfRid: null,
    kmfLogMinutes: 0,
    kmfScheduleDraft: null,
    kmfOp: null,
    expandedPeers: {},
    expandedUnitGroups: {},
    expandedPeerFolders: {},
    peerGroups: null,
    log: {
      file: 'DVM', level: 'ALL', search: '', follow: true, paused: false,
      buffer: [], es: null, conn: 'idle', maxLines: 2000, renderPending: false,
      filesLoaded: false, currentFile: '',
    },
  };

  const PAGE_META = {
    overview: ['概览', '核心网运行状态总览'],
    talkgroups: ['通话组', '控制核心网通话组规则：启用/停用、新增、编辑、删除'],
    units: ['设备注册', '已向核心网注册的电台及其通话组关联（Affiliation）'],
    peers: ['基站注册', '基站主机（dvmhost）与核心网的 Peer 连接及白名单状态'],
    acl: ['RID ACL', '电台 ID 白名单与严格模式（rejectUnknownRID）开关'],
    features: ['核心网配置', '按 fne.yml 的配置分类编辑全部选项（保存后重启 FNE）'],
    kmf: ['KMF / OTAR', '密钥管理设施配置、密钥容器状态与 OTAR 重密钥操作记录'],
    logs: ['实时日志', '实时跟踪核心网与基站的日志输出'],
  };

  // -------------------------------------------------------------------------
  //  路由
  // -------------------------------------------------------------------------
  function route() {
    const hash = location.hash.replace(/^#\//, '') || (KMF_ONLY ? 'kmf' : 'overview');
    if (KMF_ONLY && hash !== 'kmf') {
      location.replace('#/kmf');
      return;
    }
    const page = PAGE_META[hash] ? hash : (KMF_ONLY ? 'kmf' : 'overview');
    const prev = state.page;
    state.page = page;
    if (prev === 'logs' && page !== 'logs') closeLogStream();
    $$('.nav-item').forEach(a => a.classList.toggle('active', a.dataset.page === page));
    $$('.page').forEach(p => p.classList.add('hidden'));
    const el = $('#page-' + page);
    if (el) el.classList.remove('hidden');
    $('#page-title').textContent = PAGE_META[page][0];
    $('#page-sub').textContent = PAGE_META[page][1];
    if (!authed) return;
    if (page === 'overview') loadOverview();
    else if (page === 'talkgroups') loadTalkgroups();
    else if (page === 'units') loadUnits();
    else if (page === 'peers') loadPeers();
    else if (page === 'acl') loadAcl();
    else if (page === 'features') loadConfig();
    else if (page === 'kmf') loadKmf();
    else if (page === 'logs') enterLogsPage();
  }
  window.addEventListener('hashchange', route);

  // -------------------------------------------------------------------------
  //  轮询
  // -------------------------------------------------------------------------
  function poll() {
    if (!authed || document.hidden) return;
    if (state.page === 'overview') loadOverview(true);
    else if (state.page === 'talkgroups' && !state.tgBusy && $('#tg-modal').classList.contains('hidden')) loadTalkgroups(true);
    else if (state.page === 'units' && $('#remark-modal').classList.contains('hidden')) loadUnits(true);
    else if (state.page === 'peers' && $('#peer-modal').classList.contains('hidden')) loadPeers(true);
    else if (state.page === 'kmf' && !state.kmfBusy && !kmfDirty() &&
      !($('#page-kmf').contains(document.activeElement) && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName))) loadKmf(true);
  }

  // -------------------------------------------------------------------------
  //  概览
  // -------------------------------------------------------------------------
  function kpi(label, valueHtml, sub, cls) {
    return `<div class="kpi ${cls || ''}">
      <div class="kpi-label">${esc(label)}</div>
      <div class="kpi-value">${valueHtml}</div>
      <div class="kpi-sub">${sub || ''}</div>
    </div>`;
  }

  function svcBadge(svc) {
    const s = (svc.state || 'unknown').toLowerCase();
    let cls = 'idle', text = svc.state || 'unknown';
    if (s === 'active') { cls = 'good'; text = '运行中'; }
    else if (s === 'activating') { cls = 'warn'; text = '启动中'; }
    else if (s === 'failed') { cls = 'bad'; text = '失败'; }
    else if (s === 'inactive' || s === 'dead') { cls = 'idle'; text = '未运行'; }
    return `<span class="badge ${cls}"><span class="dot ${cls}"></span>${esc(text)}</span>`;
  }

  function renderServices(sys) {
    if (!sys) return;
    const vers = sys.versions || {};
    const items = (sys.services || []).map(s =>
      `<div class="svc-item"><span class="svc-label">${esc(s.name)}</span>${svcBadge(s)}</div>`).join('');
    const verLine = [
      vers.dvmfne ? `<div class="svc-item"><span class="svc-label">FNE 版本</span><span class="svc-ver" title="${esc(vers.dvmfne)}">${esc(vers.dvmfne)}</span></div>` : '',
    ].join('');
    const svcHtml = items + verLine;
    $('#ov-services').innerHTML = svcHtml || '<span class="hint">无服务信息</span>';

    const sidebar = (sys.services || []).map(s => {
      const st = (s.state || '').toLowerCase();
      const cls = st === 'active' ? 'good' : (st === 'failed' ? 'bad' : (st === 'activating' ? 'warn' : 'idle'));
      return `<div class="svc-line"><span class="dot ${cls}"></span><span class="svc-name">${esc(s.name)}</span></div>`;
    }).join('');
    $('#sidebar-services').innerHTML = sidebar;
  }

  function fneReachable(ov) {
    return !!(ov && ov.version && ov.status && !(ov.errors || []).some(e => e.startsWith('version') || e.startsWith('status')));
  }

  function shortVer(v) {
    const m = /(?:FNE|Host)\s+([0-9A-Za-z.]+)\s+\((R[0-9A-Za-z]+)\s*\)/.exec(String(v || ''));
    return m ? `${m[1]} (${m[2]})` : String(v || '');
  }

  // 中心 FNE 上，同一控制信道下的 CC/VC 通过 controlChannel / voiceChannels 关联；
  // 级联站点的 dvmhost（CC/VC）仍兼容 parentPeerId 分组。
  function splitPeerGroups(peers, aclSet) {
    const list = peers || [];
    const byId = new Map(list.map(p => [p.peerId, p]));
    const inAcl = (id) => aclSet instanceof Set ? aclSet.has(id) : (aclSet && typeof aclSet.has === 'function' ? aclSet.has(id) : false);
    const parentOf = new Map();
    list.forEach(p => {
      let parent = 0;
      const explicit = Number(p.metaParentId || 0);
      if (explicit && explicit !== p.peerId && byId.has(explicit)) {
        parent = explicit;
      }
      const ccId = Number(p.controlChannel || 0);
      if (!parent && ccId && ccId !== p.peerId && byId.has(ccId)) {
        parent = ccId;
      }
      if (!parent) {
        const pp = Number(p.parentPeerId || 0);
        if (pp && pp !== p.peerId && byId.has(pp) && !inAcl(p.peerId)) parent = pp;
      }
      if (!parent) {
        const owner = list.find(q => q.peerId !== p.peerId && Array.isArray(q.voiceChannels) &&
          q.voiceChannels.map(Number).includes(p.peerId));
        if (owner) parent = owner.peerId;
      }
      if (parent) parentOf.set(p.peerId, parent);
    });
    const roots = [];
    const childrenByRoot = new Map();
    const childIds = new Set();
    list.forEach(p => {
      const parent = parentOf.get(p.peerId);
      if (parent && parent !== p.peerId && byId.has(parent)) {
        childIds.add(p.peerId);
        if (!childrenByRoot.has(parent)) childrenByRoot.set(parent, []);
        childrenByRoot.get(parent).push(p);
      } else {
        roots.push(p);
      }
    });
    childrenByRoot.forEach(kids => kids.sort((a, b) => a.peerId - b.peerId));
    return { byId, roots, childrenByRoot, childIds };
  }

  function peerChannelText(c) {
    if (!c) return '—';
    const cfg = c.config || {};
    const parts = [];
    if (c.conventionalPeer || cfg.conventionalPeer || cfg.consolePeer) parts.push('常规 / 控制台');
    const cc = Number(c.controlChannel || 0);
    const vcs = (c.voiceChannels || []).map(Number).filter(Boolean);
    if (cc && vcs.length) parts.push(`控制信道 · ${vcs.length} 个语音信道`);
    else if (cc) parts.push(`语音信道（归属 CC ${cc}）`);
    else if (vcs.length) parts.push(`控制信道 · ${vcs.length} 个语音信道`);
    if (c.isNeighbor) parts.push('邻站');
    return parts.length ? parts.join(' · ') : '—';
  }

  function fmtMhz(v) {
    const n = Number(v || 0);
    return n ? (n / 1e6).toFixed(4) : '—';
  }

  function unitRegBadge(u) {
    if (u.forcedOffline) {
      const tip = u.offlineSince ? `待重新注册时间：${u.offlineSince}` : '等待重新注册';
      return `<span class="badge warn" title="${esc(tip)}">待重新注册</span>`;
    }
    if (u.recovering) {
      const tip = u.lastSeen ? `上次已注册：${u.lastSeen}（基站重连后等待电台重新登记）` : '基站重连后等待电台重新登记';
      return `<span class="badge warn" title="${esc(tip)}">恢复中 · 等待重新登记</span>`;
    }
    if (!u.registered) return '<span class="badge mute">未注册（仅关联）</span>';
    if (u.unaffiliated) return '<span class="badge warn" title="电台已注册但未附着通话组">已注册 · 未附着</span>';
    const tip = u.directRegistered ? '本机 FNE 直接注册' : '经级联 FNE 上报（关联复制）';
    return `<span class="badge good" title="${esc(tip)}"><span class="dot good"></span>已注册</span>`;
  }

  function peerTypeLabel(t) {
    return ({ cc: '控制信道 CC', vc: '语音信道 VC', console: '独立控制台', other: '其他设备' })[t] || '其他设备';
  }

  function peerTypeBadge(t) {
    const key = ['cc', 'vc', 'console', 'other'].includes(t) ? t : 'other';
    return `<span class="badge ${key === 'other' ? 'mute' : 'accent'}">${esc(peerTypeLabel(key))}</span>`;
  }

  function unitPeerBadges(u) {
    const pinfo = Array.isArray(u.peerInfo) ? u.peerInfo : (u.peerIds || []).map(id => ({ peerId: id, label: '', online: false }));
    if (!pinfo.length) return '<span class="sub">—</span>';
    return pinfo.map(p => {
      const tip = `Peer ${p.peerId} · ${p.online ? '在线' : '离线'}`;
      const txt = p.label ? `${esc(p.label)} <span class="sub">#${esc(p.peerId)}</span>` : `Peer ${esc(p.peerId)}`;
      return `<span class="badge ${p.online ? 'good' : 'mute'}" style="margin:2px 4px 2px 0" title="${esc(tip)}">${txt}</span>`;
    }).join('');
  }

  function unitTgBadges(u) {
    return (u.talkgroups || []).length
      ? u.talkgroups.map(tg => `<span class="badge accent" style="margin:2px 4px 2px 0">${esc(tgLabel(tg))}</span>`).join('')
      : (u.unaffiliated ? '<span class="badge warn">未附着</span>' : '<span class="sub">—</span>');
  }

  function unitAclBadge(u) {
    if (!u.inAcl) return '<span class="sub">未登记</span>';
    return `<span class="badge ${u.enabled === false ? 'warn' : 'mute'}">${u.enabled === false ? '已登记·禁用' : '已登记'}</span>`;
  }

  // ---- 电台 IP（SNDCP 绑定 / RID 静态回退）与连通性测试 ----
  // 连通性测试结果按 RID 缓存在内存中（不落盘），定时刷新 renderUnits() 时不会丢失。
  const pingResults = Object.create(null);
  const pingBusy = Object.create(null);

  function normIpInfo(u) {
    const ip = u && typeof u.ip === 'string' ? u.ip.trim() : '';
    let src = String((u && u.ipSource) || '').toUpperCase();
    if (!ip) src = 'NONE';
    else if (src !== 'SNDCP' && src !== 'RID') src = 'RID';
    return { ip, source: src, authorized: !!(u && u.ipAuthorized), accessMode: (u && u.ipAccessMode) || '', nsapi: (u && u.ipNsapi != null) ? u.ipNsapi : null };
  }

  function ipSourceBadge(info) {
    if (!info.ip) return '<span class="badge mute" title="FNE 中没有该电台的活跃 SNDCP 绑定或 RID 静态 IP">未分配</span>';
    if (info.source === 'SNDCP') return `<span class="badge accent" title="来自 FNE 的 SNDCP 会话绑定">${info.authorized ? 'SNDCP' : 'SNDCP（未授权）'}</span>`;
    return '<span class="badge keep" title="来自 RID ACL 静态 IP 配置（未检测到活跃 SNDCP 绑定，仅配置参考）">RID 静态 · 未授权</span>';
  }

  function unitIpBadges(u) {
    const info = normIpInfo(u);
    const sndcpOk = info.ip && info.source === 'SNDCP' && info.authorized;
    return `<div class="ip-main${info.ip ? '' : ' none'}">${info.ip ? esc(info.ip) : '—'}</div>
      <div class="ip-sub">${ipSourceBadge(info)}${sndcpOk ? '<span class="badge good" title="SNDCP 绑定已授权">已授权</span>' : ''}${info.ip && !sndcpOk ? '<span class="badge mute" title="未检测到活跃 SNDCP 授权绑定（电台可能已关机或下线）">未授权</span>' : ''}</div>`;
  }

  const PING_DETAIL_FALLBACK = '电台可能未建立 SNDCP 绑定或不响应 ICMP（fne0 为点对点 TUN）';

  function pingResultHtml(r, compact) {
    if (!r) return '';
    if (r.state === 'busy') {
      return compact
        ? '<span class="unit-ping-result busy">测试中…</span>'
        : '<span class="ping-result busy">测试中…</span>';
    }
    if (r.state === 'error') {
      const msg = r.error || '连通性测试失败';
      if (compact) return `<span class="unit-ping-result bad" title="${esc(msg)}">测试失败：${esc(msg)}</span>`;
      return `<span class="ping-result bad">测试失败<span class="ping-detail">${esc(msg)}</span></span>`;
    }
    const title = esc(r.detail || r.output || '');
    const tip = r.checkedAt ? ` title="${title ? title + ' · ' : ''}检测时间 ${esc(r.checkedAt)}"` : (title ? ` title="${title}"` : '');
    if (r.warn) {
      if (compact) return `<span class="unit-ping-result warn" title="${esc(r.warn)}">已探测 · ${esc(r.warn)}</span>`;
      return `<span class="ping-result warn"${tip}>已探测<span class="ping-detail">${esc(r.warn)}</span></span>`;
    }
    const rttNum = (r.rttMs != null && isFinite(Number(r.rttMs))) ? Number(r.rttMs) : null;
    const ms = rttNum != null ? `${rttNum.toFixed(1)} ms` : '';
    const slowNote = (rttNum != null && rttNum >= 1000) ? '（含电台唤醒/建链）' : '';
    const slowTip = (rttNum != null && rttNum >= 1000) ? ' · 该耗时包含寻呼电台、建立 SNDCP 数据信道与电台唤醒，电台空闲时首次测试通常需 8–13 秒，属正常现象' : '';
    if (r.reachable) {
      const txt = `可达${ms ? ' ' + ms : ''}${slowNote}`;
      const goodTip = r.checkedAt ? ` title="${title ? title + slowTip + ' · ' : (slowTip ? slowTip.slice(3) + ' · ' : '')}检测时间 ${esc(r.checkedAt)}"` : (title || slowTip ? ` title="${esc((title || '') + slowTip)}"` : '');
      if (compact) return `<span class="unit-ping-result good" title="${esc((r.ip ? 'IP ' + r.ip : '') + slowTip)}">${esc(txt)}</span>`;
      return `<span class="ping-result good"${goodTip}>可达${ms ? ` <span class="mono">${esc(ms)}</span>` : ''}${slowNote ? ` <span class="sub">${esc(slowNote)}</span>` : ''}</span>`;
    }
    if (compact) return `<span class="unit-ping-result bad" title="${title}">${r.ip ? '不可达 / 超时' : '未分配 IP'}</span>`;
    return `<span class="ping-result bad"${tip}>${r.ip ? '不可达 / 超时' : '未分配 IP'}</span>${r.error ? ` <span class="ping-detail">${esc(r.error)}</span>` : ''}`;
  }

  async function pingRadio(rid) {
    rid = Number(rid);
    if (!Number.isInteger(rid) || rid < 1) return;
    if (pingBusy[rid]) return;
    pingBusy[rid] = true;
    pingResults[rid] = { state: 'busy' };
    refreshPingViews(rid);
    try {
      const d = await api('/api/kmf/ping', { method: 'POST', body: { rid } });
      if (d && d.ok === false) {
        pingResults[rid] = { state: 'error', error: (d.error || '连通性测试失败') };
      } else {
        const res = {
          state: 'done',
          ip: (d && d.ip) || '',
          ipSource: (d && d.ipSource) || '',
          reachable: !!(d && d.reachable),
          rttMs: d && d.rttMs != null ? d.rttMs : null,
          detail: (d && d.detail) || '',
          output: (d && d.output) || '',
          error: (d && d.error) || '',
          checkedAt: (d && d.checkedAt) || '',
          warn: '',
        };
        if (res.error && !res.reachable) {
          // 服务端可达但本机 ping 无法执行（缺少 ping 程序 / 无权限 / 超时）：单独提示
          res.warn = res.error;
        }
        pingResults[rid] = res;
      }
    } catch (e) {
      pingResults[rid] = { state: 'error', error: (e && e.message) || '连通性测试失败' };
    } finally {
      pingBusy[rid] = false;
    }
    refreshPingViews(rid);
    const r = pingResults[rid];
    if (r.state === 'error') toast(`RID ${rid} 连通性测试失败：${r.error}`, 'error');
    else if (r.warn) toast(`RID ${rid} 连通性测试：${r.warn}`, 'error');
    else if (r.reachable) toast(`RID ${rid} 可达${r.rttMs != null ? '（' + Number(r.rttMs).toFixed(1) + ' ms' + (Number(r.rttMs) >= 1000 ? '，含电台唤醒/建链' : '') + '）' : ''}`, 'success');
    else toast(`RID ${rid} 不可达${r.ip ? '（' + r.ip + '）' : ''}`, 'error');
  }

  function refreshPingViews(rid) {
    const key = String(rid);
    $$('.unit-ping-result[data-ping-rid]').forEach(el => {
      if (el.dataset.pingRid !== key) return;
      el.className = 'unit-ping-result' + pingToneClass(pingResults[rid]);
      el.innerHTML = pingResultHtml(pingResults[rid], true);
    });
    $$('.unit-ping[data-rid]').forEach(el => {
      if (el.dataset.rid !== key) return;
      const busy = !!pingBusy[rid];
      el.disabled = busy;
      el.textContent = busy ? '测试中…' : '连通性测试';
    });
    if (state.page === 'kmf' && String(state.kmfRid) === key) {
      const box = $('#kmf-rid-ping-result');
      if (box) box.innerHTML = pingResultHtml(pingResults[rid], false);
      const btn = $('#kmf-rid-ping-btn');
      if (btn) { btn.disabled = !!pingBusy[rid]; btn.textContent = pingBusy[rid] ? '测试中…' : '连通性测试'; }
    }
  }

  function pingToneClass(r) {
    if (!r) return '';
    if (r.state === 'busy') return ' busy';
    if (r.state === 'error' || r.warn) return ' bad';
    if (r.reachable) return ' good';
    return ' bad';
  }

  function renderKpis(ov) {
    const ok = fneReachable(ov);
    const ver = ok ? (ov.version.version || '') : '';
    const peers = (ov.peers && ov.peers.connected) || [];
    const aclSet = new Set(((ov.peers && ov.peers.acl) || []).map(p => p.peerId));
    const peerPg = splitPeerGroups(peers, aclSet);
    const childHosts = peers.length - peerPg.roots.length;
    const aclCount = (ov.peers && ov.peers.acl && ov.peers.acl.length) || 0;
    const tgs = ov.tgs || [];
    const activeTgs = tgs.filter(t => t.active).length;
    const st = ov.stats || {};
    const units = ov.units || {};
    const calls = st.totalCallsProcessed !== undefined ? st.totalCallsProcessed : '—';
    const activeCalls = st.totalActiveCalls !== undefined ? st.totalActiveCalls : '—';
    const cols = st.totalCallCollisions !== undefined ? st.totalCallCollisions : '—';
    const sw = st.totalCallSwitches !== undefined ? st.totalCallSwitches : '—';
    const cards = [
      kpi('核心网 FNE',
        `<span class="dot ${ok ? 'good' : 'bad'}"></span>${ok ? '运行中' : '不可达'}`,
        ok ? esc(shortVer(ver)) + ' · FNE 服务在线' : '无法连接 FNE REST API',
        ok ? 'good-line' : 'bad-line'),
      kpi('在线基站', `${peerPg.roots.length}<span class="unit">台</span>`, `白名单登记 ${aclCount} 台${childHosts ? ` · 下挂信道主机 ${childHosts} 个` : ''}`, 'accent-line'),
      kpi('已注册设备', `${units.totalRegistered !== undefined ? units.totalRegistered : '—'}<span class="unit">台</span>`,
        `本机注册 ${units.totalDirect !== undefined ? units.totalDirect : '—'} 台 · 关联记录 ${units.totalAffiliations !== undefined ? units.totalAffiliations : '—'} 条`, ''),
      kpi('通话组', `${activeTgs}<span class="unit">/ ${tgs.length} 启用</span>`, '规则文件 talkgroup_rules.yml', ''),
      kpi('活动通话', `${activeCalls}`, `累计呼叫 ${calls} 次`, ''),
      kpi('呼叫统计', `${cols}<span class="unit">冲突</span>`, `呼叫切换 ${sw} 次`, ''),
    ];
    $('#ov-kpis').innerHTML = cards.join('');
  }

  function renderPeersMini(ov) {
    const peers = (ov.peers && ov.peers.connected) || [];
    if (!peers.length) {
      $('#ov-peers').innerHTML = '<div class="table-note" style="border-top:none">当前没有基站主机连接到核心网。</div>';
      return;
    }
    const aclBy = new Map(((ov.peers && ov.peers.acl) || []).map(p => [p.peerId, p.alias || '']));
    const pg = splitPeerGroups(peers, new Set(aclBy.keys()));
    const rows = pg.roots.map(p => {
      const kids = pg.childrenByRoot.get(p.peerId) || [];
      const alias = aclBy.get(p.peerId) || '';
      const ident = p.identity || '';
      const disp = alias || ident || '—';
      const identNote = alias && ident && alias !== ident ? ` <span class="sub">${esc(ident)}</span>` : '';
      const sub = kids.length ? ` <span class="sub">下挂 ${kids.length} 个信道主机</span>` : '';
      return `<tr>
      <td class="tgid-cell">${esc(p.peerId)}</td>
      <td>${esc(disp)}${identNote}${sub}</td>
      <td class="mono">${esc(p.address || '')}${p.port ? ':' + esc(p.port) : ''}</td>
      <td><span class="badge good"><span class="dot good"></span>在线</span></td>
      <td class="num">${esc(p.pingsReceived)}</td>
    </tr>`;
    }).join('');
    $('#ov-peers').innerHTML = `<div class="table-wrap"><table class="table">
      <thead><tr><th>Peer ID</th><th>基站别名 / 标识</th><th>地址</th><th>状态</th><th>心跳</th></tr></thead>
      <tbody>${rows}</tbody></table></div>`;
  }

  function renderOverviewUnits(ov) {
    const box = $('#ov-units');
    if (!box) return;
    const items = ((ov && ov.units && ov.units.items) || []).filter(u => u.registered && u.online !== false && !u.forcedOffline);
    if (!items.length) {
      box.innerHTML = '<div class="table-note" style="border-top:none">当前没有已注册且在线的电台。</div>';
      return;
    }
    const rows = items.map(u => {
      const pinfo = Array.isArray(u.peerInfo) ? u.peerInfo : [];
      const peerTxt = pinfo.length
        ? pinfo.map(p => `${p.label ? esc(p.label) + ' ' : ''}<span class="sub">#${esc(p.peerId)}</span>`).join(', ')
        : '<span class="sub">—</span>';
      const tgs = (u.talkgroups || []).length
        ? u.talkgroups.map(tg => `<span class="badge accent" style="margin:2px 4px 2px 0">${esc(tgLabel(tg))}</span>`).join('')
        : '<span class="sub">—</span>';
      const uip = normIpInfo(u);
      const ipCell = `<td class="ip-cell"><div class="ip-main${uip.ip ? '' : ' none'}">${uip.ip ? esc(uip.ip) : '—'}</div><div class="ip-sub">${ipSourceBadge(uip)}</div></td>`;
      return `<tr>
        <td class="tgid-cell">${esc(u.rid)}</td>
        <td>${esc(u.alias) || '<span class="sub">—</span>'}</td>
        ${ipCell}
        <td>${peerTxt}</td>
        <td>${tgs}</td>
        <td>${unitRegBadge(u)}</td>
        <td class="remark-cell">${u.remark ? esc(u.remark) : '<span class="sub">—</span>'}</td>
      </tr>`;
    }).join('');
    box.innerHTML = `<div class="table-wrap"><table class="table">
      <thead><tr><th>电台 ID (RID)</th><th>别名</th><th>IP 地址</th><th>所属基站</th><th>已关联通话组</th><th>注册状态</th><th>备注</th></tr></thead>
      <tbody>${rows}</tbody></table></div>`;
  }

  function setFnePill(ok, text) {
    const pill = $('#fne-pill');
    pill.classList.toggle('good', ok);
    pill.classList.toggle('bad', !ok);
    pill.querySelector('.dot').className = 'dot ' + (ok ? 'good' : 'bad');
    $('#fne-pill-text').textContent = text;
  }

  function lineLevel(line) {
    const m = /^([DIWEF]):\s/.exec(line);
    return m ? m[1] : '';
  }

  function miniLogHtml(lines) {
    return lines.map(l => `<div class="ln lvl-${lineLevel(l) || 'I'}" style="${lineLevel(l) === 'W' ? 'color:#f3c766' : lineLevel(l) === 'E' || lineLevel(l) === 'F' ? 'color:#f28c8d' : lineLevel(l) === 'D' ? 'color:#8d9aa8' : ''}">${esc(l)}</div>`).join('');
  }

  let overviewBusy = false;
  async function loadOverview(quiet) {
    if (overviewBusy) return;
    overviewBusy = true;
    try {
      const ov = await api('/api/overview');
      state.overview = ov;
      const ok = fneReachable(ov);
      setFnePill(ok, ok ? 'FNE 在线' : 'FNE 不可达');
      if (state.page === 'overview') {
        renderKpis(ov);
        renderPeersMini(ov);
        renderOverviewUnits(ov);
        renderServices(ov.system);
        const navUnits = ov.units ? ov.units.totalRegistered : 0;
        const aclSet = new Set(((ov.peers && ov.peers.acl) || []).map(p => p.peerId));
        const navPeers = (ov.peers && ov.peers.connected) ? splitPeerGroups(ov.peers.connected, aclSet).roots.length : 0;
        $('#nav-units-badge').textContent = navUnits ? String(navUnits) : '';
        $('#nav-peers-badge').textContent = navPeers ? String(navPeers) : '';
      }
      if (!quiet && !ok) {
        toast('核心网 FNE 暂不可达：' + ((ov.errors || [])[0] || ''), 'error');
      }
      // 概览页的迷你实时日志
      if (state.page === 'overview') {
        try {
          const lg = await api('/api/logs?file=DVM&lines=14');
          const box = $('#ov-log');
          if (lg.exists && lg.lines.length) {
            box.innerHTML = miniLogHtml(lg.lines);
          } else {
            box.innerHTML = '<div class="ln">暂无日志（' + esc(lg.file || 'DVM') + ' 尚未生成）</div>';
          }
        } catch (e) { /* 忽略日志预览错误 */ }
      }
    } catch (e) {
      setFnePill(false, '连接失败');
      if (!quiet) toast(e.message, 'error');
    } finally {
      overviewBusy = false;
    }
  }

  // -------------------------------------------------------------------------
  //  FNE 服务控制 & 副本数据同步
  // -------------------------------------------------------------------------
  async function syncReplicas(btn) {
    if (btn) btn.disabled = true;
    try {
      await api('/api/sync', { method: 'POST', body: {} });
      toast('已请求 FNE 立即向已连接基站下发配置（ACL / TGID / 别名 / Peer 列表）', 'success');
    } catch (e) {
      toast('同步失败：' + e.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function bindSyncButton(id) {
    const btn = $(id);
    if (btn) btn.addEventListener('click', () => syncReplicas(btn));
  }
  bindSyncButton('#peer-sync-btn');
  bindSyncButton('#acl-sync-btn');

  const FNE_ACTION_LABELS = { start: '启动', stop: '停止', restart: '重启' };
  async function fneControl(action) {
    const label = FNE_ACTION_LABELS[action];
    if (action !== 'start') {
      const extra = action === 'stop'
        ? '\n停止后基站和电台将无法通过核心网通信。'
        : '\n重启期间（约 1–2 秒）级联会短暂断开并自动重连。';
      const ok = await confirmDialog(`${label} FNE`, `确定${label}核心网 FNE（dvmfne.service）吗？${extra}`, label);
      if (!ok) return;
    }
    const btns = ['#fne-start-btn', '#fne-stop-btn', '#fne-restart-btn'].map(s => $(s)).filter(Boolean);
    btns.forEach(b => { b.disabled = true; });
    try {
      const d = await api('/api/fne/control', { method: 'POST', body: { action } });
      toast(`已${label} FNE（服务状态：${d.state || '—'}）`, 'success');
    } catch (e) {
      toast(`${label} FNE 失败：` + e.message, 'error');
    } finally {
      btns.forEach(b => { b.disabled = false; });
      setTimeout(() => loadOverview(true), 800);
    }
  }
  ['start', 'stop', 'restart'].forEach(action => {
    const btn = $('#fne-' + action + '-btn');
    if (btn) btn.addEventListener('click', () => fneControl(action));
  });

  // -------------------------------------------------------------------------
  //  通话组
  // -------------------------------------------------------------------------
  const TG_TYPE_NAMES = ['dmr', 'p25', 'nxdn', 'analog'];
  const TG_TYPE_LABELS = { dmr: 'DMR', p25: 'P25', nxdn: 'NXDN', analog: '模拟' };
  const TG_STRAP_LABELS = { 0: '可选', 1: '固定加密', 2: '固定明文' };
  const TG_TYPE_HINTS = {
    dmr: 'DMR 使用 TGID + 时隙（TS1/TS2）区分通话组，TGID 范围 1-16777215；DMR 不使用 Strapping（保存为 0）。',
    p25: 'P25 不使用 DMR 时隙（slot 固定为 1），TGID 范围 1-65535；可用 Strapping 指定加密策略（0 可选 / 1 固定加密 / 2 固定明文）。',
    nxdn: 'NXDN 不使用 DMR 时隙（slot 固定为 1），TGID 范围 1-65535；可用 Strapping 与回环测试（Parrot）。',
    analog: '模拟（Analog）不使用 DMR 时隙（slot 固定为 1），TGID 范围 1-65535；可用 Strapping 与回环测试（Parrot）。',
  };

  function tgRuleSummary(t) {
    const parts = [];
    if (t.inclusion.length) parts.push(`含 ${t.inclusion.join(',')}`);
    if (t.exclusion.length) parts.push(`排 ${t.exclusion.join(',')}`);
    if (t.always.length) parts.push(`始终 ${t.always.join(',')}`);
    if (t.preferred.length) parts.push(`首选 ${t.preferred.join(',')}`);
    if (t.permittedRids.length) parts.push(`RID ${t.permittedRids.join(',')}`);
    if (t.rewrite.length) parts.push(`重写 ${t.rewrite.length} 条`);
    return parts.length ? parts.map(esc).join('<br>') : '<span class="sub">无限制</span>';
  }

  function renderTgs() {
    const q = state.tgSearch.trim().toLowerCase();
    const list = state.tgs.filter(t => !q ||
      String(t.tgid).includes(q) || (t.name || '').toLowerCase().includes(q) || (t.alias || '').toLowerCase().includes(q));
    const tbody = $('#tg-tbody');
    if (!list.length) {
      tbody.innerHTML = `<tr><td colspan="11" class="empty">${state.tgs.length ? '没有匹配的通话组' : '暂无通话组规则'}</td></tr>`;
    } else {
      tbody.innerHTML = list.map(t => {
        const key = t.tgid + '-' + t.slot;
        const ttype = TG_TYPE_NAMES.includes(t.type) ? t.type : 'dmr';
        const isDmr = ttype === 'dmr';
        return `<tr data-tgid="${t.tgid}" data-slot="${t.slot}">
          <td><label class="switch" title="${t.active ? '点击停用' : '点击启用'}">
            <input type="checkbox" class="tg-toggle" data-tgid="${t.tgid}" data-slot="${t.slot}" ${t.active ? 'checked' : ''}>
            <span class="slider"></span></label></td>
          <td><span class="badge accent" title="通话组类型">${esc(TG_TYPE_LABELS[ttype] || 'DMR')}</span></td>
          <td class="tgid-cell">${t.tgid}</td>
          <td>${isDmr ? `<span class="badge mute">TS${t.slot}</span>` : '<span class="sub" title="该模式不使用 DMR 时隙（slot=1）">—</span>'}</td>
          <td>${esc(t.name) || '<span class="sub">—</span>'}</td>
          <td class="sub">${esc(t.alias) || '—'}</td>
          <td>${t.affiliated ? '<span class="badge warn">需关联</span>' : '<span class="badge mute">不要求</span>'}</td>
          <td>${t.parrot ? '<span class="badge accent">Parrot</span>' : '<span class="sub">—</span>'}</td>
          <td>${isDmr ? '<span class="sub" title="DMR 不使用 Strapping">—</span>' : `<span class="badge mute" title="Strapping ${t.strapping}">${t.strapping} · ${esc(TG_STRAP_LABELS[t.strapping] || '')}</span>`}</td>
          <td class="sub">${tgRuleSummary(t)}</td>
          <td class="right"><span class="cell-actions">
            <button class="btn btn-sm tg-edit" data-key="${key}">编辑</button>
            <button class="btn btn-sm btn-danger tg-del" data-key="${key}">删除</button>
          </span></td>
        </tr>`;
      }).join('');
    }
    const activeCount = state.tgs.filter(t => t.active).length;
    $('#tg-note').textContent = `共 ${state.tgs.length} 个通话组，其中 ${activeCount} 个启用。开关、编辑或删除后会立即调用核心网 REST API 并通过 /tg/commit 写入 talkgroup_rules.yml。` +
      (state.tgs.length ? '' : ' （“重新加载规则”可从文件重新载入）');
  }

  async function loadTalkgroups(quiet) {
    try {
      const d = await api('/api/talkgroups');
      state.tgs = d.tgs || [];
      if (state.page === 'talkgroups') renderTgs();
      const active = state.tgs.filter(t => t.active).length;
      const badge = $('#nav-units-badge');
      if (badge && state.page !== 'overview') { /* 保持概览计算值 */ }
      $('#tg-search');
      return { active };
    } catch (e) {
      if (!quiet) toast(e.message, 'error');
    }
  }

  function findTg(key) {
    return state.tgs.find(t => (t.tgid + '-' + t.slot) === key);
  }

  $('#tg-tbody').addEventListener('change', async (ev) => {
    const input = ev.target.closest('.tg-toggle');
    if (!input) return;
    const tgid = Number(input.dataset.tgid);
    const slot = Number(input.dataset.slot);
    const active = input.checked;
    input.disabled = true;
    state.tgBusy = true;
    try {
      const d = await api('/api/talkgroups/toggle', { method: 'POST', body: { tgid, slot, active } });
      state.tgs = d.tgs || state.tgs;
      renderTgs();
      if (d.committed === false) toast(`TG ${tgid} 已${active ? '启用' : '停用'}，但写入文件失败：${d.warning || ''}`, 'error');
      else toast(`通话组 TG ${tgid}（时隙 ${slot}）已${active ? '启用' : '停用'}`, 'success');
    } catch (e) {
      input.checked = !active;
      input.disabled = false;
      toast('操作失败：' + e.message, 'error');
    } finally {
      state.tgBusy = false;
      const again = $(`.tg-toggle[data-tgid="${tgid}"][data-slot="${slot}"]`);
      if (again) again.disabled = false;
    }
  });

  $('#tg-tbody').addEventListener('click', async (ev) => {
    const editBtn = ev.target.closest('.tg-edit');
    const delBtn = ev.target.closest('.tg-del');
    if (editBtn) {
      const t = findTg(editBtn.dataset.key);
      if (t) openTgModal(t);
    } else if (delBtn) {
      const t = findTg(delBtn.dataset.key);
      if (!t) return;
      const ok = await confirmDialog('删除通话组', `确定删除通话组「${t.name}」（${TG_TYPE_LABELS[t.type] || 'DMR'} · TGID ${t.tgid}${(t.type || 'dmr') === 'dmr' ? '，时隙 ' + t.slot : ''}）吗？\n该操作会立即写入 talkgroup_rules.yml，正在使用该通话组的电台将无法继续呼叫。`, '删除');
      if (!ok) return;
      state.tgBusy = true;
      try {
        const d = await api('/api/talkgroups/delete', { method: 'POST', body: { tgid: t.tgid, slot: t.slot } });
        state.tgs = d.tgs || [];
        renderTgs();
        if (d.committed === false) toast(`已删除但写入文件失败：${d.warning || ''}`, 'error');
        else toast(`已删除通话组 TG ${t.tgid}`, 'success');
      } catch (e) {
        toast('删除失败：' + e.message, 'error');
      } finally { state.tgBusy = false; }
    }
  });

  $('#tg-search').addEventListener('input', (ev) => { state.tgSearch = ev.target.value; renderTgs(); });

  $('#tg-reload-btn').addEventListener('click', async () => {
    try {
      const d = await api('/api/talkgroups/reload', { method: 'POST', body: {} });
      state.tgs = d.tgs || [];
      renderTgs();
      toast('已从 talkgroup_rules.yml 重新加载通话组规则', 'success');
    } catch (e) { toast('重新加载失败：' + e.message, 'error'); }
  });

  // ---- 编辑弹窗 ----
  function parseIntList(text) {
    const raw = String(text || '').trim();
    if (!raw) return [];
    const out = [];
    for (const part of raw.split(/[\s,，]+/)) {
      if (!part) continue;
      if (!/^\d+$/.test(part)) throw new Error(`“${part}” 不是有效的数字`);
      const n = Number(part);
      if (n > 4294967295) throw new Error(`数值 ${n} 超出范围`);
      out.push(n);
    }
    return out;
  }

  function parseRewrite(text, allowSlot) {
    const out = [];
    const lines = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    for (const line of lines) {
      const parts = line.split(/[\s,，]+/).filter(Boolean);
      if (allowSlot) {
        if (parts.length !== 3 || parts.some(p => !/^\d+$/.test(p))) {
          throw new Error(`重写规则格式应为 peerid,tgid,slot：${line}`);
        }
        const slot = Number(parts[2]);
        if (slot !== 1 && slot !== 2) throw new Error(`重写规则时隙只能是 1 或 2：${line}`);
        out.push({ peerid: Number(parts[0]), tgid: Number(parts[1]), slot });
      } else {
        if ((parts.length !== 2 && parts.length !== 3) || parts.some(p => !/^\d+$/.test(p))) {
          throw new Error(`重写规则格式应为 peerid,tgid（slot 固定 1）：${line}`);
        }
        out.push({ peerid: Number(parts[0]), tgid: Number(parts[1]), slot: 1 });
      }
    }
    return out;
  }

  function applyTgTypeUi(type, editing) {
    if (!TG_TYPE_NAMES.includes(type)) type = 'dmr';
    const isDmr = type === 'dmr';
    $('#f-slot-field').classList.toggle('hidden', !isDmr);
    $('#f-strapping-field').classList.toggle('hidden', isDmr);
    $('#f-tgid').max = isDmr ? '16777215' : '65535';
    if (!isDmr) $('#f-slot').value = '1';
    if (isDmr) $('#f-strapping').value = '0';
    $('#f-slot').disabled = !isDmr;
    $('#f-strapping').disabled = isDmr;
    $('#f-type-hint').textContent = TG_TYPE_HINTS[type] || '';
    $('#f-rewrite-label').textContent = isDmr
      ? 'TGID 重写规则（每行一条：peerid,tgid,slot）'
      : 'TGID 重写规则（每行一条：peerid,tgid，slot 固定 1）';
    $('#f-rewrite').placeholder = isDmr ? '例如：9000990,9999,1' : '例如：9000990,9999';
  }

  function openTgModal(t) {
    state.editing = t ? { tgid: t.tgid, slot: t.slot } : null;
    const type = t && TG_TYPE_NAMES.includes(t.type) ? t.type : 'dmr';
    $('#tg-modal-title').textContent = t ? `编辑通话组 TG ${t.tgid}` : '新增通话组';
    $('#f-type').value = type;
    $('#f-tgid').value = t ? t.tgid : '';
    $('#f-tgid').disabled = !!t;
    $('#f-slot').value = String(t ? t.slot : 1);
    $('#f-name').value = t ? t.name : '';
    $('#f-alias').value = t ? (t.alias || '') : '';
    $('#f-active').checked = t ? t.active : true;
    $('#f-affiliated').checked = t ? t.affiliated : false;
    $('#f-parrot').checked = t ? t.parrot : false;
    $('#f-strapping').value = String(t && t.strapping !== undefined ? t.strapping : 0);
    $('#f-inclusion').value = t ? (t.inclusion || []).join(', ') : '';
    $('#f-exclusion').value = t ? (t.exclusion || []).join(', ') : '';
    $('#f-always').value = t ? (t.always || []).join(', ') : '';
    $('#f-preferred').value = t ? (t.preferred || []).join(', ') : '';
    $('#f-rids').value = t ? (t.permittedRids || []).join(', ') : '';
    $('#f-rewrite').value = t ? (t.rewrite || []).map(r => `${r.peerid},${r.tgid},${r.slot}`).join('\n') : '';
    applyTgTypeUi(type, !!t);
    $('#tg-form-error').textContent = '';
    $('#tg-modal').classList.remove('hidden');
    setTimeout(() => { if (!t) $('#f-tgid').focus(); else $('#f-name').focus(); }, 30);
  }

  function closeTgModal() {
    $('#tg-modal').classList.add('hidden');
    state.editing = null;
  }

  $('#tg-add-btn').addEventListener('click', () => openTgModal(null));
  $('#f-type').addEventListener('change', (ev) => { applyTgTypeUi(ev.target.value, !!state.editing); });
  $('#tg-modal-close').addEventListener('click', closeTgModal);
  $('#tg-modal-cancel').addEventListener('click', closeTgModal);
  $('#tg-modal').addEventListener('mousedown', (ev) => { if (ev.target === $('#tg-modal')) closeTgModal(); });

  $('#tg-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const errEl = $('#tg-form-error');
    errEl.textContent = '';
    let payload;
    try {
      const type = $('#f-type').value;
      const isDmr = type === 'dmr';
      const tgid = Number($('#f-tgid').value);
      payload = {
        type,
        tgid,
        slot: isDmr ? Number($('#f-slot').value) : 1,
        name: $('#f-name').value.trim(),
        alias: $('#f-alias').value.trim(),
        active: $('#f-active').checked,
        affiliated: $('#f-affiliated').checked,
        parrot: $('#f-parrot').checked,
        strapping: isDmr ? 0 : Number($('#f-strapping').value),
        inclusion: parseIntList($('#f-inclusion').value),
        exclusion: parseIntList($('#f-exclusion').value),
        always: parseIntList($('#f-always').value),
        preferred: parseIntList($('#f-preferred').value),
        permittedRids: parseIntList($('#f-rids').value),
        rewrite: parseRewrite($('#f-rewrite').value, isDmr),
        orig: state.editing ? { tgid: state.editing.tgid, slot: state.editing.slot } : null,
      };
      if (!payload.name) throw new Error('请填写名称');
      if (isDmr) {
        if (!(payload.tgid >= 1 && payload.tgid <= 16777215)) throw new Error('DMR 通话组 TGID 取值范围 1 - 16777215');
        if (payload.slot !== 1 && payload.slot !== 2) throw new Error('DMR 通话组时隙只能是 1 或 2');
      } else {
        if (!(payload.tgid >= 1 && payload.tgid <= 65535)) throw new Error(`${TG_TYPE_LABELS[type]} 通话组 TGID 取值范围 1 - 65535`);
        if (![0, 1, 2].includes(payload.strapping)) throw new Error('Strapping 只能是 0、1 或 2');
      }
      if (payload.inclusion.length && payload.exclusion.length) {
        /* 允许，但给出提示（FNE 以 inclusion 优先） */
      }
    } catch (e) {
      errEl.textContent = e.message;
      return;
    }
    const btn = $('#tg-save-btn');
    btn.disabled = true;
    state.tgBusy = true;
    try {
      const d = await api('/api/talkgroups/save', { method: 'POST', body: payload });
      state.tgs = d.tgs || [];
      renderTgs();
      closeTgModal();
      if (d.committed === false) toast(`TG ${payload.tgid} 已生效，但写入文件失败：${d.warning || ''}`, 'error');
      else toast(`通话组 TG ${payload.tgid} 已保存并写入 talkgroup_rules.yml`, 'success');
    } catch (e) {
      errEl.textContent = e.message;
    } finally {
      btn.disabled = false;
      state.tgBusy = false;
    }
  });

  // -------------------------------------------------------------------------
  //  通用确认弹窗
  // -------------------------------------------------------------------------
  let confirmResolve = null;
  function confirmDialog(title, text, okLabel) {
    return new Promise((resolve) => {
      confirmResolve = resolve;
      $('#confirm-title').textContent = title;
      $('#confirm-text').textContent = text;
      $('#confirm-ok').textContent = okLabel || '确认';
      $('#confirm-modal').classList.remove('hidden');
    });
  }
  function closeConfirm(result) {
    $('#confirm-modal').classList.add('hidden');
    if (confirmResolve) { const r = confirmResolve; confirmResolve = null; r(result); }
  }
  $('#confirm-ok').addEventListener('click', () => closeConfirm(true));
  $('#confirm-cancel').addEventListener('click', () => closeConfirm(false));
  $('#confirm-close').addEventListener('click', () => closeConfirm(false));
  $('#confirm-modal').addEventListener('mousedown', (ev) => { if (ev.target === $('#confirm-modal')) closeConfirm(false); });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (!$('#kmf-zeroize-modal').classList.contains('hidden')) kmfCloseZeroizeModal();
      else if (!$('#confirm-modal').classList.contains('hidden')) closeConfirm(false);
      else if (!$('#key-modal').classList.contains('hidden')) closeKeyModal();
      else if (!$('#remark-modal').classList.contains('hidden')) closeRemarkModal();
      else if (!$('#pwd-modal').classList.contains('hidden')) closePwdModal();
      else if (!$('#tg-modal').classList.contains('hidden')) closeTgModal();
      else if (!$('#peer-modal').classList.contains('hidden')) closePeerModal();
    }
  });

  // -------------------------------------------------------------------------
  //  设备注册
  // -------------------------------------------------------------------------
  function tgLabel(tgid) {
    const list = (state.overview && state.overview.tgs) || state.tgs || [];
    const t = list.find(x => x.tgid === tgid);
    return t && t.name ? `${tgid} · ${t.name}` : String(tgid);
  }

  function unitRowHtml(u, withPeerCol) {
    const remark = u.remark ? esc(u.remark) : '<span class="sub">—</span>';
    const ridNum = Number(u.rid);
    const cells = [
      `<td class="tgid-cell">${esc(u.rid)}</td>`,
      `<td>${esc(u.alias) || '<span class="sub">—</span>'}</td>`,
      `<td class="remark-cell">${remark}</td>`,
      `<td class="ip-cell">${unitIpBadges(u)}</td>`,
      `<td>${unitRegBadge(u)}</td>`,
    ];
    if (withPeerCol) cells.push(`<td>${unitPeerBadges(u)}</td>`);
    cells.push(`<td>${unitTgBadges(u)}</td>`);
    cells.push(`<td>${unitAclBadge(u)}</td>`);
    const firstPeer = (u.peerIds || [])[0] || u.forcedPeerId || 0;
    const actBtn = `<button class="btn btn-sm btn-danger-strong unit-action" data-action="force-offline" data-rid="${esc(u.rid)}" data-peer="${esc(firstPeer)}" title="清除该电台的注册记录、通话组亲和关系并释放 IP">强制下线</button>`;
    const pingBusyNow = !!pingBusy[ridNum];
    const pingBtn = `<button type="button" class="btn btn-sm unit-ping" data-rid="${esc(u.rid)}" title="通过管理服务端向该电台当前 IP 发送 ICMP 连通性测试" ${pingBusyNow ? 'disabled' : ''}>${pingBusyNow ? '测试中…' : '连通性测试'}</button>`;
    const pingRes = pingResultHtml(pingResults[ridNum], true);
    const pingTone = pingToneClass(pingResults[ridNum]);
    cells.push(`<td class="right"><span class="unit-actions-wrap"><span class="cell-actions"><button class="btn btn-sm unit-remark" data-rid="${esc(u.rid)}">备注</button>${pingBtn}${actBtn}</span><span class="unit-ping-result${pingTone}" data-ping-rid="${esc(u.rid)}">${pingRes}</span></span></td>`);
    return `<tr class="group-child">${cells.join('')}</tr>`;
  }

  function renderUnits(d) {
    const units = (d.units || []).filter(u => u.registered && u.online !== false && !u.forcedOffline);
    const grants = d.grants || [];
    const affiliatedCount = units.filter(u => u.talkgroups.length).length;
    $('#units-kpis').innerHTML = [
      kpi('已注册设备', `${d.totalRegistered !== undefined ? d.totalRegistered : '—'}<span class="unit">台</span>`, `本机直接注册 ${d.totalDirect !== undefined ? d.totalDirect : '—'} 台 · 含级联 FNE 上报设备`, 'accent-line'),
      kpi('已关联设备', `${affiliatedCount}<span class="unit">台</span>`, `关联记录 ${d.totalAffiliations !== undefined ? d.totalAffiliations : '—'} 条`, ''),
      kpi('活动 Grants', `${grants.length}<span class="unit">个</span>`, '当前有效的呼叫授权', ''),
    ].join('');
    $('#units-updated').textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });

    const tbody = $('#units-tbody');
    if (!units.length) {
      tbody.innerHTML = '<tr><td colspan="9" class="empty">当前没有已注册且在线的电台设备</td></tr>';
    } else {
      const groups = new Map();
      const ungrouped = [];
      units.forEach(u => {
        const pinfo = Array.isArray(u.peerInfo) && u.peerInfo.length ? u.peerInfo
          : (u.peerIds || []).map(id => ({ peerId: id, label: '', online: false }));
        if (pinfo.length) {
          const key = String(pinfo[0].peerId);
          if (!groups.has(key)) groups.set(key, { key, peer: pinfo[0], units: [] });
          groups.get(key).units.push(u);
        } else {
          ungrouped.push(u);
        }
      });
      const html = [];
      const groupHeader = (key, title, peerBadgeHtml, count) => {
        const expanded = state.expandedUnitGroups[key] !== false;
        return `<tr class="group-row"><td colspan="9">
          <button class="group-toggle unit-group-toggle" data-group="${esc(key)}" aria-expanded="${expanded}" title="展开/收起"><span class="chev">${expanded ? '▾' : '▸'}</span></button>
          <span class="group-title">${esc(title)}</span>${peerBadgeHtml || ''}
          <span class="sub">下挂设备 ${count} 台</span>
        </td></tr>`;
      };
      const order = Array.from(groups.values()).sort((a, b) => Number(a.key) - Number(b.key));
      order.forEach(g => {
        const p = g.peer;
        const label = p.label ? `${esc(p.label)} #${esc(p.peerId)}` : `Peer ${esc(p.peerId)}`;
        const badge = `<span class="badge ${p.online ? 'good' : 'mute'}"><span class="dot ${p.online ? 'good' : 'idle'}"></span>${label} ${p.online ? '在线' : '离线'}</span>`;
        html.push(groupHeader(g.key, `基站 Peer ${g.key}`, badge, g.units.length));
        if (state.expandedUnitGroups[g.key] !== false) {
          g.units.forEach(u => html.push(unitRowHtml(u, true)));
        }
      });
      if (ungrouped.length) {
        const key = 'none';
        html.push(groupHeader(key, '未归属基站', '', ungrouped.length));
        if (state.expandedUnitGroups[key] !== false) {
          ungrouped.forEach(u => html.push(unitRowHtml(u, true)));
        }
      }
      tbody.innerHTML = html.join('');
    }

    const gbody = $('#grants-tbody');
    if (!grants.length) {
      gbody.innerHTML = '<tr><td colspan="3" class="empty">当前没有活动的呼叫授权</td></tr>';
    } else {
      gbody.innerHTML = grants.map(g => `<tr>
        <td class="tgid-cell">${esc(tgLabel(g.dstId))}</td>
        <td class="num">${esc(g.srcId)}</td>
        <td class="num sub">${esc(g.ssrc)}</td>
      </tr>`).join('');
    }
    $('#nav-units-badge').textContent = d.totalRegistered ? String(d.totalRegistered) : '';
  }

  async function loadUnits(quiet) {
    try {
      if (!state.overview) { try { state.overview = await api('/api/overview'); } catch (e) { /* ignore */ } }
      const d = await api('/api/units');
      state.units = d;
      if (state.page === 'units') renderUnits(d);
      else if (state.page === 'peers' && state.peers) renderPeers(state.peers, state.overview, d);
    } catch (e) {
      if (!quiet) toast(e.message, 'error');
    }
  }

  // ---- 电台备注编辑 ----
  function findUnit(rid) {
    return ((state.units && state.units.units) || []).find(u => u.rid === Number(rid));
  }

  function openRemarkModal(u) {
    if (!u) return;
    state.editingRemark = u.rid;
    $('#remark-modal-title').textContent = `编辑备注 · RID ${u.rid}`;
    const meta = [u.alias ? u.alias : '', u.registered ? '已注册' : '未注册', u.peerInfo && u.peerInfo.length ? '基站 ' + u.peerInfo.map(p => p.label || ('Peer ' + p.peerId)).join(', ') : ''].filter(Boolean).join(' · ');
    $('#remark-modal-sub').textContent = meta;
    $('#r-remark').value = u.remark || '';
    $('#remark-form-error').textContent = '';
    $('#remark-modal').classList.remove('hidden');
    setTimeout(() => $('#r-remark').focus(), 30);
  }

  function closeRemarkModal() {
    $('#remark-modal').classList.add('hidden');
    state.editingRemark = null;
  }

  $('#remark-modal-close').addEventListener('click', closeRemarkModal);
  $('#remark-modal-cancel').addEventListener('click', closeRemarkModal);
  $('#remark-modal').addEventListener('mousedown', (ev) => { if (ev.target === $('#remark-modal')) closeRemarkModal(); });

  $('#remark-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const errEl = $('#remark-form-error');
    errEl.textContent = '';
    const rid = state.editingRemark;
    if (rid === null) return;
    const remark = $('#r-remark').value.trim();
    if (remark.length > 80) { errEl.textContent = '备注不超过 80 个字符'; return; }
    const btn = $('#remark-save-btn');
    btn.disabled = true;
    try {
      const d = await api('/api/units/remark', { method: 'POST', body: { rid, remark } });
      state.units = d;
      if (state.page === 'peers') renderPeers(state.peers, state.overview, d);
      else renderUnits(d);
      closeRemarkModal();
      toast(remark ? `已保存 RID ${rid} 的备注` : `已清除 RID ${rid} 的备注`, 'success');
    } catch (e) {
      errEl.textContent = e.message;
    } finally {
      btn.disabled = false;
    }
  });

  async function handleUnitActionClick(act) {
    const rid = Number(act.dataset.rid);
    const action = act.dataset.action;
    const peerId = Number(act.dataset.peer) || 0;
    const u = findUnit(rid);
    const name = u && u.alias ? `（${u.alias}）` : '';
    const ok = await confirmDialog(
      '强制下线电台',
      `确定强制下线 RID ${rid}${name} 吗？\n将清除该电台在中心 FNE 的注册记录、通话组亲和关系和路由，并释放其 SNDCP 绑定与 IP，电台将从已注册设备列表中移除。\n不会发送 Inhibit（遥毙），电台需要重新开机注册或触发重新登记后才能重新上线。`,
      '强制下线');
    if (!ok) return;
    act.disabled = true;
    act.textContent = '下线中…';
    try {
      const d = await api('/api/units/action', { method: 'POST', body: { rid, action, peerId } });
      if (d.units) {
        state.units = d.units;
        if (state.page === 'units') renderUnits(d.units);
        else if (state.page === 'peers' && state.peers) renderPeers(state.peers, state.overview, d.units);
      }
      toast(d.message || '已强制下线', 'success');
      setTimeout(() => loadUnits(true), 1000);
    } catch (e) {
      toast('强制下线失败：' + e.message, 'error');
    } finally {
      act.disabled = false;
      act.textContent = '强制下线';
    }
  }

  async function handleUnitPingClick(btn) {
    const rid = Number(btn.dataset.rid);
    if (!Number.isInteger(rid) || rid < 1) return;
    const busy = !!pingBusy[rid];
    $$('.unit-ping[data-rid]').forEach(el => { if (Number(el.dataset.rid) === rid) { el.disabled = true; el.textContent = '测试中…'; } });
    if (!busy) await pingRadio(rid);
    else refreshPingViews(rid);
  }

  $('#units-tbody').addEventListener('click', async (ev) => {
    const gt = ev.target.closest('.unit-group-toggle');
    if (gt) {
      const key = gt.dataset.group;
      state.expandedUnitGroups[key] = state.expandedUnitGroups[key] === false;
      if (state.units) renderUnits(state.units);
      return;
    }
    const ping = ev.target.closest('.unit-ping');
    if (ping) {
      await handleUnitPingClick(ping);
      return;
    }
    const act = ev.target.closest('.unit-action');
    if (act) {
      await handleUnitActionClick(act);
      return;
    }
    const btn = ev.target.closest('.unit-remark');
    if (btn) openRemarkModal(findUnit(btn.dataset.rid));
  });

  // -------------------------------------------------------------------------
  //  修改登录密码
  // -------------------------------------------------------------------------
  function openPwdModal() {
    $('#pw-current').value = '';
    $('#pw-new').value = '';
    $('#pw-confirm').value = '';
    $('#pwd-form-error').textContent = '';
    $('#pwd-modal').classList.remove('hidden');
    setTimeout(() => $('#pw-current').focus(), 30);
  }

  function closePwdModal() {
    $('#pwd-modal').classList.add('hidden');
  }

  $('#pwd-btn').addEventListener('click', openPwdModal);
  $('#pwd-modal-close').addEventListener('click', closePwdModal);
  $('#pwd-modal-cancel').addEventListener('click', closePwdModal);
  $('#pwd-modal').addEventListener('mousedown', (ev) => { if (ev.target === $('#pwd-modal')) closePwdModal(); });

  $('#pwd-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const errEl = $('#pwd-form-error');
    errEl.textContent = '';
    const current = $('#pw-current').value;
    const next = $('#pw-new').value;
    const confirm = $('#pw-confirm').value;
    if (!current) { errEl.textContent = '请输入当前密码'; return; }
    if (next.length < 8 || next.length > 128) { errEl.textContent = '新密码长度需为 8 - 128 个字符'; return; }
    if (next !== next.trim()) { errEl.textContent = '新密码首尾不能有空白字符'; return; }
    if (next === current) { errEl.textContent = '新密码不能与当前密码相同'; return; }
    if (next !== confirm) { errEl.textContent = '两次输入的新密码不一致'; return; }
    const btn = $('#pwd-save-btn');
    btn.disabled = true;
    try {
      const d = await api('/api/password', { method: 'POST', body: { current, new: next } });
      closePwdModal();
      toast(d.message || '登录密码已修改', 'success');
    } catch (e) {
      errEl.textContent = e.message;
    } finally {
      btn.disabled = false;
    }
  });

  // -------------------------------------------------------------------------
  //  基站注册
  // -------------------------------------------------------------------------
  function peerPermHtml(a) {
    if (!a) return '<span class="sub">—</span>';
    const tags = [];
    if (a.replica) tags.push('Replica');
    if (a.canRequestKeys) tags.push('取密钥');
    if (a.canIssueInhibit) tags.push('可抑制');
    if (a.hasCallPriority) tags.push('呼叫优先');
    if (a.telephoneInterconnect) tags.push('电话互连');
    tags.push(a.allowUnitToUnit === false ? '禁个呼' : '允许个呼');
    return tags.length ? tags.map(x => `<span class="badge accent" style="margin:1px 3px 1px 0">${esc(x)}</span>`).join('') : '<span class="sub">默认</span>';
  }

  function renderPeers(d, ov, unitsData) {
    const st = (ov && ov.status) || {};
    const ver = (ov && ov.version && ov.version.version) || '—';
    const peers = d.connected || [];
    const acl = new Map((d.acl || []).map(p => [p.peerId, p]));
    const conn = new Map(peers.map(p => [p.peerId, p]));
    const units = (unitsData && unitsData.units) || [];

    // 同一控制信道下的语音信道主机（VC）归入对应 CC 基站的下拉栏；级联 FNE 仍兼容 parentPeerId
    // 合并在线连接与白名单记录，使离线 CC/VC 也能按归属关系显示在同一个展开栏内。
    const knownById = new Map();
    (d.acl || []).forEach(a => {
      knownById.set(a.peerId, {
        peerId: a.peerId,
        connected: false,
        identity: a.alias || '',
        type: a.type || 'other',
        group: a.group || '',
        parentPeerId: 0,
        metaParentId: Number(a.parentPeerId || 0),
      });
    });
    peers.forEach(p => {
      const base = knownById.get(p.peerId) || {};
      knownById.set(p.peerId, Object.assign({}, base, p, {
        metaParentId: Number(p.metaParentId || base.metaParentId || 0),
      }));
    });
    const groupedPeers = Array.from(knownById.values());
    const pg = splitPeerGroups(groupedPeers, new Set(acl.keys()));
    const childrenByRoot = pg.childrenByRoot;
    const childIds = pg.childIds;
    const rootPeers = pg.roots;
    const onlineRoots = rootPeers.filter(p => p.connected).length;
    const devicesUnder = (id) => {
      const ids = new Set([id, ...((childrenByRoot.get(id) || []).map(c => c.peerId))]);
      return units.filter(u => (u.peerIds || []).some(pid => ids.has(pid)));
    };

    const master = [
      ['核心网 Peer ID', st.peerId !== undefined ? st.peerId : '—', 'mono'],
      ['监听地址', '0.0.0.0:62031（元数据 62032）', 'mono'],
      ['在线基站', `${onlineRoots} 台${childIds.size ? `（下挂 ${childIds.size} 个信道主机）` : ''}`, 'sans'],
      ['协议开关', `DMR ${st.dmrEnabled ? '开' : '关'} · P25 ${st.p25Enabled ? '开' : '关'} · NXDN ${st.nxdnEnabled ? '开' : '关'}`, 'sans'],
      ['FNE 版本', shortVer(ver), 'sans'],
    ].map(([k, v, cls]) => `<div class="master-item"><div class="k">${esc(k)}</div><div class="v ${cls}">${esc(v)}</div></div>`).join('');
    $('#peers-master').innerHTML = master;

    const ids = Array.from(new Set([...acl.keys(), ...conn.keys()])).filter(id => !childIds.has(id)).sort((a, b) => a - b);
    const tbody = $('#peers-tbody');
    if (!ids.length) {
      tbody.innerHTML = '<tr><td colspan="11" class="empty">尚无基站主机连接，也没有白名单记录（点击“＋ 新增 Peer”添加）</td></tr>';
    } else {
      const peerGroupOf = (id) => {
        const a = acl.get(id);
        const c = conn.get(id);
        return String((a && a.group) || (c && c.group) || '').trim();
      };
      const folderOrder = [];
      const folderPeers = new Map();
      (d.groups || []).forEach(g => {
        const name = String((g && g.name) || '').trim();
        if (name && !folderPeers.has(name)) {
          folderOrder.push(name);
          folderPeers.set(name, []);
        }
      });
      const ungroupedIds = [];
      ids.forEach(id => {
        const g = peerGroupOf(id);
        if (!g) { ungroupedIds.push(id); return; }
        if (!folderPeers.has(g)) { folderOrder.push(g); folderPeers.set(g, []); }
        folderPeers.get(g).push(id);
      });
      const rowHtml = (id) => {
        const c = conn.get(id);
        const a = acl.get(id);
        const online = !!(c && c.connected);
        const name = (a && a.alias) || (c && c.identity) || '—';
        const identNote = (a && a.alias && c && c.identity && a.alias !== c.identity) ? ` <span class="sub">(${esc(c.identity)})</span>` : '';
        const addr = c ? `${c.address || ''}${c.port ? ':' + c.port : ''}` : '—';
        const hb = c ? `收 ${esc(c.pingsReceived)} 次 · 漏 ${esc(c.missedMetadataUpdates)}` : '—';
        const lastPing = (c && c.lastPing) ? c.lastPing : '—';
        const ch = peerChannelText(c);
        const actions = [];
        if (a) {
          actions.push(`<button class="btn btn-sm peer-edit" data-peer="${esc(id)}">编辑</button>`);
          actions.push(`<button class="btn btn-sm btn-danger peer-del" data-peer="${esc(id)}">删除</button>`);
        }
        if (online) {
          actions.push(`<button class="btn btn-sm btn-danger peer-reset" data-peer="${esc(id)}">重置连接</button>`);
        }
        const op = actions.length ? `<span class="cell-actions">${actions.join('')}</span>` : '<span class="sub">—</span>';
        const kids = childrenByRoot.get(id) || [];
        const devs = devicesUnder(id);
        const hasSub = kids.length > 0 || devs.length > 0;
        const expanded = !!state.expandedPeers[id];
        const toggle = hasSub
          ? `<button class="group-toggle peer-expand" data-peer="${esc(id)}" aria-expanded="${expanded}" title="展开/收起下挂主机与设备"><span class="chev">${expanded ? '▾' : '▸'}</span></button>`
          : '';
        const subNote = hasSub
          ? ` <span class="sub">下挂 ${kids.length} 个信道主机${devs.length ? ` · ${devs.length} 台设备` : ''}</span>`
          : '';
        const grp = peerGroupOf(id);
        const grpBadge = grp ? ` <span class="badge accent" title="设备分组">📁 ${esc(grp)}</span>` : '';
        const mainRow = `<tr>
          <td class="tgid-cell">${toggle}${esc(id)}</td>
          <td>${esc(name)}${identNote}${!a ? ' <span class="badge warn" style="margin-left:4px">未登记</span>' : ''}${grpBadge}${subNote}</td>
          <td>${peerTypeBadge((a && a.type) || (c && c.type) || 'other')}</td>
          <td class="mono">${esc(addr)}</td>
          <td>${online ? '<span class="badge good"><span class="dot good"></span>在线</span>' : '<span class="badge mute"><span class="dot idle"></span>离线</span>'}</td>
          <td class="sub">${esc((c && c.lastSeen) || (a && a.lastSeen) || '—')}</td>
          <td class="num">${hb}</td>
          <td class="sub">${esc(lastPing)}</td>
          <td class="sub">${esc(ch)}</td>
          <td>${a ? `<span class="badge ${a.hasPassword ? 'accent' : 'mute'}" title="${a.hasPassword ? '该 Peer 使用独立接入密码' : '该 Peer 使用核心网 master 密码'}">${a.hasPassword ? '独立接入密码' : 'Master 密码'}</span> ` : ''}${peerPermHtml(a)}</td>
          <td class="right">${op}</td>
        </tr>`;
        if (!hasSub || !expanded) return mainRow;
        let subHtml = '';
        const pc = c || {};
        const pcfg = pc.config || {};
        const pinfo = pcfg.info || {};
        const hexPad = (v, pad) => {
          if (v === undefined || v === null || v === '') return '—';
          const n = Number(v);
          return Number.isFinite(n) ? n.toString(16).toUpperCase().padStart(pad, '0') : String(v);
        };
        const p25Hex = (key, pad, withDec) => {
          if (pcfg[key] === undefined || pcfg[key] === null) return '—';
          const n = Number(pcfg[key]);
          return '0x' + hexPad(n, pad) + (withDec && Number.isFinite(n) ? ' (' + n + ')' : '');
        };
        const paramItems = [
          ['基站别名', (a && a.alias) || '—'],
          ['基站标识（FNE）', pc.identity || '—'],
          ['基站 Peer ID', String(id)],
          ['WACN（网络 ID）', p25Hex('p25NetId', 5, false)],
          ['Site ID', p25Hex('siteId', 2, true)],
          ['系统 ID（SYSID）', p25Hex('sysId', 3, true)],
          ['RFSS ID', p25Hex('p25RfssId', 2, true)],
          ['NAC', p25Hex('p25NAC', 3, true)],
          ['对端 masterPeerId', pcfg.masterPeerId !== undefined ? String(pcfg.masterPeerId) : '—'],
          ['FNE 软件版本', pc.software || pcfg.software || '—'],
          ['角色', (pc.externalPeer || pcfg.externalPeer) ? '级联 FNE（对端核心网）' : (pc.isNeighbor ? '邻站' : '基站主机')],
          ['Replica 级联复制', a ? (a.replica ? '开启' : '关闭') : '—'],
          ['接入地址', c ? `${pc.address || ''}${pc.port ? ':' + pc.port : ''}` : '—'],
          ['下挂信道主机', String(kids.length)],
          ['下挂设备', String(devs.length)],
        ];
        if (pc.lastPing) paramItems.push(['最近心跳', pc.lastPing]);
        const locParts = [pinfo.location, pinfo.latitude, pinfo.longitude].filter(x => x !== undefined && x !== null && x !== '' && Number(x) !== 0);
        if (locParts.length) paramItems.push(['位置信息', locParts.join(' · ')]);
        subHtml += `<div class="sub-title">集群参数</div>
          <div class="master-grid cluster-grid">${paramItems.map(([k, v]) => `<div class="master-item"><div class="k">${esc(k)}</div><div class="v sans">${esc(v)}</div></div>`).join('')}</div>`;
        if (kids.length) {
          subHtml += `<div class="sub-title">下挂信道主机（CC / VC）<span class="sub"> · ${kids.length} 个</span></div>
            <div class="table-wrap"><table class="table subtable"><thead><tr><th>Peer ID</th><th>标识 / 别名</th><th>类型</th><th>角色</th><th>信道号</th><th>收发频率 (MHz)</th><th>带宽 / 功率</th><th>状态</th><th>最近上线</th><th>心跳</th><th>白名单 / 权限</th><th class="right">操作</th></tr></thead><tbody>` +
            kids.map(k => {
              const kon = !!(k && k.connected);
              const ka = acl.get(k.peerId);
              const kcfg = k.config || {};
              const kc = kcfg.channel || {};
              const role = k.controlChannel ? `语音信道 VC（归属 CC ${k.controlChannel}）`
                : ((k.voiceChannels || []).length ? `控制信道 CC（下挂 ${k.voiceChannels.length} 个 VC）` : '基站主机');
              const chNo = kc.channelNo ? `${kc.channelNo}（0x${Number(kc.channelNo).toString(16).toUpperCase()}）` : '—';
              const freq = (kcfg.rxFrequency || kcfg.txFrequency) ? `${fmtMhz(kcfg.rxFrequency)} / ${fmtMhz(kcfg.txFrequency)}` : '—';
              const bw = kc.chBandwidthKhz ? `${kc.chBandwidthKhz} kHz${kc.txPower ? ' · ' + kc.txPower + ' W' : ''}` : '—';
              const name = (ka && ka.alias) || k.identity || '—';
              const identNote = (ka && ka.alias && k.identity && ka.alias !== k.identity) ? ` <span class="sub">(${esc(k.identity)})</span>` : '';
              const kAcl = ka
                ? `<span class="badge ${ka.hasPassword ? 'accent' : 'mute'}" title="${ka.hasPassword ? '该 Peer 使用独立接入密码' : '该 Peer 使用核心网 master 密码'}">${ka.hasPassword ? '独立接入密码' : 'Master 密码'}</span> ${peerPermHtml(ka)}`
                : '<span class="sub">未登记</span>';
              const kActions = [];
              if (ka) {
                kActions.push(`<button class="btn btn-sm peer-edit" data-peer="${esc(k.peerId)}">编辑</button>`);
                kActions.push(`<button class="btn btn-sm btn-danger peer-del" data-peer="${esc(k.peerId)}">删除</button>`);
              }
              if (kon) kActions.push(`<button class="btn btn-sm btn-danger peer-reset" data-peer="${esc(k.peerId)}">重置连接</button>`);
              const kOp = kActions.length ? `<span class="cell-actions">${kActions.join('')}</span>` : '<span class="sub">—</span>';
              return `<tr>
                <td class="tgid-cell">${esc(k.peerId)}</td>
                <td>${esc(name)}${identNote}</td>
                <td>${peerTypeBadge((ka && ka.type) || k.type || 'other')}</td>
                <td class="sub">${esc(role)}</td>
                <td class="num">${esc(chNo)}</td>
                <td class="num">${esc(freq)}</td>
                <td class="sub">${esc(bw)}</td>
                <td>${kon ? '<span class="badge good"><span class="dot good"></span>在线</span>' : '<span class="badge mute"><span class="dot idle"></span>离线</span>'}</td>
                <td class="sub">${esc((k && k.lastSeen) || (ka && ka.lastSeen) || '—')}</td>
                <td class="num">收 ${esc(k.pingsReceived)} 次 · 漏 ${esc(k.missedMetadataUpdates)}</td>
                <td>${kAcl}</td>
                <td class="right">${kOp}</td>
              </tr>`;
            }).join('') + '</tbody></table></div>';
        }
        if (devs.length) {
          subHtml += `<div class="sub-title">下挂设备（电台）<span class="sub"> · ${devs.length} 台</span></div>
            <div class="table-wrap"><table class="table subtable"><thead><tr><th>电台 ID (RID)</th><th>别名</th><th>备注</th><th>IP 地址</th><th>注册状态</th><th>已关联通话组</th><th>ACL</th><th class="right">操作</th></tr></thead><tbody>` +
            devs.map(u => unitRowHtml(u, false)).join('') + '</tbody></table></div>';
        }
        return mainRow + `<tr class="peer-subrow"><td colspan="11"><div class="peer-sub">${subHtml}</div></td></tr>`;
      };
      const out = [];
      folderOrder.forEach(folder => {
        const members = (folderPeers.get(folder) || []).slice().sort((a, b) => a - b);
        if (!members.length) return;
        const expanded = state.expandedPeerFolders[folder] !== false;
        const onlineCount = members.filter(id => conn.get(id) && conn.get(id).connected).length;
        out.push(`<tr class="folder-row"><td colspan="11">
          <button class="group-toggle peer-folder-toggle" data-folder="${esc(folder)}" aria-expanded="${expanded}" title="展开/收起设备分组"><span class="chev">${expanded ? '▾' : '▸'}</span></button>
          <span class="folder-title">📁 ${esc(folder)}</span>
          <span class="badge accent">${members.length} 个 Peer</span>
          <span class="sub">在线 ${onlineCount} / ${members.length}</span>
          <span class="folder-actions">
            <button class="btn btn-sm peer-folder-rename" data-folder="${esc(folder)}">重命名</button>
            <button class="btn btn-sm btn-danger peer-folder-del" data-folder="${esc(folder)}">删除分组</button>
          </span>
        </td></tr>`);
        if (expanded) members.forEach(id => out.push(rowHtml(id)));
      });
      if (ungroupedIds.length) {
        if (folderOrder.some(f => (folderPeers.get(f) || []).length)) {
          if (state.expandedPeerFolders['__ungrouped__'] !== false && state.expandedPeerFolders['__ungrouped__'] === false) {
            // 未分组默认展开
          }
        }
        out.push(`<tr class="folder-row folder-row-plain"><td colspan="11">
          <button class="group-toggle peer-folder-toggle" data-folder="__ungrouped__" aria-expanded="${state.expandedPeerFolders['__ungrouped__'] !== false}" title="展开/收起未分组"><span class="chev">${state.expandedPeerFolders['__ungrouped__'] !== false ? '▾' : '▸'}</span></button>
          <span class="folder-title">未分组设备</span><span class="badge mute">${ungroupedIds.length} 个 Peer</span>
        </td></tr>`);
        if (state.expandedPeerFolders['__ungrouped__'] !== false) ungroupedIds.forEach(id => out.push(rowHtml(id)));
      }
      tbody.innerHTML = out.join('');
    }
    $('#peers-updated').textContent = `共 ${ids.length} 个基站${childIds.size ? ` · 下挂 ${childIds.size} 个主机` : ''} · 更新于 ` + new Date().toLocaleTimeString('zh-CN', { hour12: false });
    $('#nav-peers-badge').textContent = onlineRoots ? String(onlineRoots) : '';
  }

  function peerGroupPayload(action, extra) {
    return Object.assign({ action }, extra || {});
  }

  async function applyPeerGroupResponse(d, prefix) {
    if (!d) return;
    state.peers = { connected: d.connected || [], acl: d.acl || [], groups: d.groups || [], errors: d.errors || [] };
    if (state.page === 'peers') renderPeers(state.peers, state.overview, state.units);
    if (prefix) toast(prefix, 'success');
  }

  async function peerGroupAction(action, extra, prefix) {
    try {
      const d = await api('/api/peer-groups', { method: 'POST', body: peerGroupPayload(action, extra) });
      await applyPeerGroupResponse(d, prefix);
      return d;
    } catch (e) {
      toast('设备分组操作失败：' + e.message, 'error');
      return null;
    }
  }

  async function promptPeerGroupName(title, initial, okLabel) {
    const val = window.prompt(title, initial || '');
    if (val === null) return null;
    const name = String(val).trim();
    if (!name) { toast('分组名称不能为空', 'error'); return null; }
    if (name.length > 64) { toast('分组名称不超过 64 个字符', 'error'); return null; }
    return name;
  }

  async function createPeerGroupFlow() {
    const name = await promptPeerGroupName('新建设备分组 / 文件夹（例如：EXAMPLE 基站与控制台）', '', '创建');
    if (!name) return;
    const d = await peerGroupAction('create', { name }, `已新建设备分组「${name}」`);
    if (d) setTimeout(() => loadPeers(true), 200);
  }

  async function autoGroupByIdentityFlow() {
    const connected = (state.peers && state.peers.connected) || [];
    const identities = {};
    connected.forEach(p => {
      const ident = String((p.identity || (p.config && (p.config.identity || p.config.name)) || '')).trim();
      if (!ident) return;
      const acl = findAclPeer(p.peerId);
      if (acl && acl.group) return;
      identities[p.peerId] = ident;
    });
    if (!Object.keys(identities).length) {
      toast('没有可由基站身份自动建组的在线 Peer（或已全部分组）', 'info');
      return;
    }
    const ok = await confirmDialog('按基站标识自动分组',
      '将按在线基站的 identity（例如 EXAMPLE）自动创建设备分组，并把同标识的基站/控制台收进同一文件夹并置顶显示。\n是否继续？',
      '自动建组');
    if (!ok) return;
    const d = await peerGroupAction('auto', { identities }, '已按基站标识自动创建分组并置顶');
    if (d) setTimeout(() => loadPeers(true), 200);
  }

  async function loadPeerGroupsAndPeers(quiet) {
    try {
      const [d, ov, ud] = await Promise.all([
        api('/api/peers'), api('/api/overview'), api('/api/units').catch(() => null),
      ]);
      state.overview = ov;
      state.peers = d;
      if (ud) state.units = ud;
      if (state.page === 'peers') renderPeers(d, ov, state.units);
    } catch (e) {
      if (!quiet) toast(e.message, 'error');
    }
  }

  async function loadPeers(quiet) {
    try {
      const [d, ov, ud] = await Promise.all([
        api('/api/peers'), api('/api/overview'), api('/api/units').catch(() => null),
      ]);
      state.overview = ov;
      state.peers = d;
      if (ud) state.units = ud;
      if (state.page === 'peers') {
        renderPeers(d, ov, state.units);
        if (!fneReachable(ov)) setFnePill(false, 'FNE 不可达'); else setFnePill(true, 'FNE 在线');
      }
      const errs = (d.errors || []).concat((ov.errors || []).filter(e => e.startsWith('version') || e.startsWith('status')));
      if (!quiet && errs.length) toast(errs[0], 'error');
    } catch (e) {
      if (!quiet) toast(e.message, 'error');
    }
  }

  $('#peers-tbody').addEventListener('click', async (ev) => {
    const ft = ev.target.closest('.peer-folder-toggle');
    if (ft) {
      const folder = ft.dataset.folder || '__ungrouped__';
      state.expandedPeerFolders[folder] = state.expandedPeerFolders[folder] === false;
      if (state.peers) renderPeers(state.peers, state.overview, state.units);
      return;
    }
    const fr = ev.target.closest('.peer-folder-rename');
    if (fr) {
      const oldName = fr.dataset.folder || '';
      const newName = await promptPeerGroupName(`重命名分组「${oldName}」`, oldName, '保存');
      if (!newName || newName === oldName) return;
      const d = await peerGroupAction('rename', { oldName, newName }, `分组已重命名为「${newName}」`);
      if (d) setTimeout(() => loadPeers(true), 200);
      return;
    }
    const fd = ev.target.closest('.peer-folder-del');
    if (fd) {
      const folder = fd.dataset.folder || '';
      const ok = await confirmDialog('删除设备分组',
        `确定删除设备分组「${folder}」吗？组内 Peer 不会被删除，只会在页面中归入“未分组设备”。`,
        '删除分组');
      if (!ok) return;
      const d = await peerGroupAction('delete', { name: folder }, `已删除设备分组「${folder}」`);
      if (d) setTimeout(() => loadPeers(true), 200);
      return;
    }
    const tg = ev.target.closest('.peer-expand');
    if (tg) {
      const id = Number(tg.dataset.peer);
      if (state.expandedPeers[id]) delete state.expandedPeers[id]; else state.expandedPeers[id] = true;
      if (state.peers) renderPeers(state.peers, state.overview, state.units);
      return;
    }
    const ping = ev.target.closest('.unit-ping');
    if (ping) {
      await handleUnitPingClick(ping);
      return;
    }
    const act = ev.target.closest('.unit-action');
    if (act) {
      await handleUnitActionClick(act);
      return;
    }
    const rb = ev.target.closest('.unit-remark');
    if (rb) openRemarkModal(findUnit(rb.dataset.rid));
  });

  // ---- Peer 白名单编辑弹窗 ----
  function openPeerModal(p) {
    state.editingPeer = p ? p.peerId : null;
    $('#peer-modal-title').textContent = p ? `编辑 Peer ${p.peerId}` : '新增 Peer';
    $('#p-peerid').value = p ? p.peerId : '';
    $('#p-peerid').disabled = !!p;
    $('#p-alias').value = p ? (p.alias || '') : '';
    $('#p-peer-type').value = p ? (p.type || 'other') : 'cc';
    $('#p-password').value = '';
    $('#p-password').placeholder = p
      ? (p.hasPassword
        ? '已配置独立接入密码（不回显）；编辑时请输入密码以保留或修改，或勾选下方清除独立密码'
        : '当前使用核心网 master 密码；留空保持使用 master 密码，输入新密码则设置独立密码')
      : '留空表示该 Peer 使用核心网 master.password';
    const clearRow = $('#p-clear-row');
    const clearEl = $('#p-clear-password');
    if (clearRow) clearRow.classList.toggle('hidden', !(p && p.hasPassword));
    if (clearEl) clearEl.checked = false;
    $('#p-replica').checked = p ? !!p.replica : false;
    $('#p-keys').checked = p ? !!p.canRequestKeys : false;
    $('#p-inhibit').checked = p ? !!p.canIssueInhibit : false;
    $('#p-priority').checked = p ? !!p.hasCallPriority : false;
    $('#p-tel').checked = p ? !!p.telephoneInterconnect : false;
    $('#p-u2u').checked = p ? (p.allowUnitToUnit !== false) : true;
    const grpEl = $('#p-peer-group');
    const grpListEl = $('#p-peer-group-list');
    if (grpEl) {
      const groups = ((state.peers && state.peers.groups) || []).map(g => g.name).filter(Boolean);
      const cur = p ? (p.group || '') : '';
      if (cur && !groups.includes(cur)) groups.unshift(cur);
      if (grpListEl) grpListEl.innerHTML = groups.map(g => `<option value="${esc(g)}"></option>`).join('');
      grpEl.value = cur;
    }
    const parentEl = $('#p-parent-peer');
    if (parentEl) {
      const currentId = p ? p.peerId : 0;
      const all = new Map();
      ((state.peers && state.peers.acl) || []).forEach(a => all.set(a.peerId, {
        peerId: a.peerId, alias: a.alias || '', type: a.type || 'other', connected: false,
      }));
      ((state.peers && state.peers.connected) || []).forEach(c => {
        const prev = all.get(c.peerId) || { peerId: c.peerId, alias: '', type: c.type || 'other' };
        all.set(c.peerId, Object.assign(prev, c, {
          alias: prev.alias || c.alias || c.identity || '',
          connected: !!c.connected,
        }));
      });
      const selectable = Array.from(all.values()).filter(x => x.peerId !== currentId);
      selectable.sort((a, b) => {
        const ca = a.type === 'cc' ? 0 : 1;
        const cb = b.type === 'cc' ? 0 : 1;
        return ca - cb || a.peerId - b.peerId;
      });
      const curParent = p ? effectiveParentId(p.peerId) : 0;
      parentEl.innerHTML = '<option value="0">不归属（独立显示）</option>' +
        selectable.map(x => `<option value="${esc(x.peerId)}">${esc(x.peerId)} · ${esc(x.alias || x.identity || '未命名')} · ${esc(peerTypeLabel(x.type))}${x.connected ? ' · 在线' : ' · 离线'}</option>`).join('');
      if (curParent && selectable.some(x => x.peerId === curParent)) parentEl.value = String(curParent);
      else if (curParent === currentId) parentEl.value = '0';
      else parentEl.value = '0';
    }
    $('#peer-form-hint').textContent = p
      ? (p.hasPassword ? '该 Peer 当前已配置独立密码；为安全起见不回显。保存时必须重新输入密码以保留，或勾选“清除独立接入密码”改用核心网 master 密码。' : '该 Peer 当前使用核心网 master 密码；如需独立密码请在上方填写。')
      : 'Peer 接入密码可留空（使用核心网 master 密码），或为其设置独立密码。';
    $('#peer-form-error').textContent = '';
    $('#peer-modal').classList.remove('hidden');
    setTimeout(() => { if (!p) $('#p-peerid').focus(); else $('#p-alias').focus(); }, 30);
  }

  function closePeerModal() {
    $('#peer-modal').classList.add('hidden');
    state.editingPeer = null;
  }

  function findAclPeer(peerId) {
    const list = (state.peers && state.peers.acl) || [];
    return list.find(p => p.peerId === Number(peerId));
  }

  function effectiveParentId(peerId) {
    const id = Number(peerId || 0);
    if (!id) return 0;
    const aclP = findAclPeer(id);
    if (aclP && Number(aclP.parentPeerId || 0)) return Number(aclP.parentPeerId);
    const conn = ((state.peers && state.peers.connected) || []).find(p => p.peerId === id);
    if (conn) {
      if (Number(conn.metaParentId || 0)) return Number(conn.metaParentId);
      if (Number(conn.controlChannel || 0)) return Number(conn.controlChannel);
      const owner = ((state.peers && state.peers.connected) || []).find(p =>
        p.peerId !== id && Array.isArray(p.voiceChannels) && p.voiceChannels.map(Number).includes(id));
      if (owner) return Number(owner.peerId);
    }
    return 0;
  }

  function applyPeersResponse(d, prefix) {
    if (!d) return;
    state.peers = { connected: d.connected || [], acl: d.acl || [], groups: d.groups || [], errors: d.errors || [] };
    if (state.page === 'peers') renderPeers(state.peers, state.overview, state.units);
    if (d.committed === false) toast(`${prefix}，但写入文件失败：${d.warning || ''}`, 'error');
    else toast(`${prefix}并已写入 peer_list.dat`, 'success');
  }

  $('#peer-add-btn').addEventListener('click', () => openPeerModal(null));
  const peerGroupAddBtn = $('#peer-group-add-btn');
  if (peerGroupAddBtn) peerGroupAddBtn.addEventListener('click', createPeerGroupFlow);
  const peerGroupAutoBtn = $('#peer-group-auto-btn');
  if (peerGroupAutoBtn) peerGroupAutoBtn.addEventListener('click', autoGroupByIdentityFlow);
  $('#peer-modal-close').addEventListener('click', closePeerModal);
  $('#peer-modal-cancel').addEventListener('click', closePeerModal);
  $('#peer-modal').addEventListener('mousedown', (ev) => { if (ev.target === $('#peer-modal')) closePeerModal(); });

  $('#peer-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const errEl = $('#peer-form-error');
    errEl.textContent = '';
    const clearPassEl = $('#p-clear-password');
    const payload = {
      peerId: Number($('#p-peerid').value),
      alias: $('#p-alias').value.trim(),
      peerType: $('#p-peer-type').value,
      password: $('#p-password').value,
      clearPassword: !!(clearPassEl && clearPassEl.checked),
      replica: $('#p-replica').checked,
      canRequestKeys: $('#p-keys').checked,
      canIssueInhibit: $('#p-inhibit').checked,
      hasCallPriority: $('#p-priority').checked,
      telephoneInterconnect: $('#p-tel').checked,
      allowUnitToUnit: $('#p-u2u').checked,
      group: (($('#p-peer-group') && $('#p-peer-group').value) || '').trim(),
      parentPeerId: Number(($('#p-parent-peer') && $('#p-parent-peer').value) || 0),
    };
    if (payload.group && (payload.group.length > 64 || /[,\n\r]/.test(payload.group))) {
      errEl.textContent = '分组名称不超过 64 字符，且不能包含逗号或换行'; return;
    }
    if (!(payload.peerId >= 1 && payload.peerId <= 999999999) || !Number.isInteger(payload.peerId)) {
      errEl.textContent = 'Peer ID 取值范围 1 - 999999999';
      return;
    }
    if (/[,\s]/.test(payload.password)) { errEl.textContent = '密码不能包含逗号、空格或换行'; return; }
    if (payload.alias.includes(',')) { errEl.textContent = '别名不能包含逗号'; return; }
    const editing = state.editingPeer !== null;
    const editingPeer = editing ? findAclPeer(payload.peerId) : null;
    const aclChanged = !!editingPeer && (
      payload.alias !== (editingPeer.alias || '') ||
      !!payload.replica !== !!editingPeer.replica ||
      !!payload.canRequestKeys !== !!editingPeer.canRequestKeys ||
      !!payload.canIssueInhibit !== !!editingPeer.canIssueInhibit ||
      !!payload.hasCallPriority !== !!editingPeer.hasCallPriority ||
      !!payload.telephoneInterconnect !== !!editingPeer.telephoneInterconnect ||
      (payload.allowUnitToUnit !== false) !== (editingPeer.allowUnitToUnit !== false)
    );
    if (editing && editingPeer && editingPeer.hasPassword && !payload.password && !payload.clearPassword && aclChanged) {
      errEl.textContent = '该 Peer 已配置独立接入密码；修改别名或白名单权限时请输入密码以保留，或勾选“清除独立接入密码”后再保存。只改类型/分组/归属无需密码。';
      return;
    }
    const btn = $('#peer-save-btn');
    btn.disabled = true;
    try {
      const d = await api('/api/peers/save', { method: 'POST', body: payload });
      closePeerModal();
      applyPeersResponse(d, `Peer ${payload.peerId} 已${editing ? '更新' : '添加'}`);
    } catch (e) {
      errEl.textContent = e.message;
    } finally {
      btn.disabled = false;
    }
  });

  $('#peer-reload-btn').addEventListener('click', async () => {
    try {
      const d = await api('/api/peers/reload', { method: 'POST', body: {} });
      state.peers = { connected: d.connected || [], acl: d.acl || [], groups: d.groups || [], errors: d.errors || [] };
      if (state.page === 'peers') renderPeers(state.peers, state.overview, state.units);
      toast('已从 peer_list.dat 重新加载白名单', 'success');
    } catch (e) { toast('重新加载失败：' + e.message, 'error'); }
  });

  $('#peers-tbody').addEventListener('click', async (ev) => {
    const editBtn = ev.target.closest('.peer-edit');
    const delBtn = ev.target.closest('.peer-del');
    const resetBtn = ev.target.closest('.peer-reset');
    if (editBtn) {
      const p = findAclPeer(editBtn.dataset.peer);
      if (p) openPeerModal(p);
      return;
    }
    if (delBtn) {
      const peerId = Number(delBtn.dataset.peer);
      const p = findAclPeer(peerId);
      const online = ((state.peers && state.peers.connected) || []).some(c => c.peerId === peerId && c.connected);
      const ok = await confirmDialog('删除 Peer',
        `确定从白名单删除 Peer ${peerId}${p && p.alias ? '（' + p.alias + '）' : ''} 吗？\n该操作会立即写入 peer_list.dat` +
        (online ? '；该 Peer 当前在线，现有连接不会被立即断开，但断开后将无法再登录（直到重新加入白名单）。' : '，之后该 Peer ID 将无法接入核心网。'),
        '删除');
      if (!ok) return;
      try {
        const d = await api('/api/peers/delete', { method: 'POST', body: { peerId } });
        applyPeersResponse(d, `已删除 Peer ${peerId}`);
      } catch (e) {
        toast('删除失败：' + e.message, 'error');
      }
      return;
    }
    if (resetBtn) {
      const peerId = Number(resetBtn.dataset.peer);
      const ok = await confirmDialog('重置 Peer 连接', `确定向 Peer ${peerId} 发送重置（NAK）并断开其连接吗？\n对应的基站主机会在数秒内自动重连。`, '重置连接');
      if (!ok) return;
      resetBtn.disabled = true;
      try {
        await api('/api/peers/reset', { method: 'POST', body: { peerId } });
        toast(`已请求重置 Peer ${peerId} 的连接`, 'success');
        setTimeout(() => loadPeers(true), 1000);
      } catch (e) {
        toast('重置失败：' + e.message, 'error');
      } finally {
        resetBtn.disabled = false;
      }
    }
  });

  // -------------------------------------------------------------------------
  //  RID ACL（电台白名单 / 严格模式）
  // -------------------------------------------------------------------------
  function aclPermHtml(r) {
    const tags = [];
    if (r.canRequestKeys) tags.push('取密钥');
    if (r.canRekey) tags.push('换密钥');
    return tags.length ? tags.map(x => `<span class="badge accent" style="margin:1px 3px 1px 0">${esc(x)}</span>`).join('') : '<span class="sub">默认</span>';
  }

  function renderAcl(d) {
    const rids = d.rids || [];
    const tog = $('#acl-enable-toggle');
    tog.checked = !!d.enabled;
    tog.disabled = false;
    $('#acl-enable-hint').textContent = d.enabled ? '已开启：拒绝未登记或已禁用的 RID' : '未开启：名单仅登记显示，不拦截未登记电台';
    const tbody = $('#acl-tbody');
    if (!rids.length) {
      tbody.innerHTML = '<tr><td colspan="5" class="empty">白名单为空（可点击“＋ 新增 RID”添加）</td></tr>';
    } else {
      tbody.innerHTML = rids.map(r => `<tr>
        <td class="tgid-cell">${esc(r.rid)}</td>
        <td>${r.enabled ? '<span class="badge good"><span class="dot good"></span>启用</span>' : '<span class="badge mute"><span class="dot idle"></span>禁用</span>'}</td>
        <td>${esc(r.alias) || '<span class="sub">—</span>'}</td>
        <td>${aclPermHtml(r)}</td>
        <td class="right"><span class="cell-actions"><button class="btn btn-sm acl-edit" data-rid="${esc(r.rid)}">编辑</button><button class="btn btn-sm btn-danger acl-del" data-rid="${esc(r.rid)}">删除</button></span></td>
      </tr>`).join('');
    }
    $('#acl-updated').textContent = `${rids.length} 条 · 更新于 ` + new Date().toLocaleTimeString('zh-CN', { hour12: false });
    $('#nav-acl-badge').textContent = rids.length ? String(rids.length) : '';
  }

  async function loadAcl(quiet) {
    try {
      const d = await api('/api/acl');
      state.acl = d;
      if (state.page === 'acl') renderAcl(d);
    } catch (e) {
      $('#acl-enable-hint').textContent = '读取 ACL 状态失败：' + e.message;
      if (!quiet) toast(e.message, 'error');
    }
  }

  function findAclRid(rid) {
    return ((state.acl && state.acl.rids) || []).find(r => r.rid === Number(rid));
  }

  function openAclModal(r) {
    state.editingAclRid = r ? r.rid : null;
    $('#acl-modal-title').textContent = r ? `编辑 RID ${r.rid}` : '新增 RID';
    $('#a-rid').value = r ? r.rid : '';
    $('#a-rid').disabled = !!r;
    $('#a-alias').value = r ? (r.alias || '') : '';
    $('#a-enabled').checked = r ? !!r.enabled : true;
    $('#a-keys').checked = r ? !!r.canRequestKeys : false;
    $('#a-rekey').checked = r ? !!r.canRekey : false;
    $('#acl-form-error').textContent = '';
    $('#acl-modal').classList.remove('hidden');
    setTimeout(() => { if (!r) $('#a-rid').focus(); else $('#a-alias').focus(); }, 30);
  }

  function closeAclModal() {
    $('#acl-modal').classList.add('hidden');
    state.editingAclRid = null;
  }

  function applyAclResponse(d, prefix) {
    if (!d) return;
    state.acl = { enabled: !!d.enabled, rids: d.rids || [] };
    if (state.page === 'acl') renderAcl(state.acl);
    if (d.committed === false) toast(`${prefix}，但写入文件失败：${d.warning || ''}`, 'error');
    else toast(`${prefix}并已写入 rid_acl.dat`, 'success');
  }

  $('#acl-add-btn').addEventListener('click', () => openAclModal(null));
  $('#acl-modal-close').addEventListener('click', closeAclModal);
  $('#acl-modal-cancel').addEventListener('click', closeAclModal);
  $('#acl-modal').addEventListener('mousedown', (ev) => { if (ev.target === $('#acl-modal')) closeAclModal(); });

  $('#acl-enable-toggle').addEventListener('change', async (ev) => {
    const want = ev.target.checked;
    const tog = ev.target;
    tog.disabled = true;
    const hint = $('#acl-enable-hint');
    hint.textContent = want ? '正在开启并重启 FNE…' : '正在关闭并重启 FNE…';
    try {
      const d = await api('/api/acl/enable', { method: 'POST', body: { enabled: want } });
      state.acl = { enabled: !!d.enabled, rids: d.rids || [] };
      renderAcl(state.acl);
      toast(`已${want ? '开启' : '关闭'} RID ACL 严格模式（FNE 已重启）`, 'success');
    } catch (e) {
      tog.checked = !want;
      tog.disabled = false;
      hint.textContent = '切换失败：' + e.message;
      toast('切换失败：' + e.message, 'error');
    }
  });

  $('#acl-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const errEl = $('#acl-form-error');
    errEl.textContent = '';
    const rid = Number($('#a-rid').value);
    if (!Number.isInteger(rid) || rid < 1 || rid > 4294967295) {
      errEl.textContent = 'RID 取值范围 1 - 4294967295';
      return;
    }
    const payload = {
      rid,
      enabled: $('#a-enabled').checked,
      alias: $('#a-alias').value.trim(),
      canRequestKeys: $('#a-keys').checked,
      canRekey: $('#a-rekey').checked,
    };
    if (/[,\r\n]/.test(payload.alias)) { errEl.textContent = '别名不能包含逗号或换行'; return; }
    const editing = state.editingAclRid !== null;
    const btn = $('#acl-save-btn');
    btn.disabled = true;
    try {
      const d = await api('/api/acl/save', { method: 'POST', body: payload });
      closeAclModal();
      applyAclResponse(d, `RID ${rid} 已${editing ? '更新' : '添加'}`);
    } catch (e) {
      errEl.textContent = e.message;
    } finally {
      btn.disabled = false;
    }
  });

  $('#acl-reload-btn').addEventListener('click', async () => {
    try {
      const d = await api('/api/acl/reload', { method: 'POST', body: {} });
      state.acl = { enabled: !!d.enabled, rids: d.rids || [] };
      renderAcl(state.acl);
      toast('已从 rid_acl.dat 重新加载白名单', 'success');
    } catch (e) { toast('重新加载失败：' + e.message, 'error'); }
  });

  $('#acl-tbody').addEventListener('click', async (ev) => {
    const editBtn = ev.target.closest('.acl-edit');
    const delBtn = ev.target.closest('.acl-del');
    if (editBtn) {
      const r = findAclRid(editBtn.dataset.rid);
      if (r) openAclModal(r);
      return;
    }
    if (delBtn) {
      const rid = Number(delBtn.dataset.rid);
      const r = findAclRid(rid);
      const ok = await confirmDialog('删除 RID',
        `确定从白名单删除 RID ${rid}${r && r.alias ? '（' + r.alias + '）' : ''} 吗？\n该操作会立即写入 rid_acl.dat；若已开启严格模式，该电台将无法继续通过核心网。`,
        '删除');
      if (!ok) return;
      try {
        const d = await api('/api/acl/delete', { method: 'POST', body: { rid } });
        applyAclResponse(d, `已删除 RID ${rid}`);
      } catch (e) {
        toast('删除失败：' + e.message, 'error');
      }
    }
  });

  // -------------------------------------------------------------------------
  //  FNE 全量配置（fne.yml 所有选项，按配置分类）
  // -------------------------------------------------------------------------
  function cfgItems() {
    const d = state.config && state.config.data;
    if (!d || !Array.isArray(d.sections)) return [];
    const out = [];
    d.sections.forEach(s => (s.groups || []).forEach(g => (g.items || []).forEach(it => out.push(it))));
    return out;
  }

  function cfgEqual(a, b) {
    if (typeof a === 'number' || typeof b === 'number') return Number(a) === Number(b);
    return String(a) === String(b);
  }

  function cfgItemDirty(it) {
    if (!state.config) return false;
    const draft = state.config.draft[it.path];
    if (draft === undefined) return false;
    if (it.sensitive) return draft !== '';
    return !cfgEqual(draft, it.value);
  }

  function cfgItemValue(it) {
    if (!state.config) return it.value;
    const draft = state.config.draft[it.path];
    return draft === undefined ? (it.sensitive ? '' : it.value) : draft;
  }

  function cfgInputHtml(it) {
    const val = cfgItemValue(it);
    const dis = state.cfgBusy ? 'disabled' : '';
    if (it.type === 'bool') {
      return `<label class="switch" title="切换"><input type="checkbox" class="cfg-input" data-path="${esc(it.path)}" ${val ? 'checked' : ''} ${dis}><span class="slider"></span></label>`;
    }
    if (it.options) {
      return `<select class="input select cfg-input" data-path="${esc(it.path)}" ${dis}>`
        + it.options.map(o => `<option value="${esc(o)}" ${String(o) === String(val) ? 'selected' : ''}>${esc(o)}</option>`).join('')
        + '</select>';
    }
    const type = (it.type === 'int' || it.type === 'float') ? 'number' : (it.sensitive ? 'password' : 'text');
    const attrs = [];
    if (it.min !== undefined) attrs.push(`min="${esc(String(it.min))}"`);
    if (it.max !== undefined) attrs.push(`max="${esc(String(it.max))}"`);
    if (it.type === 'float') attrs.push('step="any"');
    const ph = it.sensitive ? ' placeholder="已设置（留空保持不变）"' : '';
    return `<input type="${type}" class="input cfg-input" data-path="${esc(it.path)}" value="${esc(val === null || val === undefined ? '' : String(val))}" ${attrs.join(' ')}${ph} ${dis}>`;
  }

  function renderConfig() {
    const panels = $('#cfg-panels');
    const d = state.config && state.config.data;
    if (!d) {
      panels.innerHTML = '<div class="card"><div class="empty">无法读取 FNE 配置状态（请确认 dvm-config.path 服务已部署）</div></div>';
      $('#cfg-tabs').innerHTML = '';
      $('#cfg-updated').textContent = '';
      $('#cfg-dirty-hint').textContent = '读取失败';
      $('#cfg-save-btn').disabled = true;
      $('#cfg-reset-btn').disabled = true;
      $('#cfg-refresh-btn').disabled = false;
      return;
    }
    const sections = d.sections || [];
    if (!state.cfgSection || !sections.some(s => s.id === state.cfgSection)) {
      state.cfgSection = sections[0] ? sections[0].id : '';
    }
    $('#cfg-tabs').innerHTML = sections.map(s =>
      `<button class="subtab${s.id === state.cfgSection ? ' active' : ''}" data-cfg-section="${esc(s.id)}">${esc(s.label)}</button>`).join('');
    const sec = sections.find(s => s.id === state.cfgSection);
    if (!sec) {
      panels.innerHTML = '<div class="empty">配置文件没有可编辑的选项</div>';
      updateCfgDirty();
      return;
    }
    panels.innerHTML = (sec.groups || []).map(g => `<div class="cfg-group">
      <div class="cfg-group-head">${esc(g.label)}</div>
      <div class="cfg-items">${(g.items || []).map(it => {
        const dirty = cfgItemDirty(it);
        return `<div class="cfg-item${dirty ? ' dirty' : ''}">
          <div class="cfg-item-head">
            <span class="cfg-item-key">${esc(it.path)}${dirty ? ' <span class="badge warn">未保存</span>' : ''}</span>
            ${it.sensitive ? '<span class="cfg-sens">敏感项</span>' : ''}
          </div>
          ${it.desc ? `<div class="cfg-item-desc">${esc(it.desc)}</div>` : ''}
          <div class="cfg-item-input">${cfgInputHtml(it)}</div>
        </div>`;
      }).join('')}</div>
    </div>`).join('');
    $('#cfg-updated').textContent = d.updated ? `配置更新于 ${d.updated}` : '';
    updateCfgDirty();
  }

  function cfgChangedValues() {
    const changes = {};
    cfgItems().forEach(it => {
      const draft = state.config && state.config.draft ? state.config.draft[it.path] : undefined;
      if (draft === undefined) return;
      if (it.sensitive) {
        if (draft !== '') changes[it.path] = draft;
      } else if (!cfgEqual(draft, it.value)) {
        changes[it.path] = draft;
      }
    });
    return changes;
  }

  function updateCfgDirty() {
    if (!state.config) return;
    const n = Object.keys(cfgChangedValues()).length;
    const busy = !!state.cfgBusy;
    $('#cfg-dirty-hint').textContent = busy ? '正在写入 fne.yml 并重启 FNE…'
      : n ? `有 ${n} 项更改尚未应用` : '所有更改已生效';
    $('#cfg-save-btn').disabled = busy || !n;
    $('#cfg-reset-btn').disabled = busy || !n;
    $('#cfg-refresh-btn').disabled = busy;
  }

  function cfgValidate() {
    for (const it of cfgItems()) {
      const draft = state.config.draft[it.path];
      if (draft === undefined || it.sensitive) continue;
      if (it.type === 'int') {
        if (!Number.isInteger(draft)) return `${it.path} 需要整数`;
        if (it.min !== undefined && (draft < it.min || draft > it.max)) return `${it.path} 取值范围为 ${it.min} - ${it.max}`;
      } else if (it.type === 'float') {
        if (typeof draft !== 'number' || !Number.isFinite(draft)) return `${it.path} 需要数字`;
      } else if (it.options && !it.options.includes(draft)) {
        return `${it.path} 只能是 ${it.options.join(' / ')}`;
      }
    }
    return '';
  }

  function cfgInputValue(it, el) {
    if (it.type === 'bool') return el.checked;
    if (it.type === 'int') {
      const n = Number(el.value);
      return el.value === '' || !Number.isFinite(n) ? el.value : Math.trunc(n);
    }
    if (it.type === 'float') {
      const n = Number(el.value);
      return el.value === '' || !Number.isFinite(n) ? el.value : n;
    }
    return el.value;
  }

  function adoptConfig(d) {
    const draft = {};
    (d.sections || []).forEach(s => (s.groups || []).forEach(g => (g.items || []).forEach(it => {
      draft[it.path] = it.sensitive ? '' : it.value;
    })));
    state.config = { data: d, draft, updated: d.updated || '' };
  }

  async function loadConfig(quiet) {
    try {
      const d = await api('/api/config');
      adoptConfig(d);
      if (state.page === 'features') renderConfig();
    } catch (e) {
      state.config = null;
      if (state.page === 'features') renderConfig();
      if (!quiet) toast(e.message, 'error');
    }
  }

  $('#cfg-tabs').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-cfg-section]');
    if (!b) return;
    state.cfgSection = b.dataset.cfgSection;
    renderConfig();
  });

  $('#cfg-panels').addEventListener('input', (ev) => {
    const el = ev.target.closest('.cfg-input');
    if (!el || !state.config) return;
    const it = cfgItems().find(x => x.path === el.dataset.path);
    if (!it) return;
    state.config.draft[it.path] = cfgInputValue(it, el);
    const wrap = el.closest('.cfg-item');
    if (wrap) wrap.classList.toggle('dirty', cfgItemDirty(it));
    updateCfgDirty();
  });

  $('#cfg-panels').addEventListener('change', (ev) => {
    const el = ev.target.closest('.cfg-input');
    if (!el) return;
    if (el.type === 'checkbox' || el.tagName === 'SELECT') renderConfig();
  });

  $('#cfg-refresh-btn').addEventListener('click', () => loadConfig(false));

  $('#cfg-reset-btn').addEventListener('click', () => {
    if (!state.config) return;
    const draft = {};
    cfgItems().forEach(it => { draft[it.path] = it.sensitive ? '' : it.value; });
    state.config.draft = draft;
    renderConfig();
  });

  $('#cfg-save-btn').addEventListener('click', async () => {
    if (!state.config || state.cfgBusy) return;
    const err = cfgValidate();
    if (err) { toast(err, 'error'); return; }
    const changes = cfgChangedValues();
    const n = Object.keys(changes).length;
    if (!n) return;
    const risky = ['master.address', 'master.port', 'system.restEnable', 'system.restAddress', 'system.restPort', 'system.restPassword']
      .filter(k => Object.prototype.hasOwnProperty.call(changes, k));
    const extra = risky.length ? ` 注意：本次包含 ${risky.join('、')}，可能导致基站或管理台断连。` : '';
    const ok = await confirmDialog('保存 FNE 配置',
      `将写入 ${n} 项配置到 /etc/dvm/fne.yml 并重启 dvmfne。${extra}`, '保存并重启');
    if (!ok) return;
    state.cfgBusy = true;
    renderConfig();
    try {
      const d = await api('/api/config/save', { method: 'POST', body: { changes } });
      adoptConfig(d);
      state.cfgBusy = false;
      renderConfig();
      const count = (d.changed && d.changed.length) || n;
      toast(`已保存 ${count} 项配置${d.restarted ? '并重启 FNE' : ''}`, 'success');
      setTimeout(() => { if (state.page === 'overview') loadOverview(true); }, 800);
    } catch (e) {
      state.cfgBusy = false;
      renderConfig();
      toast('保存配置失败：' + e.message, 'error');
    }
  });

  // -------------------------------------------------------------------------
  //  KMF / OTAR 密钥管理
  // -------------------------------------------------------------------------
  const KMF_TABS = ['keys', 'deliver', 'keyset', 'schedule', 'config', 'records'];
  let kmfTab = 'keys';

  function applyKmfTab() {
    $$('#kmf-tabs .subtab').forEach(b => b.classList.toggle('active', b.dataset.kmfTab === kmfTab));
    $$('#page-kmf .subpage[data-kmf-tab]').forEach(p => p.classList.toggle('hidden', p.dataset.kmfTab !== kmfTab));
  }

  $('#kmf-tabs').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-kmf-tab]');
    if (!b) return;
    kmfTab = b.dataset.kmfTab;
    applyKmfTab();
  });
  applyKmfTab();

  const KMF_GROUPS = [
    {
      title: 'KMF / OTAR 开关',
      items: [
        { key: 'kmf.enable', label: '启用 KMF / OTAR 服务', desc: '启用 FNE 内置 KMF 服务，处理电台发起的 OTAR 密钥请求。', path: 'master.kmf.enable' },
        { key: 'kmf.warmStart', label: 'Warm Start 重密钥', desc: '先通过 UKEK 下发临时 TEK 启动 warm-start 流程，电台确认后再下发正式 TEK；关闭则直接发送 REKEY_CMD。', path: 'master.kmf.warmStart' },
        { key: 'kmf.changeoverAfterRekey', label: '重密钥后切换 Keyset', desc: '重密钥完成后自动发送 Changeover 指令，让电台切换到新的 Keyset。', path: 'master.kmf.changeoverAfterRekey' },
        { key: 'kmf.encKeyRequest', label: '加密密钥请求选项（encKeyRequest）', desc: '启用 KMM 加密密钥请求选项；需要电台与 OTAR 流程支持。', path: 'master.kmf.encKeyRequest' },
        { key: 'kmf.debug', label: 'KMM 调试日志', desc: '在 DVM 日志中输出更详细的 KMM / OTAR 交互信息，便于联调。', path: 'master.kmf.debug' },
        { key: 'kmf.allowRID0', label: '允许 RID 0', desc: '允许 RID 0 发起 OTAR（仅测试用途，生产环境建议关闭）。', path: 'master.kmf.allowRID0' },
        { key: 'kmf.forgeSrcLLId', label: '伪造源 LLID（仅测试）', desc: '在 OTAR 下行消息中使用特定源 LLID（仅测试用途，生产环境建议关闭）。', path: 'master.kmf.forgeSrcLLId' },
      ],
      ints: ['kmf.rsi'],
    },
    {
      title: '加密密钥容器',
      items: [
        { key: 'crypto_container.enable', label: '启用加密密钥容器', desc: '从 key_container.ekc 加载 TEK / UKEK / LLA 密钥表；关闭后 OTAR 无法找到密钥。', path: 'master.crypto_container.enable' },
      ],
      ints: ['crypto_container.time'],
      note: '容器文件路径、解密密码与 KMF 预共享密钥不在页面中显示或修改，保持 fne.yml 中现有配置。',
    },
  ];
  const KMF_INTS = {
    'kmf.rsi': { label: 'KMF RSI', min: 1, max: 16777215, desc: 'FNE 作为 KMF 使用的 RSI（1 - 16777215），需与电台 OTAR Profile 中的 KMF RSI 一致。' },
    'crypto_container.time': { label: '密钥容器热加载周期（秒）', min: 1, max: 86400, desc: 'FNE 定期重新读取 key_container.ekc 的间隔（1 - 86400 秒）。' },
  };
  const KMF_TOGGLE_KEYS = KMF_GROUPS.reduce((arr, g) => arr.concat(g.items.map(it => it.key)), []);
  const KMF_OP_LABELS = {
    'kmm-rekey': '重密钥 (Rekey)',
    'kmm-changeover': '切换 Keyset (Changeover)',
    'kmm-changersi': '更改 RSI (Change-RSI)',
    'kmm-inventory': '查询密钥清单',
    'kmm_inventory': '查询密钥清单',
    'kmm-zeroize': '清除密钥 (Zeroize)',
    'kmm_zeroize': '清除密钥 (Zeroize)',
    'kmm-modify': '修改密钥',
    'kmm-modify-key': '修改密钥',
    'kmm_modify': '修改密钥',
    'kmm_modify_key': '修改密钥',
  };
  function kmfOpLabel(opName) {
    const raw = String(opName || '');
    if (KMF_OP_LABELS[raw]) return KMF_OP_LABELS[raw];
    const low = raw.toLowerCase();
    if (low.indexOf('inventory') >= 0) return '查询密钥清单';
    if (low.indexOf('zeroize') >= 0) return '清除密钥 (Zeroize)';
    if (low.indexOf('modify') >= 0) return '修改密钥';
    return raw || '—';
  }
  const KMF_STATE_LABELS = {
    pending: '等待中', queued: '排队中', 'in-progress': '进行中', running: '进行中',
    completed: '已完成', complete: '已完成', success: '已完成', succeeded: '已完成',
    failed: '失败', error: '失败', timeout: '超时', expired: '已超时', cancelled: '已取消', canceled: '已取消',
  };

  function kmfConfigCurrent(st) {
    const cfg = (st && st.config) || {};
    const k = cfg.kmf || {};
    const c = cfg.crypto || {};
    return {
      'kmf.enable': !!k.enable,
      'kmf.warmStart': !!k.warmStart,
      'kmf.changeoverAfterRekey': !!k.changeoverAfterRekey,
      'kmf.encKeyRequest': !!k.encKeyRequest,
      'kmf.debug': !!k.debug,
      'kmf.allowRID0': !!k.allowRID0,
      'kmf.forgeSrcLLId': !!k.forgeSrcLLId,
      'kmf.rsi': Number(k.rsi || 0),
      'crypto_container.enable': !!c.enable,
      'crypto_container.time': Number(c.time || 0),
    };
  }

  function kmfDraftChanges() {
    const changes = {};
    let invalid = '';
    if (!state.kmf) return { changes, invalid };
    const cur = state.kmf.current;
    const draft = state.kmf.draft;
    KMF_TOGGLE_KEYS.forEach(key => {
      const val = !!draft[key];
      if (val !== !!cur[key]) changes[key] = val;
    });
    Object.keys(KMF_INTS).forEach(key => {
      const it = KMF_INTS[key];
      const raw = String(draft[key] == null ? '' : draft[key]).trim();
      if (!/^-?\d+$/.test(raw)) {
        if (!invalid) invalid = `${it.label} 必须是整数`;
        return;
      }
      const n = Number(raw);
      if (!Number.isSafeInteger(n) || n < it.min || n > it.max) {
        if (!invalid) invalid = `${it.label} 取值范围为 ${it.min} - ${it.max}`;
        return;
      }
      if (n !== Number(cur[key])) changes[key] = n;
    });
    return { changes, invalid };
  }

  function kmfDirty() {
    if (!state.kmf) return false;
    const r = kmfDraftChanges();
    return !!(r.invalid || Object.keys(r.changes).length);
  }

  function updateKmfButtons() {
    if (!$('#kmf-save-btn')) return;
    const busy = !!state.kmfBusy;
    const res = state.kmf ? kmfDraftChanges() : { changes: {}, invalid: '' };
    const n = Object.keys(res.changes).length;
    $('#kmf-dirty-hint').textContent = busy ? '正在应用配置并等待 FNE 就绪…'
      : !state.kmf ? '读取中…'
        : res.invalid ? res.invalid
          : n ? `有 ${n} 项更改尚未应用` : '所有更改已生效';
    $('#kmf-save-btn').disabled = busy || !state.kmf || !!res.invalid || !n;
    $('#kmf-reset-btn').disabled = busy || !state.kmf || (!n && !res.invalid);
    $('#kmf-refresh-btn').disabled = busy;
    $('#kmf-reload-btn').disabled = busy || !state.kmf;
  }

  function fmtKmfHex(v, width) {
    const n = Number(v || 0);
    return '$' + n.toString(16).toUpperCase().padStart(width || 2, '0');
  }

  function kmfAlgLabel(alg) {
    const n = Number(alg || 0);
    return `${n} (${fmtKmfHex(n, 2)})${n === 132 ? ' · AES-256' : ''}`;
  }

  function kmfKidLabel(kid) {
    const n = Number(kid || 0);
    return `${n} (${fmtKmfHex(n, 4)})`;
  }

  function fmtKmfBytes(n) {
    const v = Number(n || 0);
    if (v < 1024) return `${v} B`;
    if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
    return `${(v / 1024 / 1024).toFixed(2)} MB`;
  }

  function fmtKmfTime(v) {
    const n = Number(v || 0);
    if (!n) return '—';
    let ms;
    if (n > 1e17) ms = n / 1e6;
    else if (n > 1e14) ms = n / 1e3;
    else if (n > 1e11) ms = n;
    else ms = n * 1000;
    const d = new Date(ms);
    if (isNaN(d.getTime()) || d.getFullYear() < 2000 || d.getFullYear() > 2100) return String(v);
    const pad = x => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function renderKmfConfig() {
    const grid = $('#kmf-config-grid');
    if (!grid) return;
    if (!state.kmf) {
      grid.innerHTML = '<div class="empty">无法读取 KMF 状态（请确认 dvm-kmf.path 服务已部署并初始化）</div>';
      return;
    }
    const busy = !!state.kmfBusy;
    const cur = state.kmf.current;
    const draft = state.kmf.draft;
    grid.innerHTML = KMF_GROUPS.map(g => `<div class="feature-group">
      <div class="feature-group-head">${esc(g.title)}</div>
      ${g.items.map(it => {
        const val = !!draft[it.key];
        const dirty = val !== !!cur[it.key];
        return `<div class="feature-item${dirty ? ' dirty' : ''}">
          <label class="switch" title="${val ? '点击关闭' : '点击开启'}">
            <input type="checkbox" class="kmf-toggle" data-key="${esc(it.key)}" ${val ? 'checked' : ''} ${busy ? 'disabled' : ''}>
            <span class="slider"></span>
          </label>
          <div class="feature-text">
            <div class="feature-name">${esc(it.label)} <span class="badge ${val ? 'good' : 'mute'}">${val ? '开启' : '关闭'}</span>${dirty ? ' <span class="badge warn">未保存</span>' : ''}</div>
            <div class="feature-desc">${esc(it.desc)}</div>
            <div class="feature-key">${esc(it.path)}</div>
          </div>
        </div>`;
      }).join('')}
      ${g.ints && g.ints.length ? `<div class="kmf-int-grid">${g.ints.map(key => {
        const it = KMF_INTS[key];
        const val = draft[key] == null ? '' : String(draft[key]);
        const trimmed = val.trim();
        const num = Number(trimmed);
        const bad = !/^-?\d+$/.test(trimmed) || !Number.isSafeInteger(num) || num < it.min || num > it.max;
        const dirty = trimmed !== String(cur[key]);
        return `<label class="field">
          <span>${esc(it.label)}${dirty ? ' · 未保存' : ''}</span>
          <input type="number" class="kmf-int${bad ? ' invalid' : ''}" data-key="${esc(key)}" min="${it.min}" max="${it.max}" value="${esc(val)}" ${busy ? 'disabled' : ''}>
          <span class="hint">${esc(it.desc)}</span>
        </label>`;
      }).join('')}</div>` : ''}
      ${g.note ? `<div class="kmf-int-note">${esc(g.note)}</div>` : ''}
    </div>`).join('');
  }

  function renderKmfKpis(d) {
    const st = (d && d.state) || {};
    const cfg = st.config || {};
    const kmf = cfg.kmf || {};
    const c = st.container || {};
    const live = (d && d.live) || {};
    const teks = c.teks || [];
    const ukeks = c.ukeks || [];
    const llas = c.llas || [];
    const kmfOn = !!kmf.enable;
    const contOk = !!c.decryptOk;
    const contCls = contOk ? 'good' : (c.exists ? 'bad' : 'mute');
    const contText = contOk ? '已解密加载' : (c.exists ? '解密失败' : '文件不存在');
    $('#kmf-kpis').innerHTML = [
      kpi('KMF / OTAR 服务',
        `<span class="badge ${kmfOn ? 'good' : 'mute'}"><span class="dot ${kmfOn ? 'good' : ''}"></span>${kmfOn ? '已启用' : '已关闭'}</span>`,
        `KMF RSI <span class="mono">${esc(String(kmf.rsi || '—'))}</span> · 端口 ${esc(String(kmf.otarPort || '—'))}`,
        kmfOn ? 'accent-line' : 'bad-line'),
      kpi('密钥容器',
        `<span class="badge ${contCls}">${contText}</span>`,
        esc(c.configuredFile || '未配置 key_container.file'),
        contOk ? 'good-line' : 'bad-line'),
      kpi('密钥数量',
        `${teks.length} <span class="unit">TEK</span> · ${ukeks.length} <span class="unit">UKEK</span>`,
        `LLA ${llas.length} 条`, ''),
      kpi('FNE 在线密钥条目',
        live.cryptoKeyTotalEntries != null ? esc(String(live.cryptoKeyTotalEntries)) : '—',
        `上次加载：${esc(live.cryptoKeyLastLoadTime || '—')}`, ''),
    ].join('');
  }

  function renderKmfContainer(d) {
    const el = $('#kmf-container-info');
    const st = (d && d.state) || {};
    const cfg = (st.config && st.config.crypto) || {};
    const c = st.container || {};
    const live = (d && d.live) || {};
    const rows = [
      ['容器配置文件', c.configuredFile || cfg.file || '未配置', true],
      ['实际路径', c.resolvedFile || '—', true],
      ['文件状态', c.exists ? `${fmtKmfBytes(c.size)} · 修改于 ${c.modified || '—'}` : '文件不存在', false],
      ['解密状态', c.decryptOk ? `成功${c.outerVersion || c.innerVersion ? `（Outer v${c.outerVersion || '?'} / Inner v${c.innerVersion || '?'}）` : ''}` : (c.error || '失败'), false],
      ['热加载周期', `${cfg.time || 0} 秒${cfg.enable ? '' : '（密钥容器已关闭）'}`, false],
      ['远程访问（远端 FNE 密钥访问）', cfg.remoteAccess ? '已开启' : '关闭', false],
      ['FNE 在线密钥条目', live.cryptoKeyTotalEntries != null ? String(live.cryptoKeyTotalEntries) : '—', false],
      ['FNE 密钥表加载时间', live.cryptoKeyLastLoadTime || '—', false],
    ];
    el.innerHTML = rows.map(([k, v, mono]) => `<div class="kmf-info-item">
      <div class="k">${esc(k)}</div>
      <div class="v${mono ? ' mono' : ''}">${esc(String(v))}</div>
    </div>`).join('');
  }

  function kmfKeyType(type) {
    const t = String(type || '').toLowerCase();
    if (t === 'ukek') return { label: 'UKEK', cls: 'good', row: 'ukek' };
    if (t === 'lla') return { label: 'LLA', cls: 'mute', row: 'lla' };
    return { label: 'TEK', cls: 'accent', row: 'tek' };
  }

  function renderKmfKeys(d) {
    const tbody = $('#kmf-keys-tbody');
    const st = (d && d.state) || {};
    const c = st.container || {};
    const rows = [];
    (c.teks || []).forEach(k => rows.push(Object.assign({ type: 'tek' }, k)));
    (c.ukeks || []).forEach(k => rows.push(Object.assign({ type: 'ukek' }, k)));
    (c.llas || []).forEach(k => rows.push(Object.assign({ type: 'lla' }, k)));
    $('#kmf-keys-updated').textContent = c.modified ? `容器文件更新于 ${c.modified}` : '';
    if (!rows.length) {
      const msg = !c.exists ? '密钥容器文件不存在' : (!c.decryptOk ? (c.error || '密钥容器解密失败') : '密钥容器中没有密钥条目');
      tbody.innerHTML = `<tr><td colspan="9" class="empty">${esc(msg)}</td></tr>`;
      return;
    }
    tbody.innerHTML = rows.map(k => {
      const meta = kmfKeyType(k.type);
      const rsi = k.rsiId != null ? String(k.rsiId) : '';
      return `<tr>
        <td><span class="badge ${meta.cls}">${esc(meta.label)}</span></td>
        <td>${esc(k.name || '—')}</td>
        <td class="mono">${esc(rsi || '—')}</td>
        <td class="mono">${esc(String(k.keysetId != null ? k.keysetId : '—'))}</td>
        <td class="mono">${esc(String(k.sln != null ? k.sln : '—'))}</td>
        <td class="mono">${esc(kmfAlgLabel(k.algId))}</td>
        <td class="mono">${esc(kmfKidLabel(k.kId))}</td>
        <td class="mono kmf-secret">••••••••</td>
        <td class="kmf-key-actions">
          <button class="btn btn-sm" data-kmf-action="edit" data-type="${esc(meta.row)}" data-kid="${esc(String(k.kId || 0))}" data-rsi="${esc(rsi)}">编辑</button>
          <button class="btn btn-sm" data-kmf-action="export" data-type="${esc(meta.row)}" data-kid="${esc(String(k.kId || 0))}" data-rsi="${esc(rsi)}">下载</button>
          <button class="btn btn-sm" data-kmf-action="delete" data-type="${esc(meta.row)}" data-kid="${esc(String(k.kId || 0))}" data-rsi="${esc(rsi)}">删除</button>
        </td>
      </tr>`;
    }).join('');
  }

  function renderKmfKeysets(d) {
    const tbody = $('#kmf-keysets-tbody');
    if (!tbody) return;
    const st = (d && d.state) || {};
    const entries = (st.keysets || []).slice().sort((a, b) => Number(a.rsi || 0) - Number(b.rsi || 0));
    $('#kmf-keysets-updated').textContent = entries.length ? `${entries.length} 个 RSI` : '';
    if (!entries.length) {
      tbody.innerHTML = '<tr><td colspan="3" class="empty">尚未记录当前 Keyset</td></tr>';
      return;
    }
    tbody.innerHTML = entries.map(e => {
      const cur = Number(e.keyset || 0);
      const next = cur === 1 ? 2 : 1;
      return `<tr><td class="mono">${esc(String(e.rsi))}</td>
        <td><span class="badge accent">${esc(String(cur))}</span></td>
        <td><span class="badge keep">${esc(String(next))}</span></td></tr>`;
    }).join('');
  }

  function renderKmfRids(d) {
    const sel = $('#kmf-rid-select');
    if (!sel) return;
    const rids = (d && d.rids) || [];
    const prev = state.kmfRid != null ? String(state.kmfRid) : sel.value;
    const byId = {};
    rids.forEach(r => { byId[String(r.rid)] = r; });
    if (!rids.length) {
      sel.innerHTML = '<option value="">（ACL 中没有可管理 RID）</option>';
      state.kmfRid = null;
      syncKmfOpRid();
      $('#kmf-rid-info').innerHTML = '';
      $('#kmf-rid-kids').innerHTML = '';
      $('#kmf-rid-updated').textContent = '';
      return;
    }
    if (!byId[prev]) state.kmfRid = String(rids[0].rid);
    else state.kmfRid = prev;
    syncKmfOpRid();
    sel.innerHTML = rids.map(r => `<option value="${esc(String(r.rid))}" ${String(r.rid) === String(state.kmfRid) ? 'selected' : ''}>${esc(String(r.rid))}${r.alias ? ' · ' + esc(r.alias) : ''}</option>`).join('');
    const cur = byId[state.kmfRid];
    if (!cur) return;
    $('#kmf-rid-updated').textContent = `共 ${rids.length} 个 RID`;
    const kv = [
      ['RID', String(cur.rid), true],
      ['别名', cur.alias || '—', false],
      ['状态', cur.enabled ? '已启用' : '已禁用', false],
      ['可请求密钥', cur.canRequestKeys ? '是' : '否', false],
      ['可信换密钥（canRekey）', cur.canRekey ? '是' : '否', false],
      ['当前允许 KID', (cur.allowedKIds || []).length ? cur.allowedKIds.join(', ') : '全部', true],
    ];
    const ipInfo = normIpInfo(cur);
    const ridNum = Number(cur.rid);
    const pBusy = !!pingBusy[ridNum];
    const ipExtra = [
      ipSourceBadge(ipInfo),
      ipInfo.ip && ipInfo.authorized ? '<span class="badge good" title="该 IP 已授权">已授权</span>' : '',
      ipInfo.accessMode ? `<span class="hint">${esc(String(ipInfo.accessMode))}</span>` : '',
      ipInfo.nsapi != null ? `<span class="hint">NSAPI ${esc(String(ipInfo.nsapi))}</span>` : '',
    ].filter(Boolean).join(' ');
    const ipItem = `<div class="kmf-info-item kmf-ip-item">
      <div class="k">IP 地址（SNDCP / RID）</div>
      <div class="v mono${ipInfo.ip ? '' : ' none'}">${ipInfo.ip ? esc(ipInfo.ip) : '未分配'}</div>
      <div class="ip-sub">${ipExtra || '<span class="hint">FNE 未返回电台 IP</span>'}</div>
      <div class="kmf-ip-ping">
        <button type="button" class="btn btn-sm" id="kmf-rid-ping-btn" ${pBusy ? 'disabled' : ''} title="由管理服务端向 FNE 返回的该电台 IP 发送 ICMP 连通性测试">${pBusy ? '测试中…' : '连通性测试'}</button>
        <span id="kmf-rid-ping-result">${pingResultHtml(pingResults[ridNum], false)}</span>
      </div>
    </div>`;
    $('#kmf-rid-info').innerHTML = kv.map(([k, v, mono]) => `<div class="kmf-info-item">
      <div class="k">${esc(k)}</div>
      <div class="v${mono ? ' mono' : ''}">${esc(String(v))}</div>
    </div>`).join('') + ipItem;
    const st = (d && d.state) || {};
    const teks = (st.container && st.container.teks) || [];
    const allowed = new Set((cur.allowedKIds || []).map(Number));
    const all = allowed.size === 0;
    $('#kmf-rid-kids').innerHTML = teks.length ? teks.map(t => `<label class="check">
      <input type="checkbox" class="kmf-kid-check" value="${esc(String(t.kId))}" ${all || allowed.has(Number(t.kId)) ? 'checked' : ''}>
      <span>${esc(kmfKidLabel(t.kId))} · ${esc(t.name || '未命名')} · Keyset ${esc(String(t.keysetId))}</span>
    </label>`).join('') : '<div class="hint">密钥容器中没有 TEK，先在“密钥槽管理”中添加。</div>';
  }

  function renderKmfOps(d) {
    const tbody = $('#kmf-ops-tbody');
    const ops = (d && d.operations) || [];
    $('#kmf-ops-updated').textContent = ops.length ? `${ops.length} 条记录` : '';
    if (!ops.length) {
      tbody.innerHTML = '<tr><td colspan="9" class="empty">暂无 OTAR / KMM 操作记录</td></tr>';
      return;
    }
    tbody.innerHTML = ops.map(op => {
      const opName = String(op.operation || '');
      const opLabel = kmfOpLabel(opName);
      const stRaw = String(op.state || '').toLowerCase();
      const stLabel = KMF_STATE_LABELS[stRaw] || op.state || '—';
      let stCls = 'mute';
      if (/^(completed|complete|success|succeeded)$/.test(stRaw)) stCls = 'good';
      else if (/^(failed|error|timeout|expired|cancelled|canceled)$/.test(stRaw)) stCls = 'bad';
      else if (/pending|progress|running|queued/.test(stRaw)) stCls = 'warn';
      const isKmm = opName.toLowerCase().startsWith('kmm-') || opName.toLowerCase().startsWith('kmm_');
      const val = v => (v == null ? '—' : String(v));
      const kmmField = (v, title) => (isKmm && Number(v || 0) === 0)
        ? `<span class="hint" title="${esc(title)}">—</span>`
        : esc(val(v));
      return `<tr>
        <td class="mono">${esc(val(op.operationId))}</td>
        <td>${esc(opLabel)}${opLabel !== opName && opName ? ` <span class="sub">${esc(opName)}</span>` : ''}</td>
        <td class="mono">${esc(val(op.targetId))}</td>
        <td><span class="badge ${stCls}">${esc(stLabel)}</span></td>
        <td class="mono">${kmmField(op.peerId, 'FNE 的 KMM 操作未提供 Peer ID（固定为 0）')}</td>
        <td class="mono">${kmmField(op.requestValue, 'FNE 的 KMM 操作未提供请求值（固定为 0）')}</td>
        <td class="mono">${kmmField(op.resultValue, 'FNE 的 KMM 操作未提供结果值（固定为 0）')}</td>
        <td class="mono">${esc(fmtKmfTime(op.createdAt))}</td>
        <td class="mono">${esc(fmtKmfTime(op.completedAt))}</td>
      </tr>`;
    }).join('');
  }

  function renderKmfPreflight(d) {
    const box = $('#kmf-preflight');
    if (!box) return;
    const rid = state.kmfRid;
    const checks = d && d.preflight && rid != null ? d.preflight[String(rid)] : null;
    if (!checks) {
      box.innerHTML = '<div class="kmf-tip">请选择目标 RID 后查看远程下发前置条件。</div>';
      return;
    }
    const bad = checks.filter(c => c.required && !c.ok);
    box.innerHTML = `<div class="kmf-preflight-head">
        <strong>远程下发前置条件</strong>
        <span class="badge ${bad.length ? 'bad' : 'good'}">${bad.length ? `缺少 ${bad.length} 项` : '全部满足'}</span>
      </div>
      <div class="kmf-preflight-list">${checks.map(c => `<div class="kmf-preflight-item ${c.ok ? 'ok' : 'bad'}">
        <span class="badge ${c.ok ? 'good' : 'bad'}">${c.ok ? '通过' : '缺失'}</span>
        <div><div>${esc(c.label)}</div><div class="hint">${esc(c.detail || '')}</div></div>
      </div>`).join('')}</div>
      <div class="hint">说明：真正的 OTAR 主动换钥门槛是 kmf.enable、kmf.warmStart、RID ACL / canRekey、可用 UKEK 与 AES-256 TEK；crypto_container.remoteAccess 只控制远端 FNE 的密钥访问，不是电台远程下发开关。</div>`;
  }

  // ---- KMM 远程操作：查询密钥清单 / 修改密钥 / 清除全部密钥（Zeroize） ----
  const KMF_CMD_POLL_MS = 2000;
  const KMF_CMD_POLL_MAX = 45; // 最多约 90 秒（OTAR 擦除/查询实际需 36-54 秒），按 RID 变更或新请求中止
  const KMF_MODIFY_HINT_KEY = '密钥仅随本次请求发送给 FNE，不在页面、日志或响应中回显；提交后输入框立即清空。';
  const KMF_MODIFY_HINT_ERASE = '擦除操作不需要密钥材料，提交时不会发送 key 字段；仅清除指定的单个密钥槽。';

  function kmfOpState() {
    if (!state.kmfOp) {
      state.kmfOp = {
        rid: null, inv: null, invToken: 0,
        mod: null, modOpen: false, modBusy: false, modToken: 0,
        zero: null, zeroBusy: false, zeroToken: 0, zeroModalRid: null,
      };
    }
    return state.kmfOp;
  }

  function kmfRidKey() {
    const s = state.kmfRid;
    if (s == null || s === '') return '';
    return String(s);
  }

  function currentKmfRidNum() {
    const s = state.kmfRid;
    if (s == null || s === '') return null;
    const n = Number(s);
    return Number.isInteger(n) && n >= 1 ? n : null;
  }

  function kmfActiveKeysetForRid(rid) {
    const n = Number(rid);
    if (!Number.isInteger(n) || n < 1) return null;
    const st = (state.kmf && state.kmf.payload && state.kmf.payload.state) || {};
    const entries = Array.isArray(st.keysets) ? st.keysets : [];
    const hit = entries.find(e => Number(e && e.rsi) === n);
    const ks = hit ? Number(hit.keyset) : 0;
    return Number.isInteger(ks) && ks >= 1 && ks <= 15 ? ks : null;
  }

  function currentKmfRidEntry() {
    const n = currentKmfRidNum();
    if (n == null) return null;
    const rids = (state.kmf && state.kmf.payload && state.kmf.payload.rids) || [];
    return rids.find(r => Number(r.rid) === n) || null;
  }

  function kmfNowStr() {
    return new Date().toLocaleTimeString('zh-CN', { hour12: false });
  }

  function kmfOpStale(kind, rid, token) {
    const op = kmfOpState();
    if (String(state.kmfRid == null ? '' : state.kmfRid) !== String(rid)) return true;
    if (kind === 'inventory') return op.invToken !== token;
    if (kind === 'zeroize') return op.zeroToken !== token;
    if (kind === 'modify') return op.modToken !== token;
    return true;
  }

  function kmfOpStateMeta(st) {
    switch (st) {
      case 'succeeded': return { cls: 'good', label: '已完成' };
      case 'failed': return { cls: 'bad', label: '失败' };
      case 'error': return { cls: 'bad', label: '失败' };
      case 'requesting': return { cls: 'warn', label: '下发中…' };
      case 'sending': return { cls: 'warn', label: '下发中…' };
      case 'polling': return { cls: 'warn', label: '等待电台响应' };
      case 'timeout': return { cls: 'warn', label: '等待超时' };
      case 'unavailable': return { cls: 'warn', label: '无命令状态' };
      case 'mismatch': return { cls: 'warn', label: '状态不匹配' };
      default: return { cls: 'mute', label: st || '—' };
    }
  }

  function kmfFmtHex(n) {
    const v = Number(n);
    return Number.isFinite(v) ? '0x' + Math.max(0, Math.trunc(v)).toString(16).toUpperCase().padStart(2, '0') : '—';
  }

  function kmfKmmStatusText(code) {
    const c = Number(code);
    if (!Number.isFinite(c)) return '';
    switch (Math.trunc(c)) {
      case 0x00: return '已执行 CMD_PERFORMED';
      case 0x01: return '未执行 CMD_NOT_PERFORMED（电台未执行该命令）';
      case 0x02: return '该密钥槽不存在 ITEM_NOT_EXIST（可能位于另一个 Keyset，或已擦除）';
      case 0x03: return '无效消息 ID INVALID_MSG_ID';
      case 0x04: return 'MAC 校验失败 INVALID_MAC（密钥或加密参数不匹配）';
      case 0x05: return '内存不足 OUT_OF_MEMORY';
      case 0x06: return '解密失败 FAILED_TO_DECRYPT（密钥/加密参数不匹配或消息损坏）';
      case 0x07: return '无效消息序号 INVALID_MSG_NUMBER';
      case 0x08: return '无效 KID INVALID_KID';
      case 0x09: return '无效算法 ID INVALID_ALGID';
      case 0x0a: return '无效 MFID INVALID_MFID';
      case 0x0c: return '消息指示全零 MI_ALL_ZERO';
      case 0x0d: return '密钥已擦除 KEY_FAIL';
      case 0xff: return '未知状态 UNKNOWN';
      default: return '未识别状态 ' + kmfFmtHex(c);
    }
  }

  // 把 FNE 的原始 error 文本补充成可读说明（保留原始错误文本）
  function kmfErrorHint(err) {
    const s = String(err || '');
    if (!s) return '';
    if (/ITEM_NOT_EXIST/i.test(s) || /erase status\s*2\b/i.test(s)) {
      return '电台在所选 Keyset 中找不到该密钥槽（密钥可能仍在另一个 Keyset，请核对 Keyset ID 是否为当前活动 Keyset）';
    }
    if (/CMD_NOT_PERFORMED/i.test(s) || /NAK status\s*\$?0*1\b/i.test(s)) {
      return '电台返回 NAK $01 CMD_NOT_PERFORMED（命令未执行）';
    }
    if (/FAILED_TO_DECRYPT/i.test(s) || /key status\s*6\b/i.test(s)) {
      return '电台返回 FAILED_TO_DECRYPT (0x06)：解密失败（密钥或加密参数不匹配）';
    }
    const m = s.match(/status\s*(?:=|\$)?\s*(0x[0-9a-f]+|\d+)/i);
    if (m) {
      const code = /^0x/i.test(m[1]) ? parseInt(m[1], 16) : Number(m[1]);
      const txt = kmfKmmStatusText(code);
      if (txt) return txt;
    }
    return '';
  }

  function kmfErrDisplay(info) {
    const raw = (info && info.error) || '';
    if (!raw) return '';
    const hint = kmfErrorHint(raw);
    return hint && raw.indexOf(hint) < 0 ? `${raw}（${hint}）` : raw;
  }

  function kmfTimeoutDetail(info) {
    if (!info || !info.available) return '';
    const parts = [`FNE state=${info.stateRaw || '未知'}`];
    if (info.error) parts.push('error=' + info.error);
    const hint = kmfErrorHint(info.error);
    if (hint) parts.push('说明：' + hint);
    if (info.modifyStatuses && info.modifyStatuses.length) {
      const st = info.modifyStatuses[0];
      const code = Number(st.status);
      if (Number.isFinite(code)) parts.push('电台状态=' + kmfKmmStatusText(code));
    }
    return '超时后再次查询 command-status：' + parts.join('；') + '。';
  }

  function kmfTypeMatches(type, kind) {
    let t = String(type || '').toLowerCase();
    if (!t) return true; // FNE 未给出类型时按状态判断
    if (/^[0-9]+$/.test(t)) t = ({ '0': 'inventory', '1': 'zeroize', '2': 'modify-key' })[t] || t;
    if (kind === 'inventory') return t.indexOf('inventor') >= 0;
    if (kind === 'zeroize') return t.indexOf('zeroiz') >= 0;
    if (kind === 'modify') return t.indexOf('modif') >= 0;
    return true;
  }

  function kmfCmdStateOf(s) {
    const v = String(s == null ? '' : s).trim().toLowerCase();
    if (/^(succeeded|success|completed|complete|ok|done)$/.test(v)) return 'succeeded';
    if (/^(failed|failure|error|timeout|expired|cancelled|canceled|nak|rejected)$/.test(v)) return 'failed';
    if (/^(pending|in-progress|in_progress|running|queued|waiting|sent|started|accepted)$/.test(v)) return 'pending';
    return '';
  }

  function kmfPick(obj, names) {
    if (!obj || typeof obj !== 'object') return undefined;
    for (let i = 0; i < names.length; i++) {
      if (obj[names[i]] !== undefined && obj[names[i]] !== null && obj[names[i]] !== '') return obj[names[i]];
    }
    return undefined;
  }

  function kmfNumList(arr) {
    if (!Array.isArray(arr)) return [];
    return arr.map(x => (x && typeof x === 'object') ? kmfPick(x, ['id', 'value', 'keysetId', 'kid']) : x)
      .filter(x => x !== undefined && x !== null && x !== '');
  }

  // 把 GET /api/kmf/command-status 的响应（可能含嵌套 commandStatus，或由后端展平）规整成统一结构
  function kmfCommandInfo(d) {
    if (!d || typeof d !== 'object') return null;
    const cs = (d.commandStatus && typeof d.commandStatus === 'object') ? d.commandStatus : null;
    const src = cs ? Object.assign({}, d, cs) : d;
    const rawKeys = Array.isArray(src.activeKeys) ? src.activeKeys
      : (Array.isArray(src.keys) ? src.keys : (Array.isArray(src.entries) ? src.entries : []));
    const activeKeys = rawKeys.filter(x => x && typeof x === 'object').map(k => ({
      keysetId: kmfPick(k, ['keysetId', 'keySetId', 'keyset', 'ksId']),
      sln: kmfPick(k, ['sln', 'SLN']),
      algId: kmfPick(k, ['algId', 'alg', 'algorithmId']),
      kid: kmfPick(k, ['kid', 'kId', 'keyId', 'KID']),
    }));
    const rawSts = Array.isArray(src.modifyStatuses) ? src.modifyStatuses : (Array.isArray(src.statuses) ? src.statuses : []);
    const modifyStatuses = rawSts.filter(x => x && typeof x === 'object').map(s => ({
      algId: kmfPick(s, ['algId', 'alg']),
      kid: kmfPick(s, ['kid', 'kId', 'keyId']),
      status: kmfPick(s, ['status', 'statusCode', 'code']),
    }));
    const typeRaw = kmfPick(src, ['typeName', 'type', 'command', 'kind', 'operation']);
    const stateRaw = kmfPick(src, ['state']);
    const errRaw = kmfPick(src, ['error', 'errorMessage', 'message', 'detail']);
    const info = {
      available: d.available !== false && (!!cs || stateRaw !== undefined || typeRaw !== undefined || src.valid === true),
      valid: src.valid !== false,
      type: typeRaw !== undefined ? String(typeRaw) : '',
      stateRaw: stateRaw !== undefined ? String(stateRaw) : '',
      state: kmfCmdStateOf(stateRaw),
      error: errRaw !== undefined ? String(errRaw) : '',
      inventoryType: kmfPick(src, ['inventoryType']),
      activeKeysetIds: kmfNumList(kmfPick(src, ['activeKeysetIds', 'activeKeysets', 'activeKeysetId'])),
      inactiveKeysetIds: kmfNumList(kmfPick(src, ['inactiveKeysetIds', 'inactiveKeysets', 'inactiveKeysetId'])),
      activeKeys,
      keyIds: kmfNumList(kmfPick(src, ['keyIds', 'keyIdList'])),
      zeroizeOk: src.zeroizeOk === true,
      modifyErase: src.modifyErase === true,
      modifyStatuses,
      updatedAt: kmfPick(src, ['updatedAt', 'completedAt', 'checkedAt']),
    };
    // 部分 FNE 版本可能只返回结果字段而不带 state：据结果推断
    if (!info.state) {
      if (info.error && !activeKeys.length && !info.activeKeysetIds.length) info.state = 'failed';
      else if (info.zeroizeOk || activeKeys.length || info.activeKeysetIds.length || info.keyIds.length || modifyStatuses.length) info.state = 'succeeded';
    }
    return info;
  }

  // 有界轮询 command-status；RID 切换或发起新请求时通过 token 立即中止
  async function kmfPollCommandStatus(kind, rid, token, onTick) {
    let info = null;
    let lastErr = '';
    let attempts = 0;
    let unavailable = 0;
    const tryOnce = async () => {
      try {
        const d = await api('/api/kmf/command-status?rid=' + encodeURIComponent(String(rid)));
        return { d, err: '' };
      } catch (e) {
        return { d: null, err: (e && e.message) || '读取命令状态失败' };
      }
    };
    for (let attempt = 1; attempt <= KMF_CMD_POLL_MAX; attempt++) {
      await new Promise(resolve => setTimeout(resolve, KMF_CMD_POLL_MS));
      if (kmfOpStale(kind, rid, token)) return { status: 'stale', attempts };
      attempts = attempt;
      const r = await tryOnce();
      const d = r.d;
      if (!d) {
        lastErr = r.err || '读取命令状态失败';
        if (/未登录|会话已过期/.test(lastErr)) return { status: 'error', info, attempts, error: lastErr };
        if (onTick) onTick({ attempts, info: null, lastErr });
        continue;
      }
      if (kmfOpStale(kind, rid, token)) return { status: 'stale', attempts };
      lastErr = '';
      info = kmfCommandInfo(d);
      if (info && info.available && kmfTypeMatches(info.type, kind)) {
        unavailable = 0;
        if (info.state === 'succeeded') return { status: 'succeeded', info, attempts };
        if (info.state === 'failed') return { status: 'failed', info, attempts };
      } else if (!info || !info.available) {
        unavailable++;
        // 连续 3 次无 command-status 记录（旧 FNE 或命令未登记）：提前结束，避免空等
        if (unavailable >= 3) return { status: 'unavailable', info, attempts };
      }
      if (onTick) onTick({ attempts, info, lastErr: '' });
    }
    // 达到轮询上限后不要立即判失败：再查询一次 command-status，展示 FNE 最终 state/error
    if (kmfOpStale(kind, rid, token)) return { status: 'stale', attempts };
    const fin = await tryOnce();
    if (kmfOpStale(kind, rid, token)) return { status: 'stale', attempts };
    if (fin.d) {
      const finInfo = kmfCommandInfo(fin.d);
      if (finInfo && finInfo.available) {
        info = finInfo;
        if (kmfTypeMatches(info.type, kind)) {
          if (info.state === 'succeeded') return { status: 'succeeded', info, attempts, finalCheck: true };
          if (info.state === 'failed') return { status: 'failed', info, attempts, finalCheck: true };
        } else {
          return { status: 'mismatch', info, attempts, finalCheck: true };
        }
      }
    } else if (fin.err) {
      lastErr = fin.err;
    }
    if (lastErr && (!info || !info.available)) return { status: 'error', info, attempts, error: lastErr };
    if (info && info.available && !kmfTypeMatches(info.type, kind)) return { status: 'mismatch', info, attempts };
    if (!info || !info.available) return { status: 'unavailable', info, attempts };
    return { status: 'timeout', info, attempts, finalCheck: true };
  }

  // 操作类 POST 响应镜像 /api/kmf/rekey：包含刷新后的完整 KMF payload
  function adoptKmfOpPayload(d) {
    if (!d || typeof d !== 'object' || !Array.isArray(d.rids) || !d.state) return;
    setKmfData(d);
    if (state.page === 'kmf') renderKmf();
  }

  function kmfOpPollTimeoutText() {
    return `${Math.round(KMF_CMD_POLL_MS * KMF_CMD_POLL_MAX / 1000)} 秒`;
  }

  // ---- 查询密钥清单 ----
  function kmfInventoryBody(info) {
    if (!info) return '';
    const ks = info.activeKeysetIds || [];
    const iks = info.inactiveKeysetIds || [];
    const keys = info.activeKeys || [];
    const kids = info.keyIds || [];
    const parts = [];
    let line = `<div class="kmf-op-result-line"><span class="hint">活动 Keyset ID：</span>${ks.length ? ks.map(x => `<span class="badge accent">${esc(String(x))}</span>`).join(' ') : '<span class="sub">—</span>'}`;
    if (iks.length) line += `<span class="hint" style="margin-left:12px">非活动 Keyset ID：</span>${iks.map(x => `<span class="badge mute">${esc(String(x))}</span>`).join(' ')}`;
    if (info.inventoryType !== undefined) line += `<span class="hint" style="margin-left:12px">响应类型 <span class="mono">${esc(kmfFmtHex(info.inventoryType))}</span></span>`;
    line += '</div>';
    parts.push(line);
    if (keys.length) {
      parts.push(`<div class="table-wrap"><table class="table"><thead><tr><th>Keyset ID</th><th>SLN</th><th>算法</th><th>KID</th></tr></thead><tbody>` +
        keys.map(k => `<tr>
          <td class="mono">${esc(k.keysetId != null ? String(k.keysetId) : '—')}</td>
          <td class="mono">${esc(k.sln != null ? String(k.sln) : '—')}</td>
          <td class="mono">${esc(k.algId != null ? kmfAlgLabel(k.algId) : '—')}</td>
          <td class="mono">${esc(k.kid != null ? kmfKidLabel(k.kid) : '—')}</td>
        </tr>`).join('') + '</tbody></table></div>');
    } else {
      parts.push('<div class="kmf-op-result-text">电台未返回活动密钥明细（本次仅返回了密钥集列表）。</div>');
    }
    if (kids.length) parts.push(`<div class="kmf-op-result-line"><span class="hint">Key ID 列表：</span><span class="mono">${esc(kids.join(', '))}</span></div>`);
    return parts.join('');
  }

  function renderKmfInventoryPanel() {
    const box = $('#kmf-inventory-result');
    if (!box) return;
    const op = kmfOpState();
    const inv = op.inv;
    const rid = kmfRidKey();
    if (!inv || !rid || String(inv.rid) !== rid) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    box.classList.remove('hidden');
    const meta = kmfOpStateMeta(inv.state);
    const info = inv.info || null;
    const active = inv.state === 'requesting' || inv.state === 'polling';    let body = '';
    if (inv.state === 'succeeded') {
      body = `<div class="kmf-op-result-text">${esc(inv.message || '查询完成：已获取电台密钥清单信息（不含密钥材料）。')}</div>${info ? kmfInventoryBody(info) : '<div class="kmf-op-result-text">FNE 未返回详细清单。</div>'}`;
    } else if (active) {
      body = `<div class="kmf-op-result-text">${esc(inv.message || '查询请求已下发，等待电台响应…')}${inv.pollMax ? `（已轮询 ${inv.attempts || 0}/${inv.pollMax} 次）` : ''}</div>`;
    } else {
      body = `<div class="kmf-op-result-text">${esc(inv.message || '')}</div>`;
      if (info && info.error) body += `<div class="kmf-op-result-text">FNE 返回：${esc(kmfErrDisplay(info))}</div>`;
      if (inv.state === 'timeout' && info) body += `<div class="kmf-op-result-text">${esc(kmfTimeoutDetail(info))}</div>`;
      if (info && info.available && kmfTypeMatches(info.type, 'inventory') && info.state === 'pending') {
        body += `<div class="kmf-op-result-text">当前状态：等待中（state=${esc(info.stateRaw || 'pending')}，电台尚未返回结果）。可稍后重试，或在“记录与日志”中查看 KMM 操作记录。</div>`;
      }
    }
    box.innerHTML = `<div class="kmf-op-head"><strong>密钥清单查询结果</strong><span class="badge ${meta.cls}">${esc(meta.label)}</span><span class="hint">RID ${esc(String(inv.rid))}</span>${inv.updatedAt ? `<span class="hint">更新于 ${esc(inv.updatedAt)}</span>` : ''}</div>${body}`;
  }

  async function kmfRunInventory() {
    const rid = currentKmfRidNum();
    if (rid == null) { toast('请选择目标 RID', 'error'); return; }
    const op = kmfOpState();
    const invActive = !!(op.inv && String(op.inv.rid) === String(rid) && (op.inv.state === 'requesting' || op.inv.state === 'polling'));
    if (invActive || op.modBusy || op.zeroBusy) return;
    const token = ++op.invToken;
    op.inv = { rid, state: 'requesting', message: '正在向 FNE 下发查询密钥清单（KMM Inventory）请求…', info: null, attempts: 0, pollMax: KMF_CMD_POLL_MAX, updatedAt: kmfNowStr() };
    renderKmfOpPanels();
    try {
      const d = await api('/api/kmf/inventory', { method: 'POST', body: { rid } });
      if (kmfOpStale('inventory', rid, token)) return;
      op.inv.state = 'polling';
      op.inv.message = '查询请求已下发，等待电台响应…';
      op.inv.updatedAt = kmfNowStr();
      adoptKmfOpPayload(d);
      toast(`已向 RID ${rid} 下发查询密钥清单请求`, 'success');
      const res = await kmfPollCommandStatus('inventory', rid, token, tick => {
        op.inv.attempts = tick.attempts;
        if (tick.info) op.inv.info = tick.info;
        op.inv.updatedAt = kmfNowStr();
        renderKmfOpPanels();
      });
      if (res.status === 'stale' || kmfOpStale('inventory', rid, token)) return;
      op.inv.attempts = res.attempts || op.inv.attempts;
      op.inv.info = res.info || op.inv.info || null;
      op.inv.updatedAt = kmfNowStr();
      const info = op.inv.info;
      if (res.status === 'succeeded') {
        op.inv.state = 'succeeded';
        op.inv.message = '查询完成：电台已返回密钥清单。';
        toast(`RID ${rid} 密钥清单查询完成`, 'success');
      } else if (res.status === 'failed') {
        op.inv.state = 'failed';
        op.inv.message = '查询密钥清单失败：' + ((info && info.error) || '电台拒绝或未返回有效清单');
        toast(`RID ${rid} 密钥清单查询失败`, 'error');
      } else if (res.status === 'timeout') {
        op.inv.state = 'timeout';
        op.inv.message = `已下发查询，但 ${kmfOpPollTimeoutText()}内未收到电台最终结果（可能电台离线或未响应）。` + kmfTimeoutDetail(info);
        toast('查询密钥清单等待超时', 'error');
      } else if (res.status === 'unavailable') {
        op.inv.state = 'unavailable';
        op.inv.message = 'FNE 未返回该 RID 的 KMM 命令状态记录（可能 FNE 版本不支持 command-status 或命令尚未登记）。请查看“记录与日志”中的 KMM 操作记录与日志摘要。';
      } else if (res.status === 'mismatch') {
        op.inv.state = 'mismatch';
        op.inv.message = `FNE 最近一条 KMM 命令状态类型为 ${(info && info.type) || '未知'}，不是本次密钥清单查询（可能之后又下发了其他命令）。请在“记录与日志”中确认结果。`;
      } else {
        op.inv.state = 'error';
        op.inv.message = '已下发查询，但读取命令状态失败：' + (res.error || '未知错误');
        toast('密钥清单查询状态读取失败', 'error');
      }
      renderKmfOpPanels();
    } catch (e) {
      if (kmfOpStale('inventory', rid, token)) return;
      const msg = (e && e.message) || '未知错误';
      op.inv = { rid, state: 'error', message: '下发查询密钥清单失败：' + msg, info: null, attempts: 0, updatedAt: kmfNowStr() };
      renderKmfOpPanels();
      toast('查询密钥清单失败：' + msg, 'error');
    }
  }

  // ---- 修改密钥 / 擦除密钥槽 ----
  function kmfModifyInteractiveBusy(kind) {
    const op = kmfOpState();
    const rid = kmfRidKey();
    const invActive = !!(op.inv && String(op.inv.rid) === rid && (op.inv.state === 'requesting' || op.inv.state === 'polling'));
    return !!(op.modBusy || op.zeroBusy || invActive);
  }

  function kmfModifySyncForm() {
    const op = kmfOpState();
    const actEl = $('#kmf-modify-action');
    const keyRow = $('#kmf-modify-key-row');
    const keyEl = $('#kmf-modify-key');
    const hintEl = $('#kmf-modify-key-hint');
    const btn = $('#kmf-modify-submit');
    if (!actEl) return;
    const action = actEl.value === 'erase' ? 'erase' : 'modify';
    if (keyRow) keyRow.classList.toggle('hidden', action === 'erase');
    if (action === 'erase' && keyEl && keyEl.value) keyEl.value = '';
    if (hintEl) hintEl.textContent = action === 'erase' ? KMF_MODIFY_HINT_ERASE : KMF_MODIFY_HINT_KEY;
    if (btn) {
      const busy = kmfModifyInteractiveBusy('modify');
      btn.textContent = op.modBusy ? '提交中…' : (action === 'erase' ? '擦除该密钥槽' : '修改该密钥');
      btn.disabled = !!busy || currentKmfRidNum() == null;
    }
  }

  function renderKmfModifyPanel() {
    const op = kmfOpState();
    const rid = kmfRidKey();
    const panel = $('#kmf-modify-panel');
    const open = !!op.modOpen && !!rid;
    if (panel) panel.classList.toggle('hidden', !open);
    const ridEl = $('#kmf-modify-rid');
    if (ridEl && rid) {
      const cur = currentKmfRidEntry();
      ridEl.textContent = `目标 RID：${rid}${cur && cur.alias ? ' · ' + cur.alias : ''}`;
    }
    kmfModifySyncForm();
    const box = $('#kmf-modify-result');
    if (!box) return;
    const m = op.mod;
    if (!m || !rid || String(m.rid) !== rid) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    box.classList.remove('hidden');
    const meta = kmfOpStateMeta(m.state);
    const actLabel = m.action === 'erase' ? '擦除密钥槽 (erase)' : '修改密钥 (modify)';
    const active = m.state === 'sending' || m.state === 'polling';
    const info = m.info;
    let body = `<div class="kmf-op-result-text">${esc(m.message || '')}${active && m.pollMax ? `（已轮询 ${m.attempts || 0}/${m.pollMax} 次）` : ''}</div>`;
    if (info && info.error && m.state !== 'succeeded') body += `<div class="kmf-op-result-text">FNE 返回：${esc(kmfErrDisplay(info))}</div>`;
    if (m.state === 'timeout' && info) body += `<div class="kmf-op-result-text">${esc(kmfTimeoutDetail(info))}</div>`;
    const sts = (info && info.modifyStatuses) || [];
    if (sts.length) {
      body += `<div class="table-wrap"><table class="table"><thead><tr><th>算法</th><th>KID</th><th>状态</th></tr></thead><tbody>` +
        sts.map(s => {
          const code = Number(s.status);
          const hasCode = s.status !== undefined && s.status !== null && s.status !== '' && Number.isFinite(code);
          const ok = hasCode && code === 0;
          const label = !hasCode ? '—' : `${kmfKmmStatusText(code)} (${kmfFmtHex(code)})`;
          return `<tr>
            <td class="mono">${esc(s.algId != null ? kmfAlgLabel(s.algId) : '—')}</td>
            <td class="mono">${esc(s.kid != null ? kmfKidLabel(s.kid) : '—')}</td>
            <td>${hasCode ? `<span class="badge ${ok ? 'good' : 'bad'}">${esc(label)}</span>` : '<span class="sub">—</span>'}</td>
          </tr>`;
        }).join('') + '</tbody></table></div>';
    }
    if (info && info.modifyErase && m.action !== 'erase') {
      body += '<div class="kmf-op-result-text">提示：FNE 记录的本次操作类型为 erase（擦除）。</div>';
    }
    box.innerHTML = `<div class="kmf-op-head"><strong>修改密钥结果</strong><span class="badge ${meta.cls}">${esc(meta.label)}</span><span class="hint">RID ${esc(String(m.rid))} · ${esc(actLabel)} · Keyset ${esc(String(m.keysetId))} · SLN ${esc(String(m.sln))} · KID ${esc(String(m.kid))}</span>${m.updatedAt ? `<span class="hint">更新于 ${esc(m.updatedAt)}</span>` : ''}</div>${body}`;
  }

  function kmfApplyModifyPoll(res, rid, action, summary) {
    const op = kmfOpState();
    const info = res.info || null;
    const label = action === 'erase' ? '擦除密钥槽' : '修改密钥';
    if (res.status === 'succeeded') {
      op.mod.state = 'succeeded';
      op.mod.message = `${label}完成（${summary}）。${info && info.modifyStatuses && info.modifyStatuses.length ? '电台已返回密钥状态。' : ''}`;
      toast(`RID ${rid} ${label}完成`, 'success');
    } else if (res.status === 'failed') {
      op.mod.state = 'failed';
      op.mod.message = `${label}失败：${(info && info.error) || '电台拒绝或未确认'}`;
      toast(`RID ${rid} ${label}失败`, 'error');
    } else if (res.status === 'timeout') {
      op.mod.state = 'timeout';
      op.mod.message = `已下发${label}指令，但 ${kmfOpPollTimeoutText()}内未收到电台最终结果（可能电台离线或未响应）。` + kmfTimeoutDetail(info);
      toast(`${label}等待超时`, 'error');
    } else if (res.status === 'unavailable') {
      op.mod.state = 'unavailable';
      op.mod.message = `指令已下发，但 FNE 未返回该 RID 的 KMM 命令状态记录（可能 FNE 版本不支持 command-status 或命令尚未登记）。请在“记录与日志”中确认${label}结果。`;
    } else if (res.status === 'mismatch') {
      op.mod.state = 'mismatch';
      op.mod.message = `FNE 最近一条 KMM 命令状态类型为 ${(info && info.type) || '未知'}，不是本次${label}（可能之后又下发了其他命令）。请在“记录与日志”中确认结果。`;
    } else {
      op.mod.state = 'error';
      op.mod.message = `已下发${label}，但读取命令状态失败：${res.error || '未知错误'}`;
      toast(`${label}状态读取失败`, 'error');
    }
    op.mod.attempts = res.attempts || op.mod.attempts;
    op.mod.info = info || op.mod.info || null;
    op.mod.updatedAt = kmfNowStr();
    renderKmfOpPanels();
  }

  function kmfReadIntField(sel, min, max, label) {
    const el = $(sel);
    if (!el) return { error: `${label} 输入框不存在` };
    const raw = String(el.value == null ? '' : el.value).trim();
    if (!/^\d+$/.test(raw)) return { error: `${label} 必须是整数（${min} - ${max}）` };
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < min || n > max) return { error: `${label} 取值范围为 ${min} - ${max}` };
    return { value: n };
  }

  async function kmfHandleModifySubmit(ev) {
    ev.preventDefault();
    const errEl = $('#kmf-modify-error');
    const fail = (msg) => { if (errEl) errEl.textContent = msg; };
    fail('');
    const op = kmfOpState();
    if (op.modBusy || kmfModifyInteractiveBusy('modify')) { fail('已有 KMM 指令正在执行，请等待完成'); return; }
    const rid = currentKmfRidNum();
    if (rid == null) { fail('请先选择目标 RID'); return; }
    const actEl = $('#kmf-modify-action');
    const action = actEl && actEl.value === 'erase' ? 'erase' : 'modify';
    const rk = kmfReadIntField('#kmf-modify-keyset', 1, 15, 'Keyset ID');
    if (rk.error) { fail(rk.error); return; }
    const rs = kmfReadIntField('#kmf-modify-sln', 0, 65535, 'SLN');
    if (rs.error) { fail(rs.error); return; }
    const rd = kmfReadIntField('#kmf-modify-kid', 0, 65535, 'KID');
    if (rd.error) { fail(rd.error); return; }
    const keyEl = $('#kmf-modify-key');
    let keyHex = '';
    if (action === 'modify') {
      const cleaned = (keyEl ? String(keyEl.value || '') : '').replace(/\s+/g, '');
      if (!cleaned) { fail('请输入 64 个十六进制字符的 AES-256 密钥'); return; }
      if (!/^[0-9a-fA-F]+$/.test(cleaned)) { fail('密钥只能包含十六进制字符（0-9、A-F）'); return; }
      if (cleaned.length !== 64) { fail(`密钥必须为 64 个十六进制字符（当前 ${cleaned.length} 个，AES-256）`); return; }
      keyHex = cleaned.toLowerCase();
    }
    const summary = `Keyset ID ${rk.value} · SLN ${rs.value} · KID ${rd.value}`;
    const ok = await confirmDialog(
      action === 'erase' ? '擦除电台密钥槽' : '修改电台密钥',
      action === 'erase'
        ? `将向 RID ${rid} 下发 KMM Modify Key（erase），清除该电台内指定的单个密钥槽（${summary}）。该密钥被清除后电台将无法再用它解密，确定继续吗？`
        : `将向 RID ${rid} 下发 KMM Modify Key（modify），把新的 AES-256 密钥写入 ${summary}。密钥只随本次请求发送给 FNE，不会回显或记录。确定继续吗？`,
      action === 'erase' ? '确认擦除' : '确认修改');
    if (!ok) return;
    if (currentKmfRidNum() !== rid) return;
    const token = ++op.modToken;
    const body = action === 'erase'
      ? { rid, action: 'erase', keysetId: rk.value, sln: rs.value, kid: rd.value }
      : { rid, action: 'modify', keysetId: rk.value, sln: rs.value, kid: rd.value, key: keyHex, algId: 132 };
    keyHex = '';
    if (keyEl) keyEl.value = ''; // 密钥不留在 DOM 中
    fail('');
    op.modBusy = true;
    op.mod = {
      rid, state: 'sending', action, keysetId: rk.value, sln: rs.value, kid: rd.value,
      message: `正在向 RID ${rid} 下发${action === 'erase' ? '擦除密钥槽' : '修改密钥'}（${summary}）指令…`,
      info: null, attempts: 0, pollMax: KMF_CMD_POLL_MAX, updatedAt: kmfNowStr(),
    };
    renderKmfOpPanels();
    const label = action === 'erase' ? '擦除密钥槽' : '修改密钥';
    try {
      const d = await api('/api/kmf/modify-key', { method: 'POST', body });
      if (body.key) body.key = ''; // 请求已发出，立即丢弃内存中的密钥副本
      if (kmfOpStale('modify', rid, token)) return;
      op.mod.state = 'polling';
      op.mod.message = `${label}指令已下发，等待电台响应…`;
      op.mod.updatedAt = kmfNowStr();
      adoptKmfOpPayload(d);
      toast(`已向 RID ${rid} 下发${label}指令`, 'success');
      const res = await kmfPollCommandStatus('modify', rid, token, tick => {
        op.mod.attempts = tick.attempts;
        if (tick.info) op.mod.info = tick.info;
        op.mod.updatedAt = kmfNowStr();
        renderKmfOpPanels();
      });
      if (res.status === 'stale' || kmfOpStale('modify', rid, token)) return;
      op.modBusy = false;
      kmfApplyModifyPoll(res, rid, action, summary);
    } catch (e) {
      if (kmfOpStale('modify', rid, token)) return;
      op.modBusy = false;
      const msg = (e && e.message) || '未知错误';
      op.mod = { rid, state: 'error', action, keysetId: rk.value, sln: rs.value, kid: rd.value, message: `${label}失败：${msg}`, info: null, attempts: 0, updatedAt: kmfNowStr() };
      renderKmfOpPanels();
      toast(`${label}失败：${msg}`, 'error');
    }
  }

  // ---- 清除全部密钥（Zeroize） ----
  function renderKmfZeroizePanel() {
    const op = kmfOpState();
    const box = $('#kmf-zeroize-result');
    if (!box) return;
    const z = op.zero;
    const rid = kmfRidKey();
    if (!z || !rid || String(z.rid) !== rid) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    box.classList.remove('hidden');
    const meta = kmfOpStateMeta(z.state);
    const active = z.state === 'sending' || z.state === 'polling';
    const info = z.info;
    let body = `<div class="kmf-op-result-text">${esc(z.message || '')}${active && z.pollMax ? `（已轮询 ${z.attempts || 0}/${z.pollMax} 次）` : ''}</div>`;
    if (info && info.error && z.state !== 'succeeded') body += `<div class="kmf-op-result-text">FNE 返回：${esc(kmfErrDisplay(info))}</div>`;
    if (z.state === 'timeout' && info) body += `<div class="kmf-op-result-text">${esc(kmfTimeoutDetail(info))}</div>`;
    box.innerHTML = `<div class="kmf-op-head"><strong>清除全部密钥（Zeroize）结果</strong><span class="badge ${meta.cls}">${esc(meta.label)}</span><span class="hint">RID ${esc(String(z.rid))}</span>${z.updatedAt ? `<span class="hint">更新于 ${esc(z.updatedAt)}</span>` : ''}</div>${body}`;
  }

  function kmfApplyZeroizePoll(res, rid) {
    const op = kmfOpState();
    const info = res.info || null;
    if (res.status === 'succeeded') {
      op.zero.state = 'succeeded';
      op.zero.message = '电台已确认清除全部密钥（Zeroize 完成）。';
      if (info && info.zeroizeOk === false) op.zero.message += '（注意：FNE 状态为成功但未置位 zeroizeOk，请在日志中复核。）';
      toast(`RID ${rid} 已清除全部密钥`, 'success');
    } else if (res.status === 'failed') {
      op.zero.state = 'failed';
      op.zero.message = '清除全部密钥失败：' + ((info && info.error) || '电台拒绝或未确认');
      toast(`RID ${rid} 清除全部密钥失败`, 'error');
    } else if (res.status === 'timeout') {
      op.zero.state = 'timeout';
      op.zero.message = `已下发 Zeroize 指令，但 ${kmfOpPollTimeoutText()}内未收到电台最终结果（可能电台离线或未响应）。` + kmfTimeoutDetail(info);
      toast('清除全部密钥等待超时', 'error');
    } else if (res.status === 'unavailable') {
      op.zero.state = 'unavailable';
      op.zero.message = 'Zeroize 指令已下发，但 FNE 未返回该 RID 的 KMM 命令状态记录（可能 FNE 版本不支持 command-status 或命令尚未登记）。请在“记录与日志”中确认结果。';
    } else if (res.status === 'mismatch') {
      op.zero.state = 'mismatch';
      op.zero.message = `FNE 最近一条 KMM 命令状态类型为 ${(info && info.type) || '未知'}，不是本次 Zeroize（可能之后又下发了其他命令）。请在“记录与日志”中确认结果。`;
    } else {
      op.zero.state = 'error';
      op.zero.message = '已下发 Zeroize，但读取命令状态失败：' + (res.error || '未知错误');
      toast('Zeroize 状态读取失败', 'error');
    }
    op.zero.attempts = res.attempts || op.zero.attempts;
    op.zero.info = info || op.zero.info || null;
    op.zero.updatedAt = kmfNowStr();
    renderKmfOpPanels();
  }

  function kmfOpenZeroizeModal() {
    const rid = currentKmfRidNum();
    if (rid == null) { toast('请选择目标 RID', 'error'); return; }
    const op = kmfOpState();
    if (op.zeroBusy || op.modBusy) return;
    const inv = op.inv;
    if (inv && String(inv.rid) === String(rid) && (inv.state === 'requesting' || inv.state === 'polling')) return;
    op.zeroModalRid = rid;
    const cur = currentKmfRidEntry();
    const ipInfo = normIpInfo(cur || {});
    const alias = cur && cur.alias ? `（${cur.alias}）` : '';
    const textEl = $('#kmf-zeroize-text');
    if (textEl) textEl.textContent = `目标电台：RID ${rid}${alias} · IP ${ipInfo.ip || '未分配'}。点击“确认清除全部密钥”后，将立即向 FNE 下发 KMM Zeroize 指令，擦除该电台内全部密钥。`;
    const ack = $('#kmf-zeroize-ack');
    if (ack) ack.checked = false;
    const okBtn = $('#kmf-zeroize-confirm');
    if (okBtn) { okBtn.disabled = true; okBtn.textContent = '确认清除全部密钥'; }
    const modal = $('#kmf-zeroize-modal');
    if (modal) modal.classList.remove('hidden');
  }

  function kmfCloseZeroizeModal() {
    const modal = $('#kmf-zeroize-modal');
    if (modal) modal.classList.add('hidden');
    if (state.kmfOp) state.kmfOp.zeroModalRid = null;
  }

  async function kmfHandleZeroizeConfirm() {
    const ack = $('#kmf-zeroize-ack');
    const op = kmfOpState();
    if (!ack || !ack.checked || op.zeroBusy || op.modBusy) return;
    const rid = currentKmfRidNum();
    if (rid == null) { kmfCloseZeroizeModal(); return; }
    if (op.zeroModalRid != null && Number(op.zeroModalRid) !== rid) { kmfCloseZeroizeModal(); return; }
    const token = ++op.zeroToken;
    op.zeroBusy = true;
    kmfCloseZeroizeModal();
    op.zero = {
      rid, state: 'sending', message: `正在向 RID ${rid} 下发清除全部密钥（Zeroize）指令…`,
      info: null, attempts: 0, pollMax: KMF_CMD_POLL_MAX, updatedAt: kmfNowStr(),
    };
    renderKmfOpPanels();
    try {
      const d = await api('/api/kmf/zeroize', { method: 'POST', body: { rid, confirm: true } });
      if (kmfOpStale('zeroize', rid, token)) return;
      op.zero.state = 'polling';
      op.zero.message = 'Zeroize 指令已下发，等待电台响应…';
      op.zero.updatedAt = kmfNowStr();
      adoptKmfOpPayload(d);
      toast(`已向 RID ${rid} 下发清除全部密钥（Zeroize）指令`, 'success');
      const res = await kmfPollCommandStatus('zeroize', rid, token, tick => {
        op.zero.attempts = tick.attempts;
        if (tick.info) op.zero.info = tick.info;
        op.zero.updatedAt = kmfNowStr();
        renderKmfOpPanels();
      });
      if (res.status === 'stale' || kmfOpStale('zeroize', rid, token)) return;
      op.zeroBusy = false;
      kmfApplyZeroizePoll(res, rid);
    } catch (e) {
      if (kmfOpStale('zeroize', rid, token)) return;
      op.zeroBusy = false;
      const msg = (e && e.message) || '未知错误';
      op.zero = { rid, state: 'error', message: '清除全部密钥失败：' + msg, info: null, attempts: 0, updatedAt: kmfNowStr() };
      renderKmfOpPanels();
      toast('清除全部密钥失败：' + msg, 'error');
    }
  }

  // RID 选择变化或 setKmfData 刷新后调用：切换目标 RID 时中止旧轮询并清空旧状态/密钥输入
  function syncKmfOpRid() {
    const op = kmfOpState();
    const rid = kmfRidKey();
    if (op.rid === rid) return;
    op.rid = rid;
    op.inv = null;
    op.invToken++;
    op.mod = null;
    op.modOpen = false;
    op.modBusy = false;
    op.modToken++;
    op.zero = null;
    op.zeroBusy = false;
    op.zeroToken++;
    const keyEl = $('#kmf-modify-key');
    if (keyEl) keyEl.value = '';
    const errEl = $('#kmf-modify-error');
    if (errEl) errEl.textContent = '';
    const ksEl = $('#kmf-modify-keyset');
    const activeKs = kmfActiveKeysetForRid(currentKmfRidNum());
    if (ksEl && activeKs) ksEl.value = String(activeKs);
    kmfCloseZeroizeModal();
  }

  function renderKmfOpPanels() {
    if (!$('#kmf-inventory-btn')) return;
    const op = kmfOpState();
    const rid = kmfRidKey();
    const hasRid = !!rid;
    const invActive = !!(op.inv && String(op.inv.rid) === rid && (op.inv.state === 'requesting' || op.inv.state === 'polling'));
    const anyBusy = invActive || !!op.modBusy || !!op.zeroBusy;
    const invBtn = $('#kmf-inventory-btn');
    if (invBtn) {
      invBtn.disabled = !hasRid || anyBusy;
      invBtn.textContent = invActive ? '查询中…' : '查询密钥清单';
    }
    const modToggle = $('#kmf-modify-toggle');
    if (modToggle) {
      modToggle.disabled = !hasRid || invActive || !!op.zeroBusy;
      modToggle.textContent = op.modOpen ? '收起修改密钥' : '修改密钥';
    }
    const zeroBtn = $('#kmf-zeroize-btn');
    if (zeroBtn) {
      zeroBtn.disabled = !hasRid || anyBusy;
      zeroBtn.textContent = op.zeroBusy ? '下发中…' : '清除全部密钥（Zeroize）';
    }
    renderKmfInventoryPanel();
    renderKmfModifyPanel();
    renderKmfZeroizePanel();
  }

  const KMF_SCHEDULE_KEY = 'kmfScheduleDraft';
  function scheduleDraftFrom(sch) {
    const s = sch || {};
    return {
      enabled: !!s.enabled,
      intervalMinutes: s.intervalMinutes || 1440,
      targetRids: (s.targetRids || []).join(', '),
      keysetId: s.keysetId || 1,
      sln: s.sln || 1,
      kid: s.kid || 50,
      namePrefix: s.namePrefix || 'AUTO TEK',
      onlyWhenOnline: s.onlyWhenOnline !== false,
      ensureAllowedKid: s.ensureAllowedKid !== false,
    };
  }

  function renderKmfSchedule(d) {
    const sch = (d && d.schedule) || {};
    const el = $('#kmf-schedule-panel');
    if (!el) return;
    if (!el.dataset.bound) {
      el.dataset.bound = '1';
      const sync = () => { state.kmfScheduleDraft = readScheduleDraft(); };
      ['#sched-enabled', '#sched-interval', '#sched-rids', '#sched-keyset', '#sched-sln', '#sched-kid', '#sched-prefix', '#sched-only-online', '#sched-ensure-kid'].forEach(sel => {
        const n = $(sel); if (n) { n.addEventListener('change', sync); n.addEventListener('input', sync); }
      });
    }
    if (!state.kmfScheduleDraft) state.kmfScheduleDraft = scheduleDraftFrom(sch);
    const dr = state.kmfScheduleDraft;
    const setVal = (id, v) => { const n = $(id); if (n && document.activeElement !== n) n.value = v; };
    setVal('#sched-interval', dr.intervalMinutes);
    setVal('#sched-rids', dr.targetRids);
    setVal('#sched-keyset', dr.keysetId);
    setVal('#sched-sln', dr.sln);
    setVal('#sched-kid', dr.kid);
    setVal('#sched-prefix', dr.namePrefix);
    const en = $('#sched-enabled'); if (en && document.activeElement !== en) en.checked = !!dr.enabled;
    const oo = $('#sched-only-online'); if (oo && document.activeElement !== oo) oo.checked = !!dr.onlyWhenOnline;
    const ek = $('#sched-ensure-kid'); if (ek && document.activeElement !== ek) ek.checked = !!dr.ensureAllowedKid;
    const stateEl = $('#sched-status');
    if (stateEl) {
      const running = !!sch.running;
      const lastCls = sch.lastStatus === 'succeeded' ? 'good' : (sch.lastStatus === 'failed' ? 'bad' : (running ? 'warn' : 'mute'));
      const lastLabel = running ? '执行中' : ({ succeeded: '成功', failed: '失败', idle: '未执行', skipped: '已跳过' }[sch.lastStatus] || sch.lastStatus || '未执行');
      stateEl.innerHTML = `<span class="badge ${lastCls}">${esc(lastLabel)}</span>
        <span class="hint">下次执行：${sch.enabled && sch.nextRunAt ? esc(fmtKmfTime(sch.nextRunAt * 1000)) : (sch.enabled ? '保存后计算' : '未启用')}</span>
        ${sch.lastRunAt ? `<span class="hint">上次执行：${esc(fmtKmfTime(sch.lastRunAt))}</span>` : ''}
        ${sch.lastMessage ? `<span class="hint" title="${esc(sch.lastMessage)}">${esc(sch.lastMessage)}</span>` : ''}`;
    }
    const hist = $('#kmf-schedule-history');
    if (hist) {
      const rows = sch.history || [];
      if (!rows.length) hist.innerHTML = '<tr><td colspan="7" class="empty">暂无执行记录</td></tr>';
      else hist.innerHTML = rows.map(h => {
        const cls = h.status === 'succeeded' ? 'good' : 'bad';
        const keys = h.key ? `KID ${h.key.kId} · SLN ${h.key.sln}` : '—';
        return `<tr>
          <td class="mono">${esc(fmtKmfTime(h.startedAt))}</td>
          <td>${esc(h.trigger === 'manual' ? '手动' : '定时')}</td>
          <td><span class="badge ${cls}">${esc(h.status === 'succeeded' ? '成功' : '失败')}</span></td>
          <td class="mono">${esc(keys)}</td>
          <td>${esc((h.items || []).map(x => `RID ${x.rid}:${x.status}${x.message ? ' ' + x.message : ''}`).join('；') || '—')}</td>
          <td class="mono">${esc(fmtKmfTime(h.finishedAt))}</td>
          <td>${esc(h.message || '')}</td>
        </tr>`;
      }).join('');
    }
    const runBtn = $('#sched-run-now');
    if (runBtn) runBtn.disabled = !!sch.running;
  }

  function renderKmfLogs(d) {
    const box = $('#kmf-log');
    const lines = (d && d.logs) || [];
    if (!box) return;
    if (!lines.length) {
      box.innerHTML = '<div class="hint">该时间范围内暂无 KMF / OTAR 日志</div>';
      return;
    }
    box.innerHTML = lines.map(l => `<div class="ln">${esc(l)}</div>`).join('');
    box.scrollTop = box.scrollHeight;
  }

  function renderKmf() {
    const d = state.kmf ? state.kmf.payload : null;
    renderKmfKpis(d);
    renderKmfConfig();
    renderKmfContainer(d);
    renderKmfKeys(d);
    renderKmfRids(d);
    renderKmfKeysets(d);
    renderKmfOps(d);
    renderKmfLogs(d);
    renderKmfPreflight(d);
    renderKmfSchedule(d);
    renderKmfOpPanels();
    $('#kmf-updated').textContent = d && d.state && d.state.updated ? `状态更新于 ${d.state.updated}` : '';
    updateKmfButtons();
  }

  function setKmfData(d) {
    const current = kmfConfigCurrent(d && d.state);
    state.kmf = { payload: d, current, draft: Object.assign({}, current) };
    if (d && d.schedule && d.schedule.history && d.schedule.history.length && !state.kmfScheduleDraft) {
      state.kmfScheduleDraft = scheduleDraftFrom(d.schedule);
    }
  }

  async function loadKmf(quiet) {
    try {
      const q = [];
      if (!quiet) q.push('refresh=1');
      if (state.kmfLogMinutes) q.push('logMinutes=' + encodeURIComponent(String(state.kmfLogMinutes)));
      const d = await api('/api/kmf' + (q.length ? '?' + q.join('&') : ''));
      setKmfData(d);
      if (state.page === 'kmf') renderKmf();
    } catch (e) {
      if (quiet) return;
      state.kmf = null;
      if (state.page === 'kmf') renderKmf();
      toast('读取 KMF 状态失败：' + e.message, 'error');
    }
  }

  const kmfTipsEl = $('#kmf-tips');
  if (kmfTipsEl) {
    kmfTipsEl.innerHTML = `<ul>
      <li><strong>电台 OTAR Profile：</strong>Individual ASTRO OTAR Radio ID 填写电台自身 RID；Response Kind 选择 Immediate（FNE 不响应 DELAYED / NONE 请求）。</li>
      <li><strong>UKEK：</strong>电台需已注入并引用与容器一致的 AES-256 UKEK（RSI、Keyset ID、SLN、KID 与本页 UKEK 元数据一致）。</li>
      <li><strong>RID ACL：</strong>发起 OTAR 的电台需在 <a href="#/acl" class="link">RID ACL</a> 中启用，并允许请求密钥 / 重密钥（CanRequestKeys / CanRekey）及对应 KID。</li>
      <li><strong>触发测试：</strong>在电台菜单执行 OTAR Rekey Request，关注下方操作记录与日志摘要中的 HELLO / WARM_START_CMD / REKEY_CMD / CHANGEOVER_CMD 交互；成功后控制台 codeplug 需改用新 KID。</li>
      <li><strong>密钥容器热加载：</strong>替换 .ekc 文件后点击“重新加载密钥容器”，无需重启 FNE；修改 KMF 开关或 RSI 需保存并重启。</li>
    </ul>`;
  }

  $('#kmf-config-grid').addEventListener('change', (ev) => {
    if (!state.kmf) return;
    const tgl = ev.target.closest('.kmf-toggle');
    if (tgl) {
      state.kmf.draft[tgl.dataset.key] = tgl.checked;
      renderKmfConfig();
      updateKmfButtons();
      return;
    }
    const num = ev.target.closest('.kmf-int');
    if (num) {
      state.kmf.draft[num.dataset.key] = num.value;
      updateKmfButtons();
    }
  });

  $('#kmf-config-grid').addEventListener('input', (ev) => {
    if (!state.kmf) return;
    const num = ev.target.closest('.kmf-int');
    if (!num) return;
    state.kmf.draft[num.dataset.key] = num.value;
    updateKmfButtons();
  });

  $('#kmf-reset-btn').addEventListener('click', () => {
    if (!state.kmf) return;
    state.kmf.draft = Object.assign({}, state.kmf.current);
    renderKmfConfig();
    updateKmfButtons();
  });

  $('#kmf-refresh-btn').addEventListener('click', async () => {
    if (state.kmfBusy) return;
    state.kmfBusy = true;
    renderKmfConfig();
    updateKmfButtons();
    try {
      const d = await api('/api/kmf/refresh', { method: 'POST', body: {} });
      state.kmfBusy = false;
      setKmfData(d);
      renderKmf();
      toast('已刷新 KMF 状态', 'success');
    } catch (e) {
      state.kmfBusy = false;
      renderKmfConfig();
      updateKmfButtons();
      toast('刷新 KMF 状态失败：' + e.message, 'error');
    }
  });

  $('#kmf-reload-btn').addEventListener('click', async () => {
    if (state.kmfBusy) return;
    const ok = await confirmDialog('重新加载密钥容器',
      'FNE 将立即重新读取 key_container.ekc 中的 TEK / UKEK 密钥表，不会重启 FNE；进行中的 OTAR 流程可能受影响。确定继续吗？',
      '重新加载');
    if (!ok) return;
    state.kmfBusy = true;
    renderKmfConfig();
    updateKmfButtons();
    try {
      const d = await api('/api/kmf/reload', { method: 'POST', body: {} });
      state.kmfBusy = false;
      setKmfData(d);
      renderKmf();
      toast('已重新加载密钥容器', 'success');
    } catch (e) {
      state.kmfBusy = false;
      renderKmfConfig();
      updateKmfButtons();
      toast('重新加载密钥容器失败：' + e.message, 'error');
    }
  });

  $('#kmf-save-btn').addEventListener('click', async () => {
    if (!state.kmf || state.kmfBusy) return;
    const res = kmfDraftChanges();
    if (res.invalid) {
      toast(res.invalid, 'error');
      return;
    }
    const keys = Object.keys(res.changes);
    if (!keys.length) return;
    const ok = await confirmDialog('保存 KMF 配置',
      `确定写入 /etc/dvm/fne.yml 并重启 FNE（dvmfne.service）吗？将应用 ${keys.length} 项更改：${keys.join('、')}`,
      '保存并重启');
    if (!ok) return;
    state.kmfBusy = true;
    renderKmfConfig();
    updateKmfButtons();
    try {
      const d = await api('/api/kmf/config', { method: 'POST', body: { changes: res.changes } });
      state.kmfBusy = false;
      setKmfData(d);
      renderKmf();
      const n = (d.changed && d.changed.length) || keys.length;
      toast(`已保存 ${n} 项 KMF 配置更改${d.restarted ? '并重启 FNE' : ''}`, 'success');
    } catch (e) {
      state.kmfBusy = false;
      renderKmfConfig();
      updateKmfButtons();
      toast('保存 KMF 配置失败：' + e.message, 'error');
    }
  });

  // 密钥编辑 / 下载 / 删除
  function kmfFindKey(type, kId, rsiId) {
    const d = state.kmf && state.kmf.payload;
    const c = d && d.state && d.state.container;
    if (!c) return null;
    const list = type === 'tek' ? (c.teks || []) : type === 'ukek' ? (c.ukeks || []) : (c.llas || []);
    return list.find(k => Number(k.kId) === Number(kId) && (type === 'tek' || Number(k.rsiId || 0) === Number(rsiId || 0))) || null;
  }

  function randomKeyHex(bytes) {
    const arr = new Uint8Array(bytes || 32);
    crypto.getRandomValues(arr);
    return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
  }

  const KMF_KEY_TEMPLATES = {
    tek: {
      label: 'TEK',
      name: 'OTAR TEK',
      keysetId: 1,
      sln: 1,
      algId: 132,
      kid: 50,
      bytes: 32,
      slnMin: 1, slnMax: 61439,
      algLabel: 'AES-256 (132)',
      info: '<strong>TEK（语音/数据流量密钥）模板</strong><br>用于下发给电台加密通话。FNE 当前仅支持 <code>AES-256 (132)</code>，密钥长度必须是 <code>32 字节 / 64 个十六进制字符</code>。<br>Keyset ID 取 <code>1 - 255</code>（当前 OTAR 只会自动写入 1 或 2 两个活动 keyset，由 FNE 根据当前 keyset 自动选择写入另一侧）；SLN 取 <code>1 - 61439</code>；KID 取 <code>1 - 65535</code>。KID 必须与电台 CPS 中频道/CKR 引用的 Key ID 一致，且 RID ACL 的 allowedKIds 需包含该 KID（或留空表示全部 TEK）。',
    },
    ukek: {
      label: 'UKEK',
      name: 'APX7000 UKEK',
      keysetId: 255,
      sln: 61440,
      algId: 132,
      kid: 62440,
      bytes: 32,
      slnMin: 61440, slnMax: 65535,
      algLabel: 'AES-256 (132)',
      info: '<strong>UKEK（OTAR 密钥加密密钥）模板</strong><br>用于 Warm Start / Rekey 过程中加密临时 TEK，电台 CPS 必须预置同一把 UKEK（RSI、Keyset ID、SLN、KID、算法一致）。FNE 要求 <code>AES-256 (132)</code>、<code>32 字节 / 64 个十六进制字符</code>。<br>KEK/UKEK 的 SLN 应位于 <code>61440 - 65535</code>（当前设备使用 Keyset <code>255</code>、SLN <code>61440</code>、KID <code>62440</code>）；RSI 填目标电台 RSI；RSI 0 会作为所有 RSI 的默认 UKEK（FNE 先精确匹配 RSI，再回退 RSI 0）。',
    },
    lla: {
      label: 'LLA',
      name: 'LLA Auth Key',
      keysetId: 255,
      sln: 61440,
      algId: 133,
      kid: 1,
      bytes: 16,
      slnMin: 61440, slnMax: 65535,
      algLabel: 'AES-128 (133)',
      info: '<strong>LLA（Link Layer Authentication 认证密钥）模板</strong><br>用于电台链路层认证（FNE 在 LLA 流程中按 AES-128、16 字节使用该密钥）。算法必须是 <code>AES-128 (133)</code>，密钥长度 <code>16 字节 / 32 个十六进制字符</code>。<br>SLN 应位于 <code>61440 - 65535</code>，Keyset ID 取 <code>1 - 255</code>（建议 255 以与 KEK 一致，但请以电台 CPS 的 LLA 配置为准）；RSI 填目标电台 RSI（RSI 0 为默认 LLA 密钥）。注意：LLA 的 Keyset/SLN 默认值仅在 FNE 侧校验流程中使用，最终仍需与电台 CPS 的 LLA 配置匹配。',
    },
  };

  function openKeyModal(type, key) {
    const meta = kmfKeyType(type);
    const tpl = KMF_KEY_TEMPLATES[type] || KMF_KEY_TEMPLATES.tek;
    const editing = !!key;
    state.kmfKeyEditing = editing
      ? { type, editing: true, originalKId: Number(key.kId || 0), originalRsiId: Number(key.rsiId || 0) }
      : { type, editing: false };
    const useTemplate = !editing;
    $('#key-modal-title').textContent = editing ? `编辑 ${meta.label}` : `新增 ${meta.label}（${tpl.label} 模板）`;
    $('#k-type').value = type;
    $('#k-name').value = key ? (key.name || '') : tpl.name;
    $('#k-keyset').value = key && key.keysetId != null ? key.keysetId : tpl.keysetId;
    $('#k-sln').value = key && key.sln != null ? key.sln : tpl.sln;
    $('#k-sln').min = '0';
    $('#k-sln').max = '65535';
    $('#k-alg').value = key && key.algId != null ? key.algId : tpl.algId;
    $('#k-kid').value = key && key.kId != null ? key.kId : tpl.kid;
    $('#k-rsi').value = key && key.rsiId != null ? key.rsiId : '';
    $('#k-rsi-row').style.display = type === 'tek' ? 'none' : '';
    $('#k-key').value = editing ? '' : randomKeyHex(tpl.bytes);
    $('#k-key').type = editing ? 'password' : 'text';
    $('#k-key-toggle').textContent = editing ? '显示' : '隐藏';
    $('#k-key-label').textContent = `密钥值（十六进制，${tpl.algLabel} 为 ${tpl.bytes * 2} 个字符）`;
    $('#k-key-hint').textContent = editing
      ? `留空表示保持现有密钥值；填写则用新值替换（${tpl.label} 必须为 ${tpl.bytes} 字节 / ${tpl.bytes * 2} 个十六进制字符）。密钥只写入加密容器，不会写入日志或状态文件。`
      : `已按 ${tpl.label} 模板生成随机 ${tpl.algLabel} 密钥（${tpl.bytes} 字节 / ${tpl.bytes * 2} 个十六进制字符，可点击“随机生成”重新生成，或粘贴现有密钥）。密钥只写入加密容器，不会写入日志或状态文件。`;
    const info = $('#k-template-info');
    if (info) info.innerHTML = tpl.info;
    $('#key-form-error').textContent = '';
    $('#key-modal').classList.remove('hidden');
    setTimeout(() => { const el = $('#k-name'); if (el) el.focus(); }, 30);
  }

  function closeKeyModal() {
    $('#key-modal').classList.add('hidden');
    state.kmfKeyEditing = null;
  }

  $('#kmf-key-add-tek').addEventListener('click', () => openKeyModal('tek', null));
  $('#kmf-key-add-ukek').addEventListener('click', () => openKeyModal('ukek', null));
  $('#kmf-key-add-lla').addEventListener('click', () => openKeyModal('lla', null));
  $('#key-modal-close').addEventListener('click', closeKeyModal);
  $('#key-modal-cancel').addEventListener('click', closeKeyModal);
  $('#key-modal').addEventListener('mousedown', (ev) => { if (ev.target === $('#key-modal')) closeKeyModal(); });
  $('#k-key-toggle').addEventListener('click', () => {
    const el = $('#k-key');
    const show = el.type === 'password';
    el.type = show ? 'text' : 'password';
    $('#k-key-toggle').textContent = show ? '隐藏' : '显示';
  });
  $('#k-key-random').addEventListener('click', () => {
    const el = $('#k-key');
    const editing = state.kmfKeyEditing;
    const tpl = KMF_KEY_TEMPLATES[editing && editing.type] || KMF_KEY_TEMPLATES.tek;
    el.value = randomKeyHex(tpl.bytes);
    el.type = 'text';
    $('#k-key-toggle').textContent = '隐藏';
  });

  $('#key-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const editing = state.kmfKeyEditing;
    if (!editing) return;
    const type = editing.type;
    const name = $('#k-name').value.trim();
    const keysetId = Number($('#k-keyset').value);
    const sln = Number($('#k-sln').value);
    const algId = Number($('#k-alg').value);
    const kId = Number($('#k-kid').value);
    const rsiId = type === 'tek' ? 0 : Number($('#k-rsi').value);
    const keyHex = $('#k-key').value.trim();
    const fail = (msg) => { $('#key-form-error').textContent = msg; };
    const tpl = KMF_KEY_TEMPLATES[type] || KMF_KEY_TEMPLATES.tek;
    if (!name) return fail('请输入名称');
    if (!Number.isInteger(keysetId) || keysetId < 1 || keysetId > 255) return fail('Keyset ID 取值 1 - 255');
    if (!Number.isInteger(sln) || sln < 0 || sln > 65535) return fail('SLN 取值 0 - 65535');
    if (!Number.isInteger(algId) || algId < 0 || algId > 255) return fail('算法 ID 取值 0 - 255');
    if (algId !== tpl.algId) return fail(`${tpl.label} 必须使用 ${tpl.algLabel}`);
    if (!Number.isInteger(kId) || kId < 1 || kId > 65535) return fail('Key ID 取值 1 - 65535');
    if (type !== 'tek' && (!Number.isInteger(rsiId) || rsiId < 1 || rsiId > 16777215)) return fail('RSI 取值 1 - 16777215');
    if (!editing.editing && !keyHex) return fail('新增密钥时必须填写密钥值');
    if (keyHex && !/^[0-9A-Fa-f\s:_-]+$/.test(keyHex)) return fail('密钥必须是十六进制字符串');
    const cleanHex = keyHex.replace(/[\s:_-]/g, '');
    if (cleanHex && cleanHex.length !== tpl.bytes * 2) return fail(`${tpl.label} 密钥必须为 ${tpl.bytes} 字节（${tpl.bytes * 2} 个十六进制字符）`);
    const body = {
      key: { type, name, keysetId, sln, algId, kId, rsiId, key: keyHex },
    };
    if (editing.editing) {
      body.original = { kId: editing.originalKId, rsiId: editing.originalRsiId };
    }
    const btn = $('#key-save-btn');
    btn.disabled = true;
    fail('');
    try {
      const d = await api('/api/kmf/keys', { method: 'POST', body });
      setKmfData(d);
      renderKmf();
      closeKeyModal();
      toast(editing.editing ? '密钥已更新并热加载' : '密钥已添加并热加载', 'success');
    } catch (e) {
      fail(e.message);
    } finally {
      btn.disabled = false;
    }
  });

  function safeKmfDownloadName(name) {
    const fallback = 'kmf-export.ekc';
    if (typeof name !== 'string') return fallback;
    const cleaned = name.replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '_').replace(/^\.+/, '').trim();
    return cleaned || fallback;
  }

  function downloadKmfContainer(c) {
    if (!c || !c.data) throw new Error('服务器没有返回密钥容器');
    const bin = atob(c.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes], { type: 'application/octet-stream' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = safeKmfDownloadName(c.filename);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  }

  $('#kmf-export-all').addEventListener('click', async () => {
    const ok = await confirmDialog('导出全部密钥',
      '将把密钥容器中的全部 TEK / UKEK / LLA 导出为 KFDtool 1.0 容器（.ekc，使用当前密钥容器密码加密）。请妥善保管下载文件。',
      '导出全部');
    if (!ok) return;
    try {
      const d = await api('/api/kmf/export', { method: 'POST', body: { all: true } });
      downloadKmfContainer(d && d.container);
      toast(`已导出 ${((d.container && d.container.count) || 0)} 个密钥（1.0 容器）`, 'success');
    } catch (e) {
      toast('导出密钥失败：' + e.message, 'error');
    }
  });

  $('#kmf-keys-tbody').addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-kmf-action]');
    if (!btn) return;
    const action = btn.dataset.kmfAction;
    const type = btn.dataset.type;
    const kId = Number(btn.dataset.kid || 0);
    const rsiId = Number(btn.dataset.rsi || 0);
    const key = kmfFindKey(type, kId, rsiId);
    const meta = kmfKeyType(type);
    if (action === 'edit') {
      if (key) openKeyModal(type, key);
      return;
    }
    if (action === 'delete') {
      const ok = await confirmDialog(`删除 ${meta.label}`,
        `确定从密钥容器中删除 ${meta.label} ${kmfKidLabel(kId)}${rsiId ? `（RSI ${rsiId}）` : ''}？此操作会重新加密容器并热加载 FNE。`,
        '删除');
      if (!ok) return;
      try {
        const d = await api('/api/kmf/keys/delete', { method: 'POST', body: { type, kId, rsiId } });
        setKmfData(d);
        renderKmf();
        toast('密钥已删除并热加载', 'success');
      } catch (e) {
        toast('删除密钥失败：' + e.message, 'error');
      }
      return;
    }
    if (action === 'export') {
      const ok = await confirmDialog('下载密钥容器',
        `将以 KFDtool 1.0 容器（.ekc，使用当前密钥容器密码加密）下载 ${meta.label} ${kmfKidLabel(kId)}${rsiId ? `（RSI ${rsiId}）` : ''}。请妥善保管下载文件。`,
        '确认下载');
      if (!ok) return;
      try {
        const d = await api('/api/kmf/export', { method: 'POST', body: { type, kId, rsiId } });
        downloadKmfContainer(d && d.container);
        toast('密钥容器已下载（1.0 格式）', 'success');
      } catch (e) {
        toast('下载密钥失败：' + e.message, 'error');
      }
    }
  });

  // RID 密钥策略 / 远程下发 / Keyset
  $('#kmf-rid-select').addEventListener('change', (ev) => {
    state.kmfRid = ev.target.value || null;
    renderKmfRids(state.kmf && state.kmf.payload);
    renderKmfPreflight(state.kmf && state.kmf.payload);
    renderKmfOpPanels();
  });

  async function refreshKmfRids() {
    try {
      const d = await api('/api/kmf/refresh', { method: 'POST', body: {} });
      setKmfData(d);
      if (state.page === 'kmf') renderKmf();
      toast('已刷新 RID 密钥策略', 'success');
    } catch (e) {
      toast('刷新 RID 失败：' + e.message, 'error');
    }
  }
  $('#kmf-rid-policy-refresh').addEventListener('click', refreshKmfRids);

  // KMM 操作按钮 / 面板事件
  $('#kmf-inventory-btn').addEventListener('click', () => { kmfRunInventory(); });
  $('#kmf-modify-toggle').addEventListener('click', () => {
    const op = kmfOpState();
    if (currentKmfRidNum() == null) { toast('请选择目标 RID', 'error'); return; }
    if (op.modBusy) return;
    if (op.modOpen) {
      op.modOpen = false;
      const keyEl = $('#kmf-modify-key');
      if (keyEl) keyEl.value = '';
      renderKmfOpPanels();
      return;
    }
    if (op.zeroBusy) return;
    op.modOpen = true;
    const errEl = $('#kmf-modify-error');
    if (errEl) errEl.textContent = '';
    const ksEl = $('#kmf-modify-keyset');
    const activeKs = kmfActiveKeysetForRid(currentKmfRidNum());
    if (ksEl && activeKs) ksEl.value = String(activeKs);
    renderKmfOpPanels();
    const focusEl = $('#kmf-modify-keyset');
    if (focusEl) setTimeout(() => { try { focusEl.focus(); } catch (e) { /* ignore */ } }, 30);
  });
  $('#kmf-modify-cancel').addEventListener('click', () => {
    const op = kmfOpState();
    if (op.modBusy) return;
    op.modOpen = false;
    const keyEl = $('#kmf-modify-key');
    if (keyEl) keyEl.value = '';
    renderKmfOpPanels();
  });
  $('#kmf-modify-action').addEventListener('change', () => {
    const keyEl = $('#kmf-modify-key');
    if ($('#kmf-modify-action').value === 'erase' && keyEl) keyEl.value = '';
    kmfModifySyncForm();
  });
  $('#kmf-modify-form').addEventListener('submit', kmfHandleModifySubmit);
  $('#kmf-zeroize-btn').addEventListener('click', kmfOpenZeroizeModal);
  $('#kmf-zeroize-ack').addEventListener('change', () => {
    const okBtn = $('#kmf-zeroize-confirm');
    if (okBtn) okBtn.disabled = !$('#kmf-zeroize-ack').checked;
  });
  $('#kmf-zeroize-close').addEventListener('click', kmfCloseZeroizeModal);
  $('#kmf-zeroize-cancel').addEventListener('click', kmfCloseZeroizeModal);
  $('#kmf-zeroize-modal').addEventListener('mousedown', (ev) => { if (ev.target === $('#kmf-zeroize-modal')) kmfCloseZeroizeModal(); });
  $('#kmf-zeroize-confirm').addEventListener('click', () => { kmfHandleZeroizeConfirm(); });
  // 电台 IP 行内的连通性测试按钮（#kmf-rid-info 每次渲染都会重建，使用事件委托）
  $('#kmf-rid-info').addEventListener('click', (ev) => {
    const btn = ev.target.closest('#kmf-rid-ping-btn');
    if (!btn) return;
    const rid = currentKmfRidNum();
    if (rid == null) { toast('请选择目标 RID', 'error'); return; }
    if (pingBusy[rid]) return;
    btn.disabled = true;
    btn.textContent = '测试中…';
    const box = $('#kmf-rid-ping-result');
    if (box) box.innerHTML = '<span class="ping-result busy">测试中…</span>';
    pingRadio(rid);
  });

  function selectedKmFKids() {
    return Array.from(document.querySelectorAll('.kmf-kid-check:checked')).map(el => Number(el.value));
  }

  async function saveRidKids(kids, label) {
    if (state.kmfRid == null) throw new Error('请选择 RID');
    const rid = Number(state.kmfRid);
    const ok = await confirmDialog(label,
      `将 RID ${rid} 的允许 KID 设置为 ${kids.length ? kids.join(', ') : '空'}。此操作会写入 FNE RID ACL 并同步到基站。确定继续吗？`,
      '保存');
    if (!ok) return;
    try {
      const d = await api('/api/kmf/ridpolicy', { method: 'POST', body: { rid, allowedKIds: kids } });
      setKmfData(d);
      renderKmf();
      toast('RID 密钥策略已保存', 'success');
    } catch (e) {
      toast('保存 RID 密钥策略失败：' + e.message, 'error');
    }
  }

  $('#kmf-rid-save-kids').addEventListener('click', () => saveRidKids(selectedKmFKids(), '保存允许的 KID').catch(e => toast(e.message, 'error')));
  $('#kmf-rid-single-kid').addEventListener('click', () => {
    const kids = selectedKmFKids();
    if (kids.length !== 1) {
      toast('请只勾选一个 KID', 'error');
      return;
    }
    saveRidKids(kids, '设置当前使用的密钥').catch(e => toast(e.message, 'error'));
  });

  $('#kmf-rekey-btn').addEventListener('click', async () => {
    if (state.kmfRid == null) {
      toast('请选择目标 RID', 'error');
      return;
    }
    const rid = Number(state.kmfRid);
    const ok = await confirmDialog('远程下发密钥',
      `将通过 OTAR 向 RID ${rid} 远程下发密钥。若电台空闲，FNE 会先寻呼建立数据通道，然后执行 Warm Start / Rekey。过程中请保持电台开机。确定继续吗？`,
      '开始下发');
    if (!ok) return;
    try {
      const d = await api('/api/kmf/rekey', { method: 'POST', body: { rid } });
      setKmfData(d);
      renderKmf();
      toast(`已向 RID ${rid} 发起远程密钥下发`, 'success');
    } catch (e) {
      toast('远程下发失败：' + e.message, 'error');
    }
  });

  $('#kmf-log-minutes').addEventListener('change', async (ev) => {
    const v = Number(ev.target.value || 0);
    state.kmfLogMinutes = [0, 15, 30, 60].includes(v) ? v : 0;
    await loadKmf(true);
  });

  function readScheduleDraft() {
    const targetRaw = $('#sched-rids').value.trim();
    const rids = targetRaw ? targetRaw.split(/[\s,，;；]+/).filter(Boolean).map(Number) : [];
    return {
      enabled: $('#sched-enabled').checked,
      intervalMinutes: Number($('#sched-interval').value),
      targetRids: rids,
      keysetId: Number($('#sched-keyset').value),
      sln: Number($('#sched-sln').value),
      kid: Number($('#sched-kid').value),
      namePrefix: $('#sched-prefix').value.trim(),
      onlyWhenOnline: $('#sched-only-online').checked,
      ensureAllowedKid: $('#sched-ensure-kid').checked,
    };
  }

  $('#sched-save-btn').addEventListener('click', async () => {
    const err = $('#sched-error');
    err.textContent = '';
    const body = readScheduleDraft();
    if (!body.targetRids.length && body.enabled) {
      err.textContent = '启用定时任务前请至少填写一个目标 RID';
      return;
    }
    if (!body.targetRids.every(n => Number.isInteger(n) && n >= 1 && n <= 4294967295)) {
      err.textContent = '目标 RID 必须是 1 - 4294967295 的整数';
      return;
    }
    if (!Number.isInteger(body.intervalMinutes) || body.intervalMinutes < 5 || body.intervalMinutes > 43200) {
      err.textContent = '执行间隔取值 5 - 43200 分钟';
      return;
    }
    if (!Number.isInteger(body.keysetId) || body.keysetId < 1 || body.keysetId > 255) {
      err.textContent = 'Keyset ID 取值 1 - 255';
      return;
    }
    if (!Number.isInteger(body.sln) || body.sln < 0 || body.sln > 65535) {
      err.textContent = 'SLN 取值 0 - 65535';
      return;
    }
    if (!Number.isInteger(body.kid) || body.kid < 1 || body.kid > 65535) {
      err.textContent = 'KID 取值 1 - 65535';
      return;
    }
    if (!body.namePrefix) { err.textContent = '请输入名称前缀'; return; }
    const ok = await confirmDialog('保存自动 TEK 定时任务',
      body.enabled
        ? `将启用定时任务：每 ${body.intervalMinutes} 分钟生成新的 TEK（KID ${body.kid}）并下发到 RID ${body.targetRids.join(', ')}。保存后按“下次执行”时间触发。`
        : '将保存定时任务配置并保持关闭状态（不会自动执行）。',
      '保存');
    if (!ok) return;
    try {
      const d = await api('/api/kmf/schedule', { method: 'POST', body });
      state.kmfScheduleDraft = scheduleDraftFrom(d.schedule);
      setKmfData(d);
      renderKmf();
      toast('自动 TEK 定时任务已保存', 'success');
    } catch (e) {
      err.textContent = e.message;
      toast('保存定时任务失败：' + e.message, 'error');
    }
  });

  $('#sched-run-now').addEventListener('click', async () => {
    const err = $('#sched-error');
    err.textContent = '';
    const sch = state.kmf && state.kmf.payload && state.kmf.payload.schedule;
    if (!sch || !(sch.targetRids || []).length) {
      err.textContent = '请先填写目标 RID 并点击“保存定时任务”';
      return;
    }
    const ok = await confirmDialog('立即执行自动 TEK 任务',
      `将立即生成新的 AES-256 TEK（KID ${sch.kid}），更新密钥容器并热加载 FNE，然后向 RID ${(sch.targetRids || []).join(', ')} 发起 OTAR 下发。执行期间不要重复触发。确定继续吗？`,
      '立即执行');
    if (!ok) return;
    try {
      const d = await api('/api/kmf/schedule/run', { method: 'POST', body: {} });
      setKmfData(d);
      renderKmf();
      toast('已启动自动 TEK 任务，正在等待 OTAR 结果', 'success');
    } catch (e) {
      err.textContent = e.message;
      toast('启动自动 TEK 任务失败：' + e.message, 'error');
    }
  });

  $('#kmf-keyset-save').addEventListener('click', async () => {
    const rsi = Number($('#kmf-keyset-rsi').value);
    const keyset = Number($('#kmf-keyset-value').value);
    if (!Number.isInteger(rsi) || rsi < 1 || rsi > 16777215) {
      toast('RSI 取值 1 - 16777215', 'error');
      return;
    }
    const ok = await confirmDialog('设置当前 Keyset',
      `将 RSI ${rsi} 的当前 Keyset 设置为 ${keyset}。下一次 OTAR 会写入另一个 Keyset，并在 Changeover 后切换。确定继续吗？`,
      '保存');
    if (!ok) return;
    try {
      const d = await api('/api/kmf/keyset', { method: 'POST', body: { rsi, keyset } });
      setKmfData(d);
      renderKmf();
      toast('当前 Keyset 已保存', 'success');
    } catch (e) {
      toast('保存 Keyset 失败：' + e.message, 'error');
    }
  });

  // -------------------------------------------------------------------------
  //  实时日志（SSE）
  // -------------------------------------------------------------------------
  function logSetConn(stateName) {
    const pill = $('#log-conn-pill');
    pill.classList.remove('good', 'warn', 'bad');
    pill.querySelector('.dot').className = 'dot';
    if (stateName === 'connected') {
      pill.classList.add('good');
      pill.querySelector('.dot').className = 'dot good';
      $('#log-conn-text').textContent = '实时连接中';
    } else if (stateName === 'connecting' || stateName === 'reconnecting') {
      pill.classList.add('warn');
      pill.querySelector('.dot').className = 'dot warn';
      $('#log-conn-text').textContent = stateName === 'connecting' ? '连接中…' : '连接中断，重连中…';
    } else {
      pill.classList.add('bad');
      pill.querySelector('.dot').className = 'dot bad';
      $('#log-conn-text').textContent = '未连接';
    }
  }

  function closeLogStream() {
    const L = state.log;
    if (L.es) { try { L.es.close(); } catch (e) { /* ignore */ } L.es = null; }
    logSetConn('idle');
  }

  async function loadLogFileList() {
    const L = state.log;
    try {
      const d = await api('/api/logs/files');
      const sel = $('#log-source');
      const prefixes = d.prefixes || [];
      let html = '<optgroup label="跟随今日日志（自动跨天）">';
      prefixes.forEach(p => { html += `<option value="${esc(p)}">${esc(p)}（今日）</option>`; });
      html += '</optgroup>';
      if ((d.files || []).length) {
        html += '<optgroup label="历史 / 具体文件">';
        d.files.forEach(f => {
          const isToday = prefixes.some(p => f.name === `${p}-${new Date().toLocaleDateString('sv-SE')}.log`);
          if (isToday) return;
          const sz = f.size >= 1048576 ? (f.size / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(f.size / 1024)) + ' KB';
          html += `<option value="${esc(f.name)}">${esc(f.name)}（${sz}）</option>`;
        });
        html += '</optgroup>';
      }
      sel.innerHTML = html;
      if (!Array.from(sel.options).some(o => o.value === L.file)) {
        L.file = prefixes[0] || (d.files && d.files[0] ? d.files[0].name : 'DVM');
      }
      sel.value = L.file;
      L.filesLoaded = true;
    } catch (e) {
      toast('获取日志文件列表失败：' + e.message, 'error');
    }
  }

  function connectLogStream() {
    const L = state.log;
    closeLogStream();
    L.buffer = [];
    L.currentFile = '';
    $('#log-pane').innerHTML = '';
    updateLogCount();
    logSetConn('connecting');
    $('#log-file-hint').textContent = '';
    const es = new EventSource(`/api/logs/stream?file=${encodeURIComponent(L.file)}&tail=200`);
    L.es = es;
    es.onopen = () => { if (L.es === es) logSetConn('connected'); };
    es.onmessage = (ev) => {
      if (L.es !== es) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === 'lines' || msg.type === 'switch') {
        if (msg.type === 'switch') { L.buffer = []; $('#log-pane').innerHTML = ''; }
        if (msg.file) L.currentFile = msg.file;
        $('#log-file-hint').textContent = '文件：' + (msg.file || L.file) + (msg.exists === false ? '（尚未生成，等待写入…）' : '');
        const lines = msg.lines || [];
        if (lines.length) {
          for (const line of lines) L.buffer.push(line);
          if (L.buffer.length > L.maxLines) L.buffer.splice(0, L.buffer.length - L.maxLines);
          if (msg.type === 'switch') scheduleLogRender(true);
          else scheduleLogRender(false, lines);
        }
        updateLogCount();
      }
    };
    es.onerror = () => {
      if (L.es !== es) return;
      logSetConn('reconnecting');
    };
  }

  function lineMatchesFilters(line) {
    const L = state.log;
    if (L.level !== 'ALL') {
      const lv = lineLevel(line).toUpperCase();
      if (lv !== L.level) return false;
    }
    if (L.search) {
      if (!line.toLowerCase().includes(L.search.toLowerCase())) return false;
    }
    return true;
  }

  function logLineHtml(line) {
    const lv = lineLevel(line);
    const body = lv ? line.replace(/^[DIWEF]:\s?/, '') : line;
    const search = state.log.search;
    let inner;
    if (search) {
      const idx = body.toLowerCase().indexOf(search.toLowerCase());
      if (idx >= 0) {
        inner = esc(body.slice(0, idx)) + '<mark>' + esc(body.slice(idx, idx + search.length)) + '</mark>' + esc(body.slice(idx + search.length));
      } else inner = esc(body);
    } else inner = esc(body);
    return `<span class="log-line lvl-${lv || 'I'}"><span class="lvl">${lv ? esc(lv) + ':' : ''}</span> ${inner}</span>`;
  }

  function renderAllLogs() {
    const L = state.log;
    const pane = $('#log-pane');
    const frag = document.createDocumentFragment();
    let shown = 0;
    for (const line of L.buffer) {
      if (!lineMatchesFilters(line)) continue;
      const tpl = document.createElement('template');
      tpl.innerHTML = logLineHtml(line);
      frag.appendChild(tpl.content);
      shown++;
    }
    pane.innerHTML = '';
    pane.appendChild(frag);
    if (L.follow) pane.scrollTop = pane.scrollHeight;
    updateLogCount(shown);
  }

  function appendLogLines(lines) {
    const L = state.log;
    if (L.paused) { updateLogCount(); return; }
    const pane = $('#log-pane');
    const prevH = pane.scrollHeight, prevTop = pane.scrollTop;
    const frag = document.createDocumentFragment();
    for (const line of lines) {
      if (!lineMatchesFilters(line)) continue;
      const tpl = document.createElement('template');
      tpl.innerHTML = logLineHtml(line);
      frag.appendChild(tpl.content);
    }
    if (!frag.childNodes.length) return;
    const wasEmpty = pane.childNodes.length === 0;
    if (wasEmpty) { pane.appendChild(frag); if (L.follow) pane.scrollTop = pane.scrollHeight; return; }
    pane.appendChild(frag);
    // 清理 DOM 中过多的节点
    while (pane.childNodes.length > L.maxLines) pane.removeChild(pane.firstChild);
    if (L.follow) pane.scrollTop = pane.scrollHeight;
    else pane.scrollTop = prevTop;
  }

  function updateLogCount(shown) {
    const L = state.log;
    if (shown === undefined) shown = L.paused ? null : $('#log-pane').childElementCount;
    const hint = $('#log-count-hint');
    if (L.paused && L.buffer.length) hint.textContent = `已暂停 · 缓冲 ${L.buffer.length} 行（点击“继续”后显示）`;
    else hint.textContent = `已显示 ${shown === null ? '0' : shown} / 缓冲 ${L.buffer.length} 行（最多保留 ${L.maxLines} 行）`;
  }

  function scheduleLogRender(full, newLines) {
    const L = state.log;
    if (full) { renderAllLogs(); return; }
    if (L.paused) { updateLogCount(); return; }
    appendLogLines(newLines || []);
  }

  async function enterLogsPage() {
    const L = state.log;
    if (!L.filesLoaded) await loadLogFileList();
    if (!L.es) connectLogStream();
    updateLogCount();
  }

  $('#log-source').addEventListener('change', (ev) => {
    state.log.file = ev.target.value;
    connectLogStream();
  });

  $('#log-levels').addEventListener('click', (ev) => {
    const chip = ev.target.closest('.chip');
    if (!chip) return;
    $$('#log-levels .chip').forEach(c => c.classList.remove('active'));
    chip.classList.add('active');
    state.log.level = chip.dataset.level;
    if (!state.log.paused) renderAllLogs(); else updateLogCount();
  });

  let searchTimer = null;
  $('#log-search').addEventListener('input', (ev) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.log.search = ev.target.value.trim();
      if (!state.log.paused) renderAllLogs(); else updateLogCount();
    }, 200);
  });

  $('#log-follow').addEventListener('change', (ev) => {
    state.log.follow = ev.target.checked;
    if (state.log.follow && !state.log.paused) { const p = $('#log-pane'); p.scrollTop = p.scrollHeight; }
  });

  $('#log-pause-btn').addEventListener('click', (ev) => {
    const L = state.log;
    L.paused = !L.paused;
    ev.target.textContent = L.paused ? '继续' : '暂停';
    if (!L.paused) renderAllLogs(); else updateLogCount();
  });

  $('#log-clear-btn').addEventListener('click', () => {
    state.log.buffer = [];
    $('#log-pane').innerHTML = '';
    updateLogCount(0);
  });

  // -------------------------------------------------------------------------
  //  启动
  // -------------------------------------------------------------------------
  function tickClock() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    $('#clock').textContent = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  let started = false;
  function startApp() {
    if (started) return;
    started = true;
    tickClock();
    setInterval(tickClock, 1000);
    setInterval(poll, 3000);
    if (KMF_ONLY) location.hash = '#/kmf';
    else if (!location.hash) location.hash = '#/overview';
    route();
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (KMF_ONLY) {
      document.body.classList.add('kmf-only');
      document.title = 'DVM KMF 密钥管理平台';
      const bt = $('.brand-title');
      if (bt) bt.textContent = 'DVM KMF';
      const bs = $('.brand-sub');
      if (bs) bs.textContent = '密钥管理平台';
      const lt = $('#login-form .login-title');
      if (lt) lt.textContent = 'DVM KMF 密钥管理平台';
      const ls = $('#login-form .login-sub');
      if (ls) ls.textContent = '密钥管理平台 · 管理登录';
    }
    initAuth();
  });
})();
