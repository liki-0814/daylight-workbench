export function createTaskClient({ getSnapshot, getToken, onBusy = () => {}, onCommitted = () => {}, onConflict = () => {}, fetch: request = globalThis.fetch }) {
  let taskUndo = null, busy = false, disposed = false;
  const invalidateUndo = () => { taskUndo = null; };
  const errorFor = (response, data) => Object.assign(new Error(data.error || '任务保存失败，请重试'), { status: response.status, code: data.code, ...data });
  async function send(url, options) {
    const response = await request(url, options);
    let data;
    try { data = await response.json(); } catch { throw Object.assign(new Error('任务写入结果未知，请核对最新状态后再操作'), { unknown: true }); }
    if (!response.ok) throw errorFor(response, data);
    return data;
  }
  async function conflict(error) {
    invalidateUndo();
    try {
      const latest = await send('/api/state', {});
      onCommitted(latest, { source: 'sync', undo: null });
    } catch {   }
    onConflict(error);
  }
  async function run(work) {
    if (disposed || busy) throw new Error(disposed ? '任务客户端已关闭' : '任务正在保存，请稍候');
    busy = true; onBusy(true);
    try { return await work(); }
    catch (error) { if (error.status === 409) await conflict(error); throw error; }
    finally { busy = false; if (!disposed) onBusy(false); }
  }
  function committed(result, undo, source) {
    taskUndo = undo;
    onCommitted(result, { source, undo: taskUndo });
    return result;
  }
  async function saveState(state, { allowUndo = true } = {}) {
    return run(async () => {
      const before = getSnapshot(), saved = structuredClone(before.state);
      try {
        const result = await send('/api/state', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Workbench-Token': getToken(), 'If-Match': String(before.version) }, body: JSON.stringify(state) });
        return committed(result, allowUndo ? { kind: 'snapshot', version: result.version, state: saved } : null, 'put');
      } catch (error) {
        if (!error.status || error.status >= 500) {
          invalidateUndo();
          try { onCommitted(await send('/api/state', {}), { source: 'sync', undo: null }); } catch {   }
          error.message = '保存结果待核对，已尝试读取最新任务；请检查修改后再操作';
        }
        throw error;
      }
    });
  }
  async function undo() {
    const operation = taskUndo;
    if (!operation || getSnapshot().version !== operation.version) { invalidateUndo(); throw new Error('任务已变化，上一次撤销已失效'); }
    return saveState(operation.state, { allowUndo: false });
  }
  return { saveState, undo, invalidateUndo, getUndo: () => taskUndo, dispose() { disposed = true; taskUndo = null; } };
}
