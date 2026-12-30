const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// ===== 設定エリア =====
const CHANNEL_ID = process.env.YOUTUBE_CHANNEL_ID;
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY;
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL;
const BUFFER_API_KEY = process.env.BUFFER_API_KEY;
const BUFFER_CHANNEL_ID = process.env.BUFFER_CHANNEL_ID;
const BLUESKY_HANDLE = process.env.BLUESKY_HANDLE;
const BLUESKY_APP_PASSWORD = process.env.BLUESKY_APP_PASSWORD;

// 実行モード（ワークフロー手動実行の dry_run 入力と連動）
const DRY_RUN = process.env.DRY_RUN === 'true';

// 通信タイムアウト・リトライ設定
const FETCH_TIMEOUT_MS = 15000;
const IMAGE_FETCH_TIMEOUT_MS = 10000;
const SHORTS_CHECK_TIMEOUT_MS = 5000;
const RETRY_DELAY_MS = 3000;

// 大量誤爆防止ストッパー設定
const MAX_ITEM_AGE_HOURS = 24; // 公開からこの時間より古い項目はスキップ（0で無効）
const MAX_POSTS_PER_RUN = 3; // 1回の実行で投稿する最大件数（超過分は次回に繰り越し）
const STOP_ON_MISSING_LAST_ID = true; // lastIdが最新一覧に見つからない異常時は停止してDiscord警告

// YouTube設定（Data API v3）
const YOUTUBE_API_MAX_RESULTS = 15; // 1回の取得件数（最大50、消費は常に1ユニット）
const EXCLUDE_SHORTS = true; // ショート動画を除外する場合は true
const YOUTUBE_LATEST_ONLY = true; // 複数本を同時検知したとき最新の1本だけ投稿する場合は true
const YOUTUBE_STATE_FILE = 'last_video_id.txt';
const YOUTUBE_DRAFT_MODE = false; // 本番運用は false（下書きテスト時のみ true）

// WordPress設定
const WP_ENABLED = true; // WordPress監視を有効にする場合は true
const WP_RSS_URL = 'https://smartgamecap.net/?feed=rss2&cat=-264,-265';
const WP_STATE_FILE = 'last_wp_id.txt';
const WP_DRAFT_MODE = false; // 本番運用は false（下書きテスト時のみ true）

// X（Buffer）文字数設定
const X_MAX_WEIGHTED_LENGTH = 280; // X標準の重み付き上限
const X_URL_WEIGHTED_LENGTH = 23; // t.co換算のURL文字数

// Bluesky設定（Blueskyに下書きAPIはないため、本番有効時は即投稿されます）
const BLUESKY_ENABLED = true; // 一時停止したい場合は false
const BLUESKY_SERVICE = 'https://bsky.social'; // 公式PDS利用時はこのまま
const BLUESKY_MAX_GRAPHEMES = 300;
const BLUESKY_ATTACH_CARD = true; // OGP/サムネイル付きリンクカードを添付する場合は true
const BLUESKY_MAX_BLOB_BYTES = 1000000; // Blueskyのembed.external用thumb上限（1MB）
const EMBED_MAX_DESC_GRAPHEMES = 200; // リンクカード説明文の最大長

// 1MB超えOGP画像の自動リサイズ・JPEG圧縮設定
const AUTO_RESIZE_IMAGE = true; // 圧縮する場合は true
const IMAGE_MAX_DOWNLOAD_BYTES = 15 * 1024 * 1024; // 圧縮前の取得上限（15MB）
const SHARP_PACKAGE = 'sharp@0.33'; // Node.js 20系対応の安定版
const SHARP_INSTALL_DIR = path.join(os.tmpdir(), 'bsky-sharp');
const COMPRESS_PROFILES = [
  { width: 1200, quality: 85 },
  { width: 1200, quality: 75 },
  { width: 1200, quality: 65 },
  { width: 1000, quality: 65 },
  { width: 800, quality: 60 },
  { width: 640, quality: 50 }
];

// Discord成功通知の自動削除設定
const AUTO_DELETE_SUCCESS = true; // 全送信が成功した通知だけ自動削除（失敗通知・警告は残る）
const DELETE_AFTER_HOURS = 24; // 削除までの時間（時間単位）
const DELETE_QUEUE_FILE = 'pending_deletes.json';

// タイトルに応じたハッシュタグのルール（上から優先判定・共通）
const RULES = [
  {
    keywords: ['エンドフィールド', 'Endfield'],
    tags: ['#アークナイツエンドフィールド', '#エンドフィールド']
  },
  {
    keywords: ['白銀の城', 'Silver Palace'],
    tags: ['#白銀の城']
  },
  {
    keywords: ['無限大ANANTA', 'ANANTA'],
    tags: ['#無限大ANANTA', '#ANANTA']
  },
  {
    keywords: ['Neverness to Everness', 'NTE', '異環'],
    tags: ['#NTE', '#NevernesstoEverness']
  },
  {
    keywords: ['アークナイツ', '明日方舟', 'Arknights'],
    tags: ['#アークナイツ']
  }
];

// どのキーワードにも一致しなかった場合のデフォルトタグ（不要なら []）
const YOUTUBE_DEFAULT_TAGS = ['#YouTube'];
const WP_DEFAULT_TAGS = [];
// =====================

const utf8Encoder = new TextEncoder();
const graphemeSegmenter = new Intl.Segmenter('ja', { granularity: 'grapheme' });
const READ_RETRY_STATUSES = [429, 500, 502, 503, 504];
const WRITE_RETRY_STATUSES = [429, 502, 503, 504];
let cachedSharp = null;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function parseRetryDelayMs(res) {
  const retryAfter = res.headers.get('retry-after');
  if (retryAfter) {
    const sec = Number(retryAfter);
    if (!Number.isNaN(sec) && sec > 0 && sec <= 10) {
      return sec * 1000;
    }
  }
  return RETRY_DELAY_MS;
}

async function fetchWithRetry(url, options, config) {
  const label = config && config.label ? config.label : 'HTTP';
  const timeoutMs = config && config.timeoutMs ? config.timeoutMs : FETCH_TIMEOUT_MS;
  const isWrite = Boolean(config && config.isWrite);
  const retryStatuses = isWrite ? WRITE_RETRY_STATUSES : READ_RETRY_STATUSES;
  const maxAttempts = 2;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const reqOptions = Object.assign({}, options, {
      signal: AbortSignal.timeout(timeoutMs)
    });

    try {
      const res = await fetch(url, reqOptions);
      if (attempt < maxAttempts && retryStatuses.includes(res.status)) {
        const waitMs = parseRetryDelayMs(res);
        console.log(
          '[' + label + '] 一時エラー HTTP ' + res.status + ' のため ' + waitMs + 'ms 後に再試行します'
        );
        try {
          await res.text();
        } catch (drainErr) {
          // 応答破棄エラーは無視
        }
        await sleep(waitMs);
        continue;
      }
      return res;
    } catch (err) {
      if (attempt < maxAttempts && !isWrite) {
        console.log(
          '[' + label + '] 通信エラー (' + err.message + ') のため ' + RETRY_DELAY_MS + 'ms 後に再試行します'
        );
        await sleep(RETRY_DELAY_MS);
        continue;
      }
      throw err;
    }
  }
}

function stripCdata(str) {
  const trimmed = str.trim();
  const prefix = '<![CDATA[';
  const suffix = ']]>';
  if (trimmed.startsWith(prefix) && trimmed.endsWith(suffix)) {
    return trimmed.slice(prefix.length, -suffix.length).trim();
  }
  return trimmed;
}

