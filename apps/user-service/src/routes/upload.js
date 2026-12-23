import { pool } from '../db.js'
import { verifyAuth } from '../middleware/auth.js'
import { uploadToS3, deleteFromS3, isOwnUpload } from '../lib/s3.js'
import { normalizeToJpeg, normalizeAvatarToJpeg } from '../lib/imageNormalize.js'

const VALID_TYPES = ['avatar', 'exam-cover', 'question']
// Uploaded images come from many devices/apps in wildly different formats and sizes;
// normalize them to one fixed size/format so they render consistently and don't
// bloat storage with full-resolution photos displayed at a fraction of their size.
const NORMALIZE_FN = {
  'exam-cover': normalizeToJpeg,
  question: normalizeToJpeg,
  avatar: normalizeAvatarToJpeg
}

export default async function uploadRoutes(fastify) {
  fastify.addHook('preHandler', verifyAuth)

  fastify.post('/upload', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req, reply) => {
    const data = await req.file()
    if (!data) return reply.status(400).send({ error: 'No file uploaded', statusCode: 400 })

    // Drain the file before touching data.fields: a field sent after the file
    // (as our frontend does) isn't parsed until the stream has been read, so a
    // large cover used to fall back to type 'avatar' and get cropped to 256x256.
    const chunks = []
    for await (const chunk of data.file) chunks.push(chunk)
    let buffer = Buffer.concat(chunks)

    const uploadType = data.fields?.type?.value ?? 'avatar'
    const oldUrl = data.fields?.old_url?.value ?? null
    if (!VALID_TYPES.includes(uploadType)) {
      return reply.status(400).send({ error: 'Invalid upload type', statusCode: 400 })
    }

    // Read validation settings from DB
    const { rows } = await pool.query(
      `SELECT key, value FROM admin_settings WHERE key IN ('upload_max_size_mb', 'upload_allowed_types')`
    )
    const settings = Object.fromEntries(rows.map(r => [r.key, r.value]))
    const maxSizeMb = Number(settings.upload_max_size_mb ?? 5)
    const allowedTypes = (settings.upload_allowed_types ?? 'image/jpeg,image/png,image/webp,image/gif').split(',').map(s => s.trim())

    // Normalize image/jpg → image/jpeg (some clients send non-standard MIME type)
    let mimetype = data.mimetype === 'image/jpg' ? 'image/jpeg' : data.mimetype

    if (!allowedTypes.includes(mimetype)) {
      return reply.status(400).send({
        error: `Loại file không được phép. Chỉ chấp nhận: ${allowedTypes.join(', ')}`,
        statusCode: 400
      })
    }

    if (data.file.truncated || buffer.length > maxSizeMb * 1024 * 1024) {
      return reply.status(400).send({
        error: `File quá lớn. Tối đa ${maxSizeMb}MB`,
        statusCode: 400
      })
    }

    const normalizeFn = NORMALIZE_FN[uploadType]
    if (normalizeFn) {
      try {
        const normalized = await normalizeFn(buffer)
        buffer = normalized.buffer
        mimetype = normalized.mimetype
      } catch (err) {
        fastify.log.error(err)
        return reply.status(400).send({ error: 'Ảnh không hợp lệ hoặc bị lỗi', statusCode: 400 })
      }
    }

    try {
      const url = await uploadToS3(buffer, mimetype, uploadType, req.user.id)
      // old_url comes from the client: only ever delete the caller's own upload.
      if (isOwnUpload(oldUrl, req.user.id)) await deleteFromS3(oldUrl)
      return { url }
    } catch (err) {
      fastify.log.error(err)
      return reply.status(500).send({ error: 'Upload thất bại: ' + err.message, statusCode: 500 })
    }
  })
}
