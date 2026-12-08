// 把 PNG 里所有可见像素统一重着色（保留形状与透明度）
// 用法: node _recolor.js <文件...>
const fs = require('fs')
const zlib = require('zlib')

function crc32(buf) {
  let c, table = []
  for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0 }
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}
function paeth(a, b, c) {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

// PRGBA (colorType=6) 解码 → 像素数组，统一转 RGBA
function decode(png) {
  const w = png.readUInt32BE(16), h = png.readUInt32BE(20)
  const bitDepth = png[24], colorType = png[25]
  if (bitDepth !== 8) throw new Error('仅支持 8bit')
  const chan = { 2: 3, 4: 2, 6: 4, 0: 1 }[colorType]
  if (!chan) throw new Error('不支持 colorType ' + colorType)
  // 收集 IDAT
  let pos = 8, idat = []
  while (pos < png.length) {
    const len = png.readUInt32BE(pos)
    const type = png.toString('ascii', pos + 4, pos + 8)
    if (type === 'IDAT') idat.push(png.slice(pos + 8, pos + 8 + len))
    pos += 12 + len
  }
  const raw = zlib.inflateSync(Buffer.concat(idat))
  const bpp = chan, stride = w * bpp
  const out = Buffer.alloc(w * h * 4)
  let prev = Buffer.alloc(stride)
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)]
    const line = raw.slice(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    const cur = Buffer.alloc(stride)
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0
      const b = prev[i]
      const c = i >= bpp ? prev[i - bpp] : 0
      const x = line[i]
      let v
      if (ft === 0) v = x
      else if (ft === 1) v = x + a
      else if (ft === 2) v = x + b
      else if (ft === 3) v = x + ((a + b) >> 1)
      else if (ft === 4) v = x + paeth(a, b, c)
      else throw new Error('bad filter ' + ft)
      cur[i] = v & 0xff
    }
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4
      const s = x * bpp
      if (chan === 4) { out[o] = cur[s]; out[o + 1] = cur[s + 1]; out[o + 2] = cur[s + 2]; out[o + 3] = cur[s + 3] }
      else if (chan === 3) { out[o] = cur[s]; out[o + 1] = cur[s + 1]; out[o + 2] = cur[s + 2]; out[o + 3] = 255 }
      else { out[o] = out[o + 1] = out[o + 2] = cur[s]; out[o + 3] = chan === 2 ? cur[s + 1] : 255 }
    }
    prev = cur
  }
  return { w, h, px: out }
}

function encode(w, h, px) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  const stride = w * 4
  const raw = Buffer.alloc((stride + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0
    px.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

const TARGET = [0x16, 0xa3, 0x4a]
const files = process.argv.slice(2)
for (const f of files) {
  const png = fs.readFileSync(f)
  const { w, h, px } = decode(png)
  let touched = 0
  for (let i = 0; i < px.length; i += 4) {
    if (px[i + 3] > 0) { px[i] = TARGET[0]; px[i + 1] = TARGET[1]; px[i + 2] = TARGET[2]; touched++ }
  }
  fs.writeFileSync(f, encode(w, h, px))
  console.log(f.padEnd(22), w + 'x' + h, '重着色', touched, '像素')
}