function decodeXml(str) {
  return stripCdata(str)
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function stripHtmlTags(str) {
  return str
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
}

function firstMatch(block, regex) {
  const m = block.match(regex);
  return m ? m[1] : undefined;
}

function parseDateMs(raw) {
  if (!raw) return null;
  const ms = Date.parse(decodeXml(raw));
  return Number.isNaN(ms) ? null : ms;
}

function isItemTooOld(item, nowMs) {
  if (MAX_ITEM_AGE_HOURS <= 0) return false;
  if (item.publishedAtMs === null) return false;
  return nowMs - item.publishedAtMs > MAX_ITEM_AGE_HOURS * 60 * 60 * 1000;
}

function pickLatestByPublishedAt(items) {
  let best = items[0];
  for (let i = 1; i < items.length; i++) {
    const candidate = items[i];
    if (candidate.publishedAtMs === null) continue;
    if (best.publishedAtMs === null) {
      best = candidate;
      continue;
    }
    if (candidate.publishedAtMs > best.publishedAtMs) {
      best = candidate;
    }
  }
  return best;
}

function utf8ByteLength(str) {
  return utf8Encoder.encode(str).length;
}

function splitGraphemes(str) {
  return Array.from(graphemeSegmenter.segment(str), s => s.segment);
}

function normalizeText(str, maxGraphemes) {
  if (!str) return '';
  const collapsed = str.replace(/\s+/g, ' ').trim();
  if (!maxGraphemes) return collapsed;
  const parts = splitGraphemes(collapsed);
  if (parts.length <= maxGraphemes) return collapsed;
  return parts.slice(0, maxGraphemes - 1).join('') + '…';
}

function resolveHttpUrl(rawUrl, baseUrl) {
  if (!rawUrl) return '';
  try {
    const u = baseUrl ? new URL(rawUrl, baseUrl) : new URL(rawUrl);
    if (u.protocol === 'https:') return u.toString();
    if (u.protocol === 'http:') return u.toString();
    return '';
  } catch (err) {
    return '';
  }
}

function addUniqueUrl(list, rawUrl, baseUrl) {
  const resolved = resolveHttpUrl(rawUrl, baseUrl);
  if (resolved && !list.includes(resolved)) {
    list.push(resolved);
  }
}

function isAsciiAlphaNum(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  if (code >= 48 && code <= 57) return true;
  if (code >= 65 && code <= 90) return true;
  if (code >= 97 && code <= 122) return true;
  return false;
}

function matchesKeyword(title, kw) {
  const lowerTitle = title.toLowerCase();
  const lowerKw = kw.toLowerCase();
  const needsWordBoundary = /^[a-z0-9 ]+$/.test(lowerKw);

  if (!needsWordBoundary) {
    return lowerTitle.includes(lowerKw);
  }

  let pos = lowerTitle.indexOf(lowerKw);
  while (pos !== -1) {
    const before = pos > 0 ? lowerTitle[pos - 1] : '';
    const afterIndex = pos + lowerKw.length;
    const after = afterIndex < lowerTitle.length ? lowerTitle[afterIndex] : '';
    if (!isAsciiAlphaNum(before) && !isAsciiAlphaNum(after)) {
      return true;
    }
    pos = lowerTitle.indexOf(lowerKw, pos + 1);
  }
  return false;
}

function getTagsForTitle(title, defaultTags) {
  const matchedRule = RULES.find(rule =>
    rule.keywords.some(kw => matchesKeyword(title, kw))
  );
  return matchedRule ? matchedRule.tags : defaultTags;
}

function calcCodePointWeightX(cp) {
  if (cp <= 0x10ff) return 1;
  if (cp >= 0x2000 && cp <= 0x200d) return 1;
  if (cp >= 0x2010 && cp <= 0x201f) return 1;
  if (cp >= 0x2032 && cp <= 0x2037) return 1;
  return 2;
}

function calcRawTextWeightX(str) {
  let weight = 0;
  for (const ch of str) {
    weight += calcCodePointWeightX(ch.codePointAt(0));
  }
  return weight;
}

function calcXWeightedLength(text) {
  const urlRegex = /https?:\/\/[^\s<>"]+/g;
  let total = 0;
  let lastIndex = 0;
  let match;

  while ((match = urlRegex.exec(text)) !== null) {
    let url = match[0];
    while (url.length > 0 && /[.,;:!?)]$/.test(url)) {
      url = url.slice(0, -1);
    }
    if (!url) continue;

    if (match.index > lastIndex) {
      total += calcRawTextWeightX(text.slice(lastIndex, match.index));
    }
    total += X_URL_WEIGHTED_LENGTH;
    lastIndex = match.index + url.length;
  }

  if (lastIndex < text.length) {
    total += calcRawTextWeightX(text.slice(lastIndex));
  }
  return total;
}

function buildTweetText(title, link, defaultTags) {
  const hashtags = getTagsForTitle(title, defaultTags).join(' ');
  const suffix = hashtags ? '\n' + link + '\n\n' + hashtags : '\n' + link;
  const fullText = title + suffix;

  if (calcXWeightedLength(fullText) <= X_MAX_WEIGHTED_LENGTH) {
    return { text: fullText, truncated: false };
  }

  const suffixWeight = calcXWeightedLength(suffix);
  const ellipsisWeight = calcRawTextWeightX('…');
  const titleBudget = X_MAX_WEIGHTED_LENGTH - suffixWeight - ellipsisWeight;

  if (titleBudget > 0) {
    const graphemes = splitGraphemes(title);
    let used = 0;
    let acc = '';
    for (const g of graphemes) {
      const w = calcRawTextWeightX(g);
      if (used + w > titleBudget) break;
      acc += g;
      used += w;
    }
    return { text: acc + '…' + suffix, truncated: true };
  }

  const linkOnly = '\n' + link;
  const linkOnlyBudget = X_MAX_WEIGHTED_LENGTH - calcXWeightedLength(linkOnly) - ellipsisWeight;
  if (linkOnlyBudget > 0) {
    const graphemes = splitGraphemes(title);
    let used = 0;
    let acc = '';
    for (const g of graphemes) {
      const w = calcRawTextWeightX(g);
      if (used + w > linkOnlyBudget) break;
      acc += g;
      used += w;
    }
    return { text: acc + '…' + linkOnly, truncated: true };
  }

  return { text: link, truncated: true };
}

function buildBlueskyText(title, link, defaultTags) {
  const hashtags = getTagsForTitle(title, defaultTags).join(' ');
  const suffix = hashtags ? '\n' + link + '\n\n' + hashtags : '\n' + link;
  const fullText = title + suffix;

  if (splitGraphemes(fullText).length <= BLUESKY_MAX_GRAPHEMES) {
    return { text: fullText, truncated: false };
  }

  const maxTitleLen = BLUESKY_MAX_GRAPHEMES - splitGraphemes(suffix).length;
  if (maxTitleLen > 1) {
    return {
      text: splitGraphemes(title).slice(0, maxTitleLen - 1).join('') + '…' + suffix,
      truncated: true
    };
  }

  return {
    text: splitGraphemes(fullText).slice(0, BLUESKY_MAX_GRAPHEMES).join(''),
    truncated: true
  };
}

function buildBlueskyFacets(text) {
  const facets = [];
  const occupied = [];

  function overlaps(start, end) {
    return occupied.some(range => start < range.end && end > range.start);
  }

  // URLをリンク化
  const urlRegex = /https?:\/\/[^\s<>"]+/g;
  let match;
  while ((match = urlRegex.exec(text)) !== null) {
    let url = match[0];
    while (url.length > 0 && /[.,;:!?)]$/.test(url)) {
      url = url.slice(0, -1);
    }
    if (!url) continue;

    const charStart = match.index;
    const charEnd = charStart + url.length;
    const byteStart = utf8ByteLength(text.slice(0, charStart));
    const byteEnd = byteStart + utf8ByteLength(url);

    occupied.push({ start: charStart, end: charEnd });
    facets.push({
      index: { byteStart, byteEnd },
      features: [
        {
          '$type': 'app.bsky.richtext.facet#link',
          uri: url
        }
      ]
    });
  }

  // ハッシュタグをタグ化（URL内の # は除外）
  const tagRegex = /(^|[\s\u3000])(#([^\s#\u3000.,;:!?]+))/g;
  while ((match = tagRegex.exec(text)) !== null) {
    const leading = match[1];
    const fullTag = match[2];
    const tagName = match[3];
    const charStart = match.index + leading.length;
    const charEnd = charStart + fullTag.length;

    if (overlaps(charStart, charEnd)) continue;
    if (!tagName) continue;

    const byteStart = utf8ByteLength(text.slice(0, charStart));
    const byteEnd = byteStart + utf8ByteLength(fullTag);

    occupied.push({ start: charStart, end: charEnd });
    facets.push({
      index: { byteStart, byteEnd },
      features: [
        {
          '$type': 'app.bsky.richtext.facet#tag',
          tag: tagName
        }
      ]
    });
  }

  facets.sort((a, b) => a.index.byteStart - b.index.byteStart);
  return facets;
}

function parseHtmlAttributes(tagStr) {
  const attrs = {};
  const attrRegex = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m;
  while ((m = attrRegex.exec(tagStr)) !== null) {
    const key = m[1].toLowerCase();
    let val = '';
    if (m[2] !== undefined) {
      val = m[2];
    } else if (m[3] !== undefined) {
      val = m[3];
    } else if (m[4] !== undefined) {
      val = m[4];
    }
    attrs[key] = decodeXml(val);
  }
  return attrs;
}

function extractMetaContent(html, keyName, keyValue) {
  const metaRegex = /<meta\b[^>]*>/gi;
  const targetKey = keyName.toLowerCase();
  const targetVal = keyValue.toLowerCase();
  let m;
  while ((m = metaRegex.exec(html)) !== null) {
    const attrs = parseHtmlAttributes(m[0]);
    const actualVal = attrs[targetKey];
    if (actualVal && actualVal.toLowerCase() === targetVal && attrs.content) {
      return attrs.content.trim();
    }
  }
  return '';
}

function extractRssImageCandidates(block, baseUrl) {
  const urls = [];
  const tagRegex = /<(?:media:content|media:thumbnail|enclosure)\b[^>]*>/gi;
  let m;
  while ((m = tagRegex.exec(block)) !== null) {
    const tag = m[0];
    const attrs = parseHtmlAttributes(tag);
    if (!attrs.url) continue;
    const isEnclosure = /^<enclosure\b/i.test(tag);
    if (isEnclosure && attrs.type && !attrs.type.toLowerCase().startsWith('image/')) {
      continue;
    }
    addUniqueUrl(urls, attrs.url, baseUrl);
  }
  return urls;
}

function normalizeImageMimeType(contentType, imageUrl) {
  const raw = contentType ? contentType.split(';')[0].trim().toLowerCase() : '';
  if (raw) {
    if (raw === 'image/jpg') return 'image/jpeg';
    if (raw === 'image/jpeg') return raw;
    if (raw === 'image/png') return raw;
    if (raw === 'image/webp') return raw;
    if (raw === 'image/gif') return raw;
    if (raw !== 'application/octet-stream') return '';
  }
  try {
    const pathname = new URL(imageUrl).pathname.toLowerCase();
    if (pathname.endsWith('.jpg')) return 'image/jpeg';
    if (pathname.endsWith('.jpeg')) return 'image/jpeg';
    if (pathname.endsWith('.png')) return 'image/png';
    if (pathname.endsWith('.webp')) return 'image/webp';
    if (pathname.endsWith('.gif')) return 'image/gif';
  } catch (err) {
    return '';
  }
  return '';
}

function loadSharp() {
  if (cachedSharp) return cachedSharp;

  try {
    cachedSharp = require('sharp');
    return cachedSharp;
  } catch (err) {
    // リポジトリ未導入の場合は一時ディレクトリから読み込む
  }

  const sharpPath = path.join(SHARP_INSTALL_DIR, 'node_modules', 'sharp');
  if (fs.existsSync(sharpPath)) {
    cachedSharp = require(sharpPath);
    return cachedSharp;
  }

  console.log('[Bluesky] 1MB超え画像の圧縮用に ' + SHARP_PACKAGE + ' を一時導入します...');
  fs.mkdirSync(SHARP_INSTALL_DIR, { recursive: true });
  execFileSync(
    'npm',
    ['install', '--no-save', '--no-audit', '--no-fund', '--prefix', SHARP_INSTALL_DIR, SHARP_PACKAGE],
    { stdio: 'inherit', timeout: 60000 }
  );

  cachedSharp = require(sharpPath);
  return cachedSharp;
}

async function compressImageForBluesky(bytes, mimeType, imageUrl) {
  const sharp = loadSharp();
  const inputBuffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  for (const profile of COMPRESS_PROFILES) {
    const result = await sharp(inputBuffer)
      .rotate()
      .resize({
        width: profile.width,
        height: profile.width,
        withoutEnlargement: true,
        fit: 'inside'
      })
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .jpeg({ quality: profile.quality, progressive: true })
      .toBuffer({ resolveWithObject: true });

    if (result.data.length <= BLUESKY_MAX_BLOB_BYTES) {
      console.log(
        '[Bluesky] 画像圧縮完了:',
        imageUrl,
        mimeType + ' ' + bytes.byteLength + 'B -> image/jpeg ' + result.data.length + 'B',
        '(' + result.info.width + 'x' + result.info.height + ', q=' + profile.quality + ')'
      );
      return {
        bytes: new Uint8Array(result.data),
        mimeType: 'image/jpeg',
        url: imageUrl,
        compressed: true,
        originalBytes: bytes.byteLength,
        width: result.info.width,
        height: result.info.height,
        quality: profile.quality
      };
    }

    console.log(
      '[Bluesky] 圧縮後まだ上限超過のため再圧縮:',
      result.data.length + 'B',
      '(max=' + profile.width + ', q=' + profile.quality + ')'
    );
  }

  throw new Error('全圧縮プロファイルで ' + BLUESKY_MAX_BLOB_BYTES + 'B 以下に収まりませんでした');
}

async function fetchWordPressPageMeta(pageUrl) {
  const res = await fetchWithRetry(
    pageUrl,
    {
      headers: {
        'User-Agent': 'smartgamecap-notifier/1.0',
        Accept: 'text/html,application/xhtml+xml'
      }
    },
    { label: 'OGP取得', timeoutMs: IMAGE_FETCH_TIMEOUT_MS, isWrite: false }
  );

  if (!res.ok) {
    throw new Error('記事HTML取得失敗 HTTP ' + res.status);
  }

  const html = await res.text();
  const title = extractMetaContent(html, 'property', 'og:title');

  let description = extractMetaContent(html, 'property', 'og:description');
  if (!description) {
    description = extractMetaContent(html, 'name', 'twitter:description');
  }
  if (!description) {
    description = extractMetaContent(html, 'name', 'description');
  }

  const imageCandidates = [];
  addUniqueUrl(imageCandidates, extractMetaContent(html, 'property', 'og:image'), pageUrl);
  addUniqueUrl(imageCandidates, extractMetaContent(html, 'property', 'og:image:secure_url'), pageUrl);
  addUniqueUrl(imageCandidates, extractMetaContent(html, 'name', 'twitter:image'), pageUrl);
  addUniqueUrl(imageCandidates, extractMetaContent(html, 'name', 'twitter:image:src'), pageUrl);

  return { title, description, imageCandidates };
}

async function fetchImageFromCandidates(candidates) {
  const maxDownload = AUTO_RESIZE_IMAGE ? IMAGE_MAX_DOWNLOAD_BYTES : BLUESKY_MAX_BLOB_BYTES;

  for (const imageUrl of candidates) {
    try {
      const res = await fetchWithRetry(
        imageUrl,
        {
          headers: {
            'User-Agent': 'smartgamecap-notifier/1.0',
            Accept: 'image/jpeg,image/png,image/webp,image/gif,image/*;q=0.8'
          }
        },
        { label: '画像取得', timeoutMs: IMAGE_FETCH_TIMEOUT_MS, isWrite: false }
      );

      if (!res.ok) {
        console.log('[Bluesky] 画像取得スキップ HTTP ' + res.status + ':', imageUrl);
        continue;
      }

      const mimeType = normalizeImageMimeType(res.headers.get('content-type'), imageUrl);
      if (!mimeType) {
        console.log('[Bluesky] 非対応MIMEのためスキップ:', res.headers.get('content-type'), imageUrl);
        continue;
      }

      const contentLengthHeader = res.headers.get('content-length');
      if (contentLengthHeader && Number(contentLengthHeader) > maxDownload) {
        console.log('[Bluesky] 画像サイズ上限超過(ヘッダ)のためスキップ:', contentLengthHeader, imageUrl);
        continue;
      }

      const arrayBuf = await res.arrayBuffer();
      const bytes = new Uint8Array(arrayBuf);

      if (bytes.byteLength === 0) {
        console.log('[Bluesky] 空画像のためスキップ:', imageUrl);
        continue;
      }
      if (bytes.byteLength > maxDownload) {
        console.log('[Bluesky] 画像サイズ上限超過のためスキップ:', bytes.byteLength, imageUrl);
        continue;
      }

      if (bytes.byteLength > BLUESKY_MAX_BLOB_BYTES) {
        if (!AUTO_RESIZE_IMAGE) {
          console.log('[Bluesky] 1MB超過のためスキップ:', bytes.byteLength, imageUrl);
          continue;
        }
        try {
          return await compressImageForBluesky(bytes, mimeType, imageUrl);
        } catch (compErr) {
          console.error('[Bluesky] 画像圧縮失敗のためスキップ:', imageUrl, compErr.message);
          continue;
        }
      }

      return {
        bytes,
        mimeType,
        url: imageUrl,
        compressed: false,
        originalBytes: bytes.byteLength
      };
    } catch (err) {
      console.log('[Bluesky] 画像取得エラー:', imageUrl, err.message);
    }
  }

  return null;
}

async function prepareItemCardAssets(item, fetchImageBytes) {
  let cardTitle = item.title ? item.title : '';
  let cardDescription = item.description ? item.description : '';
  const candidates = [];

  if (item.sourceType === 'wordpress') {
    try {
      const pageMeta = await fetchWordPressPageMeta(item.link);
      if (!cardTitle && pageMeta.title) {
        cardTitle = pageMeta.title;
      }
      if (pageMeta.description) {
        cardDescription = pageMeta.description;
      }
      for (const imgUrl of pageMeta.imageCandidates) {
        addUniqueUrl(candidates, imgUrl, item.link);
      }
    } catch (err) {
      console.error('[OGP] WordPress OGP取得失敗（RSS情報で続行）:', err.message);
    }
  }

  if (Array.isArray(item.thumbnailCandidates)) {
    for (const imgUrl of item.thumbnailCandidates) {
      addUniqueUrl(candidates, imgUrl, item.link);
    }
  }

  let img = null;
  if (fetchImageBytes && candidates.length > 0) {
    try {
      img = await fetchImageFromCandidates(candidates);
    } catch (err) {
      console.error('[Bluesky] 画像処理失敗（画像なしで続行）:', err.message);
    }
  }

  let discordThumbnailUrl = item.thumbnailUrl ? item.thumbnailUrl : null;
  if (!discordThumbnailUrl) {
    if (img && img.url) {
      discordThumbnailUrl = img.url;
    } else if (candidates.length > 0) {
      discordThumbnailUrl = candidates[0];
    }
  }

  return {
    cardTitle: normalizeText(cardTitle, 300),
    cardDescription: normalizeText(cardDescription, EMBED_MAX_DESC_GRAPHEMES),
    candidates,
    img,
    discordThumbnailUrl
  };
}

async function uploadBlobToBluesky(accessJwt, imageBytes, mimeType) {
  const uploadRes = await fetchWithRetry(
    BLUESKY_SERVICE + '/xrpc/com.atproto.repo.uploadBlob',
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + accessJwt,
        'Content-Type': mimeType
      },
      body: imageBytes
    },
    { label: 'Bluesky Blob', timeoutMs: FETCH_TIMEOUT_MS, isWrite: true }
  );

  if (!uploadRes.ok) {
    throw new Error('Blobアップロード失敗 HTTP ' + uploadRes.status + ': ' + (await uploadRes.text()));
  }

  const data = await uploadRes.json();
  if (!data) {
    throw new Error('Blobアップロード応答が空です');
  }
  if (!data.blob) {
    throw new Error('Blobアップロード応答に blob がありません');
  }

  return data.blob;
}

