import fs from 'node:fs'
import path from 'node:path'
import type { Plugin } from 'vite'

// Движок сравнения лиц (onnxruntime-web) подгружает свой .mjs динамическим
// импортом. Файлы берём прямо из node_modules и кладём в сборку сами —
// держать 13 МБ двоичного кода в git незачем, а в дистрибутиве он нужен.
//
// ⚠️ В разработке отдаём их сами: dev-сервер Vite дописывает такому импорту
// «?import» и отвечает 500, из-за чего движок не поднимается вовсе. В проде
// статику раздаёт express, и запрос ему не мешает.
//
// Плагин ОБЩИЙ для приложения и планшета: на планшете сравнение лиц тоже
// работает, и без этого файла (плюс `optimizeDeps.exclude`) сборщик втягивает
// 13 МБ wasm прямо в чанк планшетной страницы — то есть в память вкладки,
// ради экономии которой планшетная сборка и заведена.
const ORT_FILES = ['ort-wasm-simd-threaded.wasm', 'ort-wasm-simd-threaded.mjs']
const ORT_WASM_FILE = ORT_FILES[0]
const ORT_BUNDLE_PATH = `ort/${ORT_WASM_FILE}`

export function ortRuntime({ shareWithRoot = false }: { shareWithRoot?: boolean } = {}): Plugin {
  let ortDist = path.join(process.cwd(), 'node_modules', 'onnxruntime-web', 'dist')
  let clientRoot = process.cwd()
  let baseUrl = '/'
  return {
    name: 'canai-ort-runtime',
    configResolved(config) {
      clientRoot = config.root
      baseUrl = config.base
      ortDist = path.join(config.root, 'node_modules', 'onnxruntime-web', 'dist')
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? '').split('?')[0]
        if (!pathname.startsWith('/ort/')) return next()
        const file = path.join(ortDist, path.basename(pathname))
        if (!ORT_FILES.includes(path.basename(pathname)) || !fs.existsSync(file)) return next()
        res.setHeader('Content-Type', pathname.endsWith('.wasm') ? 'application/wasm' : 'text/javascript')
        fs.createReadStream(file).pipe(res)
      })
    },
    generateBundle(_options, bundle) {
      const sharedOrtDir = path.join(clientRoot, 'dist', 'ort')
      const sharedRuntimeIsCurrent = shareWithRoot && ORT_FILES.every((name) => {
        const sharedFile = path.join(sharedOrtDir, name)
        const sourceFile = path.join(ortDist, name)
        return fs.existsSync(sharedFile) && fs.existsSync(sourceFile)
          && fs.readFileSync(sharedFile).equals(fs.readFileSync(sourceFile))
      })

      if (!sharedRuntimeIsCurrent) {
        for (const name of ORT_FILES) {
          this.emitFile({
            type: 'asset',
            fileName: `ort/${name}`,
            source: fs.readFileSync(path.join(ortDist, name)),
          })
        }
      }

      // onnxruntime-web also gives Vite a `new URL(...wasm, import.meta.url)`
      // fallback, which emits another 13 MB hashed file in every build. The
      // app and tablet set wasmPaths to `/ort/`, so that hashed fallback is
      // unused and the exact runtime file above is the one each page fetches.
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type === 'chunk') {
          const assetBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
          const escapedBase = assetBase.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
          const canonicalUrl = `${assetBase}ort/${ORT_WASM_FILE}`
          output.code = output.code.replace(
            new RegExp(`(["'])${escapedBase}assets/ort-wasm-simd-threaded-[\\w-]+\\.wasm\\1`, 'gu'),
            JSON.stringify(canonicalUrl),
          )
        } else if (fileName !== ORT_BUNDLE_PATH && output.type === 'asset' &&
          (output.name === ORT_WASM_FILE || /(?:^|\/)ort-wasm-simd-threaded-[\w-]+\.wasm$/u.test(fileName))) {
          delete bundle[fileName]
        }
      }
    },
    writeBundle(outputOptions) {
      // The LAN tablet is served from the same origin as desktop, so it reuses
      // the desktop `/ort/` files. Cloud tablet has its own artifact root and
      // keeps the `ort/` directory there for the cloud server's `/tablet/*` route.
      if (!shareWithRoot) return
      const expectedTabletDir = path.resolve(clientRoot, 'dist', 'tablet')
      const outputDir = path.resolve(outputOptions.dir ?? expectedTabletDir)
      if (outputDir !== expectedTabletDir) return
      const tabletOrtDir = path.join(expectedTabletDir, 'ort')
      const sharedOrtDir = path.join(clientRoot, 'dist', 'ort')
      if (!fs.existsSync(tabletOrtDir)) return
      fs.mkdirSync(sharedOrtDir, { recursive: true })
      for (const name of ORT_FILES) {
        const source = path.join(tabletOrtDir, name)
        const destination = path.join(sharedOrtDir, name)
        if (!fs.existsSync(source)) throw new Error(`Tablet ORT runtime is missing ${name}`)
        const sourceData = fs.readFileSync(source)
        if (!fs.existsSync(destination) || !sourceData.equals(fs.readFileSync(destination))) {
          fs.writeFileSync(destination, sourceData)
        }
        if (sourceData.equals(fs.readFileSync(destination))) fs.unlinkSync(source)
      }
      try {
        fs.rmdirSync(tabletOrtDir)
      } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOTEMPTY')) throw error
      }
    },
  }
}
