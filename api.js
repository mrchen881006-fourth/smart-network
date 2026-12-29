/**
 * Authenticated same-origin API used by the Client form. The route itself is
 * registered with auth:'required', so only the already-authenticated Harness
 * owner reaches this handler.
 */
const MAX_BODY_BYTES = 32 * 1024

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload))
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', String(body.byteLength))
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.end(body)
}

function sameOrigin(req) {
  const origin = req.headers.origin
  if (origin === undefined) return true
  if (typeof origin !== 'string' || origin === 'null') return false
  try {
    return new URL(origin).host === req.headers.host
  } catch {
    return false
  }
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let settled = false
    const fail = (status, code, message) => {
      if (settled) return
      settled = true
      const error = new Error(message)
      error.status = status
      error.code = code
      reject(error)
    }
    req.on('data', (chunk) => {
      if (settled) return
      total += chunk.byteLength
      if (total > MAX_BODY_BYTES) {
        fail(413, 'E_BODY_TOO_LARGE', 'request body is too large')
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      if (total === 0) {
        settled = true
        resolve({})
        return
      }
      let parsed
      try {
        parsed = JSON.parse(Buffer.concat(chunks, total).toString('utf8'))
      } catch {
        fail(400, 'E_INVALID_JSON', 'request body is not valid JSON')
        return
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        fail(400, 'E_INVALID_JSON', 'request body must be a JSON object')
        return
      }
      settled = true
      resolve(parsed)
    })
    req.on('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })
  })
}

function errorStatus(error) {
  if (Number.isInteger(error?.status)) return error.status
  if (typeof error?.code === 'string' && error.code.startsWith('E_')) return 400
  return 500
}

export function createApiHandler(engine) {
  return async function smartNetworkApi(req, res) {
    const controller = new AbortController()
    const onClose = () => {
      if (!res.writableEnded) controller.abort(new Error('client disconnected'))
    }
    res.on('close', onClose)
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      let path = url.pathname
      if (path.startsWith('/api/smart-network')) path = path.slice('/api/smart-network'.length) || '/'
      if (!['/status', '/plan', '/fetch'].includes(path)) {
        sendJson(res, 404, { ok: false, error: { code: 'E_NOT_FOUND', message: 'unknown smart-network endpoint' } })
        return
      }
      if (path === '/status' && req.method !== 'GET') {
        res.setHeader('Allow', 'GET')
        sendJson(res, 405, { ok: false, error: { code: 'E_METHOD', message: 'method not allowed' } })
        return
      }
      if (path !== '/status' && req.method !== 'POST') {
        res.setHeader('Allow', 'POST')
        sendJson(res, 405, { ok: false, error: { code: 'E_METHOD', message: 'method not allowed' } })
        return
      }
      if (req.method === 'GET' && path === '/status') {
        const status = await engine.status()
        sendJson(res, 200, { ok: true, status })
        return
      }
      if (!sameOrigin(req)) {
        sendJson(res, 403, { ok: false, error: { code: 'E_ORIGIN', message: 'cross-origin request rejected' } })
        return
      }
      const body = await readJson(req)
      if (path === '/plan') {
        const plan = engine.plan({ need: body.need, target: body.target })
        sendJson(res, 200, { ok: true, plan })
        return
      }
      if (path === '/fetch') {
        const result = await engine.fetch({ need: body.need, url: body.url }, controller.signal)
        const { body: responseBody, ...rest } = result
        sendJson(res, 200, {
          ok: true,
          result: {
            ...rest,
            body: responseBody
              ? {
                  preview: responseBody.preview,
                  binary: responseBody.binary,
                  bytesRead: responseBody.bytesRead,
                  truncated: responseBody.truncated,
                }
              : undefined,
          },
        })
        return
      }
      sendJson(res, 404, { ok: false, error: { code: 'E_NOT_FOUND', message: 'unknown smart-network endpoint' } })
    } catch (error) {
      if (res.writableEnded || res.destroyed) return
      sendJson(res, errorStatus(error), {
        ok: false,
        error: {
          code: typeof error?.code === 'string' ? error.code : 'E_INTERNAL',
          message: error instanceof Error ? error.message : String(error),
        },
      })
    } finally {
      res.removeListener('close', onClose)
    }
  }
}