async function buildBlueskyExternalEmbed(item, accessJwt, assets) {
  const resolvedAssets = assets ? assets : await prepareItemCardAssets(item, true);
  let thumbBlob = null;
  let thumbCompressed = false;

  if (resolvedAssets.img) {
    try {
      thumbBlob = await uploadBlobToBluesky(
        accessJwt,
        resolvedAssets.img.bytes,
        resolvedAssets.img.mimeType
      );
      thumbCompressed = Boolean(resolvedAssets.img.compressed);
      console.log(
        '[Bluesky] Blobアップロード完了:',
        resolvedAssets.img.url,
        resolvedAssets.img.mimeType,
        resolvedAssets.img.bytes.byteLength + 'B',
        'compressed=' + thumbCompressed
      );
    } catch (err) {
      console.error('[Bluesky] Blobアップロード失敗（画像なしで続行）:', err.message);
    }
  }

  const external = {
    uri: item.link,
    title: resolvedAssets.cardTitle,
    description: resolvedAssets.cardDescription
  };
  if (thumbBlob) {
    external.thumb = thumbBlob;
  }

  return {
    embed: {
      '$type': 'app.bsky.embed.external',
      external
    },
    thumbAttached: Boolean(thumbBlob),
    thumbCompressed
  };
}

function loadPendingDeletes() {
  if (!fs.existsSync(DELETE_QUEUE_FILE)) return [];
  const raw = fs.readFileSync(DELETE_QUEUE_FILE, 'utf8').trim();
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : [];
}

