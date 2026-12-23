import React, { act as reactAct } from 'react';
import { act as legacyAct } from 'react-dom/test-utils';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import LoginPage from './LoginPage';

jest.mock('../../context/AuthContext', () => ({ useAuth: () => ({}) }));
jest.mock('../../context/ThemeContext', () => ({ useTheme: () => ({ theme: 'dark' }) }));
jest.mock('./LoginBackground', () => () => null);
jest.mock('./LoginDevSwitcher', () => () => null);
jest.mock('../shared/BrandMark', () => ({ __esModule: true, default: () => null, useBrandVariant: () => ['test'] }));
const act = reactAct || legacyAct;
window.IS_REACT_ACT_ENVIRONMENT = true;

test.each([['?mode=register', false], ['', false], ['?mode=admin', false]])('выбор формы при входе %s', async (query, registration) => {
  const prior = window.location.href;
  const node = document.createElement('div');
  const root = createRoot(node);
  try {
    window.history.replaceState(null, '', '/login' + query);
    await act(async () => { root.render(<MemoryRouter><LoginPage /></MemoryRouter>); });
    expect(node.querySelector('.login-card-title').textContent === 'Регистрация').toBe(registration);
    expect(node.querySelectorAll('input[type="password"]').length).toBe(1);
    const register = Array.from(node.querySelectorAll('button')).find(b => b.textContent.trim() === 'Регистрация');
    await act(async () => { register.click(); });
    expect(node.querySelectorAll('input[type="password"]').length).toBe(2);
  } finally {
    await act(async () => { root.unmount(); });
    window.history.replaceState(null, '', prior);
  }
});
