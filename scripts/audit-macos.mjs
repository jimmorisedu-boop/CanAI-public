#!/usr/bin/env node
/**
 * Скрипт комплексной проверки аудита CanAI для macOS.
 * Проверяет платформенные требования, лицензионную чистоту мультимедиа-стека,
 * скрипты запуска/остановки, управление процессами, хоткеи, сборку и тесты.
 */

import { execFile, execSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const isDarwin = process.platform === 'darwin'
const isArm64 = process.arch === 'arm64'

const colors = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  dim: '\x1b[2m',
}

let totalChecks = 0
let passedChecks = 0
let failedChecks = 0

function report(name, ok, details = '') {
  totalChecks++
  if (ok) {
    passedChecks++
    console.log(`  ${colors.green}✔${colors.reset} ${name}`)
  } else {
    failedChecks++
    console.log(`  ${colors.red}✖${colors.reset} ${name}${details ? `\n    ${colors.yellow}${details}${colors.reset}` : ''}`)
  }
}

function heading(title) {
  console.log(`\n${colors.bold}${colors.cyan}=== ${title} ===${colors.reset}`)
}

function readScriptSource(script) {
  try {
    return fs.readFileSync(path.join(root, script), 'utf8')
  } catch (error) {
    report(`${script}: файл доступен для чтения`, false, error instanceof Error ? error.message : String(error))
    return null
  }
}

function commandDetails(result, limit = 6000) {
  const output = [result.stderr, result.stdout, result.message]
    .filter((part) => typeof part === 'string' && part.trim())
    .join('\n')
    .trim()
  const lines = output.split('\n')
  const failures = []
  for (let index = 0; index < lines.length; index++) {
    if (/^\s*not ok \d+\b/.test(lines[index])) {
      failures.push(lines.slice(Math.max(0, index - 2), Math.min(lines.length, index + 20)).join('\n'))
    }
  }
  const focused = failures.length ? `Failed test details:\n${failures.join('\n---\n')}\n\n` : ''
  const remaining = Math.max(1000, limit - focused.length)
  const tail = output.length > remaining ? `…\n${output.slice(-remaining)}` : output
  return `${focused}${tail}`
}

async function runCommand(cmd, args, options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      ...options,
    })
    return { ok: true, stdout, stderr, code: 0 }
  } catch (err) {
    return {
      ok: false,
      stdout: typeof err.stdout === 'string' ? err.stdout : '',
      stderr: typeof err.stderr === 'string' ? err.stderr : '',
      message: err.message,
      code: err.code || 1,
    }
  }
}

const MAC_SCRIPTS = [
  'start.command',
  'stop.command',
  'make-dist.sh',
  'Start CanAI.command',
  'Stop CanAI.command',
  'Migrate data.command',
  'migrate-data.command',
]

async function checkPlatform() {
  heading('1. Платформа и окружение')
  report('Операционная система macOS (Darwin)', isDarwin, `Текущая платформа: ${process.platform}`)
  if (isDarwin) {
    report('Архитектура Apple Silicon (arm64)', isArm64, `Текущая архитектура: ${process.arch}`)
    try {
      const swVers = execSync('sw_vers -productVersion', { encoding: 'utf8' }).trim()
      console.log(`    ${colors.dim}Версия macOS: ${swVers}, Darwin: ${os.release()}${colors.reset}`)
    } catch {
      // Игнорируем
    }
  }
}

