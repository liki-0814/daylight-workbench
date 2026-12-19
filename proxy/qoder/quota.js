import {createHash} from 'node:crypto';
import {readJson, writeJson, serial} from '../shared/store.js';

const USAGE_PATH = '/algo/api/v2/quota/usage';

function amount(value) {
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return undefined;
    value = Number(text);
  }
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? (value === 0 ? 0 : value) : undefined;
}

function bucket(raw, usageType, id, label, totalField) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const unit = raw.unit ?? usageType;
  if (typeof unit !== 'string' || unit.trim().toLowerCase() !== 'credits') return undefined;
  if (id === 'organization' && raw.available === false) return undefined;
  const used = amount(raw.used), remaining = amount(raw.remaining), total = amount(raw[totalField]);
  if (used === undefined || remaining === undefined || total === undefined) return undefined;
  return { id, label, used, remaining, total };
}

export async function fetchCredits(http, session, accountSignal) {
  const deadline = AbortSignal.timeout(15000);
  const signal = accountSignal ? AbortSignal.any([accountSignal, deadline]) : deadline;
  let body;
  try {
    signal.throwIfAborted();
    const response = await http.signedGet(http.algoUrl(USAGE_PATH), session, {signal});
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('upstream request failed');
    }
    body = await response.json();
    signal.throwIfAborted();
    if (body?.success === false || body?.error || (body?.code != null && ![0, '0', 200, '200'].includes(body.code))) {
      throw new Error('upstream rejected quota request');
    }
  } catch {
    if (accountSignal?.aborted) throw Object.assign(new Error('Qoder 账号已切换，请重新请求'), {status:401});
    if (deadline.aborted) throw Object.assign(new Error('Credits 用量获取超时，请稍后重试'), {status:504});
    throw Object.assign(new Error('Credits 用量获取失败，请稍后重试'), {status:502});
  }
  const personal = bucket(body?.userQuota, body?.usageType, 'personal', '个人额度', 'total');
  const organization = bucket(body?.orgResourcePackage, body?.usageType, 'organization', '团队资源包', 'cap');
  const addon = bucket(body?.addOnQuota, body?.usageType, 'addon', '加购额度', 'total');
  const buckets = [];
  if (personal && !(organization && personal.used === 0 && personal.remaining === 0 && personal.total === 0)) buckets.push(personal);
  if (organization) buckets.push(organization);
  if (addon) buckets.push(addon);
  return { buckets, updatedAt: new Date().toISOString() };
}

export class CreditsHistory {
  constructor(file) { this.file = file; this.run = serial(); }
  record(identity, snapshot) {
    return this.run(async () => {
      const owner = createHash('sha256').update(identity).digest('hex');
      const saved = await readJson(this.file, { accounts: {} });
      const now = Date.parse(snapshot.updatedAt), cutoff = now - 30 * 86400000;
      const accounts = Object.fromEntries(Object.entries(saved.accounts).map(([key, rows]) => [key, rows.filter(row => Date.parse(row.updatedAt) >= cutoff)]).filter(([, rows]) => rows.length));
      const rows = accounts[owner] || [];
      if (snapshot.buckets.length) {
        if (rows.length && Math.floor(Date.parse(rows.at(-1).updatedAt) / 3600000) === Math.floor(now / 3600000)) rows.pop();
        rows.push(snapshot);
      }
      accounts[owner] = rows.slice(-721);
      const bounded = Object.fromEntries(Object.entries(accounts).sort((a, b) => Date.parse(b[1].at(-1)?.updatedAt || 0) - Date.parse(a[1].at(-1)?.updatedAt || 0)).slice(0, 10));
      await writeJson(this.file, { accounts: bounded });
      return { ...snapshot, history: accounts[owner] };
    });
  }
}
