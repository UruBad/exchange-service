import { type ReactNode, useState } from 'react';
import { NavLink } from 'react-router';
import { useSession, useUser } from '../session.js';

export type NavItem = { to: string; label: string };

export function Layout({ nav, children }: { nav: NavItem[]; children: ReactNode }) {
  const user = useUser();
  const { signOut } = useSession();
  const [failed, setFailed] = useState(false);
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
              <NavLink key={item.to} to={item.to}>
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
      <main>{children}</main>
    </>
  );
}
