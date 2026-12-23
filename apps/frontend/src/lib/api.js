import { token } from '$lib/stores/auth'
import { get } from 'svelte/store'
import { getClientPubKey, decryptIfNeeded } from '$lib/crypto'

const EXAM_URL = import.meta.env.PUBLIC_EXAM_URL ?? '/api/exams'
const SUB_URL = import.meta.env.PUBLIC_SUBMISSION_URL ?? '/api/submissions'
const USER_URL = import.meta.env.PUBLIC_USER_URL ?? '/api/users'
const INTERACTION_URL = import.meta.env.PUBLIC_INTERACTION_URL ?? '/api/interactions'
const GENERATOR_URL = import.meta.env.PUBLIC_GENERATOR_URL ?? '/api/generator'
const NOTIFICATION_URL = import.meta.env.PUBLIC_NOTIFICATION_URL ?? '/api/notifications'

function authHeaders(json = true) {
  const t = get(token)
  const headers = {}
  if (json) headers['Content-Type'] = 'application/json'
  if (t) headers['Authorization'] = `Bearer ${t}`
  return headers
}

// Drop-in replacement for fetch that:
//  1. Adds X-Client-Pubkey header when encryption is configured
//  2. Wraps response.json() to auto-decrypt { iv, data } envelopes
async function apiFetch(url, options = {}) {
  const pubkey = await getClientPubKey()
  const opts = pubkey
    ? { ...options, headers: { ...options.headers, 'X-Client-Pubkey': pubkey } }
    : options

  const res = await fetch(url, opts)

  if (!pubkey) return res

  return {
    ok: res.ok,
    status: res.status,
    headers: res.headers,
    json: async () => decryptIfNeeded(await res.json()),
    text: () => res.text(),
    blob: () => res.blob()
  }
}

// Re-sends a request the rate limiter turned away (it was never processed, so
// this is safe for writes too). For bulk saves and for submitting an exam.
export async function retry429(send, retries = 8) {
  for (let attempt = 0; ; attempt++) {
    const res = await send()
    if (res.status !== 429 || attempt >= retries) return res
    const secs = Number(res.headers.get('retry-after')) || 2
    await new Promise(r => setTimeout(r, secs * 1000))
  }
}

export const examApi = {
  list: () => apiFetch(`${EXAM_URL}/exams`, { headers: authHeaders(false) }),
  listByCreator: (creatorId) => apiFetch(`${EXAM_URL}/exams?creator_id=${creatorId}`, { headers: authHeaders(false) }),
  get: (id) => apiFetch(`${EXAM_URL}/exams/${id}`, { headers: authHeaders(false) }),
  getPreview: (id) => apiFetch(`${EXAM_URL}/exams/${id}?preview=true`, { headers: authHeaders(false) }),
  create: (data) =>
    apiFetch(`${EXAM_URL}/exams`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(data)
    }),
  update: (id, data) =>
    apiFetch(`${EXAM_URL}/exams/${id}`, {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify(data)
    }),
  remove: (id) =>
    apiFetch(`${EXAM_URL}/exams/${id}`, { method: 'DELETE', headers: authHeaders(false) }),
  addQuestion: (examId, data) =>
    apiFetch(`${EXAM_URL}/exams/${examId}/questions`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(data)
    }),
  updateQuestion: (examId, qid, data) =>
    apiFetch(`${EXAM_URL}/exams/${examId}/questions/${qid}`, {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify(data)
    }),
  removeQuestion: (examId, qid) =>
    apiFetch(`${EXAM_URL}/exams/${examId}/questions/${qid}`, {
      method: 'DELETE',
      headers: authHeaders(false)
    })
}

export const submissionApi = {
  start: (exam_id) =>
    apiFetch(`${SUB_URL}/submissions/start`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ exam_id })
    }),
  saveProgress: (id, answers, sessionId = null) =>
    apiFetch(`${SUB_URL}/submissions/${id}/progress`, {
      method: 'PUT',
      headers: { ...authHeaders(), ...(sessionId ? { 'x-exam-session': sessionId } : {}) },
      body: JSON.stringify({ answers })
    }),
  submitById: (id, answers, sessionId = null) =>
    apiFetch(`${SUB_URL}/submissions/${id}/submit`, {
      method: 'POST',
      headers: { ...authHeaders(), ...(sessionId ? { 'x-exam-session': sessionId } : {}) },
      body: JSON.stringify({ answers })
    }),
  // Anonymous one-shot grading — no session, no credits, nothing saved server-side.
  guestSubmit: (exam_id, answers) =>
    apiFetch(`${SUB_URL}/submissions/guest-submit`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ exam_id, answers })
    }),
  getActive: (exam_id) =>
    apiFetch(`${SUB_URL}/submissions/active?exam_id=${exam_id}`, { headers: authHeaders(false) }),
  get: (id) => apiFetch(`${SUB_URL}/submissions/${id}`, { headers: authHeaders(false) }),
  list: (params = {}) => {
    const qs = new URLSearchParams(params).toString()
    return apiFetch(`${SUB_URL}/submissions?${qs}`, { headers: authHeaders(false) })
  }
}

