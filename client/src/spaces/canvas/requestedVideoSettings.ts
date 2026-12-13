export interface RequestedVideoSettings {
  durationSeconds?: number
  aspectRatio?: string
  audio?: boolean
}

const DURATION = /(?<![\p{L}\d.,])(\d+(?:[.,]\d+)?)\s*[-–]?\s*(?:seconds?|secs?|s|секунд(?:а|ы|у|ой|н(?:ое|ый|ая|ую))?|сек|с)(?![\p{L}\d])/giu
const DURATION_LABEL = /duration|length|runtime|длительност|продолжительност|хронометраж/iu
const VIDEO = /(?<![\p{L}])(?:video|clip|movie|видео|ролик|клип)(?![\p{L}])/iu
const RATIO = /(?<![\d:.])([1-9]\d{0,2}(?:\.\d+)?)\s*:\s*([1-9]\d{0,2}(?:\.\d+)?)(?![\d:]|\.\d)/gu
const COMMON_RATIOS = new Set(['1:1', '2:1', '1:2', '3:2', '2:3', '4:3', '3:4', '5:4', '4:5', '16:9', '9:16', '21:9', '9:21', '20:9', '9:20', '19.5:9', '9:19.5'])
const ASPECT_LABEL = /\b(?:aspect|ratio|format|proportion)\b|соотношени[ея]\s+сторон|формат|пропорци/iu

// An input-frame phrase can accompany output settings in the same sentence.
const INPUT_FRAMES = /(?<![\p{L}\d])(?:from|из)\s+(?:[\p{L}\d_-]+\s+){0,3}(?:frames?|кадр(?:а|ов|ами|ом)?)(?![\p{L}\d])/giu
const SOURCE_OR_SCENE = /\b(?:scenes?|shots?|takes?|frames?|references?|background|preview|timestamp|timecode)\b|(?<![\p{L}])(?:сцен[а-яё]*|кадр[а-яё]*|референс[а-яё]*|фон(?:а|ом|е)?|таймкод[а-яё]*)(?![\p{L}])/iu
const MULTIPLE_CLIPS = /(?<![\p{L}\d])(?:[2-9]|\d{2,}|two|three|four|five|several|multiple|несколько|два|три|четыре|пять)\s+(?:(?:separate|отдельн[\p{L}]*)\s+)?(?:clips|videos|клип[\p{L}]*|ролик[\p{L}]*|видео)(?![\p{L}])/iu
const PER_CLIP = /\b(?:each|per|every)\s+(?:clip|video)\b|кажд[\p{L}]*\s+(?:клип|ролик|видео)/iu
const QUALIFIED_BEFORE = /(?<![\p{L}\d])(?:or|either|to|up to|until|at|around|not|или|либо|до|через|около|не)(?:\s+[\p{L}’-]+){0,2}\s*$|[-–—/]\s*$/iu
const CHOICE_AFTER = /^\s*(?:(?:or|to|или|либо|до)(?![\p{L}])|[-–—/])\s*\d/iu

function qualified(sentence: string, match: RegExpExecArray): boolean {
  const end = match.index + match[0].length
  return QUALIFIED_BEFORE.test(sentence.slice(Math.max(0, match.index - 40), match.index))
    || CHOICE_AFTER.test(sentence.slice(end, end + 20))
}

const AUDIO_PATTERNS: Array<{ value: boolean; pattern: RegExp }> = [
  { value: false, pattern: /\b(?:without|no)\s+(?:any\s+)?(?:audio|sound)\b/giu },
  { value: false, pattern: /(?<![\p{L}])без\s+(?:звука|аудио)(?![\p{L}])/giu },
  { value: false, pattern: /\b(?:audio|sound)\s*(?:(?:is|=|:)\s*)?(?:off|disabled|false|none|no)\b/giu },
  { value: false, pattern: /(?:звук|аудио)\s*(?:(?:=|:)\s*)?(?:выкл(?:ючен|ючить)?|отключ(?:ен|ить)?|нет|не\s+нуж(?:ен|но|на)?)(?![\p{L}])/giu },
  { value: true, pattern: /\b(?:with|include(?:d)?|has)\s+(?:audio|sound)\b/giu },
  { value: true, pattern: /\b(?:audio|sound)\s*(?:(?:is|=|:)\s*)?(?:on|enabled|true|yes)\b/giu },
  { value: true, pattern: /(?<![\p{L}])(?:с|со)\s+(?:звуком|аудио)(?![\p{L}])/giu },
  { value: true, pattern: /(?:звук|аудио)\s*(?:(?:=|:)\s*)?(?:включ(?:ен|ить)?|да)(?![\p{L}])/giu },
]

/** Read explicit output settings. Source timings and conflicting values stay out of the model request. */
export function requestedVideoSettings(text: string): RequestedVideoSettings {
  const source = text.normalize('NFKC')
  const multipleClips = MULTIPLE_CLIPS.test(source)
  const durations = new Set<number>(), ratios = new Set<string>(), audio = new Set<boolean>()
  // A decimal point in a duration or aspect ratio is part of the number.
  for (const sentence of source.split(/[;!?\n]+|(?<!\d)\.|\.(?!\d)/u)) {
    if (SOURCE_OR_SCENE.test(sentence.replace(INPUT_FRAMES, ' '))) continue
    const aspectLabel = ASPECT_LABEL.test(sentence)
    let hasFormat = false
    for (const match of sentence.matchAll(RATIO)) {
      const ratio = match[1] + ':' + match[2]
      if ((!aspectLabel && !COMMON_RATIOS.has(ratio)) || qualified(sentence, match)) continue
      ratios.add(ratio)
      hasFormat = true
    }
    let hasAudio = false
    for (const { pattern, value } of AUDIO_PATTERNS) {
      for (const match of sentence.matchAll(pattern)) {
        const after = sentence.slice(match.index + match[0].length, match.index + match[0].length + 30)
        if (qualified(sentence, match) || /^\s*(?:effects?\b|эффект[\p{L}]*|or\s+(?:off|on)\b|или\s+(?:выкл|вкл))/iu.test(after)) continue
        audio.add(value)
        hasAudio = true
      }
    }
    if (multipleClips && !PER_CLIP.test(sentence)) continue
    const mentions = sentence.matchAll(DURATION)
    const match = mentions.next().value
    if (!match || !mentions.next().done || qualified(sentence, match)) continue
    if (!DURATION_LABEL.test(sentence) && !VIDEO.test(sentence) && !hasFormat && !hasAudio && sentence.trim() !== match[0]) continue
    const seconds = Number(match[1].replace(',', '.'))
    if (Number.isFinite(seconds) && seconds > 0) durations.add(seconds)
  }
  const settings: RequestedVideoSettings = {}
  if (durations.size === 1) settings.durationSeconds = [...durations][0]
  if (ratios.size === 1) settings.aspectRatio = [...ratios][0]
  if (audio.size === 1) settings.audio = [...audio][0]
  return settings
}
