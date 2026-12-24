const fs = require('fs');

// ===== 設定エリア =====
const CHANNEL_ID = process.env.YOUTUBE_CHANNEL_ID;
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL;
const BUFFER_API_KEY = process.env.BUFFER_API_KEY;
const BUFFER_CHANNEL_ID = process.env.BUFFER_CHANNEL_ID;
const BLUESKY_HANDLE = process.env.BLUESKY_HANDLE;
const BLUESKY_APP_PASSWORD = process.env.BLUESKY_APP_PASSWORD;

// YouTube設定
const EXCLUDE_SHORTS = true; // ショート動画を除外する場合は true
const YOUTUBE_STATE_FILE = 'last_video_id.txt';
const YOUTUBE_DRAFT_MODE = false; // 本番運用は false（下書きテスト時のみ true）

// WordPress設定
const WP_ENABLED = true; // WordPress監視を有効にする場合は true
const WP_RSS_URL = 'https://smartgamecap.net/?feed=rss2';
const WP_STATE_FILE = 'last_wp_id.txt';
const WP_DRAFT_MODE = false; // 本番運用は false（下書きテスト時のみ true）

// Bluesky設定（Blueskyに下書きAPIはないため、有効時は即投稿されます）
const BLUESKY_ENABLED = true; // 一時停止したい場合は false
const BLUESKY_SERVICE = 'https://bsky.social'; // 公式PDS利用時はこのまま
const BLUESKY_MAX_GRAPHEMES = 300;

// Discord成功通知の自動削除設定
const AUTO_DELETE_SUCCESS = true; // 全送信が成功した通知だけ自動削除（失敗通知は常に残る）
const DELETE_AFTER_HOURS = 24; // 削除までの時間（時間単位）
const DELETE_QUEUE_FILE = 'pending_deletes.json';

// タイトルに応じたハッシュタグのルール（上から優先判定・共通）
const RULES = [
  {
    keywords: ['エンドフィールド', 'Endfield'],
    tags: ['#アークナイツエンドフィールド', '#エンドフィールド']
  },
  {
    keywords: ['白銀の城'],
    tags: ['#白銀の城']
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
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function firstMatch(block, regex) {
  const m = block.match(regex);
  return m ? m[1] : undefined;
}

function utf8ByteLength(str) {
  return utf8Encoder.encode(str).length;
}

function splitGraphemes(str) {
  return Array.from(graphemeSegmenter.segment(str), s => s.segment);
}

function getTagsForTitle(title, defaultTags) {
  const matchedRule = RULES.find(rule =>
    rule.keywords.some(kw => title.toLowerCase().includes(kw.toLowerCase()))
  );
  return matchedRule ? matchedRule.tags : defaultTags;
}

function buildTweetText(title, link, defaultTags) {
  const hashtags = getTagsForTitle(title, defaultTags).join(' ');
  return hashtags ? title + '\n' + link + '\n\n' + hashtags : title + '\n' + link;
}

function buildBlueskyText(title, link, defaultTags) {
  const hashtags = getTagsForTitle(title, defaultTags).join(' ');
  const suffix = hashtags ? '\n' + link + '\n\n' + hashtags : '\n' + link;
  const fullText = title + suffix;

  if (splitGraphemes(fullText).length <= BLUESKY_MAX_GRAPHEMES) {
    return fullText;
  }

  const maxTitleLen = BLUESKY_MAX_GRAPHEMES - splitGraphemes(suffix).length;
  if (maxTitleLen > 1) {
    return splitGraphemes(title).slice(0, maxTitleLen - 1).join('') + '…' + suffix;
  }

  return splitGraphemes(fullText).slice(0, BLUESKY_MAX_GRAPHEMES).join('');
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

  const res = await fetch(url.toString(), { method: 'DELETE' });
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
  const query = `
    mutation CreatePost($input: CreatePostInput!) {
      createPost(input: $input) {
        ... on PostActionSuccess {
          post {
            id
            status
          }
        }
        ... on MutationError {
          message
        }
      }
    }
  `;

  const input = {
    channelId: BUFFER_CHANNEL_ID,
    text: tweetText,
    schedulingType: 'automatic',
    mode: draftMode ? 'addToQueue' : 'shareNow',
    ...(draftMode ? { saveToDraft: true } : {})
  };

  const res = await fetch('https://api.buffer.com', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + BUFFER_API_KEY
    },
    body: JSON.stringify({ query, variables: { input } })
  });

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

async function postToBluesky(title, link, defaultTags) {
  const handle = BLUESKY_HANDLE ? BLUESKY_HANDLE.trim().replace(/^@/, '') : '';
  const appPassword = BLUESKY_APP_PASSWORD ? BLUESKY_APP_PASSWORD.trim() : '';

  if (!handle) {
    throw new Error('環境変数 BLUESKY_HANDLE が未設定です');
  }
  if (!appPassword) {
    throw new Error('環境変数 BLUESKY_APP_PASSWORD が未設定です');
  }

  const sessionRes = await fetch(BLUESKY_SERVICE + '/xrpc/com.atproto.server.createSession', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: handle, password: appPassword })
  });

  if (!sessionRes.ok) {
    throw new Error('Bluesky認証失敗 HTTP ' + sessionRes.status + ': ' + (await sessionRes.text()));
  }

  const session = await sessionRes.json();
  if (!session || !session.accessJwt || !session.did) {
    throw new Error('Bluesky認証応答から accessJwt / did を取得できませんでした');
  }

  const text = buildBlueskyText(title, link, defaultTags);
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

  const postRes = await fetch(BLUESKY_SERVICE + '/xrpc/com.atproto.repo.createRecord', {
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
  });

  if (!postRes.ok) {
    throw new Error('Bluesky投稿失敗 HTTP ' + postRes.status + ': ' + (await postRes.text()));
  }

  const posted = await postRes.json();
  const uri = posted && posted.uri ? String(posted.uri) : '';
  const rkey = uri ? uri.split('/').pop() : '';
  const postUrl = rkey ? 'https://bsky.app/profile/' + handle + '/post/' + rkey : '';

  return { uri, postUrl, text };
}

