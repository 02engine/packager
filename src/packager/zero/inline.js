import {EncodedSection} from '../encode-big-string';
import {encodeInto} from '../base85';

// Preserve the existing HTML decoder's 64 KiB granularity and 4-byte alignment
// across arbitrary GCM page, header and index boundaries.
export const inlinePayload = parts => {
  const length = parts.reduce((sum, item) => sum + item.length, 0);
  const encoder = new TextEncoder();
  const start = n => encoder.encode('<script type="application/x-o2-project-chunk" data-size="' + n + '">');
  const end = encoder.encode('</script>\n');
  const size = 64 * 1024;
  const prefix = start(size);
  const full = Math.floor(length / size);
  const tail = length % size;
  const final = tail ? start(tail) : null;
  const byteLength = full * (prefix.length + end.length) + (tail ? final.length + end.length : 0) +
    Math.ceil(length / 4) * 5;
  return new EncodedSection(byteLength, output => {
    const scratch = new Uint8Array(Math.min(size, length));
    let offset = 0;
    let used = 0;
    const emit = header => {
      output.set(header, offset);
      offset += header.length;
      const encoded = Math.ceil(used / 4) * 5;
      encodeInto(scratch.subarray(0, used), output.subarray(offset, offset + encoded));
      offset += encoded;
      output.set(end, offset);
      offset += end.length;
      used = 0;
    };
    for (const part of parts) {
      for (let i = 0; i < part.length;) {
        const n = Math.min(size - used, part.length - i);
        scratch.set(part.subarray(i, i + n), used);
        used += n;
        i += n;
        if (used === size) emit(prefix);
      }
    }
    if (used) emit(final);
  });
};