async function checkScriptsAndLaunchers() {
  heading('2. Маковские скрипты и лаунчеры')

  const hasZsh = spawnSync('zsh', ['-c', 'exit 0']).status === 0

  for (const script of MAC_SCRIPTS) {
    const fullPath = path.join(root, script)
    const exists = fs.existsSync(fullPath)
    if (!exists) {
      report(`Скрипт ${script} существует`, false, 'Файл отсутствует')
      continue
    }

    if (isDarwin) {
      try {
        fs.accessSync(fullPath, fs.constants.X_OK)
        report(`${script}: бит исполняемости (+x)`, true)
      } catch {
        report(`${script}: бит исполняемости (+x)`, false, 'Отсутствуют права на исполнение')
      }
    }

    if (hasZsh) {
      const syntax = spawnSync('zsh', ['-n', fullPath], { encoding: 'utf8' })
      report(`${script}: синтаксис zsh`, syntax.status === 0, syntax.stderr?.trim())
    }
  }

  // M1: Никакого python3 в лаунчерах
  for (const script of ['start.command', 'stop.command']) {
    const src = readScriptSource(script)
    report(`${script}: отсутствие python3 (исключает диалог Xcode CLI)`, src !== null && !/\bpython3\b/.test(src))
  }

  // M2: Защита от зависания без терминала
  const startSrc = readScriptSource('start.command')
  report('start.command: защита от блокировки read -k 1 без TTY ([ -t 0 ])', startSrc?.includes('[ -t 0 ]') ?? false)
  report('start.command: поддержка режима --unattended / CANAI_UNATTENDED', Boolean(startSrc?.includes('--unattended') && startSrc.includes('CANAI_UNATTENDED')))

  // M3: Поддержка --no-browser
  report('start.command: поддержка --no-browser и CANAI_NO_BROWSER', Boolean(startSrc?.includes('--no-browser') && startSrc.includes('CANAI_NO_BROWSER')))

  // M4: stop.command настраивает PATH для встроенного Node
  const stopSrc = readScriptSource('stop.command')
  report('stop.command: экспорт PATH для встроенного runtime/node', Boolean(stopSrc?.includes('runtime/node') && stopSrc.includes('export PATH=')))

  // M5: make-dist.sh создаёт sha256
  const makeDistSrc = readScriptSource('make-dist.sh')
  report('make-dist.sh: генерация файла контрольной суммы $ZIP.sha256', Boolean(makeDistSrc?.includes('shasum -a 256 "$ZIP"') && makeDistSrc.includes('> "$ZIP.sha256"')))

  // zsh переменные только для чтения (modules, status)
  for (const script of MAC_SCRIPTS) {
    const src = readScriptSource(script)
    if (src === null) continue
    const matches = [...src.matchAll(/^\s*(?:local\s+)?([a-z_][a-z_0-9]*)=/gm)].map((m) => m[1])
    const badVars = matches.filter((v) => v === 'status' || v === 'modules')
    report(`${script}: отсутствие присваиваний status/modules`, badVars.length === 0, `Найдено: ${badVars.join(', ')}`)
  }
}

async function checkProcessTree() {
  heading('3. Управление деревом процессов')

  const terminateSrc = fs.readFileSync(path.join(root, 'server/src/terminateProcessTree.ts'), 'utf8')
  const usesPgrep = terminateSrc.includes('pgrep') && terminateSrc.includes("'-P'")
  report('terminateProcessTree.ts: рекурсивный сбор дочерних потомков через pgrep -P на Unix/macOS', usesPgrep)
}

async function checkHotkeys() {
  heading('4. Клавиатурные сокращения и macOS UI')

  const hotkeysSrc = fs.readFileSync(path.join(root, 'client/src/ui/hotkeys.ts'), 'utf8')
  report('hotkeys.ts: замена Ctrl и Alt на ⌘ и ⌥ на macOS', hotkeysSrc.includes('isMac') && hotkeysSrc.includes('⌘') && hotkeysSrc.includes('⌥'))
  report('hotkeys.ts: поддержка Digit1 в zoomToFit для устойчивости к раскладкам', hotkeysSrc.includes("code === 'Digit1'"))

  const shortcutsSrc = fs.readFileSync(path.join(root, 'client/src/ShortcutsModal.tsx'), 'utf8')
  report('ShortcutsModal.tsx: форматирование подсказок хоткеев через formatHotkeyKeys', shortcutsSrc.includes('formatHotkeyKeys'))
}