async function sendToDiscord(item, tweetText, bufferResult, blueskyResult, { label, draftMode }) {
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
    statusLines.push(
      draftMode
        ? '・X (Buffer): 下書き保存完了（ID: `' + bufferResult.postId + '`）'
        : '・X (Buffer): 自動投稿完了（ID: `' + bufferResult.postId + '`）'
    );
  } else {
    statusLines.push(
      '・X (Buffer): 失敗 `' +
        bufferResult.error +
        '`\n  👉 **[ここをクリックして手動でXにポストする](' +
        xIntentUrl +
        ')**'
    );
  }

  if (blueskyResult) {
    if (blueskyResult.ok) {
      if (blueskyResult.postUrl) {
        statusLines.push('・Bluesky: 自動投稿完了 [投稿を開く](' + blueskyResult.postUrl + ')');
      } else {
        statusLines.push('・Bluesky: 自動投稿完了（URI: `' + blueskyResult.uri + '`）');
      }
    } else {
      statusLines.push('・Bluesky: 失敗 `' + blueskyResult.error + '`');
    }
  }

  const embed = {
    title: item.title,
    url: item.link,
    color,
    description: statusLines.join('\n') + '\n\n**投稿文面:**\n```\n' + tweetText + '\n```'
  };

  if (item.thumbnailUrl) {
    embed.image = { url: item.thumbnailUrl };
  }

  const postUrl = new URL(DISCORD_WEBHOOK_URL.trim());
  postUrl.searchParams.set('wait', 'true');

  const res = await fetch(postUrl.toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, embeds: [embed] })
  });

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

