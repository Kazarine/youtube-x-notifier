const fs = require('node:fs');

const BSKY_HANDLE = process.env.BLUESKY_HANDLE;
const BUFFER_API_KEY = process.env.BUFFER_API_KEY;
const BUFFER_CHANNEL_ID = process.env.BUFFER_CHANNEL_ID;
const DRY_RUN = process.env.DRY_RUN === 'true';

const STATE_FILE = 'last_bsky_uri.txt';
const SKIP_KEYWORDS = ['smartgamecap.net', 'youtu.be/', 'youtube.com/watch'];
const MAX_POSTS_PER_RUN = 3;

async function fetchJson(url, options) {
  const res = await fetch(url, options);
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
  if (!res.ok) {
    throw new Error('HTTP ' + res.status + ' ' + url + ': ' + text.slice(0, 300));
  }
  return { status: res.status, data: data };
}

async function bufferGraphQL(query, variables) {
  const res = await fetchJson('https://api.buffer.com', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + BUFFER_API_KEY
    },
    body: JSON.stringify({ query: query, variables: variables })
  });
  if (res.data.errors) {
    throw new Error('Buffer GraphQL error: ' + JSON.stringify(res.data.errors));
  }
  return res.data.data;
}

async function getOrganizationId() {
  const data = await bufferGraphQL('query { account { organizations { id } } }', {});
  const orgs = data && data.account ? data.account.organizations : [];
  if (!orgs.length) throw new Error('Buffer organizationId not found');
  return orgs[0].id;
}

async function waitForAssetReady(orgId, assetId) {
  const query = [
    'query GetAssets($orgId: OrganizationId!, $ids: [AssetId!]!) {',
    '  assets(input: { organizationId: $orgId, ids: $ids }) {',
    '    edges { node { id status } }',
    '  }',
    '}'
  ].join('\n');

  let waitMs = 5000;
  for (let i = 0; i < 6; i++) {
    await new Promise(function (r) { setTimeout(r, waitMs); });
    const data = await bufferGraphQL(query, { orgId: orgId, ids: [assetId] });
    const edges = data && data.assets ? data.assets.edges : [];
    const node = edges.length ? edges[0].node : null;
    if (node && node.status === 'ready') return assetId;
    if (node && node.status === 'failed') throw new Error('Buffer asset failed: ' + assetId);
    waitMs = Math.min(waitMs * 2, 30000);
  }
  throw new Error('Buffer asset timeout: ' + assetId);
}

async function uploadImageBytesFallback(orgId, imageUrl, filename) {
  const imgRes = await fetch(imageUrl);
  if (!imgRes.ok) throw new Error('Failed to fetch Bluesky image: ' + imgRes.status);
  const buf = Buffer.from(await imgRes.arrayBuffer());
  const meta = 'filename ' + Buffer.from(filename).toString('base64')
    + ',organizationId ' + Buffer.from(orgId).toString('base64');

  const res = await fetchJson('https://uploads.buffer.com/uploads', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + BUFFER_API_KEY,
      'Tus-Resumable': '1.0.0',
      'Content-Type': 'application/offset+octet-stream',
      'Upload-Length': String(buf.length),
      'Upload-Metadata': meta
    },
    body: buf
  });
  return res.data.id;
}

async function uploadImageToBuffer(orgId, imageUrl, index) {
  const isPng = imageUrl.indexOf('@png') !== -1;
  const ext = isPng ? 'png' : 'jpg';
  const filename = 'bsky_' + index + '.' + ext;

  const res = await fetch('https://uploads.buffer.com/uploads/url', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + BUFFER_API_KEY,
      'Content-Type': 'application/json',
      'Prefer': 'wait=30'
    },
    body: JSON.stringify({
      url: imageUrl,
      metadata: { filename: filename, organizationId: orgId }
    })
  });

  if (res.status === 422) {
    return await uploadImageBytesFallback(orgId, imageUrl, filename);
  }

  const data = await res.json();
  if (!res.ok) {
    throw new Error('Buffer upload error ' + res.status + ': ' + JSON.stringify(data));
  }
  if (data.status === 'processing') {
    return await waitForAssetReady(orgId, data.id);
  }
  return data.id;
}

