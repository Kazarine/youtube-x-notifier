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
    'query GetAssets($orgId: OrganizationId!,$ids: [AssetId!]!) {',
    '  assets(input: { organizationId: $orgId, ids:$ids }) {',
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
  if (!text || !Array.isArray(facets) || !facets.length) return text;
