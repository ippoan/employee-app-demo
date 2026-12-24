/** 本文を JSON として読む。`limit` バイトを超えたら途中でやめる (Content-Length は無いことも、うそのこともある)。読めなければ null */
export async function readJson(body: ReadableStream<Uint8Array> | null, limit: number): Promise<unknown> {
  if (!body) return null
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let text = '', size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return JSON.parse(text + decoder.decode())
      size += value.byteLength
      if (size > limit) {
        await reader.cancel()
        return null
      }
      text += decoder.decode(value, { stream: true })
    }
  }
  catch { return null }
}
