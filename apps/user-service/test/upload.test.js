import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import crypto from 'node:crypto'
import jwt from 'jsonwebtoken'
import sharp from 'sharp'
import Fastify from 'fastify'
import multipart from '@fastify/multipart'

process.env.DATABASE_URL ??= 'postgres://test@localhost:5432/test?search_path=quiz_users'
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-1234'

test('a large cover sent before its "type" field is stored as a cover, not an avatar', async (t) => {
  const keys = []
  const s3 = http.createServer((req, res) => { keys.push(req.url); req.resume().on('end', () => res.end()) })
  await new Promise(r => s3.listen(0, '127.0.0.1', r))
  Object.assign(process.env, {
    AWS_ENDPOINT: `http://127.0.0.1:${s3.address().port}`, AWS_BUCKET: 'b',
    AWS_ACCESS_KEY_ID: 'x', AWS_SECRET_ACCESS_KEY: 'x'
  })
  const { pool } = await import('../src/db.js')
  const { default: uploadRoutes } = await import('../src/routes/upload.js')
  pool.query = async () => ({ rows: [] })
  const app = Fastify()
  await app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024, files: 1 } })
  app.register(uploadRoutes)
  await app.listen({ port: 0, host: '127.0.0.1' })
  t.after(async () => { await app.close(); s3.close() })

  // Noise doesn't compress, so this really is several network chunks.
  const png = await sharp(crypto.randomBytes(700 * 500 * 3), { raw: { width: 700, height: 500, channels: 3 } }).png().toBuffer()
  assert.ok(png.length > 500 * 1024)
  const form = new FormData()
  form.append('file', new Blob([png], { type: 'image/png' }), 'c.png')
  form.append('type', 'exam-cover')
  const res = await fetch(`http://127.0.0.1:${app.server.address().port}/upload`, {
    method: 'POST', body: form,
    headers: { authorization: `Bearer ${jwt.sign({ sub: '11111111-1111-1111-1111-111111111111' }, process.env.JWT_SECRET)}` }
  })
  assert.equal(res.status, 200)
  assert.match(keys[0], /uploads\/exam-cover\//)
})
