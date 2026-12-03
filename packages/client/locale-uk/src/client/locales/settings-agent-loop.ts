/** Ukrainian dictionary for the `settings.agentLoop` namespace. */
export const ukSettingsAgentLoop = {
  'title': 'Цикл агента',
  'description': 'Керуйте тим, як агент розподіляє виклики інструментів.',
  'maxParallel': 'Паралельні виклики інструментів',
  'maxParallelHint': 'Верхня межа паралельно безпечних викликів, що виконуються одночасно в межах одного кроку.',
  'maxReasoningSeconds': 'Ліміт роздумів, секунд',
  'maxReasoningSecondsHint': '0 — без ліміту.',
  'maxReasoningTokens': 'Ліміт роздумів, токенів (оцінка)',
  'maxReasoningTokensHint': '0 — без ліміту.',
  'overridden': 'Перекрито',
  'reset': 'Скинути до типових',
  'readOnly': 'У цьому розгортанні налаштування зберігаються лише для читання.',
  'unavailable': 'Цей плагін не завантажено, тому зараз його не можна налаштувати.',
  'save': 'Зберегти',
  'saving': 'Збереження…',
  'saveFailed': 'Розгортання не прийняло ці значення; їх залишено, щоб ви могли їх виправити.',
  'invalidNumber': 'Уведіть число або залиште поле порожнім, щоб використати типове значення.',
} satisfies Record<string, string>
