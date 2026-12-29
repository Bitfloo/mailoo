import { Readable } from 'node:stream';

export const MIB = 1024 * 1024;

/**
 * A part body as imapflow streams it: `totalBytes` of "a" in 1 MiB chunks, produced only as the
 * reader pulls. `produced()` says how much the reader made the server send.
 */
export function meteredPart(totalBytes: number) {
  let produced = 0;
  const stream = new Readable({
    read() {
      if (produced >= totalBytes) {
        this.push(null);
        return;
      }
      const size = Math.min(MIB, totalBytes - produced);
      produced += size;
      this.push(Buffer.alloc(size, 0x61));
    },
  });
  return { stream, produced: () => produced };
}