function savePendingDeletes(list) {
  fs.writeFileSync(DELETE_QUEUE_FILE, JSON.stringify(list, null, 2) + '\n');
}

async function deleteDiscordMessage(messageId) {
  const url = new URL(DISCORD_WEBHOOK_URL.trim());
  url.pathname = url.pathname.replace(/\/$/, '') + '/messages/' + encodeURIComponent(messageId);
  url.searchParams.delete('wait');

  const res = await fetchWithRetry(
    url.toString(),
    { method: 'DELETE' },
    { label: 'Discord削除', timeoutMs: FETCH_TIMEOUT_MS, isWrite: false }
  );
  if (res.ok) return 'deleted';
  if (res.status === 404) return 'not_found';

  throw new Error('HTTP ' + res.status + ': ' + (await res.text()));
}

async function cleanupExpiredDiscordMessages() {
  if (!AUTO_DELETE_SUCCESS) return false;

  let pending;
  try {
    pending = loadPendingDeletes();
  } catch (err) {
    console.error('[削除] ' + DELETE_QUEUE_FILE + ' の読み込み失敗:', err.message);
    return true;
  }

  if (DRY_RUN) {
    const nowCheck = Date.now();
    const expiredCount = pending.filter(entry => {
      const id = entry && entry.messageId ? String(entry.messageId) : '';
      const ms = entry && entry.deleteAt ? Date.parse(entry.deleteAt) : NaN;
      return id && !Number.isNaN(ms) && ms <= nowCheck;
    }).length;
    console.log(
      '[DRY RUN][削除] 予約件数: ' + pending.length + '件 / 期限切れ削除対象: ' + expiredCount + '件'
    );
    return false;
  }

  if (pending.length === 0) return false;

  const now = Date.now();
  const remaining = [];
  let changed = false;
  let hasError = false;

  for (const entry of pending) {
    const messageId = entry && entry.messageId ? String(entry.messageId) : '';
    const deleteAtMs = entry && entry.deleteAt ? Date.parse(entry.deleteAt) : NaN;

    if (!messageId) {
      changed = true;
      continue;
    }
    if (Number.isNaN(deleteAtMs)) {
      changed = true;
      continue;
    }

    if (deleteAtMs > now) {
      remaining.push(entry);
      continue;
    }

    try {
      const result = await deleteDiscordMessage(messageId);
      changed = true;
      console.log('[削除] 通知削除完了:', messageId, result);
    } catch (err) {
      hasError = true;
      remaining.push(entry);
      console.error('[削除] 通知削除失敗:', messageId, err.message);
    }
  }

  if (changed) {
    savePendingDeletes(remaining);
  }

  return hasError;
}

