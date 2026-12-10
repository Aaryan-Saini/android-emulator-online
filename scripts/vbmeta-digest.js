// The Android emulator gives a phone the expected digest of its boot verification data (vbmeta) from
// VerifiedBootParams.textproto, next to system.img. scripts/light-arm.js changes that data (it turns verification off
// so the system can be written), so the new image needs a new digest, or the phone never finishes starting.
// The digest is SHA-256 over the top-level vbmeta (first partition of system.img) followed by the vbmeta it chains to
// (at the end of the system partition inside "super"). Where that second one is, is found on the original image: the
// block that, after the top-level one, gives exactly the digest Google ships. The same block is then read from the
// new image.
//   node scripts/vbmeta-digest.js <original image dir> <new image dir>   rewrites the new dir's textproto
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TOP = 1024 * 1024; // the vbmeta partition starts at 1 MiB in these images (checked against the GPT below)

function readAt(fd, pos, len) {
  const b = Buffer.alloc(len);
  fs.readSync(fd, b, 0, len, pos);
  return b;
}

// vbmeta data at `pos`: 256-byte header, then authentication and auxiliary blocks of the sizes the header gives.
function vbmetaAt(fd, pos) {
  const head = readAt(fd, pos, 256);
  if (head.toString('latin1', 0, 4) !== 'AVB0') return null;
  const size = 256 + Number(head.readBigUInt64BE(12)) + Number(head.readBigUInt64BE(20));
  return readAt(fd, pos, size);
}

function topVbmetaOffset(fd) {
  const gpt = readAt(fd, 512, 92);
  if (gpt.toString('latin1', 0, 8) !== 'EFI PART') throw new Error('system.img has no GPT partition table');
  const at = Number(gpt.readBigUInt64LE(72)) * 512;
  const count = gpt.readUInt32LE(80);
  const size = gpt.readUInt32LE(84);
  for (let i = 0; i < count; i++) {
    const e = readAt(fd, at + i * size, size);
    if (e.toString('utf16le', 56, 128).replace(/\0.*$/, '') === 'vbmeta') return Number(e.readBigUInt64LE(32)) * 512;
  }
  return TOP;
}

// Offsets of every vbmeta block in the image (they start on 4 KiB boundaries).
function vbmetaBlocks(fd) {
  const size = fs.fstatSync(fd).size;
  const chunk = 64 * 1024 * 1024;
  const buf = Buffer.alloc(chunk);
  const found = [];
  for (let pos = 0; pos < size; pos += chunk) {
    const n = fs.readSync(fd, buf, 0, chunk, pos);
    for (let o = 0; o + 4 <= n; o += 4096) if (buf[o] === 0x41 && buf[o + 1] === 0x56 && buf[o + 2] === 0x42 && buf[o + 3] === 0x30) found.push(pos + o);
  }
  return found;
}

const sha = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts)).digest('hex');

function readParams(file) {
  const text = fs.readFileSync(file, 'utf8');
  const size = Number((text.match(/androidboot\.vbmeta\.size=(\d+)/) || [])[1]);
  const digest = (text.match(/androidboot\.vbmeta\.digest=([0-9a-f]+)/) || [])[1];
  return { text, size, digest };
}

// Writes newDir/VerifiedBootParams.textproto for newDir/system.img, using origDir (the unchanged image it was made
// from) to find the chained vbmeta. Returns { size, digest }, or null when the image has no such file.
function fixBootParams(origDir, newDir) {
  const origFile = path.join(origDir, 'VerifiedBootParams.textproto');
  if (!fs.existsSync(origFile)) return null;
  const orig = readParams(origFile);
  if (!orig.digest) return null;
  const a = fs.openSync(path.join(origDir, 'system.img'), 'r');
  let chained = null;
  try {
    const topAt = topVbmetaOffset(a);
    const top = vbmetaAt(a, topAt);
    if (!top) throw new Error('no vbmeta in the original system.img');
    if (top.length === orig.size && sha(top) === orig.digest) chained = { at: -1 };
    else {
      for (const at of vbmetaBlocks(a)) {
        if (at === topAt) continue;
        const block = vbmetaAt(a, at);
        if (block && top.length + block.length === orig.size && sha(top, block) === orig.digest) {
          chained = { at };
          break;
        }
      }
    }
    if (!chained) throw new Error("could not work out how the original image's boot digest is made");
  } finally {
    fs.closeSync(a);
  }
  const b = fs.openSync(path.join(newDir, 'system.img'), 'r');
  let size;
  let digest;
  try {
    const top = vbmetaAt(b, topVbmetaOffset(b));
    const parts = chained.at < 0 ? [top] : [top, vbmetaAt(b, chained.at)];
    if (parts.some((p) => !p)) throw new Error('the new system.img has no vbmeta where the original has it');
    size = parts.reduce((n, p) => n + p.length, 0);
    digest = sha(...parts);
  } finally {
    fs.closeSync(b);
  }
  let text = orig.text
    .replace(/androidboot\.vbmeta\.size=\d+/g, `androidboot.vbmeta.size=${size}`)
    .replace(new RegExp(orig.digest, 'g'), digest);
  // With verification turned off, the signature over the changed data no longer checks out, which Android accepts
  // only on an unlocked phone ("ERROR_VERIFICATION / PUBLIC_KEY_REJECTED isn't allowed", then it stops at boot).
  // The emulator says so itself only with -writable-system (it adds verifiedbootstate=orange, the state of an
  // unlocked phone running a changed system), so the image says it.
  for (const param of ['androidboot.vbmeta.device_state=unlocked', 'androidboot.verifiedbootstate=orange']) {
    if (!text.includes(param.split('=')[0] + '=')) text = `${text.replace(/\s*$/, '')}\nparam: "${param}"\n`;
  }
  fs.writeFileSync(path.join(newDir, 'VerifiedBootParams.textproto'), text);
  return { size, digest };
}

if (require.main === module) {
  const r = fixBootParams(process.argv[2], process.argv[3]);
  console.log(r ? `androidboot.vbmeta.size=${r.size} androidboot.vbmeta.digest=${r.digest}` : 'no VerifiedBootParams.textproto: nothing to do');
}

module.exports = { fixBootParams };
