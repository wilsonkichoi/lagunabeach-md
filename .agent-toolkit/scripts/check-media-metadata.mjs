#!/usr/bin/env node
// check-media-metadata.mjs -- no picture, sound, or video in this repository may carry
// hidden data.
//
// Phones and editors write GPS, capture time, device, author, and editing history into
// media files, and everything under public/ is published byte for byte. The framework's
// `npm run sounds:check` already covers public/media/sounds/; this instance guard covers
// every other media file in the repository, wherever it is added.
//
// The rule is an ALLOWLIST: each format may contain only the parts a player or browser
// needs to show it correctly (pixels, animation, transparency, color profile). Anything
// else is a finding, so there is no list of "bad" tags to keep up to date. A media format
// this script cannot read is a finding too, never a silent pass.
//
// Not covered: what is visible or audible in the media itself, text inside a color
// profile, and data hidden inside the compressed picture or sound stream.
//
//   node .agent-toolkit/scripts/check-media-metadata.mjs             # the repository
//   node .agent-toolkit/scripts/check-media-metadata.mjs <file>...   # only these files
//   node .agent-toolkit/scripts/check-media-metadata.mjs --selftest  # repository + controls
//
// Node builtins and scripts/lib/mp3-tags.mjs only, so CI needs no dependency install.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanMp3Tags } from '../../scripts/lib/mp3-tags.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const CREDIT_NOTE =
  'First copy any credit or license that exists only inside the file into the article.';
const IMAGE_FIX =
  'exiftool -all= --icc_profile:all -overwrite_original <file>   (keeps the color profile;\n' +
  '      if a photo then shows sideways, start again from the original with\n' +
  '      `magick <original> -auto-orient <file>` and run exiftool on the result)';
const VIDEO_FIX =
  'ffmpeg -i <file> -map 0:v -map "0:a?" -map_metadata -1 -map_chapters -1 -fflags +bitexact -c copy <clean file>';
const AUDIO_FIX =
  'ffmpeg -i <file> -map 0:a -map_metadata -1 -map_chapters -1 -id3v2_version 0 -c:a copy <clean file>';
const CONVERT_FIX =
  'convert it to a format this guard can read: jpg, png, webp, gif, svg, mp3, m4a, or mp4';

// ---------------------------------------------------------------- pictures

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_ALLOWED = new Set(
  ('IHDR PLTE IDAT IEND tRNS bKGD pHYs sBIT hIST sPLT ' +
    'gAMA cHRM sRGB iCCP cICP mDCV cLLI acTL fcTL fdAT').split(' '),
);

function scanPng(buf) {
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) return ['not a readable PNG'];
  const found = [];
  let at = 8;
  while (at + 12 <= buf.length) {
    const size = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    if (!PNG_ALLOWED.has(type)) found.push(`PNG chunk ${type} (${size} bytes)`);
    at += 12 + size;
    if (type === 'IEND') {
      if (at < buf.length) found.push(`${buf.length - at} bytes after the end of the picture`);
      return at > buf.length ? ['truncated PNG'] : found;
    }
  }
  return [...found, 'truncated PNG'];
}

function scanJpeg(buf) {
  if (buf.length < 4 || buf.readUInt16BE(0) !== 0xffd8) return ['not a readable JPEG'];
  const found = [];
  let at = 2;
  while (at + 2 <= buf.length) {
    if (buf[at] !== 0xff) return [...found, 'unreadable JPEG segment'];
    const marker = buf[at + 1];
    if (marker === 0xff) {
      at += 1; // fill byte
      continue;
    }
    if (marker === 0xd9) {
      const extra = buf.length - at - 2;
      if (extra > 0) found.push(`${extra} bytes after the end of the picture`);
      return found;
    }
    if (at + 4 > buf.length) break;
    const size = buf.readUInt16BE(at + 2);
    const head = buf.toString('latin1', at + 4, Math.min(at + 2 + size, at + 40));
    if (marker === 0xfe) found.push(`JPEG comment (${size} bytes)`);
    if (marker >= 0xe0 && marker <= 0xef) {
      const allowed =
        (marker === 0xe0 && head.startsWith('JFIF\0')) ||
        (marker === 0xe2 && head.startsWith('ICC_PROFILE\0')) ||
        (marker === 0xee && head.startsWith('Adobe'));
      const label = head.split('\0')[0].replace(/[^\x20-\x7e]/g, '') || 'unnamed';
      if (!allowed) found.push(`JPEG APP${marker - 0xe0} segment "${label}" (${size} bytes)`);
    }
    at += 2 + size;
    if (marker === 0xda) {
      // Compressed data runs to the next real marker; FF00 and restart markers are data.
      while (at + 1 < buf.length) {
        const next = buf[at + 1];
        if (buf[at] === 0xff && next !== 0 && next !== 0xff && !(next >= 0xd0 && next <= 0xd7)) break;
        at += 1;
      }
    }
  }
  return [...found, 'truncated JPEG'];
}

