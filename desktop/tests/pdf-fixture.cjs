// Readable test fixtures without dependencies: a one-page PDF with a table, an equation and a bar
// figure, and a solid green PNG. Shared by unit tests (bundled by esbuild), the Electron UI harness
// and the live provider tests.
const { deflateSync } = require('node:zlib')

/** A valid one-page PDF 1.4: Helvetica text, a stroked 3×4 table, an equation and three colored bars. */
function samplePdf() {
  const text = (size, x, y, s) => `BT /F1 ${size} Tf ${x} ${y} Td (${s}) Tj ET`
  const grid = []
  for (let i = 0; i <= 4; i++) grid.push(`72 ${580 + i * 22.5} m 372 ${580 + i * 22.5} l`)
  for (let i = 0; i <= 3; i++) grid.push(`${72 + i * 100} 580 m ${72 + i * 100} 670 l`)
  const rows = [
    ['Model', 'Score', 'Year'],
    ['Alpha', '81.2', '2021'],
    ['Beta', '93.7', '2023'],
    ['Gamma', '77.5', '2022']
  ]
  const cells = rows.flatMap((row, r) =>
    row.map((cell, c) => text(12, 80 + c * 100, 654.5 - r * 22.5, cell))
  )
  const content = [
    text(18, 72, 720, 'FASK PDF Fixture'),
    text(12, 72, 680, 'Table 1: Benchmark scores'),
    '0.5 w',
    ...grid,
    'S',
    ...cells,
    text(12, 72, 540, 'Equation \\(1\\): y = 3x + 42'),
    text(12, 72, 500, 'Figure 1: Three bars'),
    '1 0 0 rg 100 300 50 60 re f',
    '0 0.6 0 rg 180 300 50 100 re f',
    '0 0 1 rg 260 300 50 160 re f'
  ].join('\n')
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`
  ]
  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n'
  const offsets = []
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'))
    out += `${i + 1} 0 obj\n${body}\nendobj\n`
  })
  const xref = Buffer.byteLength(out, 'latin1')
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) out += `${String(offset).padStart(10, '0')} 00000 n \n`
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc32(bytes) {
  let c = 0xffffffff
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

/** A 64×64 solid RGB (0,170,0) PNG. */
function samplePng() {
  const size = 64
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  const row = Buffer.alloc(1 + size * 3)
  for (let x = 0; x < size; x++) row[1 + x * 3 + 1] = 170
  const raw = Buffer.concat(Array.from({ length: size }, () => row))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

module.exports = { samplePdf, samplePng }