async function checkMediaTools() {
  heading('5. Мультимедиа-стек и лицензионная чистота (FFmpeg / FFprobe)')

  const ffmpegPath = path.join(root, 'runtime/media-tools/ffmpeg')
  const ffprobePath = path.join(root, 'runtime/media-tools/ffprobe')

  const ffmpegExists = fs.existsSync(ffmpegPath)
  const ffprobeExists = fs.existsSync(ffprobePath)
  report('FFmpeg бинарник присутствует в runtime/media-tools/', ffmpegExists)
  report('FFprobe бинарник присутствует в runtime/media-tools/', ffprobeExists)

  if (isDarwin && ffmpegExists && ffprobeExists) {
    // Архитектура
    const fileFfmpeg = await runCommand('file', [ffmpegPath])
    report('FFmpeg: Mach-O 64-bit arm64', fileFfmpeg.stdout.includes('arm64'), fileFfmpeg.stdout.trim())

    // Конфигурация (LGPL, VideoToolbox, AudioToolbox, LAME, без GPL)
    const verRes = await runCommand(ffmpegPath, ['-version'])
    const cfg = verRes.stdout
    const hasLGPL = verRes.ok && cfg.includes('--enable-videotoolbox') && cfg.includes('--enable-audiotoolbox') && cfg.includes('--enable-libmp3lame')
    const hasForbiddenGPL = /enable-gpl|libx264|libx265|nonfree/.test(cfg)
    report('FFmpeg: -version завершился успешно', verRes.ok, commandDetails(verRes))
    report('FFmpeg: конфигурация LGPL (VideoToolbox, AudioToolbox, LAME)', hasLGPL, commandDetails(verRes))
    report('FFmpeg: отсутствие GPL/nonfree компонентов (x264, x265, enable-gpl)', verRes.ok && !hasForbiddenGPL, commandDetails(verRes))

    const ffprobeVersion = await runCommand(ffprobePath, ['-version'])
    report('FFprobe: -version завершился успешно', ffprobeVersion.ok, commandDetails(ffprobeVersion))

    // Успешный и непустой вывод нужен для обоснованного подсчёта dylib.
    for (const [name, binary] of [['FFmpeg', ffmpegPath], ['FFprobe', ffprobePath]]) {
      const otoolRes = await runCommand('otool', ['-L', binary])
      const lines = otoolRes.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
      const hasHeader = lines.length > 0 && lines[0].startsWith(`${binary}:`)
      const dependencies = lines.slice(1)
      const externalLibs = dependencies.filter((line) => {
        const libPath = line.split(' ')[0]
        return !libPath.startsWith('/System/Library/') && !libPath.startsWith('/usr/lib/')
      })
      const inspected = otoolRes.ok && hasHeader
      report(`${name}: otool -L дал список зависимостей`, inspected, inspected ? `${dependencies.length} записей` : commandDetails(otoolRes) || 'Пустой или нераспознанный вывод')
      report(`${name}: 0 сторонних dylib (линковка только с системными фреймворками macOS)`, inspected && externalLibs.length === 0, externalLibs.join('\n') || (inspected ? '' : 'Список библиотек не получен'))
    }
  }
}

async function checkEditorResolution() {
  heading('6. Внешний графический редактор')

  const editorSrc = fs.readFileSync(path.join(root, 'server/src/editorTarget.ts'), 'utf8')
  report('editorTarget.ts: поддержка разрешения бандлов .app на macOS', editorSrc.includes('.app') && editorSrc.includes('Contents/MacOS'))
}

async function checkSecurityAudits() {
  heading('7. Аудит безопасности зависимостей (npm audit --omit=dev)')

  const audits = [
    { name: 'корень (root)', cwd: root },
    { name: 'клиент (client)', cwd: path.join(root, 'client') },
    { name: 'сервер (server)', cwd: path.join(root, 'server') },
  ]

  for (const { name, cwd } of audits) {
    const res = await runCommand('npm', ['audit', '--omit=dev', '--json'], { cwd })
    let audit = null
    try { audit = JSON.parse(res.stdout) } catch {}
    const vulnerabilities = audit?.metadata?.vulnerabilities
    const total = vulnerabilities?.total
    const ok = res.code === 0 && audit && !audit.error && total === 0
    report(`npm audit --omit=dev: ${name} (0 уязвимостей)`, ok, audit
      ? JSON.stringify(vulnerabilities ?? audit.error)
      : commandDetails(res))
  }
}