const WEBP_ALLOWED = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP']);

function scanWebp(buf) {
  if (buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WEBP') {
    return ['not a readable WebP'];
  }
  const found = [];
  const end = 8 + buf.readUInt32LE(4);
  if (end > buf.length) return ['truncated WebP'];
  if (end < buf.length) found.push(`${buf.length - end} bytes after the end of the picture`);
  let at = 12;
  while (at + 8 <= end) {
    const type = buf.toString('latin1', at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    if (!WEBP_ALLOWED.has(type)) found.push(`WebP chunk ${type.trim()} (${size} bytes)`);
    at += 8 + size + (size % 2);
  }
  return found;
}

function scanGif(buf) {
  if (!/^GIF8[79]a$/.test(buf.toString('latin1', 0, 6)) || buf.length < 14) {
    return ['not a readable GIF'];
  }
  const found = [];
  const table = (flags) => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
  const skipBlocks = (from) => {
    let p = from;
    while (p < buf.length && buf[p] !== 0) p += buf[p] + 1;
    return p + 1;
  };
  let at = 13 + table(buf[10]);
  while (at < buf.length) {
    if (buf[at] === 0x3b) {
      const extra = buf.length - at - 1;
      if (extra > 0) found.push(`${extra} bytes after the end of the picture`);
      return found;
    }
    if (buf[at] === 0x2c && at + 10 <= buf.length) {
      at = skipBlocks(at + 10 + table(buf[at + 9]) + 1);
    } else if (buf[at] === 0x21) {
      const label = buf[at + 1];
      const app = buf.toString('latin1', at + 3, at + 14);
      const looping = ['NETSCAPE2.0', 'ANIMEXTS1.0', 'ICCRGBG1012'].includes(app);
      if (label === 0xfe) found.push('GIF comment');
      else if (label === 0xff && !looping) found.push(`GIF application block "${app}"`);
      else if (label !== 0xff && label !== 0xf9) found.push('GIF text block');
      at = skipBlocks(at + 2);
    } else {
      return [...found, 'unreadable GIF block'];
    }
  }
  return [...found, 'truncated GIF'];
}

function scanIco(buf) {
  if (buf.subarray(0, 8).equals(PNG_SIGNATURE)) return scanPng(buf); // browsers accept this too
  if (buf.length < 6 || buf.readUInt32LE(0) !== 0x00010000) return ['not a readable ICO'];
  const found = [];
  for (let i = 0; i < buf.readUInt16LE(4); i += 1) {
    const entry = 6 + i * 16;
    if (entry + 16 > buf.length) return ['truncated ICO'];
    const start = buf.readUInt32LE(entry + 12);
    const image = buf.subarray(start, start + buf.readUInt32LE(entry + 8));
    if (image.subarray(0, 8).equals(PNG_SIGNATURE)) found.push(...scanPng(image));
  }
  return found;
}

function scanSvg(buf) {
  const text = buf.toString('utf8');
  if (!/<svg[\s>]/i.test(text)) return ['not a readable SVG'];
  const found = [];
  if (/<!--/.test(text)) found.push('SVG comment');
  if (/<(?:\w+:)?(?:metadata|RDF)[\s>/]/i.test(text)) found.push('SVG metadata block');
  const editor = text.match(/\b(?:inkscape|sodipodi):[\w-]+/i);
  if (editor) found.push(`SVG editor data (${editor[0]})`);
  if (/<svg[^>]*\scontent=/i.test(text)) found.push('embedded diagram source');
  if (/(?:data:(?:image|audio|video)\/)/i.test(text)) found.push('embedded media this guard cannot read');
  return found;
}

// ---------------------------------------------------------- video and m4a

const MP4_TOP_LEVEL = new Set(['ftyp', 'styp', 'moov', 'mdat', 'free', 'skip', 'wide', 'sidx', 'moof', 'mfra']);
const MP4_CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'mvex', 'moof', 'traf', 'mfra']);

