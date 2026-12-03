import { Suspense, type ComponentType } from 'react';
import { lazyModule } from './lazy-module';

export function lazyComponent<Props extends object>(load: () => Promise<ComponentType<Props>>) {
  const Component = lazyModule(async () => ({ default: await load() }));

  return function DeferredComponent(props: Props) {
    return (
      <Suspense fallback={null}>
        <Component {...props} />
      </Suspense>
    );
  };
}
