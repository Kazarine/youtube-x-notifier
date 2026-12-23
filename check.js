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
const WP_DRAFT_MODE = true; // ★初回テスト時は true、確認後に false へ変更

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
    body: JSON.stringify({ content, embeds