export const userApi = {
  getProfile: (id) => apiFetch(`${USER_URL}/${id}`, { headers: authHeaders(false) }),
  getPublicProfile: (userId) => apiFetch(`${USER_URL}/public/profile/${userId}`),
  updateProfile: (id, data) =>
    apiFetch(`${USER_URL}/${id}`, {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify(data)
    }),
  adminListUsers: () => apiFetch(`${USER_URL}/admin/users`, { headers: authHeaders(false) }),
  adminGetUser: (id) => apiFetch(`${USER_URL}/admin/users/${id}`, { headers: authHeaders(false) }),
  adminCreateUser: (data) =>
    apiFetch(`${USER_URL}/admin/users`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(data)
    }),
  adminUpdateRole: (id, role) =>
    apiFetch(`${USER_URL}/admin/users/${id}/role`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ role })
    }),
  adminUpdateCredits: (id, credits) =>
    apiFetch(`${USER_URL}/admin/users/${id}/credits`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ credits })
    }),
  adminUpdateEmail: (id, email) =>
    apiFetch(`${USER_URL}/admin/users/${id}/email`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ email })
    }),
  upgradeToTeacher: () =>
    apiFetch(`${USER_URL}/upgrade-to-teacher`, {
      method: 'POST',
      headers: authHeaders(false)
    }),
  getReferral: () => apiFetch(`${USER_URL}/referrals/me`, { headers: authHeaders(false) }),
  claimReferral: () =>
    apiFetch(`${USER_URL}/referrals/claim`, {
      method: 'POST',
      headers: authHeaders(false)
    }),
  getPublicSettings: () => apiFetch(`${USER_URL}/public/settings`),
  getSettings: () => apiFetch(`${USER_URL}/admin/settings`, { headers: authHeaders(false) }),
  updateSettings: (data) =>
    apiFetch(`${USER_URL}/admin/settings`, {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify(data)
    }),
  adminNormalizeCoverImages: () =>
    apiFetch(`${USER_URL}/admin/normalize-cover-images`, {
      method: 'POST',
      headers: authHeaders(false)
    })
}

export const apiKeyApi = {
  list: () => apiFetch(`${USER_URL}/api-keys`, { headers: authHeaders(false) }),
  create: (name) =>
    apiFetch(`${USER_URL}/api-keys`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ name })
    }),
  revoke: (id) =>
    apiFetch(`${USER_URL}/api-keys/${id}`, { method: 'DELETE', headers: authHeaders(false) })
}

export const collectionApi = {
  list: () => apiFetch(`${EXAM_URL}/collections`, { headers: authHeaders(false) }),
  get: (id) => apiFetch(`${EXAM_URL}/collections/${id}`, { headers: authHeaders(false) }),
  create: (data) =>
    apiFetch(`${EXAM_URL}/collections`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(data)
    }),
  update: (id, data) =>
    apiFetch(`${EXAM_URL}/collections/${id}`, {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify(data)
    }),
  remove: (id) =>
    apiFetch(`${EXAM_URL}/collections/${id}`, { method: 'DELETE', headers: authHeaders(false) })
}

export const badgeApi = {
  list: (userId) => apiFetch(`${USER_URL}/badges/${userId}`, { headers: authHeaders(false) })
}

export const commentApi = {
  // aggregate like/comment counts + caller's like state
  summary: (examId) =>
    apiFetch(`${INTERACTION_URL}/exams/${examId}/summary`, { headers: authHeaders(false) }),
  list: (examId, page = 1) =>
    apiFetch(`${INTERACTION_URL}/exams/${examId}/comments?page=${page}`, { headers: authHeaders(false) }),
  create: (examId, content) =>
    apiFetch(`${INTERACTION_URL}/exams/${examId}/comments`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ content })
    }),
  update: (id, content) =>
    apiFetch(`${INTERACTION_URL}/comments/${id}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ content })
    }),
  remove: (id) =>
    apiFetch(`${INTERACTION_URL}/comments/${id}`, { method: 'DELETE', headers: authHeaders(false) })
}

export const likeApi = {
  toggle: (examId) =>
    apiFetch(`${INTERACTION_URL}/exams/${examId}/like`, { method: 'POST', headers: authHeaders(false) })
}

export const reportApi = {
  create: (examId, category, description) =>
    apiFetch(`${INTERACTION_URL}/exams/${examId}/reports`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ category, description })
    }),
  mine: () => apiFetch(`${INTERACTION_URL}/reports/mine`, { headers: authHeaders(false) }),
  inbox: (status = null) => {
    const qs = status ? `?status=${status}` : ''
    return apiFetch(`${INTERACTION_URL}/reports/inbox${qs}`, { headers: authHeaders(false) })
  },
  inboxCount: () => apiFetch(`${INTERACTION_URL}/reports/inbox/count`, { headers: authHeaders(false) }),
  respond: (id, response, status = 'resolved') =>
    apiFetch(`${INTERACTION_URL}/reports/${id}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ response, status })
    })
}