async function checkTests() {
  heading('8. Тестовые комплекты macOS')

  const tests = [
    {
      name: 'server: launcherMacos.test.ts (лаунчеры и сборщик)',
      cmd: 'npm',
      args: ['--prefix', 'server', 'exec', '--', 'tsx', '--test', 'server/src/launcherMacos.test.ts'],
    },
    {
      name: 'server: terminateProcessTree.test.ts (завершение деревьев процессов)',
      cmd: 'npm',
      args: ['--prefix', 'server', 'exec', '--', 'tsx', '--test', 'server/src/terminateProcessTree.test.ts'],
    },
    {
      name: 'client: hotkeys.test.ts (горячие клавиши macOS)',
      cmd: 'npm',
      args: ['--prefix', 'client', 'exec', '--', 'tsx', '--test', 'client/src/ui/hotkeys.test.ts'],
    },
    {
      name: 'scripts: make-dist.test.mjs (тесты macOS ditto/sha256/tablet)',
      cmd: 'node',
      args: ['--test', 'scripts/make-dist.test.mjs'],
    },
    {
      name: 'server: editorTarget.test.ts + shareLan.test.ts',
      cmd: 'npm',
      args: ['--prefix', 'server', 'exec', '--', 'tsx', '--test', 'server/src/editorTarget.test.ts', 'server/src/shareLan.test.ts'],
    },
  ]

  for (const t of tests) {
    const res = await runCommand(t.cmd, t.args)
    report(t.name, res.ok, commandDetails(res))
  }
}

async function checkTypesAndDiff() {
  heading('9. Статический анализ типов и git diff')

  const typeRes = await runCommand('npm', ['run', 'check'])
  report('TypeScript check (npm run check)', typeRes.ok, commandDetails(typeRes))

  const buildRes = await runCommand('npm', ['run', 'build'])
  report('Полная production-сборка (npm run build)', buildRes.ok, commandDetails(buildRes))

  const testRes = await runCommand('npm', ['test'])
  report('Полный комплект тестов (npm test)', testRes.ok, commandDetails(testRes))

  const diffRes = await runCommand('git', ['diff', '--check'])
  report('git diff --check (отсутствие пробельных ошибок)', diffRes.ok && diffRes.stdout.trim().length === 0, diffRes.stdout)
}

async function main() {
  console.log(`\n${colors.bold}Проверка аудита CanAI для macOS${colors.reset}`)
  console.log(`${colors.dim}Дата: ${new Date().toISOString()}${colors.reset}\n`)

  await checkPlatform()
  await checkScriptsAndLaunchers()
  await checkProcessTree()
  await checkHotkeys()
  await checkMediaTools()
  await checkEditorResolution()
  await checkSecurityAudits()
  await checkTests()
  await checkTypesAndDiff()

  console.log(`\n${colors.bold}=== ИТОГИ АУДИТА ===${colors.reset}`)
  console.log(`Всего проверок: ${totalChecks}`)
  console.log(`Пройдено:       ${colors.green}${passedChecks}${colors.reset}`)
  if (failedChecks > 0) {
    console.log(`Провалено:      ${colors.red}${failedChecks}${colors.reset}`)
    process.exit(1)
  } else {
    console.log(`Статус:         ${colors.green}${colors.bold}ВСЕ ПРОВЕРКИ ПРОЙДЕНЫ УСПЕШНО${colors.reset}\n`)
    process.exit(0)
  }
}

main().catch((err) => {
  console.error('Ошибка выполнения аудита:', err)
  process.exit(1)
})
