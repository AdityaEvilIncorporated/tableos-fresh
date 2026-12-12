import '@fontsource/public-sans/400.css';
import '@fontsource/public-sans/600.css';
import '@fontsource/public-sans/700.css';
import '@fontsource/material-symbols-rounded/400.css';
import './styles/design-tokens.css';
import './styles/tableos-base.css';

import React from 'react';
import { createRoot } from 'react-dom/client';
import { AppRouter } from './router.tsx';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Root element #root not found');
}

createRoot(container).render(
  <React.StrictMode>
    <AppRouter />
  </React.StrictMode>,
);
