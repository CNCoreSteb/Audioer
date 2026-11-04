// 由 SVG 源文件生成 Windows 应用图标：pnpm icons（即 electron scripts/build-icons.mjs）
//
// 输入：resources/icon.svg（40 px 及以上）与 resources/icon-small.svg（32 px 及以下，按像素网格对齐）
// 输出：resources/icon.ico，包含 16–256 px 共 9 个尺寸。
//   - 256 px 使用 PNG 压缩，其余为 32 位 BMP（带 alpha），即 Windows Vista 以来的标准格式，
//     electron-builder 写入 exe（rcedit）与 NSIS 安装程序都能直接使用
//   - 借用 Electron 内置的 Chromium 按目标尺寸直接栅格化 SVG（不是先画大图再缩小），无需额外依赖
import { app, BrowserWindow } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const RESOURCES = fileURLToPath(new URL('../resources/', import.meta.url))
const SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256]
/** 不超过该尺寸时使用小尺寸版本 */
const SMALL_MAX = 32

/**
 * 在渲染进程中执行：把每个尺寸的 SVG 栅格化，返回 PNG（data URL）与未预乘的 RGBA 像素。
 * 注意此函数会被转成字符串注入页面，不能引用外部变量。
 */
function rasterize(jobs) {
  const load = (svg, size) =>
    new Promise((resolve, reject) => {
      const img = new Image()
      img.onload = () => resolve(img)
      img.onerror = () => reject(new Error(`SVG 加载失败（${size} px）`))
      // 写入目标宽高，让 Chromium 直接按该尺寸绘制矢量图形
      const sized = svg.replace('<svg ', `<svg width="${size}" height="${size}" `)
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(sized)
    })
  return Promise.all(
    jobs.map(async ({ svg, size }) => {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = size
      const ctx = canvas.getContext('2d')
      ctx.drawImage(await load(svg, size), 0, 0, size, size)
      return {
        size,
        png: canvas.toDataURL('image/png'),
        rgba: Array.from(ctx.getImageData(0, 0, size, size).data)
      }
    })
  )
}

/** ICO 中的 32 位 BMP 条目：BITMAPINFOHEADER + 自下而上的 BGRA 像素 + 1 位 AND 掩码（全透明像素置 1，供旧程序使用） */
function bmpEntry(size, rgba) {
  const maskStride = Math.ceil(size / 32) * 4 // 每行按 4 字节对齐
  const header = Buffer.alloc(40)
  header.writeUInt32LE(40, 0) // biSize
  header.writeInt32LE(size, 4) // biWidth
  header.writeInt32LE(size * 2, 8) // biHeight：ICO 约定为像素高度 + 掩码高度
  header.writeUInt16LE(1, 12) // biPlanes
  header.writeUInt16LE(32, 14) // biBitCount
  header.writeUInt32LE(0, 16) // biCompression = BI_RGB
  header.writeUInt32LE(size * size * 4 + maskStride * size, 20) // biSizeImage
  const pixels = Buffer.alloc(size * size * 4)
  const mask = Buffer.alloc(maskStride * size)
  for (let y = 0; y < size; y++) {
    const srcRow = size - 1 - y // BMP 自下而上存储
    for (let x = 0; x < size; x++) {
      const s = (srcRow * size + x) * 4
      const d = (y * size + x) * 4
      pixels[d] = rgba[s + 2]
      pixels[d + 1] = rgba[s + 1]
      pixels[d + 2] = rgba[s]
      pixels[d + 3] = rgba[s + 3]
      if (rgba[s + 3] === 0) mask[y * maskStride + (x >> 3)] |= 0x80 >> (x & 7)
    }
  }
  return Buffer.concat([header, pixels, mask])
}

/** 拼装 ICO：ICONDIR（6 字节）+ 每个尺寸一条 ICONDIRENTRY（16 字节）+ 图像数据 */
function buildIco(entries) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0) // 保留
  header.writeUInt16LE(1, 2) // 类型：图标
  header.writeUInt16LE(entries.length, 4)
  const dir = Buffer.alloc(16 * entries.length)
  let offset = header.length + dir.length
  entries.forEach(({ size, data }, i) => {
    const o = i * 16
    dir.writeUInt8(size >= 256 ? 0 : size, o) // 宽，0 表示 256
    dir.writeUInt8(size >= 256 ? 0 : size, o + 1) // 高
    dir.writeUInt8(0, o + 2) // 调色板颜色数
    dir.writeUInt8(0, o + 3) // 保留
    dir.writeUInt16LE(1, o + 4) // 色彩平面
    dir.writeUInt16LE(32, o + 6) // 每像素位数
    dir.writeUInt32LE(data.length, o + 8)
    dir.writeUInt32LE(offset, o + 12)
    offset += data.length
  })
  return Buffer.concat([header, dir, ...entries.map((e) => e.data)])
}

async function main() {
  const big = readFileSync(join(RESOURCES, 'icon.svg'), 'utf8')
  const small = readFileSync(join(RESOURCES, 'icon-small.svg'), 'utf8')
  const jobs = SIZES.map((size) => ({ size, svg: size <= SMALL_MAX ? small : big }))

  const win = new BrowserWindow({ show: false })
  await win.loadURL('data:text/html,<!doctype html><html><body></body></html>')
  const images = await win.webContents.executeJavaScript(`(${rasterize.toString()})(${JSON.stringify(jobs)})`)

  const entries = images.map(({ size, png, rgba }) => ({
    size,
    data: size >= 256 ? Buffer.from(png.split(',')[1], 'base64') : bmpEntry(size, rgba)
  }))
  const ico = buildIco(entries)
  const out = join(RESOURCES, 'icon.ico')
  writeFileSync(out, ico)
  console.log(`已生成 ${out}（${SIZES.join(' / ')} px，${(ico.length / 1024).toFixed(1)} KB）`)
}

app.whenReady().then(
  () =>
    main().then(
      () => app.quit(),
      (err) => {
        console.error(err)
        app.exit(1)
      }
    ),
  (err) => {
    console.error(err)
    app.exit(1)
  }
)