async function postToBuffer(tweetText, draftMode) {
  const query = [
    'mutation CreatePost($input: CreatePostInput!) {',
    '  createPost(input: $input) {',
    '    ... on PostActionSuccess {',
    '      post {',
    '        id',
    '        status',
    '      }',
    '    }',
    '    ... on MutationError {',
    '      message',
    '    }',
    '  }',
    '}'
  ].join('\n');

  const input = {
    channelId: BUFFER_CHANNEL_ID,
    text: tweetText,
    schedulingType: 'automatic',
    mode: draftMode ? 'addToQueue' : 'shareNow',
    ...(draftMode ? { saveToDraft: true } : {})
  };

  const res = await fetchWithRetry(
    'https://api.buffer.com',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + BUFFER_API_KEY
      },
      body: JSON.stringify({ query, variables: { input } })
    },
    { label: 'Buffer投稿', timeoutMs: FETCH_TIMEOUT_MS, isWrite: true }
  );

  if (!res.ok) {
    throw new Error('HTTP ' + res.status + ': ' + (await res.text()));
  }

  const json = await res.json();
  if (json.errors && json.errors.length) {
    throw new Error(json.errors.map(e => e.message).join(', '));
  }

  const result = json.data && json.data.createPost;
  if (result && result.message) {
    throw new Error(result.message);
  }

  return result ? result.post : undefined;
}

async function postToBluesky(item, defaultTags, cardAssets) {
  const handle = BLUESKY_HANDLE ? BLUESKY_HANDLE.trim().replace(/^@/, '') : '';
  const appPassword = BLUESKY_APP_PASSWORD ? BLUESKY_APP_PASSWORD.trim() : '';

  if (!handle) {
    throw new Error('環境変数 BLUESKY_HANDLE が未設定です');
  }
  if (!appPassword) {
    throw new Error('環境変数 BLUESKY_APP_PASSWORD が未設定です');
  }

  const sessionRes = await fetchWithRetry(
    BLUESKY_SERVICE + '/xrpc/com.atproto.server.createSession',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: handle, password: appPassword })
    },
    { label: 'Bluesky認証', timeoutMs: FETCH_TIMEOUT_MS, isWrite: false }
  );

  if (!sessionRes.ok) {
    throw new Error('Bluesky認証失敗 HTTP ' + sessionRes.status + ': ' + (await sessionRes.text()));
  }

  const session = await sessionRes.json();
  if (!session) {
    throw new Error('Bluesky認証応答が空です');
  }
  if (!session.accessJwt) {
    throw new Error('Bluesky認証応答から accessJwt を取得できませんでした');
  }
  if (!session.did) {
    throw new Error('Bluesky認証応答から did を取得できませんでした');
  }

  const bskyTextInfo = buildBlueskyText(item.title, item.link, defaultTags);
  const text = bskyTextInfo.text;
  const facets = buildBlueskyFacets(text);
  const record = {
    '$type': 'app.bsky.feed.post',
    text,
    langs: ['ja'],
    createdAt: new Date().toISOString()
  };

  if (facets.length > 0) {
    record.facets = facets;
  }

  let cardAttached = false;
  let thumbAttached = false;
  let thumbCompressed = false;

  if (BLUESKY_ATTACH_CARD) {
    try {
      const card = await buildBlueskyExternalEmbed(item, session.accessJwt, cardAssets);
      record.embed = card.embed;
      cardAttached = true;
      thumbAttached = card.thumbAttached;
      thumbCompressed = card.thumbCompressed;
    } catch (err) {
      console.error('[Bluesky] リンクカード生成失敗（テキストのみで続行）:', err.message);
    }
  }

  const postRes = await fetchWithRetry(
    BLUESKY_SERVICE + '/xrpc/com.atproto.repo.createRecord',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + session.accessJwt
      },
      body: JSON.stringify({
        repo: session.did,
        collection: 'app.bsky.feed.post',
        record
      })
    },
    { label: 'Bluesky投稿', timeoutMs: FETCH_TIMEOUT_MS, isWrite: true }
  );

  if (!postRes.ok) {
    throw new Error('Bluesky投稿失敗 HTTP ' + postRes.status + ': ' + (await postRes.text()));
  }

  const posted = await postRes.json();
  const uri = posted && posted.uri ? String(posted.uri) : '';
  const rkey = uri ? uri.split('/').pop() : '';
  const postUrl = rkey ? 'https://bsky.app/profile/' + handle + '/post/' + rkey : '';

  return {
    uri,
    postUrl,
    text,
    truncated: bskyTextInfo.truncated,
    cardAttached,
    thumbAttached,
    thumbCompressed
  };
}

async function sendMissingIdWarningToDiscord(label, stateFile, lastId, latestItem) {
  const payload = {
    content: '⚠️ **[' + label + '] 過去投稿の誤爆防止のため自動投稿を停止しました**',
    embeds: [
      {
        title: '記録済みIDが最新一覧に見つかりませんでした',
        color: 0xf39c12,
        description:
          '直近の' +
          label +
          'が削除・非公開化された可能性があります。大量再投稿を防ぐため処理をスキップしました。\n\n' +
          '・対象ファイル: `' +
          stateFile +
          '`\n' +
          '・記録されていたID: `' +
          lastId +
          '`\n' +
          '・現在の最新ID: `' +
          latestItem.id +
          '`\n' +
          '・現在の最新タイトル: ' +
          latestItem.title +
          '\n\n' +
          '再開するには、GitHub 上で `' +
          stateFile +
          '` の中身を現在の最新IDに更新してください。'
      }
    ]
  };

  const res = await fetchWithRetry(
    DISCORD_WEBHOOK_URL.trim(),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    },
    { label: 'Discord警告', timeoutMs: FETCH_TIMEOUT_MS, isWrite: true }
  );

  if (!res.ok) {
    throw new Error('Discord警告送信失敗: ' + res.status + ' ' + (await res.text()));
  }
}

