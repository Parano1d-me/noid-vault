// Reads an HTTP answer as text, up to a limit. Anything larger is not an answer we expect.
export async function boundedText(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) throw Error('Answer too large or unreadable');
  const decoder = new TextDecoder(); let text = '', bytes = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      bytes += item.value.byteLength;
      if (bytes > limit) { await reader.cancel(); throw Error('Answer too large or unreadable'); }
      text += decoder.decode(item.value, { stream: true });
    }
    return text + decoder.decode();
  } finally { reader.releaseLock(); }
}
