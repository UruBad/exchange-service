import { type ReactNode, useState } from 'react';
import { NavLink } from 'react-router';
import { useSession, useUser } from '../session.js';
import { Notice } from './Notice.js';

/** `end`: other sections have addresses under this one. */
export type NavItem = { to: string; label: string; end?: boolean };

export function Layout({ nav, children }: { nav: NavItem[]; children: ReactNode }) {
  const user = useUser();
  const { state, signOut } = useSession();
  const [failed, setFailed] = useState(false);
  const [noted, setNoted] = useState(false);
  const leave = async () => {
    setFailed(false);
    await signOut().catch(() => setFailed(true));
  };
  return (
    <>
      <header className="header">
        <div className="header-inner">
          <nav aria-label="Разделы">
            {nav.map((item) => (
              <NavLink key={item.to} to={item.to} end={item.end ?? false}>
                {item.label}
              </NavLink>
            ))}
          </nav>
          <div className="account">
            {failed ? <span role="alert">Не удалось выйти</span> : null}
            <span className="account-name">{user.name}</span>
            <button type="button" className="quiet" onClick={leave}>
              Выйти
            </button>
          </div>
        </div>
      </header>
      <main>
        {state.phase === 'user' && state.elsewhere && !noted ? (
          <Notice alert>
            <p>
              В этом браузере вошёл другой пользователь: {user.name}. Прежний экран закрыт, его
              черновик удалён.
            </p>
            <button type="button" onClick={() => setNoted(true)}>
              Понятно
            </button>
          </Notice>
        ) : null}
        {children}
      </main>
    </>
  );
}
