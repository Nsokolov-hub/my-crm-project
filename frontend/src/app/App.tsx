import { lazy, useEffect } from 'react';
import {
  createBrowserRouter,
  Navigate,
  Route,
  RouterProvider,
  Routes,
  useBlocker,
} from 'react-router-dom';
import { AuthProvider, useAuth } from './Auth';
import { Layout } from './Layout';
import { startReleaseUpdates } from '../lib/releaseReload';
import { confirmNavigation, getWork } from '../pwa/work';
import { ReleaseStatus, RouteUnavailable, SessionStatus } from './PwaStatus';
import { Login } from '../pages/Login';

// Sections load on their first visit, so signing in does not download the whole application.
const Dashboard = lazy(() => import('../pages/Dashboard').then((m) => ({ default: m.Dashboard })));
const Analytics = lazy(() => import('../pages/Analytics').then((m) => ({ default: m.Analytics })));
const AnalyticsReport = lazy(() =>
  import('../pages/Analytics').then((m) => ({ default: m.AnalyticsReport })),
);
const Clients = lazy(() => import('../pages/Clients').then((m) => ({ default: m.Clients })));
const Calls = lazy(() => import('../pages/Clients').then((m) => ({ default: m.Calls })));
const Tasks = lazy(() => import('../pages/Tasks').then((m) => ({ default: m.Tasks })));
const Contacts = lazy(() => import('../pages/Contacts').then((m) => ({ default: m.Contacts })));
const Requests = lazy(() => import('../pages/Requests').then((m) => ({ default: m.Requests })));
const RequestDetail = lazy(() =>
  import('../pages/RequestDetail').then((m) => ({ default: m.RequestDetail })),
);
const Restrictions = lazy(() => import('../pages/Restrictions'));
const Catalog = lazy(() => import('../pages/Catalog').then((m) => ({ default: m.Catalog })));
const Certificates = lazy(() =>
  import('../pages/Certificates').then((m) => ({ default: m.Certificates })),
);
const StockCatalog = lazy(() =>
  import('../pages/StockCatalog').then((m) => ({ default: m.StockCatalog })),
);
const SiteRequests = lazy(() =>
  import('../pages/SiteRequests').then((m) => ({ default: m.SiteRequests })),
);
const Waves = lazy(() => import('../pages/Fulfillment').then((m) => ({ default: m.Waves })));
const Chats = lazy(() => import('../pages/Communication').then((m) => ({ default: m.Chats })));
const Notifications = lazy(() =>
  import('../pages/Communication').then((m) => ({ default: m.Notifications })),
);
const Registry = lazy(() => import('../pages/Registry').then((m) => ({ default: m.Registry })));
const PaymentCalendar = lazy(() =>
  import('../pages/Business').then((m) => ({ default: m.PaymentCalendar })),
);
const SupplierOrders = lazy(() =>
  import('../pages/Business').then((m) => ({ default: m.SupplierOrders })),
);
const EmployeeAbsences = lazy(() =>
  import('../pages/Business').then((m) => ({ default: m.EmployeeAbsences })),
);
const AssistantAccess = lazy(() =>
  import('../pages/AssistantAccess').then((m) => ({ default: m.AssistantAccess })),
);
const AiWorkspace = lazy(() =>
  import('../pages/AiWorkspace').then((m) => ({ default: m.AiWorkspace })),
);
const CustomsDescriptions = lazy(() => import('../pages/CustomsDescriptions'));
const QuoteRecognition = lazy(() =>
  import('../pages/QuoteRecognition').then((m) => ({ default: m.QuoteRecognition })),
);
const Settings = lazy(() => import('../pages/Settings').then((m) => ({ default: m.Settings })));
const Guide = lazy(() => import('../pages/Settings').then((m) => ({ default: m.Guide })));

function AuthenticatedApp() {
  const auth = useAuth();
  return (
    <>
      <SessionStatus />
      <ReleaseStatus />
      {auth.session ? (
        <CrmRoutes key={`${auth.session.user.id}:${auth.sessionEpoch}`} />
      ) : (
        auth.phase === 'signed-out' && <Login />
      )}
    </>
  );
}

function CrmRoutes() {
  const auth = useAuth();
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Dashboard />} />
        <Route path="clients" element={<Clients />} />
        <Route path="contacts" element={<Contacts />} />
        <Route path="calls" element={<Calls />} />
        <Route path="tasks" element={<Tasks />} />
        <Route path="requests" element={<Requests />} />
        <Route path="requests/:id" element={<RequestDetail />} />
        <Route path="site-requests" element={<SiteRequests />} />
        <Route path="restrictions" element={<Restrictions />} />
        <Route path="catalog" element={<Catalog />} />
        <Route path="certificates" element={<Certificates />} />
        <Route path="stock-catalog" element={<StockCatalog />} />
        <Route path="documents" element={<Registry kind="documents" />} />
        <Route path="payments" element={<Registry kind="payments" />} />
        <Route path="approvals" element={<Registry kind="approvals" />} />
        <Route path="payment-calendar" element={<PaymentCalendar />} />
        <Route path="supplier-orders" element={<SupplierOrders />} />
        {auth.can('ai.use') && <Route path="supplier-quotes" element={<QuoteRecognition />} />}
        {auth.can('ai.use') && auth.can('catalog.read') && (
          <Route path="customs-descriptions" element={<CustomsDescriptions />} />
        )}
        {auth.can('ai.use') && <Route path="ai-chat" element={<AiWorkspace />} />}
        {auth.can('ai.manage') && <Route path="assistant-access" element={<AssistantAccess />} />}
        <Route path="employee-absences" element={<EmployeeAbsences />} />
        <Route path="waves" element={<Waves />} />
        <Route path="analytics" element={<Analytics />} />
        <Route path="analytics/:report" element={<AnalyticsReport />} />
        <Route path="chats" element={<Chats />} />
        <Route path="notifications" element={<Notifications />} />
        <Route path="settings" element={<Settings />} />
        <Route path="guide" element={<Guide />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
function NavigationProtection() {
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    const { dirty, pending, unknown } = getWork();
    return (
      Boolean(dirty || pending || unknown) &&
      (currentLocation.pathname !== nextLocation.pathname ||
        currentLocation.search !== nextLocation.search)
    );
  });

  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    if (confirmNavigation()) blocker.proceed();
    else blocker.reset();
  }, [blocker]);
  return null;
}

function RootRoute() {
  useEffect(() => {
    let delay: number | undefined;
    const frame = requestAnimationFrame(() => {
      delay = window.setTimeout(startReleaseUpdates, 0);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (delay !== undefined) window.clearTimeout(delay);
    };
  }, []);
  return (
    <>
      <NavigationProtection />
      <AuthenticatedApp />
    </>
  );
}

const router = createBrowserRouter([
  {
    path: '*',
    element: <RootRoute />,
    errorElement: (
      <>
        <ReleaseStatus />
        <RouteUnavailable />
      </>
    ),
  },
]);

export function App() {
  return (
    <AuthProvider>
      <RouterProvider router={router} />
    </AuthProvider>
  );
}
