(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const SETTINGS_KEY = 'shiguang-xieying.settings.v1';
  const SETTINGS_DEFAULTS = { detailTab: 'photos', sortPerson: 'media-desc', faceFilter: 0, showIgnored: false, sortFolder: 'count', dirFolder: 'desc', mediaType: 'all', transferScope: 'photos', transferScopeTouched: false, transferMode: 'move', transferKeepName: true, transferTarget: '', browseView: 'grid', browseSort: 'name', browseDir: 'asc', detailView: 'grid', detailSort: 'date', detailDir: 'desc', detailFSort: 'count', detailFDir: 'desc', browseDensity: 'normal', detailDensity: 'normal', peopleView: 'grid', peopleType: 'all', peopleDensity: 'normal', toolsOpen: true, browseSearchScope: 'dir', listColWidths: {}, layoutLeft: 258, layoutRight: 320, collapseLeft: false, collapseRight: false, theme: 'system', smartView: 'grid', smartDensity: 'normal', smartSort: 'date', smartDir: 'desc', resFilter: 'all', updateCheck: true, updateCheckAt: 0, suggestBoxOpen: true, videoVolume: 1, lastSource: '', lastView: 'browse', lastFolder: '.' };
  let settings = (() => { try { return { ...SETTINGS_DEFAULTS, ...(JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {}) }; } catch { return { ...SETTINGS_DEFAULTS }; } })();
  function saveSettings(patch) {
    if (patch) Object.assign(settings, patch);
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* 存储不可用时仅本次生效 */ }
    try { fetch('/api/ui-settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(settings), keepalive: true }).catch(() => {}); } catch { /* 后端不可用时以本地存储为准 */ }
  }
  // 全局共享视图模式：浏览 / 人脸 / 详情跟随同一模式，任一处切换全部同步。
  function setViewMode(v) {
    viewMode = pickOne(v, ['grid', 'list', 'wall'], 'grid');
    browseView = peopleView = detailView = viewMode;
    saveSettings({ browseView: viewMode, peopleView: viewMode, detailView: viewMode });
  }
  /* ---------- 外观主题：浅色 / 深色 / 跟随系统 ---------- */
  const THEME_MODES = ['system', 'light', 'dark'];
  const themeMedia = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  let themeMode = 'system';
  function resolveTheme(mode) {
    if (mode === 'dark') return 'dark';
    if (mode === 'light') return 'light';
    return themeMedia && themeMedia.matches ? 'dark' : 'light';
  }
  function themeLabel(mode, resolved) {
    if (mode === 'light') return '浅色';
    if (mode === 'dark') return '深色';
    return `跟随系统（当前${resolved === 'dark' ? '深色' : '浅色'}）`;
  }
  function applyTheme(mode) {
    themeMode = THEME_MODES.includes(mode) ? mode : 'system';
    const resolved = resolveTheme(themeMode);
    const root = document.documentElement;
    root.setAttribute('data-theme-mode', themeMode);
    root.setAttribute('data-theme', resolved);
    const btn = $('themeBtn');
    if (btn) {
      const label = `外观：${themeLabel(themeMode, resolved)}`;
      btn.title = label;
      btn.setAttribute('aria-label', label);
    }
    const menu = $('themeMenu');
    if (menu) menu.querySelectorAll('[data-theme-mode]').forEach((item) => item.setAttribute('aria-checked', String(item.dataset.themeMode === themeMode)));
  }
  function bindThemeUi() {
    const btn = $('themeBtn');
    const menu = $('themeMenu');
    if (!btn || !menu) return;
    const closeMenu = () => { menu.classList.remove('show'); btn.setAttribute('aria-expanded', 'false'); };
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (menu.classList.contains('show')) { closeMenu(); return; }
      applyTheme(themeMode);
      menu.classList.add('show');
      btn.setAttribute('aria-expanded', 'true');
    });
    menu.addEventListener('click', (event) => {
      const item = event.target.closest('[data-theme-mode]');
      if (!item) return;
      event.stopPropagation();
      applyTheme(item.dataset.themeMode);
      saveSettings({ theme: themeMode });
      closeMenu();
      toast(`外观已切换为${themeMode === 'system' ? '跟随系统' : themeMode === 'light' ? '浅色' : '深色'}`, 1200);
    });
    document.addEventListener('click', (event) => {
      if (!menu.classList.contains('show')) return;
      if (menu.contains(event.target) || btn.contains(event.target)) return;
      closeMenu();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && menu.classList.contains('show')) closeMenu();
    });
    if (themeMedia) {
      const onSystemChange = () => { if (themeMode === 'system') applyTheme('system'); };
      if (themeMedia.addEventListener) themeMedia.addEventListener('change', onSystemChange);
      else if (themeMedia.addListener) themeMedia.addListener(onSystemChange);
    }
    applyTheme(settings.theme);
  }
  function applyRuntimeSettings() {
    type = pickOne(settings.mediaType, ['all', 'image', 'video'], 'all');
    personSort = settings.sortPerson || 'media-desc';
    personFaceFilter = clampFaceFilter(settings.faceFilter, 3);
    showIgnoredPeople = settings.showIgnored === true;
    folderSort = pickOne(settings.sortFolder, ['count', 'name', 'date'], 'count');
    folderDir = pickOne(settings.dirFolder, ['asc', 'desc'], 'desc');
    personDetailTab = pickOne(settings.detailTab, ['photos', 'folders'], 'photos');
    browseView = viewMode = pickOne(settings.browseView || settings.peopleView || settings.detailView, ['grid', 'list', 'wall'], 'grid');
    browseSort = pickOne(settings.browseSort, ['name', 'date', 'size', 'count', 'people'], 'name');
    browseDir = pickOne(settings.browseDir, ['asc', 'desc'], 'asc');
    detailView = viewMode;
    detailSort = pickOne(settings.detailSort, ['name', 'date', 'size', 'folder'], 'date');
    detailDir = pickOne(settings.detailDir, ['asc', 'desc'], 'desc');
    detailFSort = pickOne(settings.detailFSort, ['name', 'count', 'rate'], 'count');
    detailFDir = pickOne(settings.detailFDir, ['asc', 'desc'], 'desc');
    browseDensity = pickOne(settings.browseDensity, ['compact', 'normal', 'comfy'], 'normal');
    detailDensity = pickOne(settings.detailDensity, ['compact', 'normal', 'comfy'], 'normal');
    peopleView = viewMode;
    peopleType = pickOne(settings.peopleType, ['all', 'image', 'video'], 'all');
    peopleDensity = pickOne(settings.peopleDensity, ['compact', 'normal', 'comfy'], 'normal');
    toolsOpen = settings.toolsOpen !== false;
    listColWidths = { ...(settings.listColWidths || {}) };
    layoutLeft = clampColWidth(settings.layoutLeft, 190, 560, 258);
    layoutRight = clampColWidth(settings.layoutRight, 240, 680, 320);
    collapseLeft = settings.collapseLeft === true;
    collapseRight = settings.collapseRight === true;
    applyPanelCollapse();
    if (typeof applyTheme === 'function') applyTheme(settings.theme);
  }
  const clampColWidth = (value, min, max, fallback) => {
    const number = Math.round(Number(value));
    if (!Number.isFinite(number) || number <= 0) return fallback;
    return Math.min(max, Math.max(min, number));
  };
  // 三栏宽度：把值写到 .layout 的 CSS 变量上，左右两栏各有一个拖拽热区。
  function applyLayoutWidths() {
    const layout = document.querySelector('.layout');
    if (!layout) return;
    const maxLeft = Math.max(190, Math.min(560, window.innerWidth - layoutRight - 420));
    const left = Math.min(maxLeft, layoutLeft);
    const maxRight = Math.max(240, Math.min(680, window.innerWidth - left - 420));
    const right = Math.min(maxRight, layoutRight);
    layout.style.setProperty('--col-left', `${left}px`);
    layout.style.setProperty('--col-right', `${right}px`);
  }
  // 左右栏收起：只改变布局类，宽度设置保持不变，展开后回到原来的栏宽。
  let collapseLeft = false, collapseRight = false;
  function applyPanelCollapse() {
    const layout = document.querySelector('.layout');
    if (layout) {
      layout.classList.toggle('collapse-left', collapseLeft);
      layout.classList.toggle('collapse-right', collapseRight);
    }
    const leftKnob = document.querySelector('.fold-knob[data-fold="left"]');
    const rightKnob = document.querySelector('.fold-knob[data-fold="right"]');
    if (leftKnob) leftKnob.title = `${collapseLeft ? '展开' : '收起'}左侧文件源（Ctrl+[）`;
    if (rightKnob) rightKnob.title = `${collapseRight ? '展开' : '收起'}右侧预览（Ctrl+]）`;
  }
  function setCollapse(side, collapsed) {
    if (side === 'left') collapseLeft = collapsed; else collapseRight = collapsed;
    applyPanelCollapse();
    saveSettings(side === 'left' ? { collapseLeft } : { collapseRight });
  }
  const pickOne = (value, allowed, fallback) => allowed.includes(value) ? value : fallback;
  // 过滤路人阈值：允许 0（不过滤）到 50 的整数，手输也认，不再限定几个固定档位
  const FACE_FILTER_MAX = 50;
  const clampFaceFilter = (value, fallback = 3) => {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(FACE_FILTER_MAX, Math.max(0, Math.round(num)));
  };
  let db = {sources: [], assets: [], folders: [], people: [], settings: {includeFolderOnMatch: false}};
  let view = 'browse', type = pickOne(settings.mediaType, ['all', 'image', 'video'], 'all'), activeSource = null, activeFolder = null, activePerson = null, currentJob = null, currentJobSource = null, showIgnoredPeople = settings.showIgnored === true, personFaceFilter = clampFaceFilter(settings.faceFilter, 3), personSort = settings.sortPerson || 'media-desc', selectedMergePeople = new Set(), folderSort = pickOne(settings.sortFolder, ['count', 'name', 'date'], 'count'), folderDir = pickOne(settings.dirFolder, ['asc', 'desc'], 'desc');
  let personDetail = false, personDetailTab = pickOne(settings.detailTab, ['photos', 'folders'], 'photos'), personFolderData = null, personFolderLoading = false, transfer = null, detailFolder = null;
  let layoutLeft = 258, layoutRight = 320;
  let viewMode = pickOne(settings.browseView || settings.peopleView || settings.detailView, ['grid', 'list', 'wall'], 'grid');
  let browseView = viewMode, browseSort = pickOne(settings.browseSort, ['name', 'date', 'size', 'count', 'people'], 'name'), browseDir = pickOne(settings.browseDir, ['asc', 'desc'], 'asc');
  let browsePath = '.', browseSel = new Set(), browseOpen = new Set(['.']), browseAnchor = null, browseDialogState = null, dirIndexCache = null, dirIndexKey = '', treeAllOpen = false, treeActivePath = '', treeRenderKey = '';
  let detailView = viewMode, detailSort = pickOne(settings.detailSort, ['name', 'date', 'size', 'folder'], 'date'), detailDir = pickOne(settings.detailDir, ['asc', 'desc'], 'desc');
  let detailFSort = pickOne(settings.detailFSort, ['name', 'count', 'rate'], 'count'), detailFDir = pickOne(settings.detailFDir, ['asc', 'desc'], 'desc');
  let browseDensity = pickOne(settings.browseDensity, ['compact', 'normal', 'comfy'], 'normal'), detailDensity = pickOne(settings.detailDensity, ['compact', 'normal', 'comfy'], 'normal');
  let peopleView = viewMode, peopleType = pickOne(settings.peopleType, ['all', 'image', 'video'], 'all'), peopleDensity = pickOne(settings.peopleDensity, ['compact', 'normal', 'comfy'], 'normal');
  let toolsOpen = settings.toolsOpen !== false;
  // 清晰度筛选：按短边判定，方便把低分辨率图片筛出来清理。
  const RES_LIMITS = { all: 0, sd: 720, fhd: 1080, qhd: 1440, uhd: 2160 };
  const RES_MIN = { uhdplus: 2160 };
  let resFilter = pickOne(settings.resFilter, ['all', 'sd', 'fhd', 'qhd', 'uhd', 'uhdplus'], 'all');
  let resJobId = null, resProgress = null;  // 后端改成串行队列后，同一时刻只有一个任务真正在跑；但排队中的任务也会被轮询，
  // 所以进度条只让「当前运行的那个任务」写入，避免两个轮询互相覆盖、数字来回跳。
  let reclusterJobId = null, reclusterProgress = null;
  let progressOwner = null, progressOwnerSource = null;
  function paintJobProgress(jobId, percent, text, sourceId) {
    if (!jobId) return false;
    const ownerSource = sourceId === undefined ? activeSource : sourceId;
    // 任务属于别的文件源时，连占用进度条都不允许：当前库不该看到它的百分比和文案。
    if (ownerSource && activeSource && ownerSource !== activeSource) return false;
    if (!progressOwner) { progressOwner = jobId; progressOwnerSource = ownerSource || null; }
    if (progressOwner !== jobId) {
      // 进度条属于别的文件源的任务时，当前文件源不让它继续占用：切到哪个库就只显示哪个库的进度。
      const ownerVisible = !progressOwnerSource || progressOwnerSource === activeSource;
      const nextVisible = !ownerSource || ownerSource === activeSource;
      if (ownerVisible || !nextVisible) return false;
      progressOwner = jobId;
      progressOwnerSource = ownerSource || null;
    }
    if (typeof percent === 'number' && Number.isFinite(percent)) setProgress(Math.max(0, Math.min(100, percent)));
    // 长任务进度与文案以右下角全局任务队列面板为准，不再占用顶部状态条刷屏。
    return true;
  }
  function releaseJobProgress(jobId) {
    if (progressOwner === jobId) { progressOwner = null; progressOwnerSource = null; }
  }
  // 切换文件源后立刻把不属于当前源的进度条清掉，不用等下一次轮询。
  function hideForeignProgress() {
    if (progressOwner && progressOwnerSource && activeSource && progressOwnerSource !== activeSource) { setProgress(0); setStatus(''); }
    clearSyncBusy();
  }

  // ---- 全局任务队列：重任务（识别/分类/扫描/分辨率/清理/校准）统一在此展示；终态停留 3 秒后自动清除，不留历史 ----
  const TASK_KIND_LABELS = { recognize: '人脸识别', category: '智能分类', duplicate: '重复扫描', resolution: '读取分辨率', 'dupe-delete': '文件清理', calibration: '校准', recluster: '重新识别' };
  const TASK_CLEAR_MS = 3000;
  const taskQueue = new Map(); // jobId -> 任务条目
  const TASK_PANEL_KEY = 'shiguang-task-panel.open';
  let taskPanelOpen = true;
  try { taskPanelOpen = localStorage.getItem(TASK_PANEL_KEY) !== 'closed'; } catch { /* 忽略 */ }
  function sourceLabelOf(sourceId) { return (db.sources || []).find(s => s.id === sourceId)?.label || sourceId || '全部文件源'; }
  function normalizeTaskJob(job) {
    const kind = job.kind || 'task';
    const total = Number(job.total ?? job.progress?.total ?? 0);
    const processed = Number(job.processed ?? job.progress?.done ?? 0);
    return {
      id: job.id, kind, label: TASK_KIND_LABELS[kind] || kind || '任务',
      sourceId: job.sourceId || '', sourceLabel: sourceLabelOf(job.sourceId),
      status: job.status, total, processed, faces: job.faces, errors: job.errors,
      current: job.current || '', message: job.message || '', error: job.error || null,
      queued: job.status === 'queued', queuePosition: Number(job.queuePosition || 0),
    };
  }
  function syncTaskFromJob(job) {
    if (!job || !job.id) return;
    const entry = normalizeTaskJob(job);
    const active = ['queued', 'running'].includes(entry.status);
    if (active) { taskQueue.set(entry.id, entry); }
    else if (taskQueue.has(entry.id)) { taskQueue.set(entry.id, entry); scheduleTaskClear(entry.id); }
    renderTaskQueue();
  }
  function scheduleTaskClear(jobId) {
    setTimeout(() => { taskQueue.delete(jobId); renderTaskQueue(); }, TASK_CLEAR_MS);
  }
  const TASK_GROUP_ORDER = ['recognize', 'category', 'recluster', 'duplicate', 'resolution', 'dupe-delete', 'calibration'];
  function taskRowHtml(t) {
    const pct = t.total ? Math.round(t.processed / t.total * 100) : (t.status === 'running' ? 0 : 100);
    const state = t.status === 'queued' ? 'queued' : t.status === 'running' ? 'running' : t.status === 'completed' ? 'done' : t.status === 'failed' ? 'failed' : 'cancelled';
    const stateText = { queued: '排队中', running: '进行中', done: '完成', failed: '失败', cancelled: '已取消' }[state];
    const progressText = t.total ? `${t.processed}/${t.total}` : (t.faces ? `${t.faces} 张人脸` : '');
    const sub = t.status === 'queued' ? (t.message || `排队中，前面还有 ${t.queuePosition} 个`) : (t.current || t.message || '');
    const err = t.error ? esc(t.error) : '';
    return `<div class="task-row task-${state}">
      <span class="task-dot"></span>
      <div class="task-main">
        <div class="task-line1"><span class="task-kind">${esc(t.label)}</span><span class="task-src">${esc(t.sourceLabel)}</span><span class="task-state">${stateText}</span></div>
        <div class="task-bar"><i style="width:${pct}%"></i></div>
        <div class="task-line2"><span class="task-progress">${esc(progressText)}</span><span class="task-sub">${esc(sub)}</span></div>
        ${err ? `<div class="task-err">${err}</div>` : ''}
      </div>
    </div>`;
  }
  function renderTaskQueue() {
    const panel = $('taskPanel'); if (!panel) return;
    const list = $('taskPanelList'); if (!list) return;
    const entries = [...taskQueue.values()];
    const active = entries.filter(t => ['queued', 'running'].includes(t.status));
    const fabCount = $('taskFabCount');
    if (fabCount) fabCount.textContent = active.length ? String(active.length) : '';
    const panelCount = $('taskPanelCount');
    if (panelCount) panelCount.textContent = entries.length ? `${entries.length} 项` : '';
    panel.classList.toggle('has-task', entries.length > 0);
    panel.classList.toggle('running', active.length > 0);
    if (!entries.length) { list.innerHTML = '<div class="task-empty">当前没有进行中的任务</div>'; return; }
    const groups = new Map();
    for (const t of entries) { if (!groups.has(t.kind)) groups.set(t.kind, []); groups.get(t.kind).push(t); }
    const html = [];
    for (const kind of TASK_GROUP_ORDER) {
      const items = groups.get(kind); if (!items || !items.length) continue;
      html.push(`<div class="task-group"><div class="task-group-head">${esc(TASK_KIND_LABELS[kind] || kind)}</div>`);
      for (const t of items) html.push(taskRowHtml(t));
      html.push('</div>');
    }
    list.innerHTML = html.join('');
  }
  function setTaskPanelOpen(open) {
    taskPanelOpen = open;
    const panel = $('taskPanel'); if (panel) panel.dataset.open = open ? 'true' : 'false';
    try { localStorage.setItem(TASK_PANEL_KEY, open ? 'open' : 'closed'); } catch { /* 忽略 */ }
  }
  // 面板是静态容器，不随 render 重建：直接绑定收纳/展开并应用上次的折叠状态。
  (function bindTaskPanel() {
    const panel = $('taskPanel'); if (!panel) return;
    panel.dataset.open = taskPanelOpen ? 'true' : 'false';
    $('taskFab')?.addEventListener('click', () => setTaskPanelOpen(true));
    $('taskCollapse')?.addEventListener('click', () => setTaskPanelOpen(false));
  })();

  // 后端是全局串行队列：已有任务在跑时新任务只会排队，必须当场告诉用户，不能装作已在运行。
  function notifyQueued(result, label) {
    if (!result || !result.queued) return false;
    const ahead = Number(result.ahead || 0), who = result.waitingFor || '当前任务';
    const text = `已有「${who}」在运行，${label}已排队${ahead > 0 ? `（前面还有 ${ahead} 个）` : ''}，当前任务结束后自动开始`;
    setStatus(text); toast(text, 3600); return true;
  }
  const assetDims = (asset) => (asset && asset.width > 0 && asset.height > 0 ? { w: Math.round(asset.width), h: Math.round(asset.height) } : null);
  const dimsText = (asset) => { const d = assetDims(asset); return d ? `${d.w}×${d.h}` : ''; };
  const shortSide = (asset) => { const d = assetDims(asset); return d ? Math.min(d.w, d.h) : 0; };
  // 低清档按「短边 < N」筛，最后一档反过来按「短边 ≥ 4K」筛高清。
  const resMatch = (asset) => {
    if (RES_MIN[resFilter]) return shortSide(asset) >= RES_MIN[resFilter];
    const limit = RES_LIMITS[resFilter] || 0;
    return !limit || (shortSide(asset) > 0 && shortSide(asset) < limit);
  };
  const resFilterActive = () => RES_LIMITS[resFilter] > 0 || Boolean(RES_MIN[resFilter]);
  const resFilterText = () => (RES_MIN[resFilter] ? `≥${RES_MIN[resFilter] === 2160 ? '4K' : RES_MIN[resFilter] + 'p'}` : `${RES_LIMITS[resFilter]}p 以下`);
  // 智能分类：与人脸识别并列的独立视图，只按图片内容归类，不做人物区分。
  const CATEGORY_KEYS = ['landscape', 'plant', 'food', 'animal', 'digital', 'person', 'selfie', 'group', 'anime', 'art', 'architecture', 'scan', 'receipt', 'card', 'qrcode', 'other'];
  const CATEGORY_LABELS = { landscape: '风景', plant: '植物', food: '美食', animal: '动物', digital: '数码', person: '人物', selfie: '自拍', group: '合影', anime: '二次元', art: '人文', architecture: '建筑', scan: '文字', receipt: '票据', card: '卡证', qrcode: '二维码', other: '其他' };
  let smartData = null, smartCategory = null, smartLoading = false, smartJobId = null, smartProgress = null;
  // 顶栏「智能分类」后的张数：分类结果整包只在进入该选项卡时拉，这里单独缓存一份轻量总数，
  // 让没切过去的选项卡也能显示张数（{ sourceId, total }）。
  let smartCountCache = null;
  // 人脸识别是否正在跑：按钮在人脸识别视图栏里，随 renderContext 重建，靠这个标记维持「识别中」状态
  let personBusy = false, personBusySource = null;
  // 识别进行中的阶段性预览（每批人脸先聚一次，只用于提前看效果，完成后由正式结果替换）
  let recogLive = null; // 识别进行中的实时人物分组快照（来自 /api/recognition/live）
  // 重复清理：不预扫描，点按钮才分析；keeps 记录每组用户指定的保留项，skips 记录被用户取消勾选的文件
  let dupeData = null, dupeJobId = null, dupeProgress = null, dupeKeeps = new Map(), dupeSkips = new Set(), dupeForced = new Set(), dupeLimit = 30, dupeType = 'all';
  let dupeDelete = null, dupeDeleteTimer = null;
  // 搜索固定只看当前目录，想搜别处就自己进那个目录；不再做范围切换。
  let searchQuery = '', personQuery = '';
  // 全局导航历史：跨浏览/人物/分类的后退前进位置快照；切换文件源时清空。
  let globalHistory = [], gPos = -1;
  // 右键手势：按住拖动左右滑后退/前进，上下滑翻页/滚动；轻点仍走现有右键菜单。
  let gesture = null;
  let gestureDoneAt = 0;
  let clipboard = null, lastIssueDetail = null;
  let diskDirs = new Map(), diskDirsVersion = 0, diskDirsLoading = new Set(), lastDiskSourceKey = null, diskDirsPendingRedraw = false;
  let listColWidths = { ...(settings.listColWidths || {}) };
  let personSel = new Set(), personAnchor = null, personSelectMode = false, mergeAnchor = null;
  const selectedOrganizationAssets = new Set();
  let organizationDialogState = null;
  let mergeSuggestions = [], mergeSuggestLoading = false, mergeSuggestLoadedFor = '', mergeSuggestExpanded = false, suggestWeakOpen = false;
  let suggestPair = null, suggestPairFaces = null;
  const SUGGEST_SKIP_KEY = 'shiguang-xieying.suggestion-skip.v1';

  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  const pathQuery = value => encodeURIComponent(String(value || ''));
  // 普通单击：已有选择时并入，不退出多选；空选择时单选。勾选框 / Ctrl 单击切换，Shift 做范围选择，右键点未选项并入当前多选。
  const assetById = id => (db.assets || []).find(a => a.id === id);
  const activeSourceObj = () => (db.sources || []).find(s => s.id === activeSource);
  const sourceAssets = () => (db.assets || []).filter(a => !activeSource || a.sourceId === activeSource);
  const ignoredAsPerson = item => ({...item, id: item.personId || item.id, ignored: true, faceCount: item.faceCount || item.faceKeys?.length || 0, assetIds: item.assetIds || [], folders: item.folders || []});
  const personRecords = () => { const active = db.people || [], ids = new Set(active.map(person => person.id)); return [...active, ...(db.ignoredPeople || []).filter(item => !ids.has(item.personId || item.id)).map(ignoredAsPerson)]; };
  const livePeopleNow = () => (recogLive && recogLive.sourceId === activeSource ? (recogLive.people || []) : []);
  const activePersonObj = () => personRecords().find(person => person.id === activePerson) || livePeopleNow().find(person => person.id === activePerson) || null;
  const personIgnored = person => Boolean(person?.ignored);
  // 只有"归属者确实也把这张图算进自己的素材"时，才算已归到别处；
  // 否则旧编号残留会让新分组的张数被算成 0，进而被"过滤路人"整组隐藏。
  let ownerRef = null, ownerMap = new Map();
  const ownerAssets = () => { if (ownerRef !== db.people) { ownerRef = db.people; ownerMap = new Map((db.people || []).map(person => [person.id, new Set(person.assetIds || [])])); } return ownerMap; };
  const ownerMovedElsewhere = (asset, personId) => {
    const owner = asset.organizationOwnerCategoryId;
    if (!owner || owner === personId) return false;
    const set = ownerAssets().get(owner);
    return Boolean(set && set.has(asset.id));
  };
  const sourceById = id => (db.sources || []).find(source => source.id === id);
  const folderLabel = (folder, sourceId = activeSource) => folder === '.' ? (sourceById(sourceId)?.label || activeSourceObj()?.label || '根目录') : folder;
  const personMediaAssets = person => { const out = []; for (const id of person.assetIds || []) { const asset = assetLookup(id); if (!asset) continue; if (ownerMovedElsewhere(asset, person.id)) continue; if (peopleType !== 'all' && asset.type !== peopleType) continue; out.push(asset); } return out; };
  // 类型筛选统一按“当前类型下的素材数”，卡片、排序、空状态都用同一口径。
  const personMediaWord = () => peopleType === 'video' ? '视频' : peopleType === 'image' ? '图片' : '媒体';
  const personMediaUnit = (count) => peopleType === 'video' ? `${count} 个视频` : peopleType === 'image' ? `${count} 张图片` : `${count} 个媒体`;
  let personCountRef = null, personCountType = null, personCountMap = new Map();
  function personMediaCount(person) {
    if (personCountRef !== db.assets || personCountType !== peopleType) { personCountRef = db.assets; personCountType = peopleType; personCountMap = new Map(); }
    if (personCountMap.has(person.id)) return personCountMap.get(person.id);
    let count = 0;
    for (const id of person.assetIds || []) {
      const asset = assetLookup(id);
      if (!asset) continue;
      if (ownerMovedElsewhere(asset, person.id)) continue;
      if (peopleType !== 'all' && asset.type !== peopleType) continue;
      count += 1;
    }
    personCountMap.set(person.id, count);
    return count;
  }
  const scopedAssets = () => { const person = activePersonObj(); if (!person) return sourceAssets(); return personMediaAssets(person); };
  const personInSource = person => !activeSource || person.sourceId === activeSource || (person.sourceIds || []).includes(activeSource) || personMediaAssets(person).some(asset => asset.sourceId === activeSource);
  // 整理出去的人物：名下所有媒体都已搬进整理目录（organized-category），在普通文件源里不该再占一个卡片位。
  const isManagedSource = sourceId => sourceById(sourceId)?.kind === 'organized-category';
  const personOrganizedOut = person => {
    const assets = (person.assetIds || []).map(assetLookup).filter(Boolean);
    return assets.length > 0 && assets.every(asset => isManagedSource(asset.sourceId));
  };
  const peopleInScope = () => {
    // 识别进行中：直接显示实时分组，卡片会随进度逐步追加/合并，完成后自动换成落库结果。
    const live = recogLive && recogLive.sourceId === activeSource ? recogLive.people : null;
    if (live && live.length) return live;
    const includeOrganizedOut = isManagedSource(activeSource);
    return personRecords().filter(personInSource).filter(person => includeOrganizedOut || !personOrganizedOut(person));
  };
  const activePersonOrganizedOut = () => Boolean(activePerson) && !isManagedSource(activeSource) && (() => { const person = personRecords().find(item => item.id === activePerson); return person ? personOrganizedOut(person) : false; })();
  // 切换/移除文件源后的兜底：只落回普通文件源，绝不自动跳到整理目录（人物分类）。
  const fallbackSourceId = () => ([...(db.sources || [])].reverse().find(source => source.kind !== 'organized-category')?.id) || null;
  const setStatus = (message, kind = '') => { $('status').textContent = message; $('status').className = `status ${kind}`; };
  const setProgress = value => { const n = Math.max(0, Math.min(100, Number(value) || 0)); $('progressBar').style.width = `${n}%`; };
  // 同步批量操作（搬运/整理/删除等）的忙碌态：不走 job 轮询那套 progressOwner，避免与识别/分类进度互相覆盖。
  let syncBusy = false;
  function setSyncBusy(label) {
    syncBusy = true;
    const bar = $('progressBar');
    if (bar) { bar.classList.add('indeterminate'); bar.style.width = '40%'; }
    if (label) setStatus(label);
  }
  function clearSyncBusy() {
    syncBusy = false;
    const bar = $('progressBar');
    if (bar) { bar.classList.remove('indeterminate'); bar.style.width = '0%'; }
  }
  // 已在忙时拦截重复触发，返回 true 表示应中止本次操作。
  function syncBusyBlock() { if (syncBusy) { setStatus('正在处理上一批，请稍候…'); return true; } return false; }
  // 媒体接口统一挂在 /api 下，避免浏览器把 /thumbnail 当成静态资源请求。
  const mediaUrl = (endpoint, asset) => `/api/${endpoint}?path=${pathQuery(asset.path)}`;

  function syncViewTabs(next) {
    document.querySelectorAll('[data-view]').forEach(button => button.classList.toggle('active', button.dataset.view === next));
    const smartBox = $('smartBox');
    if (smartBox) smartBox.classList.toggle('active', next === 'smart');
    const dupeBox = $('dupeBox');
    if (dupeBox) dupeBox.classList.toggle('active', next === 'dupes');
  }
  const LAST_VIEWS = ['browse', 'people', 'smart', 'dupes', 'media', 'folders'];
  function persistLastState() {
    const v = LAST_VIEWS.includes(view) ? view : 'browse';
    saveSettings({ lastSource: activeSource || '', lastView: v, lastFolder: browsePath || '.' });
  }
  function setView(next, options = {}) {
    view = next;
    syncViewTabs(next);
    if (next === 'dupes' && !dupeData) loadDupes();
    if (next === 'smart' && !smartData) loadSmart();
    // 切到人物视图时先拉一次实时快照：本窗口发起的任务、刷新前就在跑的任务都能直接接上。
    if (next === 'people') scheduleRecogLive(activeSource, 120);
    // 需要紧接着改别的状态再统一渲染时（比如点了左树目录要跳到浏览视图的某个目录），用 render:false 省掉一次重绘。
    if (options.render !== false) render();
  }
  function refreshScope() {
    const source = activeSourceObj();
    const person = activePersonObj();
    $('crumbSource').textContent = source ? (source.label || source.path) : '全部文件源';
    $('crumbFolder').textContent = personDetail && person
      ? `人物：${person.name || '待确认人物'}`
      : view === 'smart'
        ? (smartCategory ? `智能分类：${CATEGORY_LABELS[smartCategory] || '其他'}` : '智能分类')
        : activeFolder ? `文件夹：${activeFolder}` : (view === 'people' ? '人物候选' : '全部媒体');
    $('crumbFolder').dataset.detail = personDetail ? '1' : '';
  }
  // 「包含命中文件夹」是文件源级选项：不同相册的存放习惯不同（有的按人物分文件夹，有的按日期）。
  const FOLDER_OPT_TIP = '适用于按人物分好文件夹的相册（例如「爸爸」「妈妈」各一个文件夹）。开启后，识别到某人时，这个人在该文件夹里命中占比 ≥80% 且至少 2 条时，文件夹才整份算进这个人物分组——文件夹里的其它照片、视频也会一起出现并计入张数，移动、复制、一键整理都按整份文件夹走；目录本身只有 1 个文件时不受 2 条限制，命中即整份计入。占比不够的目录（例如 37 个视频的混合目录只认出 1 条）只算真正命中的那几条，避免把整目录别人的素材并进来。勾选/取消勾选立即生效，不需要重跑识别。关闭后只按真正命中人脸的照片归类。';
  function renderSources() {
    const sources = (db.sources || []).filter(source => source.kind !== 'organized-category');
    $('sources').innerHTML = sources.length ? sources.map(source => {
      const assets = (db.assets || []).filter(a => a.sourceId === source.id);
      const count = assets.length, videos = assets.filter(a => a.type === 'video').length;
      const firstAsset = assets[0];
      const thumb = firstAsset ? mediaUrl('thumbnail', firstAsset) : '';
      return `<div class="source-card ${activeSource === source.id ? 'active' : ''}" data-source="${esc(source.id)}" draggable="true" title="拖动可调整顺序">
        <div class="source-top"><div class="source-ico">${thumb ? `<img src="${esc(thumb)}" alt="" onerror="this.style.display='none'">` : ''}<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z"/><circle cx="9" cy="9" r="1.6"/><path d="M3 15l5-4 4 3 4-3 5 4"/></svg></div><div><div class="source-name"><span>${esc(source.label || source.path)}</span><span class="count">${count} 项${videos ? ` · ${videos} 视频` : ''}</span></div><div class="source-path">${esc(source.path)}</div></div></div>
        <div class="source-actions"><button class="sourceRescan" data-source="${esc(source.id)}">重新扫描</button><button class="removeSource" data-source="${esc(source.id)}">移除</button></div>
      </div>`;
    }).join('') : '<div class="sub">还没有文件源，请选择一个文件夹。</div>';
  }
  function folderRows() {
    const assets = scopedAssets(), counts = new Map(), dates = new Map();
    assets.forEach(asset => { const key = activePerson ? `${asset.sourceId}|${asset.folder || '.'}` : (asset.folder || '.'); counts.set(key, (counts.get(key) || 0) + 1); const d = Date.parse(asset.modifiedAt || ''); if (Number.isFinite(d) && d > (dates.get(key) || 0)) dates.set(key, d); });
    if (activePerson) return [...counts.entries()].map(([key, count]) => { const [sourceId, relativePath] = key.split('|'); return { sourceId, relativePath, displayName: folderLabel(relativePath, sourceId), count, dateMs: dates.get(key) || 0 }; });
    const folderSourceId = activeSource || null;
    const folders = (db.folders || []).filter(folder => !folderSourceId || folder.sourceId === folderSourceId).filter(folder => counts.has(folder.relativePath || folder.folder || '.'));
    const rows = folders.length ? folders : [...counts.keys()].map(folder => ({relativePath: folder, displayName: folderLabel(folder, folderSourceId), sourceId: folderSourceId}));
    return rows.map(folder => ({...folder, displayName: folderLabel(folder.relativePath || folder.folder || '.', folder.sourceId), count: counts.get(folder.relativePath || folder.folder || '.') || 0, dateMs: dates.get(folder.relativePath || folder.folder || '.') || 0}));
  }
  // 旧的“文件夹浏览”视图入口已下线（浏览视图接管了目录导航），这里保留函数供历史路径兜底，
  // 但不再有界面入口；后续若要彻底删除，需同步清掉 #folderSort / #folderDir 的事件分支。
  function renderFolders() {
    const rows = folderRows(); setContentClass('');
    const dir = folderDir === 'asc' ? 1 : -1;
    const sorted = [...rows].sort((a, b) => {
      if (folderSort === 'count') return (a.count - b.count) * dir;
      if (folderSort === 'date') return ((a.dateMs || 0) - (b.dateMs || 0)) * dir;
      return String(a.displayName || '').localeCompare(String(b.displayName || ''), 'zh') * dir;
    });
    const person = activePersonObj();
    const context = person ? `<div class="folder-context">当前人物：${esc(person.name || '待确认人物')} · 按文件夹查看命中媒体<button data-action="clear-person">返回人物列表</button></div>` : '';
    $('content').innerHTML = context + (sorted.length ? sorted.map(folder => `<div class="folder" data-folder="${esc(folder.relativePath || folder.folder || '.') }" data-source="${esc(folder.sourceId || '')}">📁 ${esc(folder.displayName || folder.relativePath || '.')}<span class="folder-count">${folder.count} 项</span><div class="sub">${esc(sourceById(folder.sourceId)?.label || '')}${folder.sourceId ? ' · ' : ''}${esc(folder.relativePath || folder.folder || '.')}${folder.dateMs ? ' · 更新 ' + esc(new Date(folder.dateMs).toLocaleDateString('zh-CN')) : ''}</div></div>`).join('') : '<div class="empty">暂无文件夹。扫描文件源后会在这里保留目录结构。</div>');
  }
  function faceUrlOf(pathValue, box, frameIndex) {
    if (!pathValue || !Array.isArray(box) || box.length !== 4) return '';
    const frame = frameIndex === null || frameIndex === undefined || frameIndex === '' ? NaN : Number(frameIndex);
    return `/api/face-preview?path=${pathQuery(pathValue)}&x=${encodeURIComponent(box[0])}&y=${encodeURIComponent(box[1])}&w=${encodeURIComponent(box[2])}&h=${encodeURIComponent(box[3])}${Number.isFinite(frame) ? `&frame=${encodeURIComponent(frame)}` : ''}`;
  }
  window.faceImgFail = function (img, kind) {
    if (!img.dataset.retried) {
      img.dataset.retried = '1';
      const src = img.dataset.src || img.getAttribute('src') || '';
      img.dataset.src = src;
      setTimeout(() => { img.src = `${src}${src.includes('?') ? '&' : '?'}retry=1`; }, 400);
      return;
    }
    if (kind === 'main') {
      const fallback = document.createElement('div');
      fallback.className = 'cmp-miss';
      fallback.textContent = '这张脸预览生成失败';
      img.replaceWith(fallback);
    } else img.remove();
  };
  function personFaceUrl(person) {
    if (person.representativeFaceUrl) return person.representativeFaceUrl;
    const direct = faceUrlOf(person.representativePath, person.representativeBox, person.representativeFrameIndex ?? person.frameIndex);
    if (direct) return direct;
    const asset = assetById(person.representativeAssetId || (person.assetIds || [])[0]); return asset ? mediaUrl('thumbnail', asset) : '';
  }
  let assetLookupRef = null, assetLookupMap = new Map();
  function assetLookup(id) {
    if (assetLookupRef !== db.assets) { assetLookupRef = db.assets; assetLookupMap = new Map((db.assets || []).map(asset => [asset.id, asset])); }
    return assetLookupMap.get(id);
  }
  let personTypeRef = null, personTypeMap = new Map();
  function personTypeFlags(person) {
    if (personTypeRef !== db.assets) { personTypeRef = db.assets; personTypeMap = new Map(); }
    if (personTypeMap.has(person.id)) return personTypeMap.get(person.id);
    const flags = { image: false, video: false };
    for (const id of person.assetIds || []) {
      const asset = assetLookup(id);
      if (!asset) continue;
      if (asset.type === 'video') flags.video = true; else flags.image = true;
      if (flags.image && flags.video) break;
    }
    personTypeMap.set(person.id, flags);
    return flags;
  }
  function personRowsFor(list) {
    return list.map(person => {
      const ignored = personIgnored(person);
      const assets = personMediaAssets(person);
      const mediaCount = assets.length;
      const folderNames = [...new Set(assets.map(asset => !asset.folder || asset.folder === '.' ? '根目录' : asset.folder.split(/[\\/]/).pop()))];
      const folderText = folderNames.length === 1 ? `文件夹：${folderNames[0]}` : `${folderNames.length} 个文件夹`;
      return { person, ignored, mediaCount, folderNames, folderText, src: personFaceUrl(person) };
    });
  }
  function personIsAnchor(person) {
    const named = person.name && !/^待确认人物\s*\d+$/.test(String(person.name));
    return named || (Array.isArray(person.mergedIds) && person.mergedIds.length > 0);
  }
  function personActionsHtml(row) {
    const person = row.person;
    if (person.partial) return '<div class="person-actions"><span class="person-live-hint">识别中，完成后可命名 / 忽略 / 导出</span></div>';
    return '';
  }
  // 识别进行中：后端每聚一次就把「人物分组」快照发过来，这里直接把它当人物列表渲染，随进度逐步追加/合并。
  // 只要人物视图开着就自己续期拉取，不依赖本窗口发起的任务（刷新页面、后台已在跑的任务也能接上）。
  const RECOG_LIVE_INTERVAL = 2500;
  let recogLiveBusy = false, recogLiveTimer = null, recogLivePending = '';
  function syncRecogLive(job) {
    const running = job && ['queued', 'running'].includes(job.status) && job.sourceId;
    if (!running) { clearRecogLive(); return; }
    // 只追当前文件源的识别，别的库在跑不在这里拉快照。
    if (activeSource && job.sourceId !== activeSource) return;
    // 已经有一条拉取链在跑就别再叠一条（自己续期的那个循环会持续更新）。
    if (recogLiveTimer || recogLiveBusy) return;
    scheduleRecogLive(job.sourceId, 300);
  }
  function scheduleRecogLive(sourceId, delay = RECOG_LIVE_INTERVAL) {
    const target = sourceId || activeSource;
    if (!target) return;
    clearTimeout(recogLiveTimer);
    recogLiveTimer = setTimeout(() => { recogLiveTimer = null; queueRecogLive(target); }, delay);
  }
  function queueRecogLive(sourceId) {
    const target = sourceId || activeSource;
    if (!target) return;
    if (recogLiveBusy) { recogLivePending = target; return; }
    recogLiveBusy = true;
    fetch(`/api/recognition/live?sourceId=${encodeURIComponent(target)}`).then(readJson).then(snapshot => {
      recogLiveBusy = false;
      const pending = recogLivePending; recogLivePending = '';
      applyRecogLive(snapshot, target);
      if (pending) { queueRecogLive(pending); return; }
      // 还在识别就继续追；离开人物视图或任务结束后停掉，切回来时 setView 会重新接上。
      if (snapshot && snapshot.status === 'running' && (view === 'people' || currentJob)) scheduleRecogLive(target);
    }).catch(() => { recogLiveBusy = false; });
  }
  function applyRecogLive(snapshot, sourceId) {
    // 快照回来时用户可能已经切库了，别把上一个库的临时分组和进度写进来。
    if (activeSource && sourceId && sourceId !== activeSource) return;
    const live = snapshot && snapshot.status === 'running' && Array.isArray(snapshot.people) && snapshot.people.length;
    const next = live ? snapshot : null;
    const changed = (next?.at || '') !== (recogLive?.at || '') || (next?.groups || 0) !== (recogLive?.groups || 0);
    recogLive = next ? { ...next, sourceId: next.sourceId || sourceId } : null;
    // 临时分组随快照消失（合并/定稿）时，正停在该分组详情里的人退回列表，别停在空页面。
    if (!recogLive && String(activePerson || '').startsWith('live:')) { activePerson = null; personDetail = false; refreshScope(); }
    // 识别进度只走库内状态条：自己发起的任务有轮询在写，别处发起的（比如另一个窗口）在这里补上。
    if (recogLive && recogLive.sourceId === activeSource && !currentJob && view === 'people') {
      const done = Number(recogLive.processed || 0), total = Number(recogLive.total || 0);
      setStatus(`正在识别：已扫描 ${done}${total ? ` / ${total}` : ''} 张 · 检出 ${recogLive.faces || 0} 张人脸 · 当前 ${recogLive.people.length} 个临时分组，完成后定稿`);
    }
    if (!changed) return;
    // 只在人物总览里就地刷新；在人物详情/其它视图时不打断，切回来自然是最新快照。
    if (view !== 'people' || personDetail || activePerson) return;
    const snap = scrollAnchorSnapshot();
    render();
    restoreScrollAnchor(snap);
  }
  function clearRecogLive() {
    if (!recogLive) return;
    recogLive = null;
    if (view === 'people' && !personDetail && !activePerson) { const snap = scrollAnchorSnapshot(); render(); restoreScrollAnchor(snap); }
  }
  // 识别中的临时分组：可看可点，但不参与合并/命名/忽略，只在卡片上标一个「识别中」。
  const mergeBoxHtml = person => (person.partial ? '' : `<label class="person-select" title="勾选多个候选后合并为一个人"><input type="checkbox" class="selectMergePerson" data-person="${esc(person.id)}" ${selectedMergePeople.has(person.id) ? 'checked' : ''}></label>`);
  const liveBadgeHtml = person => (person.partial ? '<span class="badge live" title="识别进行中，该分组随进度变化，完成后才能命名/合并/忽略">识别中</span>' : '');
  function personCardHtml(row) {
    const person = row.person, ignored = row.ignored, mediaCount = row.mediaCount, folderNames = row.folderNames, folderText = row.folderText, src = row.src;
    return `<article class="card person${ignored ? ' ignored' : ''}${selectedMergePeople.has(person.id) ? ' merging' : ''}${person.partial ? ' live' : ''}" data-person="${esc(person.id)}"><div class="thumb">${mergeBoxHtml(person)}${src ? `<img loading="lazy" src="${esc(src)}" alt="${esc(person.name || '人物')}" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'broken',textContent:'人脸预览不可用'}))">` : '<div class="broken">没有可用的人脸裁剪图</div>'}</div><div class="meta"><div class="name">${esc(person.name || '待确认人物')}${ignored ? '（已忽略）' : ''}${liveBadgeHtml(person)}</div><div class="sub">${personMediaUnit(mediaCount)}${person.nameSource === 'folder' ? ` · 据文件夹命名${person.nameShare ? ` ${person.nameShare}%` : ''}` : ''}${person.folderIncluded ? '<span title="已开启「包含命中文件夹」：命中照片所在文件夹里的其它媒体也计入这个分组"> · 含文件夹</span>' : ''}${person.videoFaceCount ? ` · 含视频 ${person.videoFaceCount} 帧` : ''}</div>${folderNames.length ? `<div class="sub" title="${esc(folderNames.join('、'))}">${esc(folderText)}</div>` : ''}${personActionsHtml(row)}</div></article>`;
  }
  function personRowHtml(row) {
    const person = row.person, ignored = row.ignored, mediaCount = row.mediaCount, folderNames = row.folderNames, src = row.src;
    const folderCell = folderNames.length === 1 ? esc(folderNames[0]) : folderNames.length ? `${folderNames.length} 个文件夹` : '—';
    return `<tr class="${ignored ? 'ignored' : ''}${selectedMergePeople.has(person.id) ? ' merging' : ''}" data-person="${esc(person.id)}">
      <td>${person.partial ? '' : `<input type="checkbox" class="selectMergePerson" data-person="${esc(person.id)}" ${selectedMergePeople.has(person.id) ? 'checked' : ''} title="勾选多个候选后合并">`}</td>
      <td><div class="pfname">${src ? `<img class="pavatar" loading="lazy" src="${esc(src)}" alt="" onerror="this.style.visibility='hidden'">` : '<span class="pavatar ph"></span>'}<span class="pname">${esc(person.name || '待确认人物')}${ignored ? '（已忽略）' : ''}</span>${person.nameSource === 'folder' ? '<span class="namehint" title="名字来自照片所在文件夹，改名会覆盖它">文件夹</span>' : ''}${liveBadgeHtml(person)}</div></td>
      <td>${mediaCount}</td>
      <td class="pfolder" title="${esc(folderNames.join('、'))}">${folderCell}</td>
    </tr>`;
  }
  function personWallHtml(row) {
    const person = row.person, ignored = row.ignored, mediaCount = row.mediaCount, src = row.src;
    return `<div class="wcell pcell${ignored ? ' ignored' : ''}${selectedMergePeople.has(person.id) ? ' sel' : ''}" data-person="${esc(person.id)}" title="${esc(person.name || '待确认人物')}">
      <div class="wthumb" style="aspect-ratio:1 / 1">${mergeBoxHtml(person)}${src ? `<img loading="lazy" src="${esc(src)}" alt="${esc(person.name || '人物')}" onload="window.wallFit(this)" onerror="window.wallBroken(this)">` : '<div class="broken">没有人脸裁剪图</div>'}</div>
      <div class="wname"><span>${esc(person.name || '待确认人物')}${ignored ? '（已忽略）' : ''}${person.nameSource === 'folder' ? '<em class="namehint">文件夹</em>' : ''}${liveBadgeHtml(person)}</span><span class="wsub">${personMediaUnit(mediaCount)}</span></div>
    </div>`;
  }
  function renderPeople() {
    const allPeople = peopleInScope();
    const ignoredCount = allPeople.filter(personIgnored).length;
    const nameCmp = (a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh', { numeric: true });
    const sorters = {
      'media-desc': (a, b) => (personMediaCount(b) - personMediaCount(a)),
      'media-asc': (a, b) => (personMediaCount(a) - personMediaCount(b)),
      'name-asc': (a, b) => nameCmp(a, b),
      'name-desc': (a, b) => nameCmp(b, a),
    };
    const people = allPeople.filter(person => showIgnoredPeople || !personIgnored(person)).sort(sorters[personSort] || sorters['media-desc']);
    const filteredVisible = personFaceFilter ? people.filter(person => !personIgnored(person) && personMediaCount(person) < personFaceFilter).length : 0;
    const visible = personFaceFilter ? people.filter(person => personIgnored(person) || personMediaCount(person) >= personFaceFilter) : people;
    const personKeyword = personQuery.trim().toLowerCase();
    const named = personKeyword ? visible.filter(person => String(person.name || '').toLowerCase().includes(personKeyword)) : visible;
    const typed = peopleType === 'all' ? named : named.filter(person => personMediaCount(person) > 0);
    const currentIds = new Set(allPeople.map(person => person.id)); for (const pid of [...selectedMergePeople]) if (!currentIds.has(pid)) selectedMergePeople.delete(pid);
    const organizedOutCount = isManagedSource(activeSource) ? 0 : personRecords().filter(personInSource).filter(person => !personIgnored(person) && personOrganizedOut(person)).length;
    const rows = personRowsFor(typed);
    const suggest = renderSuggestBox();
    const content = $('content');
    const emptyText = personKeyword
      ? `<div class="empty">没有名称包含“${esc(personQuery.trim())}”的人物候选，可清空搜索框再试。</div>`
      : typed.length || !visible.length
      ? `<div class="empty">${personFaceFilter ? `当前过滤条件下没有符合的候选（过滤掉了 ${filteredVisible} 个）。` : `${organizedOutCount && !ignoredCount ? `当前 ${organizedOutCount} 个人物都已整理到文件夹，已从人物视图移除；可在左侧“人物分类”或目标文件夹里查看。` : ignoredCount && !showIgnoredPeople ? `当前范围没有未忽略的人物候选，已隐藏 ${ignoredCount} 个已忽略分组。${organizedOutCount ? `另有 ${organizedOutCount} 个已整理到文件夹。` : ''}` : '当前范围还没有人物结果。请先扫描目录，再点击文件源卡片上的“识别此文件源”。'}`}</div>`
      : `<div class="empty">当前只看${peopleType === 'image' ? '图片' : '视频'}，没有含${peopleType === 'image' ? '图片' : '视频'}的人物。共 ${visible.length} 个候选不符合。</div>`;
    if (!typed.length) {
      setContentClass(peopleView === 'grid' ? 'grid' : '');
      content.innerHTML = suggest + emptyText;
      loadMergeSuggestions();
      return;
    }
    if (peopleView === 'list') {
      setContentClass('');
      content.innerHTML = suggest + `<table class="btable ptable"><thead><tr><th style="width:38px"></th><th>人物</th><th style="width:72px">媒体</th><th>文件夹</th></tr></thead><tbody>${rows.slice(0, PAGE_SIZE).map(personRowHtml).join('')}</tbody></table>`;
      setPage(content.querySelector('tbody'), rows.slice(PAGE_SIZE).map(personRowHtml), 0);
    } else if (peopleView === 'wall') {
      setContentClass('');
      content.innerHTML = suggest + `<div class="bwall">${rows.slice(0, PAGE_SIZE).map(personWallHtml).join('')}</div>`;
      setPage(content.querySelector('.bwall'), rows.slice(PAGE_SIZE).map(personWallHtml), 0);
      layoutWalls(content);
    } else {
      setContentClass('grid');
      const cards = rows.map(personCardHtml);
      content.innerHTML = suggest + cards.slice(0, PAGE_SIZE).join('');
      setPage(content, cards, PAGE_SIZE);
    }
    loadMergeSuggestions();
  }
  function assetCardHtml(asset, attr = 'data-id') {
    const video = asset.type === 'video', thumb = mediaUrl('thumbnail', asset);
    return `<article class="card" ${attr}="${esc(asset.id)}" title="单击预览，双击打开"><div class="thumb"><img loading="lazy" src="${esc(thumb)}" alt="${esc(asset.fileName)}" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'broken',textContent:'缩略图不可用'}))">${video ? '<span class="badge">▶ 视频</span>' : ''}</div><div class="meta"><div class="name">${esc(asset.fileName)}</div><div class="sub">${video ? '视频' : '图片'} · ${esc(sourceById(asset.sourceId)?.label || '')} · ${esc(asset.folder || '根目录')}</div></div></article>`;
  }
  function folderIconSvg() { return '<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>'; }
  function folderRowHtml(folder) {
    const den = folder.faceTotal || folder.total;
    const pct = den ? Math.round(folder.hit / den * 1000) / 10 : 0;
    const sole = folder.others ? `<span class="pill shared">另有 ${folder.others} 个人物</span>` : '<span class="pill sole">只有本人</span>';
    const cov = `<span class="cov ${pct < 30 ? 'low' : ''}"><i style="width:${Math.max(3, Math.min(100, pct))}%"></i></span>`;
    const key = `${folder.sourceId}|${folder.folder}`;
    const actions = folder.canTransfer
      ? `<div class="factions"><button class="btn" type="button" data-folder-transfer="${esc(key)}">整体整理</button><button class="btn" type="button" data-folder-photos="${esc(key)}">打开文件夹</button></div>`
      : `<div class="factions">${folder.isRoot === false ? `<span class="pill miss">${den > 1 && folder.hit < 2 ? `仅命中 ${folder.hit} 条，需 ≥2 条` : `占比 ${pct}%，未达 80%`}</span>` : `<span class="pill miss">根目录仅支持按${personMediaWord()}</span>`}</div>`;
    return `<div class="frow">
      <div class="ficon">${folderIconSvg()}</div>
      <div class="fmain">
        <div class="fname"><span class="nm" title="${esc(folder.displayName)}">${esc(folder.displayName)}</span>${sole}</div>
        <div class="fpath">${esc(folder.sourceLabel || '')} · ${esc(folder.folder === '.' ? '文件源根目录' : folder.folder)}</div>
        <div class="fstats"><span>识别到本人 <b style="color:var(--ink)">${folder.hit}</b> / 共 <b style="color:var(--ink)">${den}</b> 个人脸文件</span>${cov}<span>${pct}%</span>${den > folder.hit ? `<span class="pill miss">未识别 ${den - folder.hit}</span>` : ''}</div>
      </div>
      ${actions}
    </div>`;
  }
  // 人物详情「所在文件夹」条目：留在人物页内按该文件夹过滤命中媒体，不跳浏览视图，方便返回。
  async function openPersonDetail(personId) {
    pushNavSnapshot();
    activePerson = personId; activeFolder = null; selectedOrganizationAssets.clear();
    personSel.clear(); personAnchor = null; detailFolder = null;
    personDetail = true; personFolderData = null; personFolderLoading = true;
    // 识别中的临时分组没有落库，没有「所在文件夹」接口数据，直接给空列表，避免报错打断。
    const livePerson = String(personId).startsWith('live:');
    if (livePerson) { personFolderData = { personId, folders: [] }; personFolderLoading = false; }
    setView('people');
    if (livePerson) { render(); return; }
    await loadPersonFolders();
  }
  async function loadPersonFolders() {
    if (!activePerson) return;
    try {
      personFolderData = await readJson(await fetch(`/api/person/folders?personId=${encodeURIComponent(activePerson)}&type=${encodeURIComponent(peopleType)}`));
    } catch (error) {
      personFolderData = { personId: activePerson, folders: [] };
      setStatus(`读取所在文件夹失败：${error.message}`, 'error');
    }
    personFolderLoading = false;
    if (personDetail) render();
  }
  const joinAbs = (root, rel) => (!rel || rel === '.') ? root : `${String(root || '').replace(/[\\/]+$/, '')}\\${String(rel).replace(/^[\\/]+/, '')}`;
  const folderTailOf = folder => (!folder || folder === '.') ? '根目录' : String(folder).split(/[\\/]+/).filter(Boolean).pop();
  function personPhotoSorted(assets) {
    const cmp = {
      name: (a, b) => String(a.fileName || '').localeCompare(String(b.fileName || ''), 'zh', { numeric: true }),
      date: (a, b) => (Date.parse(a.modifiedAt || '') || 0) - (Date.parse(b.modifiedAt || '') || 0),
      size: (a, b) => (Number(a.size) || 0) - (Number(b.size) || 0),
      folder: (a, b) => String(a.folder || '').localeCompare(String(b.folder || ''), 'zh', { numeric: true }),
    }[detailSort];
    const list = [...assets];
    if (cmp) list.sort(cmp);
    return detailDir === 'desc' ? list.reverse() : list;
  }
  function personPhotoCell(asset) {
    const sel = personSel.has(`a:${asset.id}`), video = asset.type === 'video';
    const suspect = isSuspectAsset(asset);
    return `<article class="bcell${sel ? ' sel' : ''}${suspect ? ' suspect' : ''}" data-dpentry="${esc(asset.id)}" title="${esc(asset.fileName)}${suspect ? '（疑似非本人：同目录整份计入）' : ''}">
      <div class="thumb"><span class="pick"><svg viewBox="0 0 12 12"><path d="M2 6.4 4.6 9 10 3.2"/></svg></span><img loading="lazy" src="${esc(mediaUrl('thumbnail', asset))}" alt="" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'broken',textContent:'无预览'}))">${video ? '<span class="tag">▶ 视频</span>' : ''}${suspect ? '<span class="badge suspect">疑似非本人</span>' : ''}</div>
      <div class="meta"><div class="n">${esc(asset.fileName)}</div><div class="d"><span>${esc(folderTailOf(asset.folder))}</span><span>${fmtSize(asset.size)}</span></div></div>
    </article>`;
  }
  function personPhotoWallCell(asset) {
    const sel = personSel.has(`a:${asset.id}`), video = asset.type === 'video';
    const suspect = isSuspectAsset(asset);
    const ratio = video ? '16 / 9' : '3 / 4';
    return `<div class="wcell${sel ? ' sel' : ''}${suspect ? ' suspect' : ''}" data-dpentry="${esc(asset.id)}" title="${esc(asset.fileName)}${suspect ? '（疑似非本人：同目录整份计入）' : ''}">
      <div class="wthumb" style="aspect-ratio:${ratio}"><span class="pick"><svg viewBox="0 0 12 12"><path d="M2 6.4 4.6 9 10 3.2"/></svg></span><img loading="lazy" src="${esc(mediaUrl('thumbnail', asset))}" alt="" onload="window.wallFit(this)" onerror="window.wallBroken(this)">${video ? '<span class="tag">▶ 视频</span>' : ''}${suspect ? '<span class="badge suspect">疑似非本人</span>' : ''}</div>
      <div class="wname"><span>${esc(asset.fileName)}</span><span class="wsub">${esc(folderTailOf(asset.folder))}</span></div>
    </div>`;
  }
  function personPhotoRow(asset) {
    const sel = personSel.has(`a:${asset.id}`), video = asset.type === 'video';
    const suspect = isSuspectAsset(asset);
    return `<tr class="${sel ? 'sel' : ''}${suspect ? ' suspect' : ''}" data-dpentry="${esc(asset.id)}">
      <td style="width:38px"><span class="cbox"></span></td>
      <td>${video ? '▶ ' : ''}${esc(asset.fileName)}${suspect ? ' <span class="chip warn">疑似非本人</span>' : ''}</td>
      <td style="width:26%">${esc(folderTailOf(asset.folder))}</td>
      <td class="num" style="width:92px">${fmtSize(asset.size)}</td>
      <td class="num" style="width:108px">${fmtDate(asset.modifiedAt)}</td>
    </tr>`;
  }
  function personPhotosHtml(assets) {
    if (!assets.length) return `<div class="empty">这个人没有可显示的${personMediaWord()}</div>`;
    const list = personPhotoSorted(assets), head = list.slice(0, PAGE_SIZE);
    if (detailView === 'list') {
      const arrow = detailDir === 'asc' ? '↑' : '↓';
      const th = (key, label, width = '') => `<th class="sortable" data-dpsort="${key}"${width ? ` style="width:${width}"` : ''}>${label}${detailSort === key ? `<span class="arw">${arrow}</span>` : ''}</th>`;
      return `<table class="btable"><thead><tr><th style="width:38px"></th>${th('name', '名称')}${th('folder', '所在文件夹', '26%')}${th('size', '大小', '92px')}${th('date', '修改日期', '108px')}</tr></thead><tbody>${head.map(personPhotoRow).join('')}</tbody></table>`;
    }
    if (detailView === 'wall') return `<div class="bwall">${head.map(personPhotoWallCell).join('')}</div>`;
    return `<div class="bgrid">${head.map(personPhotoCell).join('')}</div>`;
  }
  function personFolderSorted(folders) {
    const rate = folder => { const den = folder.faceTotal || folder.total; return den ? folder.hit / den : 0; };
    const cmp = {
      name: (a, b) => String(a.displayName || '').localeCompare(String(b.displayName || ''), 'zh', { numeric: true }),
      count: (a, b) => (a.total || 0) - (b.total || 0),
      rate: (a, b) => rate(a) - rate(b),
    }[detailFSort];
    const list = [...folders];
    if (cmp) list.sort(cmp);
    return detailFDir === 'desc' ? list.reverse() : list;
  }
  function personFoldersHtml(folders) {
    if (personFolderLoading) return '<div class="empty">正在统计所在文件夹…</div>';
    if (!folders.length) return '<div class="empty">这个人还没有命中任何文件夹</div>';
    const arrow = detailFDir === 'asc' ? '↑' : '↓';
    const th = (key, label, width = '') => `<th class="sortable" data-dfsort="${key}"${width ? ` style="width:${width}"` : ''}>${label}${detailFSort === key ? `<span class="arw">${arrow}</span>` : ''}</th>`;
    const rows = personFolderSorted(folders).map(folder => {
      const den = folder.faceTotal || folder.total;
      const pct = den ? Math.round(folder.hit / den * 1000) / 10 : 0;
      const key = `${folder.sourceId}|${folder.folder}`;
      const sel = personSel.has(`d:${key}`);
      const sole = folder.others ? `<span class="pill shared">另有 ${folder.others} 个人物</span>` : '<span class="pill sole">只有本人</span>';
      const missReason = den > 1 && folder.hit < 2 ? `仅命中 ${folder.hit} 条，需 ≥2 条` : `占比 ${pct}%，未达 80%`;
      const viewBtn = `<button class="btn" type="button" data-folder-photos="${esc(key)}">打开文件夹</button>`;
      const excludeBtn = `<button class="btn" type="button" data-folder-exclude="${esc(key)}">排除此文件夹</button>`;
      const actions = folder.canTransfer
        ? `<button class="btn" type="button" data-folder-transfer="${esc(key)}">整体整理</button>${viewBtn}${excludeBtn}`
        : folder.isRoot
          ? `<span class="pill miss">根目录仅支持按${personMediaWord()}</span>${viewBtn}${excludeBtn}`
          : `<span class="pill miss">${missReason}，不整份计入</span>${viewBtn}${excludeBtn}`;
      return `<tr class="${sel ? 'sel' : ''}" data-dfentry="${esc(key)}">
        <td><span class="cbox"></span></td>
        <td><div class="fname">${folderIconSvg()}<span class="nm" title="${esc(folder.folder === '.' ? '文件源根目录' : folder.folder)}">${esc(folder.folder === '.' ? '文件源根目录' : folderTailOf(folder.folder))}</span>${sole}</div><div class="fsub">${esc(folder.sourceLabel || '')} · ${esc(folder.folder === '.' ? '文件源根目录' : folder.folder)}</div></td>
        <td class="num" style="width:86px">${folder.total}</td>
        <td style="width:170px"><div class="covline"><span class="cov${pct < 30 ? ' low' : ''}"><i style="width:${Math.max(3, Math.min(100, pct))}%"></i></span><b>${pct}%</b></div><div class="fsub">识别到本人 ${folder.hit}${den > folder.hit ? ` · 未识别 ${den - folder.hit}` : ''}</div></td>
        <td style="width:240px"><div class="factions">${actions}</div></td>
      </tr>`;
    }).join('');
    return `<table class="btable ftable"><thead><tr><th style="width:38px"></th>${th('name', '文件夹')}${th('count', '项数', '86px')}${th('rate', '识别率', '170px')}<th style="width:240px">操作</th></tr></thead><tbody>${rows}</tbody></table>`;
  }
  function detailSelectedItems() {
    const person = activePersonObj();
    if (!person) return [];
    const assets = personMediaAssets(person);
    const folders = personFolderData?.folders || [];
    const items = [];
    for (const id of personSel) {
      if (id.startsWith('a:')) {
        const asset = assets.find(item => item.id === id.slice(2));
        if (asset?.path) items.push(fileEntryOf(asset));
      } else {
        const key = id.slice(2);
        const folder = folders.find(item => `${item.sourceId}|${item.folder}` === key);
        const root = folder ? sourceById(folder.sourceId)?.path : '';
        if (folder && root) { const rel = folder.folder || '.'; items.push({ kind: 'folder', sourceId: folder.sourceId, name: baseOf(rel) || folder.displayName, abs: joinAbs(root, rel), path: rel }); }
      }
    }
    return items;
  }
  function renderPersonSelbar() {
    const bar = $('detailSelbar');
    if (!bar) return;
    const count = personSel.size;
    bar.classList.toggle('show', count > 0 && view === 'people' && personDetail);
    if (!count) { bar.innerHTML = ''; return; }
    bar.innerHTML = `<span>已选 <b>${count}</b> 项</span><button type="button" data-detail-transfer="move">移动…</button><button type="button" class="primary" data-detail-transfer="copy">复制…</button><button type="button" class="danger" data-detail-delete>删除</button><button type="button" class="ghost" data-detail-clear>取消</button>`;
  }
  function updatePersonSelection() {
    for (const id of [...personSel]) { if (id.startsWith('a:') && !assetById(id.slice(2))) personSel.delete(id); }
    document.querySelectorAll('#content [data-dpentry]').forEach(node => node.classList.toggle('sel', personSel.has(`a:${node.dataset.dpentry}`)));
    document.querySelectorAll('#content [data-dfentry]').forEach(node => node.classList.toggle('sel', personSel.has(`d:${node.dataset.dfentry}`)));
    renderPersonSelbar();
    renderContext();
  }
  function openDetailTransfer(mode = 'move') {
    const items = detailSelectedItems();
    if (!items.length) { setStatus('请先选择要处理的照片或文件夹', 'error'); return; }
    if (items.length > 200) { setStatus('单次最多处理 200 项，请分批操作', 'error'); return; }
    browseDialogState = { mode, items, customOnly: true, filter: '', target: settings.transferTarget || '' };
    $('bdFilter').value = '';
    $('browseDialog').showModal();
    renderBrowseDialog();
  }
  function renderPersonDetail() {
    const person = activePersonObj();
    if (!person) { personDetail = false; renderPeople(); return; }
    const allAssets = personMediaAssets(person);
    const assets = allAssets;
    // 文件夹标签内下钻：按当前文件夹过滤当前人物素材（整份带入的文件夹素材已在 assetIds 内，仅命中的只含本人命中）。
    const filteredAssets = allAssets.filter(assetInDetailFolder);
    const mediaWord = peopleType === 'video' ? '视频' : peopleType === 'image' ? '图片' : '媒体';
    const data = personFolderData && personFolderData.personId === person.id ? personFolderData : null;
    const folders = data?.folders || [];
    const transferable = folders.filter(folder => folder.canTransfer);
    const src = personFaceUrl(person);
    setContentClass('');
    const hero = `<section class="person-hero">
      <div class="hero-avatar">${src ? `<img src="${esc(src)}" alt="${esc(person.name || '人物')}" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'hero-avatar',textContent:'无预览'}))">` : '无预览'}</div>
      <div class="hero-main">
        <div class="hero-name">${esc(person.name || '待确认人物')}${personIgnored(person) ? '<span class="badge file">已忽略</span>' : '<span class="badge person">人物级</span>'}${liveBadgeHtml(person)}</div>
        <div class="hero-meta"><span><b>${allAssets.length}</b> 个媒体</span>${person.videoFaceCount ? `<span><b>${person.videoFaceCount}</b> 帧来自视频</span>` : ''}<span><b>${folders.length}</b> 个所在文件夹</span></div>
      </div>
      ${person.partial
        ? '<div class="hero-actions"><span class="person-live-hint">识别进行中：这组还在随进度合并或拆分，完成后才能整理/命名</span></div>'
        : `<div class="hero-actions">
        <button class="btn-lg line" type="button" data-transfer="photos" ${allAssets.length ? '' : 'disabled'}>按${mediaWord}整理 <span class="k">${allAssets.length}</span></button>
        <button class="btn-lg line" type="button" data-transfer="folders" ${transferable.length ? '' : 'disabled'}>按文件夹整理 <span class="k">${transferable.length}</span></button>
      </div>`}
    </section>`;
    const tabs = `<div class="detail-tabs"><button type="button" data-ptab="photos" class="${personDetailTab === 'photos' ? 'active' : ''}">${mediaWord} ${allAssets.length}</button><button type="button" data-ptab="folders" class="${personDetailTab === 'folders' ? 'active' : ''}">所在文件夹 ${folders.length}</button></div>`;
    const folderBar = detailFolder
      ? `<div class="folder-filter-bar"><button class="btn" type="button" data-action="clear-detail-folder">← 返回文件夹列表</button><span>已按文件夹「${esc(detailFolder.rel === '.' ? '根目录' : detailFolder.rel)}」过滤 · ${filteredAssets.length} 个${mediaWord}</span></div>`
      : '';
    const cardAssets = personDetailTab === 'photos' ? assets : filteredAssets;
    const body = personDetailTab === 'folders'
      ? (detailFolder ? folderBar + personPhotosHtml(filteredAssets) : personFoldersHtml(folders))
      : personPhotosHtml(assets);
    $('content').innerHTML = hero + tabs + body;
    const showCards = personDetailTab === 'photos' || detailFolder;
    if (showCards && detailView === 'grid') {
      const rest = personPhotoSorted(cardAssets).slice(PAGE_SIZE);
      setPage($('content').querySelector('.bgrid'), rest.map(personPhotoCell), 0);
    } else if (showCards && detailView === 'wall') {
      const rest = personPhotoSorted(cardAssets).slice(PAGE_SIZE);
      setPage($('content').querySelector('.bwall'), rest.map(personPhotoWallCell), 0);
    } else {
      setPage(null, [], 0);
    }
    renderPersonSelbar();
  }
  function openTransfer(scope = null, folderKeys = []) {
    const person = activePersonObj();
    if (!person) return;
    const folders = (personFolderData?.folders || []).filter(folder => folder.canTransfer);
    const chosen = new Set(folderKeys.filter(key => folders.some(folder => `${folder.sourceId}|${folder.folder}` === key)));
    const entryScope = pickOne(scope, ['photos', 'folders'], null);
    let initialScope = folderKeys.length ? 'folders' : (settings.transferScopeTouched ? pickOne(settings.transferScope, ['photos', 'folders'], entryScope || 'photos') : (entryScope || 'photos'));
    if (initialScope === 'folders' && !folders.length) initialScope = 'photos';
    if (initialScope === 'folders' && !chosen.size && folders.length) chosen.add(`${folders[0].sourceId}|${folders[0].folder}`);
    transfer = { personId: person.id, scope: initialScope, mode: settings.transferMode === 'copy' ? 'copy' : 'move', folders: chosen, target: settings.transferTarget || null, keepName: settings.transferKeepName !== false };
    renderTransfer();
    $('transferDialog').showModal();
  }
  function closeTransfer() { $('transferDialog').close(); transfer = null; }
  function renderTransfer() {
    if (!transfer) return;
    const person = activePersonObj();
    if (!person) return;
    const assets = personMediaAssets(person);
    const folders = (personFolderData?.folders || []).filter(folder => folder.canTransfer);
    if (transfer.scope === 'folders' && !folders.length) transfer.scope = 'photos';
    $('transferTitle').textContent = `整理「${person.name || '待确认人物'}」`;
    $('scopeOpts').innerHTML = `
      <button class="opt ${transfer.scope === 'photos' ? 'active' : ''}" type="button" data-scope="photos"><div class="ot">按${peopleType === 'video' ? '视频' : peopleType === 'image' ? '图片' : '媒体'} <span class="num">${assets.length} 个</span></div><div class="od">只处理识别到本人的${peopleType === 'video' ? '视频' : '素材'}，其它文件不动</div></button>
      <button class="opt ${transfer.scope === 'folders' ? 'active' : ''}" type="button" data-scope="folders" ${folders.length ? '' : 'disabled'}><div class="ot">按文件夹 <span class="num">${folders.length} 个</span></div><div class="od">整个文件夹一起处理，没识别到的也带上</div></button>`;
    $('modeOpts').innerHTML = `
      <button class="opt ${transfer.mode === 'move' ? 'active' : ''}" type="button" data-mode="move"><div class="ot">移动到</div><div class="od">原位置不再保留，省一份空间</div></button>
      <button class="opt ${transfer.mode === 'copy' ? 'active' : ''}" type="button" data-mode="copy"><div class="ot">复制到</div><div class="od">原文件保留，副本放到目标位置</div></button>`;
    const photosMode = transfer.scope === 'photos';
    $('photosBlock').style.display = photosMode ? 'block' : 'none';
    $('foldersBlock').style.display = photosMode ? 'none' : 'block';
    $('keepNameRow').style.display = photosMode ? 'none' : 'flex';
    if (photosMode) {
      $('transferStrip').innerHTML = assets.slice(0, 5).map(asset => `<img src="${esc(mediaUrl('thumbnail', asset))}" alt="" onerror="this.remove()">`).join('') + (assets.length > 5 ? `<div class="more">+${assets.length - 5}</div>` : '');
    } else {
      $('transferFolders').innerHTML = folders.map(folder => {
        const key = `${folder.sourceId}|${folder.folder}`;
        const on = transfer.folders.has(key);
        return `<label class="fitem ${on ? 'on' : ''}" data-folder-key="${esc(key)}"><input type="checkbox" ${on ? 'checked' : ''}><div class="fi-main"><div class="fi-name"><span class="nm" title="${esc(folder.displayName)}">${esc(folder.displayName)}</span>${folder.others ? `<span class="pill shared">另有 ${folder.others} 个人物</span>` : '<span class="pill sole">只有本人</span>'}</div><div class="fi-sub">整个文件夹 ${folder.total} 个文件 · 其中识别到本人 ${folder.hit} 个</div></div></label>`;
      }).join('');
    }
    const target = $('transferTarget');
    target.textContent = transfer.target || '还没有选择目标文件夹';
    target.classList.toggle('blank', !transfer.target);
    $('transferKeepName').checked = transfer.keepName;
    updateTransferSum();
  }
  function updateTransferSum() {
    if (!transfer) return;
    const person = activePersonObj();
    const assets = person ? personMediaAssets(person) : [];
    const folders = (personFolderData?.folders || []).filter(folder => folder.canTransfer);
    const button = $('runTransfer'), sum = $('transferSum');
    const verb = transfer.mode === 'copy' ? '复制' : '移动';
    if (transfer.scope === 'photos') {
      button.textContent = `${verb} ${personMediaUnit(assets.length)}`;
      sum.innerHTML = `${verb === '复制' ? '复制' : '移动'}已识别的${personMediaWord()}，共 <b>${personMediaUnit(assets.length)}</b>`;
      button.disabled = !assets.length;
    } else {
      const picked = folders.filter(folder => transfer.folders.has(`${folder.sourceId}|${folder.folder}`));
      const total = picked.reduce((n, folder) => n + folder.total, 0);
      const hit = picked.reduce((n, folder) => n + folder.hit, 0);
      button.textContent = picked.length ? `${verb} ${picked.length} 个文件夹` : '请选择文件夹';
      button.disabled = !picked.length;
      sum.innerHTML = picked.length ? `整目录 <b>${total} 个文件</b>（其中识别到本人 ${hit} 个）` : '还没有选择文件夹';
    }
    if (!transfer.target) button.disabled = true;
  }
  function setTransferScope(scope) {
    if (!transfer) return;
    transfer.scope = scope === 'folders' ? 'folders' : 'photos';
    if (transfer.scope === 'folders' && !transfer.folders.size) {
      const folders = (personFolderData?.folders || []).filter(folder => folder.canTransfer);
      if (folders.length) transfer.folders.add(`${folders[0].sourceId}|${folders[0].folder}`);
    }
    saveSettings({ transferScope: transfer.scope, transferScopeTouched: true });
    renderTransfer();
  }
  function setTransferMode(mode) {
    if (!transfer) return;
    transfer.mode = mode === 'copy' ? 'copy' : 'move';
    saveSettings({ transferMode: transfer.mode });
    renderTransfer();
  }
  function toggleTransferFolder(key) {
    if (!transfer) return;
    if (transfer.folders.has(key)) transfer.folders.delete(key); else transfer.folders.add(key);
    renderTransfer();
  }
  async function pickTransferTarget() {
    if (!transfer) return;
    const initialSource = activeSourceObj() || (db.sources || []).find(source => source.kind !== 'organized-category');
    try {
      const result = await readJson(await fetch('/api/select-folder', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ purpose: 'organize', initialPath: initialSource?.path || '' }) }));
      if (result.path) { transfer.target = result.path; saveSettings({ transferTarget: result.path }); renderTransfer(); }
      else setStatus('已取消选择目标文件夹');
    } catch (error) { setStatus(`选择目标文件夹失败：${error.message}`, 'error'); }
  }
  async function runTransfer() {
    if (syncBusyBlock()) return;
    if (!transfer || !transfer.target) { setStatus('请先选择目标位置', 'error'); return; }
    const button = $('runTransfer');
    button.disabled = true;
    const payload = {
      personId: transfer.personId,
      scope: transfer.scope,
      mode: transfer.mode,
      targetRoot: transfer.target,
      keepName: transfer.keepName,
      folders: transfer.scope === 'folders' ? [...transfer.folders].map(key => { const cut = key.indexOf('|'); return { sourceId: key.slice(0, cut), folder: key.slice(cut + 1) }; }) : [],
    };
    const verb = transfer.mode === 'copy' ? '复制' : '移动';
    const scopeText = transfer.scope === 'photos' ? `${personMediaUnit(personMediaAssets(activePersonObj()).length)}` : `${payload.folders.length} 个文件夹`;
    setSyncBusy(`正在${verb} ${scopeText}…`);
    try {
      const result = await readJson(await fetch('/api/person/transfer', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }));
      if (result.db) db = { ...db, ...result.db };
      const moved = Array.isArray(result.moved) ? result.moved.length : Number(result.moved || 0);
      const copied = Array.isArray(result.copied) ? result.copied.length : Number(result.copied || (result.mode === 'copy' ? result.copied : 0));
      const skipped = Array.isArray(result.skipped) ? result.skipped.length : Number(result.skipped || 0);
      const failed = Array.isArray(result.failed) ? result.failed.length : Number(result.failed || 0);
      const done = transfer.mode === 'copy' ? (copied || 0) : (moved || 0);
      $('transferDialog').close(); transfer = null;
      await loadPersonFolders();
      render();
      setStatus(`${verb}完成：${done} 项${skipped ? `，跳过 ${skipped} 项` : ''}${failed ? `，失败 ${failed} 项` : ''}${result.operationId ? '；可在人物媒体视图撤销' : ''}`);
    } catch (error) {
      button.disabled = false;
      setStatus(`${verb}失败：${error.message}`, 'error');
    } finally {
      clearSyncBusy();
    }
  }
  /* ===== 浏览区：目录树 + 网格/列表 + 排序 + 多选 + 拖拽 ===== */
  const browseSourceObj = () => activeSourceObj()
    || [...(db.sources || [])].filter(item => item.kind !== 'organized-category').at(-1)
    || null;
  const browseSourceId = () => (view === 'browse' ? (browseSourceObj()?.id || activeSource) : activeSource);
  const fmtDate = value => { const date = new Date(value || 0); if (!value || Number.isNaN(date.getTime())) return ''; const pad = n => String(n).padStart(2, '0'); return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())}`; };
  const fmtSize = bytes => {
    const n = Number(bytes) || 0;
    if (n <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = n, index = 0;
    while (value >= 1024 && index < units.length - 1) { value /= 1024; index += 1; }
    const digits = index === 0 ? 0 : value < 10 ? 1 : 0;
    return `${value.toFixed(digits)} ${units[index]}`;
  };
  const absBrowsePath = rel => { const source = browseSourceObj(); if (!source) return ''; if (!rel || rel === '.') return source.path; return `${source.path.replace(/[\\/]+$/, '')}\\${rel.replace(/^[\\/]+/, '')}`; };
  const absTarget = target => /^([A-Za-z]:[\\/]|\\\\)/.test(String(target || '')) ? target : absBrowsePath(target);
  const baseNameOf = value => String(value || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || String(value || '');
  const targetLabelOf = target => /^([A-Za-z]:[\\/]|\\\\)/.test(String(target || '')) ? target : (target === '.' ? (browseSourceObj()?.label || '根目录') : target);

  const parentOf = rel => { if (!rel || rel === '.') return null; const cut = rel.lastIndexOf('\\'); return cut < 0 ? '.' : rel.slice(0, cut); };
  const baseOf = rel => rel === '.' ? '' : rel.slice(rel.lastIndexOf('\\') + 1);

  let browseIndexCache = null, browseIndexKey = '';

  // 写操作（移动/复制/删除/重命名/新建）后，目录层级与磁盘空目录缓存必须失效，
  // 否则被整体移走的文件夹仍会以旧的树节点出现在原位置。
  function invalidateBrowseCaches() {
    browseIndexCache = null; browseIndexKey = '';
    dirIndexCache = null; dirIndexKey = '';
    diskDirs.clear(); diskDirsLoading.clear();
    diskDirsVersion += 1; treeRenderKey = '';
  }
  function buildDirIndex() {
    // 从当前文件源的媒体记录现算目录层级，文件数/日期/人物都由明细累加；同一份索引复用结果。
    const source = browseSourceObj();
    const key = source ? `${source.id}|${(db.assets || []).length}|${(db.people || []).length}|${(db.organizationMoves || []).length}|${source.scannedAt || ''}` : '';
    if (browseIndexCache && browseIndexKey === key) return browseIndexCache;
    const map = new Map();
    if (!source) { browseIndexCache = { map, owners: new Map(), source: null }; browseIndexKey = key; return browseIndexCache; }
    const owners = new Map();
    for (const person of db.people || []) for (const assetId of person.assetIds || []) {
      if (!owners.has(assetId)) owners.set(assetId, []);
      owners.get(assetId).push(person.name || '待确认人物');
    }
    const ensure = (rel, name, parent) => {
      let node = map.get(rel);
      if (!node) { node = { path: rel, name, parent, children: [], files: [], count: 0, size: 0, dateMs: 0, people: new Set() }; map.set(rel, node); }
      return node;
    };
    ensure('.', source.label || source.path, null);
    for (const asset of db.assets || []) {
      if (asset.sourceId !== source.id) continue;
      const folder = asset.folder && asset.folder !== '.' ? asset.folder : '.';
      const chain = ['.'];
      let cursor = '.';
      if (folder !== '.') for (const part of folder.split(/[\\/]+/).filter(Boolean)) {
        const next = cursor === '.' ? part : `${cursor}\\${part}`;
        const parentNode = ensure(cursor, cursor === '.' ? (source.label || source.path) : baseOf(cursor), parentOf(cursor));
        if (!parentNode.children.includes(next)) parentNode.children.push(next);
        ensure(next, part, cursor);
        cursor = next;
        chain.push(next);
      }
      ensure(folder, folder === '.' ? (source.label || source.path) : baseOf(folder), parentOf(folder)).files.push(asset);
      const names = owners.get(asset.id) || [];
      for (const rel of chain) {
        const node = map.get(rel);
        if (!node) continue;
        node.count += 1;
        node.size += Number(asset.size) || 0;
        const stamp = Date.parse(asset.modifiedAt || '') || 0;
        if (stamp > node.dateMs) node.dateMs = stamp;
        for (const name of names) node.people.add(name);
      }
    }
    for (const node of map.values()) node.children.sort((a, b) => baseOf(a).localeCompare(baseOf(b), 'zh', { numeric: true }));
    // 文件夹封面：优先取已识别到人物的图片，其次任意图片，最后视频；同类按文件名自然排序取第一张。
    // 自己目录里没有媒体就继承第一个子目录的封面，空目录保持 null 继续画文件夹图标。
    const byName = (a, b) => String(a.fileName).localeCompare(String(b.fileName), 'zh', { numeric: true });
    const depthOf = node => (node.path === '.' ? 0 : node.path.split('\\').length);
    for (const node of [...map.values()].sort((a, b) => depthOf(b) - depthOf(a))) {
      const images = node.files.filter(asset => asset.type === 'image').sort(byName);
      let cover = images.find(asset => (owners.get(asset.id) || []).length)
        || images[0]
        || node.files.filter(asset => asset.type === 'video').sort(byName)[0]
        || null;
      if (!cover) {
        for (const rel of node.children) { const child = map.get(rel); if (child && child.cover) { cover = child.cover; break; } }
      }
      node.cover = cover;
    }
    browseIndexCache = { map, owners, source };
    browseIndexKey = key;
    return browseIndexCache;
  }

  function browseEntries(index) {
    const node = index.map.get(browsePath) || index.map.get('.');
    if (!node) return [];
    const folders = node.children.map(rel => index.map.get(rel)).filter(Boolean).map(child => ({
      kind: 'folder', id: `d:${child.path}`, path: child.path, abs: absBrowsePath(child.path), name: child.name,
      count: child.count, size: child.size, dateMs: child.dateMs, peopleCount: child.people.size,
      coverPath: child.cover ? child.cover.path : '',
    }));
    const files = node.files
      .filter(asset => type === 'all' || asset.type === type)
      .map(asset => ({
        kind: 'file', id: `f:${asset.id}`, asset, path: asset.path, abs: asset.path, name: asset.fileName,
        count: 1, size: Number(asset.size) || 0, dateMs: Date.parse(asset.modifiedAt || '') || 0,
        people: index.owners.get(asset.id) || [],
      }));
    const compare = browseCompare;
    folders.sort(compare);
    files.sort(compare);
    return [...folders, ...files];
  }

  function browseCompare(a, b) {
    const dir = browseDir === 'asc' ? 1 : -1;
    if (browseSort === 'date') return ((a.dateMs || 0) - (b.dateMs || 0)) * dir;
    if (browseSort === 'size') return ((a.size || 0) - (b.size || 0)) * dir;
    if (browseSort === 'count') return ((a.count || 0) - (b.count || 0)) * dir;
    if (browseSort === 'people') return ((a.peopleCount ?? a.people?.length ?? 0) - (b.peopleCount ?? b.people?.length ?? 0)) * dir;
    return String(a.name).localeCompare(String(b.name), 'zh', { numeric: true }) * dir;
  }

  function browseAllEntries(index) {
    const out = [];
    for (const node of index.map.values()) {
      for (const childPath of node.children) {
        const child = index.map.get(childPath);
        if (!child) continue;
        out.push({ kind: 'folder', id: `d:${child.path}`, path: child.path, abs: absBrowsePath(child.path), name: child.name, count: child.count, size: child.size, dateMs: child.dateMs, peopleCount: child.people.size, coverPath: child.cover ? child.cover.path : '' });
      }
      for (const asset of node.files) {
        if (type !== 'all' && asset.type !== type) continue;
        out.push({ kind: 'file', id: `f:${asset.id}`, asset, path: asset.path, abs: asset.path, name: asset.fileName, count: 1, size: Number(asset.size) || 0, dateMs: Date.parse(asset.modifiedAt || '') || 0, people: index.owners.get(asset.id) || [] });
      }
    }
    return out;
  }

  function browseVisibleEntries(index) {
    const base = browseEntries(index);
    const keyword = searchQuery.trim().toLowerCase();
    const rows = keyword ? base.filter(entry => String(entry.name).toLowerCase().includes(keyword)) : base;
    // 清晰度筛选只作用于文件；文件夹保留，方便继续往下钻。
    if (resFilterActive()) return rows.filter(entry => entry.kind === 'folder' || (entry.asset && resMatch(entry.asset)));
    return rows;
  }

  const folderIcon = '<svg class="ti" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
  const chevronIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6"><path d="M9 6l6 6-6 6"/></svg>';

  const DISK_DIRS_TTL = 25000;
  async function ensureDiskDirs(rel, { force = false } = {}) {
    const key = `${browseSourceId() || ''}|${rel}`;
    if (diskDirsLoading.has(key)) return;
    const cached = diskDirs.get(key);
    // 磁盘目录会变（资源管理器里删除、NAS 上改动），缓存过期后重新读取，避免树里一直挂着已删除的空目录。
    if (!force && cached && Date.now() - (cached.at || 0) < DISK_DIRS_TTL) return;
    diskDirsLoading.add(key);
    try {
      const res = await readJson(await fetch(`/api/folder/list?sourceId=${encodeURIComponent(browseSourceId() || '')}&path=${encodeURIComponent(rel)}`));
      diskDirs.set(key, { names: (res.dirs || []).map(item => item.name), at: Date.now() });
    } catch { diskDirs.set(key, { names: [], at: Date.now() }); }
    finally { diskDirsLoading.delete(key); }
    diskDirsVersion += 1;
    if (dragEntries) { diskDirsPendingRedraw = true; return; }
    if (view === 'browse' && $('browseTree')) renderBrowseTree(buildDirIndex());
  }
  // 展开中且缓存过期的目录，后台重新拉一次磁盘目录列表。
  function refreshStaleDiskDirs() {
    const now = Date.now();
    const sourceKey = browseSourceId() || '';
    for (const rel of new Set(['.', ...browseOpen])) {
      const entry = diskDirs.get(`${sourceKey}|${rel}`);
      if (entry && now - (entry.at || 0) >= DISK_DIRS_TTL) ensureDiskDirs(rel, { force: true });
    }
  }

  function treeRowHtml(node, rel, depth) {
    const open = browseOpen.has(rel) && node.children.length > 0;
    return `<div class="tnode ${rel === '.' ? 'root' : ''} ${rel === browsePath ? 'active' : ''} ${open ? 'open' : ''}" data-tree-path="${esc(rel)}" data-depth="${depth}" data-drop="1" ${rel === '.' ? '' : 'draggable="true"'} style="padding-left:${7 + depth * 13}px" title="${esc(node.path === '.' ? node.name : node.path)}">
        <span class="tw" data-tw>${node.children.length ? chevronIcon : ''}</span>${folderIcon}<span class="tl">${esc(node.name)}</span><span class="tc">${node.count || ''}</span>
      </div>`;
  }
  function treeRowsHtml(index, rel, depth) {
    const node = index.map.get(rel);
    if (!node) return [];
    const rows = [treeRowHtml(node, rel, depth)];
    if (browseOpen.has(rel) && node.children.length) {
      const childNames = new Set(node.children.map(child => baseOf(child)));
      const extra = (diskDirs.get(`${browseSourceId() || ''}|${rel}`)?.names || []).filter(name => !childNames.has(name));
      for (const name of extra) {
        const childRel = rel === '.' ? name : `${rel}\\${name}`;
        rows.push(`<div class="tnode ghost" data-tree-path="${esc(childRel)}" data-depth="${depth + 1}" data-drop="1" style="padding-left:${7 + (depth + 1) * 13}px;color:#98a2b3" title="${esc(childRel)}：磁盘上有这个目录，但里面没有可索引的媒体（空目录或只有不支持的格式），可以直接把文件拖进来">${folderIcon}<span class="tl">${esc(name)}</span><span class="tc">无媒体</span></div>`);
      }
      for (const child of node.children) rows.push(...treeRowsHtml(index, child, depth + 1));
    }
    return rows;
  }
  function expandTreeInPlace(rel) {
    const box = $('browseTree');
    if (!box) return false;
    const index = buildDirIndex();
    const node = index.map.get(rel);
    if (!node || !node.children.length) return false;
    const el = [...box.querySelectorAll('.tnode')].find(item => item.dataset.treePath === rel);
    if (!el) { renderBrowseTree(index); return true; }
    const depth = Number(el.dataset.depth || 0);
    const scrollTop = box.scrollTop;
    browseOpen.add(rel);
    const rows = treeRowsHtml(index, rel, depth);
    el.classList.add('open');
    el.insertAdjacentHTML('afterend', rows.slice(1).join(''));
    box.scrollTop = scrollTop;
    const expandBtn = document.getElementById('expandAllTree');
    if (expandBtn) expandBtn.textContent = treeAllOpen ? '全部收起' : '全部展开';
    return true;
  }

  function renderBrowseTree(index) {
    const box = $('browseTree');
    if (!box) return;
    if (!index.source) { box.innerHTML = '<div class="sub" style="padding:8px">请先添加文件源</div>'; return; }
    refreshStaleDiskDirs();
    const expandBtn = document.getElementById('expandAllTree');
    const signature = `${index.source.id}|${[...browseOpen].join('>')}|${browsePath}|${diskDirsVersion}|${[...diskDirs.keys()].join(',')}|${treeAllOpen}`;
    if (signature === treeRenderKey && box.querySelector('.tnode')) {
      if (expandBtn) expandBtn.textContent = treeAllOpen ? '全部收起' : '全部展开';
      return;
    }
    treeRenderKey = signature;
    const scrollTop = box.scrollTop;
    box.innerHTML = treeRowsHtml(index, '.', 0).join('');
    const openList = [...browseOpen].filter(rel => index.map.get(rel)?.children.length);
    for (const rel of openList.slice(0, 40)) ensureDiskDirs(rel);
    box.scrollTop = scrollTop;
    const active = box.querySelector('.tnode.active');
    const activePath = active ? (active.dataset.treePath || '') : '';
    if (active && activePath !== treeActivePath) {
      const br = box.getBoundingClientRect(), ar = active.getBoundingClientRect();
      if (ar.bottom < br.top + 4) box.scrollTop -= (br.top - ar.bottom) + 8;
      else if (ar.top > br.bottom - 4) box.scrollTop += (ar.top - br.bottom) + 8;
    }
    treeActivePath = activePath;
    if (expandBtn) expandBtn.textContent = treeAllOpen ? '全部收起' : '全部展开';
  }

  function renderBrowseCrumbs(index) {
    const source = index.source;
    if (!source) return '';
    const parts = browsePath === '.' ? [] : browsePath.split('\\');
    const buttons = [`<button data-crumb-path="." class="${browsePath === '.' ? 'cur' : ''}" data-drop="1">${esc(source.label || source.path)}</button>`];
    let cursor = '.';
    parts.forEach((part, i) => {
      cursor = cursor === '.' ? part : `${cursor}\\${part}`;
      buttons.push(`<span class="sepc">/</span><button data-crumb-path="${esc(cursor)}" class="${i === parts.length - 1 ? 'cur' : ''}" data-drop="1">${esc(part)}</button>`);
    });
    return buttons.join('');
  }

  // 统一卡片渲染：attr 决定点击用的数据属性（浏览用 data-bentry，智能分类用 data-smart-id）；
  // pick=false 时不渲染左上角勾选框；manual=true 时显示“手动”标记。
  function entryAttr(entry, opts) { return `${opts.attr || 'data-bentry'}="${esc(entry.id)}"`; }
  function entryPick(opts) { return opts.pick === false ? '' : '<span class="pick"><svg viewBox="0 0 24 24"><path d="M5 13l4 4L19 7"/></svg></span>'; }
  function entryManual(entry, opts) { return opts.manual && smartManualOf(entry.asset.id) ? '<span class="badge manual">手动</span>' : ''; }

  // 「包含命中文件夹」整份计入时带进来的素材：同目录但未识别到本人，界面上标出来方便复核。
  function isSuspectAsset(asset) {
    if (!asset) return false;
    const person = typeof activePersonObj === 'function' ? activePersonObj() : null;
    return Boolean(person && (person.folderExtras || []).includes(asset.id));
  }

  function browseCellHtml(entry, index, opts = {}) {
    const selected = opts.pick === false ? false : browseSel.has(entry.id);
    const attrs = entryAttr(entry, opts);
    const pick = entryPick(opts);
    if (entry.kind === 'folder') {
      const cover = entry.coverPath
        ? `<img loading="lazy" class="fcover" src="${esc(mediaUrl('thumbnail', { path: entry.coverPath }))}" alt="" onerror="this.remove();this.parentNode&&this.parentNode.classList.remove('has-cover')">`
        : '';
      return `<div class="bcell fcell ${selected ? 'sel' : ''}" ${attrs} data-drop="1" draggable="true" title="双击进入 · 可拖入文件">
      <div class="thumb${cover ? ' has-cover' : ''}">${cover}${cover ? `<span class="fbadge">${folderIcon}</span>` : folderIcon}<span class="tag">${entry.count} 项</span>${pick}</div>
      <div class="meta"><div class="n">${esc(entry.name)}</div><div class="d"><span>${entry.peopleCount ? `${entry.peopleCount} 位人物` : '未识别人物'}</span><span>${fmtDate(entry.dateMs)}</span></div></div>
    </div>`;
    }
    const asset = entry.asset; const people = entry.people || [];
    const manual = entryManual(entry, opts);
    const suspect = isSuspectAsset(asset);
    const title = opts.manual ? ` title="${esc(asset.fileName)}${manual ? '（手动分类）' : ''}"` : ` title="${esc(asset.fileName)}${suspect ? '（疑似非本人：同目录整份计入）' : ''}"`;
    return `<div class="bcell ${selected ? 'sel' : ''}${suspect ? ' suspect' : ''}" ${attrs} draggable="true"${title}>
      <div class="thumb"><img loading="lazy" src="${esc(mediaUrl('thumbnail', asset))}" alt="${esc(asset.fileName)}" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'broken',textContent:'缩略图不可用'}))">${asset.type === 'video' ? '<span class="tag">▶ 视频</span>' : ''}${suspect ? '<span class="badge suspect">疑似非本人</span>' : ''}${manual}${pick}</div>
      <div class="meta"><div class="n">${esc(asset.fileName)}</div><div class="d"><span>${fmtSize(entry.size)}</span>${dimsText(asset) ? `<span${shortSide(asset) && shortSide(asset) < 720 ? ' style="color:var(--warn)"' : ''}>${dimsText(asset)}</span>` : ''}${people.length ? `<span>${esc(people[0])}</span>` : ''}<span>${fmtDate(entry.dateMs)}</span></div></div>
    </div>`;
  }

  function browseRowHtml(entry, opts = {}) {
    const selected = opts.pick === false ? false : browseSel.has(entry.id);
    const attrs = entryAttr(entry, opts);
    const people = entry.kind === 'folder' ? [] : (entry.people || []);
    const manual = entry.kind === 'folder' ? '' : entryManual(entry, opts);
    const name = entry.kind === 'folder'
      ? `<span class="fname">${folderIcon}${esc(entry.name)}</span>`
      : `<span class="fname media"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 15l5-4 4 3 4-3 5 4"/></svg>${esc(entry.name)}</span>${manual}${isSuspectAsset(entry.asset) ? '<span class="chip warn">疑似非本人</span>' : ''}`;
    const typeText = entry.kind === 'folder' ? '文件夹' : entry.asset.type === 'video' ? '视频' : '图片';
    const sizeText = entry.kind === 'folder' ? `${entry.count} 项` : fmtSize(entry.size);
    const peopleText = entry.kind === 'folder'
      ? (entry.peopleCount ? `<span class="chip">${entry.peopleCount} 位人物</span>` : '<span class="chip gray">未识别</span>')
      : (people.length ? people.slice(0, 2).map(name => `<span class="chip">${esc(name)}</span>`).join('') : '<span class="chip gray">未识别</span>');
    return `<tr class="${selected ? 'sel' : ''}" ${attrs} ${entry.kind === 'folder' ? 'data-drop="1"' : ''} draggable="true">
      ${opts.pick === false ? '' : '<td style="width:38px"><span class="cbox"></span></td>'}
      <td>${name}</td>
      <td style="width:76px">${typeText}</td>
      <td class="num" style="width:96px">${entry.kind === 'folder' ? '' : (dimsText(entry.asset) || '<span class="sub">未探测</span>')}</td>
      <td class="num" style="width:92px">${sizeText}</td>
      <td class="num" style="width:108px">${fmtDate(entry.dateMs)}</td>
      <td style="width:150px">${peopleText}</td>
    </tr>`;
  }
  function wallFit(img) {
    const frame = img.closest('.wthumb');
    if (frame && img.naturalWidth && img.naturalHeight) frame.style.aspectRatio = `${img.naturalWidth} / ${img.naturalHeight}`;
    img.classList.add('ok');
  }
  window.wallFit = wallFit;
  window.wallBroken = function (img) {
    const frame = img.closest('.wthumb');
    img.remove();
    if (frame) frame.classList.add('broken');
  };
  function wallCellHtml(entry, opts = {}) {
    const selected = opts.pick === false ? false : browseSel.has(entry.id);
    const attrs = entryAttr(entry, opts);
    const pick = entryPick(opts);
    if (entry.kind === 'folder') {
      const cover = entry.coverPath
        ? `<img loading="lazy" class="fcover" src="${esc(mediaUrl('thumbnail', { path: entry.coverPath }))}" alt="" onerror="this.remove();this.parentNode&&this.parentNode.classList.remove('has-cover')">`
        : '';
      return `<div class="wcell fcell ${selected ? 'sel' : ''}" ${attrs} data-drop="1" draggable="true" title="双击进入 · 可拖入文件">
      <div class="wthumb fold${cover ? ' has-cover' : ''}">${cover}${cover ? `<span class="fbadge">${folderIcon}</span>` : folderIcon}<span class="wcount">${entry.count} 项</span>${pick}</div>
      <div class="wname"><span>${esc(entry.name)}</span><span class="wsub">${entry.peopleCount ? `${entry.peopleCount} 位人物` : '未识别'}</span></div>
    </div>`;
    }
    const asset = entry.asset; const people = entry.people || [];
    const manual = entryManual(entry, opts);
    const suspect = isSuspectAsset(asset);
    const ratio = asset.type === 'video' ? '16 / 9' : '3 / 4';
    return `<div class="wcell ${selected ? 'sel' : ''}${suspect ? ' suspect' : ''}" ${attrs} draggable="true" title="${esc(asset.fileName)}${manual ? '（手动分类）' : ''}${suspect ? '（疑似非本人：同目录整份计入）' : ''}">
      <div class="wthumb" style="aspect-ratio:${ratio}"><img loading="lazy" src="${esc(mediaUrl('thumbnail', asset))}" alt="${esc(asset.fileName)}" onload="window.wallFit(this)" onerror="window.wallBroken(this)">${asset.type === 'video' ? '<span class="tag">▶ 视频</span>' : ''}${suspect ? '<span class="badge suspect">疑似非本人</span>' : ''}${manual}${pick}</div>
      <div class="wname"><span>${esc(asset.fileName)}</span><span class="wsub">${fmtSize(entry.size)}${dimsText(asset) ? ` · ${dimsText(asset)}` : ''}${people.length ? ` · ${esc(people[0])}` : ''}</span></div>
    </div>`;
  }

  // 瀑布流按可用宽度算列数：宽度够就多排，密度只决定每列最小宽度。
  // 不用 CSS column-width 是因为它的列数会被高度平衡“压”回几列，窗口再宽也不铺满。
  function layoutWalls(root) {
    const scope = root && root.querySelectorAll ? root : document;
    const walls = scope.matches && scope.matches('.bwall') ? [scope] : [...scope.querySelectorAll('.bwall')];
    for (const wall of walls) {
      const cs = getComputedStyle(wall);
      const gap = parseFloat(cs.columnGap || cs.gap) || 12;
      const minW = parseFloat(cs.getPropertyValue('--wall-w')) || 240;
      const width = wall.clientWidth || wall.getBoundingClientRect().width;
      if (!width) continue;
      const count = Math.max(1, Math.floor((width + gap) / (minW + gap)));
      let cols = [...wall.children].filter(el => el.classList.contains('wcol'));
      if (cols.length !== count) {
        const cells = [...wall.querySelectorAll('.wcell')];
        cols.forEach(col => col.remove());
        cols = Array.from({ length: count }, () => { const div = document.createElement('div'); div.className = 'wcol'; return div; });
        cols.forEach(col => wall.appendChild(col));
        const heights = new Array(count).fill(0);
        for (const cell of cells) {
          let best = 0;
          for (let i = 1; i < count; i++) if (heights[i] < heights[best]) best = i;
          cols[best].appendChild(cell);
          heights[best] += (cell.getBoundingClientRect().height || 0) + gap;
        }
      }
      // 新追加的卡片（翻页/无限滚动）塞进当前最矮的一列，保持瀑布流不跳位。
      for (const cell of [...wall.children].filter(el => el.classList.contains('wcell'))) {
        let best = 0, bestH = Infinity;
        cols.forEach((col, index) => { const h = col.offsetHeight; if (h < bestH) { bestH = h; best = index; } });
        cols[best].appendChild(cell);
      }
    }
  }
  let wallResizeTimer = null;
  function scheduleWallLayout() {
    clearTimeout(wallResizeTimer);
    wallResizeTimer = setTimeout(() => layoutWalls($('content') || document), 120);
  }
  window.addEventListener('resize', scheduleWallLayout);
  if (window.ResizeObserver && $('content')) new ResizeObserver(scheduleWallLayout).observe($('content'));
  window.layoutWalls = layoutWalls;

  // 浏览与智能分类共用的三种视图渲染，opts 透传到卡片渲染器。
  function renderEntryCollection(content, entries, opts = {}) {
    setContentClass('browse');
    if (!entries.length) return;
    if (browseView === 'list') {
      const arrow = browseDir === 'asc' ? '↑' : '↓';
      const withPick = opts.pick !== false;
      const widths = listColWidths.browse || {};
      const colDefs = [...(withPick ? [['sel', 38]] : []), ['name', widths.name || 0], ['type', widths.type || 76], ['res', widths.res || 96], ['size', widths.size || 92], ['date', widths.date || 108], ['people', widths.people || 150]];
      const colgroup = `<colgroup>${colDefs.map(([key, w]) => `<col data-col="${key}" ${w ? `style="width:${w}px"` : ''}>`).join('')}</colgroup>`;
      const th = (key, label, sortKey = key) => `<th class="sortable" data-bsort="${sortKey}">${label}${browseSort === sortKey ? `<span class="arw">${arrow}</span>` : ''}<span class="rz" data-rz="${key}" title="拖动调整列宽"></span></th>`;
      const row = entry => browseRowHtml(entry, opts);
      content.innerHTML = `<table class="btable bz">${colgroup}<thead><tr>${withPick ? '<th></th>' : ''}${th('name', '名称')}${th('type', '类型', 'name')}${th('res', '分辨率')}${th('size', '大小 / 张数')}${th('date', '修改日期')}${th('people', '含人物')}</tr></thead><tbody>${entries.slice(0, PAGE_SIZE).map(row).join('')}</tbody></table>`;
      setPage(content.querySelector('tbody'), entries.slice(PAGE_SIZE).map(row), 0);
    } else if (browseView === 'wall') {
      const cell = entry => wallCellHtml(entry, opts);
      content.innerHTML = `<div class="bwall">${entries.slice(0, PAGE_SIZE).map(cell).join('')}</div>`;
      setPage(content.querySelector('.bwall'), entries.slice(PAGE_SIZE).map(cell), 0);
      layoutWalls(content);
    } else {
      const cell = entry => browseCellHtml(entry, 0, opts);
      content.innerHTML = `<div class="bgrid">${entries.slice(0, PAGE_SIZE).map(cell).join('')}</div>`;
      setPage(content.querySelector('.bgrid'), entries.slice(PAGE_SIZE).map(cell), 0);
    }
  }

  function renderBrowse() {
    const content = $('content');
    const metaEl = document.getElementById('browseMeta');
    const crumbs = scanningPath ? '' : renderBrowseCrumbs(buildDirIndex());
    const crumbBox = document.getElementById('browseCrumbs');
    if (crumbBox) crumbBox.innerHTML = crumbs;
    if (scanningPath) {
      // 新文件源还在扫描：直接显示它自己的工作区，而不是叠在上一个文件源的目录上。
      renderBrowseTree(buildDirIndex());
      if (metaEl) metaEl.textContent = '新文件源扫描中';
      setContentClass('browse');
      content.innerHTML = scanningPlaceholder(0);
      renderBrowseSelbar();
      return;
    }
    const index = buildDirIndex();
    const sourceKey = browseSourceId() || '';
    if (sourceKey !== lastDiskSourceKey) { lastDiskSourceKey = sourceKey; diskDirs.clear(); diskDirsLoading.clear(); }
    if (!index.map.has(browsePath)) browsePath = '.';
    renderBrowseTree(index);
    const entries = browseVisibleEntries(index);
    const node = index.map.get(browsePath);
    const keyword = searchQuery.trim();
    const resNote = resFilterActive() ? ` · ${resFilterText()}，本目录筛出 ${entries.filter(entry => entry.kind !== 'folder').length} 个文件${resProbeRunning() ? '（读取中）' : ''}` : '';
    const meta = index.source ? (keyword ? `本目录匹配 ${entries.length} 项` : `${node ? node.count : 0} 项 · ${browsePath === '.' ? '根目录' : browsePath}`) + resNote : '';
    if (metaEl) metaEl.textContent = meta;
    setContentClass('browse');
    if (!index.source) { content.innerHTML = '<div class="empty">请先添加文件源并扫描。</div>'; renderBrowseSelbar(); return; }
    if (!entries.length) {
      const hidden = node && (node.files.length + node.children.length) > 0;
      const hint = hidden ? `当前筛选条件把这里的 ${node.count} 项都挡住了，把类型或清晰度切回“全部”试试。` : '这个目录下还没有被索引的媒体。';
      content.innerHTML = keyword ? `<div class="empty">当前目录里没有名称包含“${esc(keyword)}”的条目；搜索只作用于当前目录，可进入上级或其他文件夹再搜。</div>` : `<div class="empty">${hint}</div>`;
      renderBrowseSelbar(); return;
    }
    renderEntryCollection(content, entries);
    renderBrowseSelbar();
  }

  // 当前视图里可被勾选的条目：浏览看当前目录，智能分类某个分类页看这个分类的图片。
  function currentVisibleEntries() {
    if (view === 'smart') return smartCategory ? smartCategoryEntries() : [];
    return browseVisibleEntries(buildDirIndex());
  }

  function browseSelectedEntries() {
    return currentVisibleEntries().filter(entry => browseSel.has(entry.id));
  }
  // 通用：取当前视图选中的条目（浏览/智能走 browseSel，人物详情走 personSel）。
  function currentSelectedItems() {
    if (view === 'people' && personDetail) return detailSelectedItems();
    return browseSelectedEntries();
  }

  // 多选时在内容区底部浮出批量操作栏：常用动作外放，其余收进“更多”。
  function renderBrowseSelbar() {
    const info = $('selInfo');
    if (info) { info.classList.remove('show'); info.innerHTML = ''; }
    const box = $('browseBulkBar');
    if (!box) return;
    const count = browseSel.size;
    const smartMode = view === 'smart' && !!smartCategory;
    if (!(view === 'browse' || smartMode) || !count) { box.classList.remove('show'); box.innerHTML = ''; return; }
    const visible = currentVisibleEntries();
    const allPicked = visible.length > 0 && visible.every(entry => browseSel.has(entry.id));
    const lastMove = [...(db.organizationMoves || [])].reverse().find(item => item.kind === 'browse-move' && item.status === 'completed');
    const picked = browseSelectedEntries();
    const folderCount = picked.filter(entry => entry.kind === 'folder').length;
    box.classList.add('show');
    if (smartMode) {
      box.innerHTML = `<span>已选 <b>${count}</b> 张图片</span>
      <button type="button" data-bulk="all" ${allPicked ? 'disabled' : ''}>全选</button>
      <button type="button" data-bulk="invert">反选</button>
      <button type="button" class="primary" data-bulk="classify">分类…</button>
      <button type="button" data-bulk="move">移动…</button>
      <button type="button" data-bulk="copy">复制…</button>
      <button type="button" class="danger" data-bulk="delete">删除</button>
      <div class="bulk-more"><button type="button" data-bulk="more">更多 ▾</button><div class="bulk-menu">
        <button type="button" data-bulk="auto-cat">恢复为自动分类</button>
        ${count === 1 && picked.length === 1 ? '<button type="button" data-bulk="open">打开</button>' : ''}
        <button type="button" data-bulk="clear">取消选择</button>
      </div></div>
      <button type="button" class="ghost" data-bulk="close" title="取消选择">×</button>`;
      return;
    }
    box.innerHTML = `<span>已选 <b>${count}</b> 项${folderCount ? `（含 ${folderCount} 个文件夹）` : ''}</span>
      <button type="button" data-bulk="all" ${allPicked ? 'disabled' : ''}>全选</button>
      <button type="button" data-bulk="invert">反选</button>
      <button type="button" class="primary" data-bulk="move">移动…</button>
      <button type="button" data-bulk="copy">复制…</button>
      <button type="button" class="danger" data-bulk="delete">删除</button>
      <div class="bulk-more"><button type="button" data-bulk="more">更多 ▾</button><div class="bulk-menu">
        ${lastMove ? `<button type="button" data-browse-undo="${esc(lastMove.id)}">撤销上次移动</button>` : ''}
        ${count === 1 && picked.length === 1 ? '<button type="button" data-bulk="open">打开</button>' : ''}
        <button type="button" data-bulk="paste">粘贴到当前目录</button>
        <button type="button" data-bulk="clear">取消选择</button>
      </div></div>
      <button type="button" class="ghost" data-bulk="close" title="取消选择">×</button>`;
  }

  // 人物视图的多选操作条：和浏览区一样沉到内容区底部，不再挤在顶部视图栏里
  function renderPeopleBulkBar() {
    const box = $('peopleBulkBar');
    if (!box) return;
    const count = selectedMergePeople.size;
    if (view !== 'people' || personDetail || !count) { box.classList.remove('show'); box.innerHTML = ''; return; }
    const shown = [...document.querySelectorAll('#content [data-person]')].map(node => node.dataset.person);
    const allPicked = shown.length > 0 && shown.every(pid => selectedMergePeople.has(pid));
    box.classList.add('show');
    box.innerHTML = `<span>已选 <b>${count}</b> 个候选</span>
      <button type="button" data-pbulk="all" ${allPicked ? 'disabled' : ''}>全选可见</button>
      <button type="button" class="primary" data-pbulk="merge" ${count < 2 ? 'disabled' : ''} title="把这几个候选合并成一个分组">合并…</button>
      <button type="button" class="ghost" data-pbulk="recluster" ${count < 2 ? 'disabled' : ''} title="把所选分组的人脸重新聚类，同人合到一组，混入的其他人拆出">重新识别…</button>
      <button type="button" class="ghost" data-pbulk="clear">取消选择</button>
      <button type="button" class="ghost" data-pbulk="close" title="取消选择">×</button>`;
  }

  function updateBrowseSelection() {
    for (const id of [...browseSel]) { if (id.startsWith('f:') && !assetById(id.slice(2))) browseSel.delete(id); }
    document.querySelectorAll('#content [data-bentry]').forEach(node => node.classList.toggle('sel', browseSel.has(node.dataset.bentry)));
    document.querySelectorAll('#content [data-smart-id]').forEach(node => node.classList.toggle('sel', browseSel.has(node.dataset.smartId)));
    renderBrowseSelbar();
  }

  function enterBrowseDir(rel) {
    browsePath = rel || '.';
    browseSel.clear();
    browseAnchor = null;
    treeAllOpen = false;
    // 进入目录并入历史栈；栈顶已是同一路径则不重复快照。
    const top = globalHistory[gPos];
    if (!top || top.browsePath !== browsePath) pushNavSnapshot();
    browseOpen.add('.');
    let cursor = '.';
    for (const piece of browsePath.split('\\')) {
      if (!piece) continue;
      cursor = cursor === '.' ? piece : `${cursor}\\${piece}`;
      browseOpen.add(cursor);
    }
    render();
  }
  // 人脸详情「所在文件夹」标签内下钻：留在本页按该文件夹过滤当前人物素材，不切视图、不清历史栈。
  function openPersonFolderFolder(key) {
    const cut = String(key || '').indexOf('|');
    if (cut < 0) return;
    detailFolder = { sourceId: key.slice(0, cut), rel: key.slice(cut + 1) || '.' };
    personSel.clear(); personAnchor = null;
    render();
  }
  // 判断素材是否属于当前下钻的文件夹（同一文件源 + 同目录或子目录）。
  function assetInDetailFolder(asset) {
    if (!detailFolder) return true;
    if (asset.sourceId !== detailFolder.sourceId) return false;
    const f = asset.folder || '.';
    return f === detailFolder.rel || f.startsWith(`${detailFolder.rel}\\`);
  }
  function browseDirOptions() {
    const index = buildDirIndex();
    const rows = [...index.map.values()].map(node => ({
      path: node.path,
      name: node.path === '.' ? (index.source?.label || '根目录') : node.name,
      depth: node.path === '.' ? 0 : node.path.split('\\').length,
      count: node.count,
    }));
    rows.sort((a, b) => (a.path === '.' ? -1 : b.path === '.' ? 1 : a.path.localeCompare(b.path, 'zh')));
    return rows;
  }

  function showIssueDetail(errors, summary) {
    const rows = (errors || []).slice(0, 200);
    if (!rows.length) return;
    let box = document.getElementById('issueBox');
    if (box) box.remove();
    box = document.createElement('div');
    box.id = 'issueBox';
    box.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.38);z-index:200;display:flex;align-items:center;justify-content:center;padding:24px';
    box.innerHTML = `<div style="background:var(--panel);border-radius:14px;max-width:660px;width:88vw;max-height:76vh;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 24px 64px rgba(15,23,42,.32)">
      <div style="padding:16px 20px 12px;border-bottom:1px solid #eef2f7"><div style="font-size:14.5px;font-weight:650">${esc(summary || '操作未全部完成')}</div><div style="font-size:12px;color:#667085;margin-top:4px">共 ${rows.length} 条失败记录，下面是每项的原因</div></div>
      <div style="overflow:auto;padding:6px 20px 14px">${rows.map(item => `<div style="padding:8px 0;border-bottom:1px solid #f2f5f9"><div style="font-size:12.5px;color:#101828;word-break:break-all;line-height:1.5">${esc(item.path || item.name || '')}</div><div style="font-size:12px;color:#b42318;margin-top:2px;word-break:break-all">${esc(item.error || item.message || item.reason || '未知原因')}</div></div>`).join('')}</div>
      <div style="padding:12px 20px;border-top:1px solid #eef2f7;text-align:right"><button type="button" class="btn" id="issueClose">关闭</button></div>
    </div>`;
    document.body.appendChild(box);
    box.addEventListener('click', event => { if (event.target === box || event.target.id === 'issueClose') box.remove(); });
  }

  function currentSnapshot() {
    return {
      view, activeSource, activePerson, personDetail, browsePath, activeFolder, smartCategory,
      type, viewMode, browseSort, browseDir, browseDensity, resFilter, searchQuery, personQuery,
      peopleType, peopleDensity, personSort, personFaceFilter, showIgnoredPeople,
      detailSort, detailDir, personDetailTab, detailFSort, detailFDir, detailFolder,
      treeAllOpen, browseOpen: [...browseOpen],
    };
  }
  function pushNavSnapshot() {
    globalHistory = globalHistory.slice(0, gPos + 1);
    globalHistory.push(currentSnapshot());
    if (globalHistory.length > 100) globalHistory.shift();
    gPos = globalHistory.length - 1;
    updateNavButtons();
  }
  function resetNavHistory() {
    globalHistory = [currentSnapshot()];
    gPos = 0;
    updateNavButtons();
  }
  function applySnapshot(snap) {
    if (!snap) return;
    view = snap.view; activeSource = snap.activeSource; activePerson = snap.activePerson;
    personDetail = snap.personDetail; browsePath = snap.browsePath; activeFolder = snap.activeFolder; smartCategory = snap.smartCategory; detailFolder = snap.detailFolder || null;
    syncViewTabs(view);
    // 还原导航时一并带回视图态：类型/视图/排序/清晰度/搜索词/树展开，避免后退后被当前全局值重置。
    if (snap.type !== undefined) type = snap.type;
    if (snap.viewMode !== undefined) { viewMode = snap.viewMode; browseView = peopleView = detailView = viewMode; }
    if (snap.browseSort !== undefined) browseSort = snap.browseSort;
    if (snap.browseDir !== undefined) browseDir = snap.browseDir;
    if (snap.browseDensity !== undefined) browseDensity = snap.browseDensity;
    if (snap.resFilter !== undefined) resFilter = snap.resFilter;
    if (snap.searchQuery !== undefined) searchQuery = snap.searchQuery;
    if (snap.personQuery !== undefined) personQuery = snap.personQuery;
    // peopleType 是人脸视图的全局类型偏好，详情内切换后返回顶层保持，不随导航快照回退。
    if (snap.peopleDensity !== undefined) peopleDensity = snap.peopleDensity;
    if (snap.personSort !== undefined) personSort = snap.personSort;
    if (snap.personFaceFilter !== undefined) personFaceFilter = snap.personFaceFilter;
    if (snap.showIgnoredPeople !== undefined) showIgnoredPeople = snap.showIgnoredPeople;
    if (snap.detailSort !== undefined) detailSort = snap.detailSort;
    if (snap.detailDir !== undefined) detailDir = snap.detailDir;
    if (snap.personDetailTab !== undefined) personDetailTab = snap.personDetailTab;
    if (snap.detailFSort !== undefined) detailFSort = snap.detailFSort;
    if (snap.detailFDir !== undefined) detailFDir = snap.detailFDir;
    if (snap.treeAllOpen !== undefined) treeAllOpen = snap.treeAllOpen;
    if (Array.isArray(snap.browseOpen)) browseOpen = new Set(snap.browseOpen);
    browseSel.clear(); personSel.clear(); personAnchor = null;
    render();
    if (personDetail && activePerson && !String(activePerson).startsWith('live:')) loadPersonFolders();
  }
  function goBack() { if (gPos > 0) { gPos -= 1; applySnapshot(globalHistory[gPos]); updateNavButtons(); } }
  function goForward() { if (gPos >= 0 && gPos < globalHistory.length - 1) { gPos += 1; applySnapshot(globalHistory[gPos]); updateNavButtons(); } }
  function updateNavButtons() {
    document.querySelectorAll('#contextBar [data-nav]').forEach(btn => {
      const delta = Number(btn.dataset.nav);
      btn.disabled = delta < 0 ? gPos <= 0 : gPos >= globalHistory.length - 1;
    });
  }
  function goNav(delta) { if (delta < 0) goBack(); else goForward(); }

  function clipboardFromSelection(mode) {
    const picked = currentSelectedItems();
    if (!picked.length) { setStatus(`请先选择要${mode === 'copy' ? '复制' : '剪切'}的文件或文件夹`, 'error'); return; }
    clipboard = { mode, items: picked.map(entry => ({ kind: entry.kind, id: entry.id || '', path: entry.path, abs: entry.abs, name: entry.name, parent: entry.path.includes('\\') ? entry.path.slice(0, entry.path.lastIndexOf('\\')) : '.' })) };
    setStatus(`已${mode === 'copy' ? '复制' : '剪切'} ${clipboard.items.length} 项：到目标文件夹后按 Ctrl+V 粘贴`);
  }
  async function pasteClipboard(targetRel = browsePath) {
    if (!clipboard || !clipboard.items.length) { setStatus('剪贴板是空的：先按 Ctrl+C 复制或 Ctrl+X 剪切', 'error'); return false; }
    const target = targetRel || '.';
    const items = clipboard.items.filter(item => item.parent !== target);
    if (!items.length) { setStatus('这些项目已经在目标文件夹里了'); return false; }
    const ok = await transferBrowseEntries(items, target, clipboard.mode, { silent: true });
    if (ok) {
      if (clipboard.mode === 'move') clipboard = null;
      renderBrowseSelbar();
    }
    return ok;
  }

  function toast(message, duration = 1000) {
    let box = document.getElementById('browseToast');
    if (!box) {
      box = document.createElement('div');
      box.id = 'browseToast';
      box.style.cssText = 'position:fixed;left:50%;bottom:18px;transform:translateX(-50%);background:var(--bar-bg);color:var(--bar-ink);font-size:12.5px;padding:8px 16px;border-radius:9px;z-index:80;box-shadow:0 10px 26px rgba(15,23,42,.3);opacity:0;transition:opacity .16s;pointer-events:none;max-width:76vw;text-align:center;line-height:1.5';
      document.body.appendChild(box);
    }
    box.textContent = message;
    const detailBar = document.getElementById('detailSelbar');
    box.style.bottom = detailBar && detailBar.classList.contains('show') ? '86px' : '18px';
    box.style.opacity = '1';
    clearTimeout(box._timer);
    box._timer = setTimeout(() => { box.style.opacity = '0'; }, duration);
  }
  // ---------- 就地帮助气泡：悬浮和点击都在按钮旁边显示，不再甩到窗口下方 ----------
  function helpTipBox() {
    let box = document.getElementById('helpTip');
    if (!box) {
      box = document.createElement('div');
      box.id = 'helpTip';
      box.className = 'help-tip';
      box.hidden = true;
      document.body.appendChild(box);
    }
    return box;
  }
  let helpTipAnchor = null, helpTipPinned = false;
  function placeHelpTip(anchor) {
    const box = helpTipBox();
    if (!anchor || box.hidden) return;
    const gap = 10;
    const rect = anchor.getBoundingClientRect();
    const bw = box.offsetWidth, bh = box.offsetHeight;
    // 默认贴在按钮左侧并垂直居中；左边放不下就落到按钮下方、右对齐按钮。
    let left = rect.left - bw - gap;
    let top = rect.top + rect.height / 2 - bh / 2;
    if (left < 8) {
      left = Math.min(Math.max(8, rect.right - bw), window.innerWidth - bw - 8);
      top = rect.bottom + gap;
    }
    top = Math.max(8, Math.min(top, window.innerHeight - bh - 8));
    box.style.left = `${Math.round(left)}px`;
    box.style.top = `${Math.round(top)}px`;
  }
  function showHelpTip(anchor, text, pinned = false) {
    if (!anchor || !text) return;
    const box = helpTipBox();
    box.textContent = text;
    box.hidden = false;
    helpTipAnchor = anchor;
    helpTipPinned = pinned;
    placeHelpTip(anchor);
  }
  function hideHelpTip(force = false) {
    if (helpTipPinned && !force) return;
    const box = helpTipBox();
    box.hidden = true;
    box.style.left = '-9999px';
    helpTipAnchor = null;
    helpTipPinned = false;
  }
  document.addEventListener('mouseover', event => {
    const el = event.target.closest('[data-help-tip]');
    if (!el) return;
    if (helpTipPinned && helpTipAnchor === el) return;
    if (event.relatedTarget && el.contains(event.relatedTarget)) return;
    showHelpTip(el, el.dataset.helpTip || '');
  });
  document.addEventListener('mouseout', event => {
    const el = event.target.closest('[data-help-tip]');
    if (!el) return;
    if (event.relatedTarget && el.contains(event.relatedTarget)) return;
    if (helpTipPinned) return;
    hideHelpTip();
  });
  window.addEventListener('resize', () => { if (helpTipAnchor && !helpTipBox().hidden) placeHelpTip(helpTipAnchor); });
  window.addEventListener('scroll', () => hideHelpTip(true), true);

  function openBrowseTransfer(mode = 'move') {
    const picked = browseSelectedEntries();
    if (!picked.length) { setStatus('请先选择要处理的文件或文件夹', 'error'); return; }
    if (picked.length > 200) { setStatus('单次最多处理 200 项，请分批操作', 'error'); return; }
    browseDialogState = { mode, target: browsePath, filter: '' };
    $('bdFilter').value = '';
    $('browseDialog').showModal();
    renderBrowseDialog();
  }

  function renderBrowseDialog() {
    const state = browseDialogState;
    if (!state) return;
    const picked = state.items || browseSelectedEntries();
    const customOnly = state.customOnly === true;
    const folderCount = picked.filter(entry => entry.kind === 'folder').length;
    $('bdTitle').textContent = state.mode === 'copy' ? '复制到文件夹' : '移动到文件夹';
    $('bdItems').innerHTML = `已选 <b>${picked.length}</b> 项${folderCount ? `（含 ${folderCount} 个文件夹，会连同其中全部文件一起处理）` : ''}：${picked.slice(0, 3).map(entry => esc(entry.name)).join('、')}${picked.length > 3 ? ` 等 ${picked.length} 项` : ''}`;
    $('bdModes').innerHTML = [['move', '移动', '剪切到目标位置，原位置不再保留'], ['copy', '复制', '在目标位置生成副本，原文件保留']]
      .map(([value, title, desc]) => `<button type="button" class="opt ${state.mode === value ? 'active' : ''}" data-bd-mode="${value}"><div class="ot">${title}</div><div class="od">${desc}</div></button>`).join('');
    const keyword = String(state.filter || '').trim().toLowerCase();
    const pickedFolders = picked.filter(entry => entry.kind === 'folder').map(entry => entry.abs);
    const custom = /^([A-Za-z]:[\\/]|\\\\)/.test(String(state.target || ''));
    const rows = customOnly ? [] : browseDirOptions().filter(node => !keyword || node.name.toLowerCase().includes(keyword) || node.path.toLowerCase().includes(keyword));
    const customRow = custom ? `<div class="drow on" data-bd-target="${esc(state.target)}">${folderIcon}<span class="dn">${esc(baseNameOf(state.target))}</span><span class="dp">${esc(state.target)}</span></div>` : '';
    $('bdFilter').style.display = customOnly ? 'none' : '';
    $('bdDirs').innerHTML = customOnly
      ? (customRow || '<div class="sub" style="padding:12px 10px">还没有选目标。点上面“选择其他文件夹…”，目标要在已添加的文件源里。</div>')
      : customRow + (rows.length ? rows.map(node => {
        const blocked = pickedFolders.some(abs => node.path === '.' ? false : abs.toLowerCase() === absTarget(node.path).toLowerCase() || abs.toLowerCase().startsWith(`${absTarget(node.path).toLowerCase()}\\`));
        const style = blocked ? 'opacity:.38;cursor:not-allowed;' : `padding-left:${9 + Math.min(node.depth, 6) * 11}px`;
        return `<div class="drow ${state.target === node.path ? 'on' : ''}" ${blocked ? 'data-blocked="1"' : `data-bd-target="${esc(node.path)}"`} style="${style}">${folderIcon}<span class="dn">${esc(node.name)}</span><span class="dp">${node.path === '.' ? '根目录' : `${node.count} 项`}</span></div>`;
      }).join('') : (custom ? '' : '<div class="sub" style="padding:10px">没有匹配的文件夹</div>'));
    const targetLabel = targetLabelOf(state.target);
    $('bdSum').innerHTML = `${picked.length} 项 → <b>${esc(targetLabel)}</b>`;
    $('bdRun').textContent = state.mode === 'copy' ? '复制到此' : '移动到此';
    $('bdRun').disabled = false;
  }

  async function transferBrowseEntries(entries, targetRel, mode, { silent = false } = {}) {
    if (syncBusyBlock()) return false;
    const relativeTarget = /^([A-Za-z]:[\\/]|\\\\)/.test(String(targetRel || '')) ? '' : targetRel;
    const list = entries.filter(entry => !(entry.kind === 'folder' && relativeTarget && (entry.path === relativeTarget || (entry.path !== '.' && relativeTarget.startsWith(`${entry.path}\\`)))));
    if (!list.length) { setStatus('不能移动到自身或其子目录', 'error'); return false; }
    if (list.length < entries.length) setStatus('已跳过不能放进自己里面的文件夹');
    const verb = mode === 'copy' ? '复制' : '移动';
    const targetLabel = targetLabelOf(targetRel);
    setSyncBusy(`正在${verb} ${list.length} 项到「${targetLabel}」…`);
    try {
      const result = await readJson(await fetch('/api/files/transfer', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode, targetDir: absTarget(targetRel), items: list.map(entry => ({ path: entry.abs })) }) }));
      if (result.db) db = { ...db, ...result.db };
      invalidateBrowseCaches();
      browseSel.clear();
      browseAnchor = null;
      render();
      const done = mode === 'copy' ? result.copied : result.moved;
      const summary = `${verb}完成：${done} 项到「${targetLabel}」${result.renamed ? `，${result.renamed} 项同名已自动编号` : ''}${result.failed ? `，失败 ${result.failed} 项` : ''}`;
      setStatus(summary, result.failed ? 'error' : '');
      if (result.failed) showIssueDetail(Array.isArray(result.errors) ? result.errors : [], summary);
      toast(summary);
      return true;
    } catch (error) {
      setStatus(`${verb}失败：${error.message}`, 'error');
      return false;
    } finally {
      clearSyncBusy();
    }
  }

  async function runBrowseTransfer() {
    const state = browseDialogState;
    if (!state) return;
    const picked = state.items || browseSelectedEntries();
    if (!picked.length) return;
    $('bdRun').disabled = true;
    const ok = await transferBrowseEntries(picked, state.target, state.mode, { silent: true });
    if (ok && /^([A-Za-z]:[\\/]|\\\\)/.test(String(state.target || ''))) saveSettings({ transferTarget: state.target });
    if (ok && state.items) { personSel.clear(); personAnchor = null; }
    $('browseDialog').close();
    browseDialogState = null;
    render();
  }

  function visibleAssets() {
    return scopedAssets().filter(asset => (type === 'all' || asset.type === type) && (!activeFolder || asset.folder === activeFolder || String(asset.folder || '').startsWith(`${activeFolder}\\`)));
  }
  const PAGE_SIZE = 180;
  let pageState = null;
  function setPage(el, cards, shown) {
    pageState = el && cards.length > shown ? { el, cards, index: shown } : null;
  }
  function appendNextPage() {
    if (!pageState || !pageState.el.isConnected || pageState.index >= pageState.cards.length) return false;
    const slice = pageState.cards.slice(pageState.index, pageState.index + PAGE_SIZE);
    pageState.index += slice.length;
    pageState.el.insertAdjacentHTML('beforeend', slice.join(''));
    layoutWalls(pageState.el);
    return true;
  }
  document.addEventListener('scroll', event => {
    const target = event.target;
    if (!(target instanceof Element) || target.id !== 'content') return;
    if (target.scrollTop + target.clientHeight > target.scrollHeight - 600) appendNextPage();
  }, { capture: true, passive: true });

  // ---------- 智能分类视图 ----------
  function smartTotal() {
    return smartData && smartData.counts ? Object.values(smartData.counts).reduce((sum, value) => sum + Number(value || 0), 0) : 0;
  }
  // 选项卡张数：当前源有完整结果就用完整结果，否则用轻量缓存（不依赖是否进过智能分类选项卡）。
  function smartCountValue(sourceId = activeSource) {
    if (smartData && smartData.sourceId === sourceId && smartData.counts) return smartTotal();
    if (smartCountCache && smartCountCache.sourceId === sourceId) return Number(smartCountCache.total || 0);
    return 0;
  }
  function paintSmartCount() {
    const node = $('countSmart');
    if (!node) return;
    const total = smartCountValue();
    node.textContent = total ? `(${total})` : '';
  }
  // 启动、切源、分类任务结束时各补一次：只取统计不取逐张结果，约 1KB。
  async function primeSmartCount(sourceId = activeSource) {
    if (!sourceId) { smartCountCache = null; paintSmartCount(); return; }
    try {
      const data = await readJson(await fetch(`/api/categories?sourceId=${encodeURIComponent(sourceId)}&light=1`));
      if (!data || data.sourceId !== sourceId || sourceId !== activeSource) return;
      const total = data.counts ? Object.values(data.counts).reduce((sum, value) => sum + Number(value || 0), 0) : 0;
      smartCountCache = { sourceId, total };
      paintSmartCount();
    } catch { /* 取不到就维持原样，进入智能分类选项卡时会再拉一次完整结果 */ }
  }
  async function loadSmart(options = {}) {
    // silent：任务进行中的静默刷新，只换统计和封面，不打断当前滚动位置，也不显示加载态。
    const silent = !!options.silent;
    if (!activeSource) {
      smartData = { sourceId: null, status: 'none', items: {}, counts: {}, previews: {}, imageTotal: 0 };
      if (view === 'smart') render();
      return;
    }
    if (!silent) smartLoading = true;
    const scrollSnap = silent ? scrollAnchorSnapshot() : null;
    try {
      const query = `sourceId=${encodeURIComponent(activeSource)}${silent ? '&light=1' : ''}`;
      const data = await readJson(await fetch(`/api/categories?${query}`));
      if (data.sourceId === activeSource) {
        if (silent && smartData && smartData.items) {
          // 轻量响应不含逐张 items/manual，沿用上一份完整结果，只更新进度相关字段。
          smartData = { ...smartData, ...data, items: smartData.items, manual: smartData.manual };
        } else smartData = data;
        const live = !!(data.job && ['queued', 'running'].includes(data.job.status));
        if (live) { smartProgress = data.job; updateSmartButton(true); pollSmartJob(data.job.id); }
        else if (!live && !smartRunning()) updateSmartButton(false);
      }
    } catch (error) {
      if (silent) return;
      smartData = { sourceId: activeSource, status: 'error', items: {}, counts: {}, previews: {}, imageTotal: 0 };
      setStatus(`读取智能分类失败：${error.message}`, 'error');
    }
    smartLoading = false;
    if (view === 'smart') {
      render();
      if (scrollSnap) restoreScrollAnchor(scrollSnap);
    }
  }
  // 切库/启动时把当前库自己还在跑的分类任务接回来：别的库的任务留在它们自己的界面里。
  async function restoreSmartJob() {
    if (!activeSource) return;
    if (smartProgress && ['queued', 'running'].includes(smartProgress.status) && smartProgress.sourceId === activeSource) return;
    try {
      const data = await readJson(await fetch(`/api/categories?sourceId=${encodeURIComponent(activeSource)}&light=1`));
      if (data.sourceId !== activeSource) return;
      const job = data.job;
      if (job && ['queued', 'running'].includes(job.status)) {
        smartProgress = { ...job, sourceId: activeSource };
        updateSmartButton(true);
        pollSmartJob(job.id);
      } else if (smartProgress && smartProgress.sourceId !== activeSource) {
        smartProgress = null; updateSmartButton(false);
      }
    } catch { /* 读不到就当作没有任务 */ }
  }
  async function pollSmartJob(jobId) {
    if (smartJobId === jobId) return;
    smartJobId = jobId;
    let tick = 0;
    for (;;) {
      let job;
      try { job = await readJson(await fetch(`/api/jobs/${encodeURIComponent(jobId)}`)); } catch { break; }
      const jobSource = job.sourceId || smartProgress?.sourceId || null;
      const visible = !jobSource || jobSource === activeSource;
      smartProgress = { ...job, sourceId: jobSource };
      syncTaskFromJob(job);
      const total = Number(job.total || 0), done = Number(job.processed || 0);
      const queuedNote = job.status === 'queued' ? (job.message || '排队中，等待前面的任务结束') : '';
      if (visible) {
        paintJobProgress(jobId, total ? done / total * 100 : 0, queuedNote || `智能分类：${done}/${total}`, jobSource);
        updateSmartStatusCard(job);
      }
      // 每 3 秒左右静默拉一次轻量结果，边跑边看已经分好类的部分。
      tick += 1;
      if (tick % 3 === 0 && visible && view === 'smart' && ['queued', 'running'].includes(job.status)) await loadSmart({ silent: true });
      // 不在智能分类选项卡时也让顶栏张数跟着涨（只补统计，不动逐张结果）
      else if (tick % 6 === 0 && visible && ['queued', 'running'].includes(job.status)) await primeSmartCount();
      if (job.status === 'completed') {
        smartProgress = null; smartJobId = null; releaseJobProgress(jobId); updateSmartButton(false);
        if (visible) { setStatus(`智能分类完成：${total} 张图片`); toast(`智能分类完成：${total} 张图片`, 2200); await loadSmart(); await primeSmartCount(); }
        return;
      }
      if (job.status === 'failed') {
        smartProgress = null; smartJobId = null; releaseJobProgress(jobId); updateSmartButton(false);
        if (visible) { setStatus(`智能分类失败：${job.error || job.message || '未知错误'}`, 'error'); toast('智能分类失败，请稍后重试', 2600); if (view === 'smart') render(); }
        return;
      }
      if (job.status === 'cancelled') {
        smartProgress = null; smartJobId = null; releaseJobProgress(jobId); updateSmartButton(false);
        if (visible) { setStatus('已取消智能分类'); await loadSmart(); await primeSmartCount(); }
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 900));
    }
    releaseJobProgress(jobId);
    smartJobId = null;
  }
  function updateSmartStatusCard(job) {
    const box = document.getElementById('smartStatus');
    if (!box || !job) return;
    const total = Number(job.total || 0), done = Number(job.processed || 0);
    const bar = box.querySelector('.bar i');
    if (bar) bar.style.width = `${total ? Math.round(done / total * 100) : 0}%`;
    const count = document.getElementById('smartStatusCount');
    if (count) count.textContent = `${done}/${total}`;
    const text = box.querySelector('[data-smart-status-text]');
    if (text) text.textContent = job.status === 'queued' ? '排队中…' : '正在分类…';
  }
  async function startSmartRun(mode) {
    if (!activeSource) { toast('请先选择文件源', 1600); return; }
    if (smartRunning()) { setStatus('智能分类正在进行中，请等待当前任务完成。'); return; }
    const want = mode === 'full' ? 'full' : 'incremental';
    closeSmartRunMenu();
    try {
      const result = await readJson(await fetch('/api/categories/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sourceId: activeSource, mode: want }) }));
      if (result.status === 'up-to-date') {
        setStatus('没有需要增量识别的图片，分类结果已是最新');
        toast('没有新增或未分类的图片，已是最新', 2400);
        await loadSmart();
        return;
      }
      smartProgress = { id: result.jobId, sourceId: activeSource, status: result.status || 'queued', total: result.total || 0, processed: 0, mode: result.mode || want };
      smartJobId = null;
      updateSmartButton(true);
      notifyQueued(result, '智能分类');
      if (view === 'smart') render();
      pollSmartJob(result.jobId);
    } catch (error) { updateSmartButton(false); setStatus(`启动智能分类失败：${error.message}`, 'error'); toast(`启动智能分类失败：${error.message}`, 2600); }
  }
  function closeSmartRunMenu() {
    document.querySelectorAll('.splitmenu').forEach((menu) => { menu.hidden = true; });
    document.querySelectorAll('[data-act="smart-menu"],[data-act="recog-menu"]').forEach((btn) => btn.setAttribute('aria-expanded', 'false'));
  }
  function toggleSplitMenu(btn) {
    const menu = btn.parentElement.querySelector('.splitmenu');
    const open = !!(menu && !menu.hidden);
    closeSmartRunMenu();
    if (menu && !open) { menu.hidden = false; btn.setAttribute('aria-expanded', 'true'); }
  }
  function smartRunHtml(variant) {
    const running = smartRunning();
    const hasResult = !!(smartData && smartData.items && Object.keys(smartData.items).length);
    const cls = variant === 'primary' ? 'btn primary' : 'btn';
    if (running) return `<button class="${cls}" type="button" disabled>分类中…</button><button class="btn" type="button" data-act="smart-cancel" title="取消当前分类任务">取消</button>`;
    const total = Number(smartData?.imageTotal || 0) || Number(smartData?.total || 0);
    const minutes = Math.max(1, Math.round(total * 0.155 / 60));
    return `<div class="splitbtn">
        <button class="${cls}" type="button" data-act="smart-run" data-mode="incremental" title="只识别新增或还没分类的图片，几秒到一两分钟">分类识别</button>
        <button class="${cls} splitcaret" type="button" data-act="smart-menu" aria-haspopup="true" aria-expanded="false" title="选择增量或全量识别">▾</button>
        <div class="splitmenu" hidden>
          <button type="button" data-act="smart-run" data-mode="incremental"><b>增量识别</b><small>${hasResult ? '只处理新增或未分类的图片，速度最快' : '首次运行会对全部图片分类'}</small></button>
          <button type="button" data-act="smart-run" data-mode="full"><b>全量识别</b><small>重新分析全部 ${total ? total.toLocaleString() : ''} 张图片${total ? `，约 ${minutes} 分钟` : ''}</small></button>
        </div>
      </div>`;
  }
  function personRunHtml(variant) {
    // 识别按钮只在「发起任务的那个库」显示识别中/取消；别的库照常可以发起自己的任务。
    const runningJob = currentJob && (!currentJobSource || currentJobSource === activeSource);
    const running = !!(runningJob || (personBusy && (!personBusySource || personBusySource === activeSource)));
    const cls = variant === 'primary' ? 'btn primary' : 'btn';
    if (running) return `<button class="${cls}" type="button" disabled>识别中…</button><button class="btn" type="button" data-act="recog-cancel" title="取消当前人脸识别任务">取消</button>`;
    const total = sourceAssets().filter(asset => asset.type === 'image').length;
    return `<div class="splitbtn">
        <button class="${cls}" type="button" data-act="recog-run" data-mode="incremental" title="只识别新增的照片，新面孔自动并入已有分组">人脸识别</button>
        <button class="${cls} splitcaret" type="button" data-act="recog-menu" aria-haspopup="true" aria-expanded="false" title="选择增量或全量识别">▾</button>
        <div class="splitmenu" hidden>
          <button type="button" data-act="recog-run" data-mode="incremental"><b>增量识别</b><small>只处理没识别过的文件，按相似度并入现有人物，不重排已命名分组</small></button>
          <button type="button" data-act="recog-run" data-mode="ungrouped"><b>未分组识别</b><small>只重跑之前检出过脸、但没归进任何人物组的素材，按新门槛重新并入现有分组</small></button>
          <button type="button" data-act="recog-run" data-mode="full"><b>全量识别</b><small>重新分析 ${total ? total.toLocaleString() : '全部'} 张照片并重建所有人物分组，名字会尽量保留</small></button>
        </div>
      </div><button class="btn" type="button" data-act="person-auto-name" title="按照片所在的人名文件夹，给还没命名的人物分组自动命名（不会覆盖你手动改过的名字）">按文件夹命名</button>`;
  }
  // ---------- 本库校准 ----------
  let calibData = null, calibTimer = null;
  async function openCalibDialog() {
    const dialog = $('calibDialog');
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    $('calibBody').innerHTML = '<p class="sub">读取中…</p>';
    $('calibRebuild').onclick = () => buildCalibration();
    $('calibReset').onclick = () => resetCalibration();
    $('calibCancel').onclick = () => cancelCalibration();
    $('calibHintBtn').onclick = () => { $('calibBody').insertAdjacentHTML('beforeend', calibUsageHtml()); $('calibHintBtn').disabled = true; };
    await refreshCalib();
  }
  function calibUsageHtml() {
    const min = Number(calibData?.minSamples || 12);
    return `<div class="calib-how"><b>怎么用</b><ol>
      <li>在「智能分类」里点任意一张图，用右侧面板的类别按钮改正它的分类（改成「其他」也算，而且「其他」正是校准要的反例）。</li>
      <li>一类攒到 ${min} 张、同时别的类也有 ${min} 张反例，再回这里点「重新校准」；样本或反例不够的类别继续用出厂门槛。</li>
      <li>校准只微调每类的合格门槛（在出厂值 ±30% 内），CLIP 打分和识别逻辑不变。校准后旧结果会提示「分类器已升级」，点「重新分类」跑一遍即可生效。</li>
      <li>校准是<b>全局</b>的：不管你手动改的是哪个文件源的图，都会一起当标注统计；训练出的门槛对每个文件源都生效，不用按源分别校准。</li>
    </ol><p class="sub">想让它更准就继续改：改错一次就是一条标注，越用越贴你的照片。</p></div>`;
  }
  async function refreshCalib() {
    try {
      calibData = await readJson(await fetch('/api/calibration'));
      renderCalib();
      if (calibData.job && ['queued', 'running'].includes(calibData.job.status)) pollCalib();
    } catch (error) { $('calibBody').innerHTML = `<p class="error">读取校准状态失败：${esc(error.message)}</p>`; }
  }
  async function pollCalib() {
    clearTimeout(calibTimer);
    try {
      const data = await readJson(await fetch('/api/calibration'));
      calibData = data;
      renderCalib();
      const job = data.job || {};
      const calibTask = { id: job.id || 'calibration', kind: 'calibration', sourceId: activeSource, status: job.status, total: Number(job.progress?.total || 0), processed: Number(job.progress?.done || 0), message: job.message || '', error: job.error || null };
      syncTaskFromJob(calibTask);
      if (['queued', 'running'].includes(job.status)) {
        // 校准在后台跑：弹窗关掉也继续把进度画到库内进度条，方便一边看别的视图一边等。
        const jobId = job.id || 'calibration';
        const total = Number(job.progress?.total || 0), done = Number(job.progress?.done || 0);
        const pct = total ? done / total * 100 : 0;
        const base = job.message || '进行中';
        const text = `本库校准：${/\d+\s*\/\s*\d+/.test(base) ? base : `${base}${total ? ` · ${done}/${total}` : ''}`}`;
        const dialogOpen = !!$('calibDialog')?.open;
        // 弹窗开着时用户看弹窗里的条；关掉后校准接管库内状态条（识别等任务在它跑完后自动接回）。
        if (!dialogOpen) progressOwner = jobId;
        paintJobProgress(jobId, pct, text);
        calibTimer = setTimeout(pollCalib, 1200);
        return;
      }
      releaseJobProgress(job.id || 'calibration');
      if (job.status === 'completed') {
        setProgress(100);
        setStatus(job.message || '校准完成，记得重新分类');
        toast(job.message || '校准完成，记得重新分类', 3200);
        await loadSmart();
      } else if (job.status === 'failed') {
        setStatus(job.message || '校准失败', 'error');
        toast(job.message || '校准失败', 3200);
      } else if (job.status === 'cancelled') {
        setProgress(0);
        setStatus('已取消本库校准');
        toast('已取消本库校准', 2200);
      }
    } catch (error) { toast(`校准状态读取失败：${error.message}`, 2600); }
  }
  async function buildCalibration() {
    const btn = $('calibRebuild');
    if (btn) btn.disabled = true;
    try {
      await readJson(await fetch('/api/calibration/build', { method: 'POST' }));
      toast('开始校准，关掉这个窗口会在后台继续，进度显示在库里', 2600);
      await pollCalib();
    } catch (error) { toast(error.message, 3200); }
    finally { if (btn) btn.disabled = false; }
  }
  async function cancelCalibration() {
    const btn = $('calibCancel');
    if (btn) btn.disabled = true;
    try {
      await readJson(await fetch('/api/calibration/cancel', { method: 'POST' }));
      clearTimeout(calibTimer);
      await refreshCalib();
    } catch (error) { toast(`取消失败：${error.message}`, 2600); }
    finally { if (btn) btn.disabled = false; }
  }
  async function resetCalibration() {
    const btn = $('calibReset');
    if (!calibData?.ready) { toast('当前就是出厂门槛，不需要还原', 2200); return; }
    if (!window.confirm('还原默认会删除本库校准结果，所有类别回到出厂门槛（你手动改过的分类标注会保留，之后还能重新校准）。继续？')) return;
    if (btn) btn.disabled = true;
    try {
      await readJson(await fetch('/api/calibration/reset', { method: 'POST' }));
      $('calibHintBtn').disabled = false;
      await refreshCalib();
      await loadSmart();
      toast('已还原为出厂门槛，旧分类结果需要重新分类才会跟上', 3200);
    } catch (error) { toast(`还原失败：${error.message}`, 3200); }
    finally { if (btn) btn.disabled = !calibData?.ready; }
  }
  function renderCalib() {
    const body = $('calibBody');
    if (!body || !calibData) return;
    const job = calibData.job || {};
    const running = ['queued', 'running'].includes(job.status);
    const classes = calibData.classes || {};
    const pending = calibData.pendingByClass || {};
    const min = Number(calibData.minSamples || 12);
    const names = Object.keys(CATEGORY_LABELS).filter(name => name !== 'other');
    const tuned = names.filter(name => classes[name]?.threshold);
    const rows = names.map(name => {
      const trained = classes[name];
      const count = Number(trained?.count || 0) || Number(pending[name] || 0);
      const enough = count >= min;
      let state;
      if (trained?.threshold) state = `已校准 ${trained.threshold}（出厂 ${trained.base ?? '—'}）`;
      else if (trained?.skipped) state = `未生效 · ${trained.skipped}`;
      else if (enough) state = '可参与，待校准';
      else if (count) state = `还差 ${min - count} 张`;
      else state = '—';
      const cls = trained?.threshold ? 'ok' : trained?.skipped ? 'muted' : enough ? 'warn' : 'muted';
      return `<tr><td>${CATEGORY_LABELS[name]}</td><td>${count || '—'}</td><td class="${cls}">${state}</td></tr>`;
    }).join('');
    body.innerHTML = `
      <div class="calib-status">
        <span class="dot ${calibData.ready ? 'on' : ''}"></span>
        ${calibData.ready
          ? `当前生效（全部文件源共用一套）：${tuned.length ? `${tuned.length} 个类别已校准（门槛 + 同类近邻）` : '没有类别达到校准条件'} · 共 ${Number(calibData.samples || 0)} 张标注 · ${esc(String(calibData.builtAt || '').replace('T', ' ').slice(0, 16))} 生成`
          : `还没有校准过，已收集 ${Number(calibData.pending || 0)} 条手动标注`}
      </div>
      ${running ? `<div class="calib-run">
        <div class="calib-run-head"><span>${esc(job.message || '校准中…')}</span><b>${job.progress?.total ? `${Math.round((job.progress.done || 0) / job.progress.total * 100)}%` : '准备中'}</b></div>
        <div class="calib-bar"><i style="width:${job.progress?.total ? Math.max(2, Math.min(100, Math.round((job.progress.done || 0) / job.progress.total * 100))) : 2}%"></i></div>
        <div class="sub calib-run-note">关掉这个窗口不影响校准，进度会显示在库里的状态条上。</div>
      </div>` : ''}
      <div class="calib-scroll"><table class="calib-table"><thead><tr><th>类别</th><th>标注</th><th>状态</th></tr></thead><tbody>${rows}</tbody></table></div>
      <p class="sub calib-note">样本不足 ${min} 张、或反例不足 ${min} 张、或区分度不够的类别一律不参与，继续用出厂提示词和门槛——这就是兜底。判定为「其他」的照片还会和你的标注照片做近邻比对：同场景、同构图的直接沿用你的标注。卡证、二维码、票据、文字靠结构证据，不参与校准。校准只读你手动改过的分类，不碰原图；结果是全局的，所有文件源共用同一套门槛。</p>
      ${calibData.ready ? '<button class="btn primary" type="button" data-act="calib-rerun" style="margin-top:10px">用新参数重新分类</button>' : ''}`;
    const resetBtn = $('calibReset');
    if (resetBtn) {
      resetBtn.disabled = running || !calibData.ready;
      resetBtn.title = calibData.ready ? '删除本库校准结果，所有类别回到出厂门槛（手动标注保留）' : '当前就是出厂门槛';
    }
    const cancelBtn = $('calibCancel');
    if (cancelBtn) cancelBtn.hidden = !running;
    const rebuildBtn = $('calibRebuild');
    if (rebuildBtn) {
      rebuildBtn.disabled = running;
      rebuildBtn.textContent = running ? '校准中…' : '重新校准';
    }
  }
  async function cancelSmartRun() {
    try { await readJson(await fetch('/api/categories/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sourceId: activeSource }) })); } catch (error) { setStatus(`取消失败：${error.message}`, 'error'); }
  }
  function smartCategoryCard(key, counts, previews) {
    const count = Number(counts[key] || 0);
    if (!count) return '';
    const ids = (previews[key] || []).slice(0, 3);
    const images = ids.map(id => { const asset = assetById(id); return asset ? `<img loading="lazy" src="${esc(mediaUrl('thumbnail', asset))}" alt="">` : ''; }).join('');
    return `<article class="cat-card" data-smartcat="${key}" title="查看「${CATEGORY_LABELS[key]}」${key === 'person' ? '全集（含自拍、合影）' : ''}">
      <div class="cat-cover" data-n="${Math.max(1, ids.length)}">${images || '<span class="ph">暂无预览</span>'}</div>
      <div class="cat-body"><b>${CATEGORY_LABELS[key]}</b><span>${count.toLocaleString()} 张</span></div>
    </article>`;
  }
  /* ===== 重复文件清理 ===== */
  async function loadDupes() {
    if (!activeSource) { dupeData = { sourceId: null, status: 'none', groups: [], wasted: 0, mediaTotal: 0 }; if (view === 'dupes') render(); return; }
    try {
      const data = await readJson(await fetch(`/api/duplicates?sourceId=${encodeURIComponent(activeSource)}`));
      if (data.sourceId !== activeSource) return;
      dupeData = data;
      dupeKeeps.clear();
      dupeSkips.clear();
      if (data.job && ['queued', 'running'].includes(data.job.status)) { dupeProgress = data.job; pollDupeJob(data.job.id); }
      else dupeProgress = null;
    } catch (error) {
      dupeData = { sourceId: activeSource, status: 'error', groups: [], wasted: 0, mediaTotal: 0 };
      setStatus(`读取重复清理结果失败：${error.message}`, 'error');
    }
    if (view === 'dupes') render();
  }
  async function pollDupeJob(jobId) {
    if (dupeJobId === jobId) return;
    dupeJobId = jobId;
    for (;;) {
      let job;
      try { job = await readJson(await fetch(`/api/jobs/${encodeURIComponent(jobId)}`)); } catch { break; }
      const jobSource = job.sourceId || dupeProgress?.sourceId || null;
      const visible = !jobSource || jobSource === activeSource;
      dupeProgress = { ...job, sourceId: jobSource };
      syncTaskFromJob(job);
      const total = Number(job.total || 0), done = Number(job.processed || 0);
      const dupeQueued = job.status === 'queued' ? (job.message || '排队中，等待前面的任务结束') : '';
      if (visible) paintJobProgress(jobId, total ? done / total * 100 : 0, dupeQueued || `重复扫描：${job.message || `${done}/${total}`}`, jobSource);
      if (visible && view === 'dupes') { const bar = document.querySelector('#dupeStatus .bar i'); if (bar && total) bar.style.width = `${Math.round(done / total * 100)}%`; const count = $('dupeStatusCount'); if (count) count.textContent = `${done}/${total}`; const text = document.querySelector('[data-dupe-status-text]'); if (text) text.textContent = job.message || '正在分析…'; }
      if (['completed', 'failed', 'cancelled'].includes(job.status)) {
        dupeProgress = null; dupeJobId = null;
        releaseJobProgress(jobId);
        if (visible) {
          if (job.status === 'failed') { setStatus(`重复扫描失败：${job.error || job.message || '未知错误'}`, 'error'); toast('重复扫描失败，请稍后重试', 2400); }
          else if (job.status === 'cancelled') setStatus('已取消重复扫描');
          else setStatus(job.message || '重复扫描完成');
          await loadDupes();
        }
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 900));
    }
    dupeJobId = null;
  }
  async function startDupeScan(deep) {
    if (!activeSource) { toast('请先选择文件源', 1600); return; }
    if (dupeProgress && ['queued', 'running'].includes(dupeProgress.status) && dupeProgress.sourceId === activeSource) { setStatus('扫描正在进行中'); return; }
    dupeKeeps.clear(); dupeSkips.clear(); dupeLimit = 30;
    try {
      const result = await readJson(await fetch('/api/duplicates/scan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sourceId: activeSource, deep: !!deep }) }));
      dupeProgress = { id: result.jobId, sourceId: activeSource, status: result.status || 'queued', total: result.total || 0, processed: 0, message: result.queued ? (result.message || '排队中') : (deep ? '正在深度扫描…' : '正在快速扫描…') };
      dupeJobId = null;
      notifyQueued(result, '重复扫描');
      if (view === 'dupes') render();
      pollDupeJob(result.jobId);
    } catch (error) { setStatus(`启动扫描失败：${error.message}`, 'error'); toast(`启动扫描失败：${error.message}`, 2400); }
  }
  const dupeGroups = () => (dupeData?.groups || []);
  const dupeGroupType = (group) => group.items?.[0]?.type === 'video' ? 'video' : 'image';
  const dupeVisibleGroups = () => dupeGroups().filter(group => dupeType === 'all' || dupeGroupType(group) === dupeType);
  function dupeIsChecked(group, item) {
    return item.id === dupeKeepId(group) ? dupeForced.has(item.id) : !dupeSkips.has(item.id);
  }
  function dupeKeepId(group) {
    const key = group.items[0]?.id;
    const chosen = dupeKeeps.get(key);
    return chosen && group.items.some(item => item.id === chosen) ? chosen : group.keepId;
  }
  function dupeSelectedIds() {
    const ids = [];
    for (const group of dupeGroups()) {
      for (const item of group.items) if (dupeIsChecked(group, item)) ids.push(item.id);
    }
    return ids;
  }
  function dupeSelectedSize() {
    const selected = new Set(dupeSelectedIds());
    let sum = 0;
    for (const group of dupeGroups()) for (const item of group.items) if (selected.has(item.id)) sum += Number(item.size || 0);
    return sum;
  }
  function updateDupeBar() {
    const count = dupeSelectedIds().length;
    const countEl = $('dupeBarCount');
    const sizeEl = $('dupeBarSize');
    if (countEl) countEl.textContent = String(count);
    if (sizeEl) sizeEl.textContent = fmtSize(dupeSelectedSize());
    const delBtn = document.querySelector('[data-act="dupe-delete"]');
    if (delBtn) delBtn.disabled = !count;
  }
  function dupeSelectAll() {
    dupeSkips.clear();
    dupeForced.clear();
    render();
  }
  function dupeSelectNone() {
    dupeForced.clear();
    for (const group of dupeGroups()) {
      const keepId = dupeKeepId(group);
      for (const item of group.items) if (item.id !== keepId) dupeSkips.add(item.id);
    }
    render();
  }
  function renderDupes() {
    const content = $('content');
    if (!activeSource) { setContentClass(''); content.innerHTML = '<div class="empty">请先在左栏选择一个文件源。</div>'; return; }
    const running = !!(dupeProgress && ['queued', 'running'].includes(dupeProgress.status));
    const data = dupeData && dupeData.sourceId === activeSource ? dupeData : null;
    const groups = data?.groups || [];
    setContentClass('');
    if (!groups.length && !running) {
      content.innerHTML = `<div class="smart-empty dupe-empty">
        <h3>重复文件清理</h3>
        <p>找出重复的图片和视频，每组建议保留更清晰、体积更大的那份。</p>
        <p class="sub">${(data?.mediaTotal || 0).toLocaleString()} 个图片和视频 · ${data?.network ? '网络盘，删除后无法恢复' : '删除进回收站，可还原'}</p>
        <div class="dupe-actions">
          <button class="btn primary" type="button" data-act="dupe-quick">快速扫描</button>
          <button class="btn" type="button" data-act="dupe-deep">深度扫描（含相似图片）</button>
        </div>
        <p class="sub dupe-hint">快速：只找完全相同的文件；深度：连裁剪、压缩过的相似图一起找，耗时更长。</p>
      </div>`;
      return;
    }
    const selected = dupeSelectedIds();
    const selectedSize = dupeSelectedSize();
    const delBusy = dupeDeleteBusy();
    const delTotal = Number(dupeDelete?.total || 0);
    const delDone = Number(dupeDelete?.processed || 0);
    const delPercent = delTotal ? Math.min(100, Math.round(delDone / delTotal * 100)) : 0;
    const shown = dupeVisibleGroups();
    const shownLimited = shown.slice(0, dupeLimit);
    const cards = shownLimited.map((group, index) => {
      const keepId = dupeKeepId(group);
      const items = group.items.map((item) => {
        const asset = assetById(item.id);
        const isKeep = item.id === keepId;
        const checked = dupeIsChecked(group, item);
        const dims = item.width && item.height ? `${item.width}×${item.height}` : '';
        const name = item.name || asset?.fileName || '';
        let folder = item.folder || asset?.relativePath || asset?.folder || '';
        if (name && folder.endsWith(name)) folder = folder.slice(0, -name.length).replace(/[\\/]+$/, '');
        if (folder === '.' || folder === name) folder = '根目录';
        const cover = item.type === 'video'
          ? `<span class="dupe-video">▶</span>`
          : asset ? `<img loading="lazy" src="${esc(mediaUrl('thumbnail', asset))}" alt="">` : '';
        return `<div class="dupe-item${isKeep ? ' keep' : ''}${checked ? ' checked' : ''}" data-dupeitem="${esc(item.id)}" data-group="${index}" title="${esc(folder)}">
          ${isKeep ? '<span class="dupe-badge">建议保留</span>' : ''}
          <input type="checkbox" data-dupecheck="${esc(item.id)}" data-keep="${isKeep ? '1' : '0'}" ${checked ? 'checked' : ''} aria-label="选择 ${esc(name)}">
          <button class="dupe-open" type="button" data-dupepreview="${esc(item.id)}" title="点击预览">
            <span class="dupe-thumb">${cover}</span>
            <span class="dupe-name${item.copy ? ' is-copy' : ''}">${esc(name)}${item.copy ? '<i>副本命名</i>' : ''}</span>
            <span class="dupe-path">${esc(folder)}</span>
            <span class="dupe-meta"><b>${dims || (item.type === 'video' ? '视频' : '图片')}</b><span>${fmtSize(item.size)}</span></span>
          </button>
          <div class="dupe-ops">
            ${isKeep ? '' : `<button class="dupe-keepbtn" type="button" data-dupekeep="${esc(item.id)}" data-group="${index}">保留这张</button>`}
            <button class="dupe-delbtn" type="button" data-act="dupe-one" data-id="${esc(item.id)}" title="只删除这一张">删除</button>
          </div>
        </div>`;
      }).join('');
      const picked = group.items.filter(item => dupeIsChecked(group, item));
      const pickedSize = picked.reduce((sum, item) => sum + Number(item.size || 0), 0);
      return `<article class="dupe-group" data-groupcard="${index}">
        <header><b>${group.items.length} 个重复文件</b><span>可释放 ${fmtSize(group.wasted)}</span>
          <span class="dupe-groupops">
            <button class="dupe-groupbtn" type="button" data-act="dupe-group-all" data-group="${index}" title="整组删除，不留保留项">全删本组（${group.items.length}）</button>
            <button class="dupe-groupbtn" type="button" data-act="dupe-group" data-group="${index}" ${picked.length ? '' : 'disabled'} title="删除本组已勾选的 ${picked.length} 个（${fmtSize(pickedSize)}）">处理已选（${picked.length}）</button>
          </span>
        </header>
        <div class="dupe-items">${items}</div>
      </article>`;
    }).join('');
    const typeChips = `<span class="seg dupe-seg">${[['all', '全部'], ['image', '图片'], ['video', '视频']].map(([key, label]) => `<button type="button" data-act="dupe-type" data-type="${key}" class="${dupeType === key ? 'active' : ''}">${label}</button>`).join('')}</span>`;
    content.innerHTML = `<div class="dupe-wrap${delBusy ? ' busy' : ''}">
      <div class="cat-status" id="dupeStatus">
        <span data-dupe-status-text>${running ? (dupeProgress?.message || '正在分析…') : `发现 ${groups.length} 组重复 · 可释放 ${fmtSize(data?.wasted || 0)}`}</span>
        ${!running && dupeType !== 'all' ? `<span>· 当前只看${dupeType === 'image' ? '图片' : '视频'} ${shown.length} 组</span>` : ''}
        ${!running ? typeChips : ''}
        ${!running && data?.deep === false ? '<span class="dupe-tip">· 本次为快速扫描，未包含相似图片</span>' : ''}
        ${running ? `<span class="bar"><i style="width:${dupeProgress?.total ? Math.round((dupeProgress.processed || 0) / dupeProgress.total * 100) : 0}%"></i></span><span id="dupeStatusCount">${dupeProgress?.processed || 0}/${dupeProgress?.total || 0}</span><button class="btn" type="button" data-act="dupe-cancel">取消</button>`
      : `<button class="btn" type="button" data-act="dupe-quick" ${delBusy ? 'disabled' : ''}>重新扫描</button><button class="btn" type="button" data-act="dupe-deep" ${delBusy ? 'disabled' : ''}>深度扫描</button>`}
      </div>
      <div class="dupe-list">${cards || '<div class="empty">这个类型下没有重复文件。<button class="btn" type="button" data-act="dupe-type" data-type="all">看全部</button></div>'}</div>
      ${shown.length > shownLimited.length ? `<div class="dupe-morebox"><button class="btn dupe-more" type="button" data-act="dupe-more">显示更多（还有 ${shown.length - shownLimited.length} 组）</button><button class="btn" type="button" data-act="dupe-all">展开全部（共 ${shown.length} 组）</button></div>` : ''}
      <div class="dupe-bar">
        <span class="dupe-bar-count">已选 <b id="dupeBarCount">${selected.length}</b> 个文件${dupeType !== 'all' ? '<i class="dupe-bar-note">含其他类型</i>' : ''} · 可释放 <b id="dupeBarSize">${fmtSize(selectedSize)}</b></span>
        ${delBusy ? `<span class="dupe-progress" id="dupeDeleteProgress">
          <span class="bar"><i style="width:${delPercent}%"></i></span>
          <span data-dupe-del-text>${esc(dupeDelete.message || '正在移入回收站')} · ${delDone}/${delTotal}</span>
          <span data-dupe-del-count>${delPercent}%</span>
        </span>` : `<span class="dupe-bar-ops">
          <button class="btn" type="button" data-act="dupe-select-all">全选重复项</button>
          <button class="btn" type="button" data-act="dupe-select-none">清空选择</button>
          <button class="btn danger" type="button" data-act="dupe-delete" ${selected.length ? '' : 'disabled'} title="${esc(dupeWording().note)}">${esc(dupeWording().short)}</button>
        </span>`}
      </div>
    </div>`;
  }
  function dupeDeleteBusy() { return !!(dupeDelete && ['queued', 'running'].includes(dupeDelete.status)); }
  function updateDupeDeleteUi() {
    const box = $('dupeDeleteProgress');
    if (!box) return;
    const total = Number(dupeDelete?.total || 0);
    const done = Number(dupeDelete?.processed || 0);
    const percent = total ? Math.min(100, Math.round(done / total * 100)) : 0;
    const bar = box.querySelector('.bar i');
    if (bar) bar.style.width = `${percent}%`;
    const text = box.querySelector('[data-dupe-del-text]');
    if (text) text.textContent = dupeDelete ? `${dupeDelete.message || '正在移入回收站'}·${done}/${total}` : '';
    const count = box.querySelector('[data-dupe-del-count]');
    if (count) count.textContent = `${percent}%`;
  }
  function pollDupeDelete(jobId) {
    clearTimeout(dupeDeleteTimer);
    dupeDeleteTimer = setTimeout(async () => {
      try {
        const snap = await readJson(await fetch(`/api/duplicates/delete?jobId=${encodeURIComponent(jobId)}`));
        dupeDelete = snap;
        updateDupeDeleteUi();
        const deleteTask = { id: jobId, kind: 'dupe-delete', sourceId: activeSource, status: snap.status, total: Number(snap.total ?? 0) + Number(snap.failed ?? 0), processed: Number(snap.removed ?? snap.processed ?? 0), message: snap.message || (snap.status === 'running' ? '正在清理文件…' : ''), error: snap.error || null };
        syncTaskFromJob(deleteTask);
        if (['queued', 'running'].includes(snap.status)) return pollDupeDelete(jobId);
        const removed = Number(snap.removed || 0);
        const failed = Number(snap.failed || 0);
        toast(failed ? `已清理 ${removed} 个，${failed} 个失败` : `已清理 ${removed} 个文件`, 2800);
        const index = await readJson(await fetch('/api/index'));
        db = { ...db, ...index };
        dupeDelete = null; dupeDeleteTimer = null;
        await loadDupes();
        if (view === 'dupes') render();
      } catch (error) {
        dupeDelete = null; dupeDeleteTimer = null;
        toast(`清理失败：${error.message}`, 2800);
        if (view === 'dupes') render();
      }
    }, 400);
  }
  async function deleteDupeIds(ids, sizeBytes, confirmText) {
    if (!ids.length) return false;
    if (dupeDeleteBusy()) { toast('正在清理上一批文件，请稍候', 2200); return false; }
    const size = fmtSize(sizeBytes);
    if (!window.confirm(confirmText)) return false;
    try {
      const result = await readJson(await fetch('/api/duplicates/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sourceId: activeSource, assetIds: ids }) }));
      if (result.jobId) {
        dupeDelete = { id: result.jobId, status: result.status || 'queued', total: Number(result.total || ids.length), processed: Number(result.processed || 0), removed: 0, failed: 0, message: '正在准备清理…' };
        if (view === 'dupes') render();
        pollDupeDelete(result.jobId);
        return true;
      }
      const removed = Number(result.removed || 0);
      const failed = (result.failed || []).length;
      toast(failed ? `已清理 ${removed} 个，${failed} 个失败` : `已清理 ${removed} 个文件，释放 ${size}`, 2600);
      const index = await readJson(await fetch('/api/index'));
      db = { ...db, ...index };
      await loadDupes();
      if (view === 'dupes') render();
      return true;
    } catch (error) { toast(`清理失败：${error.message}`, 2800); setStatus(`清理失败：${error.message}`, 'error'); return false; }
  }
  function dupeWording() {
    const network = !!dupeData?.network;
    return network
      ? { network, short: '永久删除', verb: '永久删除', note: '这个文件源在网络盘上，没有 Windows 回收站，删除后无法恢复。' }
      : { network, short: '移入回收站', verb: '移入 Windows 回收站', note: '删除的文件会进入 Windows 回收站，可以还原。' };
  }
  function deleteDupeSelected() {
    const ids = dupeSelectedIds();
    if (!ids.length) return;
    const wording = dupeWording();
    return deleteDupeIds(ids, dupeSelectedSize(), `将 ${ids.length} 个文件（${fmtSize(dupeSelectedSize())}）${wording.verb}？\n每组会保留你确认的那一份。\n${wording.note}`);
  }
  function dupeItemOf(id) {
    for (const group of dupeGroups()) for (const item of group.items) if (item.id === id) return item;
    return null;
  }
  function deleteDupeOne(id) {
    const item = dupeItemOf(id);
    if (!item) return;
    const name = item.name || assetById(id)?.fileName || '';
    const group = dupeGroups().find(candidate => candidate.items.some(entry => entry.id === id));
    const warn = group && dupeKeepId(group) === id ? '\n注意：删掉的是本组建议保留的那一份，删完这组就不剩这一份了。' : '';
    const wording = dupeWording();
    return deleteDupeIds([id], Number(item.size || 0), `将「${name}」${wording.verb}？${warn}\n${wording.note}`);
  }
  function deleteDupeGroup(index) {
    const group = dupeVisibleGroups()[index];
    if (!group) return;
    const picked = group.items.filter(item => dupeIsChecked(group, item));
    if (!picked.length) { toast('先勾选要删除的项', 2000); return; }
    const size = picked.reduce((sum, item) => sum + Number(item.size || 0), 0);
    const keepLeft = group.items.filter(item => !picked.includes(item));
    const wording = dupeWording();
    const tail = keepLeft.length ? `保留 ${keepLeft.length} 份。` : '本组将不再保留任何文件。';
    return deleteDupeIds(picked.map(item => item.id), size, `删除本组已勾选的 ${picked.length} 个文件（${fmtSize(size)}）？\n${tail}\n${wording.note}`);
  }
  function deleteDupeGroupAll(index) {
    const group = dupeVisibleGroups()[index];
    if (!group) return;
    const size = group.items.reduce((sum, item) => sum + Number(item.size || 0), 0);
    const wording = dupeWording();
    return deleteDupeIds(group.items.map(item => item.id), size, `整组 ${group.items.length} 个文件全部${wording.verb}（${fmtSize(size)}）？\n本组不留任何一份，适合整组都是广告图这类情况。\n${wording.note}`);
  }

  function renderSmart() {
    const content = $('content');
    if (!activeSource) { setContentClass(''); content.innerHTML = '<div class="empty">请先在左栏选择一个文件源。</div>'; return; }
    const running = !!(smartProgress && ['queued', 'running'].includes(smartProgress.status));
    const data = smartData && smartData.sourceId === activeSource ? smartData : null;
    const hasItems = !!(data && data.items && Object.keys(data.items).length);
    if (!hasItems && !running) {
      setContentClass('');
      content.innerHTML = `<div class="smart-empty">
        <h3>智能分类</h3>
        <p>把当前文件源的图片按内容归类：风景、植物、美食、动物、数码、自拍、票据、卡证、二维码等。</p>
        <p class="sub">与人脸识别互不影响：人脸识别回答“这是谁”，智能分类回答“这是什么”。自拍只算一个类别，不区分具体是谁。</p>
        <p class="sub">当前文件源共 ${(data?.imageTotal ?? 0).toLocaleString()} 张图片，分类在本机运行，耗时取决于图片数量与磁盘读取速度。</p>
        <button class="btn primary" type="button" data-act="smart-run">开始智能分类</button>
      </div>`;
      renderBrowseSelbar();
      return;
    }
    if (smartCategory) { renderSmartCategory(content, data); return; }
    const counts = data?.counts || {}, previews = data?.previews || {};
    const total = smartTotal();
    const when = data?.updatedAt ? new Date(data.updatedAt).toLocaleString() : '';
    const partial = data?.status === 'partial';
    const stale = !running && !!data && data.status === 'done' && data.version && data.classifierVersion && data.version !== data.classifierVersion;
    const classifiedText = partial
      ? `已分类 ${total.toLocaleString()} / ${(data?.imageTotal ?? 0).toLocaleString()} 张 · 上次中断，可继续分类`
      : `已分类 ${total.toLocaleString()} 张图片`;
    const cards = CATEGORY_KEYS.map(key => smartCategoryCard(key, counts, previews)).join('');
    setContentClass('');
    content.innerHTML = `<div class="cat-wrap">
      <div class="cat-status" id="smartStatus">
        <span data-smart-status-text>${running ? '正在分类…' : classifiedText}</span>
        ${when && !running ? `<span>· ${esc(when)}</span>` : ''}
        ${!running && data?.errors ? `<span>· 跳过 ${data.errors} 张无法解码的图片</span>` : ''}
        ${stale ? `<span class="cat-stale">· 分类器已升级，建议重新分类<button class="btn" type="button" data-act="smart-run">重新分类</button></span>` : ''}
        ${running ? `<span class="bar"><i style="width:${smartProgress && smartProgress.total ? Math.round((smartProgress.processed || 0) / smartProgress.total * 100) : 0}%"></i></span><span id="smartStatusCount">${smartProgress?.processed || 0}/${smartProgress?.total || 0}</span><button class="btn" type="button" data-act="smart-cancel">取消</button>` : '<span style="color:var(--ink-3)">· 与本机人脸识别独立运行</span>'}
      </div>
      <div class="cat-grid">${cards || '<div class="empty">还没有分类结果。</div>'}</div>
    </div>`;
    renderBrowseSelbar();
  }
  function smartCategoryAssets() {
    const items = smartData?.items || {};
    const list = [];
    for (const asset of (db.assets || [])) {
      if (asset.sourceId !== activeSource || asset.type !== 'image') continue;
      const value = items[asset.id];
      const key = Array.isArray(value) ? value[0] : null;
      // 「人物」是全集：除通用人物照外，自拍和合影也归到这一页看。
      if (smartCategory === 'person') { if (key === 'person' || key === 'selfie' || key === 'group') list.push(asset); continue; }
      if (smartCategory === 'other' ? (!key || key === 'other') : key === smartCategory) list.push(asset);
    }
    return list;
  }
  function smartManualOf(assetId) {
    return (smartData?.manual || {})[assetId] || '';
  }
  function smartManualBadge(asset) {
    return smartManualOf(asset.id) ? '<span class="badge manual">手动</span>' : '';
  }
  function fileEntryOf(asset, owners) {
    // 通用：把原始 asset 包成浏览/传输/删除/重命名复用的文件条目。
    return { kind: 'file', id: asset.id, asset, path: asset.path, abs: asset.path, name: asset.fileName, count: 1, size: Number(asset.size) || 0, dateMs: Date.parse(asset.modifiedAt || '') || 0, people: (owners && owners.get(asset.id)) || [] };
  }
  function smartEntryOf(asset, owners) {
    // 智能分类卡片沿用原始 assetId 作为 data-smart-id，预览/右键改分类都按它索引
    return fileEntryOf(asset, owners);
  }
  function smartCategoryEntries() {
    const source = browseSourceObj();
    const owners = source && source.id === activeSource ? buildDirIndex().owners : null;
    return smartCategoryAssets().map(asset => smartEntryOf(asset, owners)).sort(browseCompare);
  }
  function renderSmartCategory(content, data) {
    const entries = smartCategoryEntries();
    const label = CATEGORY_LABELS[smartCategory] || '其他';
    if (!entries.length) { setContentClass(''); content.innerHTML = `<div class="empty">「${label}」下暂时没有图片。</div>`; renderBrowseSelbar(); return; }
    renderEntryCollection(content, entries, { attr: 'data-smart-id', manual: true });
    renderBrowseSelbar();
  }

  // 支持批量改分类：右键/多选栏统一走这里，一次写多个素材。
  async function setSmartCategories(assetIds, category) {
    if (syncBusyBlock()) return;
    const ids = [...new Set((assetIds || []).filter(Boolean))];
    if (!ids.length || !activeSource) return;
    try {
      const result = await postJson('/api/categories/override', { sourceId: activeSource, assetIds: ids, category });
      smartData = { ...smartData, items: result.items || smartData.items, manual: result.manual || {}, counts: result.counts || smartData.counts, previews: result.previews || smartData.previews };
      browseSel.clear();
      browseAnchor = null;
      render();
      toast(category === 'auto' ? `已把 ${ids.length} 张恢复为自动分类` : `已把 ${ids.length} 张改为「${CATEGORY_LABELS[category] || category}」`, 1800);
    } catch (error) {
      toast(`修改分类失败：${error.message}`, 2600);
    }
  }
  function setSmartCategory(assetId, category) { return setSmartCategories([assetId], category); }
  // 右键菜单第二级：分类选择（图标 + 名称，点一下即写入）
  function smartCategoryPickerHtml(current) {
    const rows = CATEGORY_KEYS.map(key => `<button type="button" data-catpick="${key}" ${key === current ? 'disabled' : ''}>${CATEGORY_LABELS[key] || key}${key === current ? ' ✓' : ''}</button>`).join('');
    return `<div class="mlabel">选择分类</div><div class="mcat cat3">${rows}</div><div class="sep"></div><button type="button" data-catpick="auto">恢复为自动分类</button>`;
  }
  function showSmartMenu(x, y, assetId) {
    const menu = menuBox();
    const picked = [...new Set(browseSel.has(assetId) ? [...browseSel] : [assetId])];
    const single = picked.length === 1;
    const manual = smartManualOf(assetId);
    const current = single ? (manual || (smartData?.items?.[assetId]?.[0] || '')) : '';
    menu.innerHTML = [
      '<button type="button" data-smenu="open">打开</button>',
      '<button type="button" data-smenu="reveal">在资源管理器中显示</button>',
      `<button type="button" data-smenu="rename" ${single ? '' : 'disabled'}>重命名</button>`,
      '<div class="sep"></div>',
      `<button type="button" data-smenu="classify">分类…${single ? `（当前：${esc(CATEGORY_LABELS[current] || '未知')}${manual ? ' · 手动' : ''}）` : `（${picked.length} 张）`}</button>`,
      manual ? '<button type="button" data-smenu="auto">恢复自动分类</button>' : '',
      '<div class="sep"></div>',
      `<button type="button" data-bmenu="move">移动到…${picked.length > 1 ? `（${picked.length} 张）` : ''}</button>`,
      `<button type="button" data-bmenu="copy">复制到…</button>`,
      '<div class="sep"></div>',
      `<button type="button" class="danger" data-bmenu="delete">删除${picked.length > 1 ? `（${picked.length} 张）` : ''}</button>`,
    ].join('');
    menu.dataset.entry = '';
    menu.dataset.tree = '';
    menu.dataset.person = '';
    menu.dataset.asset = assetId || '';
    menu.dataset.smart = '1';
    menu.dataset.smartIds = picked.join(',');
    menu.dataset.smartCurrent = current;
    placeMenu(menu, x, y);
  }
  // 右键里点「分类…」不关菜单，就地换成分类选择；多选栏点「分类…」也复用同一套。
  function openSmartCategoryPicker(x, y, ids, current = '') {
    const menu = menuBox();
    menu.innerHTML = smartCategoryPickerHtml(current) + (ids.length > 1 ? `<div class="mnote">将同时修改 ${ids.length} 张图片的分类</div>` : '');
    menu.dataset.entry = '';
    menu.dataset.tree = '';
    menu.dataset.person = '';
    menu.dataset.asset = ids[0] || '';
    menu.dataset.smart = '1';
    menu.dataset.smartIds = ids.join(',');
    menu.dataset.smartCurrent = current;
    placeMenu(menu, x, y);
  }
  document.addEventListener('click', async event => {
    const button = event.target.closest('[data-smenu], [data-catpick]');
    if (!button) return;
    const menu = $('browseMenu');
    if (!menu || !menu.classList.contains('show') || !menu.contains(button)) return;
    const assetId = menu.dataset.asset;
    const ids = (menu.dataset.smartIds || assetId || '').split(',').filter(Boolean);
    event.preventDefault(); event.stopPropagation();
    if (button.dataset.smenu === 'classify') {
      // 就地换成分类列表：阻止后续「点菜单外关闭」的处理器把菜单收起来
      event.stopImmediatePropagation();
      const rect = menu.getBoundingClientRect();
      openSmartCategoryPicker(rect.left, rect.top, ids, menu.dataset.smartCurrent || '');
      return;
    }
    hideBrowseMenu();
    if (button.dataset.bmenu === 'move' || button.dataset.bmenu === 'copy') { openBrowseTransfer(button.dataset.bmenu); return; }
    if (button.dataset.bmenu === 'delete') { await deleteBrowseEntries(browseSelectedEntries()); return; }
    if (button.dataset.smenu === 'open') { const asset = assetById(assetId); if (asset) openAsset(asset.path); return; }
    if (button.dataset.smenu === 'reveal') { const asset = assetById(assetId); if (asset?.path) postJson('/api/reveal', { path: asset.path }).then(() => toast('已在资源管理器中定位')).catch((error) => toast(`定位失败：${error.message}`)); return; }
    if (button.dataset.smenu === 'rename') { const entry = browseSelectedEntries()[0]; if (entry) renameBrowseEntry(entry); return; }
    if (button.dataset.smenu === 'auto') { await setSmartCategories(ids, 'auto'); return; }
    if (button.dataset.catpick) await setSmartCategories(ids, button.dataset.catpick);
  });
  function renderMedia() {
    const assets = visibleAssets(); setContentClass('grid');
    const person = activePersonObj();
    const selectedVisible = assets.filter(asset => selectedOrganizationAssets.has(asset.id)).length;
    const lastUndoable = [...(db.organizationMoves || [])].reverse().find(operation => ['completed','partial'].includes(operation.status) && (operation.files || []).some(file => file.status === 'moved'));
    const toolbar = person ? `<div class="organization-toolbar"><span class="selection-count" id="organizationSelectionCount">${(person.assetIds || []).length} 个媒体</span><button id="organizeSelected" class="primary" type="button">导出到文件夹</button>${lastUndoable ? `<button class="secondary" type="button" data-undo-organization="${esc(lastUndoable.id)}">撤销上次整理</button>` : ''}<span class="sub">选择目标文件夹后，此人物全部媒体将直接移动过去。</span></div>` : '';
    const cards = assets.map(asset => { const video = asset.type === 'video', thumb = mediaUrl('thumbnail', asset); const suspect = person && (person.folderExtras || []).includes(asset.id); return `<article class="card${suspect ? ' suspect' : ''}" data-id="${esc(asset.id)}" title="${suspect ? '疑似非本人：同目录整份计入，未识别到这张脸' : '单击预览，双击打开'}"><div class="thumb">${person ? `<label class="asset-select" title="选择整理"><input type="checkbox" class="selectOrganizationAsset" data-asset="${esc(asset.id)}" ${selectedOrganizationAssets.has(asset.id) ? 'checked' : ''} aria-label="选择 ${esc(asset.fileName)}"></label>` : ''}<img loading="lazy" src="${esc(thumb)}" alt="${esc(asset.fileName)}" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'broken',textContent:'缩略图不可用'}))">${video ? '<span class="badge">▶ 视频</span>' : ''}${suspect ? '<span class="badge suspect">疑似非本人</span>' : ''}</div><div class="meta"><div class="name">${esc(asset.fileName)}</div><div class="sub">${video ? '视频' : '图片'} · ${esc(sourceById(asset.sourceId)?.label || '')} · ${esc(asset.folder || '根目录')}</div></div></article>`; });
    const chunk = cards.slice(0, PAGE_SIZE).join('');
    $('content').innerHTML = toolbar + (chunk || '<div class="empty">暂无匹配媒体。请检查当前文件源、文件夹或类型筛选。</div>');
    setPage($('content'), cards, PAGE_SIZE);
  }
  const densitySegHtml = (attr, value, disabled) => `<div class="cb-group"><span class="cb-label">密度</span><div class="seg"><button type="button" data-${attr}="compact" class="${value === 'compact' ? 'active' : ''}" ${disabled ? 'disabled' : ''}>紧凑</button><button type="button" data-${attr}="normal" class="${value === 'normal' ? 'active' : ''}" ${disabled ? 'disabled' : ''}>标准</button><button type="button" data-${attr}="comfy" class="${value === 'comfy' ? 'active' : ''}" ${disabled ? 'disabled' : ''}>宽松</button></div></div>`;
  const peopleTypeSegHtml = () => `<div class="cb-group cb-group--type"><span class="cb-label">类型</span><div class="seg seg-type">${['all', 'image', 'video'].map(t => `<button type="button" data-ptype="${t}" class="${peopleType === t ? 'active' : ''}" title="${t === 'all' ? '显示全部图片和视频' : `只看${t === 'image' ? '图片' : '视频'}，人物与素材都按这个类型筛选`}">${t === 'all' ? '全部' : t === 'image' ? '图片' : '视频'}</button>`).join('')}</div></div>`;
  function browseToolsHtml({ sorts = [['name', '名称'], ['date', '日期'], ['count', '文件数'], ['size', '大小'], ['people', '人物数']], value = browseSort } = {}) {
    const arrow = browseDir === 'asc' ? '↑' : '↓';
    return `<div class="cb-group"><span class="cb-label">视图</span><div class="seg"><button data-bview="grid" class="${browseView === 'grid' ? 'active' : ''}">网格</button><button data-bview="list" class="${browseView === 'list' ? 'active' : ''}">列表</button><button data-bview="wall" class="${browseView === 'wall' ? 'active' : ''}">瀑布流</button></div></div>${densitySegHtml('bdensity', browseDensity, browseView === 'list')}
        <div class="cb-group"><span class="cb-label">排序</span><select id="browseSort">${sorts.map(([key, label]) => `<option value="${key}" ${value === key ? 'selected' : ''}>${label}</option>`).join('')}</select><button class="btn" id="browseDirBtn" title="切换正序 / 倒序">${arrow} ${browseDir === 'asc' ? '正序' : '倒序'}</button></div>`;
  }
  function renderContext() {
    const bar = $('contextBar');
    // 视图栏整体重绘后，挂在旧按钮上的帮助气泡会失去锚点，直接收掉。
    hideHelpTip(true);
    if (view === 'browse') {
      const dirArrow = browseDir === 'asc' ? '↑' : '↓';
      bar.innerHTML = `
        <div class="cb-group" style="${toolsOpen ? 'flex:1 1 100%' : 'flex:1 1 0;min-width:120px'};border-right:none;padding-right:0;gap:8px;min-width:0;overflow:hidden"><button class="btn" type="button" data-nav="-1" title="后退（Alt+←）">←</button><button class="btn" type="button" data-nav="1" title="前进（Alt+→）">→</button><div class="bcrumb" id="browseCrumbs" style="overflow:hidden;flex-wrap:nowrap"></div><span class="bmeta" id="browseMeta" style="${toolsOpen ? '' : 'display:none'}"></span></div>
        <button class="cb-toggle" type="button" data-tools-toggle aria-expanded="${toolsOpen}" title="${toolsOpen ? '收起视图与排序' : '展开视图与排序'}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 15l6-6 6 6"/></svg></button>
        <div class="cb-group" style="gap:6px${toolsOpen ? '' : ';display:none'}"><input id="browseSearch" type="text" value="${esc(searchQuery)}" placeholder="搜索" title="在当前目录按名称筛选（Ctrl+F）" style="width:158px;padding:6px 9px;border:1px solid var(--line);border-radius:8px;background:var(--panel);font-size:12.5px;outline:none">${searchQuery ? '<button class="btn" type="button" data-search-clear title="清除搜索">×</button>' : ''}</div>${toolsOpen ? browseToolsHtml() : ''}
        <div class="cb-group cb-group--type"><span class="cb-label">类型</span><div class="seg seg-type">${['all', 'image', 'video'].map(t => `<button class="${type === t ? 'active' : ''}" data-type="${t}">${t === 'all' ? '全部' : t === 'image' ? '图片' : '视频'}</button>`).join('')}</div></div>
        <div class="cb-group"><span class="cb-label">清晰度</span><div class="seg res">${[['all', '全部', '不按清晰度筛选'], ['sd', '<720p', '短边低于 720p'], ['fhd', '<1080p', '短边低于 1080p'], ['qhd', '<1440p', '短边低于 1440p'], ['uhd', '<4K', '短边低于 4K'], ['uhdplus', '≥4K', '短边 2160p 及以上']].map(([value, label, tip]) => `<button class="${resFilter === value ? 'active' : ''}" data-res="${value}" title="${tip}">${label}</button>`).join('')}</div>${resFilterActive() ? '<button class="btn" type="button" data-res-selectall title="选中当前筛选出的全部文件">全选筛出</button>' : ''}${resPendingCount() ? `<button class="btn" type="button" data-res-probe title="读取文件头补全分辨率信息">探测分辨率（${resPendingCount()}）</button>` : ''}<span class="badge file">文件级</span></div>`;
      updateNavButtons();
    } else if (view === 'media') {
      bar.innerHTML = `<div class="cb-group cb-group--type"><span class="cb-label">媒体类型筛选</span><div class="seg seg-type">${['all','image','video'].map(t => `<button class="${type === t ? 'active' : ''}" data-type="${t}">${t === 'all' ? '全部' : t === 'image' ? '图片' : '视频'}</button>`).join('')}</div></div>
        <div class="cb-group"><span class="badge file">文件级</span><span class="cb-label">识别跟随此筛选</span></div>`;
    } else if (view === 'people') {
      if (personDetail && activePerson) {
        const person = activePersonObj();
        const selCount = personSel.size;
        const tools = personDetailTab === 'folders'
          ? `<div class="cb-group"><span class="cb-label">排序</span><select id="detailFSort"><option value="count" ${detailFSort === 'count' ? 'selected' : ''}>文件数</option><option value="name" ${detailFSort === 'name' ? 'selected' : ''}>文件夹名</option><option value="rate" ${detailFSort === 'rate' ? 'selected' : ''}>识别率</option></select><button class="btn" id="detailFDirBtn" title="切换正序 / 倒序">${detailFDir === 'asc' ? '↑ 正序' : '↓ 倒序'}</button></div>${peopleTypeSegHtml()}`
          : `<button class="cb-toggle" type="button" data-tools-toggle aria-expanded="${toolsOpen}" title="${toolsOpen ? '收起视图与排序' : '展开视图与排序'}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 15l6-6 6 6"/></svg></button>${toolsOpen ? `<div class="cb-group"><span class="cb-label">视图</span><div class="seg"><button type="button" data-dview="grid" class="${detailView === 'grid' ? 'active' : ''}">网格</button><button type="button" data-dview="list" class="${detailView === 'list' ? 'active' : ''}">列表</button><button type="button" data-dview="wall" class="${detailView === 'wall' ? 'active' : ''}">瀑布流</button></div></div>${densitySegHtml('ddensity', detailDensity, detailView === 'list')}<div class="cb-group"><span class="cb-label">排序</span><select id="detailSort"><option value="date" ${detailSort === 'date' ? 'selected' : ''}>日期</option><option value="name" ${detailSort === 'name' ? 'selected' : ''}>名称</option><option value="size" ${detailSort === 'size' ? 'selected' : ''}>大小</option><option value="folder" ${detailSort === 'folder' ? 'selected' : ''}>所在文件夹</option></select><button class="btn" id="detailDirBtn" title="切换正序 / 倒序">${detailDir === 'asc' ? '↑ 正序' : '↓ 倒序'}</button></div>${peopleTypeSegHtml()}` : ''}`;
        bar.innerHTML = `<div class="cb-group"><button class="btn" type="button" data-action="back-people">← 返回</button></div><div class="cb-group"><span class="cb-label">当前人物</span><span>${esc(person?.name || '待确认人物')}</span></div>${tools}<div class="cb-group" style="margin-left:auto"><span class="cb-label">已选 ${selCount || 0}</span><button class="btn" type="button" data-detail-selectall>全选</button>${selCount ? '<button class="btn" type="button" data-detail-clear>清除</button>' : ''}<button class="btn" type="button" data-person-rename="${esc(person?.id || '')}">重命名</button><span class="badge person">人物级</span></div>`;
        return;
      }
      const allPeople = personRecords().filter(personInSource);
      const ignoredCount = allPeople.filter(personIgnored).length;
      const filteredVisible = personFaceFilter ? allPeople.filter(person => !personIgnored(person) && personMediaCount(person) < personFaceFilter).length : 0;
      // 「识别命中后把所在文件夹整份算进该人物」是人脸识别的选项，放在这个视图的视图栏里，跟随当前文件源保存。
      const srcObj = activeSourceObj();
      const includeFolder = Boolean(srcObj?.includeFolderOnMatch ?? db.settings?.includeFolderOnMatch);
      const folderOptHtml = srcObj && srcObj.kind !== 'organized-category'
        ? `<div class="cb-group"><label class="cb-check"><input type="checkbox" data-src-include="${esc(srcObj.id)}"${includeFolder ? ' checked' : ''}><span>包含命中文件夹</span></label><button class="src-info" type="button" data-src-info="${esc(srcObj.id)}" data-help-tip="${esc(FOLDER_OPT_TIP)}" aria-label="说明">i</button></div>`
        : '';
      bar.innerHTML = `
        <button class="cb-toggle" type="button" data-tools-toggle aria-expanded="${toolsOpen}" title="${toolsOpen ? '收起视图与排序' : '展开视图与排序'}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 15l6-6 6 6"/></svg></button>
        <div class="cb-group" style="gap:6px${toolsOpen ? '' : ';display:none'}"><input id="personSearch" type="text" value="${esc(personQuery)}" placeholder="搜索人物名（Ctrl+F）" title="按人物名筛选候选" style="width:158px;padding:6px 9px;border:1px solid var(--line);border-radius:8px;background:var(--panel);font-size:12.5px;outline:none">${personQuery ? '<button class="btn" type="button" data-person-search-clear title="清除搜索">×</button>' : ''}</div>${toolsOpen ? `
        <div class="cb-group"><span class="cb-label">视图</span><div class="seg"><button type="button" data-pview="grid" class="${peopleView === 'grid' ? 'active' : ''}">网格</button><button type="button" data-pview="list" class="${peopleView === 'list' ? 'active' : ''}">列表</button><button type="button" data-pview="wall" class="${peopleView === 'wall' ? 'active' : ''}">瀑布流</button></div></div>${densitySegHtml('pdensity', peopleDensity, peopleView === 'list')}
        <div class="cb-group"><span class="cb-label">排序</span><select id="personSort"><option value="media-desc" ${personSort === 'media-desc' ? 'selected' : ''}>按媒体数 多→少</option><option value="media-asc" ${personSort === 'media-asc' ? 'selected' : ''}>按媒体数 少→多</option><option value="name-asc" ${personSort === 'name-asc' ? 'selected' : ''}>按名称 A→Z</option><option value="name-desc" ${personSort === 'name-desc' ? 'selected' : ''}>按名称 Z→A</option></select></div>` : ''}
        ${peopleTypeSegHtml()}
        <div class="cb-group"><span class="cb-label">过滤路人</span><input id="personFaceFilterNum" type="number" min="0" max="50" step="1" value="${personFaceFilter}" title="同一个人至少要出现在这么多张图里才展示；0 表示显示全部候选，可输入 0~50 的任意整数" style="width:62px;padding:6px 8px;border:1px solid var(--line);border-radius:8px;background:var(--panel);font-size:12.5px;outline:none"><div class="seg">${[0, 2, 3, 5].map(v => `<button type="button" data-face-filter="${v}" class="${personFaceFilter === v ? 'active' : ''}" title="${v === 0 ? '显示全部候选，不按张数过滤' : `隐藏只出现在 ${v - 1} 张以内的候选`}">${v === 0 ? '全部' : v}</button>`).join('')}</div></div>
        <div class="cb-group">${personFaceFilter ? `<button class="btn" id="ignoreFilteredPeople" type="button">忽略过滤掉的 ${filteredVisible} 个候选</button>` : ''}<button class="btn primary" id="organizeAll" type="button">一键整理</button><span class="badge person">人物级</span></div>${ignoredCount ? `<div class="cb-group"><button class="btn toggleIgnored" type="button">${showIgnoredPeople ? '隐藏已忽略' : '显示已忽略'}（${ignoredCount}）</button></div>` : ''}
        <div class="cb-group" style="margin-left:auto">${folderOptHtml}${personRunHtml('primary')}</div>`;
    } else if (view === 'smart') {
      const running = !!(smartProgress && ['queued', 'running'].includes(smartProgress.status));
      if (smartCategory) {
        const smartSortValue = ['name', 'date', 'size'].includes(browseSort) ? browseSort : 'date';
        bar.innerHTML = `<div class="cb-group"><button class="btn" type="button" data-smart-back>← 返回类别</button></div>
          <div class="cb-group"><span class="cb-label">当前类别</span><span>${esc(CATEGORY_LABELS[smartCategory] || '其他')}</span></div>
          <button class="cb-toggle" type="button" data-tools-toggle aria-expanded="${toolsOpen}" title="${toolsOpen ? '收起视图与排序' : '展开视图与排序'}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 15l6-6 6 6"/></svg></button>${toolsOpen ? `${browseToolsHtml({ sorts: [['name', '名称'], ['date', '日期'], ['size', '大小']], value: smartSortValue })}` : ''}
          <div class="cb-group" style="margin-left:auto">${smartRunHtml('plain')}<span class="badge file">仅图片</span></div>`;        return;
      }
      const hasResult = !!(smartData && smartData.items && Object.keys(smartData.items).length);
      bar.innerHTML = `<div class="cb-group"><span class="cb-label">智能分类</span><span style="font-size:12px;color:var(--ink-2)">按图片内容归类，与人脸识别互不影响</span></div>
        <div class="cb-group" style="margin-left:auto"><button class="btn calib-cta" type="button" data-act="calib-open" title="用你手动改过的分类训练本库专属的分类偏好，训练结果对各文件源全局生效"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" style="width:15px;height:15px"><path d="M4 19V5"/><path d="M4 19h16"/><path d="M7.5 15.5l3.6-4.4 3 2.6 4.4-6"/></svg><span>本库校准${smartData?.calibration?.ready ? `（${Number(smartData.calibration.samples || 0)}）` : ''}</span></button>${smartRunHtml('primary')}<span class="badge file">仅图片</span></div>`;
      return;
    } else {
      const person = activePersonObj();
      bar.innerHTML = `<div class="cb-group"><span class="cb-label">排序</span><select id="folderSort"><option value="count" ${folderSort === 'count' ? 'selected' : ''}>按文件数</option><option value="name" ${folderSort === 'name' ? 'selected' : ''}>按名称</option><option value="date" ${folderSort === 'date' ? 'selected' : ''}>按日期</option></select><select id="folderDir"><option value="desc" ${folderDir === 'desc' ? 'selected' : ''}>降序</option><option value="asc" ${folderDir === 'asc' ? 'selected' : ''}>升序</option></select></div><div class="cb-group"><span class="cb-label">目录浏览</span><span>${person ? `人物：${esc(person.name || '待确认人物')}` : (activeFolder ? `文件夹：${esc(activeFolder)}` : '按文件夹查看当前文件源媒体')}</span></div>`;
    }
  }
  let lastViewKey = '';
  let lastRenderedSource = undefined;
  const scrollMemo = new Map();
  function restoreScroll(top) {
    const content = $('content');
    content.scrollTop = 0;
    if (!top) return;
    let guard = 0;
    while (content.scrollHeight - content.clientHeight < top && pageState && guard < 300 && appendNextPage()) guard += 1;
    content.scrollTop = Math.max(0, Math.min(top, content.scrollHeight - content.clientHeight));
  }
  // 同一视图内重绘（删除/移动/改名等）时用「首屏可见条目」做锚点，保持视觉位置不动；
  // 条目被删掉时顺延到下一个还存在的可见条目，避免整页跳回顶部或跳动。
  const SCROLL_ANCHOR_ATTRS = ['data-bentry', 'data-smart-id', 'data-id', 'data-dpentry', 'data-person', 'data-folder', 'data-dupe-group'];
  function scrollAnchorSnapshot() {
    const content = $('content');
    if (!content) return null;
    const box = content.getBoundingClientRect();
    const anchors = [];
    for (const node of content.querySelectorAll(SCROLL_ANCHOR_ATTRS.map(attr => `[${attr}]`).join(','))) {
      if (anchors.length >= 6) break;
      const rect = node.getBoundingClientRect();
      if (rect.bottom <= box.top + 1) continue;
      for (const attr of SCROLL_ANCHOR_ATTRS) {
        const value = node.getAttribute(attr);
        if (value) { anchors.push({ sel: `[${attr}="${CSS.escape(value)}"]`, offset: Math.round(rect.top - box.top) }); break; }
      }
    }
    return { top: content.scrollTop, anchors };
  }
  function restoreScrollAnchor(snap) {
    const content = $('content');
    if (!content || !snap) return;
    const maxTop = Math.max(0, content.scrollHeight - content.clientHeight);
    content.scrollTop = Math.min(snap.top, maxTop);
    for (const anchor of snap.anchors) {
      let node = content.querySelector(anchor.sel);
      let guard = 0;
      while (!node && pageState && guard < 300 && appendNextPage()) { node = content.querySelector(anchor.sel); guard += 1; }
      if (!node) continue;
      const delta = Math.round(node.getBoundingClientRect().top - content.getBoundingClientRect().top) - anchor.offset;
      if (Math.abs(delta) > 1) content.scrollTop = Math.max(0, Math.min(content.scrollTop + delta, Math.max(0, content.scrollHeight - content.clientHeight)));
      return;
    }
  }
  function applyDensityClass() {
    const el = $('content');
    if (!el) return;
    const value = view === 'browse' ? browseDensity : view === 'people' ? (personDetail ? detailDensity : peopleDensity) : view === 'smart' ? browseDensity : 'normal';
    el.classList.remove('density-compact', 'density-normal', 'density-comfy');
    el.classList.add(`density-${pickOne(value, ['compact', 'normal', 'comfy'], 'normal')}`);
  }
  // 各渲染函数会整体重写 #content 的 className，直接赋值会把 density-* 一起抹掉，
  // 于是界面突然回到标准密度、而且点密度按钮也看不出变化（下一帧又被抹一次）。
  // 统一从这里改类名，改完立刻把当前密度补回去。
  function setContentClass(base) {
    const el = $('content');
    if (!el) return;
    el.className = base || '';
    applyDensityClass();
  }
  function render() {
    // 切换文件源后，右侧预览不能残留上一个库选中的素材（图/视频/操作按钮一并还原空态）。
    if (lastRenderedSource !== activeSource) {
      lastRenderedSource = activeSource;
      const sel = $('selected');
      if (sel) sel.innerHTML = '单击查看真实预览，双击用 Windows 默认程序打开。';
    }
    const visibleSourceCount = scopedAssets().length; const visiblePeopleCount = peopleInScope().filter(person => !personIgnored(person)).length;
    $('count').textContent = visibleSourceCount ? `(${visibleSourceCount})` : '';
    const smartTabTotal = smartCountValue();
    if ($('countPeople')) $('countPeople').textContent = visiblePeopleCount ? `(${visiblePeopleCount})` : '';
    if ($('countSmart')) $('countSmart').textContent = smartTabTotal ? `(${smartTabTotal})` : '';
    renderSources(); refreshScope(); renderContext();
    const viewKey = `${view}|${activeSource || ''}|${activeFolder || ''}|${personDetail ? activePerson : ''}|${personDetailTab}|${type}|${browsePath}|${viewMode}|${browseSort}|${browseDir}|${detailSort}|${detailDir}|${detailFSort}|${detailFDir}|${smartCategory || ''}`;
    const keyChanged = viewKey !== lastViewKey;
    if (keyChanged && lastViewKey) scrollMemo.set(lastViewKey, $('content').scrollTop);
    const anchorSnap = !keyChanged && lastViewKey ? scrollAnchorSnapshot() : null;
    pageState = null;
    if (view === 'people' && personDetail && activePerson && activePersonOrganizedOut()) { personDetail = false; activePerson = null; }
    if (view === 'folders') renderFolders(); else if (view === 'people') { if (personDetail && activePerson) renderPersonDetail(); else renderPeople(); } else if (view === 'smart') renderSmart(); else if (view === 'dupes') renderDupes(); else if (view === 'browse') renderBrowse(); else renderMedia();
    applyDensityClass();
    // 密度改的是列的最小宽度，瀑布流的列数要按新宽度重算一次
    scheduleWallLayout();
    // 非浏览视图像素里不保留浏览多选条，避免浮层串到别的视图
    if (view !== 'browse') renderBrowseSelbar();
    renderPeopleBulkBar();
    if (keyChanged) {
      lastViewKey = viewKey;
      // 筛选/排序/视图切换回顶部；同一位置（人物列表、目录、文件源）返回时恢复原滚动位置
      restoreScroll(scrollMemo.get(viewKey) || 0);
    } else if (anchorSnap) {
      // 同一视图重绘（删除、移动、改分类、改名）：保持原来的纵向像素位置不变，
      // 被移走的条目直接消失，后面的条目自动往前递补；不要在页面上半部分重新对齐锚点，否则会整块上跳。
      const content = $('content');
      const wasNearBottom = anchorSnap.top + content.clientHeight >= content.scrollHeight - 4;
      restoreScroll(anchorSnap.top);
      if (wasNearBottom) { let guard = 0; while (guard < 2 && appendNextPage()) guard += 1; }
    }
    // 当前页交互变更（排序/筛选/搜索/密度/视图等）后，把最新状态回写栈顶快照，
    // 避免后退落到进入页面时的旧快照，把未同步的当前选择覆盖回去。
    if (globalHistory[gPos]) globalHistory[gPos] = currentSnapshot();
  }
  // 服务端只下发素材的“骨架”字段，文件名/扩展名/相对路径/所在文件夹在这里按文件源根目录现推，
  // 索引因此少了约三分之一体积；任何带 assets 的响应都走这一处补全。
  function hydrateAssets(payload) {
    if (!payload || typeof payload !== 'object') return payload;
    const expand = (list, sources) => {
      if (!Array.isArray(list) || !list.length) return list;
      if (list[0] && list[0].fileName !== undefined) return list;
      const roots = new Map((sources || []).map(source => [source.id, String(source.path || '').replace(/[\\/]+$/, '').toLowerCase()]));
      return list.map(asset => {
        const full = String(asset.path || '');
        const slash = Math.max(full.lastIndexOf('\\'), full.lastIndexOf('/'));
        const fileName = slash >= 0 ? full.slice(slash + 1) : full;
        const root = roots.get(asset.sourceId) || '';
        const relativePath = root && full.toLowerCase().startsWith(`${root}\\`) ? full.slice(root.length + 1) : full;
        const relSlash = Math.max(relativePath.lastIndexOf('\\'), relativePath.lastIndexOf('/'));
        const folder = relSlash > 0 ? relativePath.slice(0, relSlash) : '.';
        const dot = fileName.lastIndexOf('.');
        return { ...asset, fileName, extension: dot > 0 ? fileName.slice(dot).toLowerCase() : '', relativePath, folder };
      });
    };
    if (Array.isArray(payload.assets)) payload.assets = expand(payload.assets, payload.sources);
    if (payload.db && Array.isArray(payload.db.assets)) payload.db.assets = expand(payload.db.assets, payload.db.sources || payload.sources);
    return payload;
  }
  async function readJson(response) { if (response.status === 304) return db; const value = await response.json().catch(() => ({})); if (!response.ok) throw new Error(value.error || `请求失败（${response.status}）`); return hydrateAssets(value); }
  function latestRecognitionRun() {
    const runs = db.recognitionRuns || {};
    if (activeSource) return runs[activeSource] || null;
    return Object.values(runs).sort((a, b) => String(b.finishedAt || b.startedAt || '').localeCompare(String(a.finishedAt || a.startedAt || '')))[0];
  }
  function recognitionRunText(run = latestRecognitionRun()) {
    if (!run) return '';
    const filters = run.filterStats || {}, filterText = Object.entries(filters).filter(([key, value]) => Number(value) > 0 && key !== 'filtered' && /^filter/.test(key)).map(([key, value]) => ({filteredBlurry:'模糊', filteredSmall:'过小', filteredNonHuman:'非真人', filteredLowQuality:'低质量', filteredNoFace:'无脸', filteredError:'失败', filteredIgnored:'已忽略'}[key] || key.replace(/^filtered/, '')) + ` ${value}`).join('、');
    const state = run.status || run.state || 'completed', stateText = state === 'completed' || state === 'done' ? '已完成' : state === 'running' ? '进行中' : state === 'queued' ? '排队中' : state;
    const progress = run.total ? `处理 ${run.processed ?? 0}/${run.total}` : ''; const finished = run.finishedAt ? ` · ${new Date(run.finishedAt).toLocaleString()}` : '';
    return `最近识别：${stateText}${progress ? `，${progress}` : ''}，检测到 ${run.faces ?? 0} 张人脸，形成 ${run.peopleCount ?? run.people?.length ?? 0} 个候选分组${filterText ? `，过滤 ${filterText}` : ''}${finished}`;
  }
  function showLatestRecognitionRun(fallback) { const summary = recognitionRunText(); setStatus(summary || fallback); }
  async function restoreJobs() {
    if (!activeSource) return;
    try {
      const payload = await readJson(await fetch(`/api/jobs?sourceId=${encodeURIComponent(activeSource)}`));
      const active = (payload.jobs || []).find(job => ['queued', 'running'].includes(job.status || job.state) && job.kind === 'recognize');
      if (active && !currentJob) { const jobId = active.jobId || active.id; if (jobId) { updateRecognizeButton(true); await pollJob(jobId); updateRecognizeButton(false); } }
    } catch (error) { if (!/404|请求失败（404）/.test(error.message)) setStatus(`恢复识别任务失败：${error.message}`, 'error'); }
  }
  // 页面加载时把后端队列里所有活跃重任务灌入全局任务面板（识别/分类/扫描/分辨率）。
  async function restoreTasks() {
    try {
      const payload = await readJson(await fetch('/api/jobs'));
      for (const job of (payload.jobs || [])) {
        if (!['queued', 'running'].includes(job.status)) continue;
        syncTaskFromJob(job);
        if (job.kind === 'recluster' && job.id !== reclusterJobId) pollReclusterJob(job.id);
      }
      renderTaskQueue();
    } catch { /* 读不到就当作没有任务 */ }
  }
  let scanningPath = null;
  function scanningPlaceholder(seconds) {
    const name = String(scanningPath || '').split(/[\\/]/).filter(Boolean).pop() || scanningPath || '';
    return `<div class="empty scan-empty"><div class="scan-spin"></div><strong>正在扫描「${esc(name)}」</strong><p class="sub" id="scanPlaceholderNote">${esc(scanningPath || '')} · 已 ${seconds || 0} 秒</p><p class="sub">首次扫描或网络盘会慢一些，扫完会自动进入这个文件源的工作区。</p></div>`;
  }
  async function scan(path) {
    if (!path) { toast('没有拿到文件夹路径，请重新选择', 1800); return; }
    const scanBtn = $('browseSidebar');
    const originalHtml = scanBtn ? scanBtn.innerHTML : '';
    const startedAt = Date.now();
    if (scanBtn) { scanBtn.disabled = true; scanBtn.classList.add('busy'); scanBtn.innerHTML = '<span class="spin"></span>扫描中…'; }
    // 扫描一开始就切到新文件源自己的空间：不在上一个文件源的工作区里显示别处的进度。
    const previousSource = activeSource;
    const existed = (db.sources || []).find(source => String(source.path || '').toLowerCase() === String(path).toLowerCase());
    scanningPath = path;
    activeSource = existed ? existed.id : null;
    activeFolder = null; activePerson = null; browsePath = '.'; browseSel.clear();
    if (view !== 'browse') setView('browse'); else render();
    setProgress(0); setStatus(`正在扫描 ${path}…`);
    // 扫描没有中间进度，用计时器给出“还在跑”的持续反馈，避免看起来没反应。
    const tick = setInterval(() => {
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      setStatus(`正在扫描 ${path}…已 ${seconds} 秒（网络盘或首次扫描较慢，请稍候）`);
      const note = document.getElementById('scanPlaceholderNote');
      if (note) note.textContent = `${path} · 已 ${seconds} 秒`;
    }, 1000);
    try {
      const result = await readJson(await fetch('/api/scan', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({path})}));
      db = {...db, ...result};
      scanningPath = null;
      activeSource = result.source?.id || result.sourceId || db.sources?.find(s => s.path === path)?.id || null;
      // 新加的文件源默认关掉「包含命中文件夹」，人物分准之前不往分组里叠整个文件夹。
      if (!existed && activeSource) {
        try {
          const patched = await postJson('/api/source/settings', { sourceId: activeSource, includeFolderOnMatch: false });
          if (patched && patched.sources) db = { ...db, ...patched };
        } catch { /* 服务端稍后重启也会按默认 false 建源，这里失败不阻断添加 */ }
      }
      if (previousSource && activeSource && previousSource !== activeSource) db.people = [];
      activeFolder = null; activePerson = null; browsePath = '.';
      resetNavHistory();
      setProgress(100);
      const summary = result.scanSummary || result.summary || result.scan || result.source?.counts;
      const detail = summary ? `图片 ${summary.images ?? summary.imageCount ?? 0}，视频 ${summary.videos ?? summary.videoCount ?? 0}，RAW ${summary.raw ?? summary.rawCount ?? 0}，不支持 ${summary.unsupported ?? 0}，失败 ${summary.failed ?? summary.errors ?? 0}` : '';
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      setStatus(`扫描完成：当前文件源 ${activeSourceObj()?.label || path}，共 ${sourceAssets().length} 项媒体${detail ? `（${detail}）` : ''}`);
      toast(`已添加「${activeSourceObj()?.label || path}」：${detail || `${sourceAssets().length} 项`}，用时 ${seconds} 秒`, 2600);
      render();
    } catch (error) {
      scanningPath = null;
      activeSource = previousSource;
      setProgress(0);
      setStatus(`扫描失败：${error.message}`, 'error');
      toast(`扫描失败：${error.message}`, 2600);
      render();
    } finally {
      clearInterval(tick);
      if (scanBtn) { scanBtn.disabled = false; scanBtn.classList.remove('busy'); scanBtn.innerHTML = originalHtml; }
    }
  }
  async function pollJob(jobId) {
    currentJob = jobId; updateRecognizeButton(true);
    try {
      for (;;) {
        const job = await readJson(await fetch(`/api/jobs/${encodeURIComponent(jobId)}`));
        // 进度只回写到任务所属的文件源：切到别的库时条子清零、状态栏不跟着报，
        // 但轮询继续跑（切回该库的下一次循环会自动接着显示），完成时也照样把结果写进库。
        const jobSource = job.sourceId || currentJobSource || null;
        currentJobSource = jobSource;
        const visible = !jobSource || !activeSource || jobSource === activeSource;
        const total = Number(job.total || job.totalCount || 0), done = Number(job.completed || job.processed || 0);
        syncTaskFromJob(job);
        if (visible) {
          syncRecogLive(job);
          paintJobProgress(jobId, total ? done / total * 100 : (job.progress ?? 0), job.status === 'queued' ? (job.message || '排队中，等待前面的任务结束') : (job.message || `人脸识别中：${done}${total ? ` / ${total}` : ''}，当前文件 ${job.current || ''}`), jobSource);
        } else if (progressOwner === jobId) {
          setProgress(0);
        }
        if (job.status === 'completed' || job.status === 'done' || job.state === 'completed') {
          releaseJobProgress(jobId); if (visible) clearRecogLive();
          if (job.db) db = {...db, ...job.db}; else if (job.people) db.people = job.people;
          const sourceId = job.sourceId || activeSource, sourcePeople = sourceId ? (db.people || []).filter(person => person.sourceId === sourceId) : (db.people || []), run = job.recognitionRun || {sourceId, status:'completed', faces:job.faces ?? job.faceCount ?? 0, total, processed:done, filterStats:job.filterStats || {}, peopleCount:(job.people || sourcePeople).length, finishedAt:job.finishedAt || new Date().toISOString()};
          if (sourceId) db.recognitionRuns = {...(db.recognitionRuns || {}), [sourceId]: run};
          updateRecognizeButton(false); currentJob = null;
          if (!visible) { render(); return; }
          setProgress(100);
          const filtered = job.filterStats || {};
          setStatus(`识别完成：保留 ${job.faces ?? job.faceCount ?? 0} 张人脸，过滤模糊 ${filtered.filteredBlurry ?? 0} 张、过小 ${filtered.filteredSmall ?? 0} 张，形成 ${(job.people || sourcePeople).length} 个候选分组（不是最终人数）`);
          setView('people'); return;
        }
        if (job.status === 'cancelled' || job.state === 'cancelled') {
          releaseJobProgress(jobId); updateRecognizeButton(false); currentJob = null;
          if (visible) { setProgress(0); setStatus(job.message || '识别已取消'); }
          return;
        }
        if (job.status === 'failed' || job.state === 'failed' || job.error) {
          releaseJobProgress(jobId); clearRecogLive(); updateRecognizeButton(false); currentJob = null;
          throw new Error(job.error || job.message || '人脸识别失败');
        }
        await new Promise(resolve => setTimeout(resolve, 700));
      }
    } catch (error) {
      // 任务 404/网络异常/失败：复位按钮与进度，不再无限轮询残留状态。
      releaseJobProgress(jobId); clearRecogLive(); updateRecognizeButton(false); currentJob = null;
      throw error;
    }
  }
  async function recognize(mode) {
    if (currentJob) { setStatus('人脸识别正在进行中，请等待当前任务完成。'); return; }
    if (activeSourceObj()?.kind === 'organized-category') { setStatus('人物整理目录仅用于浏览；请切回原始文件源再运行人脸识别。', 'error'); return; }
    const assets = sourceAssets(); if (!assets.length) { setStatus('请先添加并扫描文件夹', 'error'); return; }
    const want = (mode === 'full' || mode === 'ungrouped') ? mode : 'incremental';
    closeSmartRunMenu();
    const readyLabel = want === 'full' ? '准备全量识别' : want === 'ungrouped' ? '准备未分组识别' : '准备增量识别';
    updateRecognizeButton(true); if (!progressOwner) { setProgress(0); setStatus(`${readyLabel}当前文件源：${activeSourceObj()?.label || '全部文件源'}…`); }
    try {
      const result = await readJson(await fetch('/api/recognize', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({sourceId: browseSourceId(), type: type === 'all' ? null : type, mode: want})}));
      if (result.upToDate) { updateRecognizeButton(false); setStatus(result.message || '没有新的文件需要识别，人物分组已是最新'); toast('没有新的文件需要识别', 2400); return; }
      if (result.fallback) setStatus('首次增量需要先建立识别台账，本次自动按全量执行…');
      notifyQueued(result, '人脸识别');
      if (result.jobId) await pollJob(result.jobId);
      else { db.people = result.people || []; if (result.recognitionRun) { db.recognitionRuns = {...(db.recognitionRuns || {}), [activeSource]: result.recognitionRun}; } setProgress(100); setStatus(`识别完成：检测到 ${result.faces ?? result.faceCount ?? 0} 张人脸，形成 ${db.people.length} 个候选分组（不是最终人数）`); setView('people'); }
    }
    catch (error) { if (currentJob) releaseJobProgress(currentJob); currentJob = null; setProgress(0); setStatus(`识别失败：${error.message}`, 'error'); } finally { updateRecognizeButton(false); }
  }
  // 按文件夹名给现有分组补命名：不重跑识别，只读现成的人脸命中记录。
  async function applyFolderNames(button) {
    if (!activeSource) { toast('请先选择文件源', 1600); return; }
    if (currentJob || personBusy) { setStatus('人脸识别正在进行中，等任务结束后再自动命名'); return; }
    if (button) button.disabled = true;
    try {
      const result = await postJson('/api/people/auto-name', { sourceId: activeSource });
      if (result.db) db = { ...db, ...result.db };
      const named = Number(result.named || 0);
      const names = (result.items || []).slice(0, 8).map((item) => item.name);
      if (named) setStatus(`按文件夹命名了 ${named} 个人物分组：${names.join('、')}${named > names.length ? ' 等' : ''}`);
      else setStatus('没有符合条件的分组：需要同一人名文件夹覆盖该组 70% 以上的照片，且至少有 8 张人脸', 'error');
      toast(named ? `已按文件夹命名 ${named} 组` : '暂时没有可自动命名的分组', 2600);
      render();
    } catch (error) {
      setStatus(`自动命名失败：${error.message}`, 'error');
    } finally {
      if (button) button.disabled = false;
    }
  }
  function updateRecognizeButton(running) {    personBusy = !!running;
    personBusySource = running ? (currentJobSource || activeSource) : null;
    // 按钮现在在各 tab 的视图栏里，重绘视图栏即可切换「识别中 / 取消」状态
    if (view === 'people') renderContext();
  }
  function smartRunning() {
    // 只有当前文件源自己的分类任务才算「分类中」，别的库在跑不能锁住这个库的按钮。
    return !!(smartProgress && ['queued', 'running'].includes(smartProgress.status) && (!smartProgress.sourceId || smartProgress.sourceId === activeSource));
  }
  // 当前库没有自己的分类任务、但别的库在跑时，给个轻提示，避免用户以为点了没反应。
  function smartBusyElsewhere() {
    return !!(smartProgress && ['queued', 'running'].includes(smartProgress.status) && smartProgress.sourceId && smartProgress.sourceId !== activeSource);
  }
  function updateSmartButton() {
    if (view === 'smart') renderContext();
  }
  async function cancelRecognition() {
    if (!currentJob) { setStatus('当前没有进行中的识别任务'); return; }
    try { const result = await readJson(await fetch('/api/recognize/cancel', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({sourceId: browseSourceId()})})); setStatus(result.cancelled ? '正在取消识别…' : '当前没有进行中的识别任务'); }
    catch (error) { setStatus(`取消失败：${error.message}`, 'error'); }
  }
  function resPendingCount() {
    const sid = browseSourceId() || activeSource;
    if (!sid) return 0;
    return (db.assets || []).filter(asset => asset.sourceId === sid && !(asset.width > 0)).length;
  }
  function resProbeRunning() { return !!(resProgress && ['queued', 'running'].includes(resProgress.status) && (!resProgress.sourceId || resProgress.sourceId === activeSource)); }
  async function startResProbe() {
    if (resProbeRunning()) { setStatus('正在读取分辨率，请稍候…'); return; }
    const sid = browseSourceId() || activeSource;
    if (!sid) { toast('请先选择文件源', 1600); return; }
    try {
      const started = await readJson(await fetch('/api/resolution/scan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sourceId: sid }) }));
      if (started.status === 'done') { toast('当前文件源的分辨率已经全部读取过', 2000); await refreshIndex(sid); render(); return; }
      resProgress = { id: started.id, sourceId: sid, status: started.status || 'queued', total: started.total || 0, processed: 0 };
      notifyQueued(started, '读取分辨率');
      if (!progressOwner) setStatus(`正在读取分辨率：0/${resProgress.total}`);
      pollResJob(started.id);
    } catch (error) { toast(`读取分辨率失败：${error.message}`, 2600); }
  }
  async function pollResJob(jobId) {
    for (;;) {
      let job;
      try { job = await readJson(await fetch(`/api/jobs/${encodeURIComponent(jobId)}`)); } catch { resProgress = null; resJobId = null; render(); return; }
      resJobId = jobId; resProgress = { ...job, sourceId: job.sourceId || resProgress?.sourceId || null };
      syncTaskFromJob(job);
      const visible = !resProgress.sourceId || resProgress.sourceId === activeSource;
      if (visible) paintJobProgress(jobId, job.total ? (job.processed || 0) / job.total * 100 : 0, job.status === 'queued' ? (job.message || '排队中，等待前面的任务结束') : (job.message || `正在读取分辨率：${job.processed || 0}/${job.total || 0}`), resProgress.sourceId);
      if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
        resProgress = null; resJobId = null; releaseJobProgress(jobId);
        if (visible) {
          if (job.status === 'completed') toast(job.message || '分辨率读取完成', 2400);
          await refreshIndex(browseSourceId() || activeSource);
          render();
        }
        return;
      }
      if (visible) renderContext();
      await new Promise(resolve => setTimeout(resolve, 900));
    }
  }
  function selectFilteredEntries() {
    const entries = browseVisibleEntries(buildDirIndex()).filter(entry => entry.kind !== 'folder');
    browseSel = new Set(entries.map(entry => entry.id));
    browseAnchor = null;
    updateBrowseSelection();
    setStatus(`已选中 ${entries.length} 个文件，可右键批量处理`);
  }
  async function refreshIndex(keepSource = activeSource) {
    const index = await readJson(await fetch(`/api/index?ts=${Date.now()}`));
    db = {...db, ...index};
    if (keepSource && db.sources?.some(source => source.id === keepSource)) activeSource = keepSource;
    else if (activeSource && !db.sources?.some(source => source.id === activeSource)) activeSource = fallbackSourceId();
    invalidateBrowseCaches();
    render();
    return db;
  }
  function applyOperationResult(result) {
    // 文件操作接口可能返回完整索引，也可能只返回更新后的媒体；两种响应都兼容。
    if (result?.db && typeof result.db === 'object') db = {...db, ...result.db};
    else if (Array.isArray(result?.assets) && Array.isArray(result?.sources)) db = {...db, ...result};
    else if (result?.asset?.id) db.assets = (db.assets || []).map(item => item.id === result.asset.id ? result.asset : item);
  }
  async function requestFileOperation(endpoint, payload) {
    const result = await readJson(await fetch(endpoint, {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(payload)}));
    applyOperationResult(result);
    invalidateBrowseCaches();
    // 后端只返回操作结果时重新读取索引，确保人物命中、文件夹计数和缩略图路径同步。
    if (!result?.db && !(Array.isArray(result?.assets) && Array.isArray(result?.sources))) await refreshIndex(activeSource);
    else render();
    return result;
  }
  function organizationAssignments() {
    const assignments = {};
    let missing = false;
    organizationDialogState.assetIds.forEach(assetId => {
      const select = document.querySelector(`select[data-organization-asset="${CSS.escape(assetId)}"]`);
      let chosen = select ? select.value : organizationDialogState.personId;
      if (!chosen) {
        const cat = (db.people || []).filter(i => !personIgnored(i) && (i.assetIds || []).includes(assetId));
        chosen = cat.find(i => i.id === organizationDialogState.personId)?.id || cat[0]?.id || '';
      }
      if (!chosen) missing = true;
      else assignments[assetId] = chosen;
    });
    return { assignments, missing };
  }
  function organizationPayload() {
    const { assignments } = organizationAssignments();
    return { assetIds: organizationDialogState.assetIds, targetRoot: organizationDialogState.targetRoot, assignments, reuseExisting: organizationDialogState.reuseExisting || [] };
  }
  function renderOrganizationDialog() {
    const state = organizationDialogState;
    const person = personRecords().find(item => item.id === state.personId);
    $('organizeTitle').textContent = state.assetIds.length ? '整理所选媒体到人物文件夹' : '新建人物文件夹';
    $('organizeSummary').textContent = state.assetIds.length ? `已选 ${state.assetIds.length} 项。每个媒体只能移动到一个人物目录；多人物命中需要逐项选择。` : `将为“${person?.name || '待确认人物'}”创建空文件夹。`;
    $('organizeRoot').querySelector('span').textContent = state.targetRoot || '请选择目标根目录';
    $('organizeItems').innerHTML = state.assetIds.map(assetId => {
      const asset = assetById(assetId);
      const categories = (db.people || []).filter(item => !personIgnored(item) && (item.assetIds || []).includes(assetId));
      const defaultCat = categories.length === 1 ? categories[0].id : (categories.find(c => c.id === state.personId)?.id || categories[0]?.id || '');
      const options = categories.map(item => `<option value="${esc(item.id)}" ${defaultCat === item.id ? 'selected' : ''}>${esc(item.name || '待确认人物')}</option>`).join('');
      const categoryControl = categories.length > 1
        ? `<select data-organization-asset="${esc(assetId)}">${options}</select>`
        : `<span>${esc(categories[0]?.name || '没有识别到人物')}</span>`;
      return `<div class="organize-item"><span>${esc(asset?.fileName || assetId)}<small class="sub"> · ${esc(sourceById(asset?.sourceId)?.label || '')}</small></span>${categoryControl}</div>`;
    }).join('');
    $('organizePreview').textContent = '';
    $('confirmOrganization').disabled = false;
    $('previewOrganization').hidden = !state.assetIds.length;
    $('createCategoryFolder').hidden = state.assetIds.length > 0;
  }
  function openOrganizationDialog(personId, assetIds = []) {
    organizationDialogState = { personId, assetIds: [...new Set(assetIds)], targetRoot: null, reuseExisting: [], preview: null };
    renderOrganizationDialog();
    $('organizeDialog').showModal();
  }
  async function previewOrganization() {
    if (!organizationDialogState.targetRoot) { $('organizePreview').textContent = '请先选择目标根目录。'; return; }
    const { missing } = organizationAssignments();
    if (missing) { $('organizePreview').textContent = '请为每个命中多个人物的媒体选择一个目标分类。'; return; }
    try {
      let payload = organizationPayload();
      let response = await fetch('/api/organization/preview', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(payload)});
      let plan = await readJson(response);
      const unmanagedFolders = [...new Map(plan.items.filter(item => item.requiresFolderReuse).map(item => [item.selectedCategoryId, item])).values()];
      for (const item of unmanagedFolders) {
        if (!window.confirm(`目标目录已存在且未关联到该分类：\n${item.folderPath}\n\n是否复用此目录？`)) return;
        organizationDialogState.reuseExisting.push(item.selectedCategoryId);
      }
      if (unmanagedFolders.length) {
        payload = organizationPayload();
        response = await fetch('/api/organization/preview', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(payload)});
        plan = await readJson(response);
      }
      organizationDialogState.preview = plan;
      const conflicts = plan.items.filter(item => item.fileConflict);
      const movable = plan.items.length - conflicts.length;
      const details = plan.items.map(item => `${item.fileName} → ${item.targetPath}${item.fileConflict ? '（将跳过：目标文件已存在）' : ''}`).join('\n');
      $('organizePreview').textContent = `预览：可移动 ${movable} 项，冲突跳过 ${conflicts.length} 项。\n${details}`;
      $('confirmOrganization').disabled = movable === 0;
    } catch (error) { $('organizePreview').textContent = `预览失败：${error.message}`; $('confirmOrganization').disabled = true; }
  }
  async function createCategoryFolder() {
    if (!organizationDialogState.targetRoot) { $('organizePreview').textContent = '请先选择目标根目录。'; return; }
    const person = personRecords().find(item => item.id === organizationDialogState.personId);
    const call = async reuseExisting => fetch('/api/organization/create-folder', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({personId:organizationDialogState.personId, targetRoot:organizationDialogState.targetRoot, reuseExisting})});
    try {
      let response = await call(false); let result = await response.json();
      if (response.status === 409 && result.requiresFolderReuse && window.confirm(`目标目录已存在：\n${organizationDialogState.targetRoot}\\${person?.name}\n\n是否复用？`)) { response = await call(true); result = await response.json(); }
      if (!response.ok) throw new Error(result.error || `请求失败（${response.status}）`);
      db = {...db, ...(result.db || {})};
      $('organizeDialog').close(); organizationDialogState = null; render();
      setStatus(`已为“${person?.name || '人物'}”创建文件夹：${result.folderPath}`);
    } catch (error) { $('organizePreview').textContent = `创建失败：${error.message}`; }
  }
  async function executeOrganizationFromDialog() {
    if (syncBusyBlock()) return;
    if (!organizationDialogState.assetIds.length) {
      const person = personRecords().find(item => item.id === organizationDialogState.personId);
      const auto = (person?.assetIds || []).filter(id => (db.assets || []).some(a => a.id === id));
      if (auto.length) { organizationDialogState.assetIds = [...new Set(auto)]; renderOrganizationDialog(); }
      else { $('organizePreview').textContent = '当前人物没有可移动的媒体，请先勾选要移动的媒体。'; return; }
    }
    if (!organizationDialogState.targetRoot) { $('organizePreview').textContent = '请先选择目标根目录。'; return; }
    if (!organizationDialogState.preview) { await previewOrganization(); if (!organizationDialogState.preview) return; }
    const { missing } = organizationAssignments();
    if (missing) { $('organizePreview').textContent = '请为多人物命中的媒体选择目标分类。'; return; }
    const movable = organizationDialogState.preview.items.filter(item => !item.fileConflict).length;
    if (!window.confirm(`即将实际移动 ${movable} 项媒体。移动后它们会从原文件源移除，是否继续？`)) return;
    $('confirmOrganization').disabled = true;
    setSyncBusy('正在整理移动媒体…');
    try {
      const result = await readJson(await fetch('/api/organization/move', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(organizationPayload())}));
      if (result.db) db = {...db, ...result.db};
      selectedOrganizationAssets.clear();
      $('organizeDialog').close(); organizationDialogState = null; render();
      setStatus(`整理完成：移动 ${result.moved?.length || 0} 项，冲突跳过 ${result.skipped?.length || 0} 项，失败 ${result.failed?.length || 0} 项${result.operationId ? `；可在人物媒体视图撤销（${result.operationId.slice(0,8)}）` : ''}`);
      toast(`整理完成：移动 ${result.moved?.length || 0} 项${(result.skipped || []).length ? `，跳过 ${result.skipped.length} 项` : ''}${(result.failed || []).length ? `，失败 ${result.failed.length} 项` : ''}`);
    } catch (error) { $('organizePreview').textContent = `整理失败：${error.message}`; $('confirmOrganization').disabled = false; }
    finally { clearSyncBusy(); }
  }
  async function exportPersonToFolder(personId) {
    if (syncBusyBlock()) return;
    const person = personRecords().find(item => item.id === personId);
    if (!person) return;
    const assetIds = [...new Set((person.assetIds || []).filter(id => (db.assets || []).some(a => a.id === id)))];
    if (!assetIds.length) { setStatus('该人物没有可移动的媒体'); return; }
    const initialPath = (db.sources || []).find(s => s.id === activeSource)?.path || '';
    const picked = await readJson(await fetch('/api/select-folder', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({purpose:'organize', initialPath})})).catch(() => null);
    if (!picked || !picked.path) { setStatus('已取消选择目录'); return; }
    if (!window.confirm(`将移动 ${assetIds.length} 个媒体到 ${picked.path}，是否继续？`)) { setStatus('已取消移动'); return; }
    setSyncBusy(`正在移动 ${assetIds.length} 个媒体到 ${picked.path} ...`);
    try {
      const result = await readJson(await fetch('/api/organization/move', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({assetIds, targetRoot: picked.path, assignments: Object.fromEntries(assetIds.map(id => [id, person.id])), flat: true})}));
      if (result.db) db = {...db, ...result.db};
      selectedOrganizationAssets.clear();
      render();
      setStatus(`导出完成：移动 ${result.moved?.length || 0} 项，跳过 ${result.skipped?.length || 0} 项，失败 ${result.failed?.length || 0} 项${result.operationId ? `；可在人物媒体视图撤销（${result.operationId.slice(0,8)}）` : ''}`);
    } catch (error) { setStatus(`导出失败：${error.message}`); }
    finally { clearSyncBusy(); }
  }
  let askResolve = null;
  function askInput({ title = '请输入', desc = '', value = '', placeholder = '', confirmText = '确定' } = {}) {
    return new Promise(resolve => {
      askResolve = resolve;
      $('askTitle').textContent = title;
      $('askDesc').textContent = desc;
      $('askDesc').style.display = desc ? '' : 'none';
      $('askConfirm').textContent = confirmText;
      const field = $('askField');
      field.style.display = '';
      field.value = value;
      field.placeholder = placeholder || '';
      const dialog = $('askDialog');
      if (!dialog.open) dialog.showModal();
      setTimeout(() => { field.focus(); field.select(); }, 30);
    });
  }
  // 只需要用户点确认、不需要填写内容的场景（隐藏输入框）
  function confirmAsk({ title = '确认操作', desc = '', confirmText = '确定' } = {}) {
    return new Promise(resolve => {
      askResolve = value => resolve(value !== null);
      $('askTitle').textContent = title;
      $('askDesc').textContent = desc;
      $('askDesc').style.display = desc ? '' : 'none';
      $('askConfirm').textContent = confirmText;
      const field = $('askField');
      field.style.display = 'none';
      field.value = '';
      const dialog = $('askDialog');
      if (!dialog.open) dialog.showModal();
      setTimeout(() => $('askConfirm').focus(), 30);
    });
  }
  function closeAsk(result) {
    const resolve = askResolve; askResolve = null;
    const dialog = $('askDialog'); if (dialog.open) dialog.close();
    if (resolve) resolve(result);
  }
  $('askConfirm').onclick = () => closeAsk($('askField').value);
  document.querySelector('[data-ask-cancel]').onclick = () => closeAsk(null);
  $('askDialog').addEventListener('close', () => { if (askResolve) { const resolve = askResolve; askResolve = null; resolve(null); } });
  $('askField').addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); closeAsk($('askField').value); } });

  async function renamePersonById(personId) {
    const person = personRecords().find(item => item.id === personId); if (!person) return;
    const name = await askInput({ title: '重命名分组', desc: '只改识别分组名称，不会重命名磁盘上的文件夹。', value: person.name || '待确认人物', confirmText: '保存' });
    if (name == null) return;
    if (!name.trim()) { setStatus('人物名称不能为空', 'error'); return; }
    try {
      const updated = await readJson(await fetch('/api/person/rename', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ personId: person.id, name: name.trim() }) }));
      if (Array.isArray(updated.sources)) db = { ...db, ...updated };
      else {
        db.people = (db.people || []).map(item => item.id === updated.id ? updated : item);
        const updatedId = updated.personId || updated.id;
        db.ignoredPeople = (db.ignoredPeople || []).map(item => item.personId === updatedId || item.id === updatedId ? { ...item, name: updated.name } : item);
      }
      if (updated.mergedInto) {
        const stillThere = (db.people || []).some(item => item.id === person.id);
        if (!stillThere) { activePerson = null; activeFolder = null; personDetail = false; setView('people'); }
        setStatus(`已并入同名分组「${updated.mergedInto.name}」（${updated.mergedInto.assets} 个媒体），原分组已合并`);
      } else {
        setStatus(`已将分组重命名为“${updated.person?.name || updated.name}”，磁盘文件夹保持不变`);
      }
      render();
    } catch (error) { setStatus(`重命名失败：${error.message}`, 'error'); }
  }
  async function unanchorPersonById(personId) {
    const person = personRecords().find(item => item.id === personId); if (!person) return;
    if (!window.confirm(`将撤销“${person.name || '待确认人物'}”的命名/合并，名称还原为待确认；下次全量识别时该组按自动聚类重建，当前分组暂不改动。继续？`)) return;
    try {
      const updated = await readJson(await fetch('/api/person/unanchor', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ personId: person.id }) }));
      if (Array.isArray(updated.sources)) db = { ...db, ...updated };
      else db.people = (db.people || []).map(item => item.id === person.id ? (updated.person || item) : item);
      activePerson = null; activeFolder = null;
      setStatus('已撤销命名，下次全量识别将按自动聚类重建该组');
      render();
    } catch (error) { setStatus(`撤销命名失败：${error.message}`, 'error'); }
  }
  async function toggleIgnorePerson(personId) {
    const person = personRecords().find(item => item.id === personId); if (!person) return false;
    const currentlyIgnored = personIgnored(person);
    if (!currentlyIgnored && !window.confirm(`确认忽略“${person.name || '待确认人物'}”？该人物将从候选列表隐藏，重新识别时仍会保持忽略。`)) return false;
    try {
      const endpoint = currentlyIgnored ? '/api/person/restore' : '/api/person/ignore';
      const result = await readJson(await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ personId: person.id }) }));
      if (Array.isArray(result.people) && Array.isArray(result.sources)) db = { ...db, ...result };
      else { db.people = (db.people || []).map(item => item.id === person.id ? (result.person || { ...item, ignored: !currentlyIgnored }) : item); db.ignoredPeople = result.ignoredPeople || db.ignoredPeople || []; }
      activePerson = null; activeFolder = null;
      setStatus(currentlyIgnored ? `已恢复“${person.name || '待确认人物'}”的识别` : `已忽略“${person.name || '待确认人物'}”，以后识别会自动排除`);
      render();
      return true;
    } catch (error) { setStatus(`${currentlyIgnored ? '恢复' : '忽略'}人物失败：${error.message}`, 'error'); return false; }
  }
  async function reclusterPerson(personId) {
    const person = personRecords().find(item => item.id === personId); if (!person) return;
    const count = (person.assetIds || []).length;
    if (!window.confirm(`将对“${person.name || '待确认人物'}”名下 ${count} 个媒体重新识别分组？\n\n混进来的其他人会被拆出；保留下来的最大一簇沿用原命名，拆出的人物先并入已有相似分组，否则列为新的待确认人物。`)) return;
    if (syncBusyBlock()) return;
    try {
      const result = await postJson('/api/person/recluster', { personId: person.id });
      if (result.jobId) {
        setSyncBusy('重新识别已开始，正在后台处理…');
        await pollReclusterJob(result.jobId);
      } else if (Array.isArray(result.people)) {
        db = { ...db, ...result };
        activePerson = null; activeFolder = null; personDetail = false;
        const r = result.reclustered;
        setStatus(r ? `重新识别完成：${r.faces} 张脸分为 ${r.groups} 组，并入已有 ${r.mergedInto}，新建 ${r.created}` : '已重新识别该分组');
        render();
      }
    } catch (error) { setStatus(`重新识别失败：${error.message}`, 'error'); clearSyncBusy(); }
  }

  async function reclusterSelectedPeople() {
    const people = personRecords().filter(p => personInSource(p) && selectedMergePeople.has(p.id));
    if (people.length < 2) { setStatus('至少勾选两个人物分组才能批量重新识别', 'error'); return; }
    const totalFaces = people.reduce((s, p) => s + Number(p.faceCount || p.hits?.length || 0), 0);
    const names = people.map(p => p.name || '待确认人物').join('、');
    if (!window.confirm(`将对 ${people.length} 个分组（共 ${totalFaces} 张人脸）重新识别分组？\n\n${names}\n\n同人会重新聚到一组；混进来的其他人拆出，并入相似已有分组或列为新的待确认人物。`)) return;
    if (syncBusyBlock()) return;
    try {
      const result = await postJson('/api/person/recluster', { personIds: people.map(p => p.id) });
      if (result.jobId) {
        setSyncBusy('重新识别已开始，正在后台处理…');
        await pollReclusterJob(result.jobId);
      } else if (Array.isArray(result.people)) {
        db = { ...db, ...result };
        const r = result.reclustered || result.result;
        setStatus(r ? `重新识别完成：${r.faces} 张脸分为 ${r.groups} 组，并入已有 ${r.mergedInto}，新建 ${r.created}` : '已重新识别所选分组');
      }
      selectedMergePeople.clear(); personSelectMode = false; mergeAnchor = null;
      render();
    } catch (error) { setStatus(`重新识别失败：${error.message}`, 'error'); clearSyncBusy(); }
  }

  async function pollReclusterJob(jobId) {
    for (;;) {
      let job;
      try { job = await readJson(await fetch(`/api/jobs/${encodeURIComponent(jobId)}`)); } catch { reclusterProgress = null; reclusterJobId = null; clearSyncBusy(); render(); return; }
      reclusterJobId = jobId; reclusterProgress = { ...job, sourceId: job.sourceId || reclusterProgress?.sourceId || null };
      syncTaskFromJob(job);
      const visible = !reclusterProgress.sourceId || reclusterProgress.sourceId === activeSource;
      if (visible) {
        paintJobProgress(jobId, job.total ? (job.processed || 0) / job.total * 100 : 0, job.status === 'queued' ? (job.message || '排队中，等待前面的任务结束') : (job.message || `重新识别：${job.processed || 0}/${job.total || 0}`), reclusterProgress.sourceId);
      }
      if (['completed', 'failed', 'cancelled'].includes(job.status)) {
        reclusterProgress = null; reclusterJobId = null; releaseJobProgress(jobId); clearSyncBusy();
        if (visible) {
          const r = job.result;
          if (job.status === 'completed') {
            setStatus(r ? `重新识别完成：${r.faces} 张脸分为 ${r.groups} 组，并入已有 ${r.mergedInto}，新建 ${r.created}` : '已重新识别该分组');
            toast(job.message || '重新识别完成', 2400);
          } else if (job.status === 'failed') {
            setStatus(`重新识别失败：${job.error || job.message || '未知错误'}`, 'error');
          } else {
            setStatus('已取消重新识别');
          }
          await refreshIndex(activeSource);
          render();
        }
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 900));
    }
  }
  const isUntitledPerson = person => { const n = String(person?.name || '').trim(); return !n || n.startsWith('待确认人物'); };
  const suggestionKey = (a, b) => [a, b].map(String).sort().join('|');
  function suggestionSkipped() {
    try { return new Set(JSON.parse(localStorage.getItem(SUGGEST_SKIP_KEY) || '[]')); } catch { return new Set(); }
  }
  function skipSuggestionPair(key) {
    const set = suggestionSkipped(); set.add(key);
    try { localStorage.setItem(SUGGEST_SKIP_KEY, JSON.stringify([...set].slice(-800))); } catch { /* 忽略 */ }
    mergeSuggestions = mergeSuggestions.filter(pair => suggestionKey(pair.a.id, pair.b.id) !== key);
    if (view === 'people' && !personDetail) renderPeople();
  }
  async function loadMergeSuggestions(force = false) {
    if (view !== 'people' || personDetail) return;
    const cacheKey = `${activeSource || ''}|${(db.people || []).length}`;
    if (!force && (mergeSuggestLoadedFor === cacheKey || mergeSuggestLoading)) return;
    mergeSuggestLoadedFor = cacheKey; mergeSuggestLoading = true;
    try {
      const payload = await readJson(await fetch(`/api/people/suggestions?sourceId=${encodeURIComponent(activeSource || '')}&limit=30`));
      const skipped = suggestionSkipped();
      mergeSuggestions = (payload.pairs || []).filter(pair => !skipped.has(suggestionKey(pair.a.id, pair.b.id)));
    } catch { mergeSuggestions = []; }
    mergeSuggestLoading = false;
    if (view === 'people' && !personDetail) renderPeople();
  }
  function renderSuggestBox() {
    if (!mergeSuggestions.length) return '';
    // 只把「互为最佳匹配且分数够高」的当作可信；同文件夹不再免检——一个旅游文件夹
    // 里有几十个人，两两都会撞上，之前正是这条规则把大量不同的人推成了「疑似」。
    const levelOf = pair => (pair.verdict || (pair.mutual ? 'medium' : 'weak'));
    const strongPairs = mergeSuggestions.filter(pair => levelOf(pair) === 'high');
    const midPairs = mergeSuggestions.filter(pair => levelOf(pair) === 'medium');
    const weakPairs = mergeSuggestions.filter(pair => levelOf(pair) === 'weak');
    const base = mergeSuggestExpanded ? strongPairs : strongPairs.slice(0, 4);
    const rowHtml = ({ a, b, score, faceScore, sharedFolders, verdict }) => {
      const key = suggestionKey(a.id, b.id);
      const img = person => {
        const src = faceUrlOf(person.facePath, person.faceBox, person.faceFrameIndex);
        return src ? `<img loading="lazy" src="${esc(src)}" alt="">` : '<img alt="">';
      };
      const extra = [
        typeof faceScore === 'number' ? `最高单脸 ${faceScore.toFixed(2)}` : '',
        sharedFolders > 0 ? `同文件夹 ${sharedFolders}` : '',
      ].filter(Boolean).join(' · ');
      const level = verdict === 'high' ? 'strong' : 'mid';
      return `<div class="suggest-row ${level}"><div class="sfaces" data-suggest-open="${esc(key)}" title="点开看大图对比">${img(a)}${img(b)}</div><div class="smeta"><div class="sname" title="${esc(`${a.name || '待确认人物'} / ${b.name || '待确认人物'}`)}">${esc(a.name || '待确认人物')} + ${esc(b.name || '待确认人物')}</div><div class="sscore">相似度 ${score.toFixed(2)}${extra ? ' · ' + esc(extra) : ''}</div></div><button type="button" data-suggest-open="${esc(key)}">看大图</button><button type="button" data-suggest-merge="${esc(key)}">合并</button><button type="button" class="ghost" data-suggest-skip="${esc(key)}">不是同一人</button></div>`;
    };
    const rows = base.map(rowHtml).join('');
    const weakRows = suggestWeakOpen ? [...midPairs, ...weakPairs].map(rowHtml).join('') : '';
    const otherCount = midPairs.length + weakPairs.length;
    const weakToggle = otherCount
      ? `<button type="button" data-suggest-weak="1">${suggestWeakOpen ? '收起待确认候选' : `另有 ${midPairs.length} 对待确认 / ${weakPairs.length} 对低可信`}</button>`
      : '';
    const more = strongPairs.length > 4
      ? `<button type="button" data-suggest-more="1">${mergeSuggestExpanded ? '收起' : `展开全部 ${strongPairs.length} 对`}</button>`
      : '';
    const weakHead = weakRows ? `<div class="suggest-weak-head">待确认：两边互相最像，但分数只在 0.50–0.52，需要点开对照；低可信：只有单边最像，多数不是同一人</div>${weakRows}` : '';
    const open = settings.suggestBoxOpen !== false;
    const toggle = `<button type="button" class="suggest-toggle" data-suggest-toggle="1" title="${open ? '收起整个疑似同一人区域' : '展开疑似同一人区域'}">${open ? '收起' : '展开'}</button>`;
    if (!open) return `<div class="suggest-box collapsed"><div class="suggest-head">疑似同一人 <b>${strongPairs.length}</b> 对<span class="hint">已收起${otherCount ? `，另有 ${otherCount} 对待确认候选` : ''}</span><div class="suggest-acts">${toggle}</div></div></div>`;
    return `<div class="suggest-box"><div class="suggest-head">疑似同一人 <b>${strongPairs.length}</b> 对<span class="hint">按「最高分那两张脸」比对，分数 0.52 以上才列为高可信</span><div class="suggest-acts">${toggle}${more}${weakToggle}</div></div><div class="suggest-list">${rows || '<div class="empty-small">没有高可信的疑似对——这个库目前不需要人工合并</div>'}${weakHead}</div></div>`;
  }
  function suggestSideHtml(person, faces, tag) {
    const list = faces.filter(face => face && face.path && Array.isArray(face.box));
    const url = face => faceUrlOf(face.path, face.box, face.frameIndex);
    const main = list[0];
    const folderNames = (person.folders || []).map(name => name === '.' ? '根目录' : String(name).split(/[\\/]+/).filter(Boolean).pop());
    return `<div class="cmp-side">
      <div class="cmp-name" title="${esc(person.name || '待确认人物')}">${esc(person.name || '待确认人物')}</div>
      <div class="cmp-sub">${person.folderCount || 0} 个文件夹 · ${person.assetCount || 0} 个媒体</div>
      <div class="cmp-main" data-sg-main-box="${tag}">${main ? `<img data-sg-main="${tag}" src="${esc(url(main))}" alt="" onload="this.classList.add('ok')" onerror="window.faceImgFail(this,'main')">` : '这个分组还没有人脸图'}</div>
      <div class="cmp-strip">${list.slice(1, 5).map(face => `<img data-sg-pick="${tag}" data-src="${esc(url(face))}" src="${esc(url(face))}" alt="" loading="lazy" onload="this.classList.add('ok')" onerror="window.faceImgFail(this,'strip')">`).join('')}</div>
      <div class="cmp-folder" title="${esc((person.folders || []).join('、'))}">${folderNames.length ? esc(folderNames.slice(0, 3).join(' · ')) : '没有文件夹信息'}</div>
      <button type="button" class="cmp-ignore" data-sg-ignore="${tag}" title="忽略这个路人：从候选隐藏，后续识别不再纳入，可在「显示已忽略」中恢复">忽略此人物</button>
    </div>`;
  }
  function renderSuggestDialog() {
    const pair = suggestPair;
    if (!pair) return;
    const faces = suggestPairFaces || { a: [], b: [] };
    $('sgBody').innerHTML = suggestSideHtml(pair.a, faces.a, 'a') + `<div class="cmp-mid"><b>${pair.score.toFixed(2)}</b>平均脸相似度</div>` + suggestSideHtml(pair.b, faces.b, 'b');
    $('sgSum').innerHTML = `合并只改分组归属，不改磁盘文件名`;
    $('sgMerge').disabled = pair.a.sourceId !== pair.b.sourceId;
  }
  async function openSuggestPair(key) {
    const pair = mergeSuggestions.find(item => suggestionKey(item.a.id, item.b.id) === key);
    if (!pair) return;
    suggestPair = pair;
    const lead = p => (p.facePath && Array.isArray(p.faceBox))
      ? [{ path: p.facePath, box: p.faceBox, frameIndex: p.faceFrameIndex, score: pair.faceScore }] : [];
    // 先放「真正贡献最高分的那两张脸」，再看该分组其余几张，避免图与分数不是同一对人。
    suggestPairFaces = { a: lead(pair.a), b: lead(pair.b) };
    $('suggestDialog').showModal();
    renderSuggestDialog();
    try {
      const [fa, fb] = await Promise.all([
        readJson(await fetch(`/api/person/faces?personId=${encodeURIComponent(pair.a.id)}&limit=6`)),
        readJson(await fetch(`/api/person/faces?personId=${encodeURIComponent(pair.b.id)}&limit=6`)),
      ]);
      const merge = (lead, list) => {
        const seen = new Set(lead.map(f => `${String(f.path).toLowerCase()}|${(f.box || []).join(',')}`));
        return [...lead, ...(list || []).filter(f => !seen.has(`${String(f.path).toLowerCase()}|${(f.box || []).join(',')}`))];
      };
      suggestPairFaces = { a: merge(suggestPairFaces.a, fa.faces), b: merge(suggestPairFaces.b, fb.faces) };
    } catch (error) {
      setStatus(`读取人脸失败：${error.message}`, 'error');
    }
    if (suggestPair === pair) renderSuggestDialog();
  }
  function closeSuggestDialog() { $('suggestDialog').close(); suggestPair = null; suggestPairFaces = null; }
  async function ignoreSuggestPerson(tag) {
    const pair = suggestPair; if (!pair) return;
    const person = tag === 'a' ? pair.a : pair.b; if (!person) return;
    const ok = await toggleIgnorePerson(person.id);
    if (!ok) return;
    closeSuggestDialog();
    mergeSuggestLoadedFor = '';
    loadMergeSuggestions(true);
  }
  async function mergePersonPair(aId, bId) {
    const a = personRecords().find(p => p.id === aId), b = personRecords().find(p => p.id === bId);
    if (!a || !b) return;
    if (a.sourceId !== b.sourceId) { setStatus('只能合并同一个文件源里的分组', 'error'); return; }
    const named = [...new Set([a, b].filter(p => !isUntitledPerson(p)).map(p => String(p.name).trim()))];
    let finalName;
    if (named.length === 1) finalName = named[0];
    else {
      const desc = named.length >= 2 ? `两个分组名称不一致：${named.map(n => `「${n}」`).join('、')}。请输入合并后的分组名称。` : '两个分组都还没有重命名，请输入合并后的分组名称（可留空）。';
      const input = await askInput({ title: '合并人物分组', desc, value: named[0] || '', placeholder: '输入分组名称', confirmText: '合并' });
      if (input == null) return;
      finalName = input.trim();
    }
    try {
      const result = await readJson(await fetch('/api/people/merge', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sourceId: a.sourceId, targetPersonId: a.id, mergeIds: [a.id, b.id], name: finalName || '' }) }));
      if (Array.isArray(result.people) && Array.isArray(result.sources)) db = { ...db, ...result }; else { db.people = result.people || db.people; db.organizationFolders = result.organizationFolders || db.organizationFolders || []; }
      mergeSuggestLoadedFor = '';
      // 先把合并结果渲染出来；疑似推荐后台再算，不阻塞本次合并完成。
      if (view === 'people' && !personDetail) renderPeople();
      setStatus(`已合并为「${finalName || '待确认人物'}」`);
      loadMergeSuggestions(true);
    } catch (error) { setStatus(`合并失败：${error.message}`, 'error'); }
  }
  async function mergeSelectedPeople() {
    const people = personRecords().filter(p => personInSource(p) && selectedMergePeople.has(p.id));
    if (people.length < 2) { setStatus('至少勾选两个人物才能合并', 'error'); return; }
    const sourceId = people[0].sourceId;
    const target = people[0];
    const named = [...new Set(people.filter(p => !isUntitledPerson(p)).map(p => String(p.name).trim()))];
    const totalFaces = people.reduce((s, p) => s + Number(p.faceCount || p.hits?.length || 0), 0);
    let finalName;
    if (named.length === 1) {
      // 只有一个自定义名称：直接沿用，不再打断操作
      finalName = named[0];
      if (!window.confirm(`将 ${people.length} 个候选合并为「${finalName}」？（合并后共 ${totalFaces} 张人脸）`)) return;
    } else {
      const desc = named.length >= 2
        ? `选中的分组名称不一致：${named.map(n => `「${n}」`).join('、')}。请输入合并后的分组名称。`
        : '选中的分组都还没有重命名，请输入合并后的分组名称（可留空，合并后再改）。';
      const input = await askInput({ title: '合并人物分组', desc, value: named[0] || '', placeholder: '输入分组名称', confirmText: '合并' });
      if (input == null) return;
      finalName = input.trim();
    }
    try {
      const result = await readJson(await fetch('/api/people/merge', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({sourceId, targetPersonId: target.id, mergeIds: people.map(p => p.id), name: finalName || ''})}));
      if (Array.isArray(result.people) && Array.isArray(result.sources)) db = {...db, ...result}; else { db.people = result.people || db.people; db.organizationFolders = result.organizationFolders || db.organizationFolders || []; }
      selectedMergePeople.clear(); personSelectMode = false; mergeAnchor = null;
      activePerson = null; activeFolder = null;
      render();
      setStatus(`已合并为「${finalName || '待确认人物'}」（共 ${totalFaces} 张人脸）`);
      loadMergeSuggestions(true);
    } catch (error) { setStatus(`合并失败：${error.message}`, 'error'); }
  }
  // 一键整理：先选目录 → 弹窗分组预览 → 选移动/复制 → 确认执行
  const organizeAllState = { targetRoot: '', preview: null, mode: 'move' };
  const baseName = (p) => (p || '').split(/[\\/]/).pop() || '';
  async function pickOrganizeAllRoot() {
    const source = activeSourceObj();
    const initialPath = source?.path || (db.sources || [])[0]?.path || '';
    const picked = await readJson(await fetch('/api/select-folder', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({purpose:'organize', initialPath})})).catch(() => null);
    if (!picked || !picked.path) return null;
    organizeAllState.targetRoot = picked.path;
    $('organizeAllRoot').textContent = picked.path;
    return picked.path;
  }
  async function loadOrganizeAllPreview() {
    if (!organizeAllState.targetRoot) return;
    const box = $('organizeAllPreview');
    box.textContent = '正在生成预览…';
    $('confirmOrganizeAll').disabled = true;
    try {
      const plan = await readJson(await fetch('/api/organize/all/preview', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({targetRoot: organizeAllState.targetRoot})}));
      organizeAllState.preview = plan;
      renderOrganizeAllPreview();
    } catch (error) { box.textContent = `预览失败：${error.message}`; }
  }
  function renderOrganizeAllPreview() {
    const plan = organizeAllState.preview;
    const box = $('organizeAllPreview');
    if (!plan) { box.textContent = ''; return; }
    const t = plan.totals || {};
    const active = (plan.people || []).filter(p => !p.skippedReason);
    const skipped = (plan.people || []).filter(p => p.skippedReason);
    const head = `共 ${t.people || active.length} 个人物、${t.assets || 0} 项素材（命中 ${t.hits || 0} · 整份带入 ${t.extras || 0}）${t.conflicts ? `，冲突跳过 ${t.conflicts} 项` : ''}`;
    const rows = active.map(p => {
      const folder = baseName(p.folderPath);
      const conflict = p.conflictCount ? `<span class="oa-conflict">跳过 ${p.conflictCount}</span>` : '';
      return `<div class="oa-row">
        <div class="oa-main"><span class="oa-name">${esc(p.name || '待确认人物')}</span><span class="oa-folder">${esc(folder)}</span></div>
        <div class="oa-meta"><span>命中 ${p.hitCount}</span><span>带入 ${p.extraCount}</span>${conflict}</div>
      </div>`;
    }).join('');
    const skipRows = skipped.map(p => `<div class="oa-row oa-skip"><span class="oa-name">${esc(p.name || '待确认人物')}</span><span class="oa-reason">${esc(p.skippedReason || '')}</span></div>`).join('');
    box.innerHTML = `<div class="oa-summary">${esc(head)}</div><div class="oa-list">${rows}</div>${skipRows ? `<div class="oa-list">${skipRows}</div>` : ''}`;
    $('confirmOrganizeAll').disabled = active.length === 0;
  }
  async function organizeAllPeople() {
    if (syncBusyBlock()) return;
    const dialog = $('organizeAllDialog');
    organizeAllState.preview = null; organizeAllState.targetRoot = ''; organizeAllState.mode = 'move';
    $('organizeAllRoot').textContent = '请先选择目标目录';
    $('organizeAllPreview').textContent = '';
    $('confirmOrganizeAll').disabled = true;
    dialog.showModal();
    const picked = await pickOrganizeAllRoot();
    if (!picked) { dialog.close(); return; }
    await loadOrganizeAllPreview();
  }
  async function confirmOrganizeAll() {
    if (!organizeAllState.targetRoot || syncBusyBlock()) return;
    const mode = organizeAllState.mode;
    const count = organizeAllState.preview?.totals?.assets || 0;
    const label = mode === 'copy' ? '复制' : '移动';
    setSyncBusy(`一键整理中：正在${label} ${count} 项素材…`);
    try {
      const result = await readJson(await fetch('/api/organize/all', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({targetRoot: organizeAllState.targetRoot, mode})}));
      if (result.db) db = {...db, ...result.db};
      $('organizeAllDialog').close();
      render();
      const done = mode === 'copy' ? (result.copied || []) : (result.moved || []);
      const skipped = result.skipped || []; const failed = result.failed || [];
      const text = `一键整理完成：${label} ${done.length} 个人物${skipped.length ? `，跳过 ${skipped.length} 个` : ''}${failed.length ? `，失败 ${failed.length} 个` : ''}`;
      setStatus(text); toast(text, 3200);
    } catch (error) { setStatus(`一键整理失败：${error.message}`); toast(`一键整理失败：${error.message}`); }
    finally { clearSyncBusy(); }
  }
  async function ignoreFilteredPeople() {
    if (syncBusyBlock()) return;
    const maxMedia = personFaceFilter;
    if (!maxMedia) return;
    const targets = personRecords().filter(p => !personIgnored(p) && personInSource(p) && personMediaCount(p) < maxMedia);
    if (!targets.length) { setStatus('当前过滤范围内没有可忽略的候选'); return; }
    if (!window.confirm(`将忽略 ${targets.length} 个只出现在 ${maxMedia - 1} 张以内图片里的候选（可在“显示已忽略”中恢复），是否继续？`)) { setStatus('已取消忽略'); return; }
    try {
      const result = await readJson(await fetch('/api/person/ignore-low', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({maxMedia})}));
      if (result.db) db = {...db, ...result.db};
      render();
      setStatus(`已忽略 ${result.ignored || 0} 个低覆盖候选`);
    } catch (error) { setStatus(`忽略失败：${error.message}`); }
  }
  async function undoOrganization(operationId) {
    if (syncBusyBlock()) return;
    if (!window.confirm('撤销这次整理会把文件移回原位置；若原位置已有同名文件，该项会跳过。继续？')) return;
    setSyncBusy('正在撤销整理，把文件移回原位置…');
    try {
      const result = await readJson(await fetch('/api/organization/undo', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({operationId})}));
      if (result.db) db = {...db, ...result.db};
      const undone = (result.results || []).filter(item => item.status === 'undone').length;
      const skipped = (result.results || []).filter(item => item.status === 'skipped').length;
      const failed = (result.results || []).filter(item => item.status === 'failed').length;
      render();
      setStatus(`撤销完成：移回 ${undone} 项，跳过 ${skipped} 项，失败 ${failed} 项`);
      toast(`撤销完成：移回 ${undone} 项${skipped ? `，跳过 ${skipped} 项` : ''}${failed ? `，失败 ${failed} 项` : ''}`);
    } catch (error) { setStatus(`撤销失败：${error.message}`, 'error'); toast(`撤销失败：${error.message}`); }
    finally { clearSyncBusy(); }
  }
  function validateFileName(name, original) {
    const value = String(name || '').trim();
    if (!value) return '文件名不能为空';
    if (value === '.' || value === '..' || /[\\/:*?"<>|]/.test(value)) return '文件名包含 Windows 不允许的字符';
    if (value === original) return '文件名没有变化';
    return '';
  }
  async function renameAsset(asset) {
    const value = await askInput({ title: '重命名文件', desc: '只修改文件名，不会移动所在文件夹。', value: asset.fileName || '', confirmText: '保存' });
    if (value == null) return;
    const invalid = validateFileName(value, asset.fileName);
    if (invalid) { setStatus(invalid, 'error'); return; }
    const button = $('renameAsset'); if (button) button.disabled = true;
    try {
      const result = await requestFileOperation('/api/file/rename', {path: asset.path, name: value.trim()});
      const updated = result.asset || (db.assets || []).find(item => item.id === asset.id) || asset;
      setStatus(`已将文件重命名为“${updated.fileName || value.trim()}”`);
      showAsset(updated);
    } catch (error) { setStatus(`重命名失败：${error.message}`, 'error'); } finally { if (button) button.disabled = false; }
  }
  async function deleteAsset(asset) {
    const confirmed = await confirmAsk({ title: '确认删除', desc: `将把“${asset.fileName}”移入 Windows 回收站，并从当前索引和人脸识别记录中移除。`, confirmText: '删除' });
    if (!confirmed) return;
    const button = $('deleteAsset'); if (button) button.disabled = true;
    try {
      await requestFileOperation('/api/file/delete', {path: asset.path, mode: 'recycle'});
      $('selected').innerHTML = '<div class="hint">文件已移入回收站，并已从当前索引和人脸识别记录中移除。</div>';
      setStatus(`已将“${asset.fileName}”移入回收站`);
    } catch (error) { setStatus(`删除失败：${error.message}`, 'error'); if (button) button.disabled = false; }
  }
  async function copyAssetPath(asset) {
    try {
      await navigator.clipboard.writeText(asset.path);
      setStatus('文件路径已复制到剪贴板');
    } catch {
      await askInput({ title: '复制文件路径', desc: '剪贴板不可用，请手动选中下面的路径复制。', value: asset.path, confirmText: '关闭' });
    }
  }
  function showAsset(asset) {
    const raw = ['.cr2','.cr3','.nef','.arw','.dng','.raf','.rw2','.orf','.pef','.srw'].includes(String(asset.extension || '').toLowerCase());
    // 超大图（体积大或像素多）不直读原图，改用服务端解码缩放的兼容预览：
    // 12 MB / 5300×4000 这类 JPEG 直读时容易在快速切换中被打断，进而误报「预览不可用」。
    const bigImage = !raw && (Number(asset.size || 0) > 5 * 1024 * 1024 || (Number(asset.width || 0) * Number(asset.height || 0) > 12e6));
    const previewSrc = raw ? mediaUrl('thumbnail', asset) : bigImage ? thumbnailUrl(asset, 2560) : mediaUrl('media', asset);
    const preview = asset.type === 'video' ? `<video class="preview" controls autoplay src="${esc(mediaUrl('media', asset))}"></video>` : `<img class="preview" src="${esc(previewSrc)}" alt="${esc(asset.fileName)}" decoding="async">`;
    $('selected').innerHTML = `${preview}<strong>${esc(asset.fileName)}</strong><p class="sub file-meta">${esc(asset.path)}<br>${asset.size ? fmtSize(asset.size) : ''}${dimsText(asset) ? ` · ${dimsText(asset)}` : ''} · ${asset.type === 'video' ? '视频' : '图片'}<br>文件夹：${esc(asset.folder || '根目录')}</p><div class="detail-actions"><button id="openAsset" class="primary">打开文件</button><button id="openFolder" class="secondary">打开所在文件夹</button><button id="copyAssetPath" class="secondary">复制路径</button><button id="renameAsset" class="secondary">重命名</button><button id="deleteAsset" class="danger">移入回收站</button></div><p class="file-operation-hint">重命名会保留原文件夹；删除会调用 Windows 回收站，并同步移除分类结果。</p>`;
    if (asset.type !== 'video') wirePreviewImage($('selected').querySelector('img.preview'), asset, raw);
    else wirePreviewVideo($('selected').querySelector('video.preview'));
    $('openAsset').onclick = () => openAsset(asset.path); $('openFolder').onclick = () => openAsset(asset.path, true); $('copyAssetPath').onclick = () => copyAssetPath(asset); $('renameAsset').onclick = () => renameAsset(asset); $('deleteAsset').onclick = () => deleteAsset(asset);
  }
  const thumbnailUrl = (asset, width) => `/api/thumbnail?path=${pathQuery(asset.path)}&w=${width}`;
  // 预览失败逐级降级：同源重试一次 → 服务端 2560 预览 → 420 缩略图 → 才提示不可用。
  // 之前一次性报错，快速切换或大图传输中断时就会留下「预览不可用」的假失败。
  function wirePreviewImage(img, asset, raw) {
    if (!img) return;
    let stage = 0;
    img.addEventListener('error', () => {
      const current = img.getAttribute('src') || '';
      if (stage === 0) { stage = 1; img.src = `${current}${current.includes('?') ? '&' : '?'}retry=${Date.now()}`; return; }
      if (stage === 1 && !raw) { stage = 2; img.src = thumbnailUrl(asset, 2560); return; }
      if (stage === 2) { stage = 3; img.src = thumbnailUrl(asset, 420); return; }
      stage = 4;
      img.style.visibility = 'hidden';
      if (!img.nextElementSibling?.classList?.contains('preview-fallback')) img.insertAdjacentHTML('afterend', '<div class="error preview-fallback">预览不可用：这张图可能已损坏或格式不受支持，可点「打开文件」用系统程序查看。</div>');
    });
    img.addEventListener('load', () => {
      if (stage >= 2) setStatus('已用兼容预览显示这张图片，原图可点「打开文件」查看');
    });
  }
  // 视频预览音量：沿用上次调好的音量，不用每次从 100% 开始。
  let videoVolumeTimer = 0;
  function wirePreviewVideo(video) {
    if (!video) return;
    const saved = Number(settings.videoVolume);
    video.volume = Number.isFinite(saved) ? Math.min(1, Math.max(0, saved)) : 1;
    video.addEventListener('volumechange', () => {
      clearTimeout(videoVolumeTimer);
      // 拖动音量条会连续触发，等停手 300ms 再落盘，避免每次拖动都写一遍设置
      videoVolumeTimer = setTimeout(() => saveSettings({ videoVolume: video.volume }), 300);
    });
  }
  async function openAsset(filePath, folderOnly = false) { try { await readJson(await fetch('/api/open', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({path:filePath, folderOnly})})); } catch (error) { $('selected').insertAdjacentHTML('beforeend', `<div class="error">打开失败：${esc(error.message)}</div>`); } }
  function showBrowseFolderPreview(entry) {
    if (!entry) return;
    const name = entry.name || String(entry.path || '').split(/[\\/]/).filter(Boolean).pop() || '文件夹';
    const meta = [entry.path || '', entry.count ? `${entry.count} 项媒体` : '未索引到媒体', entry.size ? fmtSize(entry.size) : ''].filter(Boolean).join('<br>');
    $('selected').innerHTML = `<div class="folder-preview"><div class="folder-kind">文件夹</div><strong>${esc(name)}</strong><p class="sub file-meta">${esc(meta).replace(/&lt;br&gt;/g, '<br>')}</p><div class="detail-actions"><button id="browseFolderOpen" class="primary">进入文件夹</button><button id="browseFolderReveal" class="secondary">在资源管理器中显示</button></div><p class="file-operation-hint">双击卡片也可以直接进入。</p></div>`;
    const openBtn = $('browseFolderOpen'), revealBtn = $('browseFolderReveal');
    if (openBtn) openBtn.onclick = () => enterBrowseDir(entry.path);
    if (revealBtn) revealBtn.onclick = () => revealBrowseEntry(entry);
  }
  // 三栏宽度拖拽：左栏右缘、右栏左缘各一个热区，双击恢复默认
  document.querySelectorAll('.col-resizer').forEach(handle => {
    let dragging = false, startX = 0, startLeft = 0, startRight = 0;
    handle.addEventListener('pointerdown', event => {
      dragging = true; startX = event.clientX; startLeft = layoutLeft; startRight = layoutRight;
      handle.classList.add('dragging'); document.body.classList.add('col-resizing');
      try { handle.setPointerCapture(event.pointerId); } catch { /* 忽略 */ }
      event.preventDefault();
    });
    handle.addEventListener('pointermove', event => {
      if (!dragging) return;
      const dx = event.clientX - startX;
      if (handle.dataset.col === 'left') layoutLeft = clampColWidth(startLeft + dx, 190, 560, 258);
      else layoutRight = clampColWidth(startRight - dx, 240, 680, 320);
      applyLayoutWidths();
    });
    const settle = event => {
      if (!dragging) return;
      dragging = false; handle.classList.remove('dragging'); document.body.classList.remove('col-resizing');
      try { handle.releasePointerCapture(event.pointerId); } catch { /* 忽略 */ }
      saveSettings({ layoutLeft, layoutRight });
    };
    handle.addEventListener('pointerup', settle);
    handle.addEventListener('pointercancel', settle);
    handle.addEventListener('dblclick', () => { layoutLeft = 258; layoutRight = 320; applyLayoutWidths(); saveSettings({ layoutLeft, layoutRight }); });
  });
  window.addEventListener('resize', applyLayoutWidths);
  applyLayoutWidths();
  applyPanelCollapse();
  document.querySelectorAll('.fold-knob').forEach(knob => {
    const side = knob.dataset.fold;
    // 把手落在拖拽热区上，按下时不能把拖拽流程带起来。
    knob.addEventListener('pointerdown', event => event.stopPropagation());
    knob.addEventListener('dblclick', event => event.stopPropagation());
    knob.addEventListener('click', event => {
      event.preventDefault(); event.stopPropagation();
      setCollapse(side, !(side === 'left' ? collapseLeft : collapseRight));
    });
  });
  // 添加文件源：优先用主进程的 Windows 原生选择器（模态挂在主窗口上，不会被压到后面）。
  // 浏览器里调试或原生不可用时，退回服务端的 FolderPicker；右键「+」仍保留手动粘贴路径，方便 UNC/隐藏盘。
  async function pickFolderNative(title) {
    const bridge = window.shiguangDesktop;
    if (bridge && typeof bridge.pickFolder === 'function') {
      const picked = await bridge.pickFolder({ title: title || '选择要扫描的图片或视频文件夹' });
      return picked && picked.path ? { path: picked.path, reason: picked.reason || 'selected' } : { path: null, reason: (picked && picked.reason) || 'cancelled', error: picked && picked.error };
    }
    return readJson(await fetch('/api/select-folder', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ purpose: 'scan' }) }));
  }
  const addSourceByPicker = async () => {
    setStatus('请选择要扫描的文件夹…');
    try {
      const picked = await pickFolderNative('选择要扫描的图片或视频文件夹');
      if (!picked || !picked.path) {
        setStatus(picked && picked.reason === 'cancelled' ? '已取消选择文件夹' : `没有拿到文件夹路径${picked && picked.error ? `：${picked.error}` : '，可右键“+”手动粘贴路径'}`, picked && picked.reason === 'cancelled' ? undefined : 'error');
        return;
      }
      await scan(picked.path);
    } catch (error) {
      setStatus(`选择文件夹失败：${error.message}`, 'error');
    }
  };
  const addSourceByPath = async () => {
    const value = await askInput({
      title: '按路径添加文件源',
      desc: '粘贴文件夹绝对路径，本地盘、网络映射盘（如 \\NAS\图片）都可以。',
      placeholder: '例如 D:\\图片',
      confirmText: '开始扫描',
    });
    if (!value || !value.trim()) return;
    await scan(value.trim().replace(/^["'\s]+|["'\s]+$/g, ''));
  };
  $('browseSidebar').onclick = addSourceByPicker;
  $('browseSidebar').oncontextmenu = (event) => { event.preventDefault(); addSourceByPath(); };
  $('chooseOrganizeRoot').onclick = async () => { const initialSource = activeSourceObj() || (db.sources || []).at(-1); const initialPath = initialSource?.path || ''; try { const result = await readJson(await fetch('/api/select-folder', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({purpose:'organize', initialPath})})); if (result.path) { organizationDialogState.targetRoot = result.path; organizationDialogState.preview = null; organizationDialogState.reuseExisting = []; $('organizeRoot').querySelector('span').textContent = result.path; $('organizePreview').textContent = ''; $('confirmOrganization').disabled = false; } else { $('organizePreview').textContent = '已取消选择目录。'; } } catch (error) { $('organizePreview').textContent = `选择目录失败：${error.message}`; } };
  $('previewOrganization').onclick = previewOrganization;
  $('confirmOrganization').onclick = executeOrganizationFromDialog;
  $('createCategoryFolder').onclick = createCategoryFolder;
  document.querySelectorAll('[data-close-organize]').forEach(button => button.onclick = () => $('organizeDialog').close());
  $('organizeDialog').addEventListener('close', () => { organizationDialogState = null; });
  document.querySelectorAll('[data-close-organize-all]').forEach(button => button.onclick = () => $('organizeAllDialog').close());
  $('chooseOrganizeAllRoot').onclick = async () => { const picked = await pickOrganizeAllRoot(); if (picked) await loadOrganizeAllPreview(); };
  $('confirmOrganizeAll').onclick = confirmOrganizeAll;
  $('organizeAllDialog').addEventListener('change', event => { if (event.target.matches('input[name="organizeAllMode"]')) organizeAllState.mode = event.target.value; });
  $('organizeAllHelpBtn').onclick = () => { const h = $('organizeAllHelp'); h.style.display = h.style.display === 'none' ? '' : 'none'; };
  /* ===== 浏览区文件管理：右键菜单、快捷键、新建文件夹 ===== */
  let driveTypes = null;
  // 预热盘符类型（网络盘判断要用），避免第一次删除/复制时卡在等这个接口。
  fetch(`/api/drives?ts=${Date.now()}`).then(res => res.ok ? res.json() : null).then(value => { if (value) driveTypes = value; }).catch(() => {});
  async function driveTypeOfPath(target) {
    if (!driveTypes) { try { const res = await fetch(`/api/drives?ts=${Date.now()}`); driveTypes = res.ok ? await res.json() : {}; } catch { driveTypes = {}; } }
    const match = /^([A-Za-z]):/.exec(String(target || ''));
    if (!match) return 4;
    const letter = String(match[1]).toUpperCase();
    // 接口的键是“C:”这种带冒号的写法，这里同时兼容两种。
    return Number(driveTypes[letter] ?? driveTypes[`${letter}:`] ?? 3);
  }
  function browseEntryById(entryId) {
    if (!entryId) return null;
    const index = buildDirIndex();
    return browseEntries(index).find(entry => entry.id === entryId) || browseAllEntries(index).find(entry => entry.id === entryId) || null;
  }
  async function postJson(endpoint, payload) {
    return readJson(await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }));
  }
  function openBrowseEntry(entry) {
    if (!entry) return;
    if (entry.kind === 'folder') { enterBrowseDir(entry.path); return; }
    showAsset(entry.asset);
    openAsset(entry.asset.path);
  }
  async function revealBrowseEntry(entry) {
    try {
      if (entry && entry.kind === 'file') await postJson('/api/reveal', { path: entry.asset.path });
      else await postJson('/api/reveal', { sourceId: browseSourceId(), path: entry ? entry.path : browsePath });
      toast('已在资源管理器中定位');
    } catch (error) { setStatus(`定位失败：${error.message}`, 'error'); toast(`定位失败：${error.message}`); }
  }
  async function renameBrowseEntry(entry) {
    if (!entry) return;
    const isFolder = entry.kind === 'folder';
    const original = isFolder ? entry.name : entry.asset.fileName;
    const value = await askInput({
      title: isFolder ? '重命名文件夹' : '重命名文件',
      desc: isFolder ? '会同时修改磁盘上的真实文件夹名，这个目录下的文件会一起更新索引。' : '只修改文件名，不会移动所在文件夹。',
      value: original,
      confirmText: '保存',
    });
    if (value == null) return;
    const trimmed = String(value).trim();
    if (!trimmed || trimmed === original) return;
    try {
      if (isFolder) {
        await requestFileOperation('/api/folder/rename', { sourceId: entry.sourceId || browseSourceId(), path: entry.path, newName: trimmed });
        setStatus(`已将文件夹重命名为“${trimmed}”`);
        toast(`已重命名文件夹：“${trimmed}”`);
      } else {
        const dot = original.lastIndexOf('.');
        const nextName = dot > 0 && !/\.[^.]+$/.test(trimmed) ? `${trimmed}${original.slice(dot)}` : trimmed;
        await requestFileOperation('/api/file/rename', { path: entry.asset.path, name: nextName });
        setStatus(`已将文件重命名为“${nextName}”`);
        toast(`已重命名文件：“${nextName}”`);
      }
      browseSel.delete(entry.id); browseAnchor = null; invalidateBrowseCaches(); render();
    } catch (error) { setStatus(`重命名失败：${error.message}`, 'error'); }
  }
  async function deleteBrowseEntries(entries) {
    if (syncBusyBlock()) return;
    const list = (entries || []).filter(Boolean);
    if (!list.length) return;
    const folders = list.filter(entry => entry.kind === 'folder');
    const files = list.filter(entry => entry.kind === 'file');
    const driveType = await driveTypeOfPath(list[0].abs);
    const network = driveType === 4;
    const summary = [folders.length ? `${folders.length} 个文件夹` : '', files.length ? `${files.length} 个文件` : ''].filter(Boolean).join('、');
    const caveat = network
      ? '这个位置是网络盘，没有 Windows 回收站，删除后无法恢复。'
      : '会移入 Windows 回收站，并从当前索引和人脸识别记录中移除。';
    const permanent = network;
    const runningRecog = !!(currentJob || personBusy);
    const confirmed = await confirmAsk({
      title: permanent ? '确认永久删除' : '确认删除',
      desc: `将删除 ${summary}。${caveat}${runningRecog ? '当前有识别任务在运行，删除会先停止该任务。' : ''}`,
      confirmText: permanent ? '永久删除' : '删除',
    });
    if (!confirmed) { setStatus('已取消删除'); return; }
    const total = list.length;
    setSyncBusy(`正在删除 0/${total}…`);
    let done = 0, stoppedTotal = 0, goneTotal = 0, hiddenTotal = 0; const errors = [];
    try {
      for (const entry of list) {
        try {
          const result = entry.kind === 'folder'
            ? await requestFileOperation('/api/folder/delete', { sourceId: entry.sourceId || browseSourceId(), path: entry.path })
            : await requestFileOperation('/api/file/delete', { path: entry.asset.path, mode: 'recycle' });
          stoppedTotal += Number(result?.stoppedJobs || 0);
          if (result?.alreadyGone) goneTotal += 1;
          if (result?.hiddenAs) hiddenTotal += 1;
          done += 1;
        } catch (error) { errors.push(`${entry.name}：${error.message}`); }
        setProgress(total ? done / total * 100 : 0);
        setStatus(`正在删除 ${done}/${total}…`);
      }
      // 删掉的是当前所在目录（或其祖先）时回到父目录，避免浏览区停在已删除的位置。
      if (done) {
        for (const folder of list.filter(item => item.kind === 'folder' && item.path && item.path !== '.')) {
          const rel = folder.path;
          if (browsePath === rel || browsePath.startsWith(`${rel}\\`)) {
            browsePath = rel.includes('\\') ? rel.slice(0, rel.lastIndexOf('\\')) : '.';
          }
          for (const key of [...browseOpen]) if (key === rel || key.startsWith(`${rel}\\`)) browseOpen.delete(key);
        }
      }
      browseSel.clear(); browseAnchor = null; invalidateBrowseCaches(); render();
      const deleteSummary = errors.length
        ? `${done ? `已删除 ${done} 项，` : ''}${errors.length} 项失败：${errors[0]}`
        : `已删除 ${done} 项${goneTotal ? '（磁盘上已不存在，已清理索引）' : ''}${hiddenTotal ? `（${hiddenTotal} 个目录 NAS 未真正删除，已改名为隐藏目录）` : ''}${stoppedTotal ? '，已停止正在进行的识别' : ''}`;
      setStatus(`已删除 ${done} 项${errors.length ? `，${errors.length} 项失败：${errors[0]}` : ''}`, errors.length ? 'error' : 'ok');
      toast(deleteSummary, errors.length ? 4000 : 1800);
    } finally {
      clearSyncBusy();
    }
  }
  async function createFolderHere() {
    const where = browsePath === '.' ? '根目录' : browsePath;
    const name = await askInput({ title: '新建文件夹', desc: `在“${where}”下创建。当前选中的项目会一起移进去。`, value: '', confirmText: '创建' });
    if (name == null) return;
    const trimmed = String(name).trim();
    if (!trimmed) return;
    try {
      const result = await postJson('/api/folder/create', { sourceId: browseSourceId(), path: browsePath, name: trimmed });
      const picked = browseSelectedEntries();
      if (picked.length) await transferBrowseEntries(picked, result.relativePath, 'move');
      browseSel.clear(); browseAnchor = null;
      setStatus(`已创建文件夹“${trimmed}”${picked.length ? `，并移入 ${picked.length} 项` : ''}`);
      toast(`已创建文件夹“${trimmed}”${picked.length ? `，移入 ${picked.length} 项` : ''}`);
      invalidateBrowseCaches(); render();
    } catch (error) { setStatus(`新建文件夹失败：${error.message}`, 'error'); }
  }
  function placeMenu(menu, x, y) {
    menu.classList.add('show');
    menu.style.left = '0px'; menu.style.top = '0px';
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(6, Math.min(x, window.innerWidth - rect.width - 8))}px`;
    menu.style.top = `${Math.max(6, Math.min(y, window.innerHeight - rect.height - 8))}px`;
  }
  function menuBox() {
    let menu = $('browseMenu');
    if (!menu) {
      menu = document.createElement('div');
      menu.id = 'browseMenu';
      menu.className = 'bmenu';
      document.body.appendChild(menu);
    }
    return menu;
  }
  function showBrowseMenu(x, y, entry) {
    const menu = menuBox();
    const count = browseSel.size;
    const hasClip = !!(clipboard && clipboard.items.length);
    const items = entry
      ? [
          '<button type="button" data-bmenu="open">打开</button>',
          '<button type="button" data-bmenu="reveal">在资源管理器中显示</button>',
          '<button type="button" data-bmenu="newfolder">在此新建文件夹</button>',
          '<div class="sep"></div>',
          `<button type="button" data-bmenu="rename" ${count === 1 ? '' : 'disabled'}>重命名</button>`,
          '<button type="button" data-bmenu="move">移动到…</button>',
          '<button type="button" data-bmenu="copy">复制到…</button>',
          '<div class="sep"></div>',
          `<button type="button" class="danger" data-bmenu="delete">删除${count > 1 ? `（${count} 项）` : ''}</button>`,
        ]
      : [
          `<button type="button" data-bmenu="paste" ${hasClip ? '' : 'disabled'}>粘贴到此处（Ctrl+V）${hasClip ? ` · ${clipboard.items.length} 项` : ''}</button>`,
          count ? `<button type="button" data-bmenu="movehere">将已选 ${count} 项移动到此</button>` : '',
          count ? `<button type="button" data-bmenu="copyhere">将已选 ${count} 项复制到此</button>` : '',
          '<div class="sep"></div>',
          `<button type="button" data-bmenu="newfolder" ${browseSourceObj() ? '' : 'disabled'}>新建文件夹</button>`,
          '<button type="button" data-bmenu="selectall">全选（Ctrl+A）</button>',
          '<div class="sep"></div>',
          '<button type="button" data-bmenu="refresh">刷新（F5）</button>',
        ];
    menu.innerHTML = items.join('');
    menu.dataset.entry = entry ? entry.id : '';
    menu.dataset.tree = '';
    placeMenu(menu, x, y);
  }
  function showTreeMenu(x, y, rel) {
    const menu = menuBox();
    const node = buildDirIndex().map.get(rel);
    const name = node ? node.name : rel;
    const hasClip = !!(clipboard && clipboard.items.length);
    menu.innerHTML = [
      `<button type="button" data-tmenu="enter">打开「${esc(name)}」</button>`,
      rel !== '.' ? '<button type="button" data-tmenu="rename">重命名文件夹</button>' : '',
      rel !== '.' ? '<button type="button" class="danger" data-tmenu="delete">删除文件夹</button>' : '',
      `<button type="button" data-tmenu="newfolder" ${browseSourceObj() ? '' : 'disabled'}>在此新建文件夹</button>`,
      '<div class="sep"></div>',
      `<button type="button" data-tmenu="paste" ${hasClip ? '' : 'disabled'}>粘贴到此文件夹${hasClip ? ` · ${clipboard.items.length} 项` : ''}</button>`,
      rel !== '.' ? '<button type="button" data-tmenu="reveal">在资源管理器中显示</button>' : '',
      '<button type="button" data-tmenu="refresh">刷新</button>',
    ].join('');
    menu.dataset.entry = '';
    menu.dataset.tree = rel;
    placeMenu(menu, x, y);
  }
  // 人物详情里的照片右键菜单：这里只做图片本身能做的事，加上"排除误识别"。
  function showPersonMenu(x, y, assetId) {
    const menu = menuBox();
    const person = activePersonObj();
    const count = [...personSel].filter((key) => key.startsWith('a:')).length;
    const name = person?.name || '该人物';
    menu.innerHTML = [
      '<button type="button" data-pmenu="open">打开</button>',
      '<button type="button" data-pmenu="reveal">在资源管理器中显示</button>',
      `<button type="button" data-pmenu="rename" ${count === 1 ? '' : 'disabled'}>重命名</button>`,
      '<button type="button" data-pmenu="move">移动到…</button>',
      '<button type="button" data-pmenu="copy">复制到…</button>',
      '<div class="sep"></div>',
      `<button type="button" class="danger" data-pmenu="delete">删除${count > 1 ? `（${count} 项）` : ''}</button>`,
      `<button type="button" class="danger" data-pmenu="exclude">从「${esc(name)}」中排除${count > 1 ? `（${count} 张）` : ''}</button>`,
      `<div class="sep"></div>`,
      '<button type="button" data-pmenu="selall">全选（Ctrl+A）</button>',
    ].join('');
    menu.dataset.entry = '';
    menu.dataset.tree = '';
    menu.dataset.person = person?.id || '';
    menu.dataset.asset = assetId || '';
    placeMenu(menu, x, y);
  }
  // 人脸识别 · 人物详情「所在文件夹」条目右键：只看媒体 / 显示 / 重命名 / 移动 / 复制 / 删除 / 排除此文件夹。
  function showPersonFolderMenu(x, y, key) {
    const menu = menuBox();
    const count = [...personSel].filter((k) => k.startsWith('d:')).length;
    menu.innerHTML = [
      '<button type="button" data-pmenu="dopen">打开文件夹</button>',
      '<button type="button" data-pmenu="dreveal">在资源管理器中显示</button>',
      `<button type="button" data-pmenu="drename" ${count === 1 ? '' : 'disabled'}>重命名</button>`,
      '<button type="button" data-pmenu="dmove">移动到…</button>',
      '<button type="button" data-pmenu="dcopy">复制到…</button>',
      '<div class="sep"></div>',
      `<button type="button" class="danger" data-pmenu="ddelete">删除${count > 1 ? `（${count} 项）` : ''}</button>`,
      `<button type="button" class="danger" data-pmenu="dexclude">排除此文件夹${count > 1 ? `（${count} 个）` : ''}</button>`,
      `<div class="sep"></div>`,
      '<button type="button" data-pmenu="selall">全选（Ctrl+A）</button>',
    ].join('');
    menu.dataset.dfolder = key || '';
    placeMenu(menu, x, y);
  }
  // 人物列表卡片右键菜单：重命名 / 重新识别 / 撤销命名 / 忽略恢复 / 导出到文件夹。
  function showPersonGroupMenu(x, y, personId) {
    const menu = menuBox();
    const person = personRecords().find(item => item.id === personId);
    if (!person) return;
    if (person.partial) {
      menu.innerHTML = '<div class="mnote">识别中，完成后才能命名 / 忽略 / 导出</div>';
      menu.dataset.entry = ''; menu.dataset.tree = ''; menu.dataset.person = person.id; menu.dataset.asset = '';
      placeMenu(menu, x, y);
      return;
    }
    const ignored = personIgnored(person);
    const anchor = personIsAnchor(person);
    menu.innerHTML = [
      '<button type="button" data-gmenu="rename">重命名</button>',
      '<button type="button" data-gmenu="recluster">重新识别</button>',
      anchor ? '<button type="button" data-gmenu="unanchor">撤销命名</button>' : '',
      '<div class="sep"></div>',
      `<button type="button" class="${ignored ? '' : 'danger'}" data-gmenu="toggleIgnore">${ignored ? '恢复识别' : '忽略识别'}</button>`,
      '<div class="sep"></div>',
      '<button type="button" data-gmenu="export">导出到文件夹</button>',
    ].join('');
    menu.dataset.entry = '';
    menu.dataset.tree = '';
    menu.dataset.person = person.id;
    menu.dataset.asset = '';
    placeMenu(menu, x, y);
  }
  async function excludePersonAssets(personId, assetIds) {
    if (syncBusyBlock()) return;
    const ids = [...new Set(assetIds.filter(Boolean))];
    if (!personId || !ids.length) return;
    const person = (db.people || []).find((item) => item.id === personId);
    const name = person?.name || '该人物';
    if (!confirm(`将 ${personMediaUnit(ids.length)} 从「${name}」中排除？\n\n文件不会被删除，只是不再算作这个人物；重新识别也不会再聚回来。`)) return;
    try {
      const result = await postJson('/api/person/assets/exclude', { personId, assetIds: ids });
      db = { ...db, ...result };
      personSel.clear(); personAnchor = null;
      const stillThere = (db.people || []).some((item) => item.id === personId);
      if (!stillThere) { activePerson = null; personDetail = false; setView('people'); }
      render();
      toast(result.removedPerson ? `「${name}」的${personMediaWord()}都是误识别，该分组已排除` : `已从「${name}」排除 ${personMediaUnit(result.removedAssets)}`);
    } catch (error) {
      toast(`排除失败：${error.message}`);
      setStatus(`排除失败：${error.message}`, 'error');
    }
  }
  async function excludePersonFolder(key) {
    if (syncBusyBlock()) return;
    const cut = String(key || '').indexOf('|');
    if (cut < 0) return;
    const sourceId = key.slice(0, cut);
    const folder = key.slice(cut + 1) || '.';
    const person = activePersonObj();
    if (!person) return;
    const name = person.name || '该人物';
    const folderLabel = folder === '.' ? '文件源根目录' : folderTailOf(folder);
    if (!confirm(`将把「${name}」在「${folderLabel}」下的命中素材从分组中排除？\n\n文件不会被删除，只是不再算作这个人物；重新识别也不会再聚回来。`)) return;
    try {
      const result = await postJson('/api/person/folders/exclude', { personId: person.id, folder, sourceId });
      db = { ...db, ...result };
      personSel.clear(); personAnchor = null;
      const stillThere = (db.people || []).some((item) => item.id === person.id);
      if (!stillThere) { activePerson = null; activeFolder = null; personDetail = false; setView('people'); }
      await loadPersonFolders();
      render();
      toast(result.removedPerson ? `「${name}」的素材都是误识别，该分组已排除` : `已将「${folderLabel}」从「${name}」排除`);
    } catch (error) {
      toast(`排除失败：${error.message}`);
      setStatus(`排除失败：${error.message}`, 'error');
    }
  }
  // 批量排除多个文件夹：只弹一次确认，再逐个提交后端，最后统一刷新。
  async function excludePersonFolders(keys) {
    if (syncBusyBlock()) return;
    const person = activePersonObj();
    if (!person || !keys.length) return;
    const name = person.name || '该人物';
    const folderLabels = keys.map((key) => { const folder = key.slice(key.indexOf('|') + 1) || '.'; return folder === '.' ? '文件源根目录' : folderTailOf(folder); });
    const preview = folderLabels.slice(0, 8).join('、') + (folderLabels.length > 8 ? ' 等' : '');
    if (!confirm(`将把「${name}」在这 ${keys.length} 个文件夹下的命中素材从分组中排除？\n\n${preview}\n\n文件不会被删除，只是不再算作这个人物；重新识别也不会再聚回来。`)) { setStatus('已取消排除'); return; }
    let removed = 0, removedPerson = false, failed = 0;
    for (const key of keys) {
      const cut = String(key || '').indexOf('|');
      if (cut < 0) continue;
      const sourceId = key.slice(0, cut);
      const folder = key.slice(cut + 1) || '.';
      try {
        const result = await postJson('/api/person/folders/exclude', { personId: person.id, folder, sourceId });
        db = { ...db, ...result };
        removed += Number(result.removedAssets || 0);
        if (result.removedPerson) removedPerson = true;
      } catch (error) { failed += 1; toast(`排除失败：${error.message}`); }
    }
    personSel.clear(); personAnchor = null;
    const stillThere = (db.people || []).some((item) => item.id === person.id);
    if (!stillThere) { activePerson = null; activeFolder = null; personDetail = false; setView('people'); }
    await loadPersonFolders();
    render();
    toast(removedPerson ? `「${name}」的素材都是误识别，该分组已排除` : `已从「${name}」排除 ${removed} 个素材${failed ? `，${failed} 个失败` : ''}`);
  }
  function treeEntryOf(rel) {
    const source = browseSourceObj();
    if (!source || !rel) return null;
    const abs = absBrowsePath(rel);
    const node = buildDirIndex().map.get(rel);
    // 磁盘上存在但还没索引到媒体的目录（树里显示“空”）也要能重命名/删除/定位。
    if (!node) return { kind: 'folder', id: `d:${rel}`, path: rel, abs, name: baseOf(rel), count: 0, ghost: true };
    return { kind: 'folder', id: `d:${rel}`, path: rel, abs, name: node.name, count: node.count };
  }
  function hideBrowseMenu() {
    const menu = $('browseMenu');
    if (menu) menu.classList.remove('show');
  }
  document.addEventListener('click', async event => {
    const menu = $('browseMenu');
    if (!menu || !menu.classList.contains('show')) return;
    const button = event.target.closest('[data-bmenu]');
    if (!button) {
      // 树菜单用的是 data-tmenu，交给下一个处理器；点菜单外才关闭。
      if (!menu.contains(event.target)) hideBrowseMenu();
      return;
    }
    if (!menu.contains(button) || button.disabled) { hideBrowseMenu(); return; }
    event.preventDefault(); event.stopPropagation();
    const entry = menu.dataset.entry ? browseEntryById(menu.dataset.entry) : null;
    const picked = browseSelectedEntries();
    const action = button.dataset.bmenu;
    hideBrowseMenu();
    if (action === 'open' && entry) openBrowseEntry(entry);
    else if (action === 'reveal') revealBrowseEntry(entry);
    else if (action === 'newfolder') createFolderHere();
    else if (action === 'rename') renameBrowseEntry(entry || (picked.length === 1 ? picked[0] : null));
    else if (action === 'delete') deleteBrowseEntries(picked.length ? picked : (entry ? [entry] : []));
    else if (action === 'move' || action === 'copy') { if (entry && !picked.length) { browseSel.add(entry.id); updateBrowseSelection(); } openBrowseTransfer(action === 'move' ? 'move' : 'copy'); }
    else if (action === 'paste') pasteClipboard(browsePath);
    else if (action === 'movehere') transferBrowseEntries(picked, browsePath, 'move', {});
    else if (action === 'copyhere') transferBrowseEntries(picked, browsePath, 'copy', {});
    else if (action === 'selectall') { for (const item of browseVisibleEntries(buildDirIndex())) browseSel.add(item.id); updateBrowseSelection(); }
    else if (action === 'refresh') { refreshIndex(activeSource); }
  });
  document.addEventListener('click', async event => {
    const menu = $('browseMenu');
    if (!menu || !menu.classList.contains('show')) return;
    const button = event.target.closest('[data-tmenu]');
    if (!button || !menu.contains(button) || button.disabled) return;
    event.preventDefault(); event.stopPropagation();
    const rel = menu.dataset.tree || '.';
    const action = button.dataset.tmenu;
    hideBrowseMenu();
    if (action === 'enter') enterBrowseDir(rel);
    else if (action === 'rename') { const entry = treeEntryOf(rel); if (entry) renameBrowseEntry(entry); }
    else if (action === 'delete') { const entry = treeEntryOf(rel); if (entry) deleteBrowseEntries([entry]); }
    else if (action === 'newfolder') { enterBrowseDir(rel); setTimeout(() => createFolderHere(), 80); }
    else if (action === 'paste') pasteClipboard(rel);
    else if (action === 'reveal') { try { await postJson('/api/reveal', { sourceId: browseSourceId(), path: rel }); toast('已在资源管理器中定位'); } catch (error) { setStatus(`定位失败：${error.message}`, 'error'); toast(`定位失败：${error.message}`); } }
    else if (action === 'refresh') refreshIndex(activeSource);
  });
  document.addEventListener('click', async event => {
    const menu = $('browseMenu');
    if (!menu || !menu.classList.contains('show')) return;
    const gbtn = event.target.closest('[data-gmenu]');
    if (gbtn && menu.contains(gbtn) && !gbtn.disabled) {
      event.preventDefault(); event.stopPropagation();
      const gpid = menu.dataset.person;
      const gaction = gbtn.dataset.gmenu;
      hideBrowseMenu();
      if (gaction === 'rename') await renamePersonById(gpid);
      else if (gaction === 'recluster') await reclusterPerson(gpid);
      else if (gaction === 'unanchor') await unanchorPersonById(gpid);
      else if (gaction === 'toggleIgnore') await toggleIgnorePerson(gpid);
      else if (gaction === 'export') await openPersonDetail(gpid).then(() => openTransfer('photos'));
      return;
    }
    const button = event.target.closest('[data-pmenu]');
    if (!button || !menu.contains(button) || button.disabled) return;
    event.preventDefault(); event.stopPropagation();
    const action = button.dataset.pmenu;
    const personId = menu.dataset.person;
    const assetId = menu.dataset.asset;
    const folderKey = menu.dataset.dfolder;
    const picked = [...personSel].filter((key) => key.startsWith('a:')).map((key) => key.slice(2));
    const entries = detailSelectedItems();
    const folderEntries = entries.filter((e) => e.kind === 'folder');
    hideBrowseMenu();
    if (action === 'open') { const asset = assetById(assetId); if (asset) openAsset(asset.path); }
    else if (action === 'reveal') { const asset = assetById(assetId); if (asset?.path) { postJson('/api/reveal', { path: asset.path }).then(() => toast('已在资源管理器中定位')).catch((error) => toast(`定位失败：${error.message}`)); } }
    else if (action === 'rename') { const entry = entries.find(e => e.kind === 'file'); if (entry) renameBrowseEntry(entry); }
    else if (action === 'move') openDetailTransfer('move');
    else if (action === 'copy') openDetailTransfer('copy');
    else if (action === 'delete') { if (entries.length) { await deleteBrowseEntries(entries); personSel.clear(); personAnchor = null; updatePersonSelection(); } }
    else if (action === 'exclude') excludePersonAssets(personId, picked.length ? picked : [assetId]);
    else if (action === 'dopen') { if (folderKey) openPersonFolderFolder(folderKey); }
    else if (action === 'dreveal') { const entry = folderEntries[0]; if (entry?.abs) postJson('/api/reveal', { path: entry.abs }).then(() => toast('已在资源管理器中定位')).catch((error) => toast(`定位失败：${error.message}`)); }
    else if (action === 'drename') { const entry = folderEntries[0]; if (entry) renameBrowseEntry(entry); }
    else if (action === 'dmove') openDetailTransfer('move');
    else if (action === 'dcopy') openDetailTransfer('copy');
    else if (action === 'ddelete') { if (folderEntries.length) { await deleteBrowseEntries(folderEntries); personSel.clear(); personAnchor = null; updatePersonSelection(); } }
    else if (action === 'dexclude') { const keys = [...personSel].filter(k => k.startsWith('d:')).map(k => k.slice(2)); if (keys.length === 1) await excludePersonFolder(keys[0]); else await excludePersonFolders(keys); }
    else if (action === 'selall') {
      if (personDetailTab === 'folders' && !detailFolder) { for (const node of document.querySelectorAll('#content [data-dfentry]')) personSel.add(`d:${node.dataset.dfentry}`); }
      else { for (const node of document.querySelectorAll('#content [data-dpentry]')) personSel.add(`a:${node.dataset.dpentry}`); }
      updatePersonSelection();
    }
  });
  document.addEventListener('contextmenu', event => {
    if (view === 'people' && !personDetail) {
      const el = event.target.closest('[data-person]');
      if (!el || event.target.closest('input, textarea, select, dialog')) return;
      event.preventDefault();
      showPersonGroupMenu(event.clientX, event.clientY, el.dataset.person);
      return;
    }
    if (view === 'people' && personDetail) {
      const dp = event.target.closest('[data-dpentry]');
      if (dp) {
        const assetId = dp.dataset.dpentry;
        event.preventDefault();
        if (!personSel.has(`a:${assetId}`)) personSel.add(`a:${assetId}`);
        updatePersonSelection();
        showPersonMenu(event.clientX, event.clientY, assetId);
        return;
      }
      const df = event.target.closest('[data-dfentry]');
      if (!df || event.target.closest('input, textarea, select, dialog')) return;
      const key = df.dataset.dfentry;
      event.preventDefault();
      if (!personSel.has(`d:${key}`)) personSel.add(`d:${key}`);
      updatePersonSelection();
      showPersonFolderMenu(event.clientX, event.clientY, key);
      return;
    }
    if (view === 'smart') {
      const cell = event.target.closest('[data-smart-id]');
      if (!cell || event.target.closest('input, textarea, select, dialog')) return;
      event.preventDefault();
      const id = cell.dataset.smartId;
      if (!browseSel.has(id)) { browseSel.add(id); browseAnchor = id; }
      updateBrowseSelection();
      showSmartMenu(event.clientX, event.clientY, id);
      return;
    }
    if (view !== 'browse') return;
    if (event.target.closest('input, textarea, select, dialog')) return;
    const inContent = event.target.closest('#content');
    const inTree = event.target.closest('#browseTree');
    if (!inContent && !inTree) return;
    const cell = event.target.closest('[data-bentry]');
    if (cell) {
      const entry = browseEntryById(cell.dataset.bentry);
      if (!entry) return;
      event.preventDefault();
      if (!browseSel.has(entry.id)) browseSel.add(entry.id);
      updateBrowseSelection();
      showBrowseMenu(event.clientX, event.clientY, entry);
      return;
    }
    if (inTree) {
      const treeNode = event.target.closest('[data-tree-path]');
      if (treeNode) {
        event.preventDefault();
        const rel = treeNode.dataset.treePath;
        if (browsePath !== rel) { browseSel.clear(); }
        showTreeMenu(event.clientX, event.clientY, rel);
        return;
      }
    }
    if (!inContent) return;
    event.preventDefault();
    showBrowseMenu(event.clientX, event.clientY, null);
  });
  document.addEventListener('keydown', async event => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && (event.key === '[' || event.key === ']') && !(event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable="true"]'))) {
      event.preventDefault();
      const left = event.key === '[';
      setCollapse(left ? 'left' : 'right', !(left ? collapseLeft : collapseRight));
      return;
    }    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f' && (view === 'browse' || view === 'people')) {
      event.preventDefault();
      if (!toolsOpen && !document.querySelector('dialog[open]')) { toolsOpen = true; saveSettings({ toolsOpen }); renderContext(); if (view === 'browse') renderBrowse(); else if (!personDetail) renderPeople(); }
      setTimeout(() => { const input = document.getElementById(view === 'browse' ? 'browseSearch' : 'personSearch'); if (input) { input.focus(); input.select(); } }, 30);
      return;
    }
    if (event.target.id === 'browseSearch' && event.key === 'Escape') { event.preventDefault(); searchQuery = ''; event.target.value = ''; renderContext(); renderBrowse(); return; }
    if (event.target.id === 'personSearch' && event.key === 'Escape') { event.preventDefault(); personQuery = ''; event.target.value = ''; renderContext(); renderPeople(); return; }
    if (view === 'people' && event.key === 'Escape' && (personSelectMode || selectedMergePeople.size)) { personSelectMode = false; selectedMergePeople.clear(); render(); return; }
    if (view === 'people' && personDetail && event.key === 'Escape' && personSel.size) { personSel.clear(); personAnchor = null; updatePersonSelection(); return; }
    if (view === 'smart' && event.key === 'Escape' && browseSel.size) { browseSel.clear(); browseAnchor = null; updateBrowseSelection(); return; }
    if (event.key === 'Escape' && view === 'smart' && smartCategory) { event.preventDefault(); if (gPos > 0) goBack(); else { smartCategory = null; browseSel.clear(); browseAnchor = null; render(); } return; }
    // Ctrl+A 全选当前视图里的文件（而不是整页文字），各视图各自取可见条目。
    const typingInField = event.target instanceof Element && Boolean(event.target.closest('input, textarea, select, [contenteditable="true"]'));
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'a' && !typingInField && !document.querySelector('dialog[open]')) {
      if (view === 'browse') {
        event.preventDefault();
        for (const entry of browseVisibleEntries(buildDirIndex())) browseSel.add(entry.id);
        updateBrowseSelection();
        return;
      }
      if (view === 'smart' && smartCategory) {
        event.preventDefault();
        for (const entry of smartCategoryEntries()) browseSel.add(entry.id);
        updateBrowseSelection();
        return;
      }
      if (view === 'people' && personDetail) {
        event.preventDefault();
        document.querySelectorAll('#content [data-dpentry]').forEach(node => { if (node.dataset.dpentry) personSel.add(`a:${node.dataset.dpentry}`); });
        updatePersonSelection();
        renderPersonSelbar();
        return;
      }
      if (view === 'people') {
        event.preventDefault();
        personSelectMode = true;
        document.querySelectorAll('#content [data-person] .selectMergePerson').forEach(box => { if (box.dataset.person) selectedMergePeople.add(box.dataset.person); });
        render();
        return;
      }
    }
    if (document.querySelector('dialog[open]')) return;
    if (typingInField) return;

    // 全局导航：前进后退在所有视图都生效。
    if (event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) { event.preventDefault(); goNav(event.key === 'ArrowLeft' ? -1 : 1); return; }

    // 浏览专属快捷键：撤销整理、返回上级目录。
    if (view === 'browse') {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        const lastMove = [...(db.organizationMoves || [])].reverse().find(item => item.kind === 'browse-move' && item.status === 'completed');
        if (!lastMove) return;
        event.preventDefault();
        browseSel.clear();
        undoOrganization(lastMove.id);
        return;
      }
      if (event.key === 'Backspace') {
        if (browsePath === '.') return;
        event.preventDefault();
        const parts = browsePath.split('\\').filter(Boolean);
        parts.pop();
        enterBrowseDir(parts.join('\\') || '.');
        return;
      }
    }

    // 通用剪贴板：浏览 / 智能分类 / 人物详情素材都可复制、剪切。
    if ((event.ctrlKey || event.metaKey) && ['c', 'x', 'v'].includes(event.key.toLowerCase())) {
      const k = event.key.toLowerCase();
      event.preventDefault();
      if (k === 'v') { if (clipboard) pasteClipboard(view === 'people' && personDetail ? '.' : browsePath); return; }
      clipboardFromSelection(k === 'x' ? 'move' : 'copy');
      return;
    }

    if (event.key === 'Enter') {
      const picked = currentSelectedItems();
      if (picked.length !== 1) return;
      event.preventDefault();
      const entry = picked[0];
      if (view === 'people' && personDetail) { if (entry.kind === 'file' && entry.asset) { showAsset(entry.asset); openAsset(entry.asset.path); } }
      else openBrowseEntry(entry);
      return;
    }
    if (event.key === 'F5') {
      event.preventDefault();
      setStatus('正在刷新索引…');
      refreshIndex().then(() => setStatus('索引已刷新')).catch(error => setStatus(`刷新失败：${error.message}`, 'error'));
      return;
    }
    if (event.key === 'Delete') {
      const picked = currentSelectedItems();
      if (!picked.length) return;
      event.preventDefault();
      await deleteBrowseEntries(picked);
      if (view === 'people' && personDetail) { personSel.clear(); personAnchor = null; updatePersonSelection(); }
      return;
    }
    if (event.key === 'F2') {
      const picked = currentSelectedItems();
      if (picked.length !== 1) return;
      event.preventDefault();
      await renameBrowseEntry(picked[0]);
      return;
    }
    if (event.key === 'Escape' && browseSel.size && view !== 'people') { browseSel.clear(); browseAnchor = null; updateBrowseSelection(); }
  });
  let browseSearchTimer = null;
  function syncSearchClear(input, attr) {
    if (!input) return;
    const box = input.parentElement;
    if (!box) return;
    const existing = box.querySelector(`[${attr}]`);
    if (input.value && !existing) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn';
      btn.setAttribute(attr, '');
      btn.title = '清除搜索';
      btn.textContent = '×';
      input.after(btn);
    } else if (!input.value && existing) existing.remove();
  }
  document.addEventListener('input', event => {
    if (event.target.id === 'browseSearch') {
      searchQuery = event.target.value;
      syncSearchClear(event.target, 'data-search-clear');
      clearTimeout(browseSearchTimer);
      browseSearchTimer = setTimeout(() => { if (view === 'browse') renderBrowse(); }, 140);
      return;
    }
    if (event.target.id === 'personSearch') {
      personQuery = event.target.value;
      syncSearchClear(event.target, 'data-person-search-clear');
      clearTimeout(browseSearchTimer);
      browseSearchTimer = setTimeout(() => { if (view === 'people' && !personDetail) renderPeople(); }, 140);
    }
  });
  /* ===== 列表列宽拖动 ===== */
  document.addEventListener('mousedown', event => {
    const rz = event.target.closest('.rz');
    if (!rz) return;
    event.preventDefault();
    event.stopPropagation();
    const th = rz.closest('th');
    const key = rz.dataset.rz;
    const table = th && th.closest('table');
    if (!table || !key) return;
    const startX = event.clientX;
    const startW = th.getBoundingClientRect().width;
    const col = table.querySelector(`col[data-col="${key}"]`);
    const move = e => {
      const w = Math.max(48, Math.round(startW + e.clientX - startX));
      if (col) col.setAttribute('style', `width:${w}px`);
      listColWidths = { ...listColWidths, browse: { ...(listColWidths.browse || {}), [key]: w } };
    };
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      saveSettings({ listColWidths });
      document.body.style.cursor = '';
    };
    document.body.style.cursor = 'col-resize';
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });
  /* ===== 框选（拖出选择矩形） ===== */
  let bandState = null;
  document.addEventListener('mousedown', event => {
    if (view !== 'browse' || event.button !== 0) return;
    const content = event.target.closest('#content');
    if (!content) return;
    if (event.target.closest('[data-bentry], button, input, select, a, .bcrumb, .rz')) return;
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;border:1px solid var(--src);background:rgba(var(--src-rgb),.08);border-radius:3px;pointer-events:none;z-index:70';
    document.body.appendChild(box);
    const startX = event.clientX, startY = event.clientY;
    bandState = { box, base: new Set(event.shiftKey ? browseSel : []) };
    const move = e => {
      if (!bandState) return;
      const left = Math.min(startX, e.clientX), top = Math.min(startY, e.clientY);
      const w = Math.abs(e.clientX - startX), h = Math.abs(e.clientY - startY);
      Object.assign(box.style, { left: `${left}px`, top: `${top}px`, width: `${w}px`, height: `${h}px` });
      const next = new Set(bandState.base);
      document.querySelectorAll('#content [data-bentry]').forEach(cell => {
        const r = cell.getBoundingClientRect();
        if (r.right >= left && r.left <= left + w && r.bottom >= top && r.top <= top + h) next.add(cell.dataset.bentry);
      });
      browseSel = next;
      updateBrowseSelection();
    };
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      box.remove();
      bandState = null;
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
    event.preventDefault();
  });
  /* ===== 文件源拖动排序 ===== */
  let dragSourceId = null;
  function clearSourceDropMarks() { document.querySelectorAll('#sources .source-card').forEach(node => node.classList.remove('drop-before', 'drop-after', 'drag-src')); }
  async function persistSourceOrder() {
    try {
      const result = await readJson(await fetch('/api/sources/reorder', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: (db.sources || []).map(source => source.id) }) }));
      const order = new Map((result.ids || []).map((id, index) => [id, index]));
      if (order.size) db.sources = [...(db.sources || [])].sort((a, b) => (order.get(a.id) ?? 1e6) - (order.get(b.id) ?? 1e6));
      renderSources();
      setStatus('已保存文件源顺序');
    } catch (error) { toast(`保存顺序失败：${error.message}`, 2800); }
  }
  $('sources').addEventListener('dragstart', event => {
    const card = event.target.closest('.source-card');
    if (!card) return;
    dragSourceId = card.dataset.source;
    card.classList.add('drag-src');
    try { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', card.querySelector('.source-name span')?.textContent || '文件源'); } catch { /* 部分环境禁止写拖拽数据 */ }
  });
  $('sources').addEventListener('dragend', () => { dragSourceId = null; clearSourceDropMarks(); });
  $('sources').addEventListener('dragover', event => {
    if (!dragSourceId) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    const card = event.target.closest('.source-card');
    document.querySelectorAll('#sources .source-card').forEach(node => node.classList.remove('drop-before', 'drop-after'));
    if (!card || card.dataset.source === dragSourceId) return;
    const rect = card.getBoundingClientRect();
    card.classList.add(event.clientY > rect.top + rect.height / 2 ? 'drop-after' : 'drop-before');
  });
  $('sources').addEventListener('drop', event => {
    if (!dragSourceId) return;
    event.preventDefault();
    const card = event.target.closest('#sources .source-card');
    const moving = dragSourceId;
    // 拖到列表空白处 = 放到最后
    const lastCard = event.target.closest('#sources') ? [...document.querySelectorAll('#sources .source-card')].pop() : null;
    const targetId = card?.dataset.source || lastCard?.dataset.source;
    const after = card ? !!card.classList.contains('drop-after') : true;
    dragSourceId = null;
    clearSourceDropMarks();
    if (!targetId || targetId === moving) return;
    const all = db.sources || [];
    const visible = all.filter(source => source.kind !== 'organized-category');
    const from = visible.findIndex(source => source.id === moving);
    if (from < 0) return;
    const [moved] = visible.splice(from, 1);
    let to = visible.findIndex(source => source.id === targetId);
    if (to < 0) return;
    if (after) to += 1;
    visible.splice(to, 0, moved);
    // 整理分类源不在侧栏里显示，原地保留它们的位置，只重排可见的那一串。
    let cursor = 0;
    db.sources = all.map(source => (source.kind === 'organized-category' ? source : visible[cursor++]));
    renderSources();
    persistSourceOrder();
  });
  /* ===== 浏览区拖拽移动 ===== */
  let dragEntries = null;
  let dragHot = null;
  function setDragHot(element) {
    if (dragHot === element) return;
    if (dragHot) dragHot.classList.remove('drop-hot');
    dragHot = element;
    if (dragHot) dragHot.classList.add('drop-hot');
  }
  function endBrowseDrag() {
    clearHoverExpand();
    if (diskDirsPendingRedraw) { diskDirsPendingRedraw = false; const treeBoxNow = $('browseTree'); if (treeBoxNow) renderBrowseTree(buildDirIndex()); }
    document.querySelectorAll('.drag-src').forEach(node => node.classList.remove('drag-src'));
    const treeBox = $('browseTree');
    if (treeBox) treeBox.classList.remove('drag-targets');
    setDragHot(null);
    const badge = $('dragBadge');
    if (badge) { badge.classList.remove('on'); badge.textContent = ''; }
    document.body.classList.remove('dragging');
    dragEntries = null;
  }
  function dropTargetOf(element) {
    if (!element || !element.closest) return null;
    const treeNode = element.closest('.tnode');
    if (treeNode) return { el: treeNode, path: treeNode.dataset.treePath };
    const crumb = element.closest('[data-crumb-path]');
    if (crumb) return { el: crumb, path: crumb.dataset.crumbPath };
    const cell = element.closest('#content [data-drop]');
    if (cell) {
      const entry = browseVisibleEntries(buildDirIndex()).find(item => item.id === cell.dataset.bentry);
      if (entry && entry.kind === 'folder') return { el: cell, path: entry.path };
    }
    return null;
  }
  $('content').addEventListener('dragstart', event => {
    const cell = event.target.closest('[data-bentry]');
    if (!cell) return;
    const entries = browseEntries(buildDirIndex());
    const entry = entries.find(item => item.id === cell.dataset.bentry);
    if (!entry) return;
    if (!browseSel.has(entry.id)) { browseSel = new Set([entry.id]); browseAnchor = entry.id; updateBrowseSelection(); }
    const picked = entries.filter(item => browseSel.has(item.id));
    if (!picked.length) return;
    dragEntries = picked;
    try {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', picked.map(item => item.name).join('\n'));
    } catch { /* 部分环境禁止写入拖拽数据 */ }
    document.querySelectorAll('#content [data-bentry]').forEach(node => { if (browseSel.has(node.dataset.bentry)) node.classList.add('drag-src'); });
    const browseTreeBox = $('browseTree'); if (browseTreeBox) browseTreeBox.classList.add('drag-targets');
    document.body.classList.add('dragging');
    const badge = $('dragBadge');
    if (badge) { badge.textContent = picked.length > 1 ? `移动 ${picked.length} 项` : '移动到文件夹'; badge.classList.add('on'); }
  });
  $('content').addEventListener('dragend', endBrowseDrag);
  $('browseTree').addEventListener('dragstart', event => {
    const node = event.target.closest && event.target.closest('.tnode');
    if (!node) return;
    const rel = node.dataset.treePath || '';
    if (!rel || rel === '.') { event.preventDefault(); return; }
    const item = buildDirIndex().map.get(rel);
    if (!item) { event.preventDefault(); return; }
    dragEntries = [{ id: `tree:${rel}`, kind: 'folder', name: item.name, path: rel, abs: absBrowsePath(rel) }];
    try {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', item.name);
    } catch { /* 部分环境禁止写入拖拽数据 */ }
    node.classList.add('drag-src');
    const treeBoxForDrag = $('browseTree'); if (treeBoxForDrag) treeBoxForDrag.classList.add('drag-targets');
    document.body.classList.add('dragging');
    const badge = $('dragBadge');
    if (badge) { badge.textContent = `移动「${item.name}」`; badge.classList.add('on'); }
  });
  $('browseTree').addEventListener('dragend', endBrowseDrag);
  let hoverExpandTimer = null, hoverExpandPath = null;
  function clearHoverExpand() { clearTimeout(hoverExpandTimer); hoverExpandTimer = null; hoverExpandPath = null; }
  document.addEventListener('dragover', event => {
    if (!dragEntries) return;
    const target = dropTargetOf(event.target);
    if (!target) { setDragHot(null); clearHoverExpand(); return; }
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    setDragHot(target.el);
    const badge = $('dragBadge');
    if (badge) { badge.style.left = `${event.clientX + 14}px`; badge.style.top = `${event.clientY + 14}px`; }
    const treeNode = target.el.classList && target.el.classList.contains('tnode') ? target.el : null;
    const rel = treeNode ? treeNode.dataset.treePath : null;
    const nodeData = rel ? buildDirIndex().map.get(rel) : null;
    if (nodeData && nodeData.children.length && !browseOpen.has(rel)) {
      if (hoverExpandPath !== rel) {
        clearHoverExpand();
        hoverExpandPath = rel;
        hoverExpandTimer = setTimeout(() => { expandTreeInPlace(rel); }, 600);
      }
    } else clearHoverExpand();
  });
  document.addEventListener('dragleave', event => { if (dragEntries && !event.relatedTarget) setDragHot(null); });
  document.addEventListener('drop', async event => {
    if (!dragEntries) return;
    const target = dropTargetOf(event.target);
    if (!target) { endBrowseDrag(); return; }
    event.preventDefault();
    const entries = dragEntries.slice();
    const rel = target.path;
    endBrowseDrag();
    if (rel === browsePath) { toast(entries.some(entry => entry.kind === 'folder' && entry.path === rel) ? '不能移动到自身' : '这些项目已经在这个文件夹里'); return; }
    await transferBrowseEntries(entries, rel, 'move');
  });
  $('browseDialog').addEventListener('close', () => { browseDialogState = null; });
  $('bdFilter').addEventListener('input', event => { if (!browseDialogState) return; browseDialogState.filter = event.target.value || ''; renderBrowseDialog(); });
  $('bdRun').onclick = runBrowseTransfer;
  $('bdPickFolder').onclick = async () => {
    if (!browseDialogState) return;
    const initialPath = absTarget(browseDialogState.target) || browseSourceObj()?.path || '';
    try {
      const result = await readJson(await fetch('/api/select-folder', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ purpose: 'browse', initialPath }) }));
      if (!result.path) return;
      browseDialogState.target = result.path;
      renderBrowseDialog();
    } catch (error) { setStatus(`选择文件夹失败：${error.message}`, 'error'); }
  };
  document.querySelectorAll('[data-close-browse]').forEach(button => button.onclick = () => $('browseDialog').close());
  $('expandAllTree').onclick = () => {
    const index = buildDirIndex();
    treeAllOpen = !treeAllOpen;
    if (treeAllOpen) { browseOpen.add('.'); for (const node of index.map.values()) if (node.children.length) browseOpen.add(node.path); }
    else browseOpen = new Set(['.']);
    renderBrowseTree(index);
  };
  $('pickTransferTarget').onclick = pickTransferTarget;
  $('runTransfer').onclick = runTransfer;
  document.querySelectorAll('[data-close-transfer]').forEach(button => button.onclick = () => closeTransfer());
  $('transferDialog').addEventListener('close', () => { transfer = null; });
  $('transferDialog').addEventListener('change', event => { if (event.target.id === 'transferKeepName' && transfer) { transfer.keepName = event.target.checked; saveSettings({ transferKeepName: transfer.keepName }); } });
  $('folderPicker').onchange = () => setStatus('请使用“添加文件源”打开 Windows 原生选择器。');
  // 命中文件夹是否整份算进人物：跟随文件源保存，每个文件源各自决定；切换后立即重算并重绘。
  document.addEventListener('change', async event => {
    const box = event.target.closest('[data-src-include]'); if (!box) return;
    const sourceId = box.dataset.srcInclude, checked = box.checked;
    try {
      db = await readJson(await fetch('/api/source/settings', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({sourceId, includeFolderOnMatch: checked})}));
      personCountRef = null; personCountMap = new Map();
      render();
      const label = sourceById(sourceId)?.label || '当前文件源';
      toast(checked ? `已为「${label}」开启：命中照片所在文件夹整份计入人物` : `已为「${label}」关闭：只按命中的人脸照片归类`, 2400);
    } catch (error) { box.checked = !checked; setStatus(`保存文件源设置失败：${error.message}`, 'error'); }
  });
  document.addEventListener('change', event => {
    const checkbox = event.target.closest('.selectOrganizationAsset'); if (!checkbox) return;
    if (checkbox.checked) selectedOrganizationAssets.add(checkbox.dataset.asset); else selectedOrganizationAssets.delete(checkbox.dataset.asset);
    const count = document.getElementById('organizationSelectionCount'); if (count) count.textContent = `已选 ${selectedOrganizationAssets.size} 项`;
    const action = document.getElementById('organizeSelected'); if (action) action.disabled = false;
  });
  $('organizeDialog').addEventListener('change', event => { if (event.target.matches('select[data-organization-asset]')) { organizationDialogState.preview = null; $('organizePreview').textContent = ''; $('confirmOrganization').disabled = true; } });
  $('suggestDialog').addEventListener('close', () => { suggestPair = null; suggestPairFaces = null; });
  document.addEventListener('change', event => {
    if (event.target && event.target.id === 'personFaceFilterNum') {
      const next = clampFaceFilter(event.target.value, personFaceFilter);
      personFaceFilter = next;
      saveSettings({ faceFilter: next });
      render();
      return;
    }
    if (event.target && event.target.id === 'personSort') {
      personSort = pickOne(event.target.value, ['media-desc', 'media-asc', 'name-asc', 'name-desc'], 'media-desc');
      saveSettings({ sortPerson: personSort });
      render();
    }
  });
  // 过滤路人的快捷档位：用 mousedown 抢在数字框失焦触发 change 之前生效，
  // 否则点档位时输入框的 change 会先重建工具栏，把这次点击吞掉。
  document.addEventListener('mousedown', event => {
    const quick = event.target && event.target.closest ? event.target.closest('[data-face-filter]') : null;
    if (!quick) return;
    event.preventDefault();
    const next = clampFaceFilter(quick.dataset.faceFilter, personFaceFilter);
    if (next === personFaceFilter) return;
    personFaceFilter = next;
    saveSettings({ faceFilter: next });
    render();
  });
  document.addEventListener('change', event => {
    const browseSortSel = event.target.closest('#browseSort');
    if (browseSortSel) {
      const next = browseSortSel.value;
      if (browseSort !== next) { browseSort = pickOne(next, ['name', 'date', 'size', 'count', 'people'], 'name'); browseDir = ['date', 'size', 'count', 'people'].includes(browseSort) ? 'desc' : 'asc'; }
      saveSettings({ browseSort, browseDir }); render(); return;
    }
    const folderSortSel = event.target.closest('#folderSort'); if (folderSortSel) { folderSort = folderSortSel.value; saveSettings({ sortFolder: folderSort }); renderFolders(); return; }
    const detailSortSel = event.target.closest('#detailSort');
    if (detailSortSel) {
      const next = detailSortSel.value;
      if (detailSort !== next) { detailSort = pickOne(next, ['name', 'date', 'size', 'folder'], 'date'); detailDir = ['date', 'size'].includes(detailSort) ? 'desc' : 'asc'; }
      saveSettings({ detailSort, detailDir }); render(); return;
    }
    const detailFSortSel = event.target.closest('#detailFSort');
    if (detailFSortSel) {
      const next = detailFSortSel.value;
      if (detailFSort !== next) { detailFSort = pickOne(next, ['name', 'count', 'rate'], 'count'); detailFDir = detailFSort === 'name' ? 'asc' : 'desc'; }
      saveSettings({ detailFSort, detailFDir }); render(); return;
    }    const folderDirSel = event.target.closest('#folderDir'); if (folderDirSel) { folderDir = folderDirSel.value; saveSettings({ dirFolder: folderDir }); renderFolders(); return; }
  });
  document.addEventListener('click', async event => {
    const selectedAsset = event.target.closest('.selectOrganizationAsset'); if (selectedAsset) { event.stopPropagation(); return; }
    const catCard = event.target.closest('[data-smartcat]'); if (catCard) { event.stopPropagation(); smartCategory = catCard.dataset.smartcat; browseSel.clear(); browseAnchor = null; render(); return; }
    if (event.target.closest('[data-smart-back]')) { event.stopPropagation(); if (gPos > 0) goBack(); else { smartCategory = null; browseSel.clear(); browseAnchor = null; render(); } return; }
    if (!event.target.closest('.splitbtn')) closeSmartRunMenu();
    const smartMenuBtn = event.target.closest('[data-act="smart-menu"]');
    if (smartMenuBtn) {
      event.stopPropagation();
      toggleSplitMenu(smartMenuBtn);
      return;
    }
    const smartRunBtn = event.target.closest('[data-act="smart-run"]');
    if (smartRunBtn) { event.stopPropagation(); startSmartRun(smartRunBtn.dataset.mode || 'incremental'); return; }
    if (event.target.closest('[data-act="smart-cancel"]')) { event.stopPropagation(); cancelSmartRun(); return; }
    const resSeg = event.target.closest('[data-res]');
    if (resSeg) { event.stopPropagation(); resFilter = pickOne(resSeg.dataset.res, ['all', 'sd', 'fhd', 'qhd', 'uhd', 'uhdplus'], 'all'); saveSettings({ resFilter }); render(); return; }
    if (event.target.closest('[data-res-probe]')) { event.stopPropagation(); startResProbe(); return; }
    if (event.target.closest('[data-res-selectall]')) { event.stopPropagation(); selectFilteredEntries(); return; }
    if (event.target.closest('[data-act="dupe-quick"]')) { event.stopPropagation(); startDupeScan(false); return; }
    if (event.target.closest('[data-act="dupe-deep"]')) { event.stopPropagation(); startDupeScan(true); return; }
    if (event.target.closest('[data-act="dupe-cancel"]')) { event.stopPropagation(); readJson(await fetch('/api/duplicates/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sourceId: activeSource }) })).catch(() => {}); return; }
    if (event.target.closest('[data-act="dupe-more"]')) { event.stopPropagation(); dupeLimit += 30; render(); return; }
    if (event.target.closest('[data-act="dupe-all"]')) { event.stopPropagation(); dupeLimit = dupeGroups().length; render(); return; }
    if (event.target.closest('[data-act="dupe-select-all"]')) { event.stopPropagation(); dupeSelectAll(); return; }
    if (event.target.closest('[data-act="dupe-select-none"]')) { event.stopPropagation(); dupeSelectNone(); return; }
    const dupeTypeBtn = event.target.closest('[data-act="dupe-type"]');
    if (dupeTypeBtn) { event.stopPropagation(); dupeType = pickOne(dupeTypeBtn.dataset.type, ['all', 'image', 'video'], 'all'); render(); return; }
    const dupeGroupAllBtn = event.target.closest('[data-act="dupe-group-all"]');
    if (dupeGroupAllBtn) { event.preventDefault(); event.stopPropagation(); deleteDupeGroupAll(Number(dupeGroupAllBtn.dataset.group)); return; }
    if (event.target.closest('[data-act="dupe-delete"]')) { event.stopPropagation(); deleteDupeSelected(); return; }
    const dupeGroupBtn = event.target.closest('[data-act="dupe-group"]');
    if (dupeGroupBtn) { event.preventDefault(); event.stopPropagation(); deleteDupeGroup(Number(dupeGroupBtn.dataset.group)); return; }
    const dupeOneBtn = event.target.closest('[data-act="dupe-one"]');
    if (dupeOneBtn) { event.preventDefault(); event.stopPropagation(); deleteDupeOne(dupeOneBtn.dataset.id); return; }
    const dupePreview = event.target.closest('[data-dupepreview]');
    if (dupePreview) {
      event.preventDefault(); event.stopPropagation();
      const asset = assetById(dupePreview.dataset.dupepreview);
      if (asset) showAsset(asset);
      return;
    }
    const dupeKeep = event.target.closest('[data-dupekeep]');
    if (dupeKeep) {
      event.preventDefault(); event.stopPropagation();
      const group = dupeVisibleGroups()[Number(dupeKeep.dataset.group)];
      if (!group) return;
      dupeKeeps.set(group.items[0].id, dupeKeep.dataset.dupekeep);
      dupeSkips.delete(dupeKeep.dataset.dupekeep);
      render(); return;
    }
    const dupeCheck = event.target.closest('[data-dupecheck]');
    if (dupeCheck) {
      event.stopPropagation();
      const itemId = dupeCheck.dataset.dupecheck;
      if (dupeCheck.dataset.keep === '1') {
        if (dupeCheck.checked) dupeForced.add(itemId); else dupeForced.delete(itemId);
      } else if (dupeCheck.checked) dupeSkips.delete(itemId);
      else dupeSkips.add(itemId);
      dupeCheck.closest('.dupe-item')?.classList.toggle('checked', dupeCheck.checked);
      updateDupeBar();
      const idx = Number(dupeCheck.closest('.dupe-item')?.dataset.group);
      const group = dupeVisibleGroups()[idx];
      const countBtn = document.querySelector(`[data-act="dupe-group"][data-group="${idx}"]`);
      if (group && countBtn) {
        const picked = group.items.filter(item => dupeIsChecked(group, item));
        countBtn.textContent = `处理已选（${picked.length}）`;
        countBtn.disabled = !picked.length;
      }
      return;
    }
    const smartEntry = event.target.closest('[data-smart-id]');
    if (smartEntry && event.target.closest('.pick')) {
      event.preventDefault(); event.stopPropagation();
      const id = smartEntry.dataset.smartId;
      if (browseSel.has(id)) browseSel.delete(id); else browseSel.add(id);
      browseAnchor = id;
      updateBrowseSelection();
      return;
    }
    if (smartEntry) {
      const id = smartEntry.dataset.smartId;
      const entries = smartCategoryEntries();
      const at = entries.findIndex(entry => entry.id === id);
      if (event.shiftKey && browseAnchor && at >= 0) {
        const from = entries.findIndex(entry => entry.id === browseAnchor);
        if (from >= 0) { browseSel = new Set(); for (let i = Math.min(from, at); i <= Math.max(from, at); i += 1) browseSel.add(entries[i].id); }
      } else if (event.ctrlKey || event.metaKey) {
        if (browseSel.has(id)) browseSel.delete(id); else browseSel.add(id);
        browseAnchor = id;
      } else {
        // 普通单击：已有选择时并入，不退出多选；空选择时只选该项。
        if (browseSel.size >= 1) { if (!browseSel.has(id)) browseSel.add(id); } else browseSel = new Set([id]);
        browseAnchor = id;
      }
      updateBrowseSelection();
      const asset = assetById(id); if (asset) showAsset(asset);
      return;
    }
    const viewButton = event.target.closest('[data-view]'); if (viewButton) { const next = viewButton.dataset.view; browseSel.clear(); browseAnchor = null; detailFolder = null; if (next === 'smart') smartCategory = null; if (next === 'people' || next === 'media' || next === 'browse') { activePerson = null; personDetail = false; } if (next === 'people' || next === 'media' || next === 'folders' || next === 'browse') activeFolder = null; selectedMergePeople.clear(); personSelectMode = false; setView(next); persistLastState(); // 主视图属于平级 Tab：切换时重置历史栈，后退只在当前主视图内逐级回退，不跨主视图。
    resetNavHistory(); if (next === 'people') showLatestRecognitionRun('当前范围还没有人物结果。请先扫描目录，再点击文件源卡片上的“识别此文件源”。'); if (next === 'smart' && smartData && smartData.sourceId !== activeSource) loadSmart(); return; }
    const toolsToggle = event.target.closest('[data-tools-toggle]'); if (toolsToggle) { event.stopPropagation(); toolsOpen = !toolsOpen; saveSettings({ toolsOpen }); renderContext(); if (view === 'browse') { const index = buildDirIndex(); const crumbBox = document.getElementById('browseCrumbs'); if (crumbBox) crumbBox.innerHTML = renderBrowseCrumbs(index); const metaEl = document.getElementById('browseMeta'); if (metaEl) { const node = index.map.get(browsePath); metaEl.textContent = index.source ? `${node ? node.count : 0} 项 · ${browsePath === '.' ? '根目录' : browsePath}` : ''; } } return; }
    const navBtn = event.target.closest('[data-nav]'); if (navBtn) { event.stopPropagation(); if (!navBtn.disabled) goNav(Number(navBtn.dataset.nav)); return; }
    const searchClear = event.target.closest('[data-search-clear]'); if (searchClear) { event.stopPropagation(); searchQuery = ''; renderContext(); renderBrowse(); return; }
    const personSearchClear = event.target.closest('[data-person-search-clear]'); if (personSearchClear) { event.stopPropagation(); personQuery = ''; renderContext(); renderPeople(); return; }
    const densityBtn = event.target.closest('[data-bdensity],[data-ddensity],[data-pdensity]');
    if (densityBtn) {
      const value = pickOne(densityBtn.dataset.bdensity || densityBtn.dataset.ddensity || densityBtn.dataset.pdensity, ['compact', 'normal', 'comfy'], 'normal');
      if (densityBtn.dataset.bdensity) { browseDensity = value; saveSettings({ browseDensity }); }
      else if (densityBtn.dataset.ddensity) { detailDensity = value; saveSettings({ detailDensity }); }
      else { peopleDensity = value; saveSettings({ peopleDensity }); }
      render(); return;
    }
    const peopleViewBtn = event.target.closest('[data-pview]'); if (peopleViewBtn) { setViewMode(peopleViewBtn.dataset.pview); render(); return; }
    const peopleTypeBtn = event.target.closest('[data-ptype]'); if (peopleTypeBtn) { peopleType = pickOne(peopleTypeBtn.dataset.ptype, ['all', 'image', 'video'], 'all'); saveSettings({ peopleType }); if (personDetail && activePerson && !String(activePerson).startsWith('live:')) loadPersonFolders(); else render(); return; }
    const browseViewBtn = event.target.closest('[data-bview]'); if (browseViewBtn) { setViewMode(browseViewBtn.dataset.bview); render(); return; }
    const detailViewBtn = event.target.closest('[data-dview]'); if (detailViewBtn) { setViewMode(detailViewBtn.dataset.dview); render(); return; }
    const detailDirBtn = event.target.closest('#detailDirBtn'); if (detailDirBtn) { detailDir = detailDir === 'asc' ? 'desc' : 'asc'; saveSettings({ detailDir }); render(); return; }
    const detailFDirBtn = event.target.closest('#detailFDirBtn'); if (detailFDirBtn) { detailFDir = detailFDir === 'asc' ? 'desc' : 'asc'; saveSettings({ detailFDir }); render(); return; }
    const dpSortTh = event.target.closest('[data-dpsort]');
    if (dpSortTh) { const key = dpSortTh.dataset.dpsort; if (detailSort === key) detailDir = detailDir === 'asc' ? 'desc' : 'asc'; else { detailSort = pickOne(key, ['name', 'date', 'size', 'folder'], 'date'); detailDir = ['date', 'size'].includes(key) ? 'desc' : 'asc'; } saveSettings({ detailSort, detailDir }); render(); return; }
    const dfSortTh = event.target.closest('[data-dfsort]');
    if (dfSortTh) { const key = dfSortTh.dataset.dfsort; if (detailFSort === key) detailFDir = detailFDir === 'asc' ? 'desc' : 'asc'; else { detailFSort = pickOne(key, ['name', 'count', 'rate'], 'count'); detailFDir = key === 'name' ? 'asc' : 'desc'; } saveSettings({ detailFSort, detailFDir }); render(); return; }
    const dpEntry = event.target.closest('[data-dpentry]');
    if (dpEntry && view === 'people' && personDetail) {
      const asset = assetById(dpEntry.dataset.dpentry);
      const id = `a:${dpEntry.dataset.dpentry}`;
      if (event.target.closest('.pick, .cbox')) {
        // 勾选框：追加/取消多选，不清空、不依赖 Ctrl（与浏览列表一致）
        if (personSel.has(id)) personSel.delete(id); else personSel.add(id);
        personAnchor = id;
        updatePersonSelection();
        if (asset) showAsset(asset);
        return;
      }
      const ids = asset ? personPhotoSorted(personMediaAssets(activePersonObj() || {})).map(item => `a:${item.id}`) : [];
      if (event.shiftKey && personAnchor && ids.indexOf(personAnchor) >= 0) {
        const from = ids.indexOf(personAnchor), to = ids.indexOf(id);
        personSel = new Set();
        for (let i = Math.min(from, to); i <= Math.max(from, to); i += 1) personSel.add(ids[i]);
      } else if (event.ctrlKey || event.metaKey) {
        if (personSel.has(id)) personSel.delete(id); else personSel.add(id);
        personAnchor = id;
      } else {
        // 普通单击：已有选择时并入，不退出多选；空选择时只选该项。
        if (personSel.size >= 1) { if (!personSel.has(id)) personSel.add(id); } else personSel = new Set([id]);
        personAnchor = id;
      }
      updatePersonSelection();
      // 与浏览视图一致：单击就刷新右侧预览（多选时预览跟随最后点中的那张）
      if (asset) showAsset(asset);
      return;
    }
    const dfEntry = event.target.closest('[data-dfentry]');
    if (dfEntry && view === 'people' && personDetail && !event.target.closest('[data-folder-transfer], [data-folder-photos]')) {
      const id = `d:${dfEntry.dataset.dfentry}`;
      if (event.target.closest('.pick, .cbox')) {
        // 勾选框：追加/取消多选，不清空、不依赖 Ctrl（与浏览列表一致）
        if (personSel.has(id)) personSel.delete(id); else personSel.add(id);
        personAnchor = id;
        updatePersonSelection();
        return;
      }
      const folders = (personFolderData?.folders || []).filter(folder => folder.canTransfer);
      const ids = folders.map(folder => `d:${folder.sourceId}|${folder.folder}`);
      if (event.shiftKey && personAnchor && ids.indexOf(personAnchor) >= 0) {
        const from = ids.indexOf(personAnchor), to = ids.indexOf(id);
        personSel = new Set();
        for (let i = Math.min(from, to); i <= Math.max(from, to); i += 1) personSel.add(ids[i]);
      } else if (event.ctrlKey || event.metaKey) {
        if (personSel.has(id)) personSel.delete(id); else personSel.add(id);
        personAnchor = id;
      } else {
        // 普通单击：已有选择时并入，不退出多选；空选择时只选该项。
        if (personSel.size >= 1) { if (!personSel.has(id)) personSel.add(id); } else personSel = new Set([id]);
        personAnchor = id;
      }
      updatePersonSelection();
      return;
    }
    if (event.target.closest('[data-detail-selectall]')) {
      if (personDetailTab === 'folders') personSel = new Set((personFolderData?.folders || []).filter(folder => folder.canTransfer).map(folder => `d:${folder.sourceId}|${folder.folder}`));
      else personSel = new Set(personMediaAssets(activePersonObj() || {}).map(asset => `a:${asset.id}`));
      personAnchor = null;
      updatePersonSelection();
      return;
    }
    if (event.target.closest('[data-detail-clear]')) { personSel.clear(); personAnchor = null; updatePersonSelection(); return; }
    const detailTransferBtn = event.target.closest('[data-detail-transfer]'); if (detailTransferBtn) { openDetailTransfer(detailTransferBtn.dataset.detailTransfer); return; }
    const detailDelBtn = event.target.closest('[data-detail-delete]'); if (detailDelBtn) { const entries = detailSelectedItems(); if (entries.length) { await deleteBrowseEntries(entries); personSel.clear(); personAnchor = null; updatePersonSelection(); } return; }
    const browseSortTh = event.target.closest('[data-bsort]'); if (browseSortTh) { if (event.target.closest('.rz')) return; const key = browseSortTh.dataset.bsort; if (browseSort === key) browseDir = browseDir === 'asc' ? 'desc' : 'asc'; else { browseSort = key; browseDir = ['date', 'size', 'count', 'people'].includes(key) ? 'desc' : 'asc'; } saveSettings({ browseSort, browseDir }); render(); return; }
    const browseDirBtn = event.target.closest('#browseDirBtn'); if (browseDirBtn) { browseDir = browseDir === 'asc' ? 'desc' : 'asc'; saveSettings({ browseDir }); render(); return; }
    const treeTwist = event.target.closest('[data-tw]'); if (treeTwist) { event.stopPropagation(); const rel = treeTwist.closest('.tnode')?.dataset.treePath; if (rel) { if (browseOpen.has(rel)) browseOpen.delete(rel); else browseOpen.add(rel); renderBrowseTree(buildDirIndex()); } return; }
    const treeNode = event.target.closest('.tnode'); if (treeNode) { if (treeNode.classList.contains('ghost')) { setStatus(`「${treeNode.dataset.treePath || ''}」在磁盘上是空的（还没有被索引的媒体），可以把文件或文件夹拖到这里`); return; } // 在人脸识别/智能分类里点左树目录：跳到浏览视图的对应目录，而不是只改个路径留在原视图。
      if (view !== 'browse') { activeFolder = null; personDetail = false; activePerson = null; setView('browse', { render: false }); }
      enterBrowseDir(treeNode.dataset.treePath); return; }
    const crumbBtn = event.target.closest('[data-crumb-path]'); if (crumbBtn) { enterBrowseDir(crumbBtn.dataset.crumbPath); return; }
    // 点击卡片左上角勾选框：只切换该项，保留已有勾选（真正的多选）
    const pickEl = event.target.closest('.pick, .cbox');
    if (pickEl) {
      const cell = pickEl.closest('[data-bentry]');
      if (cell) {
        event.preventDefault(); event.stopPropagation();
        const id = cell.dataset.bentry;
        if (browseSel.has(id)) browseSel.delete(id); else browseSel.add(id);
        browseAnchor = id;
        updateBrowseSelection();
        return;
      }
      const smartCell = pickEl.closest('[data-smart-id]');
      if (smartCell) {
        event.preventDefault(); event.stopPropagation();
        const id = smartCell.dataset.smartId;
        if (browseSel.has(id)) browseSel.delete(id); else browseSel.add(id);
        browseAnchor = id;
        updateBrowseSelection();
        return;
      }
    }

    const browseEntryEl = event.target.closest('[data-bentry]');
    if (browseEntryEl) {
      const id = browseEntryEl.dataset.bentry;
      const entries = browseEntries(buildDirIndex());
      const at = entries.findIndex(entry => entry.id === id);
      if (event.shiftKey && browseAnchor && at >= 0) {
        const from = entries.findIndex(entry => entry.id === browseAnchor);
        if (from >= 0) { browseSel = new Set(); for (let i = Math.min(from, at); i <= Math.max(from, at); i += 1) browseSel.add(entries[i].id); }
      } else if (event.ctrlKey || event.metaKey) {
        if (browseSel.has(id)) browseSel.delete(id); else browseSel.add(id);
        browseAnchor = id;
      } else {
        // 普通单击：已有选择时并入，不退出多选；空选择时只选该项。
        if (browseSel.size >= 1) { if (!browseSel.has(id)) browseSel.add(id); } else browseSel = new Set([id]);
        browseAnchor = id;
      }
      updateBrowseSelection();
      // 单击同时刷新右侧预览（多选时预览跟随最后点中的那项）
      const picked = entries.find(entry => entry.id === id);
      if (picked && picked.kind === 'file') showAsset(picked.asset);
      else if (picked && picked.kind === 'folder') showBrowseFolderPreview(picked);
      return;
    }
    const bulkBtn = event.target.closest('[data-bulk]');
    if (bulkBtn) {
      const action = bulkBtn.dataset.bulk;
      event.preventDefault(); event.stopPropagation();
      document.querySelectorAll('.bulk-more.open').forEach(node => node.classList.remove('open'));
      const visible = currentVisibleEntries();
      if (action === 'more') { bulkBtn.parentElement.classList.add('open'); return; }
      if (action === 'classify' || action === 'auto-cat') {
        const ids = browseSelectedEntries().map(entry => entry.id);
        if (!ids.length) return;
        if (action === 'auto-cat') { await setSmartCategories(ids, 'auto'); return; }
        const rect = bulkBtn.getBoundingClientRect();
        openSmartCategoryPicker(rect.left, rect.top - 8, ids);
        return;
      }
      if (action === 'all') { for (const entry of visible) browseSel.add(entry.id); updateBrowseSelection(); return; }
      if (action === 'invert') { for (const entry of visible) { if (browseSel.has(entry.id)) browseSel.delete(entry.id); else browseSel.add(entry.id); } updateBrowseSelection(); return; }
      if (action === 'clear' || action === 'close') { browseSel.clear(); browseAnchor = null; updateBrowseSelection(); return; }
      if (action === 'move' || action === 'copy') { openBrowseTransfer(action); return; }
      if (action === 'delete') { await deleteBrowseEntries(browseSelectedEntries()); return; }
      if (action === 'paste') { await pasteClipboard(browsePath); return; }
      if (action === 'open') { const picked = browseSelectedEntries(); if (picked.length) openBrowseEntry(picked[0]); return; }
      return;
    }

    const browseTransferBtn = event.target.closest('[data-browse-transfer]'); if (browseTransferBtn) { openBrowseTransfer(browseTransferBtn.dataset.browseTransfer); return; }
    const browseClearBtn = event.target.closest('[data-browse-clear]'); if (browseClearBtn) { browseSel.clear(); browseAnchor = null; updateBrowseSelection(); return; }
    const browseUndoBtn = event.target.closest('[data-browse-undo]'); if (browseUndoBtn) { await undoOrganization(browseUndoBtn.dataset.browseUndo); browseSel.clear(); render(); return; }
    const bdMode = event.target.closest('[data-bd-mode]'); if (bdMode) { if (browseDialogState) { browseDialogState.mode = bdMode.dataset.bdMode === 'copy' ? 'copy' : 'move'; renderBrowseDialog(); } return; }
    const bdTarget = event.target.closest('[data-bd-target]'); if (bdTarget) { if (browseDialogState) { browseDialogState.target = bdTarget.dataset.bdTarget; renderBrowseDialog(); } return; }
    if (event.target.closest('.dirpick [data-blocked]')) { setStatus('不能把文件夹放进它自己里面', 'error'); return; }
    const typeButton = event.target.closest('[data-type]'); if (typeButton) { type = typeButton.dataset.type; saveSettings({ mediaType: pickOne(type, ['all', 'image', 'video'], 'all') }); document.querySelectorAll('[data-type]').forEach(x => x.classList.toggle('active', x === typeButton)); return render(); }
    const cancelRecogCta = event.target.closest('[data-act="recog-cancel"]'); if (cancelRecogCta) { event.stopPropagation(); setStatus('正在取消人脸识别…'); cancelRecognition(); return; }
    const autoNameCta = event.target.closest('[data-act="person-auto-name"]'); if (autoNameCta) { event.stopPropagation(); applyFolderNames(autoNameCta); return; }
    const dupeCta = event.target.closest('#dupeBox');
    if (dupeCta) {
      event.stopPropagation();
      if (view !== 'dupes') setView('dupes'); else if (!dupeData) loadDupes();
      if (!activeSource) toast('请先选择文件源', 1600);
      return;
    }
    const recogMenuBtn = event.target.closest('[data-act="recog-menu"]');
    if (recogMenuBtn) { event.stopPropagation(); toggleSplitMenu(recogMenuBtn); return; }
    const recogRunBtn = event.target.closest('[data-act="recog-run"]');
    if (recogRunBtn) {
      event.stopPropagation();
      closeSmartRunMenu();
      if (currentJob) { setStatus('人脸识别正在进行中，请等待当前任务完成。'); return; }
      if (!activeSource) { toast('请先选择文件源', 1600); return; }
      recognize(recogRunBtn.dataset.mode);
      return;
    }
    const calibOpenBtn = event.target.closest('[data-act="calib-open"]');
    if (calibOpenBtn) { event.stopPropagation(); openCalibDialog(); return; }
    const calibRerunBtn = event.target.closest('[data-act="calib-rerun"]');
    if (calibRerunBtn) {
      event.stopPropagation();
      const dialog = $('calibDialog'); if (dialog?.open) dialog.close();
      setView('smart');
      startSmartRun('full');
      return;
    }
    const browseOpenBtn = event.target.closest('[data-browse-open]'); if (browseOpenBtn) { const picked = browseSelectedEntries(); if (picked.length === 1) openBrowseEntry(picked[0]); return; }
    const browseRenameBtn = event.target.closest('[data-browse-rename]'); if (browseRenameBtn) { const picked = browseSelectedEntries(); if (picked.length === 1) renameBrowseEntry(picked[0]); return; }
    const browseDeleteBtn = event.target.closest('[data-browse-delete]'); if (browseDeleteBtn) { deleteBrowseEntries(browseSelectedEntries()); return; }
    const recognizeCta = event.target.closest('#recogBox'); if (recognizeCta) { event.stopPropagation(); if (currentJob) { setStatus('人脸识别正在进行中，请等待当前任务完成。'); return; } if (view !== 'people') setView('people'); recognize('incremental'); return; }
    const sourceRescan = event.target.closest('.sourceRescan'); if (sourceRescan) { event.stopPropagation(); const s = sourceById(sourceRescan.dataset.source); if (s) { activeSource = s.id; resetNavHistory(); render(); scan(s.path); } return; }
    const remove = event.target.closest('.removeSource'); if (remove) { event.stopPropagation(); const source = sourceById(remove.dataset.source); const managed = source?.kind === 'organized-category'; if (await confirmAsk({ title: managed ? '移除整理目录' : '移除文件源', desc: managed ? '只从浏览列表移除这个人物整理目录，不会删除实际文件；人物记录仍保留与真实目录的改名联动。' : '只移除这个文件源的索引和分类结果，不会删除原文件。', confirmText: '移除' }) === false) return; const removedId = remove.dataset.source; try {
      // 后端只回确认字段；界面先本地摘掉并立刻重绘，不等整库重算和落盘。
      await readJson(await fetch('/api/source/remove', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({sourceId: removedId})}));
      db = {
        ...db,
        sources: (db.sources || []).filter(item => item.id !== removedId),
        assets: (db.assets || []).filter(item => item.sourceId !== removedId),
        folders: (db.folders || []).filter(item => item.sourceId !== removedId),
        people: (db.people || []).filter(person => !(person.sourceId === removedId && !(person.sourceIds || []).some(id => id !== removedId))),
        ignoredPeople: (db.ignoredPeople || []).filter(person => !(person.sourceId === removedId && !(person.sourceIds || []).some(id => id !== removedId))),
      };
      if (db.recognitionRuns) { db.recognitionRuns = { ...db.recognitionRuns }; delete db.recognitionRuns[removedId]; }
      if (activeSource === removedId) activeSource = fallbackSourceId();
      activeFolder = null; activePerson = null; browsePath = '.'; browseSel.clear();
      resetNavHistory();
      setStatus(managed ? '已从浏览列表移除整理目录，实际文件和人物目录绑定保留' : `已移除文件源「${source?.label || removedId}」，原文件未删除`);
      render();
      // 后台按服务端权威索引再对齐一次（人物归属、忽略记录），不阻塞操作。
      fetch('/api/index', { cache: 'no-store' }).then(readJson).then(full => { db = { ...db, ...full }; render(); }).catch(() => {});
    } catch (error) { setStatus(`移除失败：${error.message}`, 'error'); } return; }
    const srcInfo = event.target.closest('[data-src-info]'); if (srcInfo) { event.stopPropagation(); if (helpTipPinned && helpTipAnchor === srcInfo) hideHelpTip(true); else showHelpTip(srcInfo, srcInfo.dataset.helpTip || FOLDER_OPT_TIP, true); return; }
    const srcExtra = event.target.closest('.source-extra'); if (srcExtra) { event.stopPropagation(); return; }
    const source = event.target.closest('.source-card'); if (source) { const nextSource = source.dataset.source; if (nextSource === activeSource) return; const staySmart = view === 'smart'; const stayDupe = view === 'dupes'; activeSource = nextSource; resetNavHistory(); activeFolder = null; activePerson = null; selectedMergePeople.clear(); browsePath = '.'; browseSel.clear(); smartData = null; smartCategory = null; dupeData = null; dupeKeeps.clear(); dupeSkips.clear(); dupeLimit = 30; primeSmartCount(nextSource); hideForeignProgress(); restoreSmartJob(); persistLastState(); if (stayDupe) { render(); loadDupes(); return; } if (staySmart) { render(); loadSmart(); } else { setView('browse'); showLatestRecognitionRun(); } if (!currentJob) restoreJobs(); return; }
    const folder = event.target.closest('.folder'); if (folder) { const nextSource = folder.dataset.source || activeSource; if (nextSource !== activeSource) { activeSource = nextSource; resetNavHistory(); } else { pushNavSnapshot(); } browsePath = folder.dataset.folder || '.'; browseSel.clear(); hideForeignProgress(); setView('browse'); persistLastState(); return; }
    const clearPerson = event.target.closest('[data-action="clear-person"]'); if (clearPerson) { if (gPos > 0) goBack(); else { activePerson = null; activeFolder = null; setView('people'); } showLatestRecognitionRun(); return; }
    const clearDetailFolder = event.target.closest('[data-action="clear-detail-folder"]'); if (clearDetailFolder) { detailFolder = null; personSel.clear(); personAnchor = null; render(); return; }
    const toggleIgnored = event.target.closest('.toggleIgnored'); if (toggleIgnored) { event.stopPropagation(); showIgnoredPeople = !showIgnoredPeople; saveSettings({ showIgnored: showIgnoredPeople }); render(); return; }
    const ignoreFiltered = event.target.closest('#ignoreFilteredPeople'); if (ignoreFiltered) { event.stopPropagation(); await ignoreFilteredPeople(); return; }
    const mergeCheck = event.target.closest('.selectMergePerson'); if (mergeCheck) { event.stopPropagation(); const pid = mergeCheck.dataset.person; if (mergeCheck.checked) selectedMergePeople.add(pid); else selectedMergePeople.delete(pid); render(); return; }
    const personMulti = event.target.closest('[data-person-multi]'); if (personMulti) { event.stopPropagation(); personSelectMode = !personSelectMode; if (!personSelectMode) { selectedMergePeople.clear(); mergeAnchor = null; } render(); return; }
    const pbulk = event.target.closest('[data-pbulk]');
    if (pbulk) {
      event.stopPropagation();
      const action = pbulk.dataset.pbulk;
      if (action === 'all') {
        document.querySelectorAll('#content [data-person]').forEach(node => { if (node.dataset.person) selectedMergePeople.add(node.dataset.person); });
        render();
        return;
      }
      if (action === 'merge') { await mergeSelectedPeople(); return; }
      if (action === 'recluster') { await reclusterSelectedPeople(); return; }
      selectedMergePeople.clear();
      mergeAnchor = null;
      personSelectMode = false;
      render();
      return;
    }
    const mergeBtn = event.target.closest('#mergePeopleBtn'); if (mergeBtn) { event.stopPropagation(); await mergeSelectedPeople(); return; }
    const organizeAllButton = event.target.closest('#organizeAll'); if (organizeAllButton) { event.stopPropagation(); await organizeAllPeople(); return; }
    const organizeSelectedButton = event.target.closest('#organizeSelected'); if (organizeSelectedButton) { event.stopPropagation(); if (activePerson) openTransfer('photos'); return; }
    const backPeople = event.target.closest('[data-action="back-people"]'); if (backPeople) { if (gPos > 0) goBack(); else { personDetail = false; activePerson = null; activeFolder = null; setView('people'); } return; }
    const detailTab = event.target.closest('[data-ptab]'); if (detailTab) { personDetailTab = detailTab.dataset.ptab === 'folders' ? 'folders' : 'photos'; personSel.clear(); personAnchor = null; detailFolder = null; saveSettings({ detailTab: personDetailTab }); render(); return; }
    const transferLaunch = event.target.closest('[data-transfer]'); if (transferLaunch) { openTransfer(transferLaunch.dataset.transfer); return; }
    const folderTransfer = event.target.closest('[data-folder-transfer]'); if (folderTransfer) { openTransfer('folders', [folderTransfer.dataset.folderTransfer]); return; }
    const folderPhotos = event.target.closest('[data-folder-photos]'); if (folderPhotos) { openPersonFolderFolder(folderPhotos.dataset.folderPhotos); return; }
    const folderExclude = event.target.closest('[data-folder-exclude]'); if (folderExclude) { await excludePersonFolder(folderExclude.dataset.folderExclude); return; }
    const scopeOpt = event.target.closest('[data-scope]'); if (scopeOpt) { if (!scopeOpt.disabled) setTransferScope(scopeOpt.dataset.scope); return; }
    const modeOpt = event.target.closest('[data-mode]'); if (modeOpt) { setTransferMode(modeOpt.dataset.mode); return; }
    const folderPick = event.target.closest('[data-folder-key]'); if (folderPick) { event.preventDefault(); toggleTransferFolder(folderPick.dataset.folderKey); return; }
    const renameInDetail = event.target.closest('[data-person-rename]'); if (renameInDetail) { await renamePersonById(renameInDetail.dataset.personRename); return; }
    const undoButton = event.target.closest('[data-undo-organization]'); if (undoButton) { event.stopPropagation(); await undoOrganization(undoButton.dataset.undoOrganization); return; }
    const suggestMerge = event.target.closest('[data-suggest-merge]'); if (suggestMerge) { event.stopPropagation(); const [aId, bId] = suggestMerge.dataset.suggestMerge.split('|'); await mergePersonPair(aId, bId); return; }
    const suggestOpen = event.target.closest('[data-suggest-open]'); if (suggestOpen) { event.stopPropagation(); await openSuggestPair(suggestOpen.dataset.suggestOpen); return; }
    const suggestPick = event.target.closest('[data-sg-pick]');
    if (suggestPick) {
      const box = document.querySelector(`[data-sg-main-box="${suggestPick.dataset.sgPick}"]`);
      const src = suggestPick.dataset.src;
      if (box && src) {
        const img = document.createElement('img');
        img.dataset.sgMain = suggestPick.dataset.sgPick;
        img.className = 'ok';
        img.src = src;
        box.replaceChildren(img);
      }
      return;
    }
    const suggestIgnore = event.target.closest('[data-sg-ignore]'); if (suggestIgnore) { event.stopPropagation(); await ignoreSuggestPerson(suggestIgnore.dataset.sgIgnore); return; }
    if (event.target.closest('#sgMerge')) {
      if (suggestPair) { const { a, b } = suggestPair; closeSuggestDialog(); await mergePersonPair(a.id, b.id); }
      return;
    }
    if (event.target.closest('#sgSkip')) {
      if (suggestPair) { const key = suggestionKey(suggestPair.a.id, suggestPair.b.id); closeSuggestDialog(); skipSuggestionPair(key); }
      return;
    }
    if (event.target.closest('[data-close-suggest]')) { closeSuggestDialog(); return; }
    const suggestSkip = event.target.closest('[data-suggest-skip]'); if (suggestSkip) { event.stopPropagation(); skipSuggestionPair(suggestSkip.dataset.suggestSkip); return; }
    const suggestToggle = event.target.closest('[data-suggest-toggle]'); if (suggestToggle) { event.stopPropagation(); saveSettings({ suggestBoxOpen: settings.suggestBoxOpen === false }); renderPeople(); return; }
    const suggestMore = event.target.closest('[data-suggest-more]'); if (suggestMore) { mergeSuggestExpanded = !mergeSuggestExpanded; renderPeople(); return; }
    const suggestWeak = event.target.closest('[data-suggest-weak]'); if (suggestWeak) { suggestWeakOpen = !suggestWeakOpen; renderPeople(); return; }
    const person = event.target.closest('.person, .pcell, .ptable tr[data-person]');
    if (person) {
      const pid = person.dataset.person;
      if (pid && (personSelectMode || selectedMergePeople.size > 0)) {
        const ids = personRecords().filter(p => personInSource(p)).map(p => p.id);
        if (event.shiftKey && mergeAnchor && ids.indexOf(mergeAnchor) >= 0) {
          const from = ids.indexOf(mergeAnchor), to = ids.indexOf(pid);
          selectedMergePeople.clear();
          for (let i = Math.min(from, to); i <= Math.max(from, to); i += 1) selectedMergePeople.add(ids[i]);
        } else if (event.ctrlKey || event.metaKey) {
          if (selectedMergePeople.has(pid)) selectedMergePeople.delete(pid); else selectedMergePeople.add(pid);
          mergeAnchor = pid;
        } else {
          // 普通单击：已有选择时并入，不退出；空选择时选中该项。
          if (selectedMergePeople.size >= 1) { if (!selectedMergePeople.has(pid)) selectedMergePeople.add(pid); }
          else selectedMergePeople.add(pid);
          mergeAnchor = pid;
        }
        render();
        return;
      }
      openPersonDetail(pid);
      return;
    }
    const card = event.target.closest('.card[data-id]'); if (card) { const asset = assetById(card.dataset.id); if (asset) showAsset(asset); }
    if (view === 'browse' && browseSel.size && event.target.closest('#content')) { browseSel.clear(); browseAnchor = null; updateBrowseSelection(); }
    if (view === 'smart' && browseSel.size && event.target.closest('#content') && !event.target.closest('[data-smart-id]')) { browseSel.clear(); browseAnchor = null; updateBrowseSelection(); }
    if (view === 'people' && personDetail && personSel.size && event.target.closest('#content') && !event.target.closest('[data-dpentry], [data-dfentry], button, input, select')) { personSel.clear(); personAnchor = null; updatePersonSelection(); }
    if (view === 'people' && !personDetail && selectedMergePeople.size && event.target.closest('#content') && !event.target.closest('[data-person], button, input, select')) { selectedMergePeople.clear(); personSelectMode = false; mergeAnchor = null; render(); }
    if (helpTipPinned && !event.target.closest('#helpTip') && !event.target.closest('[data-help-tip], [data-src-info]')) hideHelpTip(true);
  });
  // 右键手势：按住拖动左右滑后退/前进，上下滑加载更多/回滚一屏；轻点仍走现有右键菜单。
  const GESTURE_EXCLUDE = 'input, textarea, select, [contenteditable="true"], dialog[open], #browseMenu, .bmenu, .col-resizer, [draggable="true"], .cbox, .selectMergePerson, .person-select, .selectOrganizationAsset';
  const gestureExcluded = target => !(target instanceof Element) || Boolean(target.closest(GESTURE_EXCLUDE));
  document.addEventListener('contextmenu', event => {
    if (Date.now() - gestureDoneAt < 300) { event.preventDefault(); event.stopPropagation(); }
  }, true);
  document.addEventListener('pointerdown', event => {
    if (event.button !== 2 || gestureExcluded(event.target)) return;
    gesture = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY, active: false };
  });
  document.addEventListener('pointermove', event => {
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    gesture.x = event.clientX; gesture.y = event.clientY;
    const dx = gesture.x - gesture.startX, dy = gesture.y - gesture.startY;
    if (!gesture.active) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) return;
      gesture.active = true;
      document.body.classList.add('gesture-holding');
    }
    event.preventDefault();
  });
  document.addEventListener('pointerup', event => {
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    const g = gesture; gesture = null;
    document.body.classList.remove('gesture-holding');
    if (!g.active) return;
    gestureDoneAt = Date.now();
    event.preventDefault();
    const dx = g.x - g.startX, dy = g.y - g.startY;
    if (Math.abs(dx) >= Math.abs(dy) * 1.5) {
      if (dx < 0) goBack(); else goForward();
    } else if (Math.abs(dy) >= Math.abs(dx) * 1.5) {
      const box = $('content');
      if (dy > 0) { if (!appendNextPage() && box) box.scrollTop = box.scrollHeight; }
      else if (box) box.scrollTop = Math.max(0, box.scrollTop - box.clientHeight);
    }
  });
  document.addEventListener('pointercancel', () => { gesture = null; document.body.classList.remove('gesture-holding'); });
  document.addEventListener('dblclick', event => {
    const smartPhotoEl = event.target.closest('[data-smart-id]');
    if (smartPhotoEl) {
      const asset = assetById(smartPhotoEl.dataset.smartId);
      if (asset) openAsset(asset.path);
      return;
    }
    const detailPhotoEl = event.target.closest('[data-dpentry]');
    if (detailPhotoEl && personDetail) {
      const asset = assetById(detailPhotoEl.dataset.dpentry);
      if (asset) openAsset(asset.path);
      return;
    }
    const dfEntry = event.target.closest('[data-dfentry]');
    if (dfEntry && personDetail) {
      openPersonFolderFolder(dfEntry.dataset.dfentry);
      return;
    }
    const browseEntryEl = event.target.closest('[data-bentry]');
    if (browseEntryEl) {
      const entry = browseEntries(buildDirIndex()).find(item => item.id === browseEntryEl.dataset.bentry);
      if (!entry) return;
      if (entry.kind === 'folder') enterBrowseDir(entry.path); else openAsset(entry.asset.path);
      return;
    }
    const card = event.target.closest('.card[data-id]');
    if (card) { const asset = assetById(card.dataset.id); if (asset) openAsset(asset.path); }
  });
  /* ===== 关于：版本号与软件说明 ===== */
  let updateInfo = null;
  const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
  function renderUpdateState(info) {
    const stateEl = $('aboutUpdateState');
    const row = stateEl && stateEl.parentElement;
    if (!stateEl || !row) return;
    const old = row.querySelector('#aboutUpdateLink');
    if (old) old.remove();
    stateEl.className = 'about-update-state';
    if (!info) { stateEl.classList.add('fail'); stateEl.textContent = '检查失败，请稍后再试'; return; }
    if (info.error) { stateEl.classList.add('fail'); stateEl.textContent = `检查失败：${info.error}`; return; }
    if (info.hasUpdate) {
      stateEl.classList.add('fresh');
      stateEl.textContent = `发现新版本 v${info.latest}（当前 v${info.current}）`;
      const link = document.createElement('a');
      link.id = 'aboutUpdateLink';
      link.href = info.url;
      link.target = '_blank';
      link.rel = 'noreferrer';
      link.textContent = '去 GitHub 下载';
      const btn = $('aboutCheckUpdate');
      if (btn && btn.parentElement === row) row.insertBefore(link, btn); else row.appendChild(link);
      return;
    }
    stateEl.textContent = `已是最新版本 v${info.current}`;
  }
  function showUpdateTip(info) {
    if (!info || !info.hasUpdate || $('updateTip')) return;
    const tip = document.createElement('div');
    tip.id = 'updateTip';
    tip.className = 'update-tip';
    tip.innerHTML = `<span>发现新版本 v${esc(info.latest)}</span><a href="${esc(info.url)}" target="_blank" rel="noreferrer">去下载</a><button type="button" aria-label="关闭">×</button>`;
    document.body.appendChild(tip);
    tip.querySelector('button').onclick = () => tip.remove();
    setTimeout(() => { if (tip.isConnected) tip.remove(); }, 30000);
  }
  async function checkForUpdate({ manual = false } = {}) {
    if (manual) {
      const stateEl = $('aboutUpdateState');
      if (stateEl) { stateEl.className = 'about-update-state'; stateEl.textContent = '正在检查…'; }
    }
    try {
      const info = await readJson(await fetch(`/api/update/check${manual ? '?force=1' : ''}`, { cache: 'no-store' }));
      updateInfo = info;
      saveSettings({ updateCheckAt: Date.now() });
      renderUpdateState(info);
      if (!manual) showUpdateTip(info);
      return info;
    } catch (error) {
      if (manual) renderUpdateState(null);
      return null;
    }
  }
  async function openAbout() {
    const dialog = $('aboutDialog');
    if (!dialog) return;
    let info = null;
    try { info = await readJson(await fetch(`/api/about?ts=${Date.now()}`, { cache: 'no-store' })); } catch { info = null; }
    if (!info) {
      $('aboutVersion').textContent = 'v—';
      $('aboutDataDir').textContent = '读取失败，请重启程序后重试';
      $('aboutTech').innerHTML = '';
    } else {
      $('aboutVersion').textContent = `v${info.version}`;
      $('aboutDataDir').textContent = info.dataDir || '—';
      const runtimeLabel = info.runtime === 'bundled' ? '内置 Python（免安装）' : '系统 Python';
      const models = [info.models?.face ? '人脸 YuNet + SFace' : null, info.models?.clip ? '内容 CLIP' : null].filter(Boolean).join(' · ') || '未就绪';
      const shell = info.electron ? `Electron ${info.electron}` : '浏览器（调试）';
      const rows = [
        ['版本', `v${info.version}`],
        ['识别引擎', runtimeLabel],
        ['模型', models],
        ['索引', `${info.sources} 个文件源 · ${info.assets} 项媒体`],
        ['本地服务', `127.0.0.1:${info.port}`],
        ['运行环境', shell],
      ];
      $('aboutTech').innerHTML = rows.map(([key, value]) => `<div><span class="k">${esc(key)}</span><span class="v">${esc(String(value))}</span></div>`).join('');
      if ($('aboutBtn')) $('aboutBtn').title = `关于 拾光撷影 v${info.version}`;
    }
    $('aboutDialog')._info = info;
    if (updateInfo) renderUpdateState(updateInfo);
    else {
      const auto = $('aboutAutoUpdate');
      if (auto) auto.checked = settings.updateCheck !== false;
    }
    if (!dialog.open) dialog.showModal();
  }
  function bindAboutUi() {
    const btn = $('aboutBtn');
    const dialog = $('aboutDialog');
    const calibDialog = $('calibDialog');
    if (calibDialog) calibDialog.querySelectorAll('[data-close-calib]').forEach((item) => { item.onclick = () => {
      // 校准在跑时只收起窗口，轮询继续，进度转到库内状态条；跑完再停。
      const running = ['queued', 'running'].includes(calibData?.job?.status);
      if (!running) clearTimeout(calibTimer);
      calibDialog.close();
    }; });
    if (!btn || !dialog) return;
    btn.addEventListener('click', () => { openAbout(); });
    dialog.querySelectorAll('[data-close-about]').forEach((item) => { item.onclick = () => dialog.close(); });
    $('aboutOpenData').onclick = async () => {
      try {
        const result = await readJson(await fetch('/api/about/open-data', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }));
        if (!result.opened) toast('打开失败：' + (result.error || '未知原因'), 2200);
      } catch (error) { toast(`打开失败：${error.message}`, 2200); }
    };
    $('aboutCopy').onclick = async () => {
      const info = dialog._info;
      const text = info
        ? [`拾光撷影 v${info.version}`, `数据目录：${info.dataDir}`, `识别引擎：${info.runtime === 'bundled' ? '内置 Python' : '系统 Python'}${info.python ? '（' + info.python + '）' : ''}`, `模型：${info.models?.face ? 'YuNet+SFace' : '人脸缺失'} / ${info.models?.clip ? 'CLIP 已就绪' : 'CLIP 缺失'}`, `索引：${info.sources} 个文件源 / ${info.assets} 项媒体`, `服务：127.0.0.1:${info.port}`, `Electron：${info.electron || '—'} / Node ${info.node}`].join('\n')
        : '拾光撷影：版本信息读取失败';
      try { await navigator.clipboard.writeText(text); toast('诊断信息已复制', 1400); }
      catch {
        const area = document.createElement('textarea');
        area.value = text; area.style.position = 'fixed'; area.style.opacity = '0';
        document.body.appendChild(area); area.select();
        try { document.execCommand('copy'); toast('诊断信息已复制', 1400); } catch { toast('复制失败，请手动选择文本', 2000); }
        area.remove();
      }
    };
    const qr = $('aboutQr');
    if (qr) {
      qr.onclick = () => qr.classList.toggle('zoomed');
      qr.onerror = () => { const box = qr.parentElement; if (box) box.hidden = true; };
    }
    const checkBtn = $('aboutCheckUpdate');
    if (checkBtn) checkBtn.onclick = () => { checkForUpdate({ manual: true }); };
    const auto = $('aboutAutoUpdate');
    if (auto) {
      auto.checked = settings.updateCheck !== false;
      auto.onchange = () => { saveSettings({ updateCheck: auto.checked }); toast(auto.checked ? '已开启每天自动检测更新' : '已关闭自动检测，仅手动检查', 1800); };
    }
  }
  bindAboutUi();
  bindThemeUi();
  // 每天最多自动查一次更新；关掉勾选后只保留手动检查。
  setTimeout(() => {
    if (settings.updateCheck === false) return;
    if (Date.now() - Number(settings.updateCheckAt || 0) < UPDATE_INTERVAL_MS) return;
    checkForUpdate();
  }, 5000);
  // 模型状态不阻塞主流程，独立拉取。
  fetch('/api/inference/status').then(readJson).then(status => { $('modelStatus').textContent = status.modelLoaded ? `模型已加载：${status.provider || '本地 OpenCV'}` : `模型未加载：${status.reason || '请检查模型文件和 Python 依赖'}`; }).catch(() => {});
  (async () => {
    try {
      // 先合并持久化设置，再恢复索引，避免并行竞态导致 lastView/lastSource 未读到。
      await fetch('/api/ui-settings').then(readJson).then(remote => { if (remote && typeof remote === 'object' && Object.keys(remote).length) { Object.assign(settings, remote); applyRuntimeSettings(); applyLayoutWidths(); try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* 忽略 */ } } }).catch(() => {});
      const index = await fetch('/api/index').then(readJson);
      db = {...db, ...index};
      if (!activeSource) { const savedSource = settings.lastSource && (db.sources || []).find(s => s.id === settings.lastSource); const ordered = [...(db.sources || [])].sort((a, b) => String(a.scannedAt || '').localeCompare(String(b.scannedAt || ''))); activeSource = (savedSource || ordered.at(-1) || {}).id || null; }
      if (['browse', 'people'].includes(settings.lastView)) view = settings.lastView;
      if (settings.lastFolder && typeof settings.lastFolder === 'string' && settings.lastFolder !== '.') browsePath = settings.lastFolder;
      syncViewTabs(view);
      resetNavHistory();
      showLatestRecognitionRun(db.assets?.length ? `已恢复 ${db.sources.length} 个文件源，共 ${db.assets.length} 项媒体；当前默认使用最近扫描文件源` : '请先添加文件源');
      render();
      if (view === 'people') scheduleRecogLive(activeSource, 120);
      restoreJobs(); restoreSmartJob(); restoreTasks(); primeSmartCount();
    } catch (error) { setStatus(`读取索引失败：${error.message}`, 'error'); }
  })();
})();


