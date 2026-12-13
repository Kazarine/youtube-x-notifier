const fs = require('fs');

// ===== 設定エリア =====
const CHANNEL_ID = process.env.UCI8viFiYFS12IH2Yodxm0XA;
const DISCORD_WEBHOOK_URL = process.env.https://discord.com/api/webhooks/1581655004547256454/FY9LE86pyGRWpzA8n66nhqnf4xwLp-WwtWvwgDKgi2S0jaQg-XIM1c879idXokICu1YO;
const EXCLUDE_SHORTS = true; // ショート動画を除外する場合は true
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

async function sendToDiscord(video) {
  const tweetText = buildTweetText(video);
  const xIntentUrl = `https://x.com/intent/tweet?text=${encodeURIComponent(tweetText)}`;
  const thumbnailUrl = `https://i.ytimg.com/vi/${video.videoId}/maxresdefault.jpg`;

  const payload = {
    content: '🎬 **新着動画を検知しました！**',
    embeds: [
      {
        title: video.title,
        url: video.link,
        color: 0xff0000,
        description: `👉 **[ここをクリックしてXにポストする](${xIntentUrl})**\n\n**生成された文面プレビュー:**\n\`\`\`\n${tweetText}\n\`\`\``,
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
  if (!CHANNEL_ID || !DISCORD_WEBHOOK_URL) {
    throw new Error('環境変数 YOUTUBE_CHANNEL_ID または DISCORD_WEBHOOK_URL が未設定です');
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
    await sendToDiscord(video);
    console.log('通知完了:', video.title);
  }

  fs.writeFileSync(STATE_FILE, entries[0].videoId);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
