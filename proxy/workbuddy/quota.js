import {quotaNumber} from '../shared/quota.js';

const invalid = () => Object.assign(Error('WorkBuddy 积分数据不完整，请刷新重试'), {status:502});

export function personalCredits(result) {
  const packages = result?.data?.Packages;
  if (result?.code !== 0 || !Array.isArray(packages)) throw invalid();
  let limit = 0, remaining = 0, found = false;
  for (const item of packages) {
    if (!item?.CapacityUnit) throw invalid();
    if (item.CapacityUnit !== 'credits') continue;
    const size = quotaNumber(item.CycleTotalCapacity);
    const left = quotaNumber(item.CycleRemainCapacity);
    if (size === undefined || left === undefined || left > size) throw invalid();
    limit += size;
    remaining += left;
    found = true;
  }
  return {checkedAt:new Date().toISOString(), buckets:found ? [
    {id:'personal', name:'个人积分', unit:'credits', limit, remaining}
  ] : []};
}
