'use strict';

const FBO_RSS_URL = 'https://marciniwuc.com/feed/';

function stripCdata(str) {
  return String(str || '').replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/i, '$1');
}

function decodeEntities(str) {
  return String(str || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)); } catch (_) { return _; }
    })
    .replace(/&#(\d+);/g, (_, d) => {
      try { return String.fromCodePoint(parseInt(d, 10)); } catch (_) { return _; }
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#039;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function stripHtml(str) {
  return String(str || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

function extractTag(block, tagName) {
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const m = block.match(re);
  return m ? decodeEntities(stripCdata(m[1]).trim()) : '';
}

function formatPubDate(raw) {
  if (!raw) return '';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return String(raw).slice(0, 16);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function parseRssFeed(xml, limit = 8) {
  const items = [];
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = itemRe.exec(String(xml || ''))) !== null && items.length < limit) {
    const block = m[1];
    const title = stripHtml(extractTag(block, 'title'));
    const link = extractTag(block, 'link').trim();
    const pubDate = formatPubDate(extractTag(block, 'pubDate'));
    const category = stripHtml(extractTag(block, 'category'));
    const rawDesc = stripHtml(extractTag(block, 'description'));
    const summary = rawDesc.length > 165 ? rawDesc.slice(0, 162).trim() + '…' : rawDesc;

    if (title && /^https?:\/\//i.test(link)) {
      items.push({ title, link, date: pubDate, category, summary });
    }
  }
  return items;
}

async function fetchFboFeed(limit = 8) {
  const res = await fetch(FBO_RSS_URL, {
    method: 'GET',
    headers: { 'User-Agent': 'BudzetDomowy-Local/1.0', 'Accept': 'application/rss+xml, application/xml, text/xml' },
    signal: AbortSignal.timeout(7000)
  });
  if (!res.ok) {
    throw new Error(`Serwer marciniwuc.com zwrócił status ${res.status}.`);
  }
  const xml = await res.text();
  const items = parseRssFeed(xml, limit);
  if (!items.length) {
    throw new Error('Nie znaleziono wpisów w kanale RSS.');
  }
  return { items, fetchedAt: new Date().toISOString() };
}

module.exports = { parseRssFeed, fetchFboFeed, FBO_RSS_URL };
