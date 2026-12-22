// Who may upload, overwrite, read or delete packing videos (storage.rules),
// checked against the Firebase emulators. Run by .github/workflows/storage-rules.yml:
//   firebase emulators:exec --only auth,storage --project demo-vms \
//     --config firebase.rules-test.json "node scripts/test-storage-rules.mjs"
import { randomUUID } from 'node:crypto';

const AUTH = `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099'}`;
const STORAGE = `http://${process.env.FIREBASE_STORAGE_EMULATOR_HOST || '127.0.0.1:9199'}`;
const BUCKET = 'demo-vms.appspot.com';

async function json(url, body, headers = {}) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(`${url}: ${res.status} ${data.error?.message}`);
  return data;
}

/** A signed-in account whose token carries the claims GET /api/me would set. */
async function account(email, orgId) {
  const password = randomUUID();
  const key = '?key=emulator';
  const { localId } = await json(`${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signUp${key}`, { email, password, returnSecureToken: true });
  if (orgId) {
    await json(`${AUTH}/identitytoolkit.googleapis.com/v1/projects/demo-vms/accounts:update`,
      { localId, customAttributes: JSON.stringify({ orgId }) }, { Authorization: 'Bearer owner' });
  }
  const { idToken } = await json(`${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword${key}`, { email, password, returnSecureToken: true });
  return { uid: localId, email, token: idToken };
}

const auth = (user) => (user ? { Authorization: `Firebase ${user.token}` } : {});

async function upload(user, path, { contentType = 'video/mp4', metadata = {} } = {}) {
  const boundary = `b${randomUUID()}`;
  const body = [
    `--${boundary}\r\nContent-Type: application/json; charset=utf-8\r\n\r\n`,
    `${JSON.stringify({ name: path, contentType, metadata })}\r\n`,
    `--${boundary}\r\nContent-Type: ${contentType}\r\n\r\nnot really a video\r\n--${boundary}--`,
  ].join('');
  const res = await fetch(`${STORAGE}/v0/b/${BUCKET}/o?name=${encodeURIComponent(path)}`, {
    method: 'POST',
    headers: { ...auth(user), 'X-Goog-Upload-Protocol': 'multipart', 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
  return res.status;
}

const object = async (user, method, path, query = '') =>
  (await fetch(`${STORAGE}/v0/b/${BUCKET}/o/${encodeURIComponent(path)}${query}`, { method, headers: auth(user) })).status;

let failures = 0;
function expect(name, status, allowed) {
  const ok = allowed ? status === 200 : status === 401 || status === 403;
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${allowed ? 'allowed' : 'refused'}: ${name} (HTTP ${status})`);
}

const packer = await account('packer@example.test', 'org-a');
const colleague = await account('colleague@example.test', 'org-a');
const outsider = await account('outsider@example.test', 'org-b');
const unclaimed = await account('new@example.test', null);

const id = randomUUID();
const path = `packing-videos/org-a/2026/01/01/SF1/${id}.mp4`;
const own = (user, extra = {}) => ({ metadata: { recordingSessionId: id, uploaderUid: user.uid, operatorUid: user.email, ...extra } });
const fresh = () => {
  const other = randomUUID();
  return { path: `packing-videos/org-a/2026/01/01/SF2/${other}.mp4`, metadata: { recordingSessionId: other } };
};
const tryNew = (user, extra = {}, options = {}) => {
  const target = fresh();
  return upload(user, target.path, { ...options, metadata: { ...target.metadata, ...extra } });
};

expect('a packer uploads their own video', await upload(packer, path, own(packer)), true);
expect('the same packer sends it again after an interrupted upload', await upload(packer, path, own(packer)), true);
expect('an older app that names only the operator email', await tryNew(packer, { operatorUid: packer.email }), true);

expect('nobody signed in', await tryNew(null, { uploaderUid: 'x' }), false);
expect('an account with no organization', await tryNew(unclaimed, { uploaderUid: unclaimed.uid }), false);
expect('a member of another organization', await tryNew(outsider, { uploaderUid: outsider.uid }), false);
expect('naming someone else as the uploader', await tryNew(packer, { uploaderUid: colleague.uid }), false);
expect('a colleague overwriting the video', await upload(colleague, path, own(colleague)), false);
expect('a file that is not a video', await tryNew(packer, { uploaderUid: packer.uid }, { contentType: 'text/html' }), false);
expect('a file name that does not match the recording', await upload(packer, `packing-videos/org-a/x/${randomUUID()}.mp4`, own(packer)), false);
expect('a path outside packing videos', await upload(packer, `packing-images/org-a/${id}.mp4`, own(packer)), false);
expect('the packer reading the video directly', await object(packer, 'GET', path, '?alt=media'), false);
expect('a stranger reading the video', await object(null, 'GET', path, '?alt=media'), false);
expect('the packer deleting the video', await object(packer, 'DELETE', path), false);

console.log(failures ? `\n${failures} rule check(s) failed` : '\nAll storage rule checks passed');
process.exit(failures ? 1 : 0);
