#!/usr/bin/env node
/**
 * onefish-web-search MCP server：web_search（Bing HTML）+ web_fetch（网页转纯文本）。
 * 无 API key；Node >= 22 全局 fetch。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const TIMEOUT_MS = 15000;

function decodeEntities(text) {
  return text
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)));
}

function stripTags(html) {
  return decodeEntities(html.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
}

async function fetchText(url, { method = 'GET', body, headers = {} } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method,
      body,
      signal: controller.signal,
      headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6', ...headers },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

function parseBingHtml(html) {
  const results = [];
  // Bing 国际/国内版结果块：<li class="b_algo"> … <h2><a href="…">标题</a></h2> … <p>摘要</p>
  const blockRe = /<li class="b_algo"[\s\S]*?<\/li>/g;
  let block;
  while ((block = blockRe.exec(html)) !== null) {
    const seg = block[0];
    const linkMatch = /<h2[^>]*><a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(seg);
    if (!linkMatch) continue;
    const url = decodeEntities(linkMatch[1]);
    const title = stripTags(linkMatch[2]);
    const snippetMatch = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(seg);
    const snippet = snippetMatch ? stripTags(snippetMatch[1]) : '';
    if (title && /^https?:\/\//.test(url)) results.push({ title, url, snippet });
  }
  return results;
}

function htmlToText(html) {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  ).replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

const server = new McpServer({ name: 'onefish-web-search', version: '0.1.0' });

server.tool(
  'web_search',
  '联网搜索：用 Bing 搜关键词，返回标题/链接/摘要列表',
  {
    query: z.string().min(1).describe('搜索关键词'),
    limit: z.number().int().min(1).max(10).default(5).describe('返回条数，默认 5'),
  },
  async ({ query, limit }) => {
    try {
      const url = `https://cn.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-hans`;
      const html = await fetchText(url, { headers: { 'Accept': 'text/html' } });
      const results = parseBingHtml(html).slice(0, limit);
      if (!results.length) {
        return { content: [{ type: 'text', text: `「${query}」没有搜到结果（页面可能被反爬拦了），换个词试试。` }] };
      }
      const text = results
        .map((item, i) => `${i + 1}. ${item.title}\n   ${item.url}\n   ${item.snippet}`)
        .join('\n');
      return { content: [{ type: 'text', text }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `搜索失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'web_fetch',
  '抓取网页并转成纯文本正文',
  {
    url: z.string().url().describe('要抓的网页地址（http/https）'),
    maxChars: z.number().int().min(500).max(50000).default(8000).describe('最多返回的字符数，默认 8000'),
  },
  async ({ url, maxChars }) => {
    try {
      const html = await fetchText(url);
      const text = htmlToText(html).slice(0, maxChars);
      if (!text) return { content: [{ type: 'text', text: '抓到了页面但没提取到正文（可能是纯 JS 渲染页）。' }] };
      return { content: [{ type: 'text', text }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `抓取失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

await server.connect(new StdioServerTransport());
