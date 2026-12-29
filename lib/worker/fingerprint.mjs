import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { parsePngDimensions } from '../drivers/device-driver.mjs';

export const FINGERPRINT_POLICY = Object.freeze({
  settleMs: 350,
  sampleIntervalMs: 150,
  stableSamples: 2,
  hammingThreshold: 4,
  maxNoChange: 3
});

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Minimal zero-dependency 8-bit PNG decoder (grayscale / RGB / RGBA, non-interlaced)
 * returning a cropped grayscale matrix for perceptual 64-bit dHash computation.
 */
function decodePngToLuma(pngBuf) {
  const dims = parsePngDimensions(pngBuf);
  if (!dims) return null;
  const bitDepth = pngBuf[24];
  const colorType = pngBuf[25];
  const interlace = pngBuf[28];
  if (bitDepth !== 8 || interlace !== 0) return null;

  const bppMap = { 0: 1, 2: 3, 4: 2, 6: 4 };
  const bpp = bppMap[colorType];
  if (!bpp) return null;

  const idatChunks = [];
  let offset = 8;
  while (offset + 8 <= pngBuf.length) {
    const len = pngBuf.readUInt32BE(offset);
    const type = pngBuf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > pngBuf.length) break;
    if (type === 'IDAT') idatChunks.push(pngBuf.subarray(dataStart, dataEnd));
    if (type === 'IEND') break;
    offset = dataEnd + 4;
  }
  if (!idatChunks.length) return null;

  let raw;
  try {
    raw = inflateSync(Buffer.concat(idatChunks));
  } catch {
    return null;
  }

  const { width, height } = dims;
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) return null;

  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[srcOff + x];
      const a = x >= bpp ? recon[dstOff + x - bpp] : 0;
      const b = y > 0 ? recon[dstOff - stride + x] : 0;
      const c = (y > 0 && x >= bpp) ? recon[dstOff - stride + x - bpp] : 0;
      let val = v;
      if (filter === 1) val = (v + a) & 0xff;
      else if (filter === 2) val = (v + b) & 0xff;
      else if (filter === 3) val = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (v + paethPredictor(a, b, c)) & 0xff;
      recon[dstOff + x] = val;
    }
  }

  const luma = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < luma.length; i++, p += bpp) {
    if (bpp === 1 || bpp === 2) {
      luma[i] = recon[p];
    } else {
      luma[i] = (recon[p] * 77 + recon[p + 1] * 150 + recon[p + 2] * 29) >> 8;
    }
  }
  return { width, height, luma };
}

/**
 * Computes 64-bit dHash (16-char hex string) over stable central region
 * (strips top 6% status bar and bottom 4% gesture bar to avoid clock/battery noise).
 */
export function computeVisualDHash(pngBuf) {
  const decoded = decodePngToLuma(pngBuf);
  if (!decoded) {
    // Fallback deterministic hash if exotic PNG encoding is encountered
    return createHash('sha256').update(pngBuf || Buffer.alloc(0)).digest('hex').slice(0, 16);
  }
  const { width, height, luma } = decoded;
  const y0 = Math.floor(height * 0.06);
  const y1 = Math.max(y0 + 8, Math.floor(height * 0.96));
  const cropH = y1 - y0;

  // Sample onto 9x8 grid for 64 horizontal gradient bits
  const grid = new Uint8Array(9 * 8);
  for (let gy = 0; gy < 8; gy++) {
    const sy = y0 + Math.min(cropH - 1, Math.floor(((gy + 0.5) * cropH) / 8));
    for (let gx = 0; gx < 9; gx++) {
      const sx = Math.min(width - 1, Math.floor(((gx + 0.5) * width) / 9));
      grid[gy * 9 + gx] = luma[sy * width + sx];
    }
  }

  let bits = 0n;
  for (let gy = 0; gy < 8; gy++) {
    for (let gx = 0; gx < 8; gx++) {
      bits <<= 1n;
      if (grid[gy * 9 + gx] > grid[gy * 9 + gx + 1]) {
        bits |= 1n;
      }
    }
  }
  return bits.toString(16).padStart(16, '0');
}

export function hammingDistance64(hexA, hexB) {
  if (!hexA || !hexB || hexA.length !== 16 || hexB.length !== 16) return 64;
  let x = BigInt('0x' + hexA) ^ BigInt('0x' + hexB);
  let dist = 0;
  while (x > 0n) {
    x &= (x - 1n);
    dist += 1;
  }
  return dist;
}

export function computeUiTreeDigest(nodes) {
  if (!Array.isArray(nodes) || !nodes.length) return '';
  const summary = nodes.slice(0, 120).map(n => `${n.resourceId || ''}|${n.className || ''}|${n.clickable ? 1 : 0}|${n.bounds?.left || 0},${n.bounds?.top || 0}`).join(';');
  return createHash('sha256').update(summary).digest('hex').slice(0, 16);
}

export function createPageFingerprint({ foregroundApp = null, orientation = 0, pngBuf = null, uiNodes = null } = {}) {
  const visualDHash = pngBuf ? computeVisualDHash(pngBuf) : '0000000000000000';
  const uiDigest = computeUiTreeDigest(uiNodes);
  const composite = createHash('sha256')
    .update(`${foregroundApp || ''}|${orientation}|${visualDHash}|${uiDigest}`)
    .digest('hex')
    .slice(0, 20);
  return {
    id: composite,
    foregroundApp: foregroundApp || null,
    orientation: Number(orientation) || 0,
    visualDHash,
    uiDigest
  };
}

export function hasPageChanged(before, after, threshold = FINGERPRINT_POLICY.hammingThreshold) {
  if (!before || !after) return true;
  if (before.foregroundApp !== after.foregroundApp) return true;
  if (before.orientation !== after.orientation) return true;
  if (before.uiDigest && after.uiDigest && before.uiDigest !== after.uiDigest) return true;
  const dist = hammingDistance64(before.visualDHash, after.visualDHash);
  return dist > threshold;
}
