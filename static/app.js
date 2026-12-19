/* DVM 核心网管理台 —— 前端逻辑（原生 JS，无第三方依赖） */
(() => {
  'use strict';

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
    $('#app').classList.remove('hidden');
  }

  async function initAuth() {
    try {
      const me = await api('/api/me');
      if (me.authenticated) { hideLogin(); startApp(); } else { showLogin(); }
    } catch (e) {
      showLogin();
    }
  }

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
    features: null,
    featuresBusy: false,
    expandedPeers: {},
    expandedUnitGroups: {},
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
    features: ['功能配置', '开启/关闭 FNE 协议模式与呼叫功能（写入 fne.yml 并重启 FNE）'],
    logs: ['实时日志', '实时跟踪核心网与基站的日志输出'],
  };

  // -------------------------------------------------------------------------
  //  路由
  // -------------------------------------------------------------------------
  function route() {
    const hash = location.hash.replace(/^#\//, '') || 'overview';
    const page = PAGE_META[hash] ? hash : 'overview';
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
    else if (page === 'features') loadFeatures();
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
      const ccId = Number(p.controlChannel || 0);
      if (ccId && ccId !== p.peerId && byId.has(ccId)) {
        parent = ccId;
      } else {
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
    if (!u.registered) return '<span class="badge mute">未注册（仅关联）</span>';
    const tip = u.directRegistered ? '本机 FNE 直接注册' : '经级联 FNE 上报（关联复制）';
    return `<span class="badge good" title="${esc(tip)}"><span class="dot good"></span>已注册</span>`;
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
      : '<span class="sub">—</span>';
  }

  function unitAclBadge(u) {
    if (!u.inAcl) return '<span class="sub">未登记</span>';
    return `<span class="badge ${u.enabled === false ? 'warn' : 'mute'}">${u.enabled === false ? '已登记·禁用' : '已登记'}</span>`;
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
    const items = ((ov && ov.units && ov.units.items) || []).filter(u => u.registered);
    if (!items.length) {
      box.innerHTML = '<div class="table-note" style="border-top:none">当前没有已注册的电台。</div>';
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
      return `<tr>
        <td class="tgid-cell">${esc(u.rid)}</td>
        <td>${esc(u.alias) || '<span class="sub">—</span>'}</td>
        <td>${peerTxt}</td>
        <td>${tgs}</td>
        <td>${unitRegBadge(u)}</td>
        <td class="remark-cell">${u.remark ? esc(u.remark) : '<span class="sub">—</span>'}</td>
      </tr>`;
    }).join('');
    box.innerHTML = `<div class="table-wrap"><table class="table">
      <thead><tr><th>电台 ID (RID)</th><th>别名</th><th>所属基站</th><th>已关联通话组</th><th>注册状态</th><th>备注</th></tr></thead>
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
      if (!$('#confirm-modal').classList.contains('hidden')) closeConfirm(false);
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
    const cells = [
      `<td class="tgid-cell">${esc(u.rid)}</td>`,
      `<td>${esc(u.alias) || '<span class="sub">—</span>'}</td>`,
      `<td class="remark-cell">${remark}</td>`,
      `<td>${unitRegBadge(u)}</td>`,
    ];
    if (withPeerCol) cells.push(`<td>${unitPeerBadges(u)}</td>`);
    cells.push(`<td>${unitTgBadges(u)}</td>`);
    cells.push(`<td>${unitAclBadge(u)}</td>`);
    cells.push(`<td class="right"><span class="cell-actions"><button class="btn btn-sm unit-remark" data-rid="${esc(u.rid)}">备注</button></span></td>`);
    return `<tr class="group-child">${cells.join('')}</tr>`;
  }

  function renderUnits(d) {
    const units = d.units || [];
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
      tbody.innerHTML = '<tr><td colspan="8" class="empty">当前没有已注册或已关联的电台设备</td></tr>';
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
        return `<tr class="group-row"><td colspan="8">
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

  $('#units-tbody').addEventListener('click', (ev) => {
    const gt = ev.target.closest('.unit-group-toggle');
    if (gt) {
      const key = gt.dataset.group;
      state.expandedUnitGroups[key] = state.expandedUnitGroups[key] === false;
      if (state.units) renderUnits(state.units);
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
    const pg = splitPeerGroups(peers, new Set(acl.keys()));
    const childrenByRoot = pg.childrenByRoot;
    const childIds = pg.childIds;
    const rootPeers = pg.roots;
    const devicesUnder = (id) => {
      const ids = new Set([id, ...((childrenByRoot.get(id) || []).map(c => c.peerId))]);
      return units.filter(u => (u.peerIds || []).some(pid => ids.has(pid)));
    };

    const master = [
      ['核心网 Peer ID', st.peerId !== undefined ? st.peerId : '—', 'mono'],
      ['监听地址', '0.0.0.0:62031（元数据 62032）', 'mono'],
      ['在线基站', `${rootPeers.length} 台${childIds.size ? `（下挂 ${childIds.size} 个信道主机）` : ''}`, 'sans'],
      ['协议开关', `DMR ${st.dmrEnabled ? '开' : '关'} · P25 ${st.p25Enabled ? '开' : '关'} · NXDN ${st.nxdnEnabled ? '开' : '关'}`, 'sans'],
      ['FNE 版本', shortVer(ver), 'sans'],
    ].map(([k, v, cls]) => `<div class="master-item"><div class="k">${esc(k)}</div><div class="v ${cls}">${esc(v)}</div></div>`).join('');
    $('#peers-master').innerHTML = master;

    const ids = Array.from(new Set([...acl.keys(), ...conn.keys()])).filter(id => !childIds.has(id)).sort((a, b) => a - b);
    const tbody = $('#peers-tbody');
    if (!ids.length) {
      tbody.innerHTML = '<tr><td colspan="9" class="empty">尚无基站主机连接，也没有白名单记录（点击“＋ 新增 Peer”添加）</td></tr>';
    } else {
      tbody.innerHTML = ids.map(id => {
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
        const mainRow = `<tr>
          <td class="tgid-cell">${toggle}${esc(id)}</td>
          <td>${esc(name)}${identNote}${!a ? ' <span class="badge warn" style="margin-left:4px">未登记</span>' : ''}${subNote}</td>
          <td class="mono">${esc(addr)}</td>
          <td>${online ? '<span class="badge good"><span class="dot good"></span>在线</span>' : '<span class="badge mute"><span class="dot idle"></span>离线</span>'}</td>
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
            <div class="table-wrap"><table class="table subtable"><thead><tr><th>Peer ID</th><th>标识 / 别名</th><th>角色</th><th>信道号</th><th>收发频率 (MHz)</th><th>带宽 / 功率</th><th>状态</th><th>心跳</th><th>白名单 / 权限</th><th class="right">操作</th></tr></thead><tbody>` +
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
                <td class="sub">${esc(role)}</td>
                <td class="num">${esc(chNo)}</td>
                <td class="num">${esc(freq)}</td>
                <td class="sub">${esc(bw)}</td>
                <td>${kon ? '<span class="badge good"><span class="dot good"></span>在线</span>' : '<span class="badge mute"><span class="dot idle"></span>离线</span>'}</td>
                <td class="num">收 ${esc(k.pingsReceived)} 次 · 漏 ${esc(k.missedMetadataUpdates)}</td>
                <td>${kAcl}</td>
                <td class="right">${kOp}</td>
              </tr>`;
            }).join('') + '</tbody></table></div>';
        }
        if (devs.length) {
          subHtml += `<div class="sub-title">下挂设备（电台）<span class="sub"> · ${devs.length} 台</span></div>
            <div class="table-wrap"><table class="table subtable"><thead><tr><th>电台 ID (RID)</th><th>别名</th><th>备注</th><th>注册状态</th><th>已关联通话组</th><th>ACL</th><th class="right">操作</th></tr></thead><tbody>` +
            devs.map(u => unitRowHtml(u, false)).join('') + '</tbody></table></div>';
        }
        return mainRow + `<tr class="peer-subrow"><td colspan="9"><div class="peer-sub">${subHtml}</div></td></tr>`;
      }).join('');
    }
    $('#peers-updated').textContent = `共 ${ids.length} 个基站${childIds.size ? ` · 下挂 ${childIds.size} 个主机` : ''} · 更新于 ` + new Date().toLocaleTimeString('zh-CN', { hour12: false });
    $('#nav-peers-badge').textContent = rootPeers.length ? String(rootPeers.length) : '';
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

  $('#peers-tbody').addEventListener('click', (ev) => {
    const tg = ev.target.closest('.peer-expand');
    if (tg) {
      const id = Number(tg.dataset.peer);
      if (state.expandedPeers[id]) delete state.expandedPeers[id]; else state.expandedPeers[id] = true;
      if (state.peers) renderPeers(state.peers, state.overview, state.units);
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
    $('#p-password').value = '';
    $('#p-password').placeholder = p
      ? (p.hasPassword
        ? '已配置独立接入密码（不回显）；留空保存将改用核心网 master 密码，如需保留或修改请输入密码'
        : '当前使用核心网 master 密码；留空保持使用 master 密码，输入新密码则设置独立密码')
      : '留空表示该 Peer 使用核心网 master.password';
    $('#p-replica').checked = p ? !!p.replica : false;
    $('#p-keys').checked = p ? !!p.canRequestKeys : false;
    $('#p-inhibit').checked = p ? !!p.canIssueInhibit : false;
    $('#p-priority').checked = p ? !!p.hasCallPriority : false;
    $('#p-tel').checked = p ? !!p.telephoneInterconnect : false;
    $('#p-u2u').checked = p ? (p.allowUnitToUnit !== false) : true;
    $('#peer-form-hint').textContent = p
      ? (p.hasPassword ? '该 Peer 当前已配置独立密码；为安全起见不回显。留空保存将改为使用核心网 master 密码，如需保留独立密码请重新输入。' : '该 Peer 当前使用核心网 master 密码；如需独立密码请在上方填写。')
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

  function applyPeersResponse(d, prefix) {
    if (!d) return;
    state.peers = { connected: d.connected || [], acl: d.acl || [], errors: d.errors || [] };
    if (state.page === 'peers') renderPeers(state.peers, state.overview, state.units);
    if (d.committed === false) toast(`${prefix}，但写入文件失败：${d.warning || ''}`, 'error');
    else toast(`${prefix}并已写入 peer_list.dat`, 'success');
  }

  $('#peer-add-btn').addEventListener('click', () => openPeerModal(null));
  $('#peer-modal-close').addEventListener('click', closePeerModal);
  $('#peer-modal-cancel').addEventListener('click', closePeerModal);
  $('#peer-modal').addEventListener('mousedown', (ev) => { if (ev.target === $('#peer-modal')) closePeerModal(); });

  $('#peer-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const errEl = $('#peer-form-error');
    errEl.textContent = '';
    const payload = {
      peerId: Number($('#p-peerid').value),
      alias: $('#p-alias').value.trim(),
      password: $('#p-password').value,
      replica: $('#p-replica').checked,
      canRequestKeys: $('#p-keys').checked,
      canIssueInhibit: $('#p-inhibit').checked,
      hasCallPriority: $('#p-priority').checked,
      telephoneInterconnect: $('#p-tel').checked,
      allowUnitToUnit: $('#p-u2u').checked,
    };
    if (!(payload.peerId >= 1 && payload.peerId <= 999999999) || !Number.isInteger(payload.peerId)) {
      errEl.textContent = 'Peer ID 取值范围 1 - 999999999';
      return;
    }
    if (/[,\s]/.test(payload.password)) { errEl.textContent = '密码不能包含逗号、空格或换行'; return; }
    if (payload.alias.includes(',')) { errEl.textContent = '别名不能包含逗号'; return; }
    const editing = state.editingPeer !== null;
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
      state.peers = { connected: d.connected || [], acl: d.acl || [], errors: d.errors || [] };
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
  //  FNE 功能配置（协议模式 / 呼叫功能开关）
  // -------------------------------------------------------------------------
  const FEATURE_GROUPS = [
    {
      title: '协议模式',
      items: [
        { key: 'allowDMRTraffic', label: 'DMR 数字模式', desc: '允许 DMR 语音与数据流量通过核心网转发。', path: 'master.allowDMRTraffic' },
        { key: 'allowP25Traffic', label: 'P25 模式（Phase 1）', desc: '允许 P25 Phase 1 流量通过核心网转发。', path: 'master.allowP25Traffic' },
        { key: 'allowP25P2Traffic', label: 'P25 Phase 2 模式', desc: '允许 P25 Phase 2 流量；需要同时开启 P25 模式。', path: 'master.allowP25P2Traffic' },
        { key: 'allowNXDNTraffic', label: 'NXDN 模式', desc: '允许 NXDN 流量通过核心网转发。', path: 'master.allowNXDNTraffic' },
        { key: 'allowAnalogTraffic', label: '模拟（Analog）模式', desc: '允许模拟信道流量通过核心网转发。', path: 'master.allowAnalogTraffic' },
      ],
    },
    {
      title: '呼叫与路由功能',
      items: [
        { key: 'privateCallRouting.enable', label: '个呼（Unit-to-Unit）路由', desc: '启用单呼/个呼路由转发；关闭时个呼不会跨 Peer 路由。各基站的个呼权限仍需在“基站注册”白名单中勾选“允许 Unit-to-Unit 个呼”。', path: 'master.privateCallRouting.enable' },
        { key: 'filterTerminators', label: '按目的 ID 过滤 P25 终结器', desc: '仅转发目的 ID 匹配的 P25 终结/终止消息，避免广播到无关 Peer。', path: 'master.filterTerminators' },
        { key: 'restrictGrantToAffiliatedOnly', label: '仅向已关联通话组下发授权', desc: '只对已关联（Affiliation）该通话组的电台与 Peer 下发 Grant。', path: 'master.restrictGrantToAffiliatedOnly' },
        { key: 'disallowRadioMonitor', label: '禁止 Radio Monitor 转发', desc: '阻止 P25 Radio Monitor 监听流量转发到其他 Peer。', path: 'master.disallowRadioMonitor' },
        { key: 'disallowInCallCtrl', label: '禁止 In-Call Control 反馈', desc: '关闭通话过程中的 In-Call Control 控制信令。', path: 'master.disallowInCallCtrl' },
        { key: 'enableRIDInCallCtrl', label: 'In-Call Control 携带 RID', desc: '在 In-Call Control 消息中附带发射电台 RID。', path: 'master.enableRIDInCallCtrl' },
        { key: 'disallowCallTerm', label: '禁止 TDULC 呼叫结束消息转发', desc: '不向其他 Peer 广播 P25 TDULC 呼叫终止消息。', path: 'master.disallowCallTerm' },
        { key: 'logDenials', label: '记录被拒绝的流量', desc: '在 DVM 日志中记录因 TG 规则或 ACL 被拒绝的流量，便于调试。', path: 'master.logDenials' },
      ],
    },
    {
      title: '邻站与常规站兼容',
      items: [
        { key: 'disallowAdjStsBcast', label: '禁止相邻站点广播', desc: '禁止向任何 Peer 广播相邻站点状态；开启后同时禁用到邻站的 ADJ_STS_BCAST。', path: 'master.disallowAdjStsBcast' },
        { key: 'disallowExtAdjStsBcast', label: '禁止向邻站发送 ADJ_STS_BCAST', desc: '阻止 P25 相邻站点状态广播发送到其他 FNE Peer。', path: 'master.disallowExtAdjStsBcast' },
        { key: 'allowConvSiteAffOverride', label: '允许常规站覆盖关联规则', desc: '允许常规站（Conventional Site）覆盖 Affiliation 关联要求。', path: 'master.allowConvSiteAffOverride' },
      ],
    },
  ];

  function featureChanges() {
    const f = state.features;
    if (!f) return {};
    const out = {};
    FEATURE_GROUPS.forEach(g => g.items.forEach(it => {
      const cur = !!f.current[it.key];
      const val = !!f.draft[it.key];
      if (val !== cur) out[it.key] = val;
    }));
    return out;
  }

  function renderFeatures() {
    const grid = $('#features-grid');
    const f = state.features;
    if (!f) {
      grid.innerHTML = '<div class="empty">无法读取功能配置状态</div>';
      $('#features-updated').textContent = '';
      $('#features-dirty-hint').textContent = '读取失败';
      $('#features-save-btn').disabled = true;
      $('#features-reset-btn').disabled = true;
      return;
    }
    const busy = !!state.featuresBusy;
    const changes = featureChanges();
    const dirtyCount = Object.keys(changes).length;
    grid.innerHTML = FEATURE_GROUPS.map(g => `<div class="feature-group">
      <div class="feature-group-head">${esc(g.title)}</div>
      ${g.items.map(it => {
        const cur = !!f.current[it.key];
        const val = Object.prototype.hasOwnProperty.call(f.draft, it.key) ? !!f.draft[it.key] : cur;
        const dirty = val !== cur;
        return `<div class="feature-item${dirty ? ' dirty' : ''}">
          <label class="switch" title="${val ? '点击关闭' : '点击开启'}">
            <input type="checkbox" class="feat-toggle" data-key="${esc(it.key)}" ${val ? 'checked' : ''} ${busy ? 'disabled' : ''}>
            <span class="slider"></span>
          </label>
          <div class="feature-text">
            <div class="feature-name">${esc(it.label)} <span class="badge ${val ? 'good' : 'mute'}">${val ? '开启' : '关闭'}</span>${dirty ? ' <span class="badge warn">未保存</span>' : ''}</div>
            <div class="feature-desc">${esc(it.desc)}</div>
            <div class="feature-key">${esc(it.path)}</div>
          </div>
        </div>`;
      }).join('')}
    </div>`).join('');
    $('#features-updated').textContent = f.updated ? `配置更新于 ${f.updated}` : '';
    $('#features-dirty-hint').textContent = busy ? '正在写入 fne.yml 并重启 FNE…'
      : (dirtyCount ? `有 ${dirtyCount} 项更改尚未应用` : '所有更改已生效');
    $('#features-save-btn').disabled = busy || !dirtyCount;
    $('#features-reset-btn').disabled = busy || !dirtyCount;
  }

  async function loadFeatures(quiet) {
    try {
      const d = await api('/api/features');
      state.features = {
        current: Object.assign({}, d.features || {}),
        draft: Object.assign({}, d.features || {}),
        updated: d.updated || '',
      };
      if (state.page === 'features') renderFeatures();
    } catch (e) {
      state.features = null;
      if (state.page === 'features') renderFeatures();
      if (!quiet) toast(e.message, 'error');
    }
  }

  $('#features-grid').addEventListener('change', (ev) => {
    const input = ev.target.closest('.feat-toggle');
    if (!input || !state.features) return;
    state.features.draft[input.dataset.key] = input.checked;
    renderFeatures();
  });

  $('#features-reset-btn').addEventListener('click', () => {
    if (!state.features) return;
    state.features.draft = Object.assign({}, state.features.current);
    renderFeatures();
  });

  $('#features-save-btn').addEventListener('click', async () => {
    if (!state.features || state.featuresBusy) return;
    const changes = featureChanges();
    if (!Object.keys(changes).length) return;
    state.featuresBusy = true;
    renderFeatures();
    try {
      const d = await api('/api/features/save', { method: 'POST', body: { features: changes } });
      state.features = {
        current: Object.assign({}, d.features || {}),
        draft: Object.assign({}, d.features || {}),
        updated: d.updated || '',
      };
      state.featuresBusy = false;
      renderFeatures();
      const n = (d.changed && d.changed.length) || Object.keys(changes).length;
      toast(`已保存 ${n} 项功能开关更改${d.restarted ? '并重启 FNE' : ''}`, 'success');
      setTimeout(() => { if (state.page === 'overview') loadOverview(true); }, 800);
    } catch (e) {
      state.featuresBusy = false;
      renderFeatures();
      toast('保存功能开关失败：' + e.message, 'error');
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
    const nearBottom = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 60;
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
    const prevH = pane.scrollHeight, prevTop = pane.scrollTop;
    pane.appendChild(frag);
    // 清理 DOM 中过多的节点
    while (pane.childNodes.length > L.maxLines) pane.removeChild(pane.firstChild);
    if (L.follow || nearBottom) pane.scrollTop = pane.scrollHeight;
    else pane.scrollTop = prevTop + (pane.scrollHeight - prevH);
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
    if (!location.hash) location.hash = '#/overview';
    route();
  }

  document.addEventListener('DOMContentLoaded', () => {
    initAuth();
  });
})();
