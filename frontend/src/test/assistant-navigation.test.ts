import { expect, it } from 'vitest';
import { isSpaPath } from '../pwa/workerPolicy';

it.each(['/restrictions', '/supplier-quotes', '/assistant-access', '/customs-descriptions'])(
  'opens %s directly and on reload',
  (path) => {
    expect(isSpaPath(path)).toBe(true);
    expect(isSpaPath(path + '/')).toBe(true);
    expect(isSpaPath('/api/v1' + path)).toBe(false);
    expect(isSpaPath(path + '/unknown')).toBe(false);
  },
);
