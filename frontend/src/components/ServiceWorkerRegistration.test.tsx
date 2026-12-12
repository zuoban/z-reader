import { StrictMode } from 'react';
import { render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ServiceWorkerRegistration } from './ServiceWorkerRegistration';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function mount(serviceWorker: unknown) {
  vi.stubGlobal('navigator', { serviceWorker });
  render(<StrictMode><ServiceWorkerRegistration /></StrictMode>);
  await new Promise(resolve => setTimeout(resolve, 0));
}

it('only unregisters the reader worker at the site root in development', async () => {
  const unregister = vi.fn();
  const scope = location.origin + '/';
  const active = { scriptURL: scope + 'sw.js' };
  const getRegistration = vi.fn()
    .mockResolvedValueOnce({ scope: scope + 'other/', active, unregister })
    .mockResolvedValueOnce({ scope, active: { scriptURL: scope + 'other.js' }, unregister })
    .mockResolvedValueOnce({ scope, active, unregister })
    .mockRejectedValueOnce(new Error('blocked'));
  await mount({ getRegistration });
  await mount({ getRegistration });
  expect(unregister).not.toHaveBeenCalled();
  await mount({ getRegistration });
  await mount({ getRegistration });
  expect(unregister).toHaveBeenCalledOnce();
  expect(getRegistration).toHaveBeenCalledTimes(4);
});

it('tolerates unavailable registration and registers once under strict mode', async () => {
  vi.stubEnv('DEV', false);
  const register = vi.fn(() => { throw new Error('blocked'); });
  await mount(undefined);
  await mount({ register });
  expect(register).toHaveBeenCalledExactlyOnceWith('/sw.js');
});
