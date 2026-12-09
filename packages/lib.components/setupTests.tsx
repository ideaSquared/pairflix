// Polyfill for TextEncoder and TextDecoder (needed for modern browser APIs)
import { TextDecoder, TextEncoder } from 'util';
Object.assign(globalThis, { TextEncoder, TextDecoder });

// jest-dom adds custom matchers for asserting on DOM nodes.
// allows you to do things like:
// expect(element).toHaveTextContent(/react/i)
// learn more: https://github.com/testing-library/jest-dom
import '@testing-library/jest-dom/vitest';
import { render } from '@testing-library/react';
import 'jest-axe/extend-expect';
import React from 'react';
import { vi } from 'vitest';

// Mock ResizeObserver for Radix UI components -- a plain class, not vi.fn(), since Radix
// constructs it with `new` and vi.fn()'s mock implementation isn't constructable.
class ResizeObserverMock {
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
}
vi.stubGlobal('ResizeObserver', ResizeObserverMock);

// Extend global types for TypeScript - must be before using globals
declare global {
  interface Window {
    React: typeof React;
    render: typeof render;
  }
}

// Assign to globals (now properly typed)
Object.assign(globalThis, { React, render });

// Configure jest-axe for accessibility testing
import { configureAxe } from 'jest-axe';

const axe = configureAxe({
  rules: {
    // Configure specific rules for component library
    'color-contrast': { enabled: true },
    'keyboard-navigation': { enabled: true },
    'focus-management': { enabled: true },
    'aria-labels': { enabled: true },
  },
});

Object.assign(globalThis, { axe });
