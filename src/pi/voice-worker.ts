import { getVoiceAssets } from './voice-assets';
import { transcribePCM } from './sensevoice';
async function recognize() {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const part of process.stdin) {
    bytes += part.length;
    if (bytes > 300 * 32000) throw Error('录音超过 5 分钟。');
    chunks.push(part);
  }
  if (bytes === 0 || bytes % 2 !== 0) throw Error('没有收到完整的麦克风数据。');
  const files = await getVoiceAssets();
  const text = transcribePCM(Buffer.concat(chunks), files);
  if (!text.trim()) throw Error('没有听清，请再说一次。');
  return { text: text.trim(), duration: bytes / 32000 };
}
recognize().then(
  (value) => process.stdout.write(JSON.stringify(value)),
  (e: unknown) => {
    const message =
      e instanceof Error && /^(缺少本机|录音超|语音资源|没有收到|没有听清)/.test(e.message)
        ? e.message
        : '本机语音识别失败。';
    process.stdout.write(JSON.stringify({ error: message }));
  },
);