// The tag holder ffmpeg writes into every .mp4 and .m4a, here with no tag inside it.
const MP4_EMPTY_TAGS = Buffer.from(
  '\0\0\0\x35meta\0\0\0\0\0\0\0\x21hdlr\0\0\0\0\0\0\0\0mdirappl' + '\0'.repeat(12) + '\x08ilst',
  'latin1',
);

function scanMp4(buf) {
  if (buf.toString('latin1', 4, 8) !== 'ftyp') return ['not a readable MP4 or MOV'];
  const found = [];
  const walk = (from, to, depth) => {
    let at = from;
    while (at + 8 <= to) {
      let size = buf.readUInt32BE(at);
      const type = buf.toString('latin1', at + 4, at + 8);
      let header = 8;
      if (size === 1 && at + 16 <= to) {
        size = Number(buf.readBigUInt64BE(at + 8));
        header = 16;
      } else if (size === 0) {
        size = to - at;
      }
      if (size < header || at + size > to) {
        found.push(`unreadable "${type}" box`);
        return;
      }
      const body = buf.subarray(at + header, at + size);
      if (type === 'udta' && body.equals(MP4_EMPTY_TAGS)) {
        // nothing is stored in it
      } else if (['udta', 'meta', 'uuid'].includes(type) || (depth === 0 && !MP4_TOP_LEVEL.has(type))) {
        found.push(`MP4 "${type}" box (${size} bytes)`);
      } else if (['free', 'skip', 'wide'].includes(type) && body.some((byte) => byte !== 0)) {
        found.push(`MP4 "${type}" box with leftover data (${size} bytes)`);
      } else if (['mvhd', 'tkhd', 'mdhd'].includes(type)) {
        // version(1) flags(3), then creation and modification time (4 or 8 bytes each).
        if (body.subarray(4, body[0] === 1 ? 20 : 12).some((byte) => byte !== 0)) {
          found.push(`recording time in the MP4 "${type}" box`);
        }
      } else if (type === 'hdlr' && depth === 3) {
        const kind = body.toString('latin1', 8, 12);
        // A phone or drone can store location over time in a track of its own.
        if (kind !== 'vide' && kind !== 'soun') found.push(`extra MP4 track of type "${kind}"`);
      } else if (MP4_CONTAINERS.has(type)) {
        walk(at + header, at + size, depth + 1);
      }
      at += size;
    }
  };
  walk(0, buf.length, 0);
  return [...new Set(found)];
}

const scanMp3 = (buf) => scanMp3Tags(buf).map((f) => `${f.form}${f.detail ? `: ${f.detail}` : ''}`);

// ------------------------------------------------------------ the scan itself

const FORMATS = {
  '.png': [scanPng, IMAGE_FIX],
  '.jpg': [scanJpeg, IMAGE_FIX],
  '.jpeg': [scanJpeg, IMAGE_FIX],
  '.webp': [scanWebp, IMAGE_FIX],
  '.gif': [scanGif, IMAGE_FIX],
  '.ico': [scanIco, 'export the icon again without metadata'],
  '.svg': [scanSvg, 'npx svgo <file>, or export it as a plain SVG'],
  '.mp3': [scanMp3, AUDIO_FIX],
  '.m4a': [scanMp4, AUDIO_FIX.replace('-id3v2_version 0', '-fflags +bitexact')],
  '.mp4': [scanMp4, VIDEO_FIX],
  '.m4v': [scanMp4, VIDEO_FIX],
  '.mov': [scanMp4, VIDEO_FIX],
};

