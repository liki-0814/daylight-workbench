export const httpError = (message, status = 400, details = {}) => Object.assign(new Error(message), { status, ...details });
export async function body(req, limit = 1_000_000) {
  const chunks = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > limit) throw httpError('请求内容过长');
    chunks.push(part);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw httpError('请求内容必须是有效的 JSON'); }
}
export const send = (res, status, data) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };
