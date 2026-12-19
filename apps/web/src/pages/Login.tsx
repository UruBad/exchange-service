import { type SubmitEvent, useState } from 'react';
import { ApiError } from '../api.js';
import { Notice } from '../components/Notice.js';
import { PageTitle } from '../components/PageTitle.js';
import { useSession } from '../session.js';

export function Login({ expired }: { expired: boolean }) {
  const { signIn } = useSession();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const form = new FormData(event.currentTarget);
    setPending(true);
    setError(null);
    try {
      await signIn(String(form.get('login')), String(form.get('password')));
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      setError(
        status === 401 || status === 400
          ? 'Неверный логин или пароль'
          : 'Не удалось войти: сервис не отвечает. Попробуйте ещё раз.',
      );
    } finally {
      setPending(false);
    }
  };

  return (
    <main className="login">
      <PageTitle>Вход</PageTitle>
      {expired ? (
        <Notice>Сессия закончилась. Войдите снова, вы вернётесь туда же, где были.</Notice>
      ) : null}
      <form onSubmit={submit}>
        <div className="field">
          <label htmlFor="login">Логин</label>
          <input id="login" name="login" autoComplete="username" required maxLength={128} />
        </div>
        <div className="field">
          <label htmlFor="password">Пароль</label>
          <input
            id="password"
            name="password"
            type="password"
            autoComplete="current-password"
            required
            maxLength={128}
          />
        </div>
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}
        <button type="submit" className="primary" disabled={pending}>
          {pending ? 'Входим…' : 'Войти'}
        </button>
      </form>
    </main>
  );
}