const UNREADABLE = new Set(
  ('.apng .avif .heic .heif .jxl .jp2 .tif .tiff .bmp .psd .dng .raw .cr2 .cr3 .nef .arw ' +
    '.wav .aif .aiff .aac .caf .flac .ogg .oga .opus .wma .amr .webm .mkv .avi .wmv .3gp .mts .ogv').split(' '),
);

function scanFile(name, buf) {
  const ext = extname(name).toLowerCase();
  if (UNREADABLE.has(ext)) {
    return { findings: [`${ext} is a format this guard cannot read`], fix: CONVERT_FIX };
  }
  if (!FORMATS[ext]) return null; // not media
  const [scan, fix] = FORMATS[ext];
  try {
    return { findings: scan(buf), fix };
  } catch (error) {
    return { findings: [`cannot be read (${error.message})`], fix };
  }
}

/** Tracked files plus new ones that are not ignored, so it also works before a commit. */
function repositoryFiles() {
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return [...new Set(out.split('\0').filter(Boolean))].map((f) => [f, resolve(ROOT, f)]);
}

function check(files) {
  let media = 0;
  let bad = 0;
  for (const [name, path] of files) {
    if (!existsSync(path)) continue; // deleted in the working tree
    const ext = extname(name).toLowerCase();
    if (!FORMATS[ext] && !UNREADABLE.has(ext)) continue;
    media += 1;
    const { findings, fix } = scanFile(name, readFileSync(path));
    if (findings.length === 0) continue;
    bad += 1;
    console.error(`✗ ${name}`);
    for (const finding of findings) console.error(`    - ${finding}`);
    console.error(`    fix: ${fix}`);
  }
  if (bad > 0) {
    console.error(`\n${bad} of ${media} media files carry hidden data. ${CREDIT_NOTE}`);
    return false;
  }
  console.log(`✓ ${media} media files carry no hidden data`);
  return true;
}

// ---------------------------------------------------------------- self-test

