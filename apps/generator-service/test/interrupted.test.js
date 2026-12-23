import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.DATABASE_URL ??= 'postgres://test@localhost:5432/test?search_path=quiz_generator'
process.env.USER_SERVICE_URL = 'http://user'
process.env.INTERNAL_API_KEY = 'k'
const { pool } = await import('../src/db.js')
const { refundInterruptedJobs } = await import('../src/routes/generate.js')
const log = { error() {}, warn() {} }

test('interrupted jobs: a failed refund stays owed, a successful one is marked', async () => {
  const marked = []
  pool.query = async (sql, params) => {
    if (/^SELECT/.test(sql.trim())) return { rows: [{ id: 'a', user_id: 'u1', credits_charged: 5 }, { id: 'b', user_id: 'u2', credits_charged: 5 }] }
    marked.push(params[0])
    return { rows: [], rowCount: 1 }
  }
  globalThis.fetch = async (_url, { body }) => new Response('{}', { status: JSON.parse(body).user_id === 'u1' ? 200 : 503 })
  assert.equal(await refundInterruptedJobs(log), 1)
  assert.deepEqual(marked, ['a'])
})
