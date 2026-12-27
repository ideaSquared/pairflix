import type { Preview } from '@storybook/react-vite';
import { GlobalThemeDecorator } from './preview-wrapper';

const preview: Preview = {
  parameters: {
    controls: {
      matchers: {
        color: /(background|color)$/i,
        date: /Date$/i,
      },
    },
    backgrounds: {
      disable: true, // Disable the default background tool since we're using themes
    },
  },
  decorators: [GlobalThemeDecorator],
  initialGlobals: {
    theme: 'light',
  },
  globalTypes: {
    theme: {
      name: 'Theme',
      description: 'Global theme for components',
      toolbar: {
        icon: 'circlehollow',
        items: [
          { value: 'light', icon: 'sun', title: 'Light Theme' },
          { value: 'dark', icon: 'moon', title: 'Dark Theme' },
        ],
      },
    },
  },
};

export default preview;