/** Each format: a clean file passes, and the same file with one planted part fails. */
function selftest() {
  const u32 = (n) => Buffer.from([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
  const le32 = (n) => Buffer.from(u32(n)).reverse();
  const bytes = (...parts) =>
    Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p))));

  const chunk = (type, data = '') => bytes(u32(data.length), type, data, [0, 0, 0, 0]);
  const png = (...extra) =>
    bytes(PNG_SIGNATURE, chunk('IHDR', 'x'.repeat(13)), chunk('iCCP', 'p'), ...extra, chunk('IDAT', 'px'), chunk('IEND'));

  const seg = (marker, data) => bytes([0xff, marker, 0, data.length + 2], data);
  const jpeg = (...extra) =>
    bytes([0xff, 0xd8], seg(0xe0, 'JFIF\0'), seg(0xe2, 'ICC_PROFILE\0p'), ...extra, seg(0xda, 's'), [1, 0xff, 0, 2, 0xff, 0xd9]);

  const riff = (type, data) => bytes(type, le32(data.length), data, data.length % 2 ? '\0' : '');
  const webp = (...extra) => {
    const body = bytes('WEBP', riff('VP8X', 'x'.repeat(10)), riff('ICCP', 'p'), riff('VP8 ', 'px'), ...extra);
    return bytes('RIFF', le32(body.length), body);
  };

  const gif = (...extra) =>
    bytes('GIF89a', [1, 0, 1, 0, 0, 0, 0], [0x21, 0xff, 11], 'NETSCAPE2.0', [3, 1, 0, 0, 0], ...extra,
      [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 1, 0, 0, 0x3b]);

  const box = (type, ...data) => {
    const body = bytes(...data);
    return bytes(u32(body.length + 8), type, body);
  };
  const track = (kind) => box('trak', box('mdia', box('hdlr', [0, 0, 0, 0, 0, 0, 0, 0], kind)));
  const mp4 = ({ time = 0, extra = '', end = '' } = {}) =>
    bytes(box('ftyp', 'isom'), box('moov', box('mvhd', u32(0), u32(time), u32(time)), track('vide'), extra), box('mdat', 'px'), end);

  const svg = (extra = '') => bytes(`<svg xmlns="http://www.w3.org/2000/svg"${extra}/></svg>`);
  const mp3 = bytes([0xff, 0xfb, 0x90, 0], Buffer.alloc(413));

  // [file name, contents, must it be rejected?]
  const cases = [
    ['clean.png', png(), false],
    ['text.png', png(chunk('tEXt', 'Author\0A')), true],
    ['exif.png', png(chunk('eXIf', 'MM')), true],
    ['time.png', png(chunk('tIME', 'x'.repeat(7))), true],
    ['unknown.png', png(chunk('zzZz', 'x')), true],
    ['trailing.png', bytes(png(), 'x'), true],
    ['clean.jpg', jpeg(), false],
    ['exif.JPG', jpeg(seg(0xe1, 'Exif\0\0MM')), true],
    ['xmp.jpeg', jpeg(seg(0xe1, 'http://ns.adobe.com/xap/1.0/\0x')), true],
    ['iptc.jpg', jpeg(seg(0xed, 'Photoshop 3.0\0x')), true],
    ['comment.jpg', jpeg(seg(0xfe, 'hello')), true],
    ['trailing.jpg', bytes(jpeg(), jpeg()), true],
    ['clean.webp', webp(), false],
    ['exif.webp', webp(riff('EXIF', 'MM')), true],
    ['xmp.webp', webp(riff('XMP ', 'x')), true],
    ['clean.gif', gif(), false],
    ['comment.gif', gif([0x21, 0xfe, 2], 'hi', [0]), true],
    ['xmp.gif', gif([0x21, 0xff, 11], 'XMP DataXMP', [1, 1, 0]), true],
    ['clean.ico', png(), false],
    ['text.ico', bytes([0, 0, 1, 0, 1, 0], Buffer.alloc(8), le32(png(chunk('tEXt', 'A\0B')).length), le32(22), png(chunk('tEXt', 'A\0B'))), true],
    ['clean.svg', svg(), false],
    ['metadata.svg', svg('><metadata>x</metadata><g'), true],
    ['editor.svg', svg(' sodipodi:docname="x"'), true],
    ['clean.mp4', mp4(), false],
    ['location.mp4', mp4({ extra: box('udta', box('\xa9xyz', 'x')) }), true],
    ['empty-tags.mp4', mp4({ extra: box('udta', MP4_EMPTY_TAGS) }), false],
    ['quicktime.mov', mp4({ extra: box('meta', 'x') }), true],
    ['time.m4a', mp4({ time: 1 }), true],
    ['track.mov', mp4({ extra: track('meta') }), true],
    ['xmp.mp4', mp4({ end: box('uuid', 'x'.repeat(16)) }), true],
    ['leftover.mp4', mp4({ end: box('free', 'x') }), true],
    ['clean.mp3', mp3, false],
    ['id3v1.mp3', bytes(mp3, 'TAG', Buffer.alloc(125)), true],
    ['photo.heic', bytes('x'), true],
    ['wrong-content.jpg', png(), true],
    ['empty.png', Buffer.alloc(0), true],
  ];

  const wrong = cases.filter(([name, buf, reject]) => scanFile(name, buf).findings.length > 0 !== reject);
  if (scanFile('article.md', bytes('text')) !== null) wrong.push(['article.md', null, false]);
  for (const [name, buf, reject] of wrong) {
    const got = buf ? scanFile(name, buf).findings.join('; ') || 'nothing' : 'treated as media';
    console.error(`✗ self-test ${name}: expected ${reject ? 'a finding' : 'no finding'}, got ${got}`);
  }
  if (wrong.length === 0) console.log(`✓ self-test: ${cases.length} controls behaved as expected`);
  return wrong.length === 0;
}

const args = process.argv.slice(2);
const named = args.filter((a) => a !== '--selftest');
const missing = named.filter((f) => !existsSync(f));
for (const f of missing) console.error(`✗ no such file: ${f}`);
const passed = check(named.length ? named.map((f) => [f, resolve(f)]) : repositoryFiles());
const controls = args.includes('--selftest') ? selftest() : true;
process.exit(passed && controls && missing.length === 0 ? 0 : 1);
