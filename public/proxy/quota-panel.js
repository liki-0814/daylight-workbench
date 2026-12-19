import { refreshButton, setRefreshState, sectionHeading } from '../components/section.js';
import { esc } from '../components/html.js';
import { createProgressMeter } from '../components/progress-meter.js';

const STALE_AFTER_MS = 10 * 60 * 1000;
const number = value => value.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
const units = { credits: 'Credits', tokens: 'Tokens', requests: '次' };
const plans = {
  individual: 'Copilot Pro',
  individual_pro: 'Copilot Pro+',
  individual_max: 'Copilot Max',
  business: 'Copilot Business',
  enterprise: 'Copilot Enterprise',
  free: 'Copilot Free',
};
const isCustomSource = source => source?.kind === 'custom' || String(source?.id || '').startsWith('custom:');

function resetLabel(value) {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return '';
  const minutes = Math.ceil((time - Date.now()) / 60000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const relative = minutes <= 0
    ? '即将重置'
    : days
      ? `${days} 天 ${hours} 小时后重置`
      : hours
        ? `${hours} 小时 ${minutes % 60} 分钟后重置`
        : `${minutes} 分钟后重置`;
  return `<span title="${esc(new Date(time).toLocaleString('zh-CN'))}">${esc(relative)}</span>`;
}

function checkedInfo(snapshot) {
  const time = Date.parse(snapshot?.checkedAt || '');
  if (!Number.isFinite(time)) return { text: '', stale: Boolean(snapshot?.stale) };
  const date = new Date(time);
  return {
    text: date.toLocaleTimeString('zh-CN'),
    title: date.toLocaleString('zh-CN'),
    stale: Boolean(snapshot?.stale) || Date.now() - time > STALE_AFTER_MS,
  };
}

function formatAmount(bucket) {
  if (['CNY', 'USD'].includes(bucket.unit) && Number.isFinite(bucket.remaining)) {
    return bucket.remaining.toLocaleString('zh-CN', {minimumFractionDigits: 2, maximumFractionDigits: 6}) + ' ' + bucket.unit;
  }
  const unit = units[bucket.unit];
  if (!unit) return '';
  if (Number.isFinite(bucket.remaining)) {
    return `剩余 ${number(bucket.remaining)}${bucket.limit > 0 ? ' / ' + number(bucket.limit) : ''} ${unit}`;
  }
  if (Number.isFinite(bucket.used)) {
    return `已用 ${number(bucket.used)}${bucket.limit > 0 ? ' / ' + number(bucket.limit) : ''} ${unit}`;
  }
  if (Number.isFinite(bucket.limit)) {
    return `总额 ${number(bucket.limit)} ${unit}`;
  }
  return '';
}

export function renderQuota(snapshot) {
  const buckets = snapshot?.buckets || [];
  const unlimited = buckets.filter(b => b.unlimited);
  const metered = buckets.filter(b => !b.unlimited);
  return metered.map(b => {
    const percent = b.usedPercent;
    const known = Number.isFinite(percent);
    const remaining = known ? Math.max(0, Math.min(100, 100 - percent)) : undefined;
    const exhausted = (known && remaining === 0) || b.remaining === 0;
    const low = known && remaining > 0 && remaining <= 15;
    const label = [b.name || b.id, b.period].filter(Boolean).join(' · ');
    const amount = formatAmount(b);
    const tone = exhausted ? 'exhausted' : low ? 'low' : '';
    const valueText = known ? `${esc(number(remaining))}%` : '';
    const badge = b.remaining === 0 && !b.limit
      ? '<span class="proxy-quota-badge">暂无可用额度</span>'
      : exhausted ? '<span class="proxy-quota-badge is-exhausted">已用尽</span>' : '';
    return `<div class="proxy-quota-window${exhausted ? ' is-exhausted' : ''}">`
      + `<div class="proxy-quota-window-heading"><span>${esc(label)}</span>`
      + `${known || badge ? `<span class="proxy-quota-window-value">${valueText ? `<strong>${valueText}</strong>` : ''}${badge}</span>` : ''}</div>`
      + `${known ? `<div${tone ? ` data-tone="${tone}"` : ''} data-quota-progress data-value="${remaining / 100}" data-label="${esc(label)}剩余 ${esc(number(remaining))}%"></div>` : ''}`
      + `<div class="proxy-quota-window-meta">${resetLabel(b.resetsAt)}${amount ? `<span>${esc(amount)}</span>` : ''}</div>`
      + `</div>`;
  }).join('') + (unlimited.length ? `<p class="proxy-quota-unlimited">${unlimited.map(b => esc(b.name || b.id) + '：不限量').join(' · ')}</p>` : '');
}

function renderStateNote({ tone, badge, text, role = 'status' }) {
  return `<div class="proxy-quota-state is-${esc(tone)}" role="${esc(role)}">`
    + `<span class="proxy-quota-badge is-${esc(tone)}">${esc(badge)}</span>`
    + `<p>${esc(text)}</p>`
    + `</div>`;
}

function renderAccountRow(row) {
  const source = row.source;
  const account = source.account;
  const accountLabel = [account?.login, account?.organization, account?.uid].filter(Boolean).join(' · ');
  const plan = source.id === 'copilot' ? plans[row.snapshot?.plan] : undefined;
  const supported = Boolean(source.capabilities?.quota);
  const content = supported ? renderQuota(row.snapshot || {}) : '';
  const checked = supported ? checkedInfo(row.snapshot) : { text: '', stale: false };

  let body;
  if (!supported) {
    body = renderStateNote({
      tone: 'unsupported',
      badge: '暂不支持查询',
      text: '当前来源未接入统一额度接口，请前往对应服务商后台查看。',
    });
  } else if (row.loading && !content) {
    body = renderStateNote({
      tone: 'loading',
      badge: '读取中',
      text: '正在向来源查询额度…',
    });
  } else if (row.error && content) {
    body = `${content}${renderStateNote({
      tone: 'error',
      badge: '刷新失败',
      text: checked.text ? `刷新失败，当前显示 ${checked.text} 的上次快照；请点击刷新重试。` : '刷新失败，当前显示上次快照；请点击刷新重试。',
      role: 'alert',
    })}`;
  } else if (row.error) {
    body = renderStateNote({
      tone: 'error',
      badge: '读取失败',
      text: '暂时无法获取额度，请点击刷新重试。',
      role: 'alert',
    });
  } else if (content) {
    body = `${content}${checked.stale ? renderStateNote({
      tone: 'stale',
      badge: '快照较早',
      text: '当前数据采集时间较早，可点击刷新获取最新额度。',
    }) : ''}`;
  } else {
    body = renderStateNote({
      tone: 'empty',
      badge: '未返回数据',
      text: '服务商未提供额度，请稍后刷新或前往服务商后台查看。',
    });
  }

  return `<article class="proxy-quota-account" data-quota-source="${esc(source.id)}" data-quota-state="${esc(!supported ? 'unsupported' : row.loading && !content ? 'loading' : row.error ? 'error' : content ? (checked.stale ? 'stale' : 'ready') : 'empty')}">`
    + `<div class="proxy-quota-identity">`
    + `<strong>${esc(source.name)}</strong>`
    + `${accountLabel ? `<span>${esc(accountLabel)}</span>` : ''}`
    + `${plan ? `<span>${esc(plan)}</span>` : ''}`
    + `${checked.text ? `<small title="${esc(checked.title)}">更新于 ${esc(checked.text)}${checked.stale ? ' · 较早' : ''}</small>` : ''}`
    + `</div>`
    + `<div class="proxy-quota-windows">${body}</div>`
    + `</article>`;
}

function renderCustomRow(source) {
  return `<article class="proxy-quota-custom-row" data-quota-custom-source="${esc(source.id)}">`
    + `<div class="proxy-quota-identity"><strong>${esc(source.name)}</strong><span>自定义来源</span></div>`
    + `<div class="proxy-quota-custom-note"><span class="proxy-quota-badge is-unsupported">无统一接口</span><span>请在对应服务商后台查看</span></div>`
    + `</article>`;
}

export function createQuotaPage({ store }) {
  const root = document.createElement('section');
  root.id = 'proxy-panel-quota';
  root.className = 'proxy-provider-page';
  root.hidden = true;
  root.setAttribute('role', 'tabpanel');
  root.setAttribute('aria-labelledby', 'proxy-tab-quota');
  root.innerHTML = `<div class="workspace proxy-workspace">`
    + `<section class="proxy-panel proxy-quota-panel">`
    + `${sectionHeading({ title: '账户额度', description: '显示服务商返回的可用余额，包含其他客户端的使用。', actions: refreshButton({ ariaLabel: '刷新账户额度', attrs: { 'data-refresh-quota': true } }) })}`
    + `<div class="proxy-quota-columns" aria-hidden="true" data-quota-columns hidden><span>来源与账号</span><span>剩余额度与状态</span></div>`
    + `<div data-quota-accounts aria-busy="false"></div>`
    + `<p class="proxy-quota-empty" role="status" data-quota-empty></p>`
    + `<section class="proxy-quota-custom" data-quota-custom aria-label="自定义来源额度说明" hidden>`
    + `<div class="proxy-quota-custom-heading"><h3>自定义来源</h3><span>以下来源无统一额度接口，余额请在服务商后台查看。</span></div>`
    + `<div data-quota-custom-list></div>`
    + `</section>`
    + `</section></div>`;

  const list = root.querySelector('[data-quota-accounts]');
  const columns = root.querySelector('[data-quota-columns]');
  const empty = root.querySelector('[data-quota-empty]');
  const customSection = root.querySelector('[data-quota-custom]');
  const customList = root.querySelector('[data-quota-custom-list]');
  const refresh = root.querySelector('[data-refresh-quota]');
  const rows = new Map();
  let customSources = [];
  let visible = false;
  let disposed = false;
  let timer;
  let focusAfterRefresh = false;

  function paint() {
    if (disposed || !visible) return;
    const accountRows = [...rows.values()];
    list.innerHTML = accountRows.map(renderAccountRow).join('');
    for (const slot of list.querySelectorAll('[data-quota-progress]')) {
      const meter = createProgressMeter({ label: slot.dataset.label });
      meter.setValue(Number(slot.dataset.value), slot.dataset.label);
      slot.append(meter.element);
    }
    columns.hidden = accountRows.length === 0;
    customSection.hidden = customSources.length === 0;
    customList.innerHTML = customSources.map(renderCustomRow).join('');

    const loading = accountRows.some(row => row.loading);
    setRefreshState(refresh, { loading });
    list.setAttribute('aria-busy', String(loading));
    if (!loading && focusAfterRefresh) {
      focusAfterRefresh = false;
      if (document.activeElement === document.body || document.activeElement === refresh) {
        refresh.focus({ preventScroll: true });
      }
    }

    const hasAny = accountRows.length > 0 || customSources.length > 0;
    empty.hidden = hasAny;
    if (!hasAny) {
      empty.textContent = store.error ? '账户状态读取失败，请点击刷新重试。' : '登录或配置账号后，在这里查看额度状态。';
    }
  }

  async function load(row, force = false) {
    if (!row.source.capabilities?.quota) return;
    if (row.loading || (!force && Date.now() - row.at < 60000)) return;
    row.loading = true;
    row.at = Date.now();
    paint();
    try {
      const snapshot = await store.resource(row.source.id, 'quota', { refresh: force, ttl: 60000 });
      if (disposed || rows.get(row.source.id) !== row) return;
      if (snapshot) {
        row.snapshot = snapshot;
        row.error = false;
      } else {
        row.at = 0;
      }
    } catch (error) {
      if (!disposed && rows.get(row.source.id) === row && error.name !== 'AbortError') {
        row.error = true;
      }
    } finally {
      if (!disposed && rows.get(row.source.id) === row) {
        row.loading = false;
        paint();
      }
    }
  }

  function sync(force = false) {
    if (disposed || !visible || document.hidden) return;
    const active = store.sources.filter(s => s.configured || s.connected);
    const accounts = active.filter(s => !isCustomSource(s) || s.capabilities?.quota);
    customSources = active.filter(s => isCustomSource(s) && !s.capabilities?.quota);
    const ids = new Set(accounts.map(s => s.id));
    for (const id of rows.keys()) {
      if (!ids.has(id)) rows.delete(id);
    }
    for (const source of accounts) {
      let row = rows.get(source.id);
      if (!row || row.source.identityKey !== source.identityKey || row.source.revision !== source.revision) {
        row = { source, at: 0, loading: false, error: false, snapshot: undefined };
        rows.set(source.id, row);
      } else {
        row.source = source;
      }
      if (source.capabilities?.quota) void load(row, force);
    }
    paint();
  }

  refresh.onclick = async () => {
    const restore = document.activeElement === refresh;
    await store.refresh();
    focusAfterRefresh = restore;
    sync(true);
  };
  const unsubscribe = store.subscribe(() => sync());
  const onVisibility = () => { if (!document.hidden) sync(); };
  document.addEventListener('visibilitychange', onVisibility);

  return {
    element: root,
    setVisible(value) {
      visible = value;
      root.hidden = !value;
      clearInterval(timer);
      if (value) {
        sync();
        timer = setInterval(sync, 60000);
      }
    },
    dispose() {
      disposed = true;
      clearInterval(timer);
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisibility);
      rows.clear();
      customSources = [];
    },
  };
}
