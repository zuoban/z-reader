import { StrictMode, Suspense, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes, useLocation, useNavigationType } from 'react-router';
import AppLayout from './app/layout';
import { loadHome, loadLogin, loadReader, loadShelf } from './app/route-loaders';
import { lazyModule } from './lib/lazy-module';

const Home = lazyModule(loadHome);
const Login = lazyModule(loadLogin);
const Shelf = lazyModule(loadShelf);
const Reader = lazyModule(loadReader);
const NotFound = lazyModule(() => import('./app/not-found'));

function AppRoutes() {
  const { pathname, hash } = useLocation();
  const navigationType = useNavigationType();

  useLayoutEffect(() => {
    if (navigationType !== 'POP' && !hash) window.scrollTo(0, 0);
  }, [pathname, hash, navigationType]);

  return (
    <Routes>
      <Route path="/" element={<Home />} />
      <Route path="/login" element={<Login />} />
      <Route path="/shelf" element={<Shelf />} />
      <Route path="/read/:id" element={<Reader />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <AppLayout buildUrl={import.meta.url}>
        <Suspense fallback={null}>
          <AppRoutes />
        </Suspense>
      </AppLayout>
    </BrowserRouter>
  </StrictMode>,
);