async function processNewItems(entries, { label, stateFile, defaultTags, draftMode, skipFilter }) {
  if (entries.length === 0) {
    console.log('[' + label + '] フィードに項目がありません');
    return;
  }

  const lastId = fs.existsSync(stateFile)
    ? fs.readFileSync(stateFile, 'utf8').trim()
    : '';

  // 初回実行時は最新IDだけ記録して終了（過去投稿の誤爆防止）
  if (!lastId) {
    fs.writeFileSync(stateFile, entries[0].id);
    console.log('[' + label + '] 初回実行: 最新IDを記録しました ->', entries[0].id);
    return;
  }

  const newItems = [];
  for (const item of entries) {
    if (item.id === lastId) break;
    if (skipFilter && skipFilter(item)) continue;
    newItems.push(item);
  }

  if (newItems.length === 0) {
    console.log('[' + label + '] 新着なし');
    return;
  }

  for (const item of newItems.reverse()) {
    const tweetText = buildTweetText(item.title, item.link, defaultTags);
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
        const bsky = await postToBluesky(item.title, item.link, defaultTags);
        blueskyResult = { ok: true, uri: bsky.uri, postUrl: bsky.postUrl, text: bsky.text };
        console.log('[' + label + '] Bluesky送信完了:', item.title, bsky.uri);
      } catch (err) {
        blueskyResult = { ok: false, error: err.message };
        console.error('[' + label + '] Bluesky送信失敗:', item.title, err.message);
      }
    }

    const messageId = await sendToDiscord(item, tweetText, bufferResult, blueskyResult, {
      label,
      draftMode
    });
    console.log('[' + label + '] Discord通知完了:', item.title);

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

  fs.writeFileSync(stateFile, entries[0].id);
}

async function checkYouTube() {
  const rssUrl = 'https://www.youtube.com/feeds/videos.xml?channel_id=' + CHANNEL_ID;
  const res = await fetch(rssUrl);
  if (!res.ok) {
    throw new Error('YouTube RSS取得失敗: ' + res.status);
  }

  const xml = await res.text();
  const entryRegex = /<entry>([\s\S]*?)<\/entry>/g;
  const entries = [];
  let match;

  while ((match = entryRegex.exec(xml)) !== null) {
    const block = match[1];
    const videoId = firstMatch(block, /<yt:videoId>(.*?)<\/yt:videoId>/);
    const titleRaw = firstMatch(block, /<title>([\s\S]*?)<\/title>/);
    const link = firstMatch(block, /<link rel="alternate" href="(.*?)"\/>/);

    if (videoId && titleRaw && link) {
      entries.push({
        id: videoId,
        title: decodeXml(titleRaw),
        link,
        thumbnailUrl: 'https://i.ytimg.com/vi/' + videoId + '/maxresdefault.jpg'
      });
    }
  }

  await processNewItems(entries, {
    label: '動画',
    stateFile: YOUTUBE_STATE_FILE,
    defaultTags: YOUTUBE_DEFAULT_TAGS,
    draftMode: YOUTUBE_DRAFT_MODE,
    skipFilter: item => EXCLUDE_SHORTS && item.link.includes('/shorts/')
  });
}

async function checkWordPress() {
  const res = await fetch(WP_RSS_URL, {
    headers: { 'User-Agent': 'smartgamecap-notifier/1.0' }
  });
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

    if (titleRaw && linkRaw) {
      const link = decodeXml(linkRaw);
      const id = guidRaw ? decodeXml(guidRaw) : link;
      entries.push({
        id,
        title: decodeXml(titleRaw),
        link,
        thumbnailUrl: null
      });
    }
  }

  await processNewItems(entries, {
    label: '記事',
    stateFile: WP_STATE_FILE,
    defaultTags: WP_DEFAULT_TAGS,
    draftMode: WP_DRAFT_MODE
  });
}

async function main() {
  const required = [
    CHANNEL_ID,
    DISCORD_WEBHOOK_URL,
    BUFFER_API_KEY,
    BUFFER_CHANNEL_ID
  ];
  if (required.some(v => !v)) {
    throw new Error(
      '環境変数（YOUTUBE_CHANNEL_ID / DISCORD_WEBHOOK_URL / BUFFER_API_KEY / BUFFER_CHANNEL_ID）のいずれかが未設定です'
    );
  }

  let hasError = false;

  if (await cleanupExpiredDiscordMessages()) {
    hasError = true;
  }

  try {
    await checkYouTube();
  } catch (err) {
    hasError = true;
    console.error('[動画] チェック失敗:', err.message);
  }

  if (WP_ENABLED) {
    try {
      await checkWordPress();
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
