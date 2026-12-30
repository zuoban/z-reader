import { StrictMode, Suspense, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, HashRouter, Navigate, Route, Routes, useLocation, useNavigationType } from 'react-router';
import AppLayout from './app/layout';
import { loadHome, loadLogin, loadReader, loadShelf } from './app/route-loaders';
import { lazyModule } from './lib/lazy-module';
import { trackReaderRoute } from './lib/client-metrics';
import { warmAuthCheck } from './hooks/useAuth';

const demo = import.meta.env.MODE === 'demo';
if (typeof window !== 'undefined' && /^\/(?:shelf|read\/[^/]+)\/?$/i.test(window.location.pathname)) {
  warmAuthCheck();
}
const Router = demo ? HashRouter : BrowserRouter;
const Home = lazyModule(loadHome);
const Login = lazyModule(loadLogin);
const Shelf = lazyModule(loadShelf);
const Reader = lazyModule(loadReader);
const NotFound = lazyModule(() => import('./app/not-found'));

// Start before the lazy reader resolves, including on direct visits.
function RouteMetrics() {
  const { pathname } = useLocation();
  useLayoutEffect(() => trackReaderRoute(/^\/read\/[^/]+\/?$/i.test(pathname)), [pathname]);
  return null;
}

function AppRoutes() {
  const { pathname, hash } = useLocation();
  const navigationType = useNavigationType();

  useLayoutEffect(() => {
    if (navigationType !== 'POP' && !hash) window.scrollTo(0, 0);
  }, [pathname, hash, navigationType]);

  return (
    <Routes>
      <Route path="/" element={demo ? <Navigate to="/shelf" replace /> : <Home />} />
      <Route path="/login" element={<Login />} />
      <Route path="/shelf" element={<Shelf />} />
      <Route path="/read/:id" element={<Reader />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Router>
      <AppLayout buildUrl={import.meta.url}>
        <RouteMetrics />
        <Suspense fallback={null}>
          <AppRoutes />
        </Suspense>
      </AppLayout>
    </Router>
  </StrictMode>,
);
