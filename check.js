const fs = require('fs');

// ===== 設定エリア =====
const CHANNEL_ID = process.env.YOUTUBE_CHANNEL_ID;
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL;
const BUFFER_API_KEY = process.env.BUFFER_API_KEY;
const BUFFER_CHANNEL_ID = process.env.BUFFER_CHANNEL_ID;

// YouTube設定
const EXCLUDE_SHORTS = true; // ショート動画を除外する場合は true
const YOUTUBE_STATE_FILE = 'last_video_id.txt';
const YOUTUBE_DRAFT_MODE = false; // YouTube本番運用は false（下書きテスト中なら true）

// WordPress設定
const WP_ENABLED = true; // WordPress監視を有効にする場合は true
const WP_RSS_URL = 'https://smartgamecap.net/?feed=rss2';
const WP_STATE_FILE = 'last_wp_id.txt';
const WP_DRAFT_MODE = false; // ★初回テスト時は true、確認後に false へ変更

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

function buildTweetText(title, link, defaultTags) {
  const matchedRule = RULES.find(rule =>
    rule.keywords.some(kw => title.toLowerCase().includes(kw.toLowerCase()))
  );

  const tags = matchedRule ? matchedRule.tags : defaultTags;
  const hashtags = tags.join(' ');

  return hashtags ? title + '\n' + link + '\n\n' + hashtags : title + '\n' + link;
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
  if (json.errors?.length) {
    throw new Error(json.errors.map(e => e.message).join(', '));
  }

  const result = json.data?.createPost;
  if (result?.message) {
    throw new Error(result.message);
  }

  return result?.post;
}

async function sendToDiscord(item, tweetText, bufferResult, { label, draftMode }) {
  const xIntentUrl = 'https://x.com/intent/tweet?text=' + encodeURIComponent(tweetText);

  let content;
  let color;
  let statusLine;

  if (bufferResult.ok) {
    content = draftMode
      ? '📝 **新着' + label + 'を検知し、Bufferの下書きに保存しました**'
      : '✅ **新着' + label + 'を検知し、Xへ自動ポストしました！**';
    color = draftMode ? 0x3498db : 0x2ecc71;
    statusLine = draftMode
      ? 'Buffer下書き保存完了（ID: `' + bufferResult.postId + '`）'
      : 'Buffer経由でXへ自動投稿完了（ID: `' + bufferResult.postId + '`）';
  } else {
    content = '⚠️ **新着' + label + 'を検知しましたが、Xへの自動ポストに失敗しました**';
    color = 0xff0000;
    statusLine =
      'エラー内容: `' +
      bufferResult.error +
      '`\n👉 **[ここをクリックして手動でXにポストする](' +
      xIntentUrl +
      ')**';
  }

  const embed = {
    title: item.title,
    url: item.link,
    color,
    description: statusLine + '\n\n**投稿文面:**\n```\n' + tweetText + '\n```'
  };

  if (item.thumbnailUrl) {
    embed.image = { url: item.thumbnailUrl };
  }

  const res = await fetch(DISCORD_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, embeds: [embed] })
  });

  if (!res.ok) {
    throw new Error('Discord送信失敗: ' + res.status + ' ' + (await res.text()));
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

    try {
      const post = await postToBuffer(tweetText, draftMode);
      bufferResult = { ok: true, postId: post?.id ?? 'unknown' };
      console.log('[' + label + '] Buffer送信完了:', item.title, bufferResult.postId);
    } catch (err) {
      bufferResult = { ok: false, error: err.message };
      console.error('[' + label + '] Buffer送信失敗:', item.title, err.message);
    }

    await sendToDiscord(item, tweetText, bufferResult, { label, draftMode });
    console.log('[' + label + '] Discord通知完了:', item.title);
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