async function createBufferPost(text, assetIds) {
  const assets = assetIds.map(function (id) {
    return { image: { id: id } };
  });

  const mutation = [
    'mutation CreatePost($input: CreatePostInput!) {',
    '  createPost(input: $input) {',
    '    ... on PostActionSuccess { post { id text } }',
    '    ... on MutationError { message }',
    '  }',
    '}'
  ].join('\n');

  const input = {
    text: text,
    channelId: BUFFER_CHANNEL_ID,
    schedulingType: 'automatic',
    mode: 'shareNow'
  };
  if (assets.length > 0) {
    input.assets = assets;
  }

  const data = await bufferGraphQL(mutation, { input: input });
  if (data.createPost && data.createPost.message) {
    throw new Error('Buffer createPost error: ' + data.createPost.message);
  }
  return data.createPost;
}

function extractImages(embed) {
  if (!embed) return [];
  if (embed.$type === 'app.bsky.embed.images#view' && Array.isArray(embed.images)) {
    return embed.images.slice(0, 4).map(function (img) { return img.fullsize; });
  }
  return [];
}

function shouldSkip(post) {
  const record = post.record ? post.record : {};
  const text = record.text ? record.text : '';
  for (let i = 0; i < SKIP_KEYWORDS.length; i++) {
    if (text.indexOf(SKIP_KEYWORDS[i]) !== -1) return true;
  }
  if (post.embed && post.embed.$type === 'app.bsky.embed.external#view') {
    const extUri = post.embed.external ? post.embed.external.uri : '';
    for (let j = 0; j < SKIP_KEYWORDS.length; j++) {
      if (extUri.indexOf(SKIP_KEYWORDS[j]) !== -1) return true;
    }
  }
  return false;
}

async function main() {
  const apiUrl = 'https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor='
    + encodeURIComponent(BSKY_HANDLE) + '&limit=10&filter=posts_no_replies';
  const feedRes = await fetchJson(apiUrl, { method: 'GET' });
  const feed = feedRes.data.feed ? feedRes.data.feed : [];

  const ownPosts = feed.filter(function (item) {
    return !item.reason && item.post && item.post.author
      && item.post.author.handle === BSKY_HANDLE;
  }).map(function (item) { return item.post; });

  if (!ownPosts.length) return;

  const lastUri = fs.existsSync(STATE_FILE)
    ? fs.readFileSync(STATE_FILE, 'utf8').trim() : '';

  if (!lastUri) {
    fs.writeFileSync(STATE_FILE, ownPosts[0].uri + '\n');
    console.log('Initialized state with: ' + ownPosts[0].uri);
    return;
  }

  const newPosts = [];
  for (let i = 0; i < ownPosts.length; i++) {
    if (ownPosts[i].uri === lastUri) break;
    newPosts.push(ownPosts[i]);
  }
  if (!newPosts.length) return;

  const toProcess = newPosts.reverse().slice(-MAX_POSTS_PER_RUN);
  const orgId = DRY_RUN ? 'dry-run-org' : await getOrganizationId();

  for (let k = 0; k < toProcess.length; k++) {
    const post = toProcess[k];
    if (shouldSkip(post)) {
      console.log('Skipped auto-notified post: ' + post.uri);
      fs.writeFileSync(STATE_FILE, post.uri + '\n');
      continue;
    }

    const text = post.record && post.record.text ? post.record.text : '';
    const imageUrls = extractImages(post.embed);

    if (DRY_RUN) {
      console.log('[DRY_RUN] text=' + text + ' / images=' + JSON.stringify(imageUrls));
    } else {
      const assetIds = [];
      for (let m = 0; m < imageUrls.length; m++) {
        const assetId = await uploadImageToBuffer(orgId, imageUrls[m], m);
        assetIds.push(assetId);
      }
      await createBufferPost(text, assetIds);
      console.log('Posted to X via Buffer: ' + post.uri + ' (images: ' + assetIds.length + ')');
    }
    fs.writeFileSync(STATE_FILE, post.uri + '\n');
  }
}

main().catch(function (err) {
  console.error(err);
  process.exit(1);
});