export const uploadApi = {
  upload: (file, type, oldUrl = null) => {
    const t = get(token)
    const form = new FormData()
    form.append('file', file)
    form.append('type', type)
    if (oldUrl) form.append('old_url', oldUrl)
    return apiFetch(`${USER_URL}/upload`, {
      method: 'POST',
      headers: t ? { Authorization: `Bearer ${t}` } : {},
      body: form
    })
  }
}

export const generatorApi = {
  generate: (file, params) => {
    const t = get(token)
    const form = new FormData()
    form.append('file', file)
    form.append('params', JSON.stringify(params))
    return apiFetch(`${GENERATOR_URL}/generate`, {
      method: 'POST',
      headers: t ? { Authorization: `Bearer ${t}` } : {},
      body: form
    })
  },
  listJobs: () => apiFetch(`${GENERATOR_URL}/generate/jobs`, { headers: authHeaders(false) }),
  getJob: (id) => apiFetch(`${GENERATOR_URL}/generate/jobs/${id}`, { headers: authHeaders(false) }),
  listKeys: () => apiFetch(`${GENERATOR_URL}/generate/keys`, { headers: authHeaders(false) }),
  saveKey: (apiKey) =>
    apiFetch(`${GENERATOR_URL}/generate/keys`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ api_key: apiKey })
    }),
  deleteKey: (id) =>
    apiFetch(`${GENERATOR_URL}/generate/keys/${id}`, { method: 'DELETE', headers: authHeaders(false) }),
  getPlatformKey: () => apiFetch(`${GENERATOR_URL}/generate/platform-key`, { headers: authHeaders(false) }),
  savePlatformKey: (apiKey) =>
    apiFetch(`${GENERATOR_URL}/generate/platform-key`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ api_key: apiKey })
    }),
  deletePlatformKey: () =>
    apiFetch(`${GENERATOR_URL}/generate/platform-key`, { method: 'DELETE', headers: authHeaders(false) })
}

export const notificationApi = {
  getPreferences: () => apiFetch(`${NOTIFICATION_URL}/preferences`, { headers: authHeaders(false) }),
  updatePreferences: (data) =>
    apiFetch(`${NOTIFICATION_URL}/preferences`, { method: 'PUT', headers: authHeaders(), body: JSON.stringify(data) }),
  adminGetSubscriptions: () => apiFetch(`${NOTIFICATION_URL}/admin/subscriptions`, { headers: authHeaders(false) }),
  adminUpdateSubscriptions: (data) =>
    apiFetch(`${NOTIFICATION_URL}/admin/subscriptions`, { method: 'PUT', headers: authHeaders(), body: JSON.stringify(data) }),
  adminListQueue: (status) =>
    apiFetch(`${NOTIFICATION_URL}/admin/queue${status ? `?status=${status}` : ''}`, { headers: authHeaders(false) }),
  adminRetryQueueItem: (id) =>
    apiFetch(`${NOTIFICATION_URL}/admin/queue/${id}/retry`, { method: 'POST', headers: authHeaders(false) })
}

export const systemApi = {
  getServices: () => apiFetch(`${USER_URL}/admin/system/services`, { headers: authHeaders(false) }),
  getDatabase: () => apiFetch(`${USER_URL}/admin/system/database`, { headers: authHeaders(false) }),
  getLogs: (service, tail = 200) =>
    apiFetch(`${USER_URL}/admin/system/logs?service=${encodeURIComponent(service)}&tail=${tail}`, { headers: authHeaders(false) })
}

export const storageApi = {
  getOrphans: (minAgeHours) =>
    apiFetch(`${USER_URL}/admin/storage/orphans${minAgeHours != null ? `?minAgeHours=${minAgeHours}` : ''}`, { headers: authHeaders(false) }),
  deleteOrphans: (keys) =>
    apiFetch(`${USER_URL}/admin/storage/orphans`, { method: 'DELETE', headers: authHeaders(), body: JSON.stringify({ keys }) })
}
