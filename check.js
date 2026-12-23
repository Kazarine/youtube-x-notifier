const fs = require('fs');

// ===== 設定エリア =====
const CHANNEL_ID = process.env.YOUTUBE_CHANNEL_ID;
const DISCORD_WEBHOOK_URL = process.env.DISCORD_WEBHOOK_URL;
const BUFFER_API_KEY = process.env.BUFFER_API_KEY;
const BUFFER_CHANNEL_ID = process.env.BUFFER_CHANNEL_ID;

const EXCLUDE_SHORTS = true; // ショート動画を除外する場合は true
const BUFFER_DRAFT_MODE = false; // ★初回テスト時は true（下書き保存）、本番運用時に false へ変更
const STATE_FILE = 'last_video_id.txt';

// タイトルに応じたハッシュタグのルール（上から優先判定）
const RULES = [
  {
    keywords: ['エンドフィールド', 'Endfield'],
    tags: ['#アークナイツエンドフィールド', '#エンドフィールド']
  },
  {
    keywords: ['白銀の城'],
    tags: ['#白銀の城']
  }
  {
    keywords: ['アークナイツ', '明日方舟', 'Arknights'],
    tags: ['#アークナイツ'] // タグ自体を付けたくない場合は [] にする
  }
];

// どのキーワードにも一致しなかった場合のデフォルトタグ（不要なら [] にする）
const DEFAULT_TAGS = ['#YouTube'];
// =====================

function decodeXml(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function buildTweetText(video) {
  const matchedRule = RULES.find(rule =>
    rule.keywords.some(kw => video.title.toLowerCase().includes(kw.toLowerCase()))
  );

  const tags = matchedRule ? matchedRule.tags : DEFAULT_TAGS;
  const hashtags = tags.join(' ');

  return hashtags
    ? `${video.title}\n${video.link}\n\n${hashtags}`
    : `${video.title}\n${video.link}`;
}

async function postToBuffer(tweetText) {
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
    mode: BUFFER_DRAFT_MODE ? 'addToQueue' : 'shareNow',
    ...(BUFFER_DRAFT_MODE ? { saveToDraft: true } : {})
  };

  const res = await fetch('https://api.buffer.com', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${BUFFER_API_KEY}`
    },
    body: JSON.stringify({ query, variables: { input } })
  });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${await res.text()}`);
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

async function sendToDiscord(video, tweetText, bufferResult) {
  const xIntentUrl = `https://x.com/intent/tweet?text=${encodeURIComponent(tweetText)}`;
  const thumbnailUrl = `https://i.ytimg.com/vi/${video.videoId}/maxresdefault.jpg`;

  let content;
  let color;
  let statusLine;

  if (bufferResult.ok) {
    content = BUFFER_DRAFT_MODE
      ? '📝 **新着動画を検知し、Bufferの下書きに保存しました**'
      : '✅ **新着動画を検知し、Xへ自動ポストしました！**';
    color = BUFFER_DRAFT_MODE ? 0x3498db : 0x2ecc71;
    statusLine = BUFFER_DRAFT_MODE
      ? `Buffer下書き保存完了（ID: \`${bufferResult.postId}\`）`
      : `Buffer経由でXへ自動投稿完了（ID: \`${bufferResult.postId}\`）`;
  } else {
    content = '⚠️ **新着動画を検知しましたが、Xへの自動ポストに失敗しました**';
    color = 0xff0000;
    statusLine = `エラー内容: \`${bufferResult.error}\`\n👉 **[ここをクリックして手動でXにポストする](${xIntentUrl})**`;
  }

  const payload = {
    content,
    embeds: [
      {
        title: video.title,
        url: video.link,
        color,
        description: `${statusLine}\n\n**投稿文面:**\n\`\`\`\n${tweetText}\n\`\`\``,
        image: { url: thumbnailUrl }
      }
    ]
  };

  const res = await fetch(DISCORD_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    throw new Error(`Discord送信失敗: ${res.status} ${await res.text()}`);
  }
}

async function main() {
  if (!CHANNEL_ID || !DISCORD_WEBHOOK_URL || !BUFFER_API_KEY || !BUFFER_CHANNEL_ID) {
    throw new Error(
      '環境変数（YOUTUBE_CHANNEL_ID / DISCORD_WEBHOOK_URL / BUFFER_API_KEY / BUFFER_CHANNEL_ID）のいずれかが未設定です'
    );
  }

  const rssUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${CHANNEL_ID}`;
  const res = await fetch(rssUrl);
  if (!res.ok) {
    throw new Error(`RSS取得失敗: ${res.status}`);
  }

  const xml = await res.text();
  const entryRegex = /<entry>([\s\S]*?)<\/entry>/g;
  const entries = [];
  let match;

  while ((match = entryRegex.exec(xml)) !== null) {
    const block = match[1];
    const videoId = (block.match(/<yt:videoId>(.*?)<\/yt:videoId>/) || [])[1];
    const titleRaw = (block.match(/<title>([\s\S]*?)<\/title>/) || [])[1];
    const link = (block.match(/<link rel="alternate" href="(.*?)"\/>/) || [])[1];

    if (videoId && titleRaw && link) {
      entries.push({ videoId, title: decodeXml(titleRaw), link });
    }
  }

  if (entries.length === 0) return;

  const lastVideoId = fs.existsSync(STATE_FILE)
    ? fs.readFileSync(STATE_FILE, 'utf8').trim()
    : '';

  // 初回実行時は最新IDを記録して終了（過去動画の誤爆を防ぐ）
  if (!lastVideoId) {
    fs.writeFileSync(STATE_FILE, entries[0].videoId);
    console.log('初回実行: 最新動画IDを記録しました ->', entries[0].videoId);
    return;
  }

  const newVideos = [];
  for (const video of entries) {
    if (video.videoId === lastVideoId) break;
    if (EXCLUDE_SHORTS && video.link.includes('/shorts/')) continue;
    newVideos.push(video);
  }

  if (newVideos.length === 0) {
    console.log('新着動画なし');
    return;
  }

  for (const video of newVideos.reverse()) {
    const tweetText = buildTweetText(video);
    let bufferResult;

    try {
      const post = await postToBuffer(tweetText);
      bufferResult = { ok: true, postId: post?.id || 'unknown' };
      console.log('Buffer送信完了:', video.title, bufferResult.postId);
    } catch (err) {
      bufferResult = { ok: false, error: err.message };
      console.error('Buffer送信失敗:', video.title, err.message);
    }

    await sendToDiscord(video, tweetText, bufferResult);
    console.log('Discord通知完了:', video.title);
  }

  fs.writeFileSync(STATE_FILE, entries[0].videoId);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
