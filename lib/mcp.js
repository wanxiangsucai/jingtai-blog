// MCP 服务端（Streamable HTTP，单个 POST /mcp 端点）
// 只实现 tools 能力：JSON-RPC 2.0 收请求，密钥走 Authorization: Bearer sk-mcp-xxx
// 零依赖，跟着 server.js 一起跑，不需要另开进程。
const crypto = require('crypto');

const PROTOCOL = '2025-06-18';
const SERVER_INFO = { name: 'wanxiang-static-blog', title: '万象静态博客系统', version: '1.7.0' };

function newKey() {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  const buf = crypto.randomBytes(40);
  for (let i = 0; i < 40; i++) s += abc[buf[i] % abc.length];
  return 'sk-mcp-' + s;
}

// ---------- 工具定义 ----------
const TOOLS = [
  {
    name: 'blog_site_info',
    description: '站点概况：站名、域名、当前模板、文章数、栏目、标签、MCP 是否开启。不确定站点状态时先调这个。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'blog_list_articles',
    description: '列出文章，可按栏目、关键词（标题/正文）、分页筛选。返回每篇的 id、标题、栏目、URL、时间、标签。',
    inputSchema: {
      type: 'object',
      properties: {
        page: { type: 'integer', minimum: 1, description: '页码，默认 1' },
        size: { type: 'integer', minimum: 1, maximum: 50, description: '每页条数，默认 10' },
        cate_id: { type: 'string', description: '栏目 id，如 news；不填就是全部栏目' },
        keyword: { type: 'string', description: '关键词，匹配标题和正文' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'blog_get_article',
    description: '取一篇的完整内容，包括 HTML 正文、SEO 字段、标签 id、URL。写之前先读一遍，避免和已有内容重复。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: '8 位文章 id，如 00000001' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'blog_write_article',
    description:
      '写文章：新建或改写。不带 id 就新建并立刻生成静态页；带 id 就改这一篇。content 传 HTML（<p>、<h2> 都行）。tag 用逗号隔开，没建过的标签会自动建。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '标题，必填' },
        content: { type: 'string', description: '正文 HTML，必填' },
        cate_id: { type: 'string', description: '栏目 id，如 news；不填用第一个栏目' },
        tag: { type: 'string', description: '标签，逗号隔开，如「人工智能,写稿工具」' },
        seo_title: { type: 'string', description: 'SEO 标题，不填用标题' },
        seo_kw: { type: 'string', description: 'SEO 关键词，逗号隔开' },
        intro: { type: 'string', description: 'SEO 描述 / 导语，不填取正文前 150 字' },
        id: { type: 'string', description: '要改的文章 id，新建不要传' },
      },
      required: ['title', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'blog_delete_article',
    description: '删一篇，删完全站重建。这一篇的静态页会一起消失，不可恢复。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: '8 位文章 id' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'blog_list_categories',
    description: '栏目列表，返回 id 和名称。写文章时 cate_id 要用这里的 id。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'blog_list_tags',
    description: '标签列表，返回 id、名称和历史文章数。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'blog_list_templates',
    description: '三套前台模板和当前用的哪套，带预览地址。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'blog_set_template',
    description: '切换前台模板并全站重建。可选 news（资讯）/ food（美食旅游）/ blog（个人博客）。',
    inputSchema: {
      type: 'object',
      properties: { template: { type: 'string', enum: ['news', 'food', 'blog'], description: '模板 key' } },
      required: ['template'],
      additionalProperties: false,
    },
  },
  {
    name: 'blog_rebuild',
    description: '手动全量重建 public/，返回生成了多少页面。改了 config.json 或批量改完数据后调一次。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

// ---------- 工具实现 ----------
function ok(obj) {
  const text = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 1);
  return { content: [{ type: 'text', text }] };
}
function fail(msg) {
  return { content: [{ type: 'text', text: String(msg) }], isError: true };
}
function stamp(ts, ctx) {
  return ctx.build.fmt(ts || Date.now());
}

function call(name, args, ctx) {
  const conf = ctx.getConf();
  const arts = ctx.data.articles;
  const A = args || {};

  if (name === 'blog_site_info') {
    return ok({
      site_name: conf.site_name,
      site_desc: conf.site_desc,
      domain: conf.domain || '',
      template: conf.template,
      articles: arts.length,
      categories: (conf.lanmus || []).map((l) => ({ id: String(l.id), title: l.title })),
      tags: (conf.tags || []).length,
      mcp: conf.mcp_token ? 'enabled' : 'off',
      url: ctx.base,
    });
  }

  if (name === 'blog_list_articles') {
    const page = Math.max(1, parseInt(A.page, 10) || 1);
    const size = Math.min(50, Math.max(1, parseInt(A.size, 10) || 10));
    const kw = String(A.keyword || '').trim().toLowerCase();
    let list = arts.slice().sort((a, b) => (b.created || 0) - (a.created || 0));
    if (A.cate_id) list = list.filter((a) => String(a.cid) === String(A.cate_id));
    if (kw) {
      list = list.filter((a) => {
        const hay = (String(a.title) + ' ' + ctx.build.strip(a.content)).toLowerCase();
        return hay.indexOf(kw) >= 0;
      });
    }
    const total = list.length;
    const rows = list.slice((page - 1) * size, page * size).map((a) => ({
      id: a.id,
      title: a.title,
      cate_id: String(a.cid),
      cate: ctx.lanmuTitle(a.cid),
      url: ctx.build.postPath(conf, a),
      date: stamp(a.created, ctx),
      tags: (a.tags || []).map((t) => {
        const x = (conf.tags || []).find((y) => String(y.id) === String(t));
        return x ? x.title : String(t);
      }),
    }));
    return ok({ total, page, size, list: rows });
  }

  if (name === 'blog_get_article') {
    const a = arts.find((x) => String(x.id) === String(A.id));
    if (!a) return fail('没找到这篇文章：' + A.id);
    return ok({
      id: a.id,
      title: a.title,
      seo_title: a.seo_title,
      seo_kw: a.seo_kw,
      intro: a.seo_desc,
      cate_id: String(a.cid),
      cate: ctx.lanmuTitle(a.cid),
      tag: (a.tags || []).map((t) => {
        const x = (conf.tags || []).find((y) => String(y.id) === String(t));
        return x ? x.title : String(t);
      }).join(','),
      content: a.content,
      created: stamp(a.created, ctx),
      updated: stamp(a.updated, ctx),
      url: ctx.build.postPath(conf, a),
    });
  }

  if (name === 'blog_write_article') {
    const payload = {
      title: A.title,
      content: A.content,
      cid: A.cate_id || A.cate,
      tags: A.tag !== undefined ? A.tag : A.tags,
      seo_title: A.seo_title,
      seo_kw: A.seo_kw,
      seo_desc: A.intro,
    };
    const exist = A.id ? arts.find((x) => String(x.id) === String(A.id)) : null;
    if (A.id && !exist) return fail('要改的文章不存在：' + A.id);
    const art = ctx.saveArticle(payload, exist);
    return ok({
      id: art.id,
      title: art.title,
      cate_id: String(art.cid),
      cate: ctx.lanmuTitle(art.cid),
      url: ctx.build.postPath(conf, art),
      updated: !!exist,
      tags: (art.tags || []).map((t) => {
        const x = (conf.tags || []).find((y) => String(y.id) === String(t));
        return x ? x.title : String(t);
      }),
    });
  }

  if (name === 'blog_delete_article') {
    const had = arts.some((a) => String(a.id) === String(A.id));
    if (!had) return fail('没找到这篇文章：' + A.id);
    ctx.deleteArticle(A.id);
    return ok({ deleted: A.id, msg: '已删除，全站已重建' });
  }

  if (name === 'blog_list_categories') {
    const counts = {};
    for (const a of arts) counts[a.cid] = (counts[a.cid] || 0) + 1;
    return ok(
      (conf.lanmus || []).map((l) => ({
        id: String(l.id),
        title: l.title,
        articles: counts[l.id] || 0,
        url: ctx.build.catPath(conf, l.id),
      }))
    );
  }

  if (name === 'blog_list_tags') {
    const counts = {};
    for (const a of arts) for (const t of a.tags || []) counts[t] = (counts[t] || 0) + 1;
    return ok(
      (conf.tags || []).map((t) => ({
        id: String(t.id),
        title: t.title,
        articles: counts[t.id] || 0,
        url: ctx.build.tagPath(t.id),
      }))
    );
  }

  if (name === 'blog_list_templates') {
    return ok({
      current: conf.template,
      templates: ctx.templates.map((t) => ({
        key: t.key,
        name: t.name,
        desc: t.desc,
        preview: `/preview-${t.key}.html`,
      })),
    });
  }

  if (name === 'blog_set_template') {
    const key = String(A.template || '').trim();
    if (!ctx.templates.some((t) => t.key === key)) return fail('没有这套模板：' + key + '（可选 news / food / blog）');
    const r = ctx.setTemplate(key);
    return ok({ template: key, msg: r.msg, pages: r.pages });
  }

  if (name === 'blog_rebuild') {
    const r = ctx.rebuildAll();
    return ok({ pages: r.pages, msg: `已重建 ${r.pages} 个页面` });
  }

  return null;
}

// ---------- JSON-RPC ----------
function rpcError(id, code, message, data) {
  const error = { code, message };
  if (data) error.data = data;
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error };
}

function handleOne(msg, ctx) {
  const id = msg && msg.id;
  const method = msg && msg.method;
  if (!method) return rpcError(id, -32600, 'Invalid Request');
  const params = (msg && msg.params) || {};

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params.protocolVersion || PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          '这是万象静态博客系统的 MCP 接口。写文章用 blog_write_article，改文章带 id。写完静态页会立刻生成，返回 url 可以直接拼到站点域名后面。',
      },
    };
  }
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  }
  if (method === 'tools/call') {
    const name = params.name;
    if (!TOOLS.some((t) => t.name === name)) return rpcError(id, -32602, 'Unknown tool: ' + name);
    try {
      const r = call(name, params.arguments || {}, ctx);
      if (!r) return rpcError(id, -32601, 'Tool not implemented: ' + name);
      return { jsonrpc: '2.0', id, result: r };
    } catch (e) {
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: e.message }], isError: true } };
    }
  }
  if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } };
  if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } };
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  // notifications/* 和其它通知：没有 id，不用回
  if (String(method).startsWith('notifications/')) return null;
  return rpcError(id, -32601, 'Method not found: ' + method);
}

// 返回 null 表示只有通知，HTTP 层回 202
function handle(payload, ctx) {
  if (Array.isArray(payload)) {
    const out = payload.map((m) => handleOne(m, ctx)).filter(Boolean);
    return out.length ? out : null;
  }
  return handleOne(payload, ctx);
}

module.exports = { PROTOCOL, SERVER_INFO, TOOLS, handle, newKey };
