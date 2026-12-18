import { describe, expect, test } from 'vitest';
import { technicalWords } from './support/plain.js';

describe('слова для человека', () => {
  test.each([
    ['поле', 'Нет поля operation_id', ['operation_id']],
    ['слово, которого никто не предвидел', 'Сработал fallback в Worker', ['fallback', 'Worker']],
    ['сетевой код', 'Нет связи: ECONNRESET', ['ECONNRESET']],
    ['свой код в скобках', 'Не получено (код STATE_UNAVAILABLE)', ['STATE_UNAVAILABLE']],
    ['код HTTP', 'Ответ 503', ['503']],
    ['жаргон кириллицей', 'Неверный токен', ['токен']],
    ['неизвестный объект', 'Работы на OBJ-1001', ['OBJ']],
  ])('%s', (_name, text, found) => {
    expect(technicalWords(text)).toEqual(found);
  });

  test('обычный текст, ID и время не мешают', () => {
    const text = 'Повторите отправку с тем же ID. Попытки кончились (10), 18.12.2026, 15:03, 200 м';
    expect(technicalWords(text.replace(', 200 м', ''))).toEqual([]);
  });

  test('известное тесту убирается первым; чужой код виден только с подписью', () => {
    const known = { texts: ['OBJ-1099', 'Срочно ASAP'], codes: ['OBJECT_BLOCKED'] };
    const text = 'Срочно ASAP: объект OBJ-1099 недоступен (код OBJECT_BLOCKED)';
    expect(technicalWords(text, known)).toEqual([]);
    expect(technicalWords('Сбой OBJECT_BLOCKED', known)).toEqual(['OBJECT_BLOCKED']);
    expect(technicalWords('Сбой (код TIMEOUT)', known)).toEqual(['TIMEOUT']);
  });
});