async function sendToDiscord(
  item,
  tweetInfo,
  bufferResult,
  blueskyResult,
  discordThumbnailUrl,
  { label, draftMode }
) {
  const tweetText = tweetInfo.text;
  const xIntentUrl = 'https://x.com/intent/tweet?text=' + encodeURIComponent(tweetText);
  const blueskyOk = blueskyResult ? blueskyResult.ok : true;
  const allOk = bufferResult.ok && blueskyOk;

  let content;
  let color;
  const statusLines = [];

  if (allOk) {
    if (draftMode) {
      content = blueskyResult
        ? '📝 **新着' + label + 'を検知し、Buffer下書き保存・Bluesky投稿を完了しました**'
        : '📝 **新着' + label + 'を検知し、Bufferの下書きに保存しました**';
      color = 0x3498db;
    } else {
      content = blueskyResult
        ? '✅ **新着' + label + 'を検知し、X・Blueskyへ自動ポストしました！**'
        : '✅ **新着' + label + 'を検知し、Xへ自動ポストしました！**';
      color = 0x2ecc71;
    }
  } else {
    content = '⚠️ **新着' + label + 'の自動ポストで一部または全てに失敗しました**';
    color = 0xff0000;
  }

  if (bufferResult.ok) {
    const xTruncNote = tweetInfo.truncated ? '（280文字上限のため省略あり）' : '';
    statusLines.push(
      draftMode
        ? '・X (Buffer): 下書き保存完了' + xTruncNote + '（ID: `' + bufferResult.postId + '`）'
        : '・X (Buffer): 自動投稿完了' + xTruncNote + '（ID: `' + bufferResult.postId + '`）'
    );
  } else {
    statusLines.push(
      '・X (Buffer): 失敗 `' +
        normalizeText(bufferResult.error, 400) +
        '`\n  👉 **[ここをクリックして手動でXにポストする](' +
        xIntentUrl +
        ')**'
    );
  }

  if (blueskyResult) {
    if (blueskyResult.ok) {
      let cardLabel = '（テキストのみ）';
      if (blueskyResult.cardAttached && blueskyResult.thumbAttached) {
        cardLabel = blueskyResult.thumbCompressed
          ? '（リンクカード＋画像付き・自動圧縮済み）'
          : '（リンクカード＋画像付き）';
      } else if (blueskyResult.cardAttached) {
        cardLabel = '（リンクカード付き・画像なし）';
      }
      if (blueskyResult.truncated) {
        cardLabel += '（300書記素上限のため省略あり）';
      }

      if (blueskyResult.postUrl) {
        statusLines.push('・Bluesky: 自動投稿完了' + cardLabel + ' [投稿を開く](' + blueskyResult.postUrl + ')');
      } else {
        statusLines.push('・Bluesky: 自動投稿完了' + cardLabel + '（URI: `' + blueskyResult.uri + '`）');
      }
    } else {
      statusLines.push('・Bluesky: 失敗 `' + normalizeText(blueskyResult.error, 400) + '`');
    }
  }

  let bodyText = statusLines.join('\n') + '\n\n**投稿文面:**\n```\n' + tweetText + '\n```';

  if (blueskyResult && blueskyResult.ok && blueskyResult.text && blueskyResult.text !== tweetText) {
    bodyText += '\n\n**Bluesky投稿文面（省略調整後）:**\n```\n' + blueskyResult.text + '\n```';
  }

  const embed = {
    title: item.title,
    url: item.link,
    color,
    description: bodyText
  };

  if (discordThumbnailUrl) {
    embed.image = { url: discordThumbnailUrl };
  }

  const postUrl = new URL(DISCORD_WEBHOOK_URL.trim());
  postUrl.searchParams.set('wait', 'true');

  const res = await fetchWithRetry(
    postUrl.toString(),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, embeds: [embed] })
    },
    { label: 'Discord通知', timeoutMs: FETCH_TIMEOUT_MS, isWrite: true }
  );

  if (!res.ok) {
    throw new Error('Discord送信失敗: ' + res.status + ' ' + (await res.text()));
  }

  try {
    const data = await res.json();
    return data && data.id ? String(data.id) : null;
  } catch (err) {
    console.error('[通知] 応答JSONの解析失敗（削除予約はスキップ）:', err.message);
    return null;
  }
}

async function previewItemForDryRun(item, defaultTags, label) {
  const tweetInfo = buildTweetText(item.title, item.link, defaultTags);
  const bskyInfo = buildBlueskyText(item.title, item.link, defaultTags);
  const bskyFacets = buildBlueskyFacets(bskyInfo.text);
  const fetchBytes = BLUESKY_ENABLED && BLUESKY_ATTACH_CARD;
  const needAssets = item.sourceType === 'wordpress' ? true : fetchBytes;
  const assets = needAssets ? await prepareItemCardAssets(item, fetchBytes) : null;

  console.log('--- [DRY RUN][' + label + '] プレビュー ---');
  console.log('ID:', item.id);
  console.log(
    '公開日時:',
    item.publishedAtMs !== null ? new Date(item.publishedAtMs).toISOString() : '不明'
  );
  console.log(
    'X文面 (重み=' +
      calcXWeightedLength(tweetInfo.text) +
      '/' +
      X_MAX_WEIGHTED_LENGTH +
      ', 省略=' +
      tweetInfo.truncated +
      '):\n' +
      tweetInfo.text
  );
  console.log(
    'Bluesky文面 (' +
      splitGraphemes(bskyInfo.text).length +
      '/' +
      BLUESKY_MAX_GRAPHEMES +
      '書記素, 省略=' +
      bskyInfo.truncated +
      ', facets=' +
      bskyFacets.length +
      '):\n' +
      bskyInfo.text
  );

  if (assets) {
    console.log('カードタイトル:', assets.cardTitle);
    console.log('カード説明文:', assets.cardDescription);
    console.log('Discord表示画像:', assets.discordThumbnailUrl ? assets.discordThumbnailUrl : 'なし');
    console.log('画像候補数:', assets.candidates.length);
    if (assets.img) {
      console.log(
        'Bluesky採用画像:',
        assets.img.url,
        'MIME=' + assets.img.mimeType,
        '元サイズ=' + assets.img.originalBytes + 'B',
        '最終サイズ=' + assets.img.bytes.byteLength + 'B',
        '自動圧縮=' + assets.img.compressed
      );
    } else if (fetchBytes) {
      console.log('Bluesky採用画像: なし（画像なしリンクカードで投稿されます）');
    }
  }
  console.log('-------------------------------------------');
}

