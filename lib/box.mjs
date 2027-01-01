// Box: the Briefcase. The only documents the understudy is allowed to act on.
// All paths are relative: the gateway already points at the Box upstream.
import { gw } from './gw.mjs';

const b = (path, init) => gw('box', path, init);

export async function ensureFolder(parentId, name) {
  const listing = await b(`/2.0/folders/${parentId}/items?limit=1000&fields=id,name,type`);
  if (listing.ok && listing.body?.entries) {
    const found = listing.body.entries.find((e) => e.type === 'folder' && e.name === name);
    if (found) return found.id;
  }
  const created = await b('/2.0/folders', { method: 'POST', body: { name, parent: { id: parentId } } });
  if (created.ok) return created.body.id;
  if (created.status === 409) {
    const again = await b(`/2.0/folders/${parentId}/items?limit=1000&fields=id,name,type`);
    const found = again.body?.entries?.find((e) => e.type === 'folder' && e.name === name);
    if (found) return found.id;
  }
  throw new Error(`box folder create failed: ${created.status} ${created.text.slice(0, 300)}`);
}

export async function ensurePath(rootId, segments) {
  let parent = rootId;
  for (const seg of segments) parent = await ensureFolder(parent, seg);
  return parent;
}

export async function listItems(folderId) {
  const r = await b(`/2.0/folders/${folderId}/items?limit=1000&fields=id,name,type,size,modified_at`);
  if (!r.ok) throw new Error(`box list failed: ${r.status} ${r.text.slice(0, 300)}`);
  return r.body.entries || [];
}

export async function readText(fileId) {
  const r = await b(`/2.0/files/${fileId}/content`);
  if (!r.ok) return null;
  if (Buffer.isBuffer(r.body)) return r.body.toString('utf8');
  const raw = typeof r.body === 'string' ? r.body : r.text;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  // A JSON error page can still arrive with a 200 from a proxy.
  if (raw.trimStart().startsWith('{"type":"error"')) return null;
  return raw;
}

export async function uploadText(folderId, name, text) {
  const form = new FormData();
  form.append('attributes', JSON.stringify({ name, parent: { id: folderId } }));
  form.append('file', new Blob([text], { type: 'text/markdown' }), name);
  const r = await b('/upload/files/content', { method: 'POST', body: form });
  if (!r.ok) throw new Error(`box upload failed: ${r.status} ${r.text.slice(0, 300)}`);
  return r.body.entries?.[0] || r.body;
}

export function folderUrl(folderId) {
  return `https://app.box.com/folder/${folderId}`;
}

export async function uploadBytes(folderId, name, bytes, type = 'application/octet-stream') {
  const form = new FormData();
  form.append('attributes', JSON.stringify({ name, parent: { id: folderId } }));
  form.append('file', new Blob([bytes], { type }), name);
  const r = await b('/upload/files/content', { method: 'POST', body: form });
  if (!r.ok) throw new Error(`box upload failed: ${r.status} ${r.text.slice(0, 300)}`);
  return r.body.entries?.[0] || r.body;
}
