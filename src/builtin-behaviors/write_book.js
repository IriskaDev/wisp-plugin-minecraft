export const meta = {
  name: 'write_book',
  description: '在书与笔（writable_book）中书写多页内容、签署为成书（written_book），或阅读背包中与讲台（lectern）上的书籍内容。',
  params: {
    mode: {
      type: 'string',
      default: 'write',
      description: '操作模式：write（写入草稿）/ sign（签署成书，需 title）/ read（阅读背包书籍或讲台上的书）',
    },
    pages: {
      type: 'array',
      description: '可选：页面文本数组（最多 100 页）',
    },
    text: {
      type: 'string',
      default: '',
      description: '可选：单字符串正文（可用 \\n---\\n 分页）',
    },
    title: {
      type: 'string',
      default: '',
      description: '可选：sign 模式成书标题（最多 32 字符）；read 模式可作标题筛选',
    },
    author: {
      type: 'string',
      default: '',
      description: '可选：sign 模式作者名（默认角色名）',
    },
    position: {
      type: 'object',
      description: '可选：read 模式下指定讲台（lectern）坐标 { x, y, z }',
    },
    searchRadius: {
      type: 'number',
      default: 16,
      description: 'read 模式未指定讲台坐标且背包无书时的搜索半径（格，4–32，默认 16）',
    },
  },
};

const isOk = (r) => Boolean(r) && r.ok !== false && (!r.outcome || r.outcome === 'success');

function parsePos(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  const z = Number(raw.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

export async function run(api, params) {
  const p = params && typeof params === 'object' ? params : {};
  if (typeof api.actions.writeBook !== 'function') {
    return { ok: false, outcome: 'failure', reason: 'write_book_unavailable' };
  }

  const mode = p.mode === 'sign' ? 'sign' : p.mode === 'read' ? 'read' : 'write';
  const title = typeof p.title === 'string' ? p.title.trim() : '';
  const author = typeof p.author === 'string' ? p.author.trim() : '';
  const searchRadius = Math.max(4, Math.min(32, Number(p.searchRadius ?? 16) || 16));

  if (mode === 'read') {
    let lecternPos = parsePos(p.position);
    if (!lecternPos) {
      const inv = typeof api.sense.inventory === 'function' ? await api.sense.inventory() : null;
      const items = Array.isArray(inv?.items) ? inv.items : [];
      const hasBook = items.some((it) => it && (it.name === 'written_book' || it.name === 'writable_book'));
      if (!hasBook && typeof api.sense.findUtilityBlock === 'function') {
        const f = await api.sense.findUtilityBlock({ kind: 'lectern', maxDistance: searchRadius });
        if (f?.found && f.position) lecternPos = parsePos(f.position);
      }
    }
    if (lecternPos && typeof api.actions.moveNear === 'function') {
      const v = typeof api.sense.vitals === 'function' ? await api.sense.vitals() : null;
      const d = v?.position
        ? Math.hypot(v.position.x - (lecternPos.x + 0.5), v.position.y - (lecternPos.y + 0.5), v.position.z - (lecternPos.z + 0.5))
        : 99;
      if (d > 3.6) {
        await api.actions.moveNear({
          position: { x: lecternPos.x + 0.5, y: lecternPos.y + 0.5, z: lecternPos.z + 0.5 },
          distance: 2.6,
          timeoutMs: 8000,
        });
        if (api.aborted) return { ok: false, outcome: 'aborted', reason: 'aborted' };
      }
    }
    const res = await api.actions.writeBook({
      mode: 'read',
      ...(lecternPos ? { position: lecternPos } : {}),
      ...(title ? { title } : {}),
    });
    return isOk(res)
      ? { ok: true, outcome: 'success', ...res }
      : { ok: false, outcome: res?.outcome || 'failure', reason: res?.reason || 'read_book_failed', ...(res?.detail ? { detail: res.detail } : {}) };
  }

  const pages = Array.isArray(p.pages) && p.pages.length > 0
    ? p.pages.map((x) => String(x ?? ''))
    : typeof p.text === 'string' && p.text.length > 0
      ? p.text.split(/\n---\n/)
      : [];

  const res = await api.actions.writeBook({
    mode,
    pages,
    ...(title ? { title } : {}),
    ...(author ? { author } : {}),
  });
  return isOk(res)
    ? { ok: true, outcome: 'success', ...res }
    : { ok: false, outcome: res?.outcome || 'failure', reason: res?.reason || 'write_book_failed', ...(res?.detail ? { detail: res.detail } : {}) };
}
