// 拼一张对比图：上排旧选中图标 / 下排新选中图标
const fs = require('fs')
const zlib = require('zlib')

function paeth(a, b, c) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c }
function dec(png) {
  const w = png.readUInt32BE(16), h = png.readUInt32BE(20), ct = png[25]
  const chan = { 2: 3, 6: 4 }[ct]
  let pos = 8, idat = []
  while (pos < png.length) {
    const len = png.readUInt32BE(pos), ty = png.toString('ascii', pos + 4, pos + 8)
    if (ty === 'IDAT') idat.push(png.slice(pos + 8, pos + 8 + len))
    pos += 12 + len
  }
  const raw = zlib.inflateSync(Buffer.concat(idat))
  const bpp = chan, stride = w * bpp, out = Buffer.alloc(w * h * 4)
  let prev = Buffer.alloc(stride)
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)]
    const line = raw.slice(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    const cur = Buffer.alloc(stride)
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0, x = line[i]
      let v
      if (ft === 0) v = x; else if (ft === 1) v = x + a; else if (ft === 2) v = x + b
      else if (ft === 3) v = x + ((a + b) >> 1); else v = x + paeth(a, b, c)
      cur[i] = v & 0xff
    }
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4, s = x * bpp
      if (chan === 4) { out[o] = cur[s]; out[o + 1] = cur[s + 1]; out[o + 2] = cur[s + 2]; out[o + 3] = cur[s + 3] }
      else { out[o] = cur[s]; out[o + 1] = cur[s + 1]; out[o + 2] = cur[s + 2]; out[o + 3] = 255 }
    }
    prev = cur
  }
  return { w, h, px: out }
}
function enc(w, h, px) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6
  const table = []
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0 }
  const crc = b => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = table[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
  const ck = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t, 'ascii'), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]) }
  const stride = w * 4, raw = Buffer.alloc((stride + 1) * h)
  for (let y = 0; y < h; y++) { raw[y * (stride + 1)] = 0; px.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride) }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), ck('IHDR', ihdr), ck('IDAT', zlib.deflateSync(raw)), ck('IEND', Buffer.alloc(0))])
}

// 放大 3 倍便于肉眼检查
const SCALE = 3, PAD = 30, CELL = 81
const names = ['home', 'recycle', 'gift', 'mine']
const W = CELL * SCALE * names.length + PAD * (names.length + 1)
const H = CELL * SCALE * 2 + PAD * 3
const canvas = Buffer.alloc(W * H * 4, 255)

function put(file, ox, oy) {
  const { w, h, px } = dec(fs.readFileSync(file))
  for (let y = 0; y < h * SCALE; y++) {
    for (let x = 0; x < w * SCALE; x++) {
      const s = ((Math.floor(y / SCALE)) * w + Math.floor(x / SCALE)) * 4
      const d = ((oy + y) * W + (ox + x)) * 4
      const a = px[s + 3] / 255
      for (let k = 0; k < 3; k++) canvas[d + k] = Math.round(px[s + k] * a + canvas[d + k] * (1 - a))
      canvas[d + 3] = 255
    }
  }
}
names.forEach((n, i) => {
  const x = PAD + i * (CELL * SCALE + PAD)
  put('miniprogram/images/_backup/' + n + '-active.png', x, PAD)
  put('miniprogram/images/' + n + '-active.png', x, PAD + CELL * SCALE + PAD)
})
fs.writeFileSync('_icons_check.png', enc(W, H, canvas))
console.log('对比图已存 _icons_check.png  尺寸 ' + W + 'x' + H + '（放大3倍，上排旧 / 下排新）')
