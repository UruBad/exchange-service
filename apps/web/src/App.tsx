import { Link, Navigate, Route, Routes, useLocation } from 'react-router';
import { Layout } from './components/Layout.js';
import { PageTitle } from './components/PageTitle.js';
import { FirstLoad } from './components/Remote.js';
import { CorrectTask } from './pages/initiator/CorrectTask.js';
import { NewTask } from './pages/initiator/NewTask.js';
import { Report } from './pages/initiator/Report.js';
import { TaskCard } from './pages/initiator/TaskCard.js';
import { TaskList } from './pages/initiator/TaskList.js';
import { Login } from './pages/Login.js';
import { useSession } from './session.js';

const INITIATOR_NAV = [
  { to: '/tasks', label: 'Мои задания' },
  { to: '/report', label: 'Отчёт о выполнении' },
];
const OPERATOR_NAV = [{ to: '/operator', label: 'Оператор' }];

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
  return user.role === 'initiator' ? (
    <Layout key={user.id} nav={INITIATOR_NAV}>
      <Routes>
        <Route path="/" element={<Navigate to="/tasks" replace />} />
        <Route path="/operator" element={<Navigate to="/tasks" replace />} />
        <Route path="/tasks" element={<TaskList />} />
        <Route path="/tasks/new" element={<NewTask />} />
        <Route path="/tasks/:id" element={<TaskCard />} />
        <Route path="/tasks/:id/correct" element={<CorrectTask />} />
        <Route path="/report" element={<Report />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </Layout>
  ) : (
    <Layout key={user.id} nav={OPERATOR_NAV}>
      <Routes>
        <Route path="/operator" element={<OperatorPlaceholder />} />
        <Route path="*" element={<Navigate to="/operator" replace />} />
      </Routes>
    </Layout>
  );
}

function OperatorPlaceholder() {
  return (
    <>
      <PageTitle>Рабочее место оператора</PageTitle>
      <p>Экраны оператора ещё не готовы.</p>
    </>
  );
}

function NotFound() {
  return (
    <>
      <PageTitle>Страница не найдена</PageTitle>
      <p>
        <Link to="/tasks">К списку заданий</Link>
      </p>
    </>
  );
}