async function processNewItems(
  entries,
  { label, stateFile, defaultTags, draftMode, skipFilter, latestOnly }
) {
  if (entries.length === 0) {
    console.log('[' + label + '] フィードに項目がありません');
    return false;
  }

  const lastId = fs.existsSync(stateFile)
    ? fs.readFileSync(stateFile, 'utf8').trim()
    : '';

  // 初回実行時は最新IDだけ記録して終了（過去投稿の誤爆防止）
  if (!lastId) {
    if (DRY_RUN) {
      console.log('[DRY RUN][' + label + '] 初回実行相当のため最新1件を確認します ->', entries[0].id);
      await previewItemForDryRun(entries[0], defaultTags, label);
      return false;
    }
    fs.writeFileSync(stateFile, entries[0].id);
    console.log('[' + label + '] 初回実行: 最新IDを記録しました ->', entries[0].id);
    return false;
  }

  const lastIndex = entries.findIndex(item => item.id === lastId);

  // lastIdが一覧に見つからない異常時（直近投稿の削除・非公開など）のストッパー
  if (lastIndex === -1 && STOP_ON_MISSING_LAST_ID) {
    console.error(
      '[' + label + '] 記録済みID (' + lastId + ') が最新一覧に見つかりません。最新ID: ' + entries[0].id
    );
    if (DRY_RUN) {
      console.log('[DRY RUN][' + label + '] 本番では誤爆防止のため停止しDiscordへ警告を送ります');
      await previewItemForDryRun(entries[0], defaultTags, label);
      return false;
    }
    try {
      await sendMissingIdWarningToDiscord(label, stateFile, lastId, entries[0]);
      console.log('[' + label + '] Discordへ誤爆防止警告を送信しました');
      return false;
    } catch (err) {
      console.error('[' + label + '] Discord警告送信失敗:', err.message);
      return true;
    }
  }

  const nowMs = Date.now();
  const candidates = lastIndex === -1 ? entries : entries.slice(0, lastIndex);
  const eligible = [];
  let skippedOldCount = 0;

  for (const item of candidates) {
    if (skipFilter && (await skipFilter(item))) {
      console.log('[' + label + '] 除外条件に一致したためスキップ:', item.title);
      continue;
    }
    if (isItemTooOld(item, nowMs)) {
      skippedOldCount += 1;
      console.log(
        '[' + label + '] 公開から' + MAX_ITEM_AGE_HOURS + '時間超過のためスキップ:',
        item.title
      );
      continue;
    }
    eligible.push(item);
  }

  if (eligible.length === 0) {
    if (DRY_RUN) {
      let target = entries[0];
      if (skipFilter) {
        for (const item of entries) {
          if (!(await skipFilter(item))) {
            target = item;
            break;
          }
        }
      }
      console.log('[DRY RUN][' + label + '] 新着なしのため最新1件を確認します ->', target.id);
      await previewItemForDryRun(target, defaultTags, label);
    } else {
      if (candidates.length > 0 && entries[0].id !== lastId) {
        fs.writeFileSync(stateFile, entries[0].id);
        console.log(
          '[' + label + '] スキップ対象のみのため最新IDへ更新しました（期限切れ=' + skippedOldCount + '件）'
        );
      } else {
        console.log('[' + label + '] 新着なし');
      }
    }
    return false;
  }

  let toProcess;
  let capped = false;

  if (latestOnly && eligible.length > 1) {
    const latestItem = pickLatestByPublishedAt(eligible);
    toProcess = [latestItem];
    console.log(
      '[' +
        label +
        '] 新着 ' +
        eligible.length +
        '件を検知したため、公開日時が最新の1件のみ投稿します（他 ' +
        (eligible.length - 1) +
        '件はスキップ） -> ' +
        latestItem.title
    );
  } else {
    const ordered = eligible.reverse();
    capped = ordered.length > MAX_POSTS_PER_RUN;
    toProcess = capped ? ordered.slice(0, MAX_POSTS_PER_RUN) : ordered;

    if (capped) {
      console.log(
        '[' +
          label +
          '] 新着 ' +
          ordered.length +
          '件のうち、安全のため今回 ' +
          MAX_POSTS_PER_RUN +
          '件のみ処理します（残りは次回実行）'
      );
    }
  }

  if (DRY_RUN) {
    console.log(
      '[DRY RUN][' +
        label +
        '] 送信対象: ' +
        toProcess.length +
        '件（投稿・通知・状態保存はしません）'
    );
    for (const item of toProcess) {
      await previewItemForDryRun(item, defaultTags, label);
    }
    return false;
  }

  let hasError = false;
  let lastSavedId = lastId;

  for (const item of toProcess) {
    const tweetInfo = buildTweetText(item.title, item.link, defaultTags);
    const tweetText = tweetInfo.text;

    // WordPressのOGP画像とBluesky用画像を1回で取得し、DiscordとBlueskyで共用
    const fetchImageBytes = BLUESKY_ENABLED && BLUESKY_ATTACH_CARD;
    const needCardAssets = item.sourceType === 'wordpress' ? true : fetchImageBytes;
    const cardAssets = needCardAssets ? await prepareItemCardAssets(item, fetchImageBytes) : null;
    const discordThumbnailUrl = cardAssets
      ? cardAssets.discordThumbnailUrl
      : item.thumbnailUrl;

    let bufferResult;
    let blueskyResult = null;

    try {
      const post = await postToBuffer(tweetText, draftMode);
      const postId = post && post.id ? post.id : 'unknown';
      bufferResult = { ok: true, postId };
      console.log('[' + label + '] Buffer送信完了:', item.title, postId);
    } catch (err) {
      bufferResult = { ok: false, error: err.message };
      console.error('[' + label + '] Buffer送信失敗:', item.title, err.message);
    }

    if (BLUESKY_ENABLED) {
      try {
        const bsky = await postToBluesky(item, defaultTags, cardAssets);
        blueskyResult = {
          ok: true,
          uri: bsky.uri,
          postUrl: bsky.postUrl,
          text: bsky.text,
          truncated: bsky.truncated,
          cardAttached: bsky.cardAttached,
          thumbAttached: bsky.thumbAttached,
          thumbCompressed: bsky.thumbCompressed
        };
        console.log(
          '[' + label + '] Bluesky送信完了:',
          item.title,
          bsky.uri,
          'card=' + bsky.cardAttached,
          'thumb=' + bsky.thumbAttached,
          'compressed=' + bsky.thumbCompressed,
          'truncated=' + bsky.truncated
        );
      } catch (err) {
        blueskyResult = { ok: false, error: err.message };
        console.error('[' + label + '] Bluesky送信失敗:', item.title, err.message);
      }
    }

    // Discord障害や途中停止が起きても再投稿しないよう、1件ごとに状態ファイルを保存
    fs.writeFileSync(stateFile, item.id);
    lastSavedId = item.id;

    let messageId = null;
    try {
      messageId = await sendToDiscord(
        item,
        tweetInfo,
        bufferResult,
        blueskyResult,
        discordThumbnailUrl,
        { label, draftMode }
      );
      console.log('[' + label + '] Discord通知完了:', item.title);
    } catch (err) {
      hasError = true;
      console.error(
        '[' + label + '] Discord通知失敗（二重投稿防止のため状態IDは更新済み）:',
        item.title,
        err.message
      );
    }

    const blueskyOk = blueskyResult ? blueskyResult.ok : true;
    const allOk = bufferResult.ok && blueskyOk;

    if (AUTO_DELETE_SUCCESS && allOk && messageId) {
      try {
        const pending = loadPendingDeletes();
        const deleteAt = new Date(Date.now() + DELETE_AFTER_HOURS * 60 * 60 * 1000).toISOString();
        pending.push({ messageId, deleteAt });
        savePendingDeletes(pending);
        console.log('[' + label + '] 削除予約を登録:', messageId, deleteAt);
      } catch (err) {
        console.error('[' + label + '] 削除予約の保存失敗:', err.message);
      }
    }
  }

  // 上限繰り越しがない場合のみ、先頭スキップ分を含めて最新IDまで進める
  if (!capped && entries[0].id !== lastSavedId) {
    fs.writeFileSync(stateFile, entries[0].id);
  }

  return hasError;
}

async function getUploadsPlaylistId(channelId, apiKey) {
  const trimmedId = channelId.trim();
  if (trimmedId.startsWith('UC') && trimmedId.length > 2) {
    return 'UU' + trimmedId.slice(2);
  }

  const url =
    'https://www.googleapis.com/youtube/v3/channels?part=contentDetails&id=' +
    encodeURIComponent(trimmedId);
  const res = await fetchWithRetry(
    url,
    { headers: { 'X-Goog-Api-Key': apiKey } },
    { label: 'YouTube Channels API', timeoutMs: FETCH_TIMEOUT_MS, isWrite: false }
  );

  if (!res.ok) {
    throw new Error('YouTube Channels API失敗 HTTP ' + res.status + ': ' + (await res.text()));
  }

  const json = await res.json();
  const first = json && Array.isArray(json.items) && json.items.length > 0 ? json.items[0] : null;
  const uploadsId =
    first &&
    first.contentDetails &&
    first.contentDetails.relatedPlaylists &&
    first.contentDetails.relatedPlaylists.uploads
      ? String(first.contentDetails.relatedPlaylists.uploads)
      : '';

  if (!uploadsId) {
    throw new Error('チャンネルのアップロード再生リストIDを取得できませんでした');
  }
  return uploadsId;
}

async function isYouTubeShort(item) {
  const shortTagRegex = /(^|[\s\u3000])#shorts(?=$|[\s\u3000.,!?])/i;
  if (item.title && shortTagRegex.test(item.title)) return true;
  if (item.rawDescription && shortTagRegex.test(item.rawDescription)) return true;

  try {
    const res = await fetch('https://www.youtube.com/shorts/' + encodeURIComponent(item.id), {
      method: 'HEAD',
      redirect: 'manual',
      headers: { 'User-Agent': 'smartgamecap-notifier/1.0' },
      signal: AbortSignal.timeout(SHORTS_CHECK_TIMEOUT_MS)
    });
    if (res.status === 200) {
      return true;
    }
    return false;
  } catch (err) {
    console.log('[動画] ショート判定をスキップ（通常動画として続行）:', item.id, err.message);
    return false;
  }
}

