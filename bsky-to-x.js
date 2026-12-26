const fs = require('node:fs');

const BSKY_HANDLE = process.env.BLUESKY_HANDLE;
const BUFFER_API_KEY = process.env.BUFFER_API_KEY;
const BUFFER_CHANNEL_ID = process.env.BUFFER_CHANNEL_ID;
const DRY_RUN = process.env.DRY_RUN === 'true';

const STATE_FILE = 'last_bsky_uri.txt';
const SKIP_KEYWORDS = ['smartgamecap.net', 'youtu.be/', 'youtube.com/watch'];
const MANUAL_SKIP_MARKER = '🔒';
const MAX_POSTS_PER_RUN = 3;
const FETCH_TIMEOUT_MS = 15000;

async function fetchWithRetry(url, options, timeoutMs) {
  const limit = timeoutMs ? timeoutMs : FETCH_TIMEOUT_MS;
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(function () { controller.abort(); }, limit);
    try {
      const merged = Object.assign({}, options, { signal: controller.signal });
      const res = await fetch(url, merged);
      clearTimeout(timer);
      const isTransient = res.status === 429 ? true : (res.status >= 500 ? true : false);
      if (isTransient && attempt === 0) {
        await new Promise(function (r) { setTimeout(r, 3000); });
        continue;
      }
      return res;
    } catch (err) {
      clearTimeout(timer);
      if (attempt === 0) {
        await new Promise(function (r) { setTimeout(r, 3000); });
        continue;
      }
      throw err;
    }
  }
}

async function fetchJson(url, options, timeoutMs) {
  const res = await fetchWithRetry(url, options, timeoutMs);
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
  const imgRes = await fetchWithRetry(imageUrl, { method: 'GET' }, 20000);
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
  }, 30000);
  return res.data.id;
}

async function uploadImageToBuffer(orgId, imageUrl, index) {
  const isPng = imageUrl.indexOf('@png') !== -1;
  const ext = isPng ? 'png' : 'jpg';
  const filename = 'bsky_' + index + '.' + ext;

  const res = await fetchWithRetry('https://uploads.buffer.com/uploads/url', {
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
  }, 40000);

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

function restoreFacetLinks(text, facets) {
  if (!text) return text;
  if (!Array.isArray(facets)) return text;
  if (!facets.length) return text;

  const linkEdits = [];
  for (let i = 0; i < facets.length; i++) {
    const f = facets[i];
    if (!f) continue;
    if (!f.index) continue;
    if (!Array.isArray(f.features)) continue;
    for (let j = 0; j < f.features.length; j++) {
      const feat = f.features[j];
      if (feat && feat.$type === 'app.bsky.richtext.facet#link' && feat.uri) {
        linkEdits.push({
          start: f.index.byteStart,
          end: f.index.byteEnd,
          uri: feat.uri
        });
      }
    }
  }
  if (!linkEdits.length) return text;

  linkEdits.sort(function (a, b) { return b.start - a.start; });
  let buf = Buffer.from(text, 'utf8');
  for (let k = 0; k < linkEdits.length; k++) {
    const e = linkEdits[k];
    if (e.start < 0) continue;
    if (e.end > buf.length) continue;
    if (e.start >= e.end) continue;
    const before = buf.subarray(0, e.start);
    const after = buf.subarray(e.end);
    const replacement = Buffer.from(e.uri, 'utf8');
    buf = Buffer.concat([before, replacement, after]);
  }
  return buf.toString('utf8');
}

function buildBskyPostUrl(handle, uri) {
  const parts = String(uri).split('/');
  const rkey = parts[parts.length - 1];
  return 'https://bsky.app/profile/' + handle + '/post/' + rkey;
}

function extractImages(embed) {
  if (!embed) return [];
  if (embed.$type === 'app.bsky.embed.images#view' && Array.isArray(embed.images)) {
    return embed.images.slice(0, 4).map(function (img) { return img.fullsize; });
  }
  if (embed.$type === 'app.bsky.embed.recordWithMedia#view'
    && embed.media
    && embed.media.$type === 'app.bsky.embed.images#view'
    && Array.isArray(embed.media.images)) {
    return embed.media.images.slice(0, 4).map(function (img) { return img.fullsize; });
  }
  return [];
}

function needsBskyBacklink(embed) {
  if (!embed) return false;
  if (embed.$type === 'app.bsky.embed.video#view') return true;
  if (embed.$type === 'app.bsky.embed.record#view') return true;
  if (embed.$type === 'app.bsky.embed.recordWithMedia#view') return true;
  return false;
}

function buildFinalText(post) {
  const record = post.record ? post.record : {};
  const rawText = record.text ? record.text : '';
  let text = restoreFacetLinks(rawText, record.facets);

  if (post.embed && post.embed.$type === 'app.bsky.embed.external#view') {
    const extUri = post.embed.external && post.embed.external.uri ? post.embed.external.uri : '';
    if (extUri && text.indexOf(extUri) === -1) {
      text = text ? (text + '\n' + extUri) : extUri;
    }
  }

  if (needsBskyBacklink(post.embed)) {
    const bskyUrl = buildBskyPostUrl(BSKY_HANDLE, post.uri);
    if (text.indexOf(bskyUrl) === -1) {
      text = text ? (text + '\n' + bskyUrl) : bskyUrl;
    }
  }

  return text;
}

function shouldSkip(post, restoredText) {
  if (restoredText.indexOf(MANUAL_SKIP_MARKER) !== -1) return 'manual_lock';
  for (let i = 0; i < SKIP_KEYWORDS.length; i++) {
    if (restoredText.indexOf(SKIP_KEYWORDS[i]) !== -1) return 'auto_notified';
  }
  if (post.embed && post.embed.$type === 'app.bsky.embed.external#view') {
    const extUri = post.embed.external && post.embed.external.uri ? post.embed.external.uri : '';
    for (let j = 0; j < SKIP_KEYWORDS.length; j++) {
      if (extUri.indexOf(SKIP_KEYWORDS[j]) !== -1) return 'auto_notified';
    }
  }
  return '';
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
    const finalText = buildFinalText(post);
    const skipReason = shouldSkip(post, finalText);

    if (skipReason) {
      console.log('Skipped (' + skipReason + '): ' + post.uri);
      fs.writeFileSync(STATE_FILE, post.uri + '\n');
      continue;
    }

    const imageUrls = extractImages(post.embed);

    if (DRY_RUN) {
      console.log('[DRY_RUN] text=' + finalText + ' / images=' + JSON.stringify(imageUrls));
    } else {
      const assetIds = [];
      for (let m = 0; m < imageUrls.length; m++) {
        const assetId = await uploadImageToBuffer(orgId, imageUrls[m], m);
        assetIds.push(assetId);
      }
      await createBufferPost(finalText, assetIds);
      console.log('Posted to X via Buffer: ' + post.uri + ' (images: ' + assetIds.length + ')');
    }
    fs.writeFileSync(STATE_FILE, post.uri + '\n');
  }
}

main().catch(function (err) {
  console.error(err);
  process.exit(1);
});
