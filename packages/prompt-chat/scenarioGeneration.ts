export * from './scenario.js'

/** A negative instruction must also veto dispatch when a reply contains usable prompts. */
export function declinesMediaGeneration(text: string): boolean {
  const english = /\b(?:do\s+not|don['’]t|never|not\s+to|without)\s+(?:(?:ever|actually|yet|automatically)\s+)*(?:generate|generating|create|creating|make|making|draw|drawing|render|rendering|edit|editing|change|changing|redraw|recolor|run|start|launch)\b/iu
  const russian = /(?:^|[^\p{L}\p{N}])(?:не(?:\s+(?:надо|нужно|стоит|хочу|должен|должна|будем|будешь))?\s+(?:генери\p{L}*|сгенери\p{L}*|созда\p{L}*|сдела\p{L}*|дела\p{L}*|рису\p{L}*|рисова\p{L}*|нарис\p{L}*|перерис\p{L}*|запуск\p{L}*|запуст\p{L}*|рендер\p{L}*|редактир\p{L}*|меня\p{L}*|измен\p{L}*)|без\s+(?:генерации|запуска|рендера))(?=$|[^\p{L}\p{N}])/iu
  return english.test(text) || russian.test(text)
}

/** Explicit scenario-generation wording, excluding prompt-only requests. */
export function isScenarioGenerationRequest(text: string): boolean {
  const value = String(text ?? '').trim()
  if (!value
    || declinesMediaGeneration(value)
    || /^(?:объясни|объясните|что\s+(?:значит|означает)|разбери|разберите|переведи|почему)(?:[^\p{L}\p{N}]|$)/iu.test(value)
    || /(?:^|\s)(?:только|просто)\s+(?:напиши|придумай|сочини|предложи|дай)\b/iu.test(value)
    // A prompt-writing request may mention a scenario as its source, but it
    // still belongs to the text-only path; only a direct media handoff should
    // carry the selected generation target into workspace admission.
    || /(?:^|[^\p{L}\p{N}])(?:генери|генерируй|сгенерируй|generate|create|make)(?:[^\p{L}\p{N}]|$)[^\n]{0,36}(?:промпт\p{L}*|prompt\p{L}*|текст\p{L}*|иде\p{L}*|idea\p{L}*)[^\n]{0,20}(?:(?:по|из)\s+(?:(?:этому|текущему|данному)\s+)?сценари\p{L}*|(?:from|using|with)\s+(?:(?:this|current|the)\s+)?scenario)/iu.test(value)
    || /(?:^|[^\p{L}\p{N}])(?:write|draft|suggest|give)(?:[^\p{L}\p{N}]|$)[^\n]{0,80}(?:^|[^\p{L}\p{N}])(?:prompt|prompts|ideas?)(?:[^\p{L}\p{N}]|$)/iu.test(value)) return false
  return /(?:(?:^|[^\p{L}\p{N}])(?:генери|генерируй|сгенерируй)(?:[^\p{L}\p{N}]|$)[^\n]{0,40}(?:по|из)\s+(?:(?:этому|текущему|данному)\s+)?сценари\p{L}*|(?:^|[^\p{L}\p{N}])(?:generate|create|make)(?:[^\p{L}\p{N}]|$)[^\n]{0,40}(?:from|using|with)\s+(?:(?:this|current|the)\s+)?scenario|(?:^|[^\p{L}\p{N}])(?:сценари\p{L}*|scenario)(?:[^\n]{0,80})(?:генери|генерируй|сгенерируй|generate|create|make)(?:[^\p{L}\p{N}]|$))/iu.test(value)
}

