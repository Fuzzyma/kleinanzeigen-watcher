import { WorkError } from "./domain.ts";

export async function boundedBody(res: Response, max: number): Promise<Buffer> {
  if (!res.body) throw new WorkError("empty_http_body");
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  try {
    for (;;) {
      const v = await reader.read();
      if (v.done) break;
      n += v.value.length;
      if (n > max) throw new WorkError("response_too_large", undefined, true);
      chunks.push(v.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}