async function checkYouTube() {
  const apiKey = YOUTUBE_API_KEY ? YOUTUBE_API_KEY.trim() : '';
  const uploadsPlaylistId = await getUploadsPlaylistId(CHANNEL_ID, apiKey);

  const apiUrl =
    'https://www.googleapis.com/youtube/v3/playlistItems?part=snippet,contentDetails,status&playlistId=' +
    encodeURIComponent(uploadsPlaylistId) +
    '&maxResults=' +
    YOUTUBE_API_MAX_RESULTS;

  const res = await fetchWithRetry(
    apiUrl,
    { headers: { 'X-Goog-Api-Key': apiKey } },
    { label: 'YouTube Data API', timeoutMs: FETCH_TIMEOUT_MS, isWrite: false }
  );

  if (!res.ok) {
    throw new Error('YouTube Data API取得失敗 HTTP ' + res.status + ': ' + (await res.text()));
  }

  const json = await res.json();
  const items = json && Array.isArray(json.items) ? json.items : [];
  const entries = [];

  for (const row of items) {
    const snippet = row && row.snippet ? row.snippet : null;
    const contentDetails = row && row.contentDetails ? row.contentDetails : null;
    const status = row && row.status ? row.status : null;

    if (status && status.privacyStatus && status.privacyStatus !== 'public') {
      continue;
    }

    let videoId = '';
    if (contentDetails && contentDetails.videoId) {
      videoId = String(contentDetails.videoId);
    } else if (snippet && snippet.resourceId && snippet.resourceId.videoId) {
      videoId = String(snippet.resourceId.videoId);
    }

    const title = snippet && snippet.title ? String(snippet.title).trim() : '';
    if (!videoId) continue;
    if (!title) continue;
    if (title === 'Private video') continue;
    if (title === 'Deleted video') continue;

    const rawDescription = snippet && snippet.description ? String(snippet.description) : '';
    let publishedRaw = '';
    if (contentDetails && contentDetails.videoPublishedAt) {
      publishedRaw = String(contentDetails.videoPublishedAt);
    } else if (snippet && snippet.publishedAt) {
      publishedRaw = String(snippet.publishedAt);
    }

    const thumbs = snippet && snippet.thumbnails ? snippet.thumbnails : {};
    const thumbnailCandidates = [];
    if (thumbs.maxres && thumbs.maxres.url) {
      addUniqueUrl(thumbnailCandidates, thumbs.maxres.url);
    }
    if (thumbs.standard && thumbs.standard.url) {
      addUniqueUrl(thumbnailCandidates, thumbs.standard.url);
    }
    if (thumbs.high && thumbs.high.url) {
      addUniqueUrl(thumbnailCandidates, thumbs.high.url);
    }
    addUniqueUrl(thumbnailCandidates, 'https://i.ytimg.com/vi/' + videoId + '/maxresdefault.jpg');
    addUniqueUrl(thumbnailCandidates, 'https://i.ytimg.com/vi/' + videoId + '/sddefault.jpg');
    addUniqueUrl(thumbnailCandidates, 'https://i.ytimg.com/vi/' + videoId + '/hqdefault.jpg');

    const primaryThumb =
      thumbnailCandidates.length > 0
        ? thumbnailCandidates[0]
        : 'https://i.ytimg.com/vi/' + videoId + '/maxresdefault.jpg';

    entries.push({
      sourceType: 'youtube',
      id: videoId,
      title,
      link: 'https://www.youtube.com/watch?v=' + videoId,
      publishedAtMs: parseDateMs(publishedRaw),
      rawDescription,
      description: rawDescription
        ? normalizeText(rawDescription, EMBED_MAX_DESC_GRAPHEMES)
        : '',
      thumbnailUrl: primaryThumb,
      thumbnailCandidates
    });
  }

  return await processNewItems(entries, {
    label: '動画',
    stateFile: YOUTUBE_STATE_FILE,
    defaultTags: YOUTUBE_DEFAULT_TAGS,
    draftMode: YOUTUBE_DRAFT_MODE,
    skipFilter: EXCLUDE_SHORTS ? isYouTubeShort : null,
    latestOnly: YOUTUBE_LATEST_ONLY
  });
}

async function checkWordPress() {
  const res = await fetchWithRetry(
    WP_RSS_URL,
    { headers: { 'User-Agent': 'smartgamecap-notifier/1.0' } },
    { label: 'WordPress RSS', timeoutMs: FETCH_TIMEOUT_MS, isWrite: false }
  );
  if (!res.ok) {
    throw new Error('WordPress RSS取得失敗: ' + res.status);
  }

  const xml = await res.text();
  const itemRegex = /<item>([\s\S]*?)<\/item>/g;
  const entries = [];
  let match;

  while ((match = itemRegex.exec(xml)) !== null) {
    const block = match[1];
    const titleRaw = firstMatch(block, /<title>([\s\S]*?)<\/title>/);
    const linkRaw = firstMatch(block, /<link>([\s\S]*?)<\/link>/);
    const guidRaw = firstMatch(block, /<guid[^>]*>([\s\S]*?)<\/guid>/);
    const pubDateRaw = firstMatch(block, /<pubDate>([\s\S]*?)<\/pubDate>/);
    const descRaw = firstMatch(block, /<description>([\s\S]*?)<\/description>/);

    if (titleRaw && linkRaw) {
      const link = decodeXml(linkRaw);
      const id = guidRaw ? decodeXml(guidRaw) : link;
      const descText = descRaw
        ? normalizeText(decodeXml(stripHtmlTags(decodeXml(descRaw))), EMBED_MAX_DESC_GRAPHEMES)
        : '';
      entries.push({
        sourceType: 'wordpress',
        id,
        title: decodeXml(titleRaw),
        link,
        publishedAtMs: parseDateMs(pubDateRaw),
        description: descText,
        thumbnailUrl: null,
        thumbnailCandidates: extractRssImageCandidates(block, link)
      });
    }
  }

  return await processNewItems(entries, {
    label: '記事',
    stateFile: WP_STATE_FILE,
    defaultTags: WP_DEFAULT_TAGS,
    draftMode: WP_DRAFT_MODE,
    latestOnly: false
  });
}

async function main() {
  if (DRY_RUN) {
    console.log('=== DRY RUN モード: 投稿・Discord通知・削除・状態保存は行いません ===');
    console.log(
      'YOUTUBE_API_KEY設定有無:',
      Boolean(YOUTUBE_API_KEY),
      '/ BLUESKY_HANDLE設定有無:',
      Boolean(BLUESKY_HANDLE),
      '/ BLUESKY_APP_PASSWORD設定有無:',
      Boolean(BLUESKY_APP_PASSWORD)
    );
  }

  const required = [
    CHANNEL_ID,
    YOUTUBE_API_KEY,
    DISCORD_WEBHOOK_URL,
    BUFFER_API_KEY,
    BUFFER_CHANNEL_ID
  ];
  if (required.some(v => !v)) {
    throw new Error(
      '環境変数（YOUTUBE_CHANNEL_ID / YOUTUBE_API_KEY / DISCORD_WEBHOOK_URL / BUFFER_API_KEY / BUFFER_CHANNEL_ID）のいずれかが未設定です'
    );
  }

  let hasError = false;

  if (await cleanupExpiredDiscordMessages()) {
    hasError = true;
  }

  try {
    if (await checkYouTube()) {
      hasError = true;
    }
  } catch (err) {
    hasError = true;
    console.error('[動画] チェック失敗:', err.message);
  }

  if (WP_ENABLED) {
    try {
      if (await checkWordPress()) {
        hasError = true;
      }
    } catch (err) {
      hasError = true;
      console.error('[記事] チェック失敗:', err.message);
    }
  }

  if (hasError) {
    process.exitCode = 1;
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
