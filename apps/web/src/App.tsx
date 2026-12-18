import { Link, Navigate, Route, Routes, useLocation } from 'react-router';
import type { User } from './api.js';
import { Layout, type NavItem } from './components/Layout.js';
import { PageTitle } from './components/PageTitle.js';
import { FirstLoad } from './components/Remote.js';
import { CorrectTask } from './pages/initiator/CorrectTask.js';
import { NewTask } from './pages/initiator/NewTask.js';
import { Report } from './pages/initiator/Report.js';
import { TaskCard } from './pages/initiator/TaskCard.js';
import { TaskList } from './pages/initiator/TaskList.js';
import { Login } from './pages/Login.js';
import { MessageCard } from './pages/operator/MessageCard.js';
import { OperationCard } from './pages/operator/OperationCard.js';
import { Operations } from './pages/operator/Operations.js';
import { Queue } from './pages/operator/Queue.js';
import { Reconciliation } from './pages/operator/Reconciliation.js';
import { useSession } from './session.js';

type Role = User['role'];
const NAV: Record<Role, NavItem[]> = {
  initiator: [
    { to: '/tasks', label: 'Мои задания' },
    { to: '/report', label: 'Отчёт о выполнении' },
  ],
  operator: [
    { to: '/operator', label: 'Очередь проблем', end: true },
    { to: '/operator/operations', label: 'Все операции' },
    { to: '/operator/reconciliation', label: 'Сверка' },
  ],
};
const HOME: Record<Role, { to: string; label: string }> = {
  initiator: { to: '/tasks', label: 'К моим заданиям' },
  operator: { to: '/operator', label: 'К очереди проблем' },
};

/** Only an address of this application; anything else leads to the start page. */
function ownAddress(next: string | null): string {
  const url = next && URL.canParse(next, location.origin) ? new URL(next, location.origin) : null;
  return url?.origin === location.origin && !url.pathname.startsWith('//')
    ? url.pathname + url.search
    : '/';
}

export function App() {
  const { state, reload } = useSession();
  const { pathname, search } = useLocation();
  const atLogin = pathname === '/login';

  if (state.phase === 'loading' || state.phase === 'unavailable') {
    return (
      <main>
        <FirstLoad error={state.phase === 'unavailable'} reload={reload} />
      </main>
    );
  }
  if (state.phase === 'guest') {
    if (atLogin) return <Login expired={state.why === 'expired'} />;
    const back = state.why === 'signed_out' ? '' : `?next=${encodeURIComponent(pathname + search)}`;
    return <Navigate to={`/login${back}`} replace />;
  }
  if (atLogin) {
    const next = state.switched ? '/' : ownAddress(new URLSearchParams(search).get('next'));
    return <Navigate to={next} replace />;
  }
  const { user } = state;
  return (
    <Layout key={user.id} nav={NAV[user.role]}>
      <Routes>
        <Route path="/" element={<Navigate to={HOME[user.role].to} replace />} />
        {user.role === 'initiator' ? (
          <>
            <Route path="/tasks" element={<TaskList />} />
            <Route path="/tasks/new" element={<NewTask />} />
            <Route path="/tasks/:id" element={<TaskCard />} />
            <Route path="/tasks/:id/correct" element={<CorrectTask />} />
            <Route path="/report" element={<Report />} />
            <Route path="/operator/*" element={<NoAccess signedInAs="initiator" />} />
          </>
        ) : (
          <>
            <Route path="/operator" element={<Queue />} />
            <Route path="/operator/operations" element={<Operations />} />
            <Route path="/operator/operations/:id" element={<OperationCard />} />
            <Route path="/operator/messages/:id" element={<MessageCard />} />
            <Route path="/operator/reconciliation" element={<Reconciliation />} />
            <Route path="/tasks/*" element={<NoAccess signedInAs="operator" />} />
            <Route path="/report" element={<NoAccess signedInAs="operator" />} />
          </>
        )}
        <Route path="*" element={<NotFound signedInAs={user.role} />} />
      </Routes>
    </Layout>
  );
}

/** The address belongs to the other role. Nothing is asked for: the server would refuse it. */
function NoAccess({ signedInAs: role }: { signedInAs: Role }) {
  return (
    <>
      <PageTitle>Нет доступа</PageTitle>
      <p>
        {role === 'initiator'
          ? 'Эта страница для операторов, а вы вошли как инициатор.'
          : 'Эта страница для инициаторов, а вы вошли как оператор.'}
      </p>
      <p>
        <Link to={HOME[role].to}>{HOME[role].label}</Link>
      </p>
    </>
  );
}

function NotFound({ signedInAs: role }: { signedInAs: Role }) {
  return (
    <>
      <PageTitle>Страница не найдена</PageTitle>
      <p>
        <Link to={HOME[role].to}>{HOME[role].label}</Link>
      </p>
    </>
  );
}
