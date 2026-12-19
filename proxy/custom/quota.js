import {quotaNumber} from '../shared/quota.js';

const balanceURL = 'https://api.deepseek.com/user/balance';
const failed = () => Object.assign(Error('DeepSeek 余额查询失败，请检查密钥或稍后重试'), {status:502});
const active = key => key.enabled !== false && key.hasKey;

export function supportsBalance(source) {
  return source.enabled && source.auth === 'bearer' &&
    /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/i.test(source.baseUrl) &&
    source.keys.some(active);
}

export async function readBalance(owner, source, signal) {
  if (!supportsBalance(source)) throw failed();
  const buckets = [];
  for (const [index, key] of source.keys.entries()) {
    if (!active(key)) continue;
    signal.throwIfAborted();
    await owner.requireCurrent(source, key, false);
    const {value} = await owner.credentials(source, key);
    if (!value) throw failed();
    let result;
    try {
      const response = await owner.fetchImpl(balanceURL, {
        method:'GET', redirect:'error', signal,
        headers:{Accept:'application/json', Authorization:'Bearer '+value}
      });
      if (!response.ok) { await response.body?.cancel(); throw failed(); }
      result = await response.json();
    } catch { throw failed(); }
    const balances = result?.balance_infos;
    if (!Array.isArray(balances) || !balances.length) throw failed();
    for (const balance of balances) {
      const unit = balance?.currency, remaining = quotaNumber(balance?.total_balance);
      if (!['CNY','USD'].includes(unit) || remaining === undefined) throw failed();
      buckets.push({id:`balance-${index}-${unit}`, name:source.keys.length > 1 ? `Key ${index+1} · 账户余额` : '账户余额', unit, remaining});
    }
  }
  const current = (await owner.list()).find(s => s.id === source.id);
  signal.throwIfAborted();
  if (!current || current.revision !== source.revision || !supportsBalance(current)) throw failed();
  return {checkedAt:new Date().toISOString(), buckets};
}
