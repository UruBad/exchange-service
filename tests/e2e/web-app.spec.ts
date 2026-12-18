import { expect, signIn, test } from './support.js';

const HTML = { accept: 'text/html' }; // as a browser asks when the address is typed in

test.describe('раздача веб-приложения', () => {
  for (const path of [
    '/api',
    '/api/unknown',
    '/API/unknown',
    '/api/tasks/x/y',
    '/health/unknown',
    '/Health',
    '/%61pi/x',
  ]) {
    test(`${path}: 404 в JSON, а не страница`, async ({ request }) => {
      const res = await request.get(path, { headers: HTML });
      expect(res.status()).toBe(404);
      expect(res.headers()['content-type']).toContain('application/json');
    });
  }

  test('адреса экранов отдают страницу, отсутствующий файл и чужой метод нет', async ({
    request,
  }) => {
    for (const path of ['/', '/tasks', '/tasks/new', '/report?from=2026-01-01', '/apiary']) {
      const res = await request.get(path, { headers: HTML });
      expect(res.status(), path).toBe(200);
      expect(res.headers()['content-type'], path).toContain('text/html');
      expect(await res.text(), path).toContain('<div id="root">');
    }
    expect((await request.get('/assets/missing.js')).status()).toBe(404);
    expect((await request.post('/tasks', { data: {} })).status()).toBe(404);
    expect((await request.get('/health/live')).status()).toBe(200);
  });

  test('CSP разрешает только свой адрес, страница обходится без внешних', async ({
    page,
    stack,
    author,
  }) => {
    const foreign: string[] = [];
    const complaints: string[] = [];
    page.on('request', (r) => {
      if (!r.url().startsWith(`${stack.apiUrl}/`)) foreign.push(r.url());
    });
    page.on('console', (m) => {
      if (/content security policy/i.test(m.text())) complaints.push(m.text());
    });
    const res = await page.goto('/');
    const policy = res?.headers()['content-security-policy'] ?? '';
    expect(res?.headers()['x-content-type-options']).toBe('nosniff');
    expect(policy).toContain("default-src 'self'");
    expect(policy).not.toMatch(/unsafe|https?:|\*|data:/);
    await signIn(page, author);
    await page.getByRole('link', { name: 'Отчёт о выполнении' }).click();
    await expect(page.getByRole('heading', { name: 'Отчёт о выполнении' })).toBeVisible();
    expect(foreign).toEqual([]);
    expect(complaints).toEqual([]);
  });
});
